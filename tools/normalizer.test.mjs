import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Запуск из корня проекта: node --test tools/normalizer.test.mjs.
// Web Audio и <audio> подменены минимальными заглушками, DOM не нужен.
const bundled = await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["src/lib/normalizer.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  logLevel: "silent",
});
const code = bundled.outputFiles[0].text;

/** Заглушка <audio>: события раздаём вручную, звук не нужен. */
class FakeAudio extends EventTarget {
  currentSrc = "blob:fake";
  src = "blob:fake";
  crossOrigin = "anonymous";
  paused = true;
  ended = false;
}

class FakeAnalyser {
  fftSize = 2048;
  smoothingTimeConstant = 0;
  frequencyBinCount = 1024;
  amplitude = 1;
  reads = 0;

  connect() {}

  getFloatTimeDomainData(buffer) {
    this.reads++;
    for (let i = 0; i < buffer.length; i++) {
      buffer[i] = this.amplitude * Math.sin((2 * Math.PI * 4 * i) / buffer.length);
    }
  }
}

class FakeGain {
  connect() {}
  constructor(registry) {
    this.gain = {
      value: 1,
      targets: registry,
      setTargetAtTime(value) {
        this.value = value;
        this.targets.push(value);
      },
    };
  }
}

class FakeAudioContext {
  constructor() {
    this.state = "running";
    this.currentTime = 0;
    this.destination = {};
    FakeAudioContext.created++;
  }
  createMediaElementSource() {
    return { connect() {} };
  }
  createAnalyser() {
    const analyser = new FakeAnalyser();
    FakeAudioContext.analysers.push(analyser);
    return analyser;
  }
  createGain() {
    const gain = new FakeGain(FakeAudioContext.targets);
    return gain;
  }
  resume() {
    return Promise.resolve();
  }
}
FakeAudioContext.created = 0;
FakeAudioContext.analysers = [];
FakeAudioContext.targets = [];

const previousContext = globalThis.AudioContext;
globalThis.AudioContext = FakeAudioContext;
test.after(() => {
  globalThis.AudioContext = previousContext;
});

function load() {
  const module = { exports: {} };
  new Function("module", "exports", code)(module, module.exports);
  return module.exports;
}

