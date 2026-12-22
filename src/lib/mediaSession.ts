// Системные медиа-контролы Windows (SMTC) — то, что видят лончеры,
// оверлеи и шторка громкости.
//
// WebView2 сам заводит SMTC-сессию для играющего аудио, но без метаданных
// в ней видно только имя страницы («SoundWave»). Данные из MediaSession API
// подставляются в ту же самую сессию: появляется обложка, автор и название.
// Это стандартный канал Windows — тем же способом о себе сообщают Chrome
// и Spotify: чужие процессы не читаются и в них ничего не пишется.

import { usePlayerStore } from "../stores/playerStore";
import { trackArtist } from "./trackArtist";

// Типы MediaSession в lib.dom урезаны: setActionHandler без деталей запроса
// и без действия «playpause». Описываем нужный минимум сами.
interface SessionActionDetails {
  seekTime?: number;
}
type SessionHandler = (details?: SessionActionDetails) => void;

interface MediaSessionLike {
  metadata: unknown;
  playbackState: string;
  setActionHandler(action: string, handler: SessionHandler): void;
  setPositionState(state: {
    duration: number;
    playbackRate?: number;
    position?: number;
  }): void;
}

function session(): MediaSessionLike | null {
  if (!("mediaSession" in navigator)) return null;
  return navigator.mediaSession as unknown as MediaSessionLike;
}

/** Обложка покрупнее: у SoundCloud «-large» — это всего 100×100. */
function bigArtwork(url: string | null | undefined): string | null {
  if (!url) return null;

  const resized = url.replace(
    /-(large|t\d+x\d+|small|badge|crop|original)\.(jpg|jpeg|png|webp)$/i,
    "-t500x500.$2"
  );

  return resized.startsWith("https://") ? resized : null;
}

/** Публикует карточку трека: обложка, автор, название. */
function publishMetadata(): void {
  const ms = session();
  if (!ms) return;

  const { currentTrack } = usePlayerStore.getState();
  if (!currentTrack) {
    ms.metadata = null;
    return;
  }

  const artwork = bigArtwork(
    currentTrack.artwork_url ?? currentTrack.user?.avatar_url
  );
  ms.metadata = new MediaMetadata({
    title: currentTrack.title,
    artist: trackArtist(currentTrack, ""),
    artwork: artwork
      ? [
          {
            src: artwork,
            sizes: "500x500",
            type: /\.png$/i.test(artwork) ? "image/png" : "image/jpeg",
          },
        ]
      : [],
  });
}

/** Двигает позицию воспроизведения — полоса прогресса в системной карточке. */
function publishPosition(): void {
  const ms = session();
  if (!ms) return;

  const { currentTrack, progress } = usePlayerStore.getState();
  const duration = (currentTrack?.duration ?? 0) / 1000;
  if (duration <= 0) return;

  try {
    ms.setPositionState({
      duration,
      playbackRate: 1,
      position: Math.min(Math.max(progress * duration, 0), duration),
    });
  } catch {
    // Браузер отклоняет состояние при смене трека — через секунду придут
    // свежие числа и перезапишут.
  }
}

/**
 * Включает публикацию метаданных и возвращает функцию отписки.
 *
 * Кнопки из системной карточки (лончер, оверлей, шторка громкости) работают
 * через action-хендлеры: play/pause, переключение треков, прыжок по времени.
 */
export function initMediaSession(): () => void {
  const ms = session();
  if (!ms) return () => {};

  const store = usePlayerStore;

  const bind = (action: string, fn: SessionHandler) => {
    try {
      ms.setActionHandler(action, fn);
    } catch {
      // Действие не поддерживается текущей платформой — не критично.
    }
  };

  bind("play", () => {
    if (!store.getState().isPlaying) store.getState().togglePlay();
  });
  bind("pause", () => {
    if (store.getState().isPlaying) store.getState().togglePlay();
  });
  bind("playpause", () => store.getState().togglePlay());
  bind("nexttrack", () => store.getState().next());
  bind("previoustrack", () => store.getState().prev());
  bind("seekto", (details) => {
    const seconds = details?.seekTime;
    if (typeof seconds === "number") store.getState().seekTo(seconds);
  });

  // Карточка для уже выбранного трека и подписка на изменения плеера.
  let lastTrackId = store.getState().currentTrack?.id ?? null;
  let lastPlaying = store.getState().isPlaying;
  let positionSentAt = 0;

  publishMetadata();
  ms.playbackState = lastPlaying ? "playing" : "paused";
  publishPosition();

  return store.subscribe((state) => {
    const trackId = state.currentTrack?.id ?? null;
    if (trackId !== lastTrackId) {
      lastTrackId = trackId;
      publishMetadata();
      positionSentAt = Date.now();
      publishPosition();
    }

    if (state.isPlaying !== lastPlaying) {
      lastPlaying = state.isPlaying;
      ms.playbackState = state.isPlaying ? "playing" : "paused";
      // Пауза тоже двигает позицию: карточка показывает момент остановки.
      positionSentAt = Date.now();
      publishPosition();
    }

    // Позицию обновляем не чаще раза в секунду — SMTC её округляет всё равно.
    if (state.isPlaying && Date.now() - positionSentAt >= 1000) {
      positionSentAt = Date.now();
      publishPosition();
    }
  });
}
