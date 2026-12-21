import { create } from "zustand";
import { SCTrack } from "../types/soundcloud";
import { errorText } from "../lib/errorText";
import { requestLyrics, requestSyncedLyrics } from "../lib/lyricsLookup";

export interface LyricsResult {
  found: boolean;
  title?: string;
  artist?: string;
  url?: string;
  lyrics?: string;
  error?: string;
  /** Трек — speed up / slowed версия: текст есть, караоке не имеет смысла. */
  tempoModified?: boolean;
}

export interface SyncedLyricsResult {
  found: boolean;
  syncedLyrics?: string;
  /** Караоке с точными слово-таймингами: JSON `{syncType, lines}` от бэкенда. */
  wordSyncedLyrics?: string;
  title?: string;
  artist?: string;
  duration?: number;
  error?: string;
  /** Откуда взяты тайминги: lrclib, karalyr, lrcmux, unison. */
  source?: string;
}

interface CacheEntry extends LyricsResult {
  savedAt: number;
}

type LyricsCache = Record<string, CacheEntry>;

/**
 * TTL записи кэша — как в NeDotify (`LyricsLookup._ttl`).
 *
 * Найденные тайминги живут 30 дней: точные тайминги не устаревают. Промах
 * и текст без таймингов — сутки: когда позже появится слово-тайминговое
 * караоке, обычный текст сам обновится и караоке включится.
 */
function cacheTtl(entry: CacheEntry): number {
  return entry.found && (entry.lyrics || entry.url) ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
}

/**
 * Убрать из кэша записи одного трека — по названию и артисту.
 *
 * Кнопка «Попробовать снова» должна действительно искать заново, а не
 * показывать то же «не найдено» из localStorage.
 */
function dropCache(track: SCTrack) {
  const cache = readCache();
  const key = lyricsKey(track);
  if (!(key in cache)) return;
  delete cache[key];
  saveCache(cache);
}

interface LyricsState {
  loading: boolean;
  trackId: number | null;
  result: LyricsResult | null;
  error: string | null;
  synced: SyncedLyricsResult | null;
  syncLoading: boolean;
  syncTrackId: number | null;
  load: (track: SCTrack | null, options?: { refresh?: boolean }) => Promise<void>;
  loadSynced: (track: SCTrack | null) => Promise<void>;
  /** Загрузить текст и тайминги, не трогая открытую панель (для очереди). */
  prefetch: (track: SCTrack | null) => Promise<void>;
}

const CACHE_KEY = "sw-lyrics-cache-v10";
const CACHE_LIMIT = 100;

function readCache(): LyricsCache {
  try {
    // Старые ключи кэша отмирают сами: в них могли лежать тексты, найденные
    // по старым правилам, — например, чужая «Миномёт» вместо «Миномёт
    // (The Mortar)» от Нежеголь или чужой «Рассвет» для FORTUNA 812.
    // v3: ужесточили отбор записей LRCLIB с чужим артистом.
    // v4: сравнение артистов стало строгим («gorgon» ≠ «Gorgon City»), и
    //     старый кэш мог держать чужой текст вроде «Gorgon City — Sweet
    //     Temptation» для трека «gorgon — temptation» ещё 30 дней.
    // v5: тексты ищутся и по украинской орфографии; старый кэш мог сутки
    //     держать промах «текст не найден» для песен, лежащих на LRCLIB
    //     под другим написанием («Гимн УКРАИНЫ» → «Гімн України»).
    // v6: перезаливы ищутся и по исполнителю из названия трека. Найденный
    //     текст живёт в кэше 30 дней, поэтому чужая песня «Sometimes» для
    //     «sometimes-mattyeux, princess chelsea» держалась бы месяц.
    // v7: перезаливы с латинским названием и русским пояснением
    //     («Superfresh Деньги падают с небес») получают верный текст, а
    //     промах «текст не найден» для них держался сутки.
    // v8: склеенные короткие названия и стилизованные ники перезаливов;
    //     перевод больше не подменяет оригинал с тем же исполнителем.
    // v9: пометки «бассбуст»/«bassboost» и подтверждение описанием:
    //     промах «текст не найден» для таких перезаливов больше не
    //     держится сутки.
    // v10: перезалив ищет оригинал через «похожие» SoundCloud и по чистому
    //     названию («addiction» → «LONOWN, Asenssia - addiction»), так что
    //     промах для таких треков надо перепроверить.
    localStorage.removeItem("sw-lyrics-cache");
    localStorage.removeItem("sw-lyrics-cache-v2");
    localStorage.removeItem("sw-lyrics-cache-v3");
    localStorage.removeItem("sw-lyrics-cache-v4");
    localStorage.removeItem("sw-lyrics-cache-v5");
    localStorage.removeItem("sw-lyrics-cache-v6");
    localStorage.removeItem("sw-lyrics-cache-v7");
    localStorage.removeItem("sw-lyrics-cache-v8");
    localStorage.removeItem("sw-lyrics-cache-v9");
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as LyricsCache) : {};
  } catch {
    return {};
  }
}

function isFresh(entry: CacheEntry): boolean {
  return Date.now() - entry.savedAt < cacheTtl(entry);
}

function saveCache(cache: LyricsCache) {
  const entries = Object.entries(cache)
    .filter(([, entry]) => isFresh(entry))
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, CACHE_LIMIT);

  const trimmed = Object.fromEntries(entries);

  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(trimmed));
  } catch {
    // Место в localStorage закончилось — оставляем хотя бы последние тексты.
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries.slice(0, 20))));
    } catch {
      // Совсем не смогли сохранить — текст всё равно уже показан.
    }
  }
}

