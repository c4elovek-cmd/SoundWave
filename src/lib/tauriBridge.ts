/**
 * Мост между интерфейсом и Rust-бэкендом Tauri.
 *
 * Интерфейс написан под Electron и обращается к `window.electronAPI`.
 * Здесь тот же самый интерфейс собирается поверх Tauri-команд (`invoke`),
 * поэтому компоненты React не пришлось переписывать.
 *
 * Функции, которые ещё не перенесены на Rust, отдают безопасные заглушки:
 * интерфейс не падает, а журнал действий показывает, чего не хватает.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Запущено ли приложение внутри Tauri. */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Подписки на события: по имени канала храним функции отписки.
 *
 * Это нужно, чтобы `removeAllListeners` действительно отписывал слушателя.
 * Иначе в режиме разработки React вызывает эффект дважды, и команда
 * (например, play/pause) срабатывает дважды — то есть никак.
 */
const subscriptions = new Map<string, Set<() => void>>();

/**
 * Подписка на событие Tauri с синхронной отпиской.
 * Tauri's listen возвращает Promise, а интерфейс ждёт функцию сразу.
 */
function subscribe<T>(event: string, callback: (payload: T) => void): () => void {
  let unlisten: (() => void) | null = null;
  let disposed = false;

  const off = () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
    subscriptions.get(event)?.delete(off);
  };

  const set = subscriptions.get(event);
  if (set) {
    set.add(off);
  } else {
    subscriptions.set(event, new Set([off]));
  }

  void listen<T>(event, (e) => callback(e.payload)).then((fn) => {
    if (disposed) {
      fn();
      return;
    }
    unlisten = fn;
  });

  return off;
}

/** Снимает все подписки на канал. */
function removeAllListeners(channel: string): void {
  const set = subscriptions.get(channel);
  if (!set) return;

  for (const off of [...set]) {
    off();
  }
  subscriptions.delete(channel);
}

/** Значения параметров приходят как строки или числа — приводим к стокам. */
function toParams(
  params?: Record<string, string | number>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    out[key] = String(value);
  }
  return out;
}

/**
 * Перетаскивание окна мышью.
 * В Electron за это отвечал CSS `-webkit-app-region: drag`; в WebView2 его нет,
 * поэтому ловим нажатие сами и зовём Rust-команду.
 */
function enableWindowDragging(): void {
  document.addEventListener(
    "mousedown",
    (event) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;

      const dragRegion = target.closest<HTMLElement>(".titlebar");
      if (!dragRegion) return;

      // Кнопки управления окном не должны двигать окно.
      if (target.closest(".titlebar-controls")) return;

      void invoke("window_start_dragging").catch(() => {});
    },
    true
  );
}

