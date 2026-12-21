/**
 * Ручные привязки трека к странице с текстом.
 *
 * Поиск Genius ищет по названию и исполнителю, и у перезалива их может не
 * быть вовсе: «I WANT HARDTEKK» от DJ ZETRIX — это «Я ХОЧУ (I Want)»
 * INSTASAMKA и Ольги Бузовой, но ни имени оригинала, ни описания в метаданных
 * SoundCloud нет. Связать такие треки автоматически нельзя, поэтому ссылку
 * можно указать руками. Привязка живёт в localStorage и главнее поиска.
 */

import type { SCTrack } from "../types/soundcloud";

const STORAGE_KEY = "soundwave.lyricsLinks";

/**
 * Известные перезаливы без метаданных. Заполнены вручную: ссылки на
 * страницы-оригиналы, которые поиск по названию найти не может.
 */
const BUILTIN_LINKS: Record<number, string> = {
  // «Я ХОЧУ (I Want)» — INSTASAMKA & Ольга Бузова.
  2325663770: "https://genius.com/Instasamka-and-olga-buzova-i-want-lyrics",
  // «Движуха (VILLAIN, madk1d - ДИНАСТИЯ cover)» — Пал Лаич.
  2376586313: "https://genius.com/Pal-laich-villain-madk1d-cover-lyrics",
  // «Клан mylancore (speed up)» — «Клан» Katya Sambuca.
  2399400438: "https://genius.com/Katya-sambuca-clan-lyrics",
};

function readLinks(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as Record<string, string>;
  } catch {
    return {};
  }
}

/** Ссылка, привязанная к треку: пользовательская важнее встроенной. */
export function lyricsLink(track: SCTrack | number): string | undefined {
  const id = typeof track === "number" ? track : track.id;
  const own = readLinks()[String(id)];
  if (typeof own === "string" && own.trim()) return own.trim();
  return BUILTIN_LINKS[id];
}

/** Привязать ссылку к треку. `null` — снять привязку. */
export function setLyricsLink(trackId: number, url: string | null): void {
  const links = readLinks();
  if (url && url.trim()) links[String(trackId)] = url.trim();
  else delete links[String(trackId)];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(links));
  } catch {
    // Переполненное хранилище не повод ронять панель текста.
  }
}
