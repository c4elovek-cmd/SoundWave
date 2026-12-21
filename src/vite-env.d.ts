export {};

declare global {
  /** Свой значок приложения: путь на диске и предпросмотр data-URL. */
  interface AppIcon {
    path: string;
    custom: boolean;
    preview: string;
  }

  interface Window {
    electronAPI: {
      getConfig: () => Promise<{
        theme: string;
        volume: number;
        loggedIn: boolean;
        version?: string;
      }>;
      setTheme: (theme: string, base?: string) => Promise<boolean>;
      setVolume: (volume: number) => Promise<boolean>;
      openAuthWindow: () => Promise<boolean>;
      openRealLogin: () => Promise<boolean>;
      openManualLogin: () => Promise<boolean>;
      showAuthChoice: () => Promise<boolean>;
      closeLoginWindow: () => Promise<boolean>;
      importCookies: (raw: string) => Promise<{ ok: boolean; count?: number; error?: string }>;
      dumpSessionCookies: () => Promise<string>;
      restoreSession: () => Promise<{ loggedIn: boolean; cookies: string }>;
      checkLogin: () => Promise<boolean>;
      hasSession: () => Promise<boolean>;
      logout: () => Promise<boolean>;
      scRequest: (
        path: string,
        params?: Record<string, string | number>
      ) => Promise<unknown>;
      resolveStream: (
        trackId: number
      ) => Promise<{ url: string; protocol: string; duration: number }>;
      getClientId: () => Promise<string>;
      scWrite: (
        method: string,
        path: string,
        params?: Record<string, string | number>
      ) => Promise<unknown>;
      toggleLike: (
        trackId: number,
        like: boolean
      ) => Promise<{ ok: boolean; liked?: boolean; error?: string }>;
      getLyrics: (
        title: string,
        artist: string,
        description?: string,
        duration?: number
      ) => Promise<{
        found: boolean;
        title?: string;
        artist?: string;
        url?: string;
        lyrics?: string;
        error?: string;
        /** Трек — speed up / slowed версия: текст есть, караоке не имеет смысла. */
        tempoModified?: boolean;
      }>;
      /** Текст по прямой ссылке на страницу Genius (ручная привязка трека). */
      getLyricsFromUrl?: (
        url: string,
        title: string
      ) => Promise<{
        found: boolean;
        title?: string;
        artist?: string;
        url?: string;
        lyrics?: string;
        error?: string;
        tempoModified?: boolean;
      }>;
      openExternal: (url: string) => Promise<boolean>;
      getSyncedLyrics: (
        title: string,
        artist: string,
        duration: number
      ) => Promise<{
        found: boolean;
        syncedLyrics?: string;
        /** Караоке с точными слово-таймингами: JSON `{syncType, lines}`. */
        wordSyncedLyrics?: string;
        title?: string;
        artist?: string;
        duration?: number;
        error?: string;
        /** Откуда взяты тайминги: lrclib, karalyr, lrcmux, unison. */
        source?: string;
      }>;
      /** Сбросить кэш текстов и таймингов — повторный поиск пойдёт в сеть. */
      clearLyricsCache?: () => Promise<boolean>;
      onAgentRequest: (
        callback: (request: { id: string; type: string; payload?: unknown }) => void
      ) => () => void;
      sendAgentResponse: (response: {
        id: string;
        ok: boolean;
        data?: unknown;
        error?: string;
        code?: string;
      }) => void;
      showWindow: () => Promise<boolean>;
      minimizeToTray: () => Promise<boolean>;
      setFullscreen: (value: boolean) => Promise<boolean>;
      onFullscreenChanged: (callback: (value: boolean) => void) => () => void;
      windowMinimize: () => Promise<boolean>;
      // Открыть файл или папку
      openPath: (target: string) => Promise<{ ok: boolean; error?: string }>;
      // Скачивание трека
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
      ) => Promise<{ ok: boolean; path?: string; error?: string }>;
      /** Скачан ли трек: файл «Артист - Трек.mp3» в загрузках. */
      findDownload: (
        title: string,
        artist: string
      ) => Promise<{ found: boolean; path?: string }>;
      /** Пакетная проверка списка треков: { id: путь }. */
      findDownloads: (
        tracks: Array<{ id: number; title: string; artist: string }>
      ) => Promise<Record<string, string>>;
      /** Все скачанные mp3 из папки загрузок. */
      listDownloads: () => Promise<
        { file: string; path: string; size: number; modified: number }[]
      >;
      /** Саундпад: сохранить трек целиком или вырезать фрагмент [start, end] в секундах. */
      soundpadSave: (
        input: string,
        title: string,
        artist: string,
        start?: number,
        end?: number,
        duration?: number
      ) => Promise<{
        ok: boolean;
        path?: string;
        steamSoundpad?: boolean;
        error?: string;
      }>;
      /** Саундпад: удалить сохранённый файл. */
      soundpadDelete: (path: string) => Promise<{ ok: boolean; error?: string }>;
      /** Саундпад: диалог выбора файлов с диска → готовые записи. */
      soundpadImportDialog: () => Promise<
        { name: string; path: string; duration: number }[]
      >;
      /** Саундпад: импорт конкретного файла (без диалога). */
      soundpadImport: (
        source: string,
        title: string,
        artist: string
      ) => Promise<{ ok: boolean; path?: string; duration?: number; error?: string }>;
      /** Саундпад: нажат глобальный хоткей N (1..9). */
      onSoundpadHotkey: (callback: (index: number) => void) => () => void;
      /** Саундпад: глобальные хоткеи Ctrl+Alt+1..9. */
      setSoundpadHotkeys: (enabled: boolean) => Promise<boolean>;
      getSoundpadHotkeys: () => Promise<boolean>;
      onDownloadProgress: (
        callback: (info: {
          trackId: number;
          percent: number;
          state: string;
          path?: string;
          error?: string;
        }) => void
      ) => () => void;
      /** Чужой звук активен (играет другое приложение) — для приглушения. */
      onOtherAudioActive: (callback: (active: boolean) => void) => () => void;

      windowToggleMaximize: () => Promise<boolean>;
      windowIsMaximized: () => Promise<boolean>;
      windowClose: () => Promise<boolean>;
      onWindowMaximizedChanged: (callback: (value: boolean) => void) => () => void;
      /** Окно получило или потеряло фокус — интерфейс ставит анимации на паузу. */
      onWindowFocusChanged?: (callback: (focused: boolean) => void) => () => void;
      listCustomFonts: () => Promise<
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
      >;
      importCustomFont: () => Promise<{
        id: string;
        name: string;
        family: string;
        display: string;
        weight: number;
        file: string;
        mime: string;
        dataUrl: string;
      } | null>;
      removeCustomFont: (family: string) => Promise<boolean>;
      discordStatus: () => Promise<{
        enabled: boolean;
        clientId: string;
        builtIn: boolean;
        largeImage: string;
        connected: boolean;
      }>;
      setDiscordConfig: (config: {
        enabled?: boolean;
        clientId?: string;
        largeImage?: string;
      }) => Promise<{
        enabled: boolean;
        clientId: string;
        builtIn: boolean;
        largeImage: string;
        connected: boolean;
      }>;
      setDiscordPresence: (
        presence: {
          details?: string;
          state?: string;
          /** Ссылка на обложку трека — Discord принимает внешний URL. */
          artworkUrl?: string;
          largeText?: string;
          smallText?: string;
          startTimestamp?: number;
        } | null
      ) => Promise<boolean>;
      agentApiConfig: (config?: {
        enabled?: boolean;
        port?: number;
        regenerateToken?: boolean;
      }) => Promise<{
        enabled: boolean;
        port: number;
        token: string;
        url: string | null;
      }>;
      openUserData: () => Promise<boolean>;
      setCloseToTray: (value: boolean) => Promise<boolean>;

      // Автообновление
      // Канал обновлений: stable, beta или alpha
      setUpdateChannel: (
        channel: string
      ) => Promise<{ ok: boolean; channel?: string }>;
      // Текущий канал обновлений
      getUpdateChannel: () => Promise<string>;
      getUpdateManifestUrl: () => Promise<string>;
      setUpdateManifestUrl: (url: string) => Promise<boolean | { ok: boolean }>;
      checkForUpdates: () => Promise<{
        ok: boolean;
        upToDate?: boolean;
        version?: string;
        current?: string;
        channel?: string;
        error?: string;
      }>;
      installUpdate: () => Promise<{ ok: boolean; error?: string }>;
      /** Прокси из настроек: пустая строка — прямое соединение. */
      getProxyUrl: () => Promise<string>;
      setProxyUrl: (url: string) => Promise<{ ok: boolean; error?: string }>;
      testProxy: (
        url: string
      ) => Promise<{ ok: boolean; message?: string; error?: string }>;
      /** Значок приложения: текущий, выбор своего и возврат стандартного. */
      getAppIcon: () => Promise<AppIcon>;
      pickAppIcon: () => Promise<
        { ok: true; icon: AppIcon | null } | { ok: false; error: string }
      >;
      resetAppIcon: () => Promise<
        { ok: true; icon: AppIcon } | { ok: false; error: string }
      >;
      onUpdateAvailable: (
        callback: (info: { version: string }) => void
      ) => () => void;
      onUpdateDownloaded: (
        callback: (info: { version: string }) => void
      ) => () => void;
      onUpdateError: (
        callback: (info: { message: string }) => void
      ) => () => void;
      logAction: (
        action: string,
        details?: Record<string, unknown>
      ) => Promise<boolean>;
      onAuthSuccess: (callback: (cookies: string) => void) => void;
      onLoggedOut: (callback: () => void) => void;
      onTrayPlayPause: (callback: () => void) => void;
      onTrayNext: (callback: () => void) => void;
      onTrayPrev: (callback: () => void) => void;
      onMediaPlayPause: (callback: () => void) => void;
      onMediaNext: (callback: () => void) => void;
      onMediaPrev: (callback: () => void) => void;
      removeAllListeners: (channel: string) => void;
    };
  }
}
