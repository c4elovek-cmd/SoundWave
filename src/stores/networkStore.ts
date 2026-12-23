import { create } from "zustand";
import { logAction } from "../lib/actionLog";

type ReconnectCallback = () => void;

/**
 * Причина недоступности приложения:
 * - none — SoundCloud доступен;
 * - internet — нет подключения к интернету вообще;
 * - soundcloud — интернет есть, но SoundCloud не отвечает (блокировка/DPI).
 */
export type NetworkOutage = "none" | "internet" | "soundcloud";

interface NetworkState {
  /** Доступен ли SoundCloud — основное «онлайн» для приложения. */
  isOnline: boolean;
  /** Есть ли вообще выход в интернет. */
  internetAvailable: boolean;
  /** Отвечает ли SoundCloud (сайт, API, CDN). */
  soundcloudAvailable: boolean;
  /** Причина, если SoundCloud недоступен. */
  outage: NetworkOutage;
  /**
   * Было ли отключение недавно.
   * Нужно для показа зелёной плашки «Подключение восстановлено»,
   * которая исчезает через 3.5 секунды.
   */
  wasOffline: boolean;
  /** Время последнего отключения (мс). */
  disconnectedAt: number | null;
  /** Время последней завершённой проверки (мс). */
  lastCheckedAt: number | null;
  /** Проверяется ли соединение прямо сейчас. */
  isChecking: boolean;
  /** Принудительная проверка сети: интернет + доступность SoundCloud. */
  checkConnectivity: () => Promise<boolean>;
  /** Подписка на восстановление доступа к SoundCloud. */
  onReconnect: (cb: ReconnectCallback) => () => void;
  /** Установить статус (используется событиями браузера offline/online). */
  setOnline: (online: boolean) => void;
}

const GENERAL_URLS = [
  "https://www.msftconnecttest.com/connecttest.txt",
  "https://ya.ru/favicon.ico",
  "https://connectivitycheck.gstatic.com/generate_204",
];

const SOUNDCLOUD_URLS = [
  "https://soundcloud.com/favicon.ico",
  "https://a-v2.sndcdn.com/assets/images/sc-icons/favicon-2cadd14bdb.ico",
  "https://api-v2.soundcloud.com/",
];

const reconnectListeners = new Set<ReconnectCallback>();
let restoreTimer: number | null = null;
let pollTimer: number | null = null;
let checkInFlight: Promise<boolean> | null = null;

function probeUrls(urls: string[]): Promise<boolean> {
  if (typeof fetch === "undefined") return Promise.resolve(true);

  const probe = async (url: string): Promise<boolean> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 4500);
    try {
      await fetch(url, {
        method: "GET",
        mode: "no-cors",
        cache: "no-store",
        signal: controller.signal,
      });
      return true;
    } catch {
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  };

  return Promise.all(urls.map(probe)).then((results) => results.some(Boolean));
}

interface CheckResult {
  internet: boolean;
  soundcloud: boolean;
}

async function probeNetwork(): Promise<CheckResult> {
  const api = typeof window !== "undefined" ? window.electronAPI : undefined;
  if (api?.checkNetwork) {
    try {
      const result = await api.checkNetwork();
      if (
        result &&
        typeof result.internet === "boolean" &&
        typeof result.soundcloud === "boolean"
      ) {
        return result;
      }
    } catch {
      /* фолбэк на fetch из renderer */
    }
  }

  const [general, soundcloud] = await Promise.all([
    probeUrls(GENERAL_URLS),
    probeUrls(SOUNDCLOUD_URLS),
  ]);
  return {
    internet: general || soundcloud,
    soundcloud,
  };
}

const initialOnline =
  typeof navigator !== "undefined" ? navigator.onLine : true;

