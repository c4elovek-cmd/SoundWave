/**
 * Продолжение музыки после перезапуска.
 *
 * Приложение закрывается целиком — вместе с ним пропадает и звук. Чтобы
 * после следующего запуска музыка включалась сама с того же места, здесь
 * хранится «снимок» последнего трека: сам трек, очередь, позиция и режим
 * очереди (перемешивание, повтор, волна).
 *
 * Снимок пишется на заметные события — смену трека, паузу, перемотку — и
 * обновляет позицию раз в несколько секунд, поэтому после жёсткого
 * выключения он недалёк от реального положения дел.
 */

import type { SCTrack, RepeatMode } from "../types/soundcloud";
import { logAction } from "./actionLog";

const STORAGE_KEY = "sw-resume";
/** Как часто обновляем позицию в снимке, пока музыка играет. */
export const RESUME_SAVE_INTERVAL_MS = 3000;

export interface ResumeSnapshot {
  track: SCTrack;
  queue: SCTrack[];
  index: number;
  /** Позиция в секундах. */
  position: number;
  shuffle: boolean;
  repeat: RepeatMode;
  /** Очередь — «Моя волна»: её после запуска нужно собрать заново. */
  wave: boolean;
}

let pending: ResumeSnapshot | null = null;
let lastSavedAt = 0;
/**
 * Восстановление идёт прямо сейчас: пока плеер занимает сохранённое место,
 * снимок не перезаписываем, иначе позиция обнулится раньше перемотки.
 */
let suspended = false;

function writeSnapshot(snapshot: ResumeSnapshot): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    lastSavedAt = Date.now();
  } catch {
    // localStorage мог переполниться — не страшно, снимок останется прошлым.
  }
}

/** Запомнить положение: сразу (смена трека, пауза) или в порядке очереди. */
export function scheduleResumeSave(snapshot: ResumeSnapshot, immediate = false): void {
  if (suspended) return;

  pending = snapshot;

  if (immediate) {
    writeSnapshot(snapshot);
    return;
  }

  const sinceSave = Date.now() - lastSavedAt;
  if (sinceSave >= RESUME_SAVE_INTERVAL_MS) writeSnapshot(snapshot);
}

/** Снимок больше не нужен — музыку не продолжаем. */
export function forgetResume(): void {
  pending = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* хранилище недоступно — нечего чистить */
  }
}

/** Что было в прошлый раз (для восстановления при запуске). */
export function readResumeSnapshot(): ResumeSnapshot | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as Partial<ResumeSnapshot>;
    const track = parsed.track as SCTrack | undefined;
    if (!track || typeof track.id !== "number") return null;

    const queue = Array.isArray(parsed.queue)
      ? (parsed.queue as SCTrack[]).filter((item) => item && typeof item.id === "number")
      : [];

    return {
      track,
      queue,
      index: typeof parsed.index === "number" ? parsed.index : 0,
      position: typeof parsed.position === "number" && parsed.position > 0 ? parsed.position : 0,
      shuffle: parsed.shuffle === true,
      repeat:
        parsed.repeat === "all" || parsed.repeat === "one" || parsed.repeat === "off"
          ? parsed.repeat
          : "off",
      wave: parsed.wave === true,
    };
  } catch {
    return null;
  }
}

interface RestoreOptions {
  play: (
    track: SCTrack,
    queue: SCTrack[],
    index: number,
    options?: { allowDrm?: boolean }
  ) => void;
  seekTo: (seconds: number) => void;
  setRepeat: (mode: RepeatMode) => void;
  toggleShuffle: () => void;
  isShuffled: () => boolean;
  /** Включить заново «Мою волну»; true — подборка собрана. */
  startWave: () => Promise<boolean>;
  /** Долив очереди сейчас за волной (даже если сама волна не стартовала). */
  hasWaveSource: () => boolean;
  /** Снова привязать волну к очереди после восстановления. */
  attachWave: () => void;
  /** Вход в SoundCloud уже есть — поток отдадут. */
  ready: () => boolean;
  /** Что-то уже играет (например, волна успела собраться). */
  isPlaying: () => boolean;
  /** Какой трек сейчас в плеере. */
  currentTrackId: () => number | undefined;
  /** Длительность уже известна — перемотка сработает. */
  hasDuration: () => boolean;
}

/**
 * Включает музыку с сохранённого места.
 *
 * Волна собирается заново, обычная очередь берётся из снимка целиком,
 * а если очереди нет — играет один трек.
 */
export async function restoreResumePlayback(options: RestoreOptions): Promise<void> {
  const snapshot = readResumeSnapshot();
  if (!snapshot) return;

  const waitFor = async (predicate: () => boolean, timeoutMs: number) => {
    const started = Date.now();
    while (!predicate() && Date.now() - started < timeoutMs) {
      await new Promise((resolve) => window.setTimeout(resolve, 200));
    }
    return predicate();
  };

  // Вход в аккаунт подтягивается асинхронно: без него SoundCloud не отдаст поток.
  if (!(await waitFor(options.ready, 15_000))) {
    logAction("resume.skipped", { reason: "not_logged_in" });
    return;
  }

  suspended = true;
  try {
    options.setRepeat(snapshot.repeat);
    if (snapshot.shuffle && !options.isShuffled()) options.toggleShuffle();

    // До метаданных длительность неизвестна, и перемотка не сработает:
    // ждём, пока плеер поймёт, сколько идёт трек, и только потом прыгаем.
    const seek = async () => {
      if (snapshot.position <= 0) return;

      const loaded = await waitFor(
        () => options.currentTrackId() === snapshot.track.id && options.hasDuration(),
        10_000
      );
      if (!loaded) return;

      options.seekTo(snapshot.position);
    };

    if (snapshot.wave && options.hasWaveSource()) {
      // Волна уже собирается сама (долив в очереди на месте) — не запускаем
      // её второй раз, иначе текущий трек начнётся с начала.
      logAction("resume.wave.playing", { id: snapshot.track.id });
      if (await waitFor(options.isPlaying, 8000)) {
        options.attachWave();
        await seek();
        return;
      }
    }

    // Очередь из снимка — на случай, если волну собрать не удалось.
    const queue = snapshot.queue.length > 0 ? snapshot.queue : [snapshot.track];
    const found = queue.findIndex((item) => item.id === snapshot.track.id);
    const index =
      snapshot.index >= 0 && snapshot.index < queue.length
        ? snapshot.index
        : found >= 0
          ? found
          : 0;

    const playSnapshot = async () => {
      logAction("resume.play", { id: snapshot.track.id, index, position: snapshot.position });
      // allowDrm: true — как при обычной игре из волны. Иначе `play` снимает
      // долив очереди, и волна обрывается на первом же треке.
      options.play(snapshot.track, queue, index, { allowDrm: true });
      if (snapshot.wave) options.attachWave();
      await seek();
    };

    if (snapshot.wave) {
      // В очереди волны ещё нет: собираем подборку. Текущий трек при этом
      // может остаться прежним (волна встала доливом) или подмениться —
      // в обоих случаях возвращаем сохранённый трек и его позицию.
      logAction("resume.wave", { id: snapshot.track.id });
      const started = await options.startWave();
      if (started && options.hasWaveSource()) {
        // playSnapshot сам привяжет волну к очереди.
        await playSnapshot();
        return;
      }
      // Волну собрать не удалось — играем сам трек напрямую.
    }

    await playSnapshot();
  } finally {
    suspended = false;
  }
}