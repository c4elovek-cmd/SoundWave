import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { motionExitDuration } from "../../lib/usePresence";
import {
  Play,
  ArrowLineUp,
  Playlist,
  Heart,
  HeartBreak,
  DownloadSimple,
  MusicNotes,
  User,
  LinkSimple,
} from "../../lib/icons";
import { SCTrack } from "../../types/soundcloud";
import { usePlayerStore } from "../../stores/playerStore";
import { useAppStore } from "../../stores/appStore";
import { useNetworkStore } from "../../stores/networkStore";
import { downloadTrack, trackMeta, useDownloadStore } from "../../stores/downloadStore";
import { trackUrl } from "../../lib/soundcloudLinks";
import { showToast } from "../../stores/toastStore";
import { logAction } from "../../lib/actionLog";
import "./TrackMenu.css";

interface Props {
  track: SCTrack;
  /** Очередь, в которую встанет «Играть». */
  queue?: SCTrack[];
  x: number;
  y: number;
  onClose: () => void;
}

/**
 * Контекстное меню трека по правому клику.
 *
 * Рендерится в портале на body: внутри горизонтальной прокрутки полок
 * position:fixed обрезался бы родителем с overflow.
 */
export default function TrackMenu({ track, queue, x, y, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [closing, setClosing] = useState(false);
  const [pos, setPos] = useState({ left: x, top: y });

  const requestClose = useCallback(() => {
    if (closing) return;
    const ms = motionExitDuration(180);
    if (ms <= 0) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, ms);
  }, [closing, onClose]);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    },
    []
  );
  const likedTracks = useAppStore((s) => s.likedTracks);
  const toggleLike = useAppStore((s) => s.toggleLike);
  const openTrack = useAppStore((s) => s.openTrack);
  const openArtist = useAppStore((s) => s.openArtist);
  const download = useDownloadStore((s) => s.downloads[track.id]);
  const knownPath = useDownloadStore((s) => s.known[track.id]);
  const isOnline = useNetworkStore((s) => s.isOnline);
  const offlineUnavailable =
    !isOnline &&
    !(knownPath || track.localPath || download?.state === "done");

  const guardOffline = (action: () => void) => {
    if (offlineUnavailable) {
      showToast({
        group: "offline-unavailable",
        kind: "info",
        title: "Ты не скачал этот трек",
        message: "Без интернета можно слушать только скачанные треки",
        timeout: 3500,
      });
      return;
    }
    action();
  };

  const liked = likedTracks.some((t) => t.id === track.id);

  // Меню не должно вылезать за край окна.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    setPos({ left: Math.max(8, left), top: Math.max(8, top) });
  }, [x, y]);

  // Закрытие: клик мимо, Esc, прокрутка, потеря фокуса окна.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) requestClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", requestClose);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", requestClose);
    };
  }, [requestClose]);

  const run = (action: () => void, afterClose = false) => {
    if (closing) return;
    if (afterClose) {
      const ms = motionExitDuration(180);
      if (ms <= 0) {
        onClose();
        action();
        return;
      }
      setClosing(true);
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        onClose();
        action();
      }, ms);
      return;
    }
    requestClose();
    action();
  };

  const items: {
    icon: React.ReactNode;
    label: string;
    onClick: () => void;
    disabled?: boolean;
    danger?: boolean;
  }[] = [
    {
      icon: <Play size={15} weight="fill" />,
      label: "Играть",
      onClick: () =>
        guardOffline(() =>
          usePlayerStore
            .getState()
            .play(
              track,
              queue && queue.length > 0 ? queue : [track],
              Math.max(0, (queue ?? []).findIndex((t) => t.id === track.id))
            )
        ),
    },
    {
      icon: <ArrowLineUp size={15} />,
      label: "Следующим",
      onClick: () => guardOffline(() => usePlayerStore.getState().playNext(track)),
    },
    {
      icon: <Playlist size={15} />,
      label: "В конец очереди",
      onClick: () => guardOffline(() => usePlayerStore.getState().addToQueue(track)),
    },
    {
      icon: liked ? <HeartBreak size={15} /> : <Heart size={15} weight="fill" />,
      label: liked ? "Убрать из избранного" : "В избранное",
      onClick: () => void toggleLike(track),
    },
    {
      icon: <DownloadSimple size={15} />,
      label: track.localPath ? "Скачано" : "Скачать",
      disabled:
        Boolean(track.localPath) ||
        download?.state === "started" ||
        download?.state === "progress",
      onClick: () => {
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
        void downloadTrack(track.id, track.title, track.user?.username ?? "", trackMeta(track));
      },
    },
  ];

  const url = trackUrl(track);

  return createPortal(
    <div
      className={`track-menu ${closing ? "closing" : ""}`}
      ref={ref}
      style={pos}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <button
          key={item.label}
          className={`track-menu-item ${item.danger ? "danger" : ""}`}
          disabled={item.disabled}
          onClick={() => run(item.onClick)}
        >
          {item.icon}
          <span>{item.label}</span>
        </button>
      ))}

      <div className="track-menu-sep" />

      <button
        className="track-menu-item"
        onClick={() =>
          run(() => {
            logAction("menu_open_track", { id: track.id });
            openTrack(track.id);
          }, true)
        }
      >
        <MusicNotes size={15} />
        <span>Открыть страницу трека</span>
      </button>

      <button
        className="track-menu-item"
        disabled={!track.user?.id}
        onClick={() =>
          run(() => {
            if (track.user?.id) openArtist(track.user.id);
          }, true)
        }
      >
        <User size={15} />
        <span>Открыть автора</span>
      </button>

      <button
        className="track-menu-item"
        disabled={!url}
        onClick={() =>
          run(() => {
            if (!url) return;
            logAction("menu_copy_link", { url });
            void navigator.clipboard?.writeText(url).then(() => {
              showToast({ title: "Ссылка скопирована", kind: "success", timeout: 2500 });
            });
          })
        }
      >
        <LinkSimple size={15} />
        <span>Скопировать ссылку SoundCloud</span>
      </button>
    </div>,
    document.body
  );
}
