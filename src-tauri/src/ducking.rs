//! Определение чужого звука: играет ли сейчас другое приложение.
//!
//! Через WASAPI раз в секунду опрашиваются активные сессии устройства
//! вывода по умолчанию. Свои процессы (`soundwave.exe` и хост WebView2
//! `msedgewebview2.exe`) исключаются — их звук и есть наша музыка.
//! Итог уходит во фронтенд событием `other-audio-active`; приглушение
//! громкости остаётся на стороне фронтенда, как его настройка.

#![cfg(windows)]

use std::time::Duration;

use windows::core::Interface;
use windows::Win32::Media::Audio::{
    IAudioPeakMeter, IAudioSessionControl2, IAudioSessionEnumerator, IAudioSessionManager2,
    IMMDeviceEnumerator, AudioSessionStateActive, MMDeviceEnumerator, eMultimedia, eRender,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::Foundation::CloseHandle;

use tauri::{AppHandle, Emitter};

/// Порог пика сессии, ниже которого звук считаем тишиной: приостановленные
/// плееры и «нулёвые» вкладки не должны глушить музыку.
const PEAK_THRESHOLD: f32 = 0.02;

/// Процессы, чей звук считается «нашим»: сам плеер и его веб-движок.
fn is_own_process(image: &str) -> bool {
    let lowered = image.to_ascii_lowercase();
    lowered == "soundwave.exe" || lowered == "msedgewebview2.exe"
}

/// Имя исполняемого файла процесса по PID (без пути).
fn process_image_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(handle);

        if ok.is_err() || len == 0 {
            return None;
        }

        let full = String::from_utf16_lossy(&buf[..len as usize]);
        full.rsplit(['\\', '/']).next().map(|s| s.to_string())
    }
}

/// Проверка устройства вывода по умолчанию: есть ли слышимый звук чужих процессов.
fn other_audio_on_device() -> windows::core::Result<bool> {
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
        let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
        let sessions: IAudioSessionEnumerator = manager.GetSessionEnumerator()?;

        let count = sessions.GetCount()?;
        let mut loud_others = false;

        for i in 0..count {
            let ctl = sessions.GetSession(i)?;
            let ctl2: IAudioSessionControl2 = ctl.cast()?;

            // Система звуков Windows PID не отдаёт (сессия без процесса) —
            // приглушать на уведомления не будем.
            let pid = ctl2.GetProcessId()?;
            if pid == 0 {
                continue;
            }

            if ctl2.GetState()? != AudioSessionStateActive {
                continue;
            }

            let meter: IAudioPeakMeter = ctl.cast()?;
            let peak = match meter.GetChannelCount() {
                Ok(channels) if channels > 0 => {
                    let mut max = 0f32;
                    for ch in 0..channels {
                        if let Ok(level) = meter.GetLevel(ch) {
                            max = max.max(level);
                        }
                    }
                    max
                }
                _ => continue,
            };

            if peak < PEAK_THRESHOLD {
                continue;
            }

            match process_image_name(pid) {
                Some(image) if !is_own_process(&image) => {
                    loud_others = true;
                    break;
                }
                _ => {}
            }
        }

        Ok(loud_others)
    }
}

/// Инициализация COM в текущем потоке, затем опрос.
fn other_audio_active() -> bool {
    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        if hr.is_err() && hr.0 != -2147417850 {
            // -2147417850 = RPC_E_CHANGED_MODE: поток уже живёт в другом
            // COM-режиме, работать в нём можно, инициализировать не нужно.
            return false;
        }

        let result = other_audio_on_device();

        if hr.is_ok() {
            CoUninitialize();
        }

        result.unwrap_or(false)
    }
}

/// Фоновый цикл: раз в секунду опрашивает устройство и шлёт событие
/// только при смене состояния (true ↔ false).
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last: Option<bool> = None;

        loop {
            let active = other_audio_active();
            if last != Some(active) {
                let _ = app.emit("other-audio-active", active);
                last = Some(active);
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    });
}
