import { create } from "zustand";
import { useEffect } from "react";
import { showToast, useToastStore } from "./toastStore";
import { SCTrack } from "../types/soundcloud";
import { logAction } from "../lib/actionLog";
import { scApi } from "../lib/soundcloud-api";
import { useAppStore } from "./appStore";
import { useSettingsStore } from "./settingsStore";

/** Состояние скачивания одного трека. */
export interface DownloadInfo {
  percent: number;
  state: "started" | "progress" | "done" | "error";
  error?: string;
  path?: string;
}

interface BatchDownload {
  label: string;
  total: number;
  done: number;
  failed: number;
}

interface DownloadState {
  /** Прогресс по id трека. */
  downloads: Record<number, DownloadInfo>;
  /** Идёт пакетное скачивание (кнопка «Скачать всё»). */
  batch: BatchDownload | null;
  /** Путь к скачанному файлу по id трека — такие играются с диска. */
  known: Record<number, string>;
  setInfo: (trackId: number, info: DownloadInfo) => void;
  clear: (trackId: number) => void;
}

export const useDownloadStore = create<DownloadState>((set) => ({
  downloads: {},
  batch: null,
  known: {},
  setInfo: (trackId, info) =>
    set((state) => ({ downloads: { ...state.downloads, [trackId]: info } })),
  clear: (trackId) =>
    set((state) => {
      const downloads = { ...state.downloads };
      delete downloads[trackId];
      return { downloads };
    }),
}));

let subscribed = false;

/** Треки, для которых автоскачивание не показывает отдельные плашки. */
const silentTrackIds = new Set<number>();

/**
 * Метаданные скачанных файлов (обложка для страницы «Скачанные»).
 * Ключ — имя файла в нижнем регистре.
 */
interface DownloadMeta {
  title: string;
  artist: string;
  artworkUrl: string | null;
  trackId?: number;
}

const DOWNLOAD_META_KEY = "sw-download-meta";
let downloadMetaMap: Record<string, DownloadMeta> | null = null;
const pendingDownloadMeta = new Map<number, DownloadMeta>();

function metaKey(fileOrPath: string): string {
  const name = fileOrPath.split(/[\\/]/).pop() ?? fileOrPath;
  return name.toLowerCase();
}

function metaStore(): Record<string, DownloadMeta> {
  if (downloadMetaMap) return downloadMetaMap;
  let stored: Record<string, DownloadMeta> = {};
  try {
    const raw = localStorage.getItem(DOWNLOAD_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        stored = parsed as Record<string, DownloadMeta>;
      }
    }
  } catch {
    /* повреждённый кэш — просто начнём заново */
  }
  downloadMetaMap = stored;
  return stored;
}

function rememberDownloadMeta(path: string, meta: DownloadMeta): void {
  if (!path) return;
  const store = metaStore();
  store[metaKey(path)] = meta;
  try {
    localStorage.setItem(DOWNLOAD_META_KEY, JSON.stringify(store));
  } catch {
    /* localStorage может быть недоступен — не критично */
  }
}

/** Обложка скачанного трека из сохранённых метаданных (или null). */
export function getDownloadArtwork(fileOrPath: string): string | null {
  return metaStore()[metaKey(fileOrPath)]?.artworkUrl ?? null;
}

/**
 * Подписка на события скачивания от бэкенда.
 *
 * Событие одно на приложение, поэтому подписка заводится один раз:
 * дальше состояние раздаётся из стора.
 */
export function ensureDownloadSubscription(): void {
  if (subscribed) return;
  if (!window.electronAPI?.onDownloadProgress) return;

  subscribed = true;
  window.electronAPI.onDownloadProgress((info) => {
    const store = useDownloadStore.getState();
    const inBatch = store.batch !== null;

    store.setInfo(info.trackId, {
      percent: info.percent,
      state: info.state as DownloadInfo["state"],
      error: info.error,
      path: info.path,
    });

    // Скачанный трек запоминаем: плеер будет играть его с диска,
    // а в строках появится отметка «скачано».
    if (info.state === "done" && info.path) {
      useDownloadStore.setState((state) => ({
        known: { ...state.known, [info.trackId]: info.path as string },
      }));
      const pending = pendingDownloadMeta.get(info.trackId);
      if (pending) {
        rememberDownloadMeta(info.path, pending);
        pendingDownloadMeta.delete(info.trackId);
      }
    }

    const silent = silentTrackIds.has(info.trackId);

    // Во время «Скачать всё» и автоскачивания по-трековые плашки не нужны:
    // их были сотни, и они заваливали экран. Итог покажет пакетная плашка.
    if (info.state === "done" && !inBatch && !silent) {
      showToast({
        group: "download-done",
        kind: "success",
        title: "Трек скачан",
        message: info.path,
        timeout: 8000,
        action: info.path
          ? {
              label: "Открыть",
              onClick: () => {
                void window.electronAPI?.openPath?.(info.path as string);
              },
            }
          : undefined,
      });
    }

    if (info.state === "error") {
      pendingDownloadMeta.delete(info.trackId);
      if (!silent) {
        // Ошибки схлопываем в одну плашку: важна последняя причина, а не
        // список из сотни одинаковых.
        showToast({
          group: "download-error",
          kind: "error",
          title: "Не удалось скачать",
          message: info.error,
          timeout: 6000,
        });
      }
    }

    // Готовый или упавший трек убираем из списка через пару секунд.
    if (info.state === "done" || info.state === "error") {
      window.setTimeout(
        () => useDownloadStore.getState().clear(info.trackId),
        3000
      );
    }
  });
}

