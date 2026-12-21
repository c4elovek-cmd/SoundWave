/**
 * Поиск «сиблинга» — другого перезалива той же песни.
 *
 * Перезаливы часто переименовывают песню: в названии оказывается строка
 * из текста плюс ник исполнителя — «enveel время на часах уже 2» вместо
 * «2:00» от enveel. По такому названию LRCLIB и Genius не находят ничего.
 *
 * Идея: сам SoundCloud знает о перезаливах. Ищем по слову из названия,
 * среди результатов берём трек с той же длительностью (±2.5 с), у которого
 * артист написан в нашем названии, — и его название/артист отдаём как
 * новую пару для поиска текста.
 *
 * Защита от чужого текста: совпадение длительности само по себе ничего
 * не решает («8 миля» перезалива и оригинал madk1d одной длины) — мостик
 * принимается, только если артист сиблинга узнаётся в нашем названии.
 *
 * Второй случай — обратный: название у перезалива короткое и чистое
 * («addiction»), а у оригинала в названии дописаны исполнители
 * («LONOWN, Asenssia - addiction»). Артиста в нашем названии нет, зато
 * наше название целиком входит в название оригинала. Такой мостик
 * принимается только при совпадении длительности до секунды и заметно
 * большей популярности кандидата — то есть когда он и есть оригинал.
 */

import { SCTrack } from "../types/soundcloud";
import { scApi } from "./soundcloud-api";

export interface SiblingQuery {
  title: string;
  artist: string;
}

/** Допуск по длительности для строгого совпадения (артист в названии). */
const DURATION_TOLERANCE_MS = 2500;
/** Допуск для совпадения «наше название — часть названия оригинала». */
const DURATION_EXACT_MS = 1000;
/** Сколько лишних слов оригинала допускаем: это имена исполнителей. */
const EXTRA_WORDS_LIMIT = 4;
/** Оригинал слушают кратно чаще перезалива. */
const PLAYBACK_RATIO = 3;
const PLAYBACK_FLOOR = 5000;

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Название кандидата содержит наше целиком, как отдельные слова. */
function titleCovered(candidateTitle: string, ourTitle: string): boolean {
  if (!candidateTitle || !ourTitle) return false;
  return ` ${candidateTitle} `.includes(` ${ourTitle} `);
}

/**
 * Кандидат — оригинал перезалива: наше название в него входит целиком,
 * остальные слова — имена исполнителей, длительность та же до секунды,
 * и кандидата слушают заметно больше.
 */
function looksLikeOriginal(
  track: SCTrack,
  candidate: SCTrack,
  ourTitle: string
): boolean {
  const ourDuration = track.duration ?? 0;
  const duration = candidate.duration ?? 0;
  if (!duration || Math.abs(duration - ourDuration) > DURATION_EXACT_MS) {
    return false;
  }

  // Название, взятое целиком: «addiction» → «lonown, asenssia - addiction».
  if (ourTitle.length < 6 || !titleCovered(normalize(candidate.title), ourTitle)) {
    return false;
  }

  const ourWords = ourTitle.split(" ").length;
  const candidateWords = normalize(candidate.title).split(" ").length;
  // У оригинала лишние слова есть, но их немного — это артисты, а не
  // название другой песни с нашим словом внутри.
  if (candidateWords <= ourWords || candidateWords - ourWords > EXTRA_WORDS_LIMIT) {
    return false;
  }

  // Тот же ник — это дубль нашей загрузки, а не другая страница.
  if (
    normalize(candidate.user?.username ?? "") === normalize(track.user?.username ?? "")
  ) {
    return false;
  }

  const ourPlays = track.playback_count ?? 0;
  const candidatePlays = candidate.playback_count ?? 0;
  return candidatePlays >= Math.max(ourPlays * PLAYBACK_RATIO, PLAYBACK_FLOOR);
}

export async function findSiblingTitle(
  track: SCTrack
): Promise<SiblingQuery | null> {
  const ourDuration = track.duration ?? 0;
  if (!ourDuration) return null;

  const ourTitle = normalize(track.title);
  const ourJoined = ourTitle.replace(/ /g, "");
  if (!ourJoined) return null;

  // Слова-кандидаты для поиска: достаточно длинные, без повторов.
  const tokens = [...new Set(ourTitle.split(" "))]
    .filter((word) => word.length >= 4)
    .slice(0, 3);

  // Собираем результаты сразу из нескольких мест: «связанные» треки самого
  // SoundCloud (там у перезалива часто лежит оригинал) и поиск по словам
  // названия. Прогонов по кандидатам два — строгий и «название целиком
  // в названии оригинала», — а запросов по-прежнему немного.
  const collected = new Map<number, SCTrack>();
  const absorb = (list?: SCTrack[]) => {
    for (const candidate of list ?? []) {
      if (candidate && candidate.id !== track.id && candidate.title) {
        collected.set(candidate.id, candidate);
      }
    }
  };

  try {
    absorb((await scApi.getRelated(track.id, 20)).collection);
  } catch {
    /* похожие не отдались — обойдёмся поиском */
  }

  for (const token of tokens) {
    let collection: SCTrack[] = [];
    try {
      const res = await scApi.searchTracks(token, 20);
      collection = res.collection ?? [];
    } catch {
      continue;
    }

    absorb(collection);
  }

  // Строгий случай: артист сиблинга назван в нашем названии.
  for (const candidate of collected.values()) {
    // Та же длительность: перезаливы не меняют хронометраж.
    const duration = candidate.duration ?? 0;
    if (!duration || Math.abs(duration - ourDuration) > DURATION_TOLERANCE_MS) continue;

    // Артист сиблинга должен узнаваться в нашем названии — так
    // «2:00 - enveel» проходит для «enveel время на часах уже 2»,
    // а чужая «8 миля» madk1d не проходит для перезалива raveisdead.
    const candidateArtist =
      normalize(candidate.user?.username ?? "").replace(/ /g, "") ?? "";
    if (candidateArtist.length < 4 || !ourJoined.includes(candidateArtist)) {
      continue;
    }

    // Совершенно то же название и артист — это дубль, а не сиблинг.
    const candidateTitle = normalize(candidate.title);
    if (candidateTitle === ourTitle) continue;

    return {
      title: candidate.title,
      artist: candidate.user?.username ?? "",
    };
  }

  // Обратный случай: наше название чистое, а у оригинала дописаны артисты.
  for (const candidate of collected.values()) {
    if (!looksLikeOriginal(track, candidate, ourTitle)) continue;

    return {
      title: candidate.title,
      artist: candidate.user?.username ?? "",
    };
  }

  return null;
}