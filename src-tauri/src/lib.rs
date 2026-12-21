//! Точка входа приложения SoundWave на Tauri v2.
//!
//! Интерфейс остаётся тем же React-кодом, что и в Electron-версии:
//! мост `window.electronAPI` реализован поверх Tauri-команд
//! (`src/lib/tauriBridge.ts`), поэтому компоненты не трогаем.

mod agent_api;
mod config;
pub mod corners;
mod net;
pub mod discord;
#[cfg(windows)]
pub mod ducking;
pub mod fonts;
pub mod lyrics;
pub mod lyrics_formats;
pub mod session;
pub mod soundcloud;
pub mod sync;
pub mod transparent;

use std::collections::HashMap;

use reqwest::Method;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use soundcloud::{SoundCloud, StreamInfo};

/// Общее состояние приложения.
pub struct AppState {
    pub sc: SoundCloud,
    /// OAuth-токен, который был до начала входа — чтобы отличить
    /// удачный вход от редиректа на /discover (SoundCloud иначе сразу
    /// открывает свою страницу, не спрашивая пароль).
    pub token_before_login: std::sync::Mutex<Option<String>>,
}

// --- SoundCloud API -------------------------------------------------------

/// client_id веб-клиента SoundCloud (достаётся из JS-бандлов и кэшируется).
#[tauri::command]
async fn get_client_id(state: State<'_, AppState>) -> Result<String, String> {
    state.sc.client_id().await
}

/// Прямая подписанная ссылка на аудио: трек → манифест → файл на CDN.
#[tauri::command]
async fn resolve_stream(state: State<'_, AppState>, track_id: u64) -> Result<StreamInfo, String> {
    state.sc.resolve_stream(track_id).await
}

/// Прокси к внутреннему API SoundCloud (GET).
#[tauri::command]
async fn sc_request(
    state: State<'_, AppState>,
    path: String,
    params: HashMap<String, String>,
) -> Result<Value, String> {
    let params: Vec<(String, String)> = params.into_iter().collect();
    let mut result = state.sc.api(Method::GET, &path, &params).await?;

    // Помечаем DRM-треки: в очередь такие попадать не должны.
    soundcloud::mark_drm_tracks(&mut result);

    Ok(result)
}

/// Прокси к внутреннему API SoundCloud (POST / PUT / DELETE).
#[tauri::command]
async fn sc_write(
    state: State<'_, AppState>,
    method: String,
    path: String,
    params: HashMap<String, String>,
) -> Result<Value, String> {
    let method = Method::from_bytes(method.to_uppercase().as_bytes())
        .map_err(|_| format!("неизвестный метод {method}"))?;
    if !matches!(method, Method::POST | Method::PUT | Method::DELETE) {
        return Err("Метод не поддерживается для записи".to_string());
    }

    soundcloud::validate_api_path(&path)?;
    let mut url = if path.starts_with("http") {
        reqwest::Url::parse(&path).map_err(|e| e.to_string())?
    } else {
        reqwest::Url::parse(&format!(
            "{}{}{path}",
            soundcloud::API_V2,
            if path.starts_with('/') { "" } else { "/" }
        ))
        .map_err(|e| e.to_string())?
    };
    soundcloud::validate_api_url(&url)?;

    {
        let client_id = state.sc.client_id().await?;
        let has_client_id = url
            .query()
            .map(|q| q.split('&').any(|pair| pair.starts_with("client_id=")))
            .unwrap_or(false);

        let mut query = url.query_pairs_mut();
        if !has_client_id {
            query.append_pair("client_id", &client_id);
        }
        for (key, value) in &params {
            query.append_pair(key, value);
        }
    }

    let (status, text) = state.sc.send_with_retry(method, url).await?;

    if !status.is_success() {
        let snippet: String = text.chars().take(200).collect();
        return Err(format!(
            "SoundCloud API вернул ошибку {status} ({snippet})"
        ));
    }

    Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

/// Лайк / снятие лайка трека.
///
/// Тот же путь, что использует веб-клиент SoundCloud:
/// `PUT /users/{userId}/track_likes/{trackId}` — поставить,
/// `DELETE` — снять. Документированный `POST /likes/tracks/{urn}`
/// принимает только OAuth-клиентов из Dev Portal (403 для веб client_id).
#[tauri::command]
async fn toggle_like(
    state: State<'_, AppState>,
    track_id: u64,
    like: bool,
) -> Result<Value, String> {
    let user_id = match state
        .sc
        .api(Method::GET, "/me", &[])
        .await
        .ok()
        .and_then(|me| me.get("id").and_then(|v| v.as_u64()))
    {
        Some(id) => id,
        None => return Ok(serde_json::json!({ "ok": false, "error": "Нужен вход в аккаунт SoundCloud" })),
    };

    let path = format!("/users/{user_id}/track_likes/{track_id}");
    let method = if like { Method::PUT } else { Method::DELETE };

    // нужны client_id и полная URL-строка, как в api()
    let client_id = match state.sc.client_id().await {
        Ok(id) => id,
        Err(err) => return Ok(serde_json::json!({ "ok": false, "error": err })),
    };
    let mut url = match reqwest::Url::parse(&format!("{}{}", soundcloud::API_V2, path)) {
        Ok(u) => u,
        Err(err) => return Ok(serde_json::json!({ "ok": false, "error": err.to_string() })),
    };
    url.query_pairs_mut().append_pair("client_id", &client_id);

    // Тело PUT/DELETE — «OK»/«{}», успех проверяем по статусу.
    match state.sc.send_with_retry(method, url).await {
        Ok((status, _)) if status.is_success() => {
            Ok(serde_json::json!({ "ok": true, "liked": like }))
        }
        Ok((status, body)) => {
            let snippet: String = body.chars().take(160).collect();
            Ok(serde_json::json!({
                "ok": false,
                "error": format!("SoundCloud API вернул ошибку {status} ({snippet})"),
            }))
        }
        Err(err) => Ok(serde_json::json!({ "ok": false, "error": err })),
    }
}

// --- Настройки -------------------------------------------------------------

/// Публичные настройки приложения.
///
/// Секреты (`scCookies`, `agentApiToken`, `proxyUrl`) и служебные пути
/// наружу не отдаём: рендереру достаточно темы, громкости и версии.
#[tauri::command]
fn get_config(app: tauri::AppHandle) -> Value {
    let config = config::load();
    let pick = |key: &str| config.get(key).cloned().unwrap_or(Value::Null);

    serde_json::json!({
        "theme": pick("theme"),
        "baseTheme": pick("baseTheme"),
        "volume": pick("volume"),
        "loggedIn": false,
        "version": app.package_info().version.to_string(),
    })
}

/// Меняет один безопасный параметр настроек.
///
/// Секреты и сетевые/служебные ключи сюда не пишутся: для них есть
/// отдельные команды с проверками.
#[tauri::command]
fn set_config_value(key: String, value: Value) -> Result<(), String> {
    match key.as_str() {
        "theme" | "baseTheme" if value.is_string() => config::set_value(&key, value),
        "volume" if value.as_f64().is_some() => config::set_value(&key, value),
        "closeToTray" | "soundpadHotkeys" | "agentApiEnabled" | "actionLog"
            if value.is_boolean() =>
        {
            config::set_value(&key, value)
        }
        _ => Err(format!("Ключ настройки «{key}» недоступен для записи")),
    }
}

/// Тема оформления.
#[tauri::command]
fn set_theme(theme: String, base: String) -> Result<bool, String> {
    config::set_value("theme", Value::String(theme))?;
    if !base.is_empty() {
        config::set_value("baseTheme", Value::String(base))?;
    }
    Ok(true)
}

/// Громкость плеера.
#[tauri::command]
fn set_volume(volume: f64) -> Result<bool, String> {
    config::set_value("volume", Value::from(volume))?;
    Ok(true)
}

/// Открыть ссылку в системном браузере.
#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<bool, String> {
    use tauri_plugin_opener::OpenerExt;

    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "Некорректная ссылка".to_string())?;
    let is_https = parsed.scheme() == "https";
    let is_local_http = parsed.scheme() == "http"
        && matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"));
    if !is_https && !is_local_http {
        return Err("Разрешены только https-ссылки и локальный http".to_string());
    }

    app.opener()
        .open_url(parsed.to_string(), None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// Лог действий пользователя — помогает воспроизводить ошибки.
#[tauri::command]
fn log_action(action: String, details: Value) -> Result<(), String> {
    use std::io::Write;

    let dir = std::env::var("APPDATA")
        .map(|d| std::path::PathBuf::from(d).join("soundwave").join("logs"))
        .unwrap_or_else(|_| std::path::PathBuf::from("logs"));

    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("actions.log"))
        .map_err(|e| e.to_string())?;

    let mut file = file;
    let stamp = chrono_now();
    let line = serde_json::json!({
        "time": stamp,
        "action": action,
        "details": details,
    });

    writeln!(file, "{line}").map_err(|e| e.to_string())?;
    Ok(())
}

/// Время в ISO-8601 без внешних зависимостей.
fn chrono_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};

    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    // Разложение по дате Гринвича без зависимостей.
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);

    let (year, month, day) = civil_from_days(days);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Дата Гринвича из числа дней с начала эпохи (алгоритм Howard Hinnant).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

// --- Вход -----------------------------------------------------------------

/// Метка окна входа.
const AUTH_WINDOW: &str = "auth";

/// Адрес, с которого открыто главное окно: нужен для кнопок на странице
/// SoundCloud, чтобы «Назад» вернул нас в приложение.
fn app_origin(app: &AppHandle) -> String {
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(url) = win.url() {
            let mut origin = format!(
                "{}://{}",
                url.scheme(),
                url.host_str().unwrap_or("localhost")
            );
            if let Some(port) = url.port() {
                origin.push_str(&format!(":{port}"));
            }
            return origin;
        }
    }

    match app.config().build.dev_url.clone() {
        Some(url) => url.to_string().trim_end_matches('/').to_string(),
        None => "http://tauri.localhost".to_string(),
    }
}

/// Скрипт для страницы soundcloud.com: кнопки «Назад» и «Закрыть».
///
/// В Electron их рисовал preload; здесь — initialization_script, который
/// выполняется при каждой загрузке страницы, включая переходы внутри
/// SoundCloud.
fn login_helpers_script(origin: &str) -> String {
    format!(
        r#"
(function () {{
  var APP_ORIGIN = "{origin}";

  function mount() {{
    if (!document.body) return;
    if (document.getElementById("sw-login-helpers")) return;

    var box = document.createElement("div");
    box.id = "sw-login-helpers";
    box.style.cssText =
      "position:fixed;left:14px;bottom:14px;z-index:2147483647;display:flex;gap:8px;align-items:center;font:12px system-ui";

    var back = document.createElement("button");
    back.textContent = "← Назад";
    back.title = "Вернуться к выбору способа входа";
    back.style.cssText =
      "background:#ff5500;color:#fff;border:0;border-radius:10px;padding:9px 14px;cursor:pointer;font:600 12px system-ui";
    back.addEventListener("click", function () {{
      window.location.href = APP_ORIGIN + "/index.html#/auth";
    }});

    var close = document.createElement("button");
    close.textContent = "✕";
    close.title = "Закрыть окно входа";
    close.style.cssText =
      "background:#1a1a1a;color:#bbb;border:1px solid #3a3a3a;border-radius:10px;padding:9px 12px;cursor:pointer;font:12px system-ui";
    close.addEventListener("click", function () {{
      // Никакого Tauri IPC со страницы SoundCloud: возвращаемся в окно
      // входа приложения обычной навигацией.
      window.location.href = APP_ORIGIN + "/index.html#/auth";
    }});

    box.appendChild(back);
    box.appendChild(close);
    document.body.appendChild(box);
  }}

  function start() {{
    mount();
    var observer = new MutationObserver(function () {{
      if (!document.getElementById("sw-login-helpers")) mount();
    }});
    observer.observe(document.documentElement, {{ childList: true, subtree: true }});
    var timer = window.setInterval(function () {{
      if (!document.getElementById("sw-login-helpers")) mount();
    }}, 1500);
    window.setTimeout(function () {{ window.clearInterval(timer); }}, 300000);
  }}

  if (document.readyState === "loading") {{
    document.addEventListener("DOMContentLoaded", start, {{ once: true }});
  }} else {{
    start();
  }}
}})();
"#
    )
}