/**
 * Скачать трек в папку «Загрузки».
 *
 * Метаданные трека передаются бэкенду целиком: он записывает их в ID3-теги
 * (genre, date, comment-ссылка) и встраивает обложку.
 *
 * Ошибки не выбрасываем наружу: о них сообщает бэкенд событием
 * `download-progress`, а интерфейс показывает состояние в кнопке.
 */
export async function downloadTrack(
  trackId: number,
  title: string,
  artist: string,
  meta?: { genre?: string | null; year?: number | null; artworkUrl?: string | null; description?: string | null; permalinkUrl?: string | null }
): Promise<void> {
  pendingDownloadMeta.set(trackId, {
    title,
    artist,
    artworkUrl: meta?.artworkUrl ?? null,
    trackId,
  });

  try {
    await window.electronAPI?.downloadTrack?.(trackId, title, artist, {
      genre: meta?.genre ?? null,
      year: meta?.year ?? null,
      artworkUrl: meta?.artworkUrl ?? null,
      description: meta?.description ?? null,
      permalinkUrl: meta?.permalinkUrl ?? null,
    });
  } catch (error) {
    pendingDownloadMeta.delete(trackId);
    console.error("Не удалось скачать трек:", error);
    useDownloadStore.getState().setInfo(trackId, {
      percent: 0,
      state: "error",
      error: error instanceof Error ? error.message : "Не удалось скачать трек",
    });
    window.setTimeout(() => useDownloadStore.getState().clear(trackId), 4000);
  }
}

/** Метаданные для тегов — всё, что SoundCloud отдаёт по треку. */
export function trackMeta(track: SCTrack) {
  const parsed = track.created_at ? new Date(track.created_at).getFullYear() : null;
  const year = Number.isFinite(parsed) ? parsed : null;
  return {
    genre: track.genre,
    year: year !== null && year > 1900 ? year : null,
    artworkUrl: track.artwork_url?.replace("-large", "-t500x500") ?? null,
    description: track.description,
    permalinkUrl: track.permalink_url,
  };
}

/** Ждёт, пока бэкенд отчитается о готовности или ошибке по треку. */
export function downloadTrackAndWait(
  track: SCTrack,
  options: { silent?: boolean } = {}
): Promise<DownloadInfo> {
  return new Promise((resolve) => {
    let settled = false;
    if (options.silent) silentTrackIds.add(track.id);

    const finish = (info: DownloadInfo) => {
      if (settled) return;
      settled = true;
      if (options.silent) silentTrackIds.delete(track.id);
      unsubscribe();
      window.clearTimeout(timer);
      resolve(info);
    };

    const check = () => {
      const info = useDownloadStore.getState().downloads[track.id];
      if (info && (info.state === "done" || info.state === "error")) finish(info);
    };

    const unsubscribe = useDownloadStore.subscribe(check);
    // Страховка: если событие от бэкенда потерялось, не виснем навсегда.
    const timer = window.setTimeout(() => {
      finish({ percent: 0, state: "error", error: "Скачивание прервано по таймауту" });
    }, 15 * 60 * 1000);

    void downloadTrack(track.id, track.title, track.user?.username ?? "", trackMeta(track));
  });
}

/**
 * Скачивает список треков подряд — кнопка «Скачать всё».
 *
 * По одному, а не всё сразу: иначе на коллекцию в сотню лайков обрушивается
 * сотня одновременных загрузок. Прогресс по каждому треку виден в его строке
 * списка; уже скачанные бэкенд пропускает сам (файл с тем же именем есть).
 */
