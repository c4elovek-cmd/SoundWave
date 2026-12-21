/**
 * Стабилизация громкости: выравнивание треков по общему уровню.
 *
 * У SoundCloud в API нет поля громкости (loudness убрали), а волны
 * нормализованы по высоте, поэтому уровень приходится измерять по
 * самому сигналу. Модуль считает RMS по временной области AnalyserNode
 * и даёт коэффициент, который приводит трек к целевому уровню.
 *
 * Чистые функции — без DOM и Web Audio, чтобы тестироваться в node.
 */

/** Целевой RMS в линейной шкале (~ -14 dBFS). */
export const NORMALIZE_TARGET_RMS = 0.2;

/** Ниже этого RMS считаем трек «тихим» и не трогаем. */
export const NORMALIZE_MIN_RMS = 0.02;

/** Окно усреднения RMS, мс. */
export const NORMALIZE_WINDOW_MS = 3000;

/**
 * Коэффициент по измеренному RMS.
 *
 * Громче цели — ослабляем, тише — оставляем как есть (усилить нельзя:
 * итог всё равно ограничен 1).
 */
export function normalizationGainFromRms(rms: number): number {
  if (!Number.isFinite(rms) || rms <= NORMALIZE_MIN_RMS) return 1;

  const gain = NORMALIZE_TARGET_RMS / rms;
  return Math.max(0.25, Math.min(1, gain));
}

/**
 * Усредняет RMS по окну: экспоненциальное сглаживание с весом,
 * зависящим от длительности окна. `alpha` — доля нового замера.
 */
export function smoothRms(prev: number, sample: number, alpha: number): number {
  if (!Number.isFinite(sample) || sample <= 0) return prev;
  if (!Number.isFinite(prev) || prev <= 0) return sample;

  const a = Math.max(0, Math.min(1, alpha));
  return prev * (1 - a) + sample * a;
}

/** RMS по Float32Array временной области AnalyserNode (значения -1..1). */
export function rmsFromTimeDomain(samples: Float32Array): number {
  if (!samples || samples.length === 0) return 0;

  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}
