// Отслеживание активности окна для энергосбережения.
//
// Тяжёлые циклы (визуализатор, караоке, прогресс плеера) не должны крутиться,
// когда окно свёрнуто, скрыто или не в фокусе. App выставляет класс
// `app-hidden` по событию фокуса, а здесь тот же сигнал доступен небольшим
// компонентам без лишних подписок на Electron/Tauri.

let windowFocused = true;
const listeners = new Set<(active: boolean) => void>();
let bridgeBound = false;

function readActive(): boolean {
  return windowFocused && !document.hidden;
}

function notify(): void {
  const active = readActive();
  for (const listener of listeners) listener(active);
}

/** Окно на виду и в фокусе — можно рисовать и обновлять анимации. */
export function isWindowActive(): boolean {
  return readActive();
}

/**
 * Подписка на смену активности окна. Сразу сообщает текущее состояние.
 * Возвращает функцию отписки.
 */
export function subscribeWindowActive(
  callback: (active: boolean) => void
): () => void {
  listeners.add(callback);
  if (!bridgeBound) {
    bridgeBound = true;
    document.addEventListener("visibilitychange", notify);
    window.electronAPI?.onWindowFocusChanged?.((focused) => {
      windowFocused = focused;
      notify();
    });
  }
  callback(readActive());
  return () => {
    listeners.delete(callback);
  };
}