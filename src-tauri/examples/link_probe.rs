//! Проверка ручной привязки: текст по прямой ссылке на Genius.
#[tokio::main]
async fn main() {
    for (url, title) in [
        (
            "https://genius.com/Instasamka-and-olga-buzova-i-want-lyrics",
            "I WANT HARDTEKK",
        ),
        (
            "https://genius.com/Pal-laich-villain-madk1d-cover-lyrics",
            "Движуха (VILLAIN, madk1d - ДИНАСТИЯ cover)",
        ),
        (
            "https://genius.com/Katya-sambuca-clan-lyrics",
            "Клан mylancore (speed up)",
        ),
    ] {
        let result = soundwave_lib::lyrics::get_lyrics_from_url(url, title).await;
        println!(
            "{url}\n  found={} title={:?} artist={:?} tempo={:?} len={} error={:?}",
            result.found,
            result.title,
            result.artist,
            result.tempo_modified,
            result.lyrics.as_deref().map(|v| v.chars().count()).unwrap_or(0),
            result.error
        );
    }
}
