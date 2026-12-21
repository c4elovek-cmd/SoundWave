// Установщик SoundWave.
//
// Собственный установщик: своё окно, свой интерфейс, свой код установки.
// Приложение вшито в exe и распаковывается в выбранную папку; ярлыки и
// записи «Установка и удаление» создаются здесь же.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::Manager;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PRODUCT: &str = "SoundWave";
const PUBLISHER: &str = "c4elovek";
const APP_EXE: &str = "soundwave.exe";
const UNINST_EXE: &str = "uninstall.exe";
const URL: &str = "https://github.com/c4elovek-cmd/SoundWave";
const APP_VERSION: &str = env!("SW_VERSION");

const UNINST_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\SoundWave";
const MANU_KEY: &str = r"Software\c4elovek\SoundWave";

/// Полный путь к системной утилите: искать `reg`/`taskkill`/`powershell` по
/// PATH нельзя — рядом с установщиком может лежать подменённый файл.
fn sys_tool(relative: &str) -> PathBuf {
    if let Some(root) = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("WINDIR")) {
        let path = PathBuf::from(root).join("System32").join(relative);
        if path.is_file() {
            return path;
        }
    }
    PathBuf::from(relative)
}

/// Ключ пути для сравнения: без хвостовых разделителей, в нижнем регистре.
fn path_key(path: &Path) -> String {
    path.to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .replace('/', "\\")
        .to_lowercase()
}

/// Запрещённые для установки каталоги: корни дисков, Windows и системные
/// папки верхнего уровня.
fn is_forbidden_dir(path: &Path) -> bool {
    let key = path_key(path);
    if key.is_empty() || key.ends_with(':') {
        return true;
    }

    let win = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let win_key = path_key(&win);
    if key == win_key || key.starts_with(&format!("{win_key}\\")) {
        return true;
    }

    for var in [
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "PUBLIC",
    ] {
        if let Some(value) = std::env::var_os(var) {
            let dir_key = path_key(Path::new(&value));
            if !dir_key.is_empty() && key == dir_key {
                return true;
            }
        }
    }
    false
}

/// Проверяет путь установки до записи файлов.
fn validate_install_dir(target: &Path) -> Result<(), String> {
    if !target.is_absolute() {
        return Err("Нужен полный путь, например C:\\Users\\Имя\\SoundWave.".into());
    }
    if target
        .to_string_lossy()
        .chars()
        .any(|c| c == '"' || c.is_control())
    {
        return Err("Путь содержит недопустимые символы.".into());
    }
    if target
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Путь не должен содержать «..».".into());
    }
    if is_forbidden_dir(target) {
        return Err(format!(
            "Папка «{}» недоступна для установки — выберите другую.",
            target.display()
        ));
    }
    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err("Папка установки не должна быть ссылкой — выберите другую.".into());
        }
    }
    Ok(())
}

static PAYLOAD: &[u8] = include_bytes!("../../../payload/soundwave.exe");
static UNINSTALLER: &[u8] = include_bytes!("../../../payload/uninstall.exe");

/// Радиус скругления окна установщика.
const CORNER_RADIUS: i32 = 14;

/// Скруглённые углы окна.
///
/// У frameless-окна Tauri прозрачности нет, поэтому CSS-радиусы ничего не
/// обрезают. Задаём окну регион `CreateRoundRectRgn` — Windows физически
/// скругляет окно, и в углах видно рабочий стол.
#[cfg(windows)]
mod round {
    use std::ffi::c_void;
    use tauri::Window;

    unsafe extern "system" {
        fn CreateRoundRectRgn(
            left: i32,
            top: i32,
            right: i32,
            bottom: i32,
            width: i32,
            height: i32,
        ) -> *mut c_void;
        fn SetWindowRgn(hwnd: *mut c_void, region: *mut c_void, redraw: i32) -> i32;
    }

    pub fn apply(window_type: &Window, radius: i32) {
        let Ok(hwnd) = window_type.hwnd() else {
            return;
        };
        let Ok(size) = window_type.outer_size() else {
            return;
        };
        let width = size.width as i32;
        let height = size.height as i32;
        if width <= 0 || height <= 0 {
            return;
        }

        unsafe {
            // Регион система забирает себе — освобождать его после нельзя.
            let region = CreateRoundRectRgn(0, 0, width + 1, height + 1, radius * 2, radius * 2);
            if !region.is_null() {
                SetWindowRgn(hwnd.0, region, 1);
            }
        }
    }
}

#[cfg(not(windows))]
mod round {
    pub fn apply(_window: &tauri::Window, _radius: i32) {}
}

#[derive(Clone, Serialize)]
struct Progress {
    percent: u8,
    text: String,
    done: bool,
}

static PROGRESS: Mutex<Progress> = Mutex::new(Progress {
    percent: 0,
    text: String::new(),
    done: false,
});

