// Первым импортом ставим обработчики ошибок: если следующий модуль упадёт при
// загрузке, текст ошибки попадёт в журнал действий, а не только в консоль
// WebView, которую в релизной сборке не видно.
import { flushBootDiagnostics } from "./lib/bootDiagnostics";

import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/common/ErrorBoundary";
import { installTauriBridge } from "./lib/tauriBridge";
import "./stores/waveStore";
import "./styles/global.css";
import "material-symbols/rounded.css";
import "./styles/icons.css";
import "./styles/performance.css";

// В Tauri интерфейс обращается к тому же window.electronAPI — мост ставим до
// первого рендера, иначе первые вызовы уйдут в пустоту.
installTauriBridge();
// Ошибки, случившиеся до появления моста, отправляем в журнал сейчас.
flushBootDiagnostics();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);

// Отметка, что код интерфейса дошёл до рендера: по журналу видно, упал ли
// запуск до монтирования.
void window.electronAPI?.logAction?.("boot", { href: window.location.href });
