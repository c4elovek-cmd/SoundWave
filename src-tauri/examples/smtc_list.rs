//! Разовая диагностика: перечисляет активные SMTC-сессии Windows — то, что
//! видят лончеры и оверлеи. Запуск: `cargo run --example smtc_list`.

use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager;

fn main() {
    let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .unwrap()
        .join()
        .expect("не удалось получить менеджер SMTC");

    let sessions = manager.GetSessions().expect("нет списка сессий");
    println!("всего сессий: {}", sessions.Size().unwrap_or(0));

    for s in sessions {
        let props = s
            .TryGetMediaPropertiesAsync()
            .unwrap()
            .join()
            .expect("свойства сессии");
        let status = s
            .GetPlaybackInfo()
            .and_then(|p| p.PlaybackStatus())
            .unwrap_or_default();
        println!(
            "app: {:?} | status: {:?} | title: {:?} | artist: {:?}",
            s.SourceAppUserModelId().unwrap_or_default(),
            status,
            props.Title().unwrap_or_default(),
            props.Artist().unwrap_or_default(),
        );
    }
}
