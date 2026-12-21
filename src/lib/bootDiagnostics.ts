// Диагностика запуска интерфейса.
//
// Если интерфейс падает до монтирования React (ошибка при загрузке модуля, в
// первом рендере, отклонённый промис), окно остаётся пустым, а агентский API
// просто не получает ответа от страницы. Консоль WebView2 в релизной сборке не
// видно, поэтому метку запуска и текст ошибки пишем в журнал действий — он
// лежит рядом с основным логом приложения.
//
// Модуль подключают первым: обработчики встают раньше остальных модулей, а
// накопленные записи уходят в журнал, как только появится мост в Rust
// (`flushBootDiagnostics`).

interface BootRecord {
  action: string;
  details: Record<string, unknown>;
}

const pending: BootRecord[] = [];

/** Короткий стек без служебных кадров — хватает, чтобы найти файл. */
function shortStack(stack?: string): string | undefined {
  if (!stack) return undefined;
  return stack.split("\n").slice(0, 6).join("\n").slice(0, 1200);
}

function send(record: BootRecord): void {
  try {
    const logAction = window.electronAPI?.logAction;
    if (!logAction) {
      pending.push(record);
      return;
    }
    void logAction.call(window.electronAPI, record.action, record.details);
  } catch {
    // Журнал недоступен — молчим: диагностика не должна ронять запуск.
  }
}

/**
 * Отправить всё, что накопилось до появления моста. Вызывается сразу после
 * `installTauriBridge()`; повторные вызовы безопасны.
 */
export function flushBootDiagnostics(): void {
  if (!window.electronAPI?.logAction) return;

  while (pending.length > 0) {
    const record = pending.shift();
    if (record) send(record);
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("error", (event) => {
    // Ошибки картинок и шрифтов приходят без message — их не пишем.
    if (!event.message) return;

    send({
      action: "boot.error",
      details: {
        message: event.message,
        source: event.filename,
        line: event.lineno,
        column: event.colno,
        stack: shortStack((event.error as Error | undefined)?.stack),
      },
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason as { message?: string; stack?: string } | undefined;

    send({
      action: "boot.rejection",
      details: {
        message: reason?.message ?? String(event.reason),
        stack: shortStack(reason?.stack),
      },
    });
  });
}
