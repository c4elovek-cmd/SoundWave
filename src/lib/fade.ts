/** Плавная громкость треков без изменения пользовательского ползунка. */
export interface FadeSettings {
  fadeEnabled: boolean;
  fadeInMs: number;
  fadeOutMs: number;
}

interface FadeController {
  refresh: () => void;
  dispose: () => void;
}

const controllers = new Map<HTMLAudioElement, FadeController>();
const retiring = new Map<HTMLAudioElement, () => void>();

function clamp(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** Коэффициент по позиции звука: перемотка, пауза и буферизация его не сдвигают. */
export function trackFadeGain(time: number, duration: number, settings: FadeSettings): number {
  if (!settings.fadeEnabled) return 1;
  const limit = Number.isFinite(duration) && duration > 0 ? duration / 2 : Infinity;
  const head = Math.min(Math.max(0, settings.fadeInMs / 1000), limit);
  const tail = Math.min(Math.max(0, settings.fadeOutMs / 1000), limit);
  const fadeIn = head > 0 ? clamp(time / head) : 1;
  const fadeOut = tail > 0 && Number.isFinite(duration) && duration > 0
    ? clamp((duration - time) / tail)
    : 1;
  // Полукосинус мягко начинает и заканчивает изменение громкости.
  const linear = Math.min(fadeIn, fadeOut);
  return (1 - Math.cos(Math.PI * linear)) / 2;
}

/** Подключается до публикации audio в сторе: приглушение не сбивает тихий старт. */
export function prepareTrackFade(
  audio: HTMLAudioElement,
  getVolume: () => number,
  getSettings: () => FadeSettings
): void {
  disposeFade(audio);
  let timer: ReturnType<typeof setInterval> | null = null;
  const refresh = () => {
    const value = clamp(getVolume()) * trackFadeGain(audio.currentTime, audio.duration, getSettings());
    if (Math.abs(audio.volume - value) > 0.00001) audio.volume = value;
  };
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    refresh();
  };
  const start = () => {
    refresh();
    if (timer === null) timer = setInterval(refresh, 25);
  };
  const refreshEvents = ["timeupdate", "seeking", "seeked", "loadedmetadata", "durationchange"];
  for (const event of refreshEvents) audio.addEventListener(event, refresh);
  audio.addEventListener("playing", start);
  audio.addEventListener("pause", stop);
  audio.addEventListener("ended", stop);
  controllers.set(audio, {
    refresh,
    dispose: () => {
      if (timer !== null) clearInterval(timer);
      for (const event of refreshEvents) audio.removeEventListener(event, refresh);
      audio.removeEventListener("playing", start);
      audio.removeEventListener("pause", stop);
      audio.removeEventListener("ended", stop);
    },
  });
  refresh();
}

export function refreshPlaybackVolume(audio: HTMLAudioElement | null, fallbackVolume: number): void {
  if (!audio) return;
  const controller = controllers.get(audio);
  if (controller) controller.refresh();
  else audio.volume = clamp(fallbackVolume);
}

export function disposeFade(audio: HTMLAudioElement): void {
  controllers.get(audio)?.dispose();
  controllers.delete(audio);
}

/** Короткий хвост при ручной смене; HLS освобождаем только после затухания. */
export function fadeOutAndStop(audio: HTMLAudioElement, durationMs: number, cleanup: () => void): void {
  disposeFade(audio);
  const from = audio.volume;
  const started = performance.now();
  let timer: ReturnType<typeof setInterval> | null = null;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timer !== null) clearInterval(timer);
    retiring.delete(audio);
    audio.pause();
    cleanup();
  };
  if (durationMs <= 0 || audio.paused || audio.ended || audio.muted || from <= 0) {
    finish();
    return;
  }
  retiring.set(audio, finish);
  timer = setInterval(() => {
    const progress = clamp((performance.now() - started) / durationMs);
    audio.volume = from * (1 + Math.cos(Math.PI * progress)) / 2;
    if (progress >= 1) finish();
  }, 25);
}

/** Быстрая смена треков, пауза и mute не оставляют забытый звук на фоне. */
export function stopRetiringAudio(): void {
  for (const finish of [...retiring.values()]) finish();
}