#[derive(Serialize)]
struct PrevInstall {
    dir: String,
    version: Option<String>,
}

#[derive(Serialize)]
struct EnvInfo {
    version: String,
    dir: String,
    previous: Option<PrevInstall>,
    size_mb: String,
}

fn set_progress(percent: u8, text: &str) {
    if let Ok(mut p) = PROGRESS.lock() {
        p.percent = percent;
        p.text = text.to_string();
        p.done = false;
    }
}

fn finish_progress() {
    if let Ok(mut p) = PROGRESS.lock() {
        p.percent = 100;
        p.text = "Готово".to_string();
        p.done = true;
    }
}

#[tauri::command]
fn progress() -> Progress {
    PROGRESS.lock().map(|p| p.clone()).unwrap_or(Progress {
        percent: 0,
        text: String::new(),
        done: false,
    })
}

fn default_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"))
        .join(PRODUCT)
}

fn reg_get(key: &str, value: &str) -> Option<String> {
    let mut cmd = Command::new(sys_tool("reg.exe"));
    cmd.args(["query", key, "/v", value]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let line = line.trim_start();
        if let Some(rest) = line.strip_prefix(value) {
            let rest = rest.trim_start();
            let (_, data) = rest.split_once(char::is_whitespace)?;
            let mut data = data.trim().to_string();
            if data.len() > 1 && data.starts_with('"') && data.ends_with('"') {
                data = data[1..data.len() - 1].to_string();
            }
            if !data.is_empty() {
                return Some(data);
            }
        }
    }
    None
}

