import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Shuffle,
  Repeat,
  RepeatOnce,
  SpeakerHigh,
  SpeakerLow,
  SpeakerX,
  Queue,
  MusicNotes,
  TextAa,
  Microphone,
  Heart,
  ThumbsDown,
  DownloadSimple,
  Check,
  LinkSimple,
} from "../../lib/icons";
import { usePlayerStore } from "../../stores/playerStore";
import { useAppStore } from "../../stores/appStore";
import { useWaveStore } from "../../stores/waveStore";
import {
  downloadTrack,
  ensureDownloadSubscription,
  trackMeta,
  useDownloadStore,
} from "../../stores/downloadStore";
import { formatDuration } from "../../lib/soundcloud-api";
import { isWindowActive, subscribeWindowActive } from "../../lib/windowActivity";
import { logAction } from "../../lib/actionLog";
import { showToast } from "../../stores/toastStore";
import { trackUrl, userUrl } from "../../lib/soundcloudLinks";
import { trackArtist } from "../../lib/trackArtist";
import VisualizerCanvas from "./VisualizerCanvas";
import "./Player.css";

export default function Player() {
  // Только нужные поля: прогресс меняется часто и не должен перерисовывать
  // весь компонент — шкалу и время обновляем напрямую через ref.
  const {
    currentTrack,
    isPlaying,
    duration,
    volume,
    isMuted,
    repeat,
    isShuffled,
    error,
    togglePlay,
    next,
    prev,
    seek,
    setVolume,
    toggleMute,
    setRepeat,
    toggleShuffle,
  } = usePlayerStore(
    useShallow((s) => ({
      currentTrack: s.currentTrack,
      isPlaying: s.isPlaying,
      duration: s.duration,
      volume: s.volume,
      isMuted: s.isMuted,
      repeat: s.repeat,
      isShuffled: s.isShuffled,
      error: s.error,
      togglePlay: s.togglePlay,
      next: s.next,
      prev: s.prev,
      seek: s.seek,
      setVolume: s.setVolume,
      toggleMute: s.toggleMute,
      setRepeat: s.setRepeat,
      toggleShuffle: s.toggleShuffle,
    }))
  );

  const dislike = useWaveStore((s) => s.dislike);
  const openTrack = useAppStore((s) => s.openTrack);
  const openArtist = useAppStore((s) => s.openArtist);
  const download = useDownloadStore((s) =>
    currentTrack ? s.downloads[currentTrack.id] : undefined
  );

  /** Открывает страницу SoundCloud в браузере. */
  const openSoundCloud = (url: string | null) => {
    if (!url) return;
    logAction("open_external", { url });
    void window.electronAPI?.openExternal?.(url);
  };

  /** Переход на страницу трека внутри приложения. */
  const openTrackPage = () => {
    if (currentTrack) openTrack(currentTrack.id);
  };

  /** Переход на страницу автора внутри приложения. */
  const openArtistPage = () => {
    if (currentTrack?.user?.id) openArtist(currentTrack.user.id);
  };

  /** Копирует ссылку на текущий трек в буфер обмена. */
  const copyTrackLink = () => {
    if (!currentTrack) return;
    const url = trackUrl(currentTrack);
    if (!url) {
      showToast({ title: "Ссылка недоступна", kind: "error", timeout: 3000 });
      return;
    }
    logAction("player_copy_link", { id: currentTrack.id, url });
    void navigator.clipboard?.writeText(url).then(() => {
      showToast({ title: "Ссылка скопирована", kind: "success", timeout: 2500 });
    });
  };

  // События скачивания приходят из бэкенда — одно на всё приложение.
  useEffect(() => {
    ensureDownloadSubscription();
  }, []);

  const {
    toggleQueue,
    queueVisible,
    toggleLyrics,
    lyricsVisible,
    openKaraokeFullscreen,
    karaokeFullscreen,
    likedTracks,
    toggleLike,
    likeError,
  } = useAppStore(
    useShallow((s) => ({
      toggleQueue: s.toggleQueue,
      queueVisible: s.queueVisible,
      toggleLyrics: s.toggleLyrics,
      lyricsVisible: s.lyricsVisible,
      openKaraokeFullscreen: s.openKaraokeFullscreen,
      karaokeFullscreen: s.karaokeFullscreen,
      likedTracks: s.likedTracks,
      toggleLike: s.toggleLike,
      likeError: s.likeError,
    }))
  );
  const [volumeHint, setVolumeHint] = useState<number | null>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const currentTimeRef = useRef<HTMLSpanElement>(null);
  const hintTimerRef = useRef<number | null>(null);

  const isLiked = currentTrack
    ? likedTracks.some((item) => item.id === currentTrack.id)
    : false;

  // Громкость колёсиком мыши — только над регулятором громкости,
  // иначе прокрутка списка над панелью плеера дёргает звук.
  const changeVolume = (delta: number) => {
    const next = Math.min(1, Math.max(0, volume + delta));
    setVolume(next);

    setVolumeHint(next);
    if (hintTimerRef.current) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = window.setTimeout(() => setVolumeHint(null), 1200);
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!currentTrack) return;
    e.preventDefault();
    e.stopPropagation();
    changeVolume(e.deltaY > 0 ? -0.04 : 0.04);
  };

  useEffect(
    () => () => {
      if (hintTimerRef.current) window.clearTimeout(hintTimerRef.current);
    },
    []
  );

  // Прогресс без React-перерисовок: шкалу и время двигаем напрямую через
  // ref, а цикл обновления работает только когда окно активно и играет
  // музыка (не чаще ~16 раз в секунду).
  useEffect(() => {
    const paint = () => {
      const state = usePlayerStore.getState();
      const audio = state.audio;
      const d = state.duration;
      const ratio =
        audio && d > 0
          ? Math.min(1, Math.max(0, audio.currentTime / (d / 1000)))
          : state.progress;

      if (fillRef.current) {
        fillRef.current.style.width = `${ratio * 100}%`;
      }
      if (currentTimeRef.current) {
        const sec = Math.floor(ratio * (d / 1000));
        if (currentTimeRef.current.dataset.sec !== String(sec)) {
          currentTimeRef.current.dataset.sec = String(sec);
          currentTimeRef.current.textContent = formatDuration(sec * 1000);
        }
      }
    };

    paint();

    const unsub = usePlayerStore.subscribe((state, prev) => {
      if (
        state.currentTrack?.id !== prev.currentTrack?.id ||
        state.duration !== prev.duration ||
        state.progress !== prev.progress
      ) {
        paint();
      }
    });

    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last >= 60) {
        last = now;
        paint();
      }
      if (usePlayerStore.getState().isPlaying && isWindowActive()) {
        raf = requestAnimationFrame(tick);
      }
    };

    const offActivity = subscribeWindowActive((active) => {
      cancelAnimationFrame(raf);
      if (active && usePlayerStore.getState().isPlaying) {
        last = performance.now();
        raf = requestAnimationFrame(tick);
      } else {
        paint();
      }
    });

    return () => {
      cancelAnimationFrame(raf);
      unsub();
      offActivity();
    };
  }, [isPlaying, currentTrack?.id]);

  // Обработка клика по прогресс-бару
  const handleSeek = (e: React.MouseEvent<HTMLDivElement>) => {
    const bar = progressBarRef.current;
    if (!bar || !currentTrack) return;
    const rect = bar.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seek(ratio);
  };

  // Горячие клавиши
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      // Не перехватываем клавиши у полей ввода, кнопок, ссылок, select и
      // других интерактивных элементов: Space должен активировать кнопку,
      // а стрелки — менять значение списка.
      if (
        target.isContentEditable ||
        ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A", "OPTION"].includes(
          target.tagName
        ) ||
        target.closest('[role="button"], [role="slider"], [contenteditable="true"]')
      ) {
        return;
      }
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      // В полноэкранном караоке пробелом управляет сам оверлей.
      if (useAppStore.getState().karaokeFullscreen) return;

      switch (e.code) {
        case "Space":
          e.preventDefault();
          togglePlay();
          break;
        case "ArrowRight":
          if (e.shiftKey) next();
          break;
        case "ArrowLeft":
          if (e.shiftKey) prev();
          break;
        case "ArrowUp":
          e.preventDefault();
          setVolume(Math.min(1, volume + 0.05));
          break;
        case "ArrowDown":
          e.preventDefault();
          setVolume(Math.max(0, volume - 0.05));
          break;
        case "KeyM":
          toggleMute();
          break;
        case "KeyL":
          // лайк — обработаем позже
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [volume, togglePlay, next, prev, setVolume, toggleMute]);

  if (!currentTrack) {
    return (
      <div className="player-empty">
        <MusicNotes size={18} style={{ marginRight: 8 }} />
        Выбери трек, чтобы начать слушать
      </div>
    );
  }

  const artwork = currentTrack.artwork_url
    ? currentTrack.artwork_url.replace("-large", "-t200x200")
    : "";

  const totalSec = Math.floor(duration / 1000);

  return (
    <div className="player-bar">
      {/* Фон — визуализатор (рисует звук, если включён в настройках) */}
      <VisualizerCanvas />

      {/* Левая часть — трек */}
      <div className="player-track">
        <div className="player-artwork">
          {artwork ? (
            <img
              src={artwork}
              alt=""
              onClick={openTrackPage}
              title="Открыть страницу трека"
            />
          ) : (
            <MusicNotes size={24} onClick={openTrackPage} />
          )}
        </div>
        <div className="player-track-info">
          <span
            className="player-track-title player-link"
            title={`${currentTrack.title} — открыть на SoundCloud`}
            onClick={openTrackPage}
          >
            {currentTrack.title}
          </span>
          <span
            className="player-track-artist player-link"
            title="Открыть страницу автора"
            onClick={openArtistPage}
          >
            {trackArtist(currentTrack, "")}
          </span>
          {error && (
            <span className="player-error" title={error}>
              {error}
            </span>
          )}
        </div>
        <button
          className={`icon-btn player-dislike ${
            download ? "" : ""
          }`}
          onClick={() => {
            if (!currentTrack) return;
            logAction("track.dislike", { id: currentTrack.id });
            dislike(currentTrack);
          }}
          title="Больше не предлагать"
          aria-label="Дизлайк"
        >
          <ThumbsDown size={17} />
        </button>

        <button
          className={`icon-btn player-download ${download?.state ?? ""}`}
          onClick={() => {
            if (!currentTrack) return;
            logAction("track.download", {
              id: currentTrack.id,
              title: currentTrack.title,
            });
            void downloadTrack(
              currentTrack.id,
              currentTrack.title,
              currentTrack.user?.username ?? "",
              trackMeta(currentTrack)
            );
          }}
          title="Скачать трек"
          aria-label="Скачать трек"
          disabled={
            download?.state === "started" || download?.state === "progress"
          }
        >
          {download?.state === "done" ? (
            <Check size={17} weight="bold" style={{ color: "var(--success)" }} />
          ) : download?.state === "started" ||
            download?.state === "progress" ? (
            <span className="player-download-percent">{download.percent}%</span>
          ) : (
            <DownloadSimple size={17} />
          )}
        </button>

        <button
          className="icon-btn player-copy"
          onClick={copyTrackLink}
          title="Скопировать ссылку на трек"
          aria-label="Скопировать ссылку на трек"
        >
          <LinkSimple size={17} />
        </button>

        <button
          className={`icon-btn player-like ${isLiked ? "active" : ""} ${
            likeError ? "failed" : ""
          }`}
          onClick={() => void toggleLike(currentTrack)}
          title={
            likeError
              ? likeError
              : isLiked
                ? "Убрать из избранного"
                : "В избранное"
          }
        >
          <Heart size={18} weight={isLiked ? "fill" : "regular"} />
        </button>
      </div>

      {/* Центр — контролы */}
      <div className="player-controls">
        <div className="controls-row">
          <button
            className={`ctrl-btn ${isShuffled ? "active" : ""}`}
            onClick={toggleShuffle}
            title="Перемешать"
          >
            <Shuffle size={17} weight={isShuffled ? "bold" : "regular"} />
          </button>

          <button className="ctrl-btn" onClick={prev} title="Предыдущий">
            <SkipBack size={20} weight="fill" />
          </button>

          <button className="play-btn" onClick={togglePlay} title="Играть/Пауза">
            {isPlaying ? (
              <Pause size={20} weight="fill" />
            ) : (
              <Play size={20} weight="fill" style={{ marginLeft: 2 }} />
            )}
          </button>

          <button className="ctrl-btn" onClick={next} title="Следующий">
            <SkipForward size={20} weight="fill" />
          </button>

          <button
            className={`ctrl-btn ${repeat !== "off" ? "active" : ""}`}
            onClick={() =>
              setRepeat(repeat === "off" ? "all" : repeat === "all" ? "one" : "off")
            }
            title={`Повтор: ${repeat === "off" ? "выкл" : repeat === "all" ? "все" : "один"}`}
          >
            {repeat === "one" ? <RepeatOnce size={17} weight="bold" /> : <Repeat size={17} weight={repeat !== "off" ? "bold" : "regular"} />}
          </button>
        </div>

        <div className="progress-row">
          <span className="progress-time" ref={currentTimeRef}>
            {formatDuration(0)}
          </span>
          <div className="progress-bar" ref={progressBarRef} onClick={handleSeek}>
            <div className="progress-bar-track">
              <div
                className="progress-bar-fill"
                ref={fillRef}
                style={{ width: "0%" }}
              />
            </div>
          </div>
          <span className="progress-time">{formatDuration(totalSec * 1000)}</span>
        </div>
      </div>

      {/* Правая часть — громкость и очередь */}
      <div className="player-right">
        <button
          className={`icon-btn ${karaokeFullscreen ? "active" : ""}`}
          onClick={openKaraokeFullscreen}
          title="Караоке на весь экран"
        >
          <Microphone size={19} />
        </button>

        <button
          className={`icon-btn ${lyricsVisible ? "active" : ""}`}
          onClick={toggleLyrics}
          title="Текст песни"
        >
          <TextAa size={19} />
        </button>

        <button
          className={`icon-btn ${queueVisible ? "active" : ""}`}
          onClick={toggleQueue}
          title="Очередь"
        >
          <Queue size={19} />
        </button>

        <div className="volume-wrap" onWheel={handleWheel}>
          <button className="ctrl-btn" onClick={toggleMute} title="Звук">
            {isMuted || volume === 0 ? (
              <SpeakerX size={18} />
            ) : volume < 0.5 ? (
              <SpeakerLow size={18} />
            ) : (
              <SpeakerHigh size={18} />
            )}
          </button>
          <input
            type="range"
            className="volume-slider"
            min={0}
            max={1}
            step={0.01}
            value={isMuted ? 0 : volume}
            onChange={(e) => setVolume(parseFloat(e.target.value))}
          />
        </div>
      </div>

      {volumeHint !== null && (
        <div className="volume-hint">
          {volumeHint === 0 ? (
            <SpeakerX size={16} />
          ) : volumeHint < 0.5 ? (
            <SpeakerLow size={16} />
          ) : (
            <SpeakerHigh size={16} />
          )}
          <span>{Math.round(volumeHint * 100)}%</span>
        </div>
      )}

    </div>
  );
}
