// Удаление SoundWave.
//
// Свой маленький деинсталлятор без зависимостей: спрашивает про настройки,
// запускает собственную копию из %TEMP% (чтобы можно было стереть папку
// установки целиком), чистит файлы, ярлыки и реестр.

#![windows_subsystem = "windows"]

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

#[allow(non_snake_case)]
mod ffi {
    #[link(name = "user32")]
    extern "system" {
        pub fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        pub fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    }
}

const MB_YESNO: u32 = 0x0000_0004;
const MB_ICONQUESTION: u32 = 0x0000_0020;
const MB_ICONWARNING: u32 = 0x0000_0030;
const MB_TOPMOST: u32 = 0x0004_0000;
const IDYES: i32 = 6;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MOVEFILE_DELAY_UNTIL_REBOOT: u32 = 0x0000_0004;

const UNINST_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\SoundWave";
const MANU_KEY: &str = r"Software\c4elovek\SoundWave";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

fn wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

fn ask(text: &str, title: &str, icon: u32) -> bool {
    let text = wide(text);
    let title = wide(title);
    let res = unsafe {
        ffi::MessageBoxW(
            0,
            text.as_ptr(),
            title.as_ptr(),
            MB_YESNO | icon | MB_TOPMOST,
        )
    };
    res == IDYES
}

/// Полный путь к системной утилите: не ищем `reg`/`taskkill`/`cmd` по PATH
/// и рядом с деинсталлятором в `%TEMP%`.
fn sys_tool(relative: &str) -> PathBuf {
    if let Some(root) = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("WINDIR")) {
        let path = PathBuf::from(root).join("System32").join(relative);
        if path.is_file() {
            return path;
        }
    }
    PathBuf::from(relative)
}

fn hidden(cmd: &str, args: &[&str]) {
    let resolved = sys_tool(cmd);
    let mut c = Command::new(resolved);
    c.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = c.status();
}

fn appdata_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for (var, names) in [
        ("APPDATA", ["soundwave", "com.c4elovek.soundwave"]),
        ("LOCALAPPDATA", ["soundwave", "com.c4elovek.soundwave"]),
    ] {
        if let Some(base) = std::env::var_os(var) {
            for name in names {
                out.push(Path::new(&base).join(name));
            }
        }
    }
    out
}

fn shortcut_paths() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE") {
        let home = PathBuf::from(home);
        out.push(home.join("Desktop").join("SoundWave.lnk"));
        out.push(
            home.join(r"AppData\Roaming\Microsoft\Windows\Start Menu\Programs")
                .join("SoundWave.lnk"),
        );
        out.push(
            home.join(r"AppData\Roaming\Microsoft\Windows\Start Menu\Programs\SoundWave")
                .join("SoundWave.lnk"),
        );
    }
    if let Some(public) = std::env::var_os("PUBLIC") {
        out.push(Path::new(&public).join("Desktop").join("SoundWave.lnk"));
    }
    if let Some(pd) = std::env::var_os("ProgramData") {
        let pd = PathBuf::from(pd);
        out.push(
            pd.join(r"Microsoft\Windows\Start Menu\Programs\SoundWave")
                .join("SoundWave.lnk"),
        );
    }
    out
}

fn remove_path(path: &Path) {
    if path.is_dir() {
        let _ = std::fs::remove_dir_all(path);
    } else if path.exists() {
        let _ = std::fs::remove_file(path);
    }
}

fn clear_install_dir(dir: &Path) {
    // Убираем только файлы приложения: если пользователь выбрал общую папку,
    // чужие файлы рядом остаться должны.
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name == "soundwave.exe"
                || name == "uninstall.exe"
                || name.starts_with("soundwave.exe.old")
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    // Папку убираем, только если она опустела.
    let _ = std::fs::remove_dir(dir);
}

fn clean_registry() {
    hidden("reg.exe", &["delete", &format!(r"HKCU\{UNINST_KEY}"), "/f"]);
    hidden("reg.exe", &["delete", &format!(r"HKLM\{UNINST_KEY}"), "/f"]);
    hidden("reg.exe", &["delete", &format!(r"HKCU\{MANU_KEY}"), "/f"]);
    hidden("reg.exe", &["delete", &format!(r"HKLM\{MANU_KEY}"), "/f"]);
    hidden(
        "reg.exe",
        &["delete", &format!(r"HKCU\{RUN_KEY}"), "/v", "SoundWave", "/f"],
    );
}