/** Собирает объект `window.electronAPI` поверх Tauri-команд. */
export function createTauriBridge(): Window["electronAPI"] {
  const notPorted = async (what: string) => {
    await invoke("log_action", {
      action: "not_ported",
      details: { feature: what },
    }).catch(() => {});
    return false;
  };

  const bridge = {
    // --- Настройки ---
    getConfig: () =>
      invoke<{
        theme: string;
        volume: number;
        loggedIn: boolean;
        version?: string;
      }>("get_config"),
    setTheme: (theme: string, base?: string) =>
      invoke<boolean>("set_theme", { theme, base: base ?? "" }),
    setVolume: (volume: number) => invoke<boolean>("set_volume", { volume }),

    // --- Авторизация ---
    openAuthWindow: () => invoke<boolean>("open_auth_window"),
    openRealLogin: () => invoke<boolean>("open_real_login"),
    openManualLogin: () => invoke<boolean>("open_manual_login"),
    showAuthChoice: () => invoke<boolean>("open_auth_window"),
    closeLoginWindow: () => invoke<boolean>("close_login_window"),
    importCookies: (raw: string) =>
      invoke<{ ok: boolean; count?: number; error?: string }>("import_cookies", {
        raw,
      }),
    dumpSessionCookies: () => invoke<string>("dump_session_cookies"),
    restoreSession: () =>
      invoke<{ loggedIn: boolean; cookies: string }>("restore_session"),
    checkLogin: () => invoke<boolean>("check_login"),
    hasSession: () => invoke<boolean>("has_session"),
    logout: () => invoke<boolean>("logout"),

    // --- Внутренний API SoundCloud ---
    scRequest: (path: string, params?: Record<string, string | number>) =>
      invoke<unknown>("sc_request", { path, params: toParams(params) }),
    resolveStream: (trackId: number) =>
      invoke<{ url: string; protocol: string; duration: number }>(
        "resolve_stream",
        { trackId }
      ),
    getClientId: () => invoke<string>("get_client_id"),
    scWrite: (
      method: string,
      path: string,
      params?: Record<string, string | number>
    ) =>
      invoke<unknown>("sc_write", { method, path, params: toParams(params) }),
    toggleLike: (trackId: number, like: boolean) =>
      invoke<{ ok: boolean; liked?: boolean; error?: string }>("toggle_like", {
        trackId,
        like,
      }),

    // --- Тексты песен ---
    getLyrics: (title: string, artist: string, description?: string, duration?: number) =>
      invoke<{
        found: boolean;
        title?: string;
        artist?: string;
        url?: string;
        lyrics?: string;
        error?: string;
        /** Трек — speed up / slowed версия: текст есть, караоке не имеет смысла. */
        tempoModified?: boolean;
      }>("get_lyrics", {
        title,
        artist,
        description: description ?? "",
        duration: duration ?? 0,
      }),
    getLyricsFromUrl: (url: string, title: string) =>
      invoke<{
        found: boolean;
        title?: string;
        artist?: string;
        url?: string;
        lyrics?: string;
        error?: string;
        tempoModified?: boolean;
      }>("get_lyrics_from_url", { url, title }),
    getSyncedLyrics: (title: string, artist: string, duration: number) =>
      invoke<{
        found: boolean;
        syncedLyrics?: string;
        wordSyncedLyrics?: string;
        title?: string;
        artist?: string;
        duration?: number;
        error?: string;
        source?: string;
      }>("get_synced_lyrics", { title, artist, duration }),
    clearLyricsCache: () => invoke<boolean>("clear_lyrics_cache"),
    openExternal: (url: string) => invoke<boolean>("open_external", { url }),

    // --- Автообновление ---
    // Канал обновлений: stable, beta или alpha
    setUpdateChannel: (channel: string) =>
      invoke<{ ok: boolean; channel?: string }>("set_update_channel", { channel }),
    // Текущий канал обновлений
    getUpdateChannel: () => invoke<string>("get_update_channel"),
    getUpdateManifestUrl: () => invoke<string>("get_update_manifest_url"),
    setUpdateManifestUrl: (url: string) =>
      invoke<{ ok: boolean }>("set_update_manifest_url", { url }),
    checkForUpdates: () =>
      invoke<{
        ok: boolean;
        upToDate?: boolean;
        version?: string;
        current?: string;
        channel?: string;
        error?: string;
      }>("check_for_updates"),
    installUpdate: () =>
      invoke<{ ok: boolean; error?: string }>("install_update"),

    // --- Сеть и прокси ---
    // Адрес хранится в конфиге бэкенда, а не в настройках интерфейса:
    // клиенты собираются на стороне Rust.
    getProxyUrl: () => invoke<string>("get_proxy_url"),    setProxyUrl: (url: string) =>
      invoke<boolean>("set_proxy_url", { url }).then(
        (ok) => ({ ok }),
        (error: unknown) => ({ ok: false, error: String(error) })
      ),
    testProxy: (url: string) =>
      invoke<string>("test_proxy", { url }).then(
        (message) => ({ ok: true, message }),
        (error: unknown) => ({ ok: false, error: String(error) })
      ),    onUpdateAvailable: (callback: (info: { version: string }) => void) =>
      subscribe<{ version: string }>("update-available", callback),
    onUpdateDownloaded: (callback: (info: { version: string }) => void) =>
      subscribe<{ version: string }>("update-downloaded", callback),
    onUpdateError: (callback: (info: { message: string }) => void) =>
      subscribe<{ message: string }>("update-error", callback),

    // --- Локальный API для агентов ---
    onAgentRequest: (callback: (request: { id: string; type: string; payload?: unknown }) => void) =>
      subscribe<{ id: string; type: string; payload?: unknown }>(
        "agent-request",
        callback
      ),
    sendAgentResponse: (response: {
      id: string;
      ok: boolean;
      data?: unknown;
      error?: string;
      code?: string;
    }) => {
      void invoke("send_agent_response", { response });
    },

    // --- Свои шрифты ---
    listCustomFonts: () =>
      invoke<
        {
          id: string;
          name: string;
          family: string;
          display: string;
          weight: number;
          file: string;
          mime: string;
          dataUrl: string;
        }[]
      >("list_custom_fonts"),
    importCustomFont: () =>
      invoke<{
        id: string;
        name: string;
        family: string;
        display: string;
        weight: number;
        file: string;
        mime: string;
        dataUrl: string;
      } | null>("import_custom_font"),
    removeCustomFont: (family: string) =>
      invoke<boolean>("remove_custom_font", { family }),

    // --- Discord Rich Presence ---
    discordStatus: () =>
      invoke<{
        enabled: boolean;
        clientId: string;
        builtIn: boolean;
        largeImage: string;
        connected: boolean;
      }>("discord_status"),
    setDiscordConfig: (config: {
      enabled?: boolean;
      clientId?: string;
      largeImage?: string;
    }) =>
      invoke<{
        enabled: boolean;
        clientId: string;
        builtIn: boolean;
        largeImage: string;
        connected: boolean;
      }>("set_discord_config", { payload: config }),
    setDiscordPresence: (presence: {
      details?: string;
      state?: string;
      /** Ссылка на обложку трека — Discord принимает внешний URL. */
      artworkUrl?: string;
      largeText?: string;
      smallText?: string;
      startTimestamp?: number;
    } | null) => invoke<boolean>("set_discord_presence", { presence }),

    // --- Настройки локального API ---
    agentApiConfig: (config?: {
      enabled?: boolean;
      port?: number;
      regenerateToken?: boolean;
    }) =>
      invoke<{
        enabled: boolean;
        port: number;
        token: string;
        url: string | null;
      }>("agent_api_config", { config: config ?? null }),

    // --- Папка с данными ---
    openUserData: () => invoke<boolean>("open_user_data"),

    // Закрывать окно в трей или выходить из приложения
    setCloseToTray: (value: boolean) =>
      invoke<boolean>("set_close_to_tray", { value }),

    // --- Журнал действий ---
    logAction: (action: string, details?: Record<string, unknown>) =>
      invoke<boolean>("log_action", { action, details: details ?? {} }),

    // --- Окно ---
    showWindow: () => invoke<boolean>("show_window"),
    minimizeToTray: () => invoke<boolean>("minimize_to_tray"),
    setFullscreen: (value: boolean) =>
      invoke<boolean>("set_fullscreen", { value }),
    onFullscreenChanged: (callback: (value: boolean) => void) =>
      subscribe<boolean>("app-fullscreen-changed", callback),

    windowMinimize: () => invoke<boolean>("window_minimize"),
    // --- Скачивание ---
    downloadTrack: (
      trackId: number,
      title: string,
      artist: string,
      meta?: {
        genre?: string | null;
        year?: number | null;
        artworkUrl?: string | null;
        description?: string | null;
        permalinkUrl?: string | null;
      }
    ) =>
      invoke<{ ok: boolean; path?: string; error?: string }>("download_track", {
        trackId,
        title,
        artist,
        genre: meta?.genre ?? null,
        year: meta?.year ?? null,
        artworkUrl: meta?.artworkUrl ?? null,
        description: meta?.description ?? null,
        permalinkUrl: meta?.permalinkUrl ?? null,
      }),
    /** Скачан ли трек — плеер играет такие локально, без сети. */
    findDownload: (title: string, artist: string) =>
      invoke<{ found: boolean; path?: string }>("find_download", {
        title,
        artist,
      }),
    /** Пакетная проверка списка треков: { id: путь }. */
    findDownloads: (tracks: Array<{ id: number; title: string; artist: string }>) =>
      invoke<Record<string, string>>("find_downloads", { tracks }),
    /** Все скачанные mp3 из папки загрузок. */
    listDownloads: () =>
      invoke<
        { file: string; path: string; size: number; modified: number }[]
      >("list_downloads", {}),
    /** Саундпад: сохранить трек целиком или вырезать фрагмент. */
    soundpadSave: (
      input: string,
      title: string,
      artist: string,
      start?: number,
      end?: number,
      duration?: number
    ) =>
      invoke<{
        ok: boolean;
        path?: string;
        steamSoundpad?: boolean;
        error?: string;
      }>("soundpad_save", {
        input,
        title,
        artist,
        start: start ?? null,
        end: end ?? null,
        duration: duration ?? null,
      }),
    /** Саундпад: удалить сохранённый файл. */
    soundpadDelete: (path: string) =>
      invoke<{ ok: boolean; error?: string }>("soundpad_delete", { path }),
    /** Саундпад: диалог выбора файлов с диска → готовые записи. */
    soundpadImportDialog: () =>
      invoke<
        { name: string; path: string; duration: number }[]
      >("soundpad_import_dialog"),
    /** Саундпад: импорт конкретного файла (без диалога). */
    soundpadImport: (source: string, title: string, artist: string) =>
      invoke<{ ok: boolean; path?: string; duration?: number; error?: string }>(
        "soundpad_import",
        { source, title, artist }
      ),
    /** Саундпад: нажат глобальный хоткей N (1..9). */
    onSoundpadHotkey: (callback: (index: number) => void) =>
      subscribe<number>("soundpad-hotkey", callback),
    /** Саундпад: включить/выключить глобальные хоткеи Ctrl+Alt+1..9. */
    setSoundpadHotkeys: (enabled: boolean) =>
      invoke<boolean>("set_soundpad_hotkeys", { enabled }),
    /** Саундпад: включены ли глобальные хоткеи. */
    getSoundpadHotkeys: () => invoke<boolean>("get_soundpad_hotkeys"),
    openPath: (target: string) =>
      invoke<{ ok: boolean; error?: string }>("open_path", { path: target }),
    onDownloadProgress: (
      callback: (info: {
        trackId: number;
        percent: number;
        state: string;
        path?: string;
        error?: string;
      }) => void
    ) =>
      subscribe<{
        trackId: number;
        percent: number;
        state: string;
        path?: string;
        error?: string;
      }>("download-progress", callback),
    /** Чужой звук активен (играет другое приложение) — для приглушения. */
    onOtherAudioActive: (callback: (active: boolean) => void) =>
      subscribe<boolean>("other-audio-active", callback),

    // --- Значок приложения ---
    // Файл лежит в папке данных приложения, а не в настройках интерфейса:
    // значок применяют окно и трей на стороне Rust.
    getAppIcon: () => invoke<AppIcon>("get_app_icon"),
    /** Диалог выбора. null — пользователь закрыл его без выбора файла. */
    pickAppIcon: () =>
      invoke<AppIcon | null>("pick_app_icon").then(
        (icon) => ({ ok: true as const, icon }),
        (error: unknown) => ({ ok: false as const, error: String(error) })
      ),
    /** Вернуть стандартный значок SoundWave. */
    resetAppIcon: () =>
      invoke<AppIcon>("reset_app_icon").then(
        (icon) => ({ ok: true as const, icon }),
        (error: unknown) => ({ ok: false as const, error: String(error) })
      ),

    windowToggleMaximize: () => invoke<boolean>("window_toggle_maximize"),
    windowIsMaximized: () => invoke<boolean>("window_is_maximized"),
    windowClose: () => invoke<boolean>("window_close"),
    onWindowMaximizedChanged: (callback: (value: boolean) => void) =>
      subscribe<boolean>("window-maximized-changed", callback),
    /** Окно получило или потеряло фокус — интерфейс ставит анимации на паузу. */
    onWindowFocusChanged: (callback: (focused: boolean) => void) =>
      subscribe<boolean>("window-focus", callback),

    // --- События от бэкенда ---
    onAuthSuccess: (callback: (cookies: string) => void) =>
      subscribe<string>("auth-success", callback),
    onLoggedOut: (callback: () => void) =>
      subscribe<null>("logged-out", () => callback()),
    onTrayPlayPause: (callback: () => void) =>
      subscribe<null>("tray-play-pause", () => callback()),
    onTrayNext: (callback: () => void) =>
      subscribe<null>("tray-next", () => callback()),
    onTrayPrev: (callback: () => void) =>
      subscribe<null>("tray-prev", () => callback()),
    onMediaPlayPause: (callback: () => void) =>
      subscribe<null>("media-play-pause", () => callback()),
    onMediaNext: (callback: () => void) =>
      subscribe<null>("media-next", () => callback()),
    onMediaPrev: (callback: () => void) =>
      subscribe<null>("media-prev", () => callback()),

    removeAllListeners: (channel: string) => removeAllListeners(channel),
  };

  return bridge as Window["electronAPI"];
}

/**
 * Ставит мост, если приложение запущено под Tauri.
 * Под Electron мост уже есть — его создаёт preload, ничего не трогаем.
 */
export function installTauriBridge(): void {
  if (!isTauri()) return;
  if (!window.electronAPI) {
    window.electronAPI = createTauriBridge();
  }
  enableWindowDragging();
}
