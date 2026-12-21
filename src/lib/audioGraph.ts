/**
 * Общий аудио-граф плеера: один AudioContext и один MediaElementSource
 * на элемент <audio>, общий для визуализатора и стабилизации громкости.
 *
 * createMediaElementSource можно вызвать для элемента только один раз,
 * поэтому оба потребителя берут узлы отсюда, а не создают свои.
 *
 * Граф: source → analyser → gain → destination.
 * Анализатор нужен и картинке, и замеру RMS; gain — ручка громкости
 * стабилизации (элементный volume при этом продолжает работать как
 * обычно, поэтому фейды и приглушение не ломаются).
 */

/** Безопасно ли пускать источник через Web Audio без риска тишины. */
export function isSafeToRoute(audio: HTMLAudioElement): boolean {
  const src = audio.currentSrc || audio.src || "";
  return src.startsWith("blob:") || audio.crossOrigin === "anonymous";
}

interface GraphNodes {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  analyser: AnalyserNode;
  /** Ручка стабилизации громкости. */
  normalizeGain: GainNode;
}

let audioCtx: AudioContext | null = null;
const graphs = new WeakMap<HTMLAudioElement, GraphNodes>();

function ensureContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  audioCtx ??= new AudioContext();
  if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => undefined);
  return audioCtx;
}

/**
 * Подключает элемент к общему графу. Возвращает узлы или null, если
 * источник нельзя пускать через Web Audio (тишина) либо контекст
 * недоступен. Повторный вызов для того же элемента безопасен.
 */
export function ensureAudioGraph(audio: HTMLAudioElement): GraphNodes | null {
  const existing = graphs.get(audio);
  if (existing) return existing;
  if (!isSafeToRoute(audio)) return null;

  try {
    const ctx = ensureContext();
    if (!ctx) return null;

    const source = ctx.createMediaElementSource(audio);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.82;

    const normalizeGain = ctx.createGain();
    normalizeGain.gain.value = 1;

    source.connect(analyser);
    analyser.connect(normalizeGain);
    normalizeGain.connect(ctx.destination);

    const nodes: GraphNodes = { ctx, source, analyser, normalizeGain };
    graphs.set(audio, nodes);
    return nodes;
  } catch (e) {
    console.warn("Аудио-граф недоступен:", e);
    return null;
  }
}

/** Граф элемента, если он уже подключён. */
export function getAudioGraph(audio: HTMLAudioElement): GraphNodes | null {
  return graphs.get(audio) ?? null;
}

/**
 * Отключает граф старого элемента: destination больше не держит
 * MediaElementSource, и audio вместе с узлами освобождается сборщиком.
 */
export function releaseAudioGraph(audio: HTMLAudioElement | null): void {
  if (!audio) return;
  const nodes = graphs.get(audio);
  if (!nodes) return;
  graphs.delete(audio);
  try {
    nodes.source.disconnect();
    nodes.analyser.disconnect();
    nodes.normalizeGain.disconnect();
  } catch {
    // Узлы могли быть уже отключены — не страшно.
  }
}