/** Свежие счётчики на каждый бандл. */
function reset() {
  FakeAudioContext.created = 0;
  FakeAudioContext.analysers = [];
  FakeAudioContext.targets = [];
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("attachVolumeNormalizer: замер идёт только во время воспроизведения", async () => {
  const { attachVolumeNormalizer, stopVolumeNormalizer } = load();
  reset();

  const audio = new FakeAudio();
  audio.paused = true;
  attachVolumeNormalizer(audio, true);

  const analyser = FakeAudioContext.analysers.at(-1);
  assert.ok(analyser, "анализатор общего графа должен быть создан");
  // На паузе замеров нет.
  await wait(250);
  assert.equal(analyser.reads, 0);

  // Пошло воспроизведение — пошли замеры.
  audio.paused = false;
  audio.dispatchEvent(new Event("playing"));
  await wait(350);
  assert.ok(analyser.reads >= 2, `ожидались замеры, получено ${analyser.reads}`);

  stopVolumeNormalizer();
});

test("attachVolumeNormalizer: громкий трек ослабляется, но плавно", async () => {
  const { attachVolumeNormalizer, stopVolumeNormalizer } = load();
  reset();

  const audio = new FakeAudio();
  audio.paused = false;
  FakeAudioContext.analysers = [];
  attachVolumeNormalizer(audio, true);

  const analyser = FakeAudioContext.analysers.at(-1);
  analyser.amplitude = 1; // RMS ≈ 0.707, заметно громче цели
  audio.dispatchEvent(new Event("playing"));
  // Окно усреднения — три секунды, ждём его набора.
  await wait(3500);
  // Снимок до остановки: остановка сама мягко возвращает ручку к единице.
  const targets = FakeAudioContext.targets.slice();
  stopVolumeNormalizer();

  assert.ok(targets.length >= 3, `ожидались шаги сведения, получено ${targets.length}`);
  // Громкость едет только вниз и не ниже своего нижнего предела.
  for (let i = 0; i < targets.length; i++) {
    assert.ok(targets[i] >= 0.25 && targets[i] <= 1, `цель вне диапазона: ${targets[i]}`);
    if (i > 0) assert.ok(targets[i] <= targets[i - 1] + 1e-9, "громкость не должна прыгать вверх");
  }
  assert.ok(targets.at(-1) < 0.6, `трек должен заметно ослабнуть, получено ${targets.at(-1)}`);
});

test("attachVolumeNormalizer: пауза останавливает замеры", async () => {
  const { attachVolumeNormalizer, stopVolumeNormalizer } = load();
  reset();

  const audio = new FakeAudio();
  audio.paused = false;
  attachVolumeNormalizer(audio, true);
  const analyser = FakeAudioContext.analysers.at(-1);
  audio.dispatchEvent(new Event("playing"));
  await wait(250);
  const beforePause = analyser.reads;
  assert.ok(beforePause > 0);

  audio.paused = true;
  audio.dispatchEvent(new Event("pause"));
  await wait(300);
  assert.equal(analyser.reads, beforePause, "на паузе таймер должен быть снят");

  stopVolumeNormalizer();
});

test("attachVolumeNormalizer: выключение возвращает ручку к единице", async () => {
  const { attachVolumeNormalizer } = load();
  reset();

  const audio = new FakeAudio();
  audio.paused = false;
  attachVolumeNormalizer(audio, true);
  FakeAudioContext.analysers.at(-1).amplitude = 1;
  audio.dispatchEvent(new Event("playing"));
  await wait(3500);
  assert.ok(
    FakeAudioContext.targets.at(-1) < 1,
    "перед выключением трек должен быть уже ослаблен"
  );

  // Пользователь выключил настройку на ходу — громкость возвращается.
  attachVolumeNormalizer(audio, false);
  assert.equal(FakeAudioContext.targets.at(-1), 1);

  // И замеры прекращены.
  const reads = FakeAudioContext.analysers.at(-1).reads;
  await wait(250);
  assert.equal(FakeAudioContext.analysers.at(-1).reads, reads);
});

test("attachVolumeNormalizer: кросс-доменный поток без CORS не маршрутизируется", () => {
  const { attachVolumeNormalizer } = load();
  reset();

  const audio = new FakeAudio();
  audio.currentSrc = "https://cf-hls-media.sndcdn.com/playlist/x.m3u8";
  audio.src = audio.currentSrc;
  audio.crossOrigin = null;
  audio.paused = false;

  attachVolumeNormalizer(audio, true);
  // Граф не строится: маршрутизация без CORS дала бы тишину.
  assert.equal(FakeAudioContext.created, 0);
  assert.equal(FakeAudioContext.analysers.length, 0);
});

test("attachVolumeNormalizer: пустой источник — ждём и подключаемся позже", async () => {
  const { attachVolumeNormalizer, stopVolumeNormalizer } = load();
  reset();

  // Так выглядит новый элемент до получения потока: src ещё нет.
  const audio = new FakeAudio();
  audio.currentSrc = "";
  audio.src = "";
  audio.crossOrigin = null;
  audio.paused = false;
  attachVolumeNormalizer(audio, true);
  assert.equal(FakeAudioContext.created, 0, "без источника граф не строим");

  // HLS подключает MediaSource — источник стал blob:.
  audio.currentSrc = "blob:https://soundcloud.com/abc";
  audio.src = audio.currentSrc;
  audio.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(FakeAudioContext.created, 1, "после появления blob: граф должен создаться");

  const analyser = FakeAudioContext.analysers.at(-1);
  analyser.amplitude = 1;
  audio.dispatchEvent(new Event("playing"));
  await wait(250);
  assert.ok(analyser.reads > 0, "замеры должны идти после подключения");

  stopVolumeNormalizer();
});

test("attachVolumeNormalizer: повторное включение не плодит сессии", async () => {
  const { attachVolumeNormalizer, stopVolumeNormalizer } = load();
  reset();

  const audio = new FakeAudio();
  audio.paused = false;
  attachVolumeNormalizer(audio, true);
  attachVolumeNormalizer(audio, true);
  audio.dispatchEvent(new Event("playing"));
  await wait(300);
  const reads = FakeAudioContext.analysers.at(-1).reads;

  // Один и тот же элемент с той же настройкой — второй таймер не появляется.
  await wait(30);
  const after = FakeAudioContext.analysers.at(-1).reads;
  assert.ok(after - reads <= 2, `замеров слишком много: ${after - reads}`);

  stopVolumeNormalizer();
  assert.equal(FakeAudioContext.analysers.length, 1, "граф строится один раз на элемент");
});
