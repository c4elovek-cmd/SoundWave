import { useEffect, useRef, useState } from "react";

/**
 * Длительность exit-анимации с учётом настроек доступности.
 * Если анимации отключены — 0, при prefers-reduced-motion — короткий фейд.
 */
export function motionExitDuration(defaultMs = 260): number {
  if (typeof document === "undefined") return defaultMs;
  if (document.documentElement.classList.contains("no-animations")) return 0;
  try {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return Math.min(defaultMs, 180);
    }
  } catch {
    /* matchMedia может быть недоступен — используем обычную длительность */
  }
  return defaultMs;
}

/**
 * Держит элемент в DOM, пока проигрывается анимация закрытия.
 *
 * `open` управляет желаемым состоянием, `mounted` — нужно ли рендерить
 * элемент, `closing` — вешать ли класс закрытия. Если `open` вернуть в true
 * до конца анимации, закрытие отменяется.
 */
export function usePresence(
  open: boolean,
  duration = 260
): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }

    if (!mounted) return;

    const ms = motionExitDuration(duration);
    if (ms <= 0) {
      setClosing(false);
      setMounted(false);
      return;
    }

    setClosing(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setClosing(false);
      setMounted(false);
    }, ms);

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, mounted, duration]);

  return { mounted, closing };
}