/// Скрипт, который открывает нужный маршрут приложения в окне входа.
///
/// Путь с `#` нельзя передать в WebviewUrl: Tauri склеивает его с адресом
/// приложения как обычный путь, и страница не открывается. Поэтому грузим
/// index.html, а маршрут ставим скриптом инициализации — только для страниц
/// самого приложения (на soundcloud.com скрипт ничего не трогает).
fn auth_route_script(origin: &str, route: &str) -> String {
    format!(
        r#"
(function () {{
  try {{
    if (location.origin === "{origin}" && location.hash !== "{route}") {{
      location.replace(location.pathname + location.search + "{route}");
    }}
  }} catch (e) {{}}
}})();
"#
    )
}

/// Создаёт окно входа (или приводит его в порядок) и возвращает его.
/// Аргументы WebView2 для всех окон приложения.
///
/// Chromium по умолчанию «замораживает» таймеры и отрисовку у скрытого или
/// свёрнутого окна: в трей-режиме музыка вставала, а интерфейс переставал
/// отвечать агентскому API. Остальные флаги штатные для Tauri: отключают
/// служебные меню WebView2 и SmartScreen.
///
/// Строка должна совпадать с `additionalBrowserArgs` главного окна в
/// `tauri.conf.json`: WebView2 требует одинаковые настройки для одного каталога
/// данных.
const WEBVIEW_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

fn ensure_auth_window(app: &AppHandle, route: &str) -> Result<tauri::WebviewWindow, String> {
    if let Some(win) = app.get_webview_window(AUTH_WINDOW) {
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(win);
    }

    let origin = app_origin(app);
    let script = format!(
        "{}{}",
        login_helpers_script(&origin),
        auth_route_script(&origin, route)
    );

    WebviewWindowBuilder::new(app, AUTH_WINDOW, WebviewUrl::App("index.html".into()))
        .title("Вход в SoundCloud")
        .inner_size(520.0, 700.0)
        .additional_browser_args(WEBVIEW_BROWSER_ARGS)
        .initialization_script(&script)
        .build()
        .map_err(|e| e.to_string())
}

