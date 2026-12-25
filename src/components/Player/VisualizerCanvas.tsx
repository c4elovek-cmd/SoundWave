import { useEffect, useRef } from "react";
import { usePlayerStore } from "../../stores/playerStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { bindVisualizerAudio, readVisualizerSpectrum } from "../../lib/visualizer";
import { isWindowActive, subscribeWindowActive } from "../../lib/windowActivity";
import "./VisualizerCanvas.css";

/**
 * Визуализатор спектра звука в панели плеера.
 *
 * Данные берём из Web Audio через общую звуковую цепочку: подключение,
 * чтение спектра (анализ) и каналы — всё делается в visualizer.ts.
 * Частота обновления ограничена 30 кадрами в секунду, на паузе и при
 * неактивном окне цикл полностью останавливается — в покое не тратит
 * ни CPU, ни GPU.
 */
export default function VisualizerCanvas() {
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const audio = usePlayerStore((s) => s.audio);
  const enabled = useSettingsStore((s) => s.visualizerEnabled);
  const style = useSettingsStore((s) => s.visualizerStyle);
  const height = useSettingsStore((s) => s.visualizerHeight);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Визуализатор не перерисовывается на паузе/в фоне — статус «играет»
  // читаем из ref, чтобы не пересоздавать цикл на каждый чих.
  const playingRef = useRef(isPlaying);
  playingRef.current = isPlaying;

  // Подключаем текущий звук к анализатору: при смене трека, загрузке
  // метаданных и возобновлении воспроизведения.
  useEffect(() => {
    if (!enabled) return;

    bindVisualizerAudio(audio);

    // У hls.js поток бывает blob: — при смене источника пробуем
    // подключить заново уже после появления метаданных.
    const retry = () => bindVisualizerAudio(audio);
    audio?.addEventListener("loadedmetadata", retry);
    audio?.addEventListener("canplay", retry);
    audio?.addEventListener("playing", retry);

    return () => {
      audio?.removeEventListener("loadedmetadata", retry);
      audio?.removeEventListener("canplay", retry);
      audio?.removeEventListener("playing", retry);
    };
  }, [audio, enabled, isPlaying, currentTrack?.id]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !enabled) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let retryTimer = 0;
    let disposed = false;
    let active = isWindowActive();

    // Цвет берём из CSS-переменных один раз (и при смене темы), а не
    // getComputedStyle на каждом кадре.
    let color = "#6c8cff";
    const readColor = () => {
      const cs = getComputedStyle(canvas);
      color =
        cs.getPropertyValue("--visualizer-color").trim() ||
        cs.getPropertyValue("--accent").trim() ||
        "#6c8cff";
    };
    readColor();

    // На HiDPI-экранах рисуем в 1x: визуализатор полупрозрачный и
    // размытый, а пикселей становится в 4 раза меньше.
    const dpr = Math.min(window.devicePixelRatio || 1, 1);
    let gradient: CanvasGradient | null = null;
    let gradientKey = "";
    let bars: number[] = [];
    let lastDraw = 0;

    const ensureGradient = (w: number, h: number) => {
      const key = `${w}:${h}:${color}`;
      if (gradient && gradientKey === key) return;
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, color);
      grad.addColorStop(1, withAlpha(ctx, color, 0.15));
      gradient = grad;
      gradientKey = key;
    };

    const idleBars = () =>
      Array.from({ length: 48 }, (_, i) =>
        0.06 + Math.abs(Math.sin(i / 7)) * 0.14
      );

    /** Статичный кадр: пауза или нет спектра (без бесконечной анимации). */
    const drawStatic = (spectrum: Uint8Array | null) => {
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      if (spectrum) {
        ctx.globalAlpha = 0.18;
        ctx.fillStyle = color;
        ctx.fillRect(0, h / 2 - 1, w, 2);
        ctx.globalAlpha = 1;
        return;
      }

      ctx.globalAlpha = 0.22;
      drawBars(ctx, w, h, idleBars(), color, style, null);
      ctx.globalAlpha = 1;
    };

    const drawLive = (spectrum: Uint8Array) => {
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      // Берём спектр до ~75% частот: выше — почти тишина.
      const usable = Math.floor(spectrum.length * 0.75);
      const count = Math.min(64, Math.max(24, Math.floor(w / (12 * dpr))));

      const target: number[] = [];
      for (let i = 0; i < count; i++) {
        const from = Math.floor(Math.pow(i / count, 1.6) * usable);
        const to = Math.max(from + 1, Math.floor(Math.pow((i + 1) / count, 1.6) * usable));
        let peak = 0;
        for (let j = from; j < to && j < usable; j++) {
          if (spectrum[j] > peak) peak = spectrum[j];
        }
        target.push((peak / 255) ** 1.15);
      }

      if (bars.length !== count) bars = target.slice();
      for (let i = 0; i < count; i++) {
        bars[i] += (target[i] - bars[i]) * (target[i] > bars[i] ? 0.5 : 0.16);
      }

      ensureGradient(w, h);
      drawBars(ctx, w, h, bars, color, style, gradient);
    };

    const tick = (now: number) => {
      raf = 0;
      if (disposed || !active || !playingRef.current) return;

      if (now - lastDraw < 33) {
        raf = requestAnimationFrame(tick);
        return;
      }
      lastDraw = now;

      const spectrum = readVisualizerSpectrum();
      if (!spectrum) {
        // Звук ещё не подключён или источник без CORS — рисуем
        // статичную линию и изредка проверяем снова, без 60 fps.
        drawStatic(null);
        retryTimer = window.setTimeout(() => {
          retryTimer = 0;
          start();
        }, 500);
        return;
      }

      drawLive(spectrum);
      raf = requestAnimationFrame(tick);
    };

    const start = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      if (retryTimer) {
        window.clearTimeout(retryTimer);
        retryTimer = 0;
      }
      if (disposed || !active || !playingRef.current) {
        drawStatic(readVisualizerSpectrum());
        return;
      }
      lastDraw = performance.now() - 33;
      raf = requestAnimationFrame(tick);
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width === w && canvas.height === h) return;
      canvas.width = w;
      canvas.height = h;
      bars = [];
      gradient = null;
      if (!playingRef.current || !active) drawStatic(readVisualizerSpectrum());
    };

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    start();
    const offActivity = subscribeWindowActive((next) => {
      active = next;
      if (active && playingRef.current) start();
      else {
        cancelAnimationFrame(raf);
        raf = 0;
        if (retryTimer) {
          window.clearTimeout(retryTimer);
          retryTimer = 0;
        }
        drawStatic(readVisualizerSpectrum());
      }
    });

    // Смена темы/стиля может поменять --visualizer-color.
    const themeObserver = new MutationObserver(() => {
      readColor();
      gradient = null;
      if (!playingRef.current || !active) drawStatic(null);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-style"],
    });

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      if (retryTimer) window.clearTimeout(retryTimer);
      observer.disconnect();
      themeObserver.disconnect();
      offActivity();
    };
  }, [enabled, style, height, isPlaying, currentTrack?.id]);

  if (!enabled || !currentTrack) return null;

  return (
    <canvas
      ref={canvasRef}
      className="visualizer-canvas"
      style={{ height }}
      aria-hidden="true"
    />
  );
}

