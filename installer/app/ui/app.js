"use strict";

const api = window.__TAURI__;
const invoke = api ? api.core.invoke : null;

const $ = (id) => document.getElementById(id);

const el = {
  dirBox: $("dir-box"),
  prevNote: $("prev-note"),
  prevText: $("prev-text"),
  metaSize: $("meta-size"),
  verBadge: $("ver-badge"),
  optDesktop: $("opt-desktop"),
  optMenu: $("opt-menu"),
  optRun: $("opt-run"),
  bar: $("bar"),
  percent: $("percent"),
  steps: $("steps"),
  stepText: $("step-text"),
  donePath: $("done-path"),
  doneVersion: $("done-version"),
  doneMeta: $("done-meta"),
  errorText: $("error-text"),
};

let info = null;
let pollId = null;
let installDir = "";
let lastStep = "";
let installing = false;

function setState(name) {
  document.body.dataset.state = name;
}

function setDir(dir) {
  installDir = dir;
  el.dirBox.textContent = dir;
  el.dirBox.title = dir;
}

function resetSteps() {
  el.steps.innerHTML = "";
  lastStep = "";
  el.bar.style.width = "0%";
  el.percent.textContent = "0%";
}

function renderProgress(p) {
  if (typeof p.percent === "number") {
    el.bar.style.width = p.percent + "%";
    el.percent.textContent = p.percent + "%";
  }

  if (p.text && p.text !== lastStep) {
    const prev = el.steps.querySelector("li.active");
    if (prev) {
      prev.classList.remove("active");
      prev.classList.add("done");
    }
    const li = document.createElement("li");
    li.className = "active";
    li.textContent = p.text;
    el.steps.appendChild(li);
    lastStep = p.text;
    el.stepText.textContent = p.text;
  }

  if (p.done) {
    el.steps.querySelectorAll("li.active").forEach((li) => {
      li.classList.remove("active");
      li.classList.add("done");
    });
  }
}

async function poll() {
  try {
    const p = await invoke("progress");
    renderProgress(p);
  } catch {
    /* установка уже завершилась */
  }
}

async function boot() {
  if (!invoke) {
    showError("Не удалось запустить установщик: нет доступа к системному API.");
    return;
  }

  try {
    info = await invoke("env_info");
  } catch (e) {
    showError(String(e));
    return;
  }

  setDir(info.dir);
  el.verBadge.textContent = "v" + info.version;
  el.metaSize.textContent = `Windows 10/11 · ${info.size_mb} МБ`;

  if (info.previous && info.previous.dir) {
    const samePath =
      info.previous.dir.toLowerCase().replace(/\\+$/, "") ===
      info.dir.toLowerCase().replace(/\\+$/, "");
    const version = info.previous.version ? ` ${info.previous.version}` : "";
    el.prevText.textContent = samePath
      ? `Найдена установленная версия${version} — она будет заменена.`
      : `Найдена версия${version} в другой папке — она будет удалена.`;
    el.prevNote.hidden = false;
  }

  setState("form");
}

async function pickFolder() {
  try {
    const picked = await invoke("pick_folder", { current: installDir });
    if (picked) {
      setDir(picked);
      el.prevNote.hidden = true;
    }
  } catch {
    /* диалог закрыли */
  }
}

async function startInstall() {
  if (installing) return;
  if (!installDir) return;

  const desktop = el.optDesktop.checked;
  const startMenu = el.optMenu.checked;

  installing = true;
  $("btn-close").disabled = true;
  setState("progress");
  resetSteps();
  renderProgress({ percent: 3, text: "Проверяем папку установки" });

  pollId = setInterval(poll, 140);

  try {
    await invoke("install", { dir: installDir, desktop, startMenu });
    await poll();
    el.doneVersion.textContent = info.version;
    el.donePath.textContent = installDir;

    const places = [];
    if (desktop) places.push("рабочий стол");
    if (startMenu) places.push("меню «Пуск»");
    $("done-hint").textContent = places.length
      ? `Ярлыки: ${places.join(" и ")}.`
      : "Установка завершена, ярлыки не создавались.";
    el.doneMeta.textContent = places.length ? "Ярлыки созданы" : "Установка завершена";
    setState("done");
  } catch (e) {
    stopPolling();
    showError(String(e));
  } finally {
    installing = false;
    stopPolling();
  }
}

function stopPolling() {
  if (pollId) {
    clearInterval(pollId);
    pollId = null;
  }
}

function showError(message) {
  el.errorText.textContent = message;
  setState("error");
}

async function finish() {
  if (el.optRun.checked) {
    try {
      await invoke("launch", { dir: installDir });
    } catch {
      /* приложение можно открыть вручную */
    }
  }
  await invoke("quit");
}

function backToForm() {
  setState("form");
}

async function runElevated() {
  try {
    const ok = await invoke("elevate", { dir: installDir });
    if (ok) {
      await invoke("quit");
    } else {
      showError("Запрос прав администратора отменён. Выберите папку, доступную для записи.");
    }
  } catch (e) {
    showError(String(e));
  }
}

$("btn-min").addEventListener("click", () => invoke && invoke("win_min"));
$("btn-close").addEventListener("click", () => {
  if (installing) return;
  if (invoke) invoke("win_close");
});
$("btn-browse").addEventListener("click", pickFolder);
$("btn-install").addEventListener("click", startInstall);
$("btn-finish").addEventListener("click", finish);
$("btn-back").addEventListener("click", backToForm);
$("btn-admin").addEventListener("click", runElevated);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !installing && invoke) {
    invoke("win_close");
  }
});

boot();