export async function downloadTracks(
  tracks: SCTrack[],
  label: string
): Promise<void> {
  ensureDownloadSubscription();

  const list = tracks.filter((track) => track.id && track.title);
  if (list.length === 0) return;

  const running = useDownloadStore.getState().batch;
  if (running) {
    showToast({
      kind: "info",
      title: "Скачивание уже идёт",
      message: `${running.label}: ${running.done + running.failed}/${running.total}`,
      timeout: 4000,
    });
    return;
  }

  useDownloadStore.setState({ batch: { label, total: list.length, done: 0, failed: 0 } });
  logAction("tracks.download_batch", { label, count: list.length });

  // Одна плашка на весь пакет: обновляется на месте и в конце
  // превращается в итог. По-трековые плашки в это время не показываем.
  showToast({
    group: "download-batch",
    kind: "info",
    title: `Скачиваю: ${label}`,
    message: `0 из ${list.length}`,
    timeout: 0,
  });

  try {
    for (const track of list) {
      const info = await downloadTrackAndWait(track);
      const current = useDownloadStore.getState().batch;
      if (!current) break;
      const next = {
        ...current,
        done: current.done + (info.state === "done" ? 1 : 0),
        failed: current.failed + (info.state === "error" ? 1 : 0),
      };
      useDownloadStore.setState({ batch: next });

      showToast({
        group: "download-batch",
        kind: "info",
        title: `Скачиваю: ${label}`,
        message: `${next.done + next.failed} из ${next.total}`,
        timeout: 0,
      });
    }
  } finally {
    const result = useDownloadStore.getState().batch;
    useDownloadStore.setState({ batch: null });

    if (result && result.total > 0) {
      showToast({
        group: "download-batch",
        kind: result.failed === 0 ? "success" : "info",
        title:
          result.failed === 0
            ? `${result.label} — всё скачано`
            : `${result.label} — готово`,
        message:
          result.failed === 0
            ? `${result.done} треков в папке загрузок`
            : `${result.done} скачано, ${result.failed} с ошибкой`,
        timeout: 6000,
        action: {
          label: "Открыть папку",
          onClick: () => void window.electronAPI?.openPath?.("downloads"),
        },
      });
    }
  }
}

// --- Автоскачивание любимых треков ----------------------------------------

const autoQueue: SCTrack[] = [];
const autoQueued = new Set<number>();
const autoChecking = new Set<number>();
let autoRunning = false;
let likesSyncRunning = false;

/**
 * Ставит треки в очередь тихого автоскачивания.
 * Уже скачанные (проверяем по диску), DRM и находящиеся в загрузке
 * пропускаются — при каждом запуске старые файлы не трогаем.
 */
export function enqueueAutoDownloads(tracks: SCTrack[]): void {
  if (!window.electronAPI?.downloadTrack) return;

  const candidates: SCTrack[] = [];
  for (const track of tracks ?? []) {
    if (!track || typeof track.id !== "number" || !track.title || track.drm) continue;
    if (autoQueued.has(track.id) || autoChecking.has(track.id)) continue;

    const state = useDownloadStore.getState();
    if (state.known[track.id]) continue;
    const active = state.downloads[track.id];
    if (active && (active.state === "started" || active.state === "progress")) continue;

    candidates.push(track);
  }
  if (candidates.length === 0) return;

  const pushCandidates = (list: SCTrack[], skip?: Record<string, string>) => {
    let added = false;
    for (const track of list) {
      if (skip?.[String(track.id)]) continue;
      if (autoQueued.has(track.id)) continue;
      autoQueue.push(track);
      autoQueued.add(track.id);
      added = true;
    }
    if (added) void runAutoQueue();
  };

  const find = window.electronAPI.findDownloads;
  if (!find) {
    pushCandidates(candidates);
    return;
  }

  for (const track of candidates) autoChecking.add(track.id);
  void find(
    candidates.map((track) => ({
      id: track.id,
      title: track.title,
      artist: track.user?.username ?? "",
    }))
  )
    .then((found) => {
      const known = { ...useDownloadStore.getState().known };
      for (const [id, path] of Object.entries(found ?? {})) {
        known[Number(id)] = path;
      }
      useDownloadStore.setState({ known });
      for (const track of candidates) autoChecking.delete(track.id);
      pushCandidates(candidates, found ?? {});
    })
    .catch(() => {
      for (const track of candidates) autoChecking.delete(track.id);
      pushCandidates(candidates);
    });
}

