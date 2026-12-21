import { useSettingsStore } from "../stores/settingsStore";
import { ensureAudioGraph, getAudioGraph, isSafeToRoute } from "./audioGraph";

/**
 * Аудио-визуализатор: читает спектр из общего аудио-графа
 * (audioGraph.ts) и отдаёт его для отрисовки.
 *
 * Сам граф создаёт audioGraph — он же нужен стабилизации громкости,
 * а createMediaElementSource для одного элемента можно вызвать
 * только один раз.
 */

/** Элемент, звук которого сейчас идёт через контекст. */
let connected: HTMLAudioElement | null = null;
let freqData: Uint8Array | null = null;

/**
 * Привязывает текущий аудио-элемент плеера к общему графу.
 * Игнорируется, если визуализатор выключен.
 *
 * Через Web Audio пропускаем только «свои» источники: тот, что играет
 * через MediaSource (`blob:` — так работает hls.js), или помеченный
 * как CORS-совместимый. Кросс-доменный поток без CORS при таком
 * маршруте звучал бы тишиной — его пропускаем, визуализатор покажет
 * спокойную заглушку вместо спектра.
 */
export function bindVisualizerAudio(audio: HTMLAudioElement | null): void {
  connected = null;

  if (!audio || !useSettingsStore.getState().visualizerEnabled) return;
  if (!isSafeToRoute(audio)) return;

  const graph = ensureAudioGraph(audio);
  if (graph) connected = audio;
}

/**
 * Текущий спектр частот (0–255), либо null — слушать нечего
 * (выключен визуализатор, нет трека или контекст не поднялся).
 */
export function readVisualizerSpectrum(): Uint8Array | null {
  if (!connected || !useSettingsStore.getState().visualizerEnabled) {
    return null;
  }

  const graph = getAudioGraph(connected);
  if (!graph) return null;

  const analyser = graph.analyser;
  if (freqData?.length !== analyser.frequencyBinCount) {
    freqData = new Uint8Array(analyser.frequencyBinCount);
  }

  analyser.getByteFrequencyData(freqData);
  return freqData;
}
