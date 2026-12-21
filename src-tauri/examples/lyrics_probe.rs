//! Проверка поиска по реальным метаданным SoundCloud без вывода текста песни.
use soundwave_lib::{lyrics::{get_lyrics, get_synced_lyrics}, soundcloud::SoundCloud};
use std::time::Instant;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let url = args.get(1).map(String::as_str)
        .unwrap_or("https://soundcloud.com/ezhaxx/avgust-bassbust");
    let sc = SoundCloud::new();
    let track = sc.api(reqwest::Method::GET, "/resolve", &[("url".into(), url.into())])
        .await.expect("Не удалось получить метаданные SoundCloud");
    let title = track["title"].as_str().unwrap_or("");
    let artist = track["user"]["username"].as_str().unwrap_or("");
    let description = track["description"].as_str().unwrap_or("");
    let duration = track["duration"].as_f64().unwrap_or(0.0);
    println!("МЕТАДАННЫЕ: id={} title={title:?} artist={artist:?} duration={duration} description={description:?}", track["id"]);
    if args.iter().any(|arg| arg == "--metadata") { return; }
    let started = Instant::now();
    let plain = get_lyrics(title, artist, description, duration).await;
    println!("ТЕКСТ: found={} title={:?} artist={:?} source={:?} url={:?} error={:?} за {:?}",
        plain.found, plain.title, plain.artist, plain.source, plain.url, plain.error, started.elapsed());
    let resolved_title = plain.title.as_deref().unwrap_or(title);
    let resolved_artist = plain.artist.as_deref().unwrap_or(artist);
    let synced = get_synced_lyrics(resolved_title, resolved_artist, duration).await;
    println!("КАРАОКЕ: found={} title={:?} artist={:?} source={:?}",
        synced.found, synced.title, synced.artist, synced.source);
}
