import { flushSync } from "react-dom";

type TransitionDocument = Document & {
  startViewTransition?: (callback: () => void) => { finished: Promise<void> };
};

export type ViewTransitionScope = "page" | "modal" | "tab";

/**
 * Запускает изменение состояния React внутри View Transitions API.
 *
 * flushSync гарантирует, что DOM обновится до того, как браузер снимет
 * «новый» снимок, иначе переход может не сработать или быть резким.
 * При отключённых анимациях и в браузерах без API изменение применяется сразу.
 */
export function withViewTransition(
  update: () => void,
  scope: ViewTransitionScope = "page"
): void {
  if (typeof document === "undefined") {
    update();
    return;
  }

  const root = document.documentElement;
  if (root.classList.contains("no-animations")) {
    update();
    return;
  }

  const doc = document as TransitionDocument;
  if (!doc.startViewTransition) {
    update();
    return;
  }

  const scopeClass =
    scope === "modal" ? "vt-modal" : scope === "tab" ? "vt-tab" : "";
  if (scopeClass) root.classList.add(scopeClass);

  try {
    const transition = doc.startViewTransition(() => {
      flushSync(update);
    });
    transition.finished.finally(() => {
      if (scopeClass) root.classList.remove(scopeClass);
    });
  } catch {
    if (scopeClass) root.classList.remove(scopeClass);
    update();
  }
}