/// Читает cookies SoundCloud из хранилища WebView2.
fn read_sc_cookies(win: &tauri::WebviewWindow) -> Vec<session::CookiePair> {
    let url = match reqwest::Url::parse("https://soundcloud.com/") {
        Ok(url) => url,
        Err(_) => return Vec::new(),
    };

    match win.cookies_for_url(url) {
        Ok(cookies) => cookies
            .iter()
            .map(|cookie| (cookie.name().to_string(), cookie.value().to_string()))
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// Сохраняет сессию в настройках и сообщает интерфейсу об успешном входе.
fn finish_login(app: &AppHandle, pairs: &[session::CookiePair]) -> Result<(), String> {
    let header = session::build_header(pairs);
    let token = session::oauth_token(pairs);

    if let Some(state) = app.try_state::<AppState>() {
        state.sc.set_session(header.clone(), token);
    }

    let _ = config::set_value("scCookies", Value::String(header.clone()));
    let _ = config::set_value("loggedIn", Value::Bool(true));

    // Только главному окну: окно входа может находиться на soundcloud.com,
    // и удалённой странице незачем видеть cookie сессии.
    let _ = app.emit_to("main", "auth-success", header);
    Ok(())
}

/// Окно выбора способа входа.
///
/// Команда асинхронная: создание окна идёт через главный поток, а
/// синхронная команда выполнялась бы на нём же — и ждала бы сама себя.
#[tauri::command]
async fn open_auth_window(app: AppHandle) -> Result<bool, String> {
    ensure_auth_window(&app, "#/auth")?;
    Ok(true)
}

/// Ручной вход: окно с полем для cookies.
#[tauri::command]
async fn open_manual_login(app: AppHandle) -> Result<bool, String> {
    ensure_auth_window(&app, "#/auth/manual")?;
    Ok(true)
}

/// Настоящая страница входа SoundCloud.
#[tauri::command]
async fn open_real_login(app: AppHandle, state: State<'_, AppState>) -> Result<bool, String> {
    let win = ensure_auth_window(&app, "#/auth")?;

    // Токен до входа: если он не изменился, значит SoundCloud просто
    // редиректнул на свою страницу, а пользователь не входил.
    let current = state.sc.session().1;
    if let Ok(mut guard) = state.token_before_login.lock() {
        *guard = current;
    }

    let url = reqwest::Url::parse("https://soundcloud.com/signin").map_err(|e| e.to_string())?;
    win.navigate(url).map_err(|e| e.to_string())?;

    start_login_watcher(app, win);
    Ok(true)
}

/// Следит за cookies: как только появился новый oauth_token — вход состоялся.
fn start_login_watcher(app: AppHandle, win: tauri::WebviewWindow) {
    tauri::async_runtime::spawn(async move {
        let mut empty_rounds = 0u32;

        loop {
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;

            let pairs = read_sc_cookies(&win);
            let token = session::oauth_token(&pairs);

            let Some(token) = token else {
                empty_rounds += 1;
                if empty_rounds > 400 {
                    break;
                }
                continue;
            };

            // Токен должен отличаться от того, что был до входа.
            let before = app
                .try_state::<AppState>()
                .and_then(|state| {
                    state
                        .token_before_login
                        .lock()
                        .ok()
                        .and_then(|guard| guard.clone())
                });

            if before.as_deref() == Some(token.as_str()) {
                continue;
            }

            if finish_login(&app, &pairs).is_ok() {
                let _ = win.close();
            }
            break;
        }
    });
}

/// Закрыть окно входа.
#[tauri::command]
fn close_login_window(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window(AUTH_WINDOW) {
        let _ = win.close();
    }
    Ok(true)
}

/// Ручной импорт cookies из браузера.
#[tauri::command]
async fn import_cookies(
    app: AppHandle,
    state: State<'_, AppState>,
    raw: String,
) -> Result<Value, String> {
    let Some(pairs) = session::parse_cookie_input(&raw) else {
        return Ok(serde_json::json!({
            "ok": false,
            "error": "Не удалось распознать cookies",
        }));
    };

    if pairs.is_empty() {
        return Ok(serde_json::json!({
            "ok": false,
            "error": "Cookies не распознаны или их нет",
        }));
    }

    let header = session::build_header(&pairs);
    let token = session::oauth_token(&pairs);

    state.sc.set_session(header.clone(), token.clone());

    // Кладём cookies в хранилище WebView2 — тогда повторный вход
    // на soundcloud.com не потребует пароля.
    if let Some(win) = app.get_webview_window("main") {
        for (name, value) in &pairs {
            let cookie = tauri::webview::cookie::Cookie::build((name.as_str(), value.as_str()))
                .domain(".soundcloud.com")
                .path("/")
                .secure(true)
                .build();
            let _ = win.set_cookie(cookie);
        }
    }

    // Проверяем, что SoundCloud нас узнал.
    if let Ok(check) = state.sc.api(Method::GET, "/me", &[]).await {
        if check.get("id").is_some() {
            finish_login(&app, &pairs)?;
            if let Some(win) = app.get_webview_window(AUTH_WINDOW) {
                let _ = win.close();
            }
            return Ok(serde_json::json!({ "ok": true, "count": pairs.len() }));
        }
    }

    Ok(serde_json::json!({
        "ok": false,
        "error": "SoundCloud не узнал эти cookies — проверьте, что вход выполнен",
    }))
}

/// Восстановление сессии при запуске.
///
/// Access-токен SoundCloud живёт сутки. Если он истёк — пробуем продлить
/// по refresh-токену; не вышло (сессию отозвали) — честно отвечаем
/// «не залогинен», но cookies всё равно ставим: анонимный поиск работает.
#[tauri::command]
async fn restore_session(state: State<'_, AppState>) -> Result<Value, String> {
    let config = config::load();
    let header = config
        .get("scCookies")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    if header.is_empty() {
        return Ok(serde_json::json!({ "loggedIn": false, "cookies": "" }));
    }

    let pairs = session::header_to_pairs(&header);
    let token = session::oauth_token(&pairs);

    state.sc.set_session(header.clone(), token);

    if let Some(token) = session::oauth_token_from_header(&header) {
        if session::token_expired(&token) {
            match state.sc.refresh_session().await {
                Ok(new_header) => {
                    let _ =
                        config::set_value("scCookies", Value::String(new_header.clone()));
                    log::info!("Сессия SoundCloud обновлена по refresh-токену");
                    return Ok(serde_json::json!({
                        "loggedIn": true,
                        "cookies": new_header
                    }));
                }
                Err(e) => {
                    log::warn!("Не удалось обновить сессию SoundCloud: {e}");
                    return Ok(serde_json::json!({
                        "loggedIn": false,
                        "cookies": header
                    }));
                }
            }
        }
    }

    Ok(serde_json::json!({ "loggedIn": true, "cookies": header }))
}

/// Есть ли активная сессия SoundCloud.
#[tauri::command]
fn has_session(state: State<'_, AppState>) -> bool {
    if state.sc.session().1.is_some() {
        return true;
    }

    let config = config::load();
    config
        .get("scCookies")
        .and_then(|v| v.as_str())
        .map(|header| session::oauth_token_from_header(header).is_some())
        .unwrap_or(false)
}

/// Проверка входа (для совместимости с Electron-версией).
#[tauri::command]
fn check_login(state: State<'_, AppState>) -> bool {
    has_session(state)
}

/// Текущие cookies сессии.
#[tauri::command]
fn dump_session_cookies(state: State<'_, AppState>) -> String {
    state.sc.session().0
}

/// Выход: чистим cookies и хранилище WebView2.
#[tauri::command]
fn logout(app: AppHandle, state: State<'_, AppState>) -> Result<bool, String> {
    state.sc.set_session(String::new(), None);

    let _ = config::set_value("scCookies", Value::String(String::new()));
    let _ = config::set_value("loggedIn", Value::Bool(false));

    if let Some(win) = app.get_webview_window("main") {
        for (name, _) in read_sc_cookies(&win) {
            let cookie = tauri::webview::cookie::Cookie::build((name.as_str(), ""))
                .domain(".soundcloud.com")
                .path("/")
                .build();
            let _ = win.delete_cookie(cookie);
        }
    }

    let _ = app.emit("logged-out", ());
    Ok(true)
}

// --- Тексты песен ----------------------------------------------------------

/// Текст песни: Genius, при неудаче — LRCLIB.
#[tauri::command]
async fn get_lyrics(
    app: AppHandle,
    title: String,
    artist: String,
    description: String,
    duration: Option<f64>,
) -> Value {
    let fallback_app = app.clone();
    let result = lyrics::get_lyrics_with_fallback(
        &title,
        &artist,
        &description,
        duration.unwrap_or(0.0),
        Some(Box::new(move |url: String, page_title: String| {
            let app = fallback_app.clone();
            Box::pin(async move {
                fetch_genius_via_webview(&app, &url)
                    .await
                    .map(|html| lyrics::parse_genius_page(&html, &url, &page_title))
            }) as std::pin::Pin<
                Box<dyn std::future::Future<Output = Option<lyrics::PlainLyrics>> + Send>,
            >
        }) as lyrics::GeniusPageFallback),
    )
    .await;
    serde_json::to_value(result).unwrap_or(Value::Null)
}

/// Сброс кэша текстов и таймингов: следующая загрузка пойдёт в сеть.
///
/// Кнопка «Попробовать снова» должна действительно искать заново — иначе
/// запомненное «текст не найден» живёт своей жизнью и повтор ничего не меняет.
#[tauri::command]
fn clear_lyrics_cache() -> bool {
    lyrics::clear_caches();
    true
}

/// Окно WebView2 одно на приложение: параллельные загрузки сериализуем,
/// чтобы они не закрывали окно друг друга.
static GENIUS_FETCH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Загружает страницу Genius во встроенном браузере (WebView2).
///
/// Cloudflare на genius.com отдаёт JS-челлендж: обычный HTTP-клиент получает
/// заглушку «проверьте, что вы человек». Настоящий движок проходит проверку
/// сам. Текст забираем из DOM скрытого окна и передаём через его заголовок.
async fn fetch_genius_via_webview(app: &AppHandle, url: &str) -> Option<String> {
    use base64::Engine as _;

    if !lyrics::is_genius_url(url) {
        return None;
    }
    let Ok(parsed) = url.parse() else {
        return None;
    };
    let _guard = GENIUS_FETCH_LOCK.lock().await;
    let label = "genius-fetch";

    if let Some(existing) = app.get_webview_window(label) {
        let _ = existing.close();
    }

    // Ждём появления текста до ~40 секунд: челлендж Cloudflare в WebView2
    // обычно решается за секунды, но на медленной сети бывает дольше.
    let script = r#"
      (() => {
        const finish = (html) => {
          try {
            document.title = 'SWLYR:' + btoa(unescape(encodeURIComponent(html)));
          } catch (_) {
            document.title = 'SWERR';
          }
        };
        let tries = 0;
        const tick = () => {
          const nodes = document.querySelectorAll('[data-lyrics-container="true"]');
          if (nodes.length) {
            // Передаём сами контейнеры: парсер Rust узнаёт их по
            // data-lyrics-container и корректно убирает служебную разметку.
            finish(Array.from(nodes).map((n) => n.outerHTML).join(''));
            return;
          }
          if (++tries > 80) { document.title = 'SWERR'; return; }
          setTimeout(tick, 500);
        };
        setTimeout(tick, 700);
      })();
    "#;

    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::External(parsed))
        .title("")
        .visible(false)
        .skip_taskbar(true)
        .additional_browser_args(WEBVIEW_BROWSER_ARGS)
        .initialization_script(script)
        .build()
        .ok()?;

    for _ in 0..110 {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        let title = window.title().unwrap_or_default();
        if let Some(data) = title.strip_prefix("SWLYR:") {
            let _ = window.close();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(data)
                .ok()?;
            return Some(String::from_utf8_lossy(&bytes).into_owned());
        }
        if title == "SWERR" {
            break;
        }
    }

    let _ = window.close();
    None
}

/// Текст песни по прямой ссылке на Genius (ручная привязка перезалива).
#[tauri::command]
async fn get_lyrics_from_url(app: AppHandle, url: String, title: String) -> Value {
    let mut result = lyrics::get_lyrics_from_url(&url, &title).await;

    // Cloudflare не пустил обычный запрос — берём страницу через WebView2.
    // Только для проверенной ссылки Genius: чужой адрес в скрытое окно
    // не открываем даже при ошибке валидации выше.
    if !result.found && lyrics::is_genius_url(&url) {
        if let Some(html) = fetch_genius_via_webview(&app, &url).await {
            let from_page = lyrics::parse_genius_page(&html, &url, &title);
            if from_page.found {
                result = from_page;
            }
        }
    }

    serde_json::to_value(result).unwrap_or(Value::Null)
}

/// Тайминги строк для караоке — из открытого каталога LRCLIB.
#[tauri::command]
async fn get_synced_lyrics(title: String, artist: String, duration: f64) -> Value {
    let result = lyrics::get_synced_lyrics(&title, &artist, duration).await;
    serde_json::to_value(result).unwrap_or(Value::Null)
}

/// Закрывать окно в трей или выходить из приложения.
#[tauri::command]
fn set_close_to_tray(value: bool) -> Result<bool, String> {
    config::set_value("closeToTray", Value::Bool(value))?;
    Ok(true)
}

// --- Свои шрифты -----------------------------------------------------------

/// Список своих шрифтов с data-URL — их регистрирует интерфейс.
#[tauri::command]
fn list_custom_fonts() -> Vec<Value> {
    fonts::list_entries()
}

/// Импорт шрифта: диалог выбора файла, копирование, запись в настройки.
#[tauri::command]
async fn import_custom_font(app: AppHandle) -> Option<Value> {
    use tauri_plugin_dialog::DialogExt;

    let (sender, receiver) = tokio::sync::oneshot::channel();

    app.dialog()
        .file()
        .set_title("Выбери файл шрифта")
        .add_filter("Шрифты", &fonts::FONT_EXTENSIONS)
        .pick_file(move |path| {
            let _ = sender.send(path);
        });

    let path = receiver.await.ok().flatten()?;
    let path = path.into_path().ok()?;

    fonts::import_font(&path).ok()
}

/// Удаление шрифта: все начертания семейства.
#[tauri::command]
fn remove_custom_font(family: String) -> bool {
    fonts::remove_font(&family)
}

// --- Discord Rich Presence -------------------------------------------------

/// Текущий Client ID: свой из настроек или вшитый в сборку.
fn discord_client_id(config: &Value) -> String {
    let custom = config
        .get("discordClientId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if custom.is_empty() {
        discord::DEFAULT_DISCORD_CLIENT_ID.to_string()
    } else {
        custom
    }
}

/// Статус Discord Rich Presence.
#[tauri::command]
fn discord_status(app: AppHandle) -> Value {
    let config = config::load();
    let custom = config
        .get("discordClientId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .is_empty();

    let connected = app
        .try_state::<discord::DiscordRpc>()
        .map(|rpc| rpc.is_connected())
        .unwrap_or(false);

    serde_json::json!({
        "enabled": config.get("discordEnabled").and_then(|v| v.as_bool()).unwrap_or(true),
        "clientId": discord_client_id(&config),
        "builtIn": custom,
        "largeImage": config.get("discordLargeImage").and_then(|v| v.as_str()).unwrap_or(""),
        "connected": connected,
    })
}

/// Настройки Discord: включение, Client ID, обложка.
#[tauri::command]
fn set_discord_config(app: AppHandle, payload: Value) -> Result<Value, String> {
    if let Some(enabled) = payload.get("enabled").and_then(|v| v.as_bool()) {
        config::set_value("discordEnabled", Value::Bool(enabled))?;
    }
    if let Some(client_id) = payload.get("clientId").and_then(|v| v.as_str()) {
        config::set_value("discordClientId", Value::String(client_id.trim().to_string()))?;
    }
    if let Some(large_image) = payload.get("largeImage").and_then(|v| v.as_str()) {
        config::set_value(
            "discordLargeImage",
            Value::String(large_image.trim().to_string()),
        )?;
    }

    let config = config::load();
    let enabled = config
        .get("discordEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let client_id = discord_client_id(&config);

    if let Some(rpc) = app.try_state::<discord::DiscordRpc>() {
        if enabled && !client_id.is_empty() {
            rpc.connect(&client_id);
        } else {
            rpc.stop();
        }
    }

    Ok(discord_status(app))
}

/// Показывает активность в профиле Discord.
#[tauri::command]
fn set_discord_presence(app: AppHandle, presence: Option<Value>) -> Result<bool, String> {
    let config = config::load();

    // Выключено пользователем — не отправляем ничего.
    if config.get("discordEnabled").and_then(|v| v.as_bool()) == Some(false) {
        return Ok(false);
    }

    let Some(rpc) = app.try_state::<discord::DiscordRpc>() else {
        return Ok(false);
    };

    let Some(presence) = presence else {
        rpc.set_activity(None);
        return Ok(true);
    };

    let large_image = config
        .get("discordLargeImage")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let activity = discord::DiscordActivity {
        details: presence
            .get("details")
            .and_then(|v| v.as_str())
            .map(String::from),
        state: presence.get("state").and_then(|v| v.as_str()).map(String::from),
        large_text: presence
            .get("largeText")
            .and_then(|v| v.as_str())
            .map(String::from),
        small_text: presence
            .get("smallText")
            .and_then(|v| v.as_str())
            .map(String::from),
        // Для Discord Rich Presence можно передать внешний URL изображения.
        // Берём обложку трека, а если её нет — сохранённый ассет приложения.
        large_image_key: Some(
            presence
                .get("artworkUrl")
                .and_then(|v| v.as_str())
                .filter(|url| url.starts_with("https://"))
                .map(String::from)
                .filter(|url| !url.is_empty())
                .unwrap_or_else(|| {
                    if large_image.is_empty() {
                        discord::DEFAULT_DISCORD_ASSET.to_string()
                    } else {
                        large_image
                    }
                }),
        ),
        large_image_text: presence
            .get("largeText")
            .and_then(|v| v.as_str())
            .map(String::from),
        start_timestamp: presence.get("startTimestamp").and_then(|v| v.as_i64()),
    };

    rpc.set_activity(Some(activity));
    Ok(true)
}

/// Создаёт иконку в трее: управление воспроизведением и выход.
fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show = MenuItem::with_id(app, "show", "Показать SoundWave", true, None::<&str>)?;
    let play = MenuItem::with_id(app, "play", "Воспроизвести / Пауза", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "Следующий трек", true, None::<&str>)?;
    let prev = MenuItem::with_id(app, "prev", "Предыдущий трек", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выйти", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&show, &play, &next, &prev, &quit])?;

    // В подсказке видно, какая это версия — Rust или Electron.
    let version = app.package_info().version.to_string();
    let mut builder = TrayIconBuilder::with_id("soundwave")
        .tooltip(format!("SoundWave {version} · RUST"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let handle = app.clone();
            match event.id().as_ref() {
                "show" => focus_main_window(handle),
                "play" => {
                    let _ = handle.emit("tray-play-pause", ());
                }
                "next" => {
                    let _ = handle.emit("tray-next", ());
                }
                "prev" => {
                    let _ = handle.emit("tray-prev", ());
                }
                "quit" => handle.exit(0),
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            // Левый клик — показать окно, как в остальных плеерах.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let handle = tray.app_handle().clone();
                focus_main_window(handle);
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;

    Ok(())
}

/// Показывает главное окно и ставит его на передний план.
fn focus_main_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

// --- Значок приложения -----------------------------------------------------

/// Расширения, которые Tauri умеет читать как значок окна и трея.
/// Другие форматы (jpg, webp) не подходят: окно и трей принимают только
/// растровые данные, а PNG и ICO разбирает включённая поддержка `image`.
const ICON_EXTENSIONS: [&str; 2] = ["png", "ico"];

/// Предел размера файла значка. Значок в трее крошечный, а предпросмотр
/// уходит в интерфейс data-URL — лишние мегабайты base64 там не нужны.
const ICON_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Сохранённый пользователем значок из папки данных, если он ещё на месте.
fn custom_icon_file() -> Option<std::path::PathBuf> {
    let name = config::load()
        .get("appIcon")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    // Только собственное имя файла значка: путь из конфига не доверяем.
    if !matches!(name.as_str(), "app-icon.png" | "app-icon.ico") {
        return None;
    }

    let path = config::data_dir().join(name);
    path.is_file().then_some(path)
}

/// Убирает прежние копии значка из папки данных, оставляя `keep`.
fn remove_icon_files(keep: Option<&std::path::Path>) {
    let Ok(entries) = std::fs::read_dir(config::data_dir()) else {
        return;
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if !name.starts_with("app-icon.") {
            continue;
        }
        if keep.is_some_and(|keep| keep == entry.path().as_path()) {
            continue;
        }
        let _ = std::fs::remove_file(entry.path());
    }
}

/// Ставит значок окну и трею. `None` — вернуть стандартный.
fn apply_app_icon(app: &AppHandle, icon: Option<&std::path::Path>) -> Result<(), String> {
    let image = match icon {
        Some(path) => tauri::image::Image::from_path(path)
            .map_err(|e| format!("Не удалось прочитать значок: {e}"))?,
        None => app
            .default_window_icon()
            .cloned()
            .ok_or_else(|| "У сборки нет стандартного значка".to_string())?,
    };

    if let Some(win) = app.get_webview_window("main") {
        win.set_icon(image.clone())
            .map_err(|e| format!("Не удалось поставить значок окну: {e}"))?;
    }

    if let Some(tray) = app.tray_by_id("soundwave") {
        tray.set_icon(Some(image))
            .map_err(|e| format!("Не удалось поставить значок в трей: {e}"))?;
    }

    Ok(())
}

/// Описание значка для интерфейса: путь, признак «свой» и предпросмотр.
fn icon_payload(path: Option<&std::path::Path>) -> Value {
    let Some(path) = path else {
        return serde_json::json!({ "path": "", "custom": false, "preview": "" });
    };

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let preview = if size > 0 && size <= ICON_MAX_BYTES {
        std::fs::read(path)
            .ok()
            .map(|data| {
                let mime = if ext == "ico" {
                    "image/x-icon"
                } else {
                    "image/png"
                };
                format!("data:{mime};base64,{}", fonts::base64_encode(&data))
            })
            .unwrap_or_default()
    } else {
        String::new()
    };

    serde_json::json!({
        "path": path.to_string_lossy(),
        "custom": true,
        "preview": preview,
    })
}

/// Текущий значок приложения: свой из папки данных или стандартный.
#[tauri::command]
fn get_app_icon() -> Value {
    icon_payload(custom_icon_file().as_deref())
}

/// Диалог выбора значка: копия в папку данных и сразу применение.
#[tauri::command]
async fn pick_app_icon(app: AppHandle) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (sender, receiver) = tokio::sync::oneshot::channel();

    app.dialog()
        .file()
        .set_title("Выбери значок приложения")
        .add_filter("Значки", &ICON_EXTENSIONS)
        .pick_file(move |path| {
            let _ = sender.send(path);
        });

    let Some(path) = receiver.await.ok().flatten() else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| format!("Не удалось прочитать путь: {e}"))?;

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    if !ICON_EXTENSIONS.contains(&ext.as_str()) {
        return Err("Нужен файл PNG или ICO".to_string());
    }

    // Проверяем до копирования: битый файл не должен попасть в настройки.
    tauri::image::Image::from_path(&path)
        .map_err(|_| "Не удалось прочитать значок: нужен PNG или ICO".to_string())?;

    let dir = config::data_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку данных: {e}"))?;

    let target = dir.join(format!("app-icon.{ext}"));
    std::fs::copy(&path, &target).map_err(|e| format!("Не удалось скопировать значок: {e}"))?;
    remove_icon_files(Some(&target));

    apply_app_icon(&app, Some(&target))?;
    config::set_value("appIcon", Value::String(format!("app-icon.{ext}")))?;

    Ok(Some(icon_payload(Some(&target))))
}

/// Возвращает стандартный значок: файл и настройка удаляются.
#[tauri::command]
fn reset_app_icon(app: AppHandle) -> Result<Value, String> {
    remove_icon_files(None);
    config::set_value("appIcon", Value::String(String::new()))?;
    apply_app_icon(&app, None)?;

    Ok(icon_payload(None))
}

// --- Локальный API для агентов --------------------------------------------

/// Состояние локального API: общий доступ и запущенный сервер.
pub struct AgentState {
    pub api: std::sync::Arc<agent_api::AgentApi>,
    pub handle: std::sync::Mutex<Option<agent_api::AgentApiHandle>>,
}

/// Настройки локального API: включение, порт, токен.
#[tauri::command]
async fn agent_api_config(
    app: AppHandle,
    state: State<'_, AgentState>,
    config: Option<Value>,
) -> Result<Value, String> {
    Ok(configure_agent_api(app, &state, config).await)
}

/// Перенастройка и перезапуск локального API.
async fn configure_agent_api(
    app: AppHandle,
    state: &AgentState,
    config: Option<Value>,
) -> Value {
    let config = config.unwrap_or(Value::Null);

    if let Some(enabled) = config.get("enabled").and_then(|v| v.as_bool()) {
        let _ = config::set_value("agentApiEnabled", Value::Bool(enabled));
    }

    if let Some(port) = config.get("port").and_then(|v| v.as_u64()) {
        if port > 1024 && port < 65536 {
            let _ = config::set_value("agentApiPort", Value::from(port));
        }
    }

    if config
        .get("regenerateToken")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        let _ = config::set_value("agentApiToken", Value::String(agent_api::new_token()));
    }

    let saved = config::load();

    let enabled = saved
        .get("agentApiEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let port = saved
        .get("agentApiPort")
        .and_then(|v| v.as_u64())
        .unwrap_or(4783)
        .clamp(1024, 65535) as u16;

    // Токен: генерируем, если его ещё нет.
    let mut token = saved
        .get("agentApiToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if token.is_empty() {
        token = agent_api::new_token();
        let _ = config::set_value("agentApiToken", Value::String(token.clone()));
    }

    state.api.set_token(token.clone());

    // Старый сервер останавливаем, новый поднимаем.
    if let Ok(mut guard) = state.handle.lock() {
        if let Some(handle) = guard.take() {
            handle.close();
        }
    }
    agent_api::remove_info_file();

    let mut url = Value::Null;

    if enabled {
        match agent_api::start(app, state.api.clone(), port).await {
            Ok(handle) => {
                url = Value::String(handle.url.clone());
                if let Ok(mut guard) = state.handle.lock() {
                    *guard = Some(handle);
                }
            }
            Err(e) => {
                eprintln!("Agent API: {e}");
            }
        }
    }

    serde_json::json!({
        "enabled": enabled,
        "port": port,
        "token": token,
        "url": url,
    })
}

/// Ответ интерфейса на команду агента.
#[tauri::command]
fn send_agent_response(state: State<'_, AgentState>, response: Value) {
    agent_api::resolve_response(&state.api, &response);
}

/// Открыть папку с данными приложения.
#[tauri::command]
fn open_user_data(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_opener::OpenerExt;

    app.opener()
        .open_path(config::data_dir().to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// Свернуть окно в трей.
#[tauri::command]
fn minimize_to_tray(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = main_window(&app) {
        let _ = win.hide();
    }
    Ok(true)
}

/// Глобальные хоткеи саундпада: Ctrl+Alt+1..9 играют первые девять звуков
/// даже когда окно свернуто в трей или в фокусе другая игра.
///
/// Схема с модификатором обязательна: голые цифры в игре/мессенджере
/// перехватить себе нельзя — текст перестанет набираться.
fn register_soundpad_hotkeys(app: &AppHandle) {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut};

    let config = config::load();
    let enabled = config
        .get("soundpadHotkeys")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !enabled {
        return;
    }

    let codes = [
        Code::Digit1, Code::Digit2, Code::Digit3, Code::Digit4, Code::Digit5,
        Code::Digit6, Code::Digit7, Code::Digit8, Code::Digit9,
    ];

    for (index, code) in codes.iter().enumerate() {
        let event = format!("soundpad-hotkey-{}", index + 1);
        let shortcut = Shortcut::new(Some(
            tauri_plugin_global_shortcut::Modifiers::CONTROL
                | tauri_plugin_global_shortcut::Modifiers::ALT,
        ), *code);

        let handler_event = event.clone();
        let hotkey_index = index + 1;
        if let Err(e) = app.global_shortcut().on_shortcut(shortcut, move |app, _, _| {
            let _ = app.emit("soundpad-hotkey", hotkey_index);
            let _ = app.emit(&handler_event, ());
        }) {
            eprintln!("Саундпад: хоткей {} недоступен: {e}", index + 1);
            continue;
        }

        if let Err(e) = app.global_shortcut().register(shortcut) {
            eprintln!("Саундпад: хоткей {} не зарегистрирован: {e}", index + 1);
        }
    }
}

/// Перерегистрировать хоткеи саундпада после смены настройки.
#[tauri::command]
fn set_soundpad_hotkeys(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let _ = config::set_value("soundpadHotkeys", Value::Bool(enabled));

    // Сначала снимаем всё, что могло быть зарегистрировано раньше.
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};
    let codes = [
        Code::Digit1, Code::Digit2, Code::Digit3, Code::Digit4, Code::Digit5,
        Code::Digit6, Code::Digit7, Code::Digit8, Code::Digit9,
    ];
    for code in codes {
        let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), code);
        let _ = app.global_shortcut().unregister(shortcut);
    }

    if enabled {
        register_soundpad_hotkeys(&app);
    }
    Ok(true)
}

/// Текущее состояние настройки хоткеев саундпада.
#[tauri::command]
fn get_soundpad_hotkeys() -> bool {
    config::load()
        .get("soundpadHotkeys")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// Медиа-клавиши: play/pause, следующий, предыдущий трек.
fn register_media_keys(app: &AppHandle) {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut};

    let bindings = [
        (Code::MediaPlayPause, "media-play-pause"),
        (Code::MediaTrackNext, "media-next"),
        (Code::MediaTrackPrevious, "media-prev"),
    ];

    for (code, event) in bindings {
        let shortcut = Shortcut::new(None, code);
        let event = event.to_string();

        if let Err(e) = app.global_shortcut().on_shortcut(shortcut, move |app, _, _| {
            let _ = app.emit(&event, ());
        }) {
            eprintln!("Медиа-клавиши: не удалось подписаться на {code:?}: {e}");
            continue;
        }

        if let Err(e) = app.global_shortcut().register(shortcut) {
            // Медиа-клавиши в Windows глобальные: если их держит другое
            // приложение, Windows не даст их занять. Это не поломка —
            // плеером можно управлять и из окна, и из трея.
            eprintln!(
                "Медиа-клавиши: {code:?} недоступны ({e}) — вероятно, их держит другое приложение"
            );
        }
    }
}

// --- Автообновление --------------------------------------------------------

/// Канал обновлений: stable, beta или alpha.
fn update_channel() -> String {
    config::load()
        .get("updateChannel")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| matches!(s.as_str(), "stable" | "beta" | "alpha"))
        .unwrap_or_else(|| "stable".to_string())
}

/// Адрес ленты обновлений для канала.
///
/// У каждого канала свой релиз на GitHub — ссылка на файл не меняется от
/// версии к версии, а внутри лежит последняя сборка этого канала.
fn channel_endpoint(channel: &str) -> String {
    let channel = match channel {
        "beta" => "beta",
        "alpha" => "alpha",
        _ => "stable",
    };

    format!(
        "https://github.com/c4elovek-cmd/SoundWave/releases/download/{channel}/latest.json"
    )
}

/// Явный URL манифеста обновления (latest.json формата Tauri updater).
/// Если задан, используется вместо канального релизного endpoint'а.
/// Это позволяет обновляться до произвольной сборки/коммита, для которой
/// опубликован совместимый манифест.
fn custom_update_manifest_url() -> Option<String> {
    let cfg = config::load();
    cfg.as_object()
        .and_then(|o| o.get("updateManifestUrl"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn effective_update_endpoint(channel: &str) -> String {
    custom_update_manifest_url().unwrap_or_else(|| channel_endpoint(channel))
}

/// Сменить канал обновлений.
#[tauri::command]
fn set_update_channel(channel: String) -> Result<bool, String> {
    let channel = match channel.as_str() {
        "beta" | "alpha" | "stable" => channel,
        _ => return Err("Неизвестный канал обновлений".to_string()),
    };

    let _ = config::set_value("updateChannel", Value::String(channel.to_string()));
    Ok(true)
}

/// Текущий канал обновлений.
#[tauri::command]
fn get_update_channel() -> String {
    update_channel()
}

#[tauri::command]
fn get_update_manifest_url() -> String {
    custom_update_manifest_url().unwrap_or_default()
}

#[tauri::command]
fn set_update_manifest_url(url: String) -> Result<bool, String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() {
        let _ = config::set_value("updateManifestUrl", Value::Null);
    } else {
        if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
            return Err("URL манифеста должен начинаться с http:// или https://".to_string());
        }
        let _ = config::set_value("updateManifestUrl", Value::String(trimmed));
    }
    Ok(true)
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> Value {
    use tauri_plugin_updater::UpdaterExt;

    let current = app.package_info().version.to_string();
    let channel = update_channel();
    let endpoint = effective_update_endpoint(&channel);

    // Свой адрес ленты: у каждого канала он свой.
    // Обновления тоже идут через прокси из настроек: иначе проверка молча
    // висит там, где SoundCloud доступен только через туннель.
    let mut updater_builder = app.updater_builder();
    if let Some(proxy) = net::proxy_for_updater() {
        updater_builder = updater_builder.proxy(proxy);
    }

    let updater = match updater_builder
        .endpoints(match reqwest::Url::parse(&endpoint) {
            Ok(url) => vec![url],
            Err(e) => {
                return serde_json::json!({
                    "ok": false,
                    "error": format!("Неверный адрес обновлений: {e}"),
                })
            }
        })
        .and_then(|builder| builder.build())
    {
        Ok(updater) => updater,
        Err(e) => {
            return serde_json::json!({
                "ok": false,
                "error": format!("Обновления недоступны: {e}"),
            })
        }
    };

    match updater.check().await {
        Ok(Some(update)) => serde_json::json!({
            "ok": true,
            "upToDate": false,
            "version": update.version,
            "current": current,
            "channel": channel,
        }),
        Ok(None) => serde_json::json!({
            "ok": true,
            "upToDate": true,
            "current": current,
            "channel": channel,
        }),
        Err(e) => serde_json::json!({
            "ok": false,
            "error": format!("Не удалось проверить обновления: {e}"),
        }),
    }
}

/// Скачать и установить обновление, затем перезапустить приложение.
#[tauri::command]
async fn install_update(app: AppHandle) -> Value {
    use tauri_plugin_updater::UpdaterExt;

    // Тот же канал, что и у проверки: иначе beta-сборка проверяла бы одну
    // ленту, а ставила релиз из stable.
    let channel = update_channel();
    let endpoint = effective_update_endpoint(&channel);

    // Обновления тоже идут через прокси из настроек: иначе проверка молча
    // висит там, где SoundCloud доступен только через туннель.
    let mut updater_builder = app.updater_builder();
    if let Some(proxy) = net::proxy_for_updater() {
        updater_builder = updater_builder.proxy(proxy);
    }

    let updater = match updater_builder
        .endpoints(match reqwest::Url::parse(&endpoint) {
            Ok(url) => vec![url],
            Err(e) => {
                return serde_json::json!({
                    "ok": false,
                    "error": format!("Неверный адрес обновлений: {e}"),
                })
            }
        })
        .and_then(|builder| builder.build())
    {
        Ok(updater) => updater,
        Err(e) => {
            return serde_json::json!({
                "ok": false,
                "error": format!("Обновления недоступны: {e}"),
            })
        }
    };

    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => {
            return serde_json::json!({
                "ok": false,
                "error": "Обновлений нет",
            })
        }
        Err(e) => {
            return serde_json::json!({
                "ok": false,
                "error": format!("Не удалось получить обновление: {e}"),
            })
        }
    };

    let downloaded = update
        .download_and_install(|_, _| {}, || {})
        .await;

    match downloaded {
        Ok(()) => {
            // Не перезапускаем автоматически: обновление применится при следующем запуске.
            serde_json::json!({ "ok": true, "restartRequired": true })
        }
        Err(e) => serde_json::json!({
            "ok": false,
            "error": format!("Не удалось установить обновление: {e}"),
        }),
    }
}

/// Текущий прокси из настроек: пустая строка — прямое соединение.
#[tauri::command]
fn get_proxy_url() -> String {
    net::proxy_url().unwrap_or_default()
}

/// Сохранить адрес прокси. Пустая строка возвращает прямое соединение.
#[tauri::command]
fn set_proxy_url(url: String) -> Result<bool, String> {
    let trimmed = url.trim().to_string();

    // Формат проверяем до записи: иначе опечатка в схеме тихо отключила бы
    // весь сетевой слой, и приложение выглядело бы просто сломанным.
    if !trimmed.is_empty() {
        reqwest::Proxy::all(&trimmed).map_err(|e| format!("Прокси не распознан: {e}"))?;
    }

    config::set_value("proxyUrl", Value::String(trimmed))?;
    Ok(true)
}

/// Проверить соединение с указанным адресом, не сохраняя его.
#[tauri::command]
async fn test_proxy(url: String) -> Result<String, String> {
    net::test(&url).await
}

/// Открыть папку средствами системы.
///
/// Если передан файл — открываем его папку и выделяем сам файл, а не
/// запускаем его в плеере. Это ожидаемое поведение кнопки «Открыть»
/// после скачивания: человек хочет увидеть, куда лёг трек.
/// Если передан "downloads" — открывает системную папку «Загрузки»,
/// если "soundpad" — папку саундпада в данных приложения.
#[tauri::command]
fn open_path(app: AppHandle, path: String) -> Result<bool, String> {
    let target = if path == "downloads" || path.is_empty() {
        app.path()
            .download_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| "shell:Downloads".to_string())
    } else if path == "soundpad" {
        soundpad_dir(&app)?.to_string_lossy().to_string()
    } else if path == "steam-soundpad" {
        match steam_soundpad_dir() {
            Some(dir) => dir.to_string_lossy().to_string(),
            None => return Err("Steam SoundPad не установлен".to_string()),
        }
    } else {
        // Произвольный путь — только внутри папок загрузок или саундпада.
        if path.contains('"') || path.chars().any(|c| c.is_control()) {
            return Err("Недопустимый путь".to_string());
        }
        let downloads = app
            .path()
            .download_dir()
            .ok()
            .and_then(|p| p.canonicalize().ok());
        let soundpad = soundpad_dir(&app).ok().and_then(|p| p.canonicalize().ok());
        let steam = steam_soundpad_dir().and_then(|p| p.canonicalize().ok());
        let candidate = std::path::PathBuf::from(&path)
            .canonicalize()
            .map_err(|_| "Файл или папка не найдены".to_string())?;
        let inside = [downloads, soundpad, steam]
            .into_iter()
            .flatten()
            .any(|dir| candidate.starts_with(dir));
        if !inside {
            return Err("Путь лежит вне папок SoundWave".to_string());
        }
        candidate.to_string_lossy().to_string()
    };

    let is_file = std::path::Path::new(&target).is_file();

    #[cfg(windows)]
    {
        #[cfg(windows)]
        use std::os::windows::process::CommandExt;

        if is_file {
            // explorer /select, — открывает папку и выделяет файл.
            // Строку собираем вручную (raw_arg): explorer ждёт запятую,
            // приклеенную к пути в кавычках, иначе разбирает аргументы
            // как два отдельных и молча завершается.
            std::process::Command::new("explorer")
                .raw_arg(format!("/select,\"{target}\""))
                .spawn()
                .map_err(|e| format!("Не удалось показать файл: {e}"))?;
        } else {
            // 28.11.2026: вместо `cmd /C start` — explorer, иначе на экране
            // на миг появлялось окно консоли (cmd запускался в своей консоли).
            std::process::Command::new("explorer")
                .raw_arg(format!("\"{target}\""))
                .spawn()
                .map_err(|e| format!("Не удалось открыть: {e}"))?;
        }
        Ok(true)
    }

    #[cfg(not(windows))]
    {
        let _ = is_file;
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Не удалось открыть: {e}"))?;
        Ok(true)
    }
}
// --- Скачивание -----------------------------------------------------------

/// Имя файла без запрещённых символов Windows.
///
/// Запрещённые символы заменяем пробелом, а не подчёркиванием: имена
/// треков часто содержат `/` или `:`, и `_` в названии файла выглядит
/// как мусор. Повторные пробелы схлопываем.
fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();

    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "track".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Уникальное имя файла: если такой уже есть — добавляем номер.
fn unique_path(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let path = dir.join(name);
    if !path.exists() {
        return path;
    }

    let stem = std::path::Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "track".to_string());
    let ext = std::path::Path::new(name)
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();

    for n in 2..500 {
        let candidate = dir.join(format!("{stem} ({n}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }

    dir.join(name)
}

/// Сообщает интерфейсу о ходе скачивания.
fn report_download(app: &AppHandle, track_id: u64, state: &str, percent: u64, extra: Value) {
    let mut payload = serde_json::json!({
        "trackId": track_id,
        "percent": percent,
        "state": state,
    });

    if let Some(map) = payload.as_object_mut() {
        if let Some(path) = extra.get("path") {
            map.insert("path".to_string(), path.clone());
        }
        if let Some(error) = extra.get("error") {
            map.insert("error".to_string(), error.clone());
        }
    }

    let _ = app.emit("download-progress", payload);
}

/// Ищет ffmpeg: сначала в PATH, затем в типовых местах установки.
///
/// Приложение не таскает ffmpeg с собой (это десятки мегабайт), но
/// конвертация HLS-потока в mp3 без него невозможна.
fn find_ffmpeg() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;

    // 1. PATH — самый частый случай.
    // Окно консоли не показываем: у GUI-приложения дочерний процесс иначе
    // получает свою консоль и мигает на экране при каждой проверке.
    #[cfg(windows)]
    let mut probe = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut command = std::process::Command::new("ffmpeg");
        command.creation_flags(CREATE_NO_WINDOW);
        command
    };
    #[cfg(not(windows))]
    let mut probe = std::process::Command::new("ffmpeg");

    if probe
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some(PathBuf::from("ffmpeg"));
    }

    let mut candidates: Vec<PathBuf> = Vec::new();

    // 2. Рядом с приложением — если пользователь положил ffmpeg сам.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("ffmpeg.exe"));
            candidates.push(dir.join("bin").join("ffmpeg.exe"));
        }
    }

    // 3. WinGet: ссылка в Links и распакованный пакет.
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let winget = PathBuf::from(&local).join("Microsoft").join("WinGet");
        candidates.push(winget.join("Links").join("ffmpeg.exe"));

        let packages = winget.join("Packages");
        if let Ok(entries) = std::fs::read_dir(&packages) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if !name.to_lowercase().contains("ffmpeg") {
                    continue;
                }
                // Внутри пакета: ffmpeg-<версия>-full_build\bin\ffmpeg.exe
                if let Ok(inner) = std::fs::read_dir(entry.path()) {
                    for build in inner.flatten() {
                        candidates.push(build.path().join("bin").join("ffmpeg.exe"));
                    }
                }
            }
        }
    }

    // 4. Chocolatey и ручная установка.
    if let Ok(program_data) = std::env::var("ProgramData") {
        candidates.push(
            PathBuf::from(program_data)
                .join("chocolatey")
                .join("bin")
                .join("ffmpeg.exe"),
        );
    }
    candidates.push(PathBuf::from(r"C:\ffmpeg\bin\ffmpeg.exe"));

    candidates.into_iter().find(|p| p.is_file())
}