fn reg_add(key: &str, value: Option<&str>, kind: &str, data: &str) {
    let mut cmd = Command::new(sys_tool("reg.exe"));
    cmd.arg("add").arg(key);
    match value {
        Some(v) => cmd.args(["/v", v]),
        None => cmd.arg("/ve"),
    };
    cmd.args(["/t", kind, "/d", data, "/f"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd.status();
}

fn reg_delete(key: &str) {
    let mut cmd = Command::new(sys_tool("reg.exe"));
    cmd.args(["delete", key, "/f"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd.status();
}

fn previous_install() -> Option<PrevInstall> {
    for root in ["HKLM", "HKCU"] {
        let key = format!(r"{root}\{UNINST_KEY}");
        if let Some(dir) = reg_get(&key, "InstallLocation") {
            let path = PathBuf::from(&dir);
            if path.is_dir()
                && validate_install_dir(&path).is_ok()
                && path.join(APP_EXE).is_file()
            {
                return Some(PrevInstall {
                    dir,
                    version: reg_get(&key, "DisplayVersion"),
                });
            }
        }
    }
    None
}

fn arg_dir() -> Result<Option<String>, String> {
    let args: Vec<String> = std::env::args().collect();
    let Some(pos) = args.iter().position(|a| a == "--dir") else {
        return Ok(None);
    };
    match args.get(pos + 1) {
        Some(value) if !value.trim().is_empty() && !value.starts_with("--") => {
            Ok(Some(value.clone()))
        }
        _ => Err("Аргумент --dir требует путь к папке.".into()),
    }
}

#[tauri::command]
fn env_info() -> EnvInfo {
    let previous = previous_install();
    // Путь важнее всего приходит из --dir: так установщик продолжают после
    // перезапуска с правами администратора.
    let dir = arg_dir()
        .ok()
        .flatten()
        .or_else(|| previous.as_ref().map(|p| p.dir.clone()))
        .unwrap_or_else(|| default_dir().to_string_lossy().to_string());

    let bytes = PAYLOAD.len() + UNINSTALLER.len();
    let size_mb = format!("{:.0}", (bytes as f64 / 1_048_576.0).ceil());

    EnvInfo {
        version: APP_VERSION.to_string(),
        dir,
        previous,
        size_mb,
    }
}

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle, current: String) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let mut dialog = app
        .dialog()
        .file()
        .set_title("Куда установить SoundWave");
    let current_path = PathBuf::from(&current);
    if current_path.is_dir() {
        dialog = dialog.set_directory(&current_path);
    } else if let Some(parent) = current_path.parent() {
        if parent.is_dir() {
            dialog = dialog.set_directory(parent);
        }
    }
    dialog
        .blocking_pick_folder()
        .map(|p| p.to_string())
        .filter(|p| !p.is_empty())
}

fn kill_app() {
    let mut cmd = Command::new(sys_tool("taskkill.exe"));
    cmd.args(["/IM", APP_EXE, "/F"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd.status();
}

fn err_text(e: std::io::Error, dir: &Path) -> String {
    match e.kind() {
        std::io::ErrorKind::PermissionDenied => format!(
            "Нет прав на запись в «{}». Выберите другую папку или разрешите установку от имени администратора.",
            dir.display()
        ),
        _ => format!("Не удалось записать файлы: {e}"),
    }
}

fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    // Случайное имя во временном файле: предсказуемый `*.new` можно
    // заранее подменить ссылкой.
    let tmp = dir.join(format!(".soundwave-{}-{stamp}.tmp", std::process::id()));
    fs::write(&tmp, bytes)?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn remove_previous(target: &Path) {
    let Some(prev) = previous_install() else {
        return;
    };
    let prev_dir = PathBuf::from(&prev.dir);
    if path_key(&prev_dir) == path_key(target) || validate_install_dir(&prev_dir).is_err() {
        return;
    }

    // Никаких запусков uninstall.exe из пути, взятому из реестра: удаляем
    // только файлы приложения и только если папка опустеет.
    for name in [APP_EXE, UNINST_EXE] {
        let path = prev_dir.join(name);
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
    if let Ok(entries) = fs::read_dir(&prev_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.starts_with("soundwave.exe.old") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let _ = fs::remove_dir(&prev_dir);
    reg_delete(&format!(r"HKCU\{UNINST_KEY}"));
    reg_delete(&format!(r"HKLM\{UNINST_KEY}"));
}

/// Запускает PowerShell с полным путём и без подстановки путей в текст
/// скрипта: значения передаются через переменные окружения, поэтому
/// кавычки и юникод в пути не могут внедрить команду.
fn run_powershell(script: &str, envs: &[(&str, String)]) -> bool {
    let mut cmd = Command::new(sys_tool(r"WindowsPowerShell\v1.0\powershell.exe"));
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-Command",
        script,
    ]);
    for (key, value) in envs {
        cmd.env(key, value);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

fn shortcut_script(desktop: bool, start_menu: bool) -> String {
    let mut s = String::from(
        "$ErrorActionPreference='SilentlyContinue';$dir=$env:SW_DIR;$exe=Join-Path $dir 'soundwave.exe';\
         $uninst=Join-Path $dir 'uninstall.exe';$w=New-Object -ComObject WScript.Shell;\
         function New-Lnk($path,$target,$work,$icon){$l=$w.CreateShortcut($path);$l.TargetPath=$target;\
         $l.WorkingDirectory=$work;$l.IconLocation=$icon+',0';$l.Save()};",
    );

    // Старые ярлыки прежних установок, в том числе из эпохи Electron.
    s.push_str(
        "$p=[Environment]::GetFolderPath('Programs');$d=[Environment]::GetFolderPath('Desktop');\
         Remove-Item (Join-Path $p 'SoundWave.lnk') -Force;\
         Remove-Item (Join-Path $p 'SoundWave (Electron).lnk') -Force;\
         Remove-Item (Join-Path $d 'SoundWave (Electron).lnk') -Force;",
    );

    if desktop {
        s.push_str(&format!(
            "New-Lnk (Join-Path $d '{PRODUCT}.lnk') $exe $dir $exe;"
        ));
    }

    if start_menu {
        s.push_str(&format!(
            "$f=Join-Path $p '{PRODUCT}';if(-not(Test-Path $f)){{New-Item -ItemType Directory -Path $f -Force|Out-Null}};\
             New-Lnk (Join-Path $f '{PRODUCT}.lnk') $exe $dir $exe;\
             New-Lnk (Join-Path $f 'Удалить {PRODUCT}.lnk') $uninst $dir $uninst;"
        ));
    }

    s
}

fn write_registry(dir: &Path) {
    let dir_s = dir.to_string_lossy().to_string();
    let exe = dir.join(APP_EXE).to_string_lossy().to_string();
    let uninst = dir.join(UNINST_EXE).to_string_lossy().to_string();
    let key = format!(r"HKCU\{UNINST_KEY}");

    reg_add(&key, Some("DisplayName"), "REG_SZ", PRODUCT);
    reg_add(&key, Some("DisplayIcon"), "REG_SZ", &format!("\"{exe}\""));
    reg_add(&key, Some("DisplayVersion"), "REG_SZ", APP_VERSION);
    reg_add(&key, Some("Publisher"), "REG_SZ", PUBLISHER);
    reg_add(&key, Some("InstallLocation"), "REG_SZ", &format!("\"{dir_s}\""));
    reg_add(&key, Some("UninstallString"), "REG_SZ", &format!("\"{uninst}\""));
    reg_add(
        &key,
        Some("QuietUninstallString"),
        "REG_SZ",
        &format!("\"{uninst}\" /S"),
    );
    reg_add(&key, Some("URLInfoAbout"), "REG_SZ", URL);
    reg_add(&key, Some("HelpLink"), "REG_SZ", URL);
    reg_add(&key, Some("MainBinaryName"), "REG_SZ", APP_EXE);
    reg_add(&key, Some("NoModify"), "REG_DWORD", "1");
    reg_add(&key, Some("NoRepair"), "REG_DWORD", "1");
    // 1 — установка только для текущего пользователя.
    reg_add(&key, Some("CurrentUser"), "REG_DWORD", "1");

    let size_kb = (PAYLOAD.len() + UNINSTALLER.len()) / 1024;
    reg_add(&key, Some("EstimatedSize"), "REG_DWORD", &size_kb.to_string());

    reg_add(&format!(r"HKCU\{MANU_KEY}"), None, "REG_SZ", &dir_s);
}

#[tauri::command]
async fn install(dir: String, desktop: bool, start_menu: bool) -> Result<(), String> {
    do_install(&dir, desktop, start_menu)
}

fn do_install(dir: &str, desktop: bool, start_menu: bool) -> Result<(), String> {
    let trimmed = dir.trim().trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return Err("Укажите папку установки.".into());
    }
    let target = PathBuf::from(trimmed);
    validate_install_dir(&target)?;
    if target.exists() && !target.is_dir() {
        return Err("По этому пути уже лежит файл. Выберите другую папку.".into());
    }

    set_progress(8, "Закрываем запущенный SoundWave");
    kill_app();
    std::thread::sleep(Duration::from_millis(250));

    set_progress(22, "Убираем предыдущую версию");
    remove_previous(&target);

    set_progress(40, "Копируем приложение");
    fs::create_dir_all(&target).map_err(|e| err_text(e, &target))?;

    // Папку могли выбрать новую — убираем хвосты прежней установки в ней.
    let old_exe = target.join(APP_EXE);
    if old_exe.exists() {
        let _ = fs::remove_file(&old_exe);
    }

    write_file(&target.join(APP_EXE), PAYLOAD).map_err(|e| err_text(e, &target))?;
    std::thread::sleep(Duration::from_millis(150));

    set_progress(62, "Готовим удаление приложения");
    write_file(&target.join(UNINST_EXE), UNINSTALLER).map_err(|e| err_text(e, &target))?;

    set_progress(76, "Создаём ярлыки");
    run_powershell(
        &shortcut_script(desktop, start_menu),
        &[("SW_DIR", target.to_string_lossy().to_string())],
    );

    set_progress(92, "Записываем сведения об установке");
    write_registry(&target);

    std::thread::sleep(Duration::from_millis(200));
    finish_progress();
    Ok(())
}

#[tauri::command]
fn launch(dir: String) {
    let dir = PathBuf::from(dir);
    if validate_install_dir(&dir).is_err() {
        return;
    }
    let exe = dir.join(APP_EXE);
    if !exe.is_file() {
        return;
    }
    let mut cmd = Command::new(&exe);
    cmd.current_dir(&dir);
    let _ = cmd.spawn();
}

#[tauri::command]
fn elevate(dir: String) -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    if validate_install_dir(&PathBuf::from(&dir)).is_err() {
        return false;
    }
    // Путь передаётся через переменные окружения и в кавычках: пробелы и
    // юникод не ломают аргумент --dir и не попадают в текст скрипта.
    let script = "$ErrorActionPreference='Stop';\
        $argList=@('--dir',('\"'+$env:SW_DIR+'\"'));\
        $p=Start-Process -FilePath $env:SW_EXE -ArgumentList $argList -Verb RunAs -PassThru -Wait;\
        if($p){exit $p.ExitCode}else{exit 1}";
    run_powershell(
        script,
        &[
            ("SW_EXE", exe.to_string_lossy().to_string()),
            ("SW_DIR", dir),
        ],
    )
}

#[tauri::command]
fn win_min(window: tauri::Window) {
    let _ = window.minimize();
}

#[tauri::command]
fn win_close(window: tauri::Window) {
    let _ = window.close();
}

#[tauri::command]
fn quit(app: tauri::AppHandle) {
    app.exit(0);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // Тихая установка без окна: soundwave-setup.exe --silent --dir "D:\Apps\SoundWave"
    if args.iter().any(|a| a == "--silent") {
        let dir = match arg_dir() {
            Ok(Some(dir)) => dir,
            Ok(None) => default_dir().to_string_lossy().to_string(),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        };
        let desktop = !args.iter().any(|a| a == "--no-desktop");
        let start_menu = !args.iter().any(|a| a == "--no-menu");
        let code = match do_install(&dir, desktop, start_menu) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("{e}");
                1
            }
        };
        std::process::exit(code);
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            env_info,
            pick_folder,
            install,
            progress,
            launch,
            elevate,
            win_min,
            win_close,
            quit
        ])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                round::apply(&window.as_ref().window(), CORNER_RADIUS);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Масштаб экрана и показ окна меняют размер — регион пересчитываем.
            if let tauri::WindowEvent::Resized(_) = event {
                round::apply(window, CORNER_RADIUS);
            }
        })
        .run(tauri::generate_context!())
        .expect("не удалось запустить установщик");
}