async function runAutoQueue(): Promise<void> {
  if (autoRunning) return;
  if (autoQueue.length === 0) return;

  autoRunning = true;
  ensureDownloadSubscription();

  let total = autoQueue.length;
  let finished = 0;
  let done = 0;
  let failed = 0;

  showToast({
    group: "download-batch",
    kind: "info",
    title: "Скачиваю любимые треки",
    message: `0 из ${total}`,
    timeout: 0,
  });

  try {
    while (autoQueue.length > 0) {
      const track = autoQueue.shift() as SCTrack;
      autoQueued.delete(track.id);

      if (track.drm || useDownloadStore.getState().known[track.id]) {
        finished += 1;
        showToast({
          group: "download-batch",
          kind: "info",
          title: "Скачиваю любимые треки",
          message: `${finished} из ${Math.max(total, finished)}`,
          timeout: 0,
        });
        continue;
      }

      total = Math.max(total, finished + autoQueue.length + 1);
      const info = await downloadTrackAndWait(track, { silent: true });
      finished += 1;
      if (info.state === "done") done += 1;
      else failed += 1;

      showToast({
        group: "download-batch",
        kind: "info",
        title: "Скачиваю любимые треки",
        message: `${finished} из ${Math.max(total, finished)}`,
        timeout: 0,
      });
    }
  } finally {
    autoRunning = false;
    if (finished > 0 && (done > 0 || failed > 0)) {
      showToast({
        group: "download-batch",
        kind: failed === 0 ? "success" : "info",
        title:
          failed === 0
            ? "Любимые треки скачаны"
            : "Автоскачивание завершено",
        message:
          failed === 0
            ? `${done} треков в папке загрузок`
            : `${done} скачано, ${failed} с ошибкой`,
        timeout: 6000,
        action: {
          label: "Открыть папку",
          onClick: () => void window.electronAPI?.openPath?.("downloads"),
        },
      });
    } else {
      useToastStore.getState().dismiss(
        useToastStore
          .getState()
          .toasts.find((toast) => toast.group === "download-batch")?.id ?? -1
      );
    }
  }
}

/**
 * Синхронизирует автоскачивание с лайками аккаунта:
 * уже загруженные в интерфейс лайки + полная лента /users/{id}/likes.
 */
export async function syncAutoDownloadLikes(): Promise<void> {
  if (!useSettingsStore.getState().autoDownloadLikes) return;
  if (!useAppStore.getState().isLoggedIn) return;

  enqueueAutoDownloads(useAppStore.getState().likedTracks);
  if (likesSyncRunning) return;

  likesSyncRunning = true;
  try {
    let page: any = await scApi.getMyLikes(undefined, 200);
    let pages = 0;
    while (page && pages < 6) {
      const items = (page.collection ?? []) as any[];
      const tracks = items
        .map((item) => item?.track ?? item)
        .filter(
          (track: any) =>
            track &&
            typeof track.id === "number" &&
            typeof track.title === "string"
        );
      enqueueAutoDownloads(tracks as SCTrack[]);

      const next: string | null = page.next_href ?? null;
      if (!next || items.length === 0) break;
      page = await scApi.loadNext<any>(next);
      pages += 1;
    }
  } catch {
    /* нет сети или сессии — попробуем при следующем запуске/лайке */
  } finally {
    likesSyncRunning = false;
  }
}

// --- Уже скачанные треки ---------------------------------------------------

/** Пачка треков, которую собрал `probeDownloadedTrack` и ждёт проверки. */
const probePending = new Map<number, { id: number; title: string; artist: string }>();
let probeTimer: number | null = null;

/** Одна проверка папки загрузок на всю пачку строк списка. */
function flushProbe(): void {
  probeTimer = null;
  const list = [...probePending.values()];
  probePending.clear();
  if (list.length === 0) return;

  void window.electronAPI
    ?.findDownloads?.(list)
    .then((result) => {
      const entries = Object.entries(result ?? {});
      if (entries.length === 0) return;

      const known = { ...useDownloadStore.getState().known };
      for (const [id, path] of entries) {
        known[Number(id)] = path;
      }
      useDownloadStore.setState({ known });
    })
    .catch(() => {});
}

/**
 * Отмечает трек для проверки «не скачан ли он уже».
 *
 * Строки списка вызывают её при появлении; запросы собираются в пачку
 * и уходят одним вызовом — сотня строк не означает сотню обращений к диску.
 */
export function probeDownloadedTrack(track: SCTrack): void {
  if (!track.id || !track.title) return;
  if (useDownloadStore.getState().known[track.id]) return;

  probePending.set(track.id, {
    id: track.id,
    title: track.title,
    artist: track.user?.username ?? "",
  });

  if (probeTimer === null) {
    probeTimer = window.setTimeout(flushProbe, 100);
  }
}

/** Путь к скачанному файлу трека — или null, если он ещё не скачан. */
export function useDownloadedTrack(track: SCTrack): string | null {
  const path = useDownloadStore((s) => s.known[track.id]);

  useEffect(() => {
    probeDownloadedTrack(track);
    // Проверяем один раз на трек: результат приходит в стор.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track.id]);

  return path ?? null;
}
