import {
  Play,
  MusicNotes,
  Heart,
  DownloadSimple,
  Check,
  FolderOpen,
  Copy,
} from "../../lib/icons";
import { SCTrack } from "../../types/soundcloud";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePlayerStore } from "../../stores/playerStore";
import { useAppStore } from "../../stores/appStore";
import { useNetworkStore } from "../../stores/networkStore";
import { showToast } from "../../stores/toastStore";
import { usePresence } from "../../lib/usePresence";
import {
  downloadTrack,
  ensureDownloadSubscription,
  trackMeta,
  useDownloadStore,
  useDownloadedTrack,
} from "../../stores/downloadStore";
import { formatDuration, formatNumber } from "../../lib/soundcloud-api";
import { logAction } from "../../lib/actionLog";
import { trackUrl, userUrl } from "../../lib/soundcloudLinks";
import { trackArtist } from "../../lib/trackArtist";
import TrackMenu from "./TrackMenu";
import "./TrackRow.css";

interface Props {
  track: SCTrack;
  index: number;
  queue?: SCTrack[];
  onLike?: (track: SCTrack) => void;
  isLiked?: boolean;
  showArtist?: boolean;
}

export default function TrackRow({
  track,
  index,
  queue,
  onLike,
  isLiked,
  showArtist = true,
}: Props) {
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const play = usePlayerStore((s) => s.play);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const download = useDownloadStore((s) => s.downloads[track.id]);
  // Скачанный файл: плеер играет его с диска, без сети.
  const localPath = useDownloadedTrack(track);
  const isOnline = useNetworkStore((s) => s.isOnline);
  const likedTracks = useAppStore((s) => s.likedTracks);
  const toggleLike = useAppStore((s) => s.toggleLike);
  const openTrack = useAppStore((s) => s.openTrack);
  const openArtist = useAppStore((s) => s.openArtist);

  const liked = isLiked ?? likedTracks.some((item) => item.id === track.id);
  const isCurrent = currentTrackId === track.id;
  const isPlayingThis = isCurrent && isPlaying;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [downloadMenu, setDownloadMenu] = useState<{
    x: number;
    y: number;
    path: string;
  } | null>(null);
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  const downloadMenuPresence = usePresence(downloadMenuOpen, 180);
  const downloadBtnRef = useRef<HTMLButtonElement>(null);
  const downloadMenuRef = useRef<HTMLDivElement>(null);

  const downloaded =
    Boolean(localPath || track.localPath) || download?.state === "done";
  const downloadedPath = localPath ?? track.localPath ?? download?.path ?? null;
  const offlineUnavailable = !isOnline && !downloaded;

  const showOfflineUnavailable = () => {
    showToast({
      group: "offline-unavailable",
      kind: "info",
      title: "Ты не скачал этот трек",
      message: "Без интернета можно слушать только скачанные треки",
      timeout: 3500,
    });
  };

  // Закрытие меню скачанного трека: клик мимо, Esc.
  useEffect(() => {
    if (!downloadMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (downloadMenuRef.current?.contains(target)) return;
      if (downloadBtnRef.current?.contains(target)) return;
      setDownloadMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDownloadMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [downloadMenuOpen]);

  const openDownloadMenu = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (downloadMenuOpen) {
      setDownloadMenuOpen(false);
      return;
    }
    if (!downloadedPath) return;
    const button = downloadBtnRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const menuWidth = 230;
    const menuHeight = 92;
    const left = Math.max(
      8,
      Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8)
    );
    const top =
      rect.bottom + menuHeight + 8 > window.innerHeight
        ? Math.max(8, rect.top - menuHeight - 6)
        : rect.bottom + 6;
    setDownloadMenu({ x: left, y: top, path: downloadedPath });
    setDownloadMenuOpen(true);
  };

  const copyDownloadPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      logAction("download_copy_path", { path });
      showToast({
        title: "Путь скопирован",
        message: path,
        kind: "success",
        timeout: 3500,
      });
    } catch {
      showToast({
        title: "Не удалось скопировать путь",
        kind: "error",
      });
    }
  };

  const artwork = track.artwork_url
    ? track.artwork_url.replace("-large", "-t120x120")
    : "";

  // События скачивания приходят из бэкенда — одно на всё приложение.
  useEffect(() => {
    ensureDownloadSubscription();
  }, []);

  /** Открывает страницу трека или автора внутри приложения. */
  const openLink = (e: React.MouseEvent, url: string | null) => {
    e.stopPropagation();
    if (!url) return;
    logAction("open_external", { url });
    void window.electronAPI?.openExternal?.(url);
  };

  /** Переход на страницу трека внутри приложения. */
  const openTrackPage = (e: React.MouseEvent) => {
    e.stopPropagation();
    openTrack(track.id);
  };

  /** Переход на страницу автора внутри приложения. */
  const openArtistPage = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (track.user?.id) openArtist(track.user.id);
  };

  const playFromQueue = () => {
    if (offlineUnavailable) {
      showOfflineUnavailable();
      return;
    }

    const sourceQueue = queue && queue.length > 0 ? queue : [track];
    if (!isOnline) {
      const store = useDownloadStore.getState();
      const offlineQueue = sourceQueue.filter((item) => {
        if (item.id === track.id) return true;
        return Boolean(
          store.known[item.id] ||
            item.localPath ||
            store.downloads[item.id]?.state === "done"
        );
      });
      const list = offlineQueue.length > 0 ? offlineQueue : [track];
      const position = Math.max(
        0,
        list.findIndex((item) => item.id === track.id)
      );
      play(track, list, position);
      return;
    }

    play(track, sourceQueue, index);
  };

  const handlePlay = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isCurrent) {
      togglePlay();
    } else {
      playFromQueue();
    }
  };

  return (
    <div
      className={`track-row ${isCurrent ? "playing" : ""} ${
        offlineUnavailable ? "offline-unavailable" : ""
      }`}
      onDoubleClick={playFromQueue}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="track-num" onClick={handlePlay}>
        {isPlayingThis ? (
          <div className="bars">
            <span />
            <span />
            <span />
          </div>
        ) : isCurrent ? (
          <Play size={13} weight="fill" className="track-num-play visible" style={{ color: "var(--accent)" }} />
        ) : (
          <>
            <span className="track-num-text">{index + 1}</span>
            <Play size={13} weight="fill" className="track-num-play" />
          </>
        )}
      </div>

      <div className="track-main">
        <div className="track-art">
          {artwork ? (
            <img
              src={artwork}
              alt=""
              onClick={openTrackPage}
              title="Открыть страницу трека"
            />
          ) : (
            <MusicNotes
              size={18}
              onClick={openTrackPage}
            />
          )}
        </div>
        <div className="track-text">
          <span
            className="track-title track-title-link"
            title={`${track.title} — открыть на SoundCloud`}
            onClick={openTrackPage}
          >
            {track.title}
          </span>
          {showArtist && (
            <span
              className="track-artist track-artist-link"
              title="Открыть страницу автора"
              onClick={openArtistPage}
            >
              {trackArtist(track)}
            </span>
          )}
        </div>
      </div>

      <span className="track-genre">{track.genre || "—"}</span>

      <span className="track-stats">
        <Play size={11} weight="fill" />
        {formatNumber(track.playback_count || 0)}
        <Heart size={11} weight="fill" style={{ marginLeft: 8 }} />
        {formatNumber(track.likes_count || 0)}
      </span>

      <span className="track-duration">{formatDuration(track.duration)}</span>

      <button
        ref={downloadBtnRef}
        className={`track-download ${
          downloaded ? "downloaded" : download?.state ?? ""
        }`}
        onClick={(e) => {
          e.stopPropagation();
          if (downloaded) {
            openDownloadMenu(e);
            return;
          }
          if (offlineUnavailable) {
            showToast({
              group: "offline-unavailable",
              kind: "info",
              title: "Нет подключения",
              message: "Скачать трек можно только при наличии интернета",
              timeout: 3500,
            });
            return;
          }
          logAction("track.download", { id: track.id, title: track.title });
          void downloadTrack(
            track.id,
            track.title,
            track.user?.username ?? "",
            trackMeta(track)
          );
        }}
        title={
          downloaded
            ? "Трек скачан — открыть в проводнике или скопировать путь"
            : "Скачать трек"
        }
        aria-label={downloaded ? "Скачан" : "Скачать трек"}
        disabled={
          !downloaded &&
          (download?.state === "started" || download?.state === "progress")
        }
      >
        {downloaded ? (
          <Check size={16} weight="bold" style={{ color: "var(--success)" }} />
        ) : download?.state === "started" || download?.state === "progress" ? (
          <span className="track-download-percent">{download.percent}%</span>
        ) : download?.state === "error" ? (
          <span className="track-download-percent" title={download.error}>
            !
          </span>
        ) : (
          <DownloadSimple size={16} />
        )}
      </button>

      {downloadMenuPresence.mounted &&
        downloadMenu &&
        createPortal(
          <div
            ref={downloadMenuRef}
            className={`track-menu download-path-menu ${
              downloadMenuPresence.closing ? "closing" : ""
            }`}
            style={{ left: downloadMenu.x, top: downloadMenu.y }}
            role="menu"
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              type="button"
              className="track-menu-item"
              onClick={() => {
                setDownloadMenuOpen(false);
                logAction("download_reveal", { path: downloadMenu.path });
                void window.electronAPI?.openPath?.(downloadMenu.path);
              }}
            >
              <FolderOpen size={15} />
              <span>Открыть в проводнике</span>
            </button>
            <button
              type="button"
              className="track-menu-item"
              onClick={() => {
                setDownloadMenuOpen(false);
                void copyDownloadPath(downloadMenu.path);
              }}
            >
              <Copy size={15} />
              <span>Скопировать путь</span>
            </button>
          </div>,
          document.body
        )}

      <button
        className={`track-like ${liked ? "liked" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          if (onLike) onLike(track);
          else void toggleLike(track);
        }}
        title={liked ? "Убрать из избранного" : "В избранное"}
      >
        <Heart size={16} weight={liked ? "fill" : "regular"} />
      </button>

      {menu && (
        <TrackMenu
          track={track}
          queue={queue}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