/// Запускает ffmpeg без мелькающего окна консоли.
fn ffmpeg_command(exe: &std::path::Path) -> tokio::process::Command {
    #[allow(unused_mut)]
    let mut command = tokio::process::Command::new(exe);

    #[cfg(windows)]
    {
        // У tokio-команды этот метод свой, отдельный трейт не нужен.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command
}

/// Метаданные трека для записи в теги mp3.
///
/// SoundCloud отдаёт только плоские поля; в ID3 им соответствуют title,
/// artist, album (здесь — имя лейбла, если есть), genre, date и comment
/// (ссылка на исходник — по ней легко найти трек снова).
struct TrackTags {
    title: String,
    artist: String,
    genre: Option<String>,
    year: Option<i64>,
    description: Option<String>,
    permalink_url: Option<String>,
    artwork_url: Option<String>,
}

impl TrackTags {
    /// Аргументы `-metadata key=value` для ffmpeg.
    fn ffmpeg_args(&self) -> Vec<(String, String)> {
        let mut args: Vec<(String, String)> = vec![
            ("title".into(), self.title.clone()),
            ("artist".into(), self.artist.clone()),
        ];

        if let Some(genre) = self.genre.as_deref().filter(|g| !g.trim().is_empty()) {
            args.push(("genre".into(), genre.trim().to_string()));
        }
        if let Some(year) = self.year.filter(|y| *y > 0) {
            args.push(("date".into(), year.to_string()));
        }
        // Комментарий — ссылка на исходник: по ней трек находится за секунды.
        if let Some(url) = self.permalink_url.as_deref().filter(|u| !u.trim().is_empty()) {
            args.push(("comment".into(), url.trim().to_string()));
        }
        // Описание — в лирику-поле не лезем, кладём в comment, если ссылки нет.
        if !args.iter().any(|(key, _)| key == "comment") {
            if let Some(text) = self.description.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                let short: String = text.chars().take(500).collect();
                args.push(("comment".into(), short));
            }
        }

        args
    }

    /// Есть ли что встраивать, кроме названия и исполнителя.
    fn has_extras(&self) -> bool {
        self.ffmpeg_args().len() > 2 || self.artwork_url.is_some()
    }
}