fn schedule_self_delete() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };

    // Сразу после выхода удаляем себя вместе с временным .bat-помощником.
    // Имя случайное, а `%` в пути экранируется, чтобы cmd не раскрыл
    // переменные окружения внутри кавычек.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let bat = std::env::temp_dir().join(format!(
        "soundwave-clean-{}-{stamp}.bat",
        std::process::id()
    ));
    let exe_arg = exe.to_string_lossy().replace('%', "%%");
    let script = format!(
        "@echo off\r\nping -n 3 127.0.0.1 >nul\r\ndel /f /q \"{exe_arg}\"\r\ndel /f /q \"%~f0\"\r\n"
    );

    if std::fs::write(&bat, script).is_ok() {
        let mut cmd = Command::new(sys_tool("cmd.exe"));
        cmd.args(["/d", "/c", &bat.to_string_lossy()]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if cmd.spawn().is_ok() {
            return;
        }
    }

    // Запасной вариант: система уберёт файл при перезагрузке.
    let path = wide(&exe.to_string_lossy());
    unsafe {
        ffi::MoveFileExW(path.as_ptr(), std::ptr::null(), MOVEFILE_DELAY_UNTIL_REBOOT);
    }
}

/// Вторая копия, запущенная из %TEMP%: файлы уже никем не держатся.
/// Проверяет, что путь можно чистить: абсолютный, не корень диска и не
/// системный каталог.
fn safe_install_dir(dir: &Path) -> bool {
    if !dir.is_absolute() {
        return false;
    }
    let key = dir
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .replace('/', "\\")
        .to_lowercase();
    if key.is_empty() || key.ends_with(':') {
        return false;
    }
    let win = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let win_key = win
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_lowercase();
    if key == win_key || key.starts_with(&format!("{win_key}\\")) {
        return false;
    }
    true
}

fn pass_two(dir: &Path, clear_settings: bool) {
    if !safe_install_dir(dir) {
        return;
    }
    std::thread::sleep(Duration::from_millis(900));
    hidden("taskkill.exe", &["/IM", "soundwave.exe", "/F"]);
    std::thread::sleep(Duration::from_millis(600));

    clear_install_dir(dir);
    for lnk in shortcut_paths() {
        let _ = std::fs::remove_file(&lnk);
        if let Some(parent) = lnk.parent() {
            if parent
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.eq_ignore_ascii_case("SoundWave"))
                .unwrap_or(false)
            {
                // Удаляем папку меню «Пуск», только если она опустела.
                let _ = std::fs::remove_dir(parent);
            }
        }
    }
    clean_registry();

    if clear_settings {
        for d in appdata_dirs() {
            remove_path(&d);
        }
    }

    schedule_self_delete();
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.first().map(|a| a.as_str()) == Some("--pass2") {
        let dir = args.get(1).map(PathBuf::from).unwrap_or_default();
        let clear = args.get(2).map(|a| a == "clear").unwrap_or(false);
        // Второй проход принимаем только для папки с файлами SoundWave и
        // только если она не системная.
        if safe_install_dir(&dir)
            && (dir.join("uninstall.exe").is_file() || dir.join("soundwave.exe").is_file())
        {
            pass_two(&dir, clear);
        }
        return;
    }

    let own_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_default();

    let silent = args.iter().any(|a| a.eq_ignore_ascii_case("/S"));

    if !silent {
        if !ask(
            "Удалить SoundWave с этого компьютера?",
            "Удаление SoundWave",
            MB_ICONQUESTION,
        ) {
            return;
        }
    }

    let clear_settings = if silent {
        false
    } else {
        ask(
            "Удалить также настройки, кэш и сохранённые тексты песен?\r\n\r\n\
             «Да» — удалить всё. «Нет» — оставить данные для будущих установок.",
            "Удаление SoundWave",
            MB_ICONWARNING,
        )
    };

    if own_dir.as_os_str().is_empty() {
        return;
    }

    let temp = std::env::temp_dir();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let copy = temp.join(format!(
        "soundwave-uninstall-{}-{stamp}.exe",
        std::process::id()
    ));

    if std::fs::copy(
        std::env::current_exe().unwrap_or_default(),
        &copy,
    )
    .is_ok()
    {
        let mut c = Command::new(&copy);
        c.arg("--pass2")
            .arg(&own_dir)
            .arg(if clear_settings { "clear" } else { "keep" });
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(CREATE_NO_WINDOW);
        }
        let _ = c.spawn();
        return;
    }

    // Копию в %TEMP% сделать не удалось — удаляем что можем на месте.
    pass_two(&own_dir, clear_settings);
}