/** Рисует столбики или волну спектра. */
function drawBars(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  bars: number[],
  color: string,
  style: "bars" | "mirror" | "wave",
  gradient: CanvasGradient | null
) {
  const gap = Math.max(2, w * 0.002);
  const barW = Math.max(1, (w - gap * (bars.length + 1)) / bars.length);
  const pad = h * 0.1;
  const maxH = h - pad * 2;

  const fill: string | CanvasGradient = style === "wave" ? color : gradient ?? color;
  ctx.fillStyle = fill;
  ctx.strokeStyle = fill;

  if (style === "wave") {
    // Плавная линия по столбикам — дешевле скруглённых столбиков.
    ctx.beginPath();
    for (let i = 0; i < bars.length; i++) {
      const x = gap + i * (barW + gap) + barW / 2;
      const y = h / 2 - (bars[i] - 0.5) * maxH * 0.9;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineWidth = Math.max(2, h * 0.05);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();
    return;
  }

  for (let i = 0; i < bars.length; i++) {
    const barH = Math.max(h * 0.03, bars[i] * maxH);
    const x = gap + i * (barW + gap);
    const y = style === "mirror" ? h / 2 - barH / 2 : h - barH - pad * 0.5;

    ctx.beginPath();
    ctx.roundRect(x, y, barW, barH, Math.min(barW / 2, 3 * (w / 1000) + 1.5));
    ctx.fill();
  }
}

/** Превращает CSS-цвет в rgba с прозрачностью. */
function withAlpha(ctx: CanvasRenderingContext2D, color: string, alpha: number): string {
  // #rgb / #rrggbb — самый частый случай.
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    let body = hex[1];
    if (body.length === 3) body = body.split("").map((c) => c + c).join("");
    const r = parseInt(body.slice(0, 2), 16);
    const g = parseInt(body.slice(2, 4), 16);
    const b = parseInt(body.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  const rgb = color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;

  // Другие форматы (например, oklch) — вернём как есть: canvas сам
  // разберётся, а прозрачность здесь не критична.
  void ctx;
  return color;
}