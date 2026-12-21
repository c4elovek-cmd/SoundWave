import { isSafeToRoute, ensureAudioGraph, getAudioGraph } from "./audioGraph";
import {
  NORMALIZE_WINDOW_MS,
  normalizationGainFromRms,
  rmsFromTimeDomain,
  smoothRms,
} from "./normalize";

/**
 * Стабилизация громкости: подтягивает уровень текущего трека к общему.
 *
 * Работает поверх общего аудио-графа (audioGraph.ts): читает RMS из его
 * анализатора и плавно ведёт отдельный GainNode. Элементный volume не
 * трогается, поэтому плавные переходы и приглушение продолжают работать.
 *
 * Замер идёт только пока трек играет: на паузе таймер снимается, чтобы
 * не крутить пустой цикл в скрытом окне.
 */

/** Как часто снимаем RMS. */
const TICK_MS = 100;

/**
 * Доля нового замера в сглаженном RMS: за окно NORMALIZE_WINDOW_MS
 * набирается ровно одно окно усреднения. Медленно нарочно — иначе
 * громкость «дышит» в такт бочке.
 */
const RMS_ALPHA = TICK_MS / NORMALIZE_WINDOW_MS;

/** Постоянная времени сведения громкости к цели, с. */
const RAMP_SECONDS = 0.4;

interface NormalizerSession {
  audio: HTMLAudioElement;
  dispose: () => void;
}

let session: NormalizerSession | null = null;

/** Мягко возвращает ручку стабилизации в единицу. */
function resetGain(audio: HTMLAudioElement): void {
  const graph = getAudioGraph(audio);
  if (!graph) return;
  graph.normalizeGain.gain.setTargetAtTime(1, graph.ctx.currentTime, 0.15);
}

/**
 * Снимает текущую сессию. `reset` — вернуть ли ручку в единицу: уходящий
 * трек не трогаем, иначе его затухание станет громче на мгновение.
 */
function disposeSession(reset: boolean): void {
  if (!session) return;
  const current = session;
  session = null;
  current.dispose();
  if (reset) resetGain(current.audio);
}

/**
 * Подключает стабилизацию к элементу (или снимает её).
 *
 * `enabled` — текущее значение настройки: при выключении ручка плавно
 * возвращается к 1, при включении замер начинается сразу, если трек уже
 * играет. Источники без CORS не маршрутизируются — иначе звук пропадёт.
 *
 * Источник появляется позже создания элемента (HLS подключает MediaSource),
 * поэтому неудачная попытка не финальна: ждём метаданные и повторяем.
 */
export function attachVolumeNormalizer(
  audio: HTMLAudioElement | null,
  enabled: boolean
): void {
  const same = session?.audio === audio;
  if (same && enabled) return;
  // Смена трека: уходящий звук не выравниваем, он и так затухает.
  disposeSession(same);
  clearRetry();

  if (!audio || !enabled) return;
  if (bind(audio)) return;
  waitForSource(audio);
}

/** Пробует завести сессию; false — источник ещё нельзя пустить через Web Audio. */
function bind(audio: HTMLAudioElement): boolean {
  if (!isSafeToRoute(audio)) return false;

  const graph = ensureAudioGraph(audio);
  if (!graph) return false;

  const analyser = graph.analyser;
  const gain = graph.normalizeGain.gain;
  const buffer = new Float32Array(analyser.fftSize);
  let timer: ReturnType<typeof setInterval> | null = null;
  let rms = 0;

  const tick = () => {
    analyser.getFloatTimeDomainData(buffer);
    rms = smoothRms(rms, rmsFromTimeDomain(buffer), RMS_ALPHA);
    const target = normalizationGainFromRms(rms);
    gain.setTargetAtTime(target, graph.ctx.currentTime, RAMP_SECONDS);
  };

  const start = () => {
    tick();
    if (timer === null) timer = setInterval(tick, TICK_MS);
  };

  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  audio.addEventListener("playing", start);
  audio.addEventListener("pause", stop);
  audio.addEventListener("ended", stop);

  if (!audio.paused) start();

  session = {
    audio,
    dispose: () => {
      stop();
      audio.removeEventListener("playing", start);
      audio.removeEventListener("pause", stop);
      audio.removeEventListener("ended", stop);
    },
  };
  return true;
}

/** Элемент, для которого ждём появления пригодного источника. */
let waiting: { audio: HTMLAudioElement; cleanup: () => void } | null = null;

function clearRetry(): void {
  if (!waiting) return;
  const current = waiting;
  waiting = null;
  current.cleanup();
}

function waitForSource(audio: HTMLAudioElement): void {
  const retry = () => {
    if (waiting?.audio !== audio) return;
    if (!bind(audio)) return;
    clearRetry();
  };
  const events = ["loadedmetadata", "canplay", "playing"];
  for (const event of events) audio.addEventListener(event, retry);

  waiting = {
    audio,
    cleanup: () => {
      for (const event of events) audio.removeEventListener(event, retry);
    },
  };
}

/** Снимает стабилизацию с конкретного элемента (если она на нём). */
export function detachVolumeNormalizer(audio: HTMLAudioElement | null): void {
  if (waiting?.audio === audio) clearRetry();
  if (!audio || session?.audio !== audio) return;
  disposeSession(true);
}

/** Снимает стабилизацию с текущего элемента. */
export function stopVolumeNormalizer(): void {
  clearRetry();
  disposeSession(true);
}