export const useNetworkStore = create<NetworkState>((set, get) => {
  const applyOnline = () => {
    const wasOnline = get().isOnline;
    set({
      isOnline: true,
      internetAvailable: true,
      soundcloudAvailable: true,
      outage: "none",
    });

    if (wasOnline) return;

    logAction("network_online", { time: Date.now() });

    // Уведомляем страницы и плеер о возвращении сети.
    reconnectListeners.forEach((cb) => {
      try {
        cb();
      } catch (e) {
        console.error("Ошибка обработчика восстановления сети:", e);
      }
    });

    // Плашка «Подключение восстановлено» висит 3.5 секунды и плавно уходит.
    if (restoreTimer) window.clearTimeout(restoreTimer);
    set({ wasOffline: true });
    restoreTimer = window.setTimeout(() => {
      set({ wasOffline: false, disconnectedAt: null });
      restoreTimer = null;
    }, 3500);
  };

  const applyOffline = (
    internet: boolean,
    outage: Exclude<NetworkOutage, "none">
  ) => {
    const wasOnline = get().isOnline;
    const updates = {
      isOnline: false,
      internetAvailable: internet,
      soundcloudAvailable: false,
      outage,
    };

    if (wasOnline) {
      logAction("network_offline", { time: Date.now(), reason: outage });
      if (restoreTimer) {
        window.clearTimeout(restoreTimer);
        restoreTimer = null;
      }
      set({ ...updates, disconnectedAt: Date.now(), wasOffline: true });
    } else {
      set(updates);
    }
  };

  return {
    isOnline: initialOnline,
    internetAvailable: initialOnline,
    soundcloudAvailable: initialOnline,
    outage: initialOnline ? "none" : "internet",
    wasOffline: false,
    disconnectedAt: null,
    lastCheckedAt: null,
    isChecking: false,

    setOnline: (online: boolean) => {
      if (online) {
        applyOnline();
      } else {
        applyOffline(false, "internet");
      }
    },

    checkConnectivity: async () => {
      if (checkInFlight) return checkInFlight;

      set({ isChecking: true });
      checkInFlight = (async () => {
        let result: CheckResult = { internet: false, soundcloud: false };
        try {
          result = await probeNetwork();
        } catch {
          /* оба флага остаются false */
        }

        const soundcloud = result.soundcloud;
        const internet = result.internet || soundcloud;

        if (soundcloud) {
          applyOnline();
        } else {
          applyOffline(internet, internet ? "soundcloud" : "internet");
        }

        set({ isChecking: false, lastCheckedAt: Date.now() });
        return soundcloud;
      })();

      try {
        return await checkInFlight;
      } finally {
        checkInFlight = null;
      }
    },

    onReconnect: (cb: ReconnectCallback) => {
      reconnectListeners.add(cb);
      return () => {
        reconnectListeners.delete(cb);
      };
    },
  };
});

function schedulePoll(): void {
  if (typeof window === "undefined") return;
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }

  const delay = useNetworkStore.getState().isOnline ? 30_000 : 8_000;
  pollTimer = window.setTimeout(async () => {
    pollTimer = null;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      schedulePoll();
      return;
    }
    await useNetworkStore.getState().checkConnectivity().catch(() => false);
    schedulePoll();
  }, delay);
}

let initialized = false;

/**
 * Инициализирует глобальный мониторинг состояния сети.
 */
export function initNetworkMonitoring(): () => void {
  if (initialized || typeof window === "undefined") {
    return () => {};
  }
  initialized = true;

  const handleOnline = () => {
    void useNetworkStore.getState().checkConnectivity();
  };

  const handleOffline = () => {
    useNetworkStore.getState().setOnline(false);
  };

  window.addEventListener("online", handleOnline);
  window.addEventListener("offline", handleOffline);

  // При фокусе проверяем сеть, но не чаще раза в 10 секунд.
  const handleFocus = () => {
    const state = useNetworkStore.getState();
    if (Date.now() - (state.lastCheckedAt ?? 0) < 10_000) return;
    void state.checkConnectivity();
  };

  window.addEventListener("focus", handleFocus);

  // Первичная проверка: определяем, есть ли интернет и доступен ли SoundCloud.
  void useNetworkStore
    .getState()
    .checkConnectivity()
    .catch(() => false)
    .finally(schedulePoll);

  return () => {
    window.removeEventListener("online", handleOnline);
    window.removeEventListener("offline", handleOffline);
    window.removeEventListener("focus", handleFocus);
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (restoreTimer !== null) {
      window.clearTimeout(restoreTimer);
      restoreTimer = null;
    }
    initialized = false;
  };
}
