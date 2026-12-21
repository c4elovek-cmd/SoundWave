import assert from "node:assert/strict";
import test from "node:test";
import { Script, createContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Запуск из корня проекта: node --test tools/normalize.test.mjs.
// Бандл остаётся в памяти; сторы и Web Audio не нужны — модуль чистый.
const bundled = await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["src/lib/normalize.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  logLevel: "silent",
});
const script = new Script(bundled.outputFiles[0].text, { filename: "normalize.test.bundle.cjs" });

function load() {
  const module = { exports: {} };
  script.runInContext(createContext({ module, exports: module.exports }));
  return module.exports;
}

const close = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `Ожидалось ${expected}, получено ${actual}`);

/** Синус заданной амплитуды — как реальный сигнал в буфере анализатора. */
function sine(amplitude, length = 2048, cycles = 4) {
  const data = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    data[i] = amplitude * Math.sin((2 * Math.PI * cycles * i) / length);
  }
  return data;
}

test("normalizationGainFromRms: громче цели — ослабляем, тише — не трогаем", () => {
  const { normalizationGainFromRms, NORMALIZE_TARGET_RMS, NORMALIZE_MIN_RMS } = load();

  // Ровно цель — коэффициент 1.
  close(normalizationGainFromRms(NORMALIZE_TARGET_RMS), 1);
  // Вдвое громче цели — вдвое тише.
  close(normalizationGainFromRms(NORMALIZE_TARGET_RMS * 2), 0.5);
  // Вчетверо громче — вчетверо тише (пока не упёрлись в нижний предел).
  close(normalizationGainFromRms(NORMALIZE_TARGET_RMS * 4), 0.25);
  // Тихий трек и трек на пороге — без изменений: усилить нельзя.
  close(normalizationGainFromRms(NORMALIZE_TARGET_RMS / 2), 1);
  close(normalizationGainFromRms(NORMALIZE_MIN_RMS), 1);
  close(normalizationGainFromRms(NORMALIZE_MIN_RMS / 10), 1);
});

test("normalizationGainFromRms: нижний предел и защита от мусора", () => {
  const { normalizationGainFromRms } = load();

  // Очень громкий трек не глушим в ноль — не тише 0.25.
  close(normalizationGainFromRms(1), 0.25);
  close(normalizationGainFromRms(50), 0.25);
  // Сломанный замер громкость не трогает.
  assert.equal(normalizationGainFromRms(NaN), 1);
  assert.equal(normalizationGainFromRms(Infinity), 1);
  assert.equal(normalizationGainFromRms(-Infinity), 1);
  assert.equal(normalizationGainFromRms(-0.5), 1);
  assert.equal(normalizationGainFromRms(undefined), 1);
  assert.equal(normalizationGainFromRms(null), 1);
  assert.equal(normalizationGainFromRms("0.5"), 1);
  // Ноль (тишина, контекст на паузе) — нейтрально.
  assert.equal(normalizationGainFromRms(0), 1);
  // Результат всегда в допустимом диапазоне.
  for (const rms of [0.001, 0.02, 0.05, 0.2, 0.35, 0.7, 1]) {
    const gain = normalizationGainFromRms(rms);
    assert.ok(gain >= 0.25 && gain <= 1, `gain=${gain} при rms=${rms}`);
  }
});

test("rmsFromTimeDomain: считает RMS по буферу анализатора", () => {
  const { rmsFromTimeDomain } = load();

  // Полная синусоида: RMS = амплитуда / √2.
  close(rmsFromTimeDomain(sine(1)), Math.SQRT1_2);
  close(rmsFromTimeDomain(sine(0.5)), 0.5 * Math.SQRT1_2);
  // Постоянный сигнал: RMS равен самому значению.
  close(rmsFromTimeDomain(Float32Array.from([0.5, 0.5, 0.5, 0.5])), 0.5);
  close(rmsFromTimeDomain(Float32Array.from([-0.5, -0.5])), 0.5);
  // Тишина и пустые данные.
  close(rmsFromTimeDomain(new Float32Array(1024)), 0);
  assert.equal(rmsFromTimeDomain(new Float32Array(0)), 0);
  assert.equal(rmsFromTimeDomain(null), 0);
  assert.equal(rmsFromTimeDomain(undefined), 0);
});

test("smoothRms: экспоненциальное сглаживание и защита от мусора", () => {
  const { smoothRms } = load();

  // Первый замер задаёт старт.
  close(smoothRms(0, 0.4, 0.25), 0.4);
  close(smoothRms(NaN, 0.4, 0.25), 0.4);
  // alpha = 1 — берём новый замер целиком, alpha = 0 — держим старый.
  close(smoothRms(0.4, 0.2, 1), 0.2);
  close(smoothRms(0.4, 0.2, 0), 0.4);
  // Обычный шаг: 75% старого + 25% нового.
  close(smoothRms(0.4, 0.2, 0.25), 0.35);
  // alpha вне [0, 1] зажимается.
  close(smoothRms(0.4, 0.2, 5), 0.2);
  close(smoothRms(0.4, 0.2, -1), 0.4);
  // Мусор в замере не портит накопленное значение.
  close(smoothRms(0.4, NaN, 0.25), 0.4);
  close(smoothRms(0.4, 0, 0.25), 0.4);
  close(smoothRms(0.4, -0.2, 0.25), 0.4);
});

test("сглаженный RMS сходится к реальному уровню трека", () => {
  const { rmsFromTimeDomain, smoothRms, normalizationGainFromRms, NORMALIZE_TARGET_RMS } = load();

  const sample = rmsFromTimeDomain(sine(0.8));
  let rms = 0;
  for (let i = 0; i < 40; i++) rms = smoothRms(rms, sample, 0.25);

  // После десятка замеров сглаженное значение совпадает с реальным.
  close(rms, sample);
  const gain = normalizationGainFromRms(rms);
  // Итоговый уровень после стабилизации — целевой.
  close(rms * gain, NORMALIZE_TARGET_RMS);
  assert.ok(gain < 1, "громкий трек действительно тише с настройкой");
});

test("тихий трек стабилизация не усиливает — уровень остаётся исходным", () => {
  const { rmsFromTimeDomain, normalizationGainFromRms } = load();

  const rms = rmsFromTimeDomain(sine(0.02));
  const gain = normalizationGainFromRms(rms);
  close(gain, 1);
  close(rms * gain, rms);
});