/// Скачивает обложку во временный файл — ffmpeg встраивает её как
/// вложенную картинку. Возвращает путь, если картинка получена.
async fn fetch_artwork(url: &str, track_id: u64) -> Option<std::path::PathBuf> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("soundwave-cover-{track_id}-{stamp}.jpg"));

    let response = crate::net::client()
        .get(trimmed)
        .header("User-Agent", crate::soundcloud::BROWSER_UA)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = response.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > 12 * 1024 * 1024 {
        return None;
    }

    tokio::fs::write(&path, &bytes).await.ok()?;
    Some(path)
}

/// Переписывает теги и обложку готового mp3 без перекодирования звука.
///
/// `-codec copy` сохраняет исходный поток байт-в-байт, поэтому качество не
/// теряется, а время работы — доли секунды. Обложка добавляется вторым
/// входом как `attached_pic`; старые обложки заменяются (`-map_metadata`
/// не нужен: метаданные задаём явно).
async fn tag_mp3(
    ffmpeg: &std::path::Path,
    file: &std::path::Path,
    tags: &TrackTags,
    artwork: Option<&std::path::Path>,
) -> Result<(), String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let temp = std::env::temp_dir().join(format!("soundwave-tag-{stamp}.mp3"));

    let mut command = ffmpeg_command(ffmpeg);
    command
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .arg("-i")
        .arg(file);

    if let Some(cover) = artwork {
        command.arg("-i").arg(cover);
    }

    command.args(["-map", "0:a"]);
    if artwork.is_some() {
        command
            .args(["-map", "1:v", "-c:v", "mjpeg", "-disposition:v", "attached_pic"]);
    }
    command.args(["-codec:a", "copy"]);

    for (key, value) in tags.ffmpeg_args() {
        command.arg("-metadata").arg(format!("{key}={value}"));
    }

    command.arg(&temp).output().await.map_err(|e| e.to_string())?
        .status
        .success()
        .then_some(())
        .ok_or_else(|| "ffmpeg не смог записать теги".to_string())?;

    // Переписываем только при успехе: иначе исходник остался бы нетронутым.
    tokio::fs::rename(&temp, file)
        .await
        .map_err(|e| format!("Не удалось заменить файл: {e}"))?;
    Ok(())
}