// Номер последнего запроса: если пользователь быстро переключил трек,
// ответ по старому треку не должен перетереть новый.
let requestId = 0;
let syncRequestId = 0;

/**
 * Ключ кэша текстов — по названию и артисту, а не по id трека.
 *
 * Треки часто перезаливают: у копии новый id, а песня та же. С таким
 * ключом текст для перезалива берётся из кэша, а не ищется заново.
 */
function lyricsKey(track: SCTrack): string {
  const title = (track.title ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const artist = (track.user?.username ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return `${title}|${artist}`;
}

export const useLyricsStore = create<LyricsState>((set, get) => ({
  loading: false,
  trackId: null,
  result: null,
  error: null,
  synced: null,
  syncLoading: false,
  syncTrackId: null,

  load: async (track, options) => {
    const refresh = options?.refresh === true;

    // Токен запроса увеличиваем сразу, до ранних возвратов и await: иначе
    // кэш-хит или load(null) не отменили бы уже летящий запрос, и ответ
    // старого трека записался бы поверх нового.
    requestId += 1;
    const currentRequest = requestId;

    if (!track?.id) {
      set({ loading: false, trackId: null, result: null, error: null });
      return;
    }

    // При смене трека старые тайминги караоке больше не актуальны.
    if (get().trackId !== track.id || refresh) {
      set({ synced: null, syncTrackId: null, syncLoading: false });
    }

    // Повторный поиск: сбрасываем и наш кэш, и кэш бэкенда, иначе в сеть
    // никто не пойдёт и кнопка «Попробовать снова» ничего не изменит.
    if (refresh) {
      dropCache(track);
      try {
        await window.electronAPI?.clearLyricsCache?.();
      } catch {
        // Бэкенд без команды сброса — обойдёмся своим кэшем.
      }
      if (currentRequest !== requestId) return;
    }

    const cached = refresh ? undefined : readCache()[lyricsKey(track)];
    if (cached && isFresh(cached)) {
      set({
        trackId: track.id,
        loading: false,
        result: cached,
        error: cached.found ? null : cached.error ?? "Текст не найден на Genius",
      });
      return;
    }

    set({ trackId: track.id, loading: true, result: null, error: null });

    try {
      if (!window.electronAPI?.getLyrics) {
        throw new Error("Мост к Electron недоступен");
      }

      // Текст с дозапросом по другому перезаливу той же песни: перезаливы
      // теряют исполнителя, и по чистому названию источники молчат.
      const response = await requestLyrics(track);

      if (currentRequest !== requestId) return;

      if (response.found) {
        set({ loading: false, result: response, error: null });
      } else {
        set({
          loading: false,
          result: response,
          error: response.error ?? "Текст не найден на Genius",
        });
      }

      // Ошибки сети не кэшируем — при следующем открытии попробуем снова.
      if (!response.error) {
        const cache = readCache();
        cache[lyricsKey(track)] = { ...response, savedAt: Date.now() };
        saveCache(cache);
      }
    } catch (e) {
      if (currentRequest !== requestId) return;
      set({
        loading: false,
        result: null,
        error: errorText(e, "Не удалось загрузить текст"),
      });
    }
  },

  loadSynced: async (track) => {
    if (!track?.id) return;

    const state = get();
    if (state.syncTrackId === track.id) return;

    syncRequestId += 1;
    const currentSync = syncRequestId;

    set({ syncTrackId: track.id, syncLoading: true, synced: null });

    // Текст берём только если он относится к этому же треку.
    const knownResult = state.trackId === track.id ? state.result : null;

    try {
      // Тайминги ищем по каноническому названию из найденного текста, а при
      // промахе — по самому треку и его сиблингу (см. lyricsLookup).
      const response = await requestSyncedLyrics(track, {
        title: knownResult?.found ? knownResult.title : undefined,
        artist: knownResult?.found ? knownResult.artist : undefined,
      });

      if (currentSync !== syncRequestId || get().trackId !== track.id) return;
      set({ synced: response, syncLoading: false });
    } catch {
      if (currentSync !== syncRequestId || get().trackId !== track.id) return;
      // Не страшно: панель разложит строки по длительности сама.
      set({ synced: { found: false }, syncLoading: false });
    }
  },

  prefetch: async (track) => {
    // Заранее ищем текст и караоке для следующих треков очереди: к началу
    // песни они уже лежат в кэше, и караоке включается без задержки.
    // Состояние панели здесь не трогаем — этим занимается load().
    if (!track?.id) return;

    const cached = readCache()[lyricsKey(track)];
    if (cached && isFresh(cached)) return;

    try {
      if (!window.electronAPI?.getLyrics) return;

      // Тот же путь, что и у панели: с дозапросом по сиблингу.
      const response = await requestLyrics(track);

      // Ошибки сети не кэшируем — при открытии попробуем снова.
      if (!response.error) {
        const cache = readCache();
        cache[lyricsKey(track)] = { ...response, savedAt: Date.now() };
        saveCache(cache);
      }

      if (!response.found || response.tempoModified) return;
      if (!window.electronAPI?.getSyncedLyrics) return;

      // Тайминги ищем по каноническому названию: у перезалива на SoundCloud
      // оно искажено, и по сырому имени LRCLIB ничего не находит.
      await requestSyncedLyrics(track, {
        title: response.title,
        artist: response.artist,
      });
    } catch {
      // Предзагрузка не критична: не вышло — текст найдётся при открытии.
    }
  },
}));
