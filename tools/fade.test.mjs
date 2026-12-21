import assert from "node:assert/strict";
import test from "node:test";
import { Script, createContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Запуск из корня проекта: node --test tools/fade.test.mjs.
// Бандл остаётся в памяти; DOM, приложение и дополнительные зависимости не нужны.
const bundled = await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["src/lib/fade.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  logLevel: "silent",
});
const script = new Script(bundled.outputFiles[0].text, { filename: "fade.test.bundle.cjs" });
const settings = { fadeEnabled: true, fadeInMs: 4000, fadeOutMs: 4000 };
const cosineGain = (ratio) => (1 - Math.cos(Math.PI * ratio)) / 2;
const close = (actual, expected) => assert.ok(
  Math.abs(actual - expected) < 1e-10,
  `Ожидалось ${expected}, получено ${actual}`,
);

// Медиа-время меняется только явно: таймеры не изображают воспроизведение.
class FakeAudio extends EventTarget {
  currentTime = 0;
  duration = 100;
  paused = true;
  ended = false;
  muted = false;
  seeking = false;
  pauseCalls = 0;
  volumeWrites = 0;
  listeners = new Map();
  #volume = 1;

  constructor(values = {}) {
    super();
    Object.assign(this, values);
  }

  get volume() { return this.#volume; }
  set volume(value) {
    assert.ok(Number.isFinite(value) && value >= 0 && value <= 1, "Громкость должна лежать в [0, 1]");
    this.#volume = value;
    this.volumeWrites++;
  }

  addEventListener(type, listener, options) {
    super.addEventListener(type, listener, options);
    const registered = this.listeners.get(type) ?? new Set();
    registered.add(listener);
    this.listeners.set(type, registered);
  }

  removeEventListener(type, listener, options) {
    super.removeEventListener(type, listener, options);
    this.listeners.get(type)?.delete(listener);
  }

  get listenerCount() {
    return [...this.listeners.values()].reduce((sum, registered) => sum + registered.size, 0);
  }

  emit(type) {
    if (type === "playing") this.paused = false;
    if (type === "pause") this.paused = true;
    if (type === "ended") { this.ended = true; this.paused = true; }
    if (type === "seeking") this.seeking = true;
    if (type === "seeked") this.seeking = false;
    this.dispatchEvent(new Event(type));
  }

  pause() {
    this.pauseCalls++;
    this.emit("pause");
  }
}

// Свежий модуль на каждый тест изолирует карты контроллеров и затихающих треков.
// Управляемые часы позволяют проверить таймеры без ожиданий и гонок на медленном ПК.
function fixture(t) {
  let now = 0;
  let nextId = 1;
  const intervals = new Map();
  const module = { exports: {} };
  const context = createContext({
    module,
    exports: module.exports,
    performance: { now: () => now },
    setInterval(callback, delay) {
      assert.ok(delay > 0, "Интервал должен быть положительным");
      const id = nextId++;
      intervals.set(id, { callback, delay, due: now + delay });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
  });
  script.runInContext(context);
  const api = module.exports;
  const trackedAudio = [];
  const audio = (values) => {
    const result = new FakeAudio(values);
    trackedAudio.push(result);
    return result;
  };
  t.after(() => {
    api.stopRetiringAudio();
    for (const element of trackedAudio) api.disposeFade(element);
    assert.equal(intervals.size, 0, "После уборки не должно остаться таймеров");
    for (const element of trackedAudio) assert.equal(element.listenerCount, 0);
  });
  return {
    ...api,
    audio,
    get timerCount() { return intervals.size; },
    advance(ms) {
      const target = now + ms;
      let ticks = 0;
      while (true) {
        const next = [...intervals.entries()]
          .filter(([, interval]) => interval.due <= target)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        assert.ok(++ticks < 10000, "Таймер не должен зациклиться");
        const [id, interval] = next;
        now = interval.due;
        interval.due += interval.delay;
        interval.callback();
        if (!intervals.has(id)) continue;
      }
      now = target;
    },
  };
}

test("trackFadeGain: начало, середина и конец имеют полукосинусный профиль", (t) => {
  const { trackFadeGain } = fixture(t);
  for (const [time, expected] of [[0, 0], [1, cosineGain(0.25)], [2, 0.5], [4, 1], [50, 1], [96, 1], [98, 0.5], [99, cosineGain(0.25)], [100, 0]]) {
    close(trackFadeGain(time, 100, settings), expected);
  }
  assert.equal(trackFadeGain(-1, 100, settings), 0);
  assert.equal(trackFadeGain(101, 100, settings), 0);
});

test("trackFadeGain: отключение и нулевые/отрицательные интервалы", (t) => {
  const { trackFadeGain } = fixture(t);
  for (const time of [0, 50, 100]) {
    assert.equal(trackFadeGain(time, 100, { ...settings, fadeEnabled: false }), 1);
    assert.equal(trackFadeGain(time, 100, { ...settings, fadeInMs: 0, fadeOutMs: 0 }), 1);
    assert.equal(trackFadeGain(time, 100, { ...settings, fadeInMs: -10, fadeOutMs: -10 }), 1);
  }
  assert.equal(trackFadeGain(0, 100, { ...settings, fadeInMs: 0 }), 1);
  assert.equal(trackFadeGain(100, 100, { ...settings, fadeOutMs: 0 }), 1);
});

test("trackFadeGain: короткий трек ограничивает каждый край половиной длины", (t) => {
  const { trackFadeGain } = fixture(t);
  for (const [time, expected] of [[0, 0], [0.25, 0.5], [0.5, 1], [0.75, 0.5], [1, 0]]) {
    close(trackFadeGain(time, 1, settings), expected);
  }
  close(trackFadeGain(0.25, 1, { ...settings, fadeInMs: 20000, fadeOutMs: 10000 }), 0.5);
});

test("trackFadeGain: неизвестная длина оставляет вход и не включает хвост", (t) => {
  const { trackFadeGain } = fixture(t);
  for (const duration of [NaN, Infinity, 0, -1]) {
    assert.equal(trackFadeGain(0, duration, settings), 0);
    close(trackFadeGain(2, duration, settings), 0.5);
    assert.equal(trackFadeGain(4, duration, settings), 1);
    assert.equal(trackFadeGain(1000, duration, settings), 1);
  }
});

test("prepareTrackFade: тихий старт и все позиционные/метаданные события", (t) => {
  const f = fixture(t);
  const audio = f.audio({ duration: NaN });
  f.prepareTrackFade(audio, () => 0.8, () => settings);
  assert.equal(audio.volume, 0);
  assert.equal(f.timerCount, 0);
  assert.equal(audio.listenerCount, 8);
  let position = 1;
  for (const event of ["timeupdate", "seeking", "seeked", "loadedmetadata", "durationchange"]) {
    audio.currentTime = position;
    audio.emit(event);
    close(audio.volume, 0.8 * cosineGain(position / 4));
    position = position === 1 ? 2 : 1;
  }
  audio.duration = 1;
  audio.currentTime = 0.25;
  audio.emit("loadedmetadata");
  close(audio.volume, 0.4);
  audio.duration = 100;
  audio.currentTime = 98;
  audio.emit("durationchange");
  close(audio.volume, 0.4);
});

test("prepareTrackFade: playing запускает один таймер, пауза и буферизация не двигают фейд", (t) => {
  const f = fixture(t);
  const audio = f.audio({ currentTime: 1 });
  f.prepareTrackFade(audio, () => 0.8, () => settings);
  const initial = audio.volume;
  f.advance(500);
  close(audio.volume, initial);
  audio.emit("playing");
  audio.emit("playing");
  assert.equal(f.timerCount, 1);
  f.advance(100);
  close(audio.volume, initial);
  audio.emit("waiting");
  audio.emit("stalled");
  f.advance(500);
  close(audio.volume, initial);
  audio.currentTime = 2;
  f.advance(25);
  close(audio.volume, 0.4);
  audio.pause();
  assert.equal(f.timerCount, 0);
  f.advance(500);
  close(audio.volume, 0.4);
  audio.emit("playing");
  assert.equal(f.timerCount, 1);
  audio.emit("ended");
  assert.equal(f.timerCount, 0);
});

test("prepareTrackFade: seek пересчитывает по позиции без накопления времени", (t) => {
  const f = fixture(t);
  const audio = f.audio({ currentTime: 50 });
  f.prepareTrackFade(audio, () => 0.8, () => settings);
  close(audio.volume, 0.8);
  for (const [time, expected] of [[1, 0.8 * cosineGain(0.25)], [98, 0.4], [0, 0], [50, 0.8]]) {
    audio.currentTime = time;
    audio.emit("seeking");
    close(audio.volume, expected);
    f.advance(500);
    close(audio.volume, expected);
    audio.emit("seeked");
    close(audio.volume, expected);
  }
});

test("refreshPlaybackVolume: duck, mute и смена настроек не сбрасывают коэффициент", (t) => {
  const f = fixture(t);
  const audio = f.audio({ currentTime: 2 });
  let volume = 0.8;
  let currentSettings = settings;
  f.prepareTrackFade(audio, () => volume, () => currentSettings);
  close(audio.volume, 0.4);
  volume = 0.2;
  f.refreshPlaybackVolume(audio, 1);
  close(audio.volume, 0.1);
  audio.muted = true;
  f.refreshPlaybackVolume(audio, 1);
  close(audio.volume, 0.1);
  assert.equal(audio.muted, true);
  volume = 0.8;
  audio.muted = false;
  f.refreshPlaybackVolume(audio, 0);
  close(audio.volume, 0.4);
  currentSettings = { ...settings, fadeEnabled: false };
  f.refreshPlaybackVolume(audio, 0);
  close(audio.volume, 0.8);
  currentSettings = settings;
  f.refreshPlaybackVolume(audio, 1);
  close(audio.volume, 0.4);
  volume = 2;
  f.refreshPlaybackVolume(audio, 0);
  close(audio.volume, 0.5);
  volume = NaN;
  f.refreshPlaybackVolume(audio, 1);
  assert.equal(audio.volume, 0);
});

test("refreshPlaybackVolume: без контроллера используются безопасные границы fallback", (t) => {
  const f = fixture(t);
  const audio = f.audio();
  assert.doesNotThrow(() => f.refreshPlaybackVolume(null, 0.8));
  for (const [input, expected] of [[0.7, 0.7], [2, 1], [-1, 0], [NaN, 0], [Infinity, 0]]) {
    f.refreshPlaybackVolume(audio, input);
    assert.equal(audio.volume, expected);
  }
});

test("disposeFade: снимает таймер и слушатели, повторная подготовка заменяет контроллер", (t) => {
  const f = fixture(t);
  const audio = f.audio({ currentTime: 2 });
  f.prepareTrackFade(audio, () => 0.8, () => settings);
  audio.emit("playing");
  f.prepareTrackFade(audio, () => 0.3, () => settings);
  assert.equal(f.timerCount, 0);
  assert.equal(audio.listenerCount, 8);
  close(audio.volume, 0.15);
  audio.emit("playing");
  assert.equal(f.timerCount, 1);
  f.disposeFade(audio);
  f.disposeFade(audio);
  assert.equal(f.timerCount, 0);
  assert.equal(audio.listenerCount, 0);
  const writes = audio.volumeWrites;
  audio.currentTime = 50;
  for (const event of ["playing", "timeupdate", "seeking", "seeked", "loadedmetadata", "durationchange", "pause", "ended"]) audio.emit(event);
  f.advance(1000);
  assert.equal(audio.volumeWrites, writes);
  f.refreshPlaybackVolume(audio, 0.7);
  close(audio.volume, 0.7);
});

test("fadeOutAndStop: хвост плавный, pause и cleanup выполняются ровно один раз", (t) => {
  const f = fixture(t);
  const audio = f.audio({ currentTime: 50, paused: false });
  let cleaned = 0;
  f.prepareTrackFade(audio, () => 0.8, () => settings);
  audio.emit("playing");
  f.fadeOutAndStop(audio, 100, () => { cleaned++; });
  assert.equal(audio.listenerCount, 0);
  assert.equal(f.timerCount, 1);
  assert.equal(audio.pauseCalls, 0);
  assert.equal(cleaned, 0);
  for (const progress of [0.25, 0.5, 0.75, 1]) {
    f.advance(25);
    close(audio.volume, 0.8 * (1 + Math.cos(Math.PI * progress)) / 2);
    if (progress < 1) assert.equal(cleaned, 0);
  }
  assert.equal(audio.pauseCalls, 1);
  assert.equal(audio.paused, true);
  assert.equal(cleaned, 1);
  assert.equal(f.timerCount, 0);
  f.stopRetiringAudio();
  f.stopRetiringAudio();
  f.advance(1000);
  assert.equal(audio.pauseCalls, 1);
  assert.equal(cleaned, 1);
});

test("fadeOutAndStop: неслышимый/остановленный трек и нулевой интервал убираются сразу", (t) => {
  const f = fixture(t);
  for (const [values, duration] of [[{ paused: true }, 100], [{ ended: true }, 100], [{ muted: true }, 100], [{ volume: 0 }, 100], [{}, 0], [{}, -1]]) {
    const audio = f.audio({ paused: false, volume: 0.8, ...values });
    let cleaned = 0;
    f.fadeOutAndStop(audio, duration, () => { cleaned++; });
    assert.equal(cleaned, 1);
    assert.equal(audio.pauseCalls, 1);
    assert.equal(f.timerCount, 0);
    f.stopRetiringAudio();
    f.advance(200);
    assert.equal(cleaned, 1);
    assert.equal(audio.pauseCalls, 1);
  }
});

test("stopRetiringAudio: принудительно завершает все хвосты и допускает повторную уборку", (t) => {
  const f = fixture(t);
  const audios = [f.audio({ paused: false, volume: 0.8 }), f.audio({ paused: false, volume: 0.6 })];
  const cleaned = [0, 0];
  audios.forEach((audio, index) => f.fadeOutAndStop(audio, 100, () => { cleaned[index]++; }));
  assert.equal(f.timerCount, 2);
  f.advance(25);
  f.stopRetiringAudio();
  assert.equal(f.timerCount, 0);
  assert.deepEqual(cleaned, [1, 1]);
  audios.forEach((audio) => assert.equal(audio.pauseCalls, 1));
  f.stopRetiringAudio();
  f.advance(1000);
  assert.deepEqual(cleaned, [1, 1]);
  audios.forEach((audio) => assert.equal(audio.pauseCalls, 1));
});

test("быстрое переключение: предыдущий хвост убран до запуска следующего", (t) => {
  const f = fixture(t);
  const audios = Array.from({ length: 3 }, () => f.audio({ paused: false, volume: 0.8 }));
  const cleaned = [0, 0, 0];
  for (let index = 0; index < audios.length; index++) {
    f.stopRetiringAudio();
    if (index > 0) {
      assert.equal(cleaned[index - 1], 1);
      assert.equal(audios[index - 1].pauseCalls, 1);
    }
    assert.equal(audios[index].pauseCalls, 0);
    f.fadeOutAndStop(audios[index], 100, () => { cleaned[index]++; });
    assert.equal(f.timerCount, 1);
    f.advance(25);
  }
  f.stopRetiringAudio();
  f.advance(1000);
  assert.equal(f.timerCount, 0);
  assert.deepEqual(cleaned, [1, 1, 1]);
  audios.forEach((audio) => assert.equal(audio.pauseCalls, 1));
});