/// Скачать трек в папку «Загрузки» в формате mp3.
///
/// SoundCloud почти всегда отдаёт HLS с fMP4, а не готовый mp3, поэтому
/// качаем поток во временный файл и перекодируем его в mp3 через ffmpeg.
/// Если ffmpeg не найден — честно сообщаем об этом, а не кладём .m4a
/// с расширением .mp3.
#[tauri::command]
async fn download_track(
    app: AppHandle,
    state: State<'_, AppState>,
    track_id: u64,
    title: String,
    artist: String,
    genre: Option<String>,
    year: Option<i64>,
    artwork_url: Option<String>,
    description: Option<String>,
    permalink_url: Option<String>,
) -> Result<Value, String> {
    use tokio::io::AsyncWriteExt;

    report_download(&app, track_id, "started", 0, Value::Null);

    // Уже скачан? Повторная кнопка «скачать всё» не должна плодить
    // дубликаты: если файл с таким именем лежит в загрузках, сообщаем
    // «готово» и не качаем второй раз.
    let dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."));
    let file_name = format!(
        "{} - {}.mp3",
        safe_file_name(&artist),
        safe_file_name(&title)
    );
    let existing = dir.join(&file_name);
    if existing.exists() {
        let path_text = existing.to_string_lossy().to_string();
        report_download(
            &app,
            track_id,
            "done",
            100,
            serde_json::json!({ "path": path_text }),
        );
        return Ok(serde_json::json!({ "path": path_text, "skipped": true }));
    }

    let stream = state.sc.resolve_download(track_id).await.map_err(|e| {
        report_download(
            &app,
            track_id,
            "error",
            0,
            serde_json::json!({ "error": e }),
        );
        e
    })?;

    // Теги пишем и при перекодировании, и при простом переносе mp3:
    // иначе в плеерах вместо названия и исполнителя был бы виден файл.
    let tags = TrackTags {
        title: title.clone(),
        artist: artist.clone(),
        genre,
        year,
        description,
        permalink_url,
        artwork_url,
    };

    // Качаем во временный файл: итоговый путь занимаем только готовым mp3,
    // чтобы в «Загрузках» не появлялись недокачанные обрывки.
    let temp_dir = std::env::temp_dir();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let temp_name = format!(
        "soundwave-{track_id}-{stamp}.{}",
        stream.extension
    );
    let temp_path = temp_dir.join(temp_name);

    let mut file = tokio::fs::File::create(&temp_path).await.map_err(|e| {
        let message = format!("Не удалось создать файл: {e}");
        report_download(
            &app,
            track_id,
            "error",
            0,
            serde_json::json!({ "error": message }),
        );
        message
    })?;

    let client = crate::net::client();
    let total_parts = stream.parts.len().max(1);

    // Части идут по порядку: у mp3 она одна, у HLS — init и сегменты.
    for (index, part_url) in stream.parts.iter().enumerate() {
        let mut response = match client.get(part_url).send().await {
            Ok(r) => r,
            Err(e) => {
                let message = format!("Не удалось скачать трек: {e}");
                let _ = tokio::fs::remove_file(&temp_path).await;
                report_download(
                    &app,
                    track_id,
                    "error",
                    0,
                    serde_json::json!({ "error": message }),
                );
                return Err(message);
            }
        };

        if !response.status().is_success() {
            let message = format!("Сервер отдал ошибку {}", response.status());
            let _ = tokio::fs::remove_file(&temp_path).await;
            report_download(
                &app,
                track_id,
                "error",
                0,
                serde_json::json!({ "error": message }),
            );
            return Err(message);
        }

        let total = response.content_length().unwrap_or(0);
        let mut written: u64 = 0;

        loop {
            let chunk = match response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(e) => {
                    let message = format!("Ошибка загрузки: {e}");
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    report_download(
                        &app,
                        track_id,
                        "error",
                        0,
                        serde_json::json!({ "error": message }),
                    );
                    return Err(message);
                }
            };

            if let Err(e) = file.write_all(&chunk).await {
                let message = format!("Не удалось записать файл: {e}");
                let _ = tokio::fs::remove_file(&temp_path).await;
                report_download(
                    &app,
                    track_id,
                    "error",
                    0,
                    serde_json::json!({ "error": message }),
                );
                return Err(message);
            }

            written += chunk.len() as u64;

            let part_percent = if total > 0 {
                (written * 100 / total).min(100)
            } else {
                0
            };
            // Загрузка занимает первые 90%, остальное — конвертация.
            let percent = ((index as u64 * 100 + part_percent) / total_parts as u64 * 90 / 100)
                .min(90);
            report_download(&app, track_id, "progress", percent, Value::Null);
        }
    }

    let _ = file.flush().await;
    let _ = file.sync_all().await;
    drop(file);

    let path = unique_path(&dir, &file_name);
    let path_text = path.to_string_lossy().to_string();

    // Обложка скачивается параллельно финальной обработке: она не блокирует
    // звук, а отсутствие сети для картинки не должно ломать скачивание.
    let artwork = match tags.artwork_url.as_deref() {
        Some(url) => fetch_artwork(url, track_id).await,
        None => None,
    };

    if stream.extension == "mp3" {
        // Уже mp3 — просто переносим на место.
        if let Err(e) = tokio::fs::rename(&temp_path, &path).await {
            // Между дисками rename не работает — копируем.
            if let Err(copy_error) = tokio::fs::copy(&temp_path, &path).await {
                let _ = tokio::fs::remove_file(&temp_path).await;
                let message = format!("Не удалось сохранить файл: {e} / {copy_error}");
                report_download(
                    &app,
                    track_id,
                    "error",
                    0,
                    serde_json::json!({ "error": message }),
                );
                return Err(message);
            }
            let _ = tokio::fs::remove_file(&temp_path).await;
        }

        // Теги и обложка без перекодирования: `-codec copy` не трогает аудио,
        // файл лишь получает ID3. Ошибка тегов не ломает скачивание — файл
        // уже на месте, звук цел.
        if tags.has_extras() {
            let ffmpeg = tokio::task::spawn_blocking(find_ffmpeg)
                .await
                .ok()
                .flatten();
            if let Some(ffmpeg) = ffmpeg {
                if let Err(e) = tag_mp3(&ffmpeg, &path, &tags, artwork.as_deref()).await {
                    log::warn!("Не удалось записать теги в {path_text}: {e}");
                }
            }
        }
    } else {
        // Поиск ffmpeg запускает процесс — уводим его из потока рантайма.
        let ffmpeg = tokio::task::spawn_blocking(find_ffmpeg)
            .await
            .ok()
            .flatten();

        let Some(ffmpeg) = ffmpeg else {
            let _ = tokio::fs::remove_file(&temp_path).await;
            let message = "Для сохранения в mp3 нужен ffmpeg — установите его и повторите"
                .to_string();
            report_download(
                &app,
                track_id,
                "error",
                0,
                serde_json::json!({ "error": message }),
            );
            return Err(message);
        };

        report_download(&app, track_id, "progress", 95, Value::Null);

        // Теги — чтобы плееры показывали исполнителя и название, а не имя
        // файла; обложка — вложенной картинкой.
        let mut command = ffmpeg_command(&ffmpeg);
        command
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .arg("-i")
            .arg(&temp_path);

        if let Some(cover) = artwork.as_deref() {
            command.arg("-i").arg(cover);
        }

        command.args(["-map", "0:a"]);
        if artwork.is_some() {
            command
                .args(["-map", "1:v", "-c:v", "mjpeg", "-disposition:v", "attached_pic"]);
        }
        command.args(["-vn", "-codec:a", "libmp3lame", "-q:a", "2"]);

        for (key, value) in tags.ffmpeg_args() {
            command.arg("-metadata").arg(format!("{key}={value}"));
        }

        let output = command.arg(&path).output().await;

        let _ = tokio::fs::remove_file(&temp_path).await;

        match output {
            Ok(result) if result.status.success() => {}
            Ok(result) => {
                let _ = tokio::fs::remove_file(&path).await;
                let details = String::from_utf8_lossy(&result.stderr);
                let details = details.lines().last().unwrap_or("неизвестная ошибка");
                let message = format!("Не удалось перекодировать в mp3: {details}");
                report_download(
                    &app,
                    track_id,
                    "error",
                    0,
                    serde_json::json!({ "error": message }),
                );
                return Err(message);
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&path).await;
                let message = format!("Не удалось запустить ffmpeg: {e}");
                report_download(
                    &app,
                    track_id,
                    "error",
                    0,
                    serde_json::json!({ "error": message }),
                );
                return Err(message);
            }
        }
    }

    // Временная обложка больше не нужна.
    if let Some(cover) = artwork.as_deref() {
        let _ = tokio::fs::remove_file(cover).await;
    }

    report_download(
        &app,
        track_id,
        "done",
        100,
        serde_json::json!({ "path": path_text }),
    );

    Ok(serde_json::json!({ "ok": true, "path": path_text }))
}
// --- Скачанные файлы -------------------------------------------------------

/// Скачан ли трек: ищет файл «Артист - Трек.mp3» в папке загрузок.
#[tauri::command]
fn find_download(app: AppHandle, title: String, artist: String) -> Result<Value, String> {
    let dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."));
    let file_name = format!(
        "{} - {}.mp3",
        safe_file_name(&artist),
        safe_file_name(&title)
    );
    let path = dir.join(&file_name);

    if path.exists() {
        Ok(serde_json::json!({
            "found": true,
            "path": path.to_string_lossy(),
        }))
    } else {
        Ok(serde_json::json!({ "found": false }))
    }
}

/// Ищет скачанные файлы для пачки треков сразу — список страницам
/// невыгодно дёргать по одному треку. Возвращает карту «id → путь».
#[tauri::command]
fn find_downloads(app: AppHandle, tracks: Vec<Value>) -> Result<Value, String> {
    let dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."));

    let mut result = serde_json::Map::new();
    for item in tracks {
        let Some(id) = item.get("id").and_then(|v| v.as_u64()) else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if title.is_empty() {
            continue;
        }
        let artist = item
            .get("artist")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();

        let file_name = format!(
            "{} - {}.mp3",
            safe_file_name(artist),
            safe_file_name(title)
        );
        let path = dir.join(&file_name);
        if path.exists() {
            result.insert(id.to_string(), serde_json::json!(path.to_string_lossy()));
        }
    }

    Ok(Value::Object(result))
}

/// Список скачанных треков: все mp3 из папки загрузок.
#[tauri::command]
fn list_downloads(app: AppHandle) -> Result<Vec<Value>, String> {
    let dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."));

    let mut out: Vec<Value> = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(out);
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let is_mp3 = path
            .extension()
            .map(|ext| ext.eq_ignore_ascii_case("mp3"))
            .unwrap_or(false);
        if !is_mp3 {
            continue;
        }

        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|delta| (delta.as_secs() * 1000) as i64)
            .unwrap_or(0);

        out.push(serde_json::json!({
            "file": entry.file_name().to_string_lossy(),
            "path": path.to_string_lossy(),
            "size": meta.len(),
            "modified": modified,
        }));
    }

    // Свежие сверху.
    out.sort_by(|a, b| {
        let key = |v: &Value| v.get("modified").and_then(|m| m.as_i64()).unwrap_or(0);
        key(b).cmp(&key(a))
    });

    Ok(out)
}

// --- Саундпад ---------------------------------------------------------------

/// Папка саундпада: данные приложения / soundpad.
///
/// Лежит отдельно от «Загрузок»: пользователь может чистить загрузки,
/// не теряя сохранённые звуки. Интерфейс играет эти файлы через
/// asset-протокол — область `$APPDATA/soundpad/**` в tauri.conf.json.
fn soundpad_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Не удалось найти папку данных: {e}"))?
        .join("soundpad");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку саундпада: {e}"))?;
    Ok(dir)
}

/// Папка Steam SoundPad (%APPDATA%\Leppsoft), если он установлен.
///
/// Проверяем по живому списку звуков `soundlist.spl`: левое дублирование
/// папки без самого приложения не нужно — писать туда некуда.
fn steam_soundpad_dir() -> Option<std::path::PathBuf> {
    let dir = std::env::var("APPDATA")
        .ok()
        .map(|base| std::path::PathBuf::from(base).join("Leppsoft"))?;
    if dir.join("soundlist.spl").exists() {
        Some(dir)
    } else {
        None
    }
}

/// Уникальный hash записи SoundPad: три числа, как у самого Steam SoundPad.
fn soundpad_hash() -> String {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let tick = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let seed = stamp.wrapping_add((std::process::id() as u64) << 32) ^ tick.wrapping_add(0x9e3779b97f4a7c15);
    format!(
        "{}-{}-{}",
        (seed >> 17) as u32,
        (seed % 10_000_000) as u32,
        ((seed * 31 + tick * 7919) % 10_000_000) as u32
    )
}

/// Экранирование для XML-атрибутов.
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Сегодняшняя дата: ISO-строка «2026-11-07» — такой формат пишет SoundPad.
fn today_date() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};

    let days = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.as_secs() / 86_400) as i64)
        .unwrap_or(0);

    // civil_from_days (алгоритм Ховарда Хиннанта): дни с 1970-01-01 → дата.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}")
}

/// Длительность для SoundPad: минуты и секунды — «4:05».
fn soundpad_duration(seconds: f64) -> String {
    let total = if seconds.is_finite() && seconds > 0.0 {
        seconds.round() as u64
    } else {
        0
    };
    format!("{}:{:02}", total / 60, total % 60)
}

/// Дописывает запись в список звуков Steam SoundPad (`soundlist.spl`).
///
/// Атомарно — во временный файл и переименованием. Внимание: если SoundPad
/// запущен, он хранит список в памяти и при выходе перезапишет файл своим
/// содержимым, поэтому интерфейс подсказывает перезапустить его.
fn steam_soundpad_add(
    steam_dir: &std::path::Path,
    file: &std::path::Path,
    title: &str,
    artist: &str,
    duration_seconds: f64,
) -> Result<(), String> {
    let list_path = steam_dir.join("soundlist.spl");
    let mut content = std::fs::read_to_string(&list_path)
        .map_err(|e| format!("Не удалось прочитать список SoundPad: {e}"))?;

    let position = content
        .rfind("</Soundlist>")
        .ok_or_else(|| "Список SoundPad поврежден — запись добавлена не будет".to_string())?;

    let entry = format!(
        "  <Sound hash=\"{hash}\" url=\"{url}\" artist=\"{artist}\" title=\"{title}\" duration=\"{duration}\" addedOn=\"{today}\"/>\n",
        hash = soundpad_hash(),
        url = xml_escape(&file.to_string_lossy()),
        artist = xml_escape(artist),
        title = xml_escape(title),
        duration = soundpad_duration(duration_seconds),
        today = today_date(),
    );

    content.insert_str(position, &entry);

    let tmp = steam_dir.join("soundlist.spl.soundwave.tmp");
    std::fs::write(&tmp, content)
        .map_err(|e| format!("Не удалось записать список SoundPad: {e}"))?;
    std::fs::rename(&tmp, &list_path)
        .map_err(|e| format!("Не удалось обновить список SoundPad: {e}"))?;

    Ok(())
}

/// Сохранить звук в саундпад: целый трек копируется, фрагмент вырезается ffmpeg.
///
/// `start`/`end` — секунды в исходном файле. Без них файл копируется как
/// есть (трек уже скачан в mp3). Фрагмент перекодируется в mp3, чтобы
/// границы были точными: потоковое копирование режет по ключевым кадрам.
#[tauri::command]
async fn soundpad_save(
    app: AppHandle,
    input: String,
    title: String,
    artist: String,
    start: Option<f64>,
    end: Option<f64>,
    duration: Option<f64>,
) -> Result<Value, String> {
    let input_path = std::path::PathBuf::from(&input);
    if !input_path.is_file() {
        return Err("Исходный файл не найден — скачайте трек заново".to_string());
    }

    let dir = soundpad_dir(&app)?;
    let file_name = format!(
        "{} - {}.mp3",
        safe_file_name(&artist),
        safe_file_name(&title)
    );
    let target = unique_path(&dir, &file_name);

    match (start, end) {
        (Some(start), Some(end)) => {
            // Границы проверяем до запуска ffmpeg: понятная ошибка лучше
            // молчаливого пустого файла.
            if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
                return Err("Неверные границы фрагмента".to_string());
            }
            let length = end - start;
            if length > 300.0 {
                return Err("Фрагмент длиннее 5 минут — выберите кусок короче".to_string());
            }

            // Поиск ffmpeg запускает процесс — уводим его из потока рантайма.
            let ffmpeg = tokio::task::spawn_blocking(find_ffmpeg)
                .await
                .map_err(|e| e.to_string())?;
            let Some(ffmpeg) = ffmpeg else {
                return Err(
                    "Для нарезки фрагментов нужен ffmpeg — установите его и повторите"
                        .to_string(),
                );
            };

            let output = ffmpeg_command(&ffmpeg)
                .args([
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    // -ss до -i: быстрый поиск, а при перекодировании
                    // ffmpeg всё равно режет точно по указанной секунде.
                    "-ss",
                    &format!("{start:.3}"),
                    "-i",
                    &input,
                    "-t",
                    &format!("{length:.3}"),
                    "-vn",
                    "-codec:a",
                    "libmp3lame",
                    "-q:a",
                    "2",
                    "-metadata",
                    &format!("title={title}"),
                    "-metadata",
                    &format!("artist={artist}"),
                ])
                .arg(&target)
                .output()
                .await
                .map_err(|e| format!("Не удалось запустить ffmpeg: {e}"))?;

            if !output.status.success() {
                let _ = tokio::fs::remove_file(&target).await;
                let stderr = String::from_utf8_lossy(&output.stderr);
                let last = stderr.trim().lines().last().unwrap_or("неизвестная ошибка");
                return Err(format!("Не удалось вырезать фрагмент: {last}"));
            }
        }
        _ => {
            // Целый трек: просто копия рядом с приложением.
            tokio::fs::copy(&input_path, &target)
                .await
                .map_err(|e| format!("Не удалось сохранить звук: {e}"))?;
        }
    }

    // Steam SoundPad: если установлен, звук попадает и в его список.
    // Файл копируем в его папку, чтобы запись жила независимо от наших
    // загрузок, и дописываем его в soundlist.spl.
    let mut steam_soundpad = false;
    if let Some(steam_dir) = steam_soundpad_dir() {
        let steam_files = steam_dir.join("SoundWave");
        if let Err(e) = std::fs::create_dir_all(&steam_files) {
            return Err(format!("Не удалось подготовить папку SoundPad: {e}"));
        }
        let steam_file = unique_path(
            &steam_files,
            &format!(
                "{} - {}.mp3",
                safe_file_name(&artist),
                safe_file_name(&title)
            ),
        );

        tokio::fs::copy(&target, &steam_file)
            .await
            .map_err(|e| format!("Не удалось скопировать звук для SoundPad: {e}"))?;

        let seconds = match (start, end) {
            (Some(s), Some(e)) => e - s,
            _ => duration.unwrap_or(0.0),
        };

        steam_soundpad_add(&steam_dir, &steam_file, &title, &artist, seconds)?;
        steam_soundpad = true;
    }

    Ok(serde_json::json!({
        "ok": true,
        "path": target.to_string_lossy(),
        "steamSoundpad": steam_soundpad,
    }))
}

/// Длительность аудио в секундах через ffprobe (или ffmpeg).
///
/// Ошибки не критичны: если длительность узнать не удалось, вернём 0 —
/// интерфейс покажет «?», а воспроизведение всё равно работает.
fn probe_audio_duration(path: &std::path::Path) -> f64 {
    use std::process::{Command, Stdio};

    #[cfg(windows)]
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// Синхронный запуск без окна консоли (для spawn_blocking).
    fn quiet(exe: &std::path::Path) -> Command {
        let mut command = Command::new(exe);
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        command
    }

    let Some(ffmpeg) = find_ffmpeg() else {
        return 0.0;
    };

    // ffprobe рядом с ffmpeg — точный и быстрый способ.
    if let Some(ffprobe) = ffmpeg.parent().map(|d| d.join("ffprobe.exe")).filter(|p| p.is_file()) {
        if let Ok(output) = quiet(&ffprobe)
            .args([
                "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(path)
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                if let Ok(value) = text.trim().parse::<f64>() {
                    return value.max(0.0);
                }
            }
        }
    }

    // Запасной путь: ffmpeg -i, длительность в stderr («Duration: 00:03:25.11»).
    if let Ok(output) = quiet(&ffmpeg)
        .args(["-hide_banner", "-i"])
        .arg(path)
        .output()
    {
        let stderr = String::from_utf8_lossy(&output.stderr);
        for line in stderr.lines() {
            if let Some(rest) = line.trim().strip_prefix("Duration:") {
                let parts: Vec<&str> = rest.trim().split(':').collect();
                if parts.len() == 3 {
                    let h: f64 = parts[0].trim().parse().unwrap_or(0.0);
                    let m: f64 = parts[1].trim().parse().unwrap_or(0.0);
                    let s: f64 = parts[2].trim().parse().unwrap_or(0.0);
                    return (h * 3600.0 + m * 60.0 + s).max(0.0);
                }
            }
        }
    }

    0.0
}

/// Импорт звука с диска в саундпад.
///
/// Принимает любой аудиофайл (mp3/wav/ogg/flac/m4a/opus), копирует его в
/// папку саундпада под уникальным именем — оригинал не трогается.
/// Возвращает путь к копии и длительность в секундах (0 — если не узнали).
#[tauri::command]
async fn soundpad_import(
    app: AppHandle,
    source: String,
    title: String,
    artist: String,
) -> Result<Value, String> {
    let src = std::path::PathBuf::from(&source);
    if !src.is_file() {
        return Err("Файл не найден".to_string());
    }

    // Расширение сохраняем: плеер и фильтры полагаются на него.
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_else(|| "mp3".to_string());
    let allowed = ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "webm"];
    if !allowed.contains(&ext.as_str()) {
        return Err(format!("Формат .{ext} не поддерживается"));
    }

    let dir = soundpad_dir(&app)?;
    let stem = if title.trim().is_empty() {
        src.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("sound")
            .to_string()
    } else {
        title.trim().to_string()
    };
    let file_name = format!("{} - {}.{}", safe_file_name(&artist), safe_file_name(&stem), ext);
    let target = unique_path(&dir, &file_name);

    tokio::fs::copy(&src, &target)
        .await
        .map_err(|e| format!("Не удалось скопировать файл: {e}"))?;

    let path_string = target.to_string_lossy().to_string();
    let duration = tokio::task::spawn_blocking(move || probe_audio_duration(&target))
        .await
        .map_err(|e| e.to_string())?;

    Ok(serde_json::json!({
        "ok": true,
        "path": path_string,
        "duration": duration,
    }))
}

/// Диалог выбора аудиофайлов и импорт их в саундпад.
///
/// Один вызов = один диалог: интерфейс получает готовые записи, а не пути,
/// поэтому вся логика (уникальные имена, длительность) живёт в бэкенде.
#[tauri::command]
async fn soundpad_import_dialog(app: AppHandle) -> Vec<Value> {
    use tauri_plugin_dialog::DialogExt;

    let (sender, receiver) = tokio::sync::oneshot::channel();

    app.dialog()
        .file()
        .set_title("Выбери звуки для саундпада")
        .add_filter(
            "Аудио",
            &["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "webm"],
        )
        .pick_files(move |paths| {
            let _ = sender.send(paths);
        });

    let Ok(paths) = receiver.await else {
        return vec![];
    };
    let Some(paths) = paths else { return vec![] };

    let dir = match soundpad_dir(&app) {
        Ok(dir) => dir,
        Err(_) => return vec![],
    };

    let mut imported = Vec::new();

    for path in paths {
        let Ok(src) = path.into_path() else { continue };

        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let allowed = ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "webm"];
        if !allowed.contains(&ext.as_str()) {
            continue;
        }

        // Имя пода — имя файла без расширения; артист пустой (свой файл).
        let stem = src
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Звук")
            .to_string();

        let file_name = format!("{} - {}.{}", safe_file_name(""), safe_file_name(&stem), ext);
        let target = unique_path(&dir, &file_name);

        if tokio::fs::copy(&src, &target).await.is_err() {
            continue;
        }

        let target_for_probe = target.clone();
        let duration = tokio::task::spawn_blocking(move || probe_audio_duration(&target_for_probe))
            .await
            .unwrap_or(0.0);

        imported.push(serde_json::json!({
            "name": stem,
            "path": target.to_string_lossy(),
            "duration": duration,
        }));
    }

    imported
}

/// Удалить файл из саундпада.
///
/// Принимаем только пути внутри папки саундпада: команда не должна
/// удалять произвольные файлы, даже если интерфейс ошибётся.
#[tauri::command]
fn soundpad_delete(app: AppHandle, path: String) -> Result<Value, String> {
    let dir = soundpad_dir(&app)?;
    let target = std::path::PathBuf::from(&path);

    let inside = target
        .canonicalize()
        .ok()
        .zip(dir.canonicalize().ok())
        .map(|(file, base)| file.starts_with(base))
        .unwrap_or(false);
    if !inside {
        return Err("Файл лежит вне папки саундпада".to_string());
    }

    std::fs::remove_file(&target).map_err(|e| format!("Не удалось удалить файл: {e}"))?;
    Ok(serde_json::json!({ "ok": true }))
}

// --- Окно ------------------------------------------------------------------

fn main_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main")
}

#[tauri::command]
async fn window_minimize(app: tauri::AppHandle) -> Result<bool, String> {
    let win = main_window(&app).ok_or_else(|| "Главное окно не найдено".to_string())?;
    win.minimize().map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
async fn window_toggle_maximize(app: tauri::AppHandle) -> Result<bool, String> {
    let win = main_window(&app).ok_or_else(|| "Главное окно не найдено".to_string())?;
    if win.is_maximized().map_err(|e| e.to_string())? {
        win.unmaximize().map_err(|e| e.to_string())?;
    } else {
        win.maximize().map_err(|e| e.to_string())?;
    }
    win.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
async fn window_is_maximized(app: tauri::AppHandle) -> bool {
    main_window(&app)
        .and_then(|win| win.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
async fn window_close(app: tauri::AppHandle) -> Result<bool, String> {
    let win = main_window(&app).ok_or_else(|| "Главное окно не найдено".to_string())?;
    win.close().map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
fn show_window(app: tauri::AppHandle) {
    focus_main_window(app);
}

#[tauri::command]
fn set_fullscreen(app: tauri::AppHandle, value: bool) {
    if let Some(win) = main_window(&app) {
        let _ = win.set_fullscreen(value);
        let _ = app.emit("app-fullscreen-changed", value);
    }
}

/// Перетаскивание окна мышью — аналог `-webkit-app-region: drag`.
#[tauri::command]
fn window_start_dragging(app: tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = handle.get_webview_window("main") {
            let _ = win.start_dragging();
        }
    });
}

// --- Запуск ----------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_log::Builder::new().build())
        // Один экземпляр: повторный запуск просто показывает существующее
        // окно (включая восстановление из трея), а не открывает второе.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .manage(AppState {
            sc: SoundCloud::new(),
            token_before_login: std::sync::Mutex::new(None),
        })
        .manage(discord::DiscordRpc::new())
        .manage(AgentState {
            api: std::sync::Arc::new(agent_api::AgentApi::new()),
            handle: std::sync::Mutex::new(None),
        })
        .setup(|app| {
            // Окно без рамки: полосу под изменение размера красим в цвет
            // приложения, а углы срезаем регионом — тогда окно выглядит
            // скруглённым и без белой каймы.
            if let Some(win) = app.get_webview_window("main") {
                use tauri::webview::Color;

                let _ = win.set_background_color(Some(Color(18, 18, 18, 255)));
                // Оставляем системные флаги resize/maximize: Tauri использует
                // их для корректного maximize/restore. Светлую кайму скрывает DWM.
                transparent::paint_frame(&win.as_ref().window(), 0x00121212);
                transparent::hide_border(&win.as_ref().window());
                corners::apply_webview(&win, corners::CORNER_RADIUS);
            }

            // Сессия общая с Electron-версией: вход там подхватывается здесь.
            sync::watch_session(app.handle().clone());

            // Иконка в трее: из неё приложение возвращается и выходит.
            if let Err(e) = create_tray(app.handle()) {
                eprintln!("Не удалось создать трей: {e}");
            }

            // Свой значок из настроек: окно и трей получают его при старте.
            if let Some(path) = custom_icon_file() {
                if let Err(e) = apply_app_icon(app.handle(), Some(&path)) {
                    eprintln!("Не удалось применить свой значок: {e}");
                }
            }

            // Медиа-клавиши: play/pause, следующий, предыдущий.
            register_media_keys(app.handle());

            // Глобальные хоткеи саундпада (Ctrl+Alt+1..9), если включены.
            register_soundpad_hotkeys(app.handle());

            // Локальный API для агентов.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = match handle.try_state::<AgentState>() {
                    Some(state) => state,
                    None => return,
                };
                let _ = configure_agent_api(handle.clone(), &state, None).await;
            });


            // Приглушение при чужом звуке: фоновый опрос WASAPI-сессий,
            // событие `other-audio-active` уходит фронту (см. ducking.rs).
            #[cfg(windows)]
            ducking::spawn(app.handle().clone());
            // Discord Rich Presence подключаем сразу, если он включён.
            let config = config::load();
            let enabled = config
                .get("discordEnabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let client_id = discord_client_id(&config);

            if enabled && !client_id.is_empty() {
                if let Some(rpc) = app.try_state::<discord::DiscordRpc>() {
                    rpc.connect(&client_id);
                }
            }

            // Access-токен SoundCloud живёт сутки — продлеваем заранее,
            // раз в 15 минут проверяя срок, чтобы вход не отваливался.
            let refresh_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(900)).await;

                    let state = refresh_app.state::<AppState>();
                    let (_, token) = state.sc.session();
                    let Some(token) = token else { continue };

                    let needs_refresh = match session::token_expires_in(&token) {
                        Some(left) => left < 1800,
                        None => false,
                    };
                    if !needs_refresh {
                        continue;
                    }

                    match state.sc.refresh_session().await {
                        Ok(header) => {
                            let _ = config::set_value(
                                "scCookies",
                                Value::String(header),
                            );
                            log::info!("Сессия SoundCloud продлена фоновым обновлением");
                        }
                        Err(e) => {
                            log::warn!("Фоновое обновление сессии не удалось: {e}");
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_client_id,
            resolve_stream,
            sc_request,
            sc_write,
            toggle_like,
            get_lyrics,
            get_lyrics_from_url,
            get_synced_lyrics,
            clear_lyrics_cache,
            list_custom_fonts,
            import_custom_font,
            remove_custom_font,
            get_app_icon,
            pick_app_icon,
            reset_app_icon,
            agent_api_config,
            send_agent_response,
            check_for_updates,
            get_update_manifest_url,
            set_update_manifest_url,
            set_update_channel,
            get_update_channel,
            install_update,
            open_user_data,
            minimize_to_tray,
            discord_status,
            set_discord_config,
            set_discord_presence,
            open_auth_window,
            open_manual_login,
            open_real_login,
            close_login_window,
            import_cookies,
            restore_session,
            has_session,
            check_login,
            dump_session_cookies,
            logout,
            get_config,
            set_config_value,
            set_close_to_tray,
            set_theme,
            set_volume,
            open_external,
            log_action,
            window_minimize,
            window_toggle_maximize,
            window_is_maximized,
            window_close,
            window_start_dragging,
            download_track,
            find_download,
            find_downloads,
            list_downloads,
            soundpad_save,
            soundpad_import,
            soundpad_import_dialog,
            set_soundpad_hotkeys,
            get_soundpad_hotkeys,
            soundpad_delete,
            get_proxy_url,
            set_proxy_url,
            test_proxy,
            open_path,
            show_window,
            set_fullscreen,
        ])
        .on_window_event(|window, event| {
            // При изменении размера регион окна надо пересоздать,
            // иначе скругление перестанет совпадать с краями.
            if let WindowEvent::Resized(_) = event {
                if window.label() == "main" {
                    corners::apply(window, corners::CORNER_RADIUS);
                }
                return;
            }

            // Скрытое или свёрнутое окно не должно крутить анимации и
            // перерисовывать интерфейс — сообщаем фронтенду о состоянии.
            // Окно без фокуса тоже считаем фоном: пользователь на него
            // не смотрит, а анимации всё равно жгут CPU.
            if window.label() == "main" {
                if let WindowEvent::Focused(focused) = event {
                    let _ = window.emit("window-focus", *focused);
                }
            }

            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main" {
                    return;
                }

                // По настройке: крестик либо сворачивает в трей, либо выходит.
                let close_to_tray = config::load()
                    .get("closeToTray")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);

                if close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    let handle = window.app_handle().clone();
                    let _ = window.destroy();
                    handle.exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("не удалось запустить приложение");
}

// --- Тесты ----------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_forbidden_chars_with_space() {
        // Слэш и двоеточие — частые гости в названиях треков.
        assert_eq!(safe_file_name("AC/DC - Back:In Black"), "AC DC - Back In Black");
        assert_eq!(safe_file_name("Что?"), "Что");
    }

    #[test]
    fn keeps_names_without_underscores() {
        // Раньше запрещённые символы превращались в «_», и имя файла
        // выглядело как мусор.
        let name = safe_file_name("Стас Гребешок - с забитой глоткой");
        assert_eq!(name, "Стас Гребешок - с забитой глоткой");
        assert!(!name.contains('_'));
    }

    #[test]
    fn falls_back_to_track_for_empty_names() {
        assert_eq!(safe_file_name("   "), "track");
        assert_eq!(safe_file_name("..."), "track");
        assert_eq!(safe_file_name("///"), "track");
    }

    #[test]
    fn collapses_repeated_spaces() {
        assert_eq!(safe_file_name("a  /  b"), "a b");
    }
}
