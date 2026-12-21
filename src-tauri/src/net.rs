//! Общий HTTP-слой с прокси из настроек.
//!
//! Прокси задаётся в настройках («Сеть»): `socks5://логин:пароль@хост:порт`,
//! `socks5h://…` или `http(s)://…`. Пустое значение — прямое соединение.
//! Клиенты SoundCloud и текстов собираются при старте приложения, поэтому
//! смена прокси полностью вступает в силу после перезапуска; одноразовые
//! запросы (обложки, скачивание, проверка) читают настройку каждый раз.

use crate::config;

/// Прокси из настроек: непустая строка или None.
pub fn proxy_url() -> Option<String> {
    let raw = config::load()
        .get("proxyUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    (!raw.is_empty()).then_some(raw)
}

/// Прокси для апдейтера: он принимает адрес отдельным методом.
pub fn proxy_for_updater() -> Option<reqwest::Url> {
    let raw = proxy_url()?;
    match reqwest::Url::parse(&raw) {
        Ok(url) => Some(url),
        Err(e) => {
            eprintln!("Прокси для обновлений не распознан: {e}");
            None
        }
    }
}

/// Конструктор клиента с применённым прокси: модули добавляют свои
/// заголовки и таймауты.
pub fn builder() -> reqwest::ClientBuilder {
    let mut builder = reqwest::Client::builder();
    if let Some(proxy) = proxy_url() {
        match reqwest::Proxy::all(&proxy) {
            Ok(proxy) => builder = builder.proxy(proxy),
            Err(e) => eprintln!("Прокси {proxy:?} не распознан: {e}"),
        }
    }
    builder
}

/// Готовый клиент с прокси из настроек — для одноразовых запросов
/// (обложки, скачивание), которым не нужны свои заголовки.
pub fn client() -> reqwest::Client {
    builder().build().unwrap_or_else(|_| reqwest::Client::new())
}

/// Проверка соединения: GET до soundcloud.com через указанный адрес.
///
/// `url` — значение из поля настроек, проверяем до сохранения; пустая
/// строка — проверяем прямое соединение. Любой HTTP-ответ означает, что
/// туннель работает; ошибка транспорта — что прокси недоступен.
pub async fn test(url: &str) -> Result<String, String> {
    let started = std::time::Instant::now();

    let mut builder = reqwest::Client::builder()
        .user_agent(crate::soundcloud::BROWSER_UA)
        .timeout(std::time::Duration::from_secs(10));
    let trimmed = url.trim();
    if !trimmed.is_empty() {
        let proxy = reqwest::Proxy::all(trimmed)
            .map_err(|e| format!("Прокси не распознан: {e}"))?;
        builder = builder.proxy(proxy);
    }
    let client = builder
        .build()
        .map_err(|e| format!("Не удалось собрать клиент: {e}"))?;

    let response = client
        .get("https://soundcloud.com/")
        .send()
        .await
        .map_err(|e| format!("Соединение не прошло: {e}"))?;

    let status = response.status();
    let ms = started.elapsed().as_millis();
    Ok(format!(
        "Соединение есть: HTTP {} за {} мс",
        status.as_u16(),
        ms
    ))
}
