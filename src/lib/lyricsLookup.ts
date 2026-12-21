/**
 * Запросы текста и таймингов с дозапросом по «сиблингу».
 *
 * Перезаливы SoundCloud часто теряют настоящего исполнителя: в теге стоит
 * ник загрузчика, а в названии — только сама песня («addiction»), тогда как
 * оригинал называется «LONOWN, Asenssia - addiction». По такому названию ни
 * Genius, ни LRCLIB ничего не находят. Поэтому при промахе ищем другой
 * перезалив той же песни (`findSiblingTitle`) и пробуем ещё раз с его
 * названием и артистом.
 *
 * Общий модуль для панели текстов и локального API агентов: поведение
 * должно совпадать, иначе «текст не найден» в API при рабочей панели.
 */

import type { SCTrack } from "../types/soundcloud";
import { findSiblingTitle } from "./siblingLyrics";
import { lyricsLink } from "./lyricsLinks";

export interface LyricsLookupResult {
  found: boolean;
  title?: string;
  artist?: string;
  url?: string;
  lyrics?: string;
  error?: string;
  tempoModified?: boolean;
}

export interface SyncedLookupResult {
  found: boolean;
  syncedLyrics?: string;
  wordSyncedLyrics?: string;
  title?: string;
  artist?: string;
  duration?: number;
  error?: string;
  source?: string;
}

/** Текст трека; при промахе — ещё одна попытка по другому перезаливу. */
export async function requestLyrics(track: SCTrack): Promise<LyricsLookupResult> {
  if (!window.electronAPI?.getLyrics) {
    throw new Error("Мост к Electron недоступен");
  }

  // Ручная привязка (встроенная или добавленная человеком) главнее поиска:
  // у перезалива в метаданных нет ни оригинала, ни описания, и найти его
  // страницу по названию невозможно.
  const link = lyricsLink(track);
  let linkError: string | undefined;
  if (link) {
    const api = window.electronAPI;
    if (api.getLyricsFromUrl) {
      const byLink = await api.getLyricsFromUrl(link, track.title).catch((error: unknown) => {
        void api.logAction?.("lyrics_link_error", {
          url: link,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      if (byLink?.found) return byLink;
      linkError = byLink?.error ?? "на странице нет текста";
      void api.logAction?.("lyrics_link_miss", { url: link, error: linkError });
    } else {
      void api.logAction?.("lyrics_link_unsupported", { url: link });
    }
  }

  const title = track.title;
  const artist = track.user?.username ?? "";
  const response = await window.electronAPI.getLyrics(
    title,
    artist,
    track.description ?? "",
    track.duration ?? 0
  );

  if (response.found) return response;

  // Поиск ничего не дал, а привязанная ссылка не открылась — говорим об этом
  // прямо: «текста нет» и «Genius нас заблокировал на пару минут» — разное,
  // во втором случае помогает повтор через минуту.
  const withLinkError = (result: LyricsLookupResult): LyricsLookupResult =>
    linkError ? { ...result, error: `Страница по ссылке не открылась: ${linkError}` } : result;

  const sibling = await findSiblingTitle(track);
  if (!sibling) return withLinkError(response);

  const retry = await window.electronAPI.getLyrics(
    sibling.title,
    sibling.artist,
    track.description ?? "",
    track.duration ?? 0
  );

  return retry.found ? retry : withLinkError(response);
}

/**
 * Тайминги трека. Сначала ищем по каноническому названию найденного текста
 * (у перезалива оно точнее), потом по самому треку и его сиблингу.
 */
export async function requestSyncedLyrics(
  track: SCTrack,
  known?: { title?: string; artist?: string }
): Promise<SyncedLookupResult> {
  if (!window.electronAPI?.getSyncedLyrics) {
    throw new Error("Мост к Electron недоступен");
  }

  const duration = track.duration ?? 0;
  const title = known?.title ?? track.title;
  const artist = known?.artist ?? track.user?.username ?? "";

  const response = await window.electronAPI.getSyncedLyrics(title, artist, duration);
  if (response.found) return response;

  // Текст нашёлся по каноническому названию, а тайминги по нему нет —
  // пробуем сырое название трека, если оно другое.
  if (title !== track.title || artist !== (track.user?.username ?? "")) {
    const raw = await window.electronAPI.getSyncedLyrics(
      track.title,
      track.user?.username ?? "",
      duration
    );
    if (raw.found) return raw;
  }

  const sibling = await findSiblingTitle(track);
  if (!sibling) return response;

  const retry = await window.electronAPI.getSyncedLyrics(
    sibling.title,
    sibling.artist,
    duration
  );

  return retry.found ? retry : response;
}