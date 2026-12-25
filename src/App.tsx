import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  CaretLeft,
  CaretRight,
  Gear,
  Queue,
  X,
  SignIn,
  Trash,
  User,
} from "./lib/icons";
import Sidebar from "./components/Sidebar/Sidebar";
import TitleBar from "./components/TitleBar/TitleBar";
import ToastHost from "./components/Toast/Toast";
import OfflineBanner from "./components/OfflineBanner/OfflineBanner";
import UpdateBanner from "./components/UpdateBanner/UpdateBanner";
import TrackPage from "./pages/TrackPage";
import ArtistPage from "./pages/ArtistPage";
import PlaylistPage from "./pages/PlaylistPage";
import DownloadedPage from "./pages/DownloadedPage";
import { logAction } from "./lib/actionLog";
import { trackArtist } from "./lib/trackArtist";
import Player from "./components/Player/Player";
import LyricsPanel from "./components/Lyrics/LyricsPanel";
import KaraokeFullscreen from "./components/Lyrics/KaraokeFullscreen";
import SettingsModal from "./components/Settings/SettingsModal";
import HomePage from "./pages/HomePage";
import WavePage from "./pages/WavePage";
import SearchPage from "./pages/SearchPage";
import LibraryPage from "./pages/LibraryPage";
import AuthPage from "./pages/AuthPage";
import ManualAuthPage from "./pages/ManualAuthPage";
import { useAppStore } from "./stores/appStore";
import { usePlayerStore } from "./stores/playerStore";
import { resetCurrentUserId, setAuthCookies } from "./lib/soundcloud-api";
import { startAgentBridge } from "./lib/agentBridge";
import { syncCustomFonts } from "./lib/fonts";
import { usePresence } from "./lib/usePresence";
import { pushDiscordPresence } from "./lib/discordPresence";
import { runtimeName } from "./lib/runtime";
import { setActionLogEnabled } from "./lib/actionLog";
import { useSettingsStore } from "./stores/settingsStore";
import {
  enqueueAutoDownloads,
  syncAutoDownloadLikes,
} from "./stores/downloadStore";
import { useLyricsStore } from "./stores/lyricsStore";
import { initNetworkMonitoring, useNetworkStore } from "./stores/networkStore";
import { initDucking } from "./lib/ducking";
import { initMediaSession } from "./lib/mediaSession";
import {
  forgetResume,
  restoreResumePlayback,
  scheduleResumeSave,
  RESUME_SAVE_INTERVAL_MS,
} from "./lib/resumePlayback";
import { useWaveStore } from "./stores/waveStore";
import "./stores/historyStore";
import "./components/Layout/Layout.css";

export default function App() {
  const {
    view,
    setView,
    currentTrackId,
    currentArtistId,
    currentPlaylistId,
    openTrack,
    openArtist,
    openPlaylist,
    goBack,
    history,
    isLoggedIn,
    setLoggedIn,
    currentUser,
    queueVisible,
    toggleQueue,
    lyricsVisible,
    karaokeFullscreen,
    settingsOpen,
  } = useAppStore(
    useShallow((s) => ({
      view: s.view,
      setView: s.setView,
      currentTrackId: s.currentTrackId,
      currentArtistId: s.currentArtistId,
      currentPlaylistId: s.currentPlaylistId,
      openTrack: s.openTrack,
      openArtist: s.openArtist,
      openPlaylist: s.openPlaylist,
      goBack: s.goBack,
      history: s.history,
      isLoggedIn: s.isLoggedIn,
      setLoggedIn: s.setLoggedIn,
      currentUser: s.currentUser,
      queueVisible: s.queueVisible,
      toggleQueue: s.toggleQueue,
      lyricsVisible: s.lyricsVisible,
      karaokeFullscreen: s.karaokeFullscreen,
      settingsOpen: s.settingsOpen,
    }))
  );
  // Подписка только на нужные поля плеера: частые обновления progress не
  // должны перерисовывать всё приложение целиком.
  const { queue, queueIndex, play, currentTrack, isPlaying, togglePlay, next, prev, removeFromQueue } =
    usePlayerStore(
      useShallow((s) => ({
        queue: s.queue,
        queueIndex: s.queueIndex,
        play: s.play,
        currentTrack: s.currentTrack,
        isPlaying: s.isPlaying,
        togglePlay: s.togglePlay,
        next: s.next,
        prev: s.prev,
        removeFromQueue: s.removeFromQueue,
      }))
    );
  const [isAuthRoute, setIsAuthRoute] = useState<"none" | "real" | "manual">("none");
  const [loginMenuOpen, setLoginMenuOpen] = useState(false);
  const loginMenuPresence = usePresence(loginMenuOpen, 180);
  const queuePresence = usePresence(queueVisible, 280);
  const lyricsPresence = usePresence(lyricsVisible, 280);
  const karaokePresence = usePresence(karaokeFullscreen, 220);

  // Определяем, какое окно открыто (главное или окно входа)
  useEffect(() => {
    const readHash = () => {
      const hash = window.location.hash;
      if (hash.startsWith("#/auth/manual")) setIsAuthRoute("manual");
      else if (hash.startsWith("#/auth")) setIsAuthRoute("real");
      else setIsAuthRoute("none");
    };

    readHash();
    window.addEventListener("hashchange", readHash);
    return () => window.removeEventListener("hashchange", readHash);
  }, []);

  // Локальный API для агентов — только в главном окне, не в окне входа.
  useEffect(() => {
    if (!window.electronAPI || window.location.hash.startsWith("#/auth")) return;
    return startAgentBridge();
  }, []);

  // Защита от потери интернета: мониторинг статуса сети и автовозобновление
  useEffect(() => {
    const cleanup = initNetworkMonitoring();
    const unsub = useNetworkStore.subscribe((state, prev) => {
      if (state.isOnline !== prev.isOnline) {
        if (!state.isOnline) {
          usePlayerStore.getState().handleNetworkOffline();
        } else {
          usePlayerStore.getState().handleNetworkOnline();
        }
      }
    });

    return () => {
      cleanup();
      unsub();
    };
  }, []);

  // Приглушение музыки при звуке от других приложений (настройка в плеере).
  useEffect(() => initDucking(), []);

  // Во время плавного разворачивания/восстановления окна отключаем тяжёлые
  // blur-эффекты и фоновую анимацию — масштабирование идёт заметно ровнее.
  useEffect(() => {
    const off = window.electronAPI?.onWindowAnimatingChanged?.((active) => {
      document.documentElement.classList.toggle("window-animating", active);
    });
    return () => {
      off?.();
      document.documentElement.classList.remove("window-animating");
    };
  }, []);

  // Карточка трека для системных медиа-контролей: обложка, автор и название
  // видны лончерам, оверлеям и шторке громкости.
  useEffect(() => initMediaSession(), []);

  // Настройки внешнего вида: анимации, плотность и стиль оформления.
  useEffect(() => {
    const apply = () => {
      const settings = useSettingsStore.getState();
      document.documentElement.classList.toggle("no-animations", !settings.animations);
      document.documentElement.classList.toggle(
        "density-compact",
        settings.density === "compact"
      );
      document.documentElement.dataset.style = settings.style;
    };

    apply();
    return useSettingsStore.subscribe(apply);
  }, []);

  // Журнал действий: включается по настройке, пишет в logs/actions.log
  useEffect(() => {
    const apply = () => setActionLogEnabled(useSettingsStore.getState().actionLog);
    apply();
    return useSettingsStore.subscribe(apply);
  }, []);

  // Громкость живёт в настройках — так она переживает перезапуск.
  useEffect(() => {
    const unsub = usePlayerStore.subscribe((state, prev) => {
      if (state.volume !== prev.volume) {
        useSettingsStore.getState().set("volume", state.volume);
      }
    });
    return unsub;
  }, []);

  // Стартовое состояние плеера и сайдбара из настроек.
  useEffect(() => {
    const settings = useSettingsStore.getState();

    useAppStore.getState().setSidebarCollapsed(settings.sidebarCollapsed);

    const player = usePlayerStore.getState();
    player.setVolume(settings.volume);
    player.setRepeat(settings.repeatOnStart);
    if (settings.shuffleOnStart && !player.isShuffled) player.toggleShuffle();
  }, []);

  // Автоскачивание любимых треков: следим за новыми лайками и догружаем уже
  // лайкнутые треки, даже если страница «Мне нравится» ещё не открывалась.
  useEffect(() => {
    const maybeSync = () => {
      if (!useSettingsStore.getState().autoDownloadLikes) return;
      if (!useAppStore.getState().isLoggedIn) return;
      void syncAutoDownloadLikes();
    };

    maybeSync();

    const unsubApp = useAppStore.subscribe((state, prev) => {
      if (state.isLoggedIn && !prev.isLoggedIn) maybeSync();
      if (
        state.likedTracks !== prev.likedTracks &&
        useSettingsStore.getState().autoDownloadLikes
      ) {
        enqueueAutoDownloads(state.likedTracks);
      }
    });

    const unsubSettings = useSettingsStore.subscribe((state, prev) => {
      if (state.autoDownloadLikes && !prev.autoDownloadLikes) maybeSync();
    });

    return () => {
      unsubApp();
      unsubSettings();
    };
  }, []);

  // Продолжение музыки после перезапуска (настройка плеера). Снимок хранит
  // трек, очередь и позицию: закрыл приложение на середине песни — открыл,
  // и она играет с того же места.
  useEffect(() => {
    const collect = (immediate: boolean): void => {
      // Настройка выключена — снимок не нужен и старый не храним.
      if (!useSettingsStore.getState().resumeOnStart) {
        forgetResume();
        return;
      }

      const player = usePlayerStore.getState();
      const track = player.currentTrack;
      if (!track) return;

      scheduleResumeSave(
        {
          track,
          queue: player.queue,
          index: player.queueIndex,
          position: player.audio?.currentTime ?? player.progress * (player.duration / 1000),
          shuffle: player.isShuffled,
          repeat: player.repeat,
          // Источник долива — волна: после запуска она собирается заново.
          wave: player.refill !== null,
        },
        immediate
      );
    };

    // Музыку выключили совсем — продолжать нечего.
    const forget = () => forgetResume();

    const unsub = usePlayerStore.subscribe((state, prev) => {
      if (state.currentTrack?.id !== prev.currentTrack?.id) {
        if (state.currentTrack) collect(true);
        else forget();
        return;
      }

      if (!state.currentTrack) return;

      // Пауза, возобновление и смена режима — заметные события.
      if (!state.shouldPlay || state.isPlaying !== prev.isPlaying) collect(true);

      // Волну остановили (refill снят) — трек остаётся, но очередь больше
      // не бесконечная: у следующего запуска её продолжать не нужно.
      if (prev.refill !== null && state.refill === null) collect(true);
    });

    // Позиция меняется часто — обновляем снимок размеренно, а не на каждый
    // тик времени: запись в localStorage на каждом timeupdate заметна.
    const interval = window.setInterval(() => {
      if (!usePlayerStore.getState().isPlaying) return;
      collect(false);
    }, RESUME_SAVE_INTERVAL_MS);

    // Закрытие окна: успеваем записать последнюю позицию.
    const flush = () => collect(true);
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);

    // Восстановление: только если включено в настройках и что-то было.
    let cancelled = false;
    const started = window.setTimeout(() => {
      if (cancelled) return;
      if (!useSettingsStore.getState().resumeOnStart) return;
      // В окне входа музыки нет — там восстанавливать нечего.
      if (window.location.hash.startsWith("#/auth")) return;

      void restoreResumePlayback({
        play: (track, queue, index, options) =>
          usePlayerStore.getState().play(track, queue, index, options),
        seekTo: (seconds) => usePlayerStore.getState().seekTo(seconds),
        setRepeat: (mode) => usePlayerStore.getState().setRepeat(mode),
        toggleShuffle: () => usePlayerStore.getState().toggleShuffle(),
        isShuffled: () => usePlayerStore.getState().isShuffled,
        startWave: () => useWaveStore.getState().startInBackground(),
        hasWaveSource: () => usePlayerStore.getState().refill !== null,
        attachWave: () => {
          usePlayerStore.getState().setRefill(() => useWaveStore.getState().refill());
          useWaveStore.setState({ active: true });
        },
        ready: () => useAppStore.getState().isLoggedIn,
        isPlaying: () => usePlayerStore.getState().isPlaying,
        currentTrackId: () => usePlayerStore.getState().currentTrack?.id,
        hasDuration: () => usePlayerStore.getState().duration > 0,
      });
    }, 1200);

    return () => {
      cancelled = true;
      window.clearTimeout(started);
      window.clearInterval(interval);
      unsub();
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
    };
  }, []);

  // Свои шрифты: регистрируем в document.fonts при старте.
  useEffect(() => {
    void syncCustomFonts().then((fonts) =>
      useSettingsStore.getState().setCustomFonts(fonts)
    );
  }, []);

  // Скрытое окно не тратит CPU: класс app-hidden ставит все CSS-анимации
  // на паузу, а плеер обновляет позицию редко (см. playerStore).
  // document.hidden в WebView2 не всегда переключается при сворачивании,
  // поэтому дополнительно слушаем фокус окна от бэкенда.
  useEffect(() => {
    let unfocused = false;

    const apply = () => {
      const hidden = document.hidden || unfocused;
      document.documentElement.classList.toggle("app-hidden", hidden);
    };

    const off = window.electronAPI?.onWindowFocusChanged?.((focused) => {
      unfocused = !focused;
      apply();
    });

    apply();
    document.addEventListener("visibilitychange", apply);
    return () => {
      off?.();
      document.removeEventListener("visibilitychange", apply);
    };
  }, []);

  // Текст и караоке заранее: к началу песни текст уже в кэше, и караоке
  // включается без задержки. Идём по очереди по одному запросу — одновременно
  // несколько поисков упираются в лимиты Genius и LRCLIB.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const run = async () => {
      const settings = useSettingsStore.getState();
      if (!settings.lyricsPrefetch) return;
      // Караоке выключено и точные тайминги не нужны — хватит текста,
      // но его мы всё равно держим в кэше для панели.

      const { queue, queueIndex, currentTrack } = usePlayerStore.getState();
      const upcoming = [currentTrack, ...queue.slice(queueIndex + 1, queueIndex + 4)]
        .filter((track): track is NonNullable<typeof track> => Boolean(track));

      for (const track of upcoming) {
        if (cancelled) return;

        // Следующий трек — сразу, остальные с паузой: не мешаем звуку.
        await useLyricsStore.getState().prefetch(track);
        if (cancelled) return;
        await new Promise<void>((resolve) => {
          timer = window.setTimeout(resolve, 1200);
        });
      }
    };

    void run();

    // Смена трека перезапускает проход: очередь могла поменяться.
    const unsub = usePlayerStore.subscribe((state, prev) => {
      if (state.currentTrack?.id !== prev.currentTrack?.id) void run();
    });

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      unsub();
    };
  }, []);

  // Discord Rich Presence: держим активность в текущем состоянии.
  useEffect(() => {
    // В окне входа нет плеера — не сбрасываем статус главного окна.
    if (window.location.hash.startsWith("#/auth")) return;
    pushDiscordPresence();

    return usePlayerStore.subscribe((state, prev) => {
      const trackChanged = state.currentTrack?.id !== prev.currentTrack?.id;
      if (trackChanged || state.isPlaying !== prev.isPlaying) {
        pushDiscordPresence();
      }
    });
  }, []);

  // Загрузка конфига при старте
  useEffect(() => {
    if (!window.electronAPI) return;

    window.electronAPI.getConfig().then((cfg) => {
      // Восстанавливаем тему (включая сохранённую кастомную)
      const savedTheme = typeof cfg.theme === "string" && cfg.theme ? cfg.theme : "dark";
      useAppStore.getState().setTheme(savedTheme);

      // Версия и оболочка — для надписи по центру тайтбара.
      useAppStore
        .getState()
        .setAppInfo(typeof cfg.version === "string" ? cfg.version : "", runtimeName());
    });

    // Настройка «закрывать в трей» живёт в настройках интерфейса, а бэкенду
    // нужна сразу при старте — сообщаем ему текущее значение.
    void window.electronAPI.setCloseToTray?.(
      useSettingsStore.getState().closeToTray
    );

    // Восстанавливаем сохранённую сессию
    //
    // Разлогиниваемся только при явном отказе авторизации (сессия протухла).
    // Сетевая ошибка — не повод: куки на месте, профиль догрузится позже.
    // Раньше офлайн-старт сбрасывал вход, и приложение оставалось
    // «разлогиненным» даже после появления сети.
    let meRetries = 0;
    // Поколение сессии: ответы /me от старого входа не должны возвращать
    // «вошёл» после выхода или смены аккаунта.
    let sessionEpoch = 0;
    let retryTimer: number | undefined;
    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    const fetchProfile = () => {
      const epoch = sessionEpoch;
      void import("./lib/soundcloud-api")
        .then(({ scApi }) => scApi.getMe())
        .then((me) => {
          if (epoch !== sessionEpoch) return;
          meRetries = 0;
          setLoggedIn(true, me);
        })
        .catch((e) => {
          if (epoch !== sessionEpoch) return;
          const message = e instanceof Error ? e.message : String(e ?? "");
          if (/401|403|unauthorized/i.test(message)) {
            setLoggedIn(false);
            return;
          }
          // Сети нет или SoundCloud не ответил — пробуем ещё несколько раз.
          if (meRetries < 10) {
            meRetries += 1;
            clearRetryTimer();
            retryTimer = window.setTimeout(fetchProfile, 15_000);
          }
        });
    };

    const applySession = (cookies: string) => {
      sessionEpoch += 1;
      clearRetryTimer();
      resetCurrentUserId();
      setAuthCookies(cookies);
      setLoggedIn(true);
      fetchProfile();
    };

    window.electronAPI.restoreSession?.().then((res) => {
      if (res?.loggedIn && res.cookies) {
        applySession(res.cookies);
      }
    });

    // Сессия не подтвердилась из-за офлайна при старте — при возвращении
    // сети перепроверяем. Если вход уже есть, но профиль не догрузился,
    // подтягиваем его отдельно.
    const unsubReconnect = useNetworkStore.getState().onReconnect(() => {
      const state = useAppStore.getState();
      if (!state.isLoggedIn) {
        window.electronAPI.restoreSession?.().then((res) => {
          if (res?.loggedIn && res.cookies) applySession(res.cookies);
        });
      } else if (!state.currentUser) {
        meRetries = 0;
        fetchProfile();
      }
    });

    // Подписки на события
    window.electronAPI.onAuthSuccess(async (cookies) => {
      sessionEpoch += 1;
      const epoch = sessionEpoch;
      clearRetryTimer();
      resetCurrentUserId();
      setAuthCookies(cookies);
      // Загружаем профиль
      try {
        const { scApi } = await import("./lib/soundcloud-api");
        const me = await scApi.getMe();
        if (epoch === sessionEpoch) setLoggedIn(true, me);
      } catch {
        if (epoch === sessionEpoch) setLoggedIn(true);
      }
    });

    window.electronAPI.onLoggedOut(() => {
      sessionEpoch += 1;
      clearRetryTimer();
      resetCurrentUserId();
      setLoggedIn(false);
    });

    window.electronAPI.onTrayPlayPause(() => togglePlay());
    window.electronAPI.onTrayNext(() => next());
    window.electronAPI.onTrayPrev(() => prev());
    window.electronAPI.onMediaPlayPause(() => togglePlay());
    window.electronAPI.onMediaNext(() => next());
    window.electronAPI.onMediaPrev(() => prev());

    return () => {
      unsubReconnect();
      clearRetryTimer();
      // Отписываемся от всех каналов, на которые подписались выше.
      // В режиме разработки React вызывает эффект дважды — без этого
      // команда play/pause срабатывала бы дважды, то есть никак.
      [
        "auth-success",
        "logged-out",
        "tray-play-pause",
        "tray-next",
        "tray-prev",
        "media-play-pause",
        "media-next",
        "media-prev",
      ].forEach((channel) => {
        window.electronAPI?.removeAllListeners(channel);
      });
    };
  }, []);

  // Если это окно авторизации — рендерим только его
  if (isAuthRoute === "manual") {
    return <ManualAuthPage />;
  }
  if (isAuthRoute === "real") {
    return <AuthPage />;
  }

  const renderView = () => {
    switch (view) {
      case "home":
        return <HomePage />;
      case "wave":
        return <WavePage />;
      case "search":
        return <SearchPage />;
      case "likes":
        return <LibraryPage mode="likes" />;
      case "uploads":
        return <LibraryPage mode="uploads" />;
      case "library":
        return <LibraryPage mode="likes" />;
      case "downloads":
        return <DownloadedPage />;
      case "track":
        return currentTrackId ? (
          <TrackPage trackId={currentTrackId} />
        ) : (
          <HomePage />
        );
      case "artist":
        return currentArtistId ? (
          <ArtistPage artistId={currentArtistId} />
        ) : (
          <HomePage />
        );
      case "playlist":
        return currentPlaylistId ? (
          <PlaylistPage playlistId={currentPlaylistId} />
        ) : (
          <HomePage />
        );
      default:
        return <HomePage />;
    }
  };

  return (
    <div className="app-shell">
      <TitleBar />
      <UpdateBanner />
      <div className="app-body">
        <Sidebar />

        <div className="app-main">
          <div className="top-bar">
            <div className="nav-arrows">
              <button
                className="nav-arrow"
                disabled={!history.length}
                onClick={goBack}
                title="Назад"
              >
                <CaretLeft size={18} weight="bold" />
              </button>
              <button className="nav-arrow" disabled title="Вперёд">
                <CaretRight size={18} weight="bold" />
              </button>
            </div>

            <div className="top-bar-spacer" />

            <div className="top-bar-actions">
              <button className="icon-btn" onClick={toggleQueue} title="Очередь">
                <Queue size={19} />
              </button>

              {isLoggedIn ? (
                <button
                  className="user-chip"
                  title="Открыть профиль внутри приложения"
                  onClick={() => {
                    if (currentUser?.id) openArtist(currentUser.id);
                  }}
                >
                  <div className="user-avatar">
                    {currentUser?.avatar_url ? (
                      <img src={currentUser.avatar_url} alt="" />
                    ) : (
                      <User size={16} weight="fill" />
                    )}
                  </div>
                  <span className="user-name">{currentUser?.username ?? "Аккаунт"}</span>
                </button>
              ) : (
                <div style={{ position: "relative" }}>
                  <button
                    className="btn-accent"
                    onClick={() => setLoginMenuOpen((v) => !v)}
                  >
                    Войти
                  </button>
                  {loginMenuPresence.mounted && (
                    <div
                      className={`login-menu ${
                        loginMenuPresence.closing ? "closing" : ""
                      }`}
                    >
                      <button
                        className="login-menu-item"
                        onClick={() => {
                          setLoginMenuOpen(false);
                          window.electronAPI?.openRealLogin();
                        }}
                      >
                        Войти через SoundCloud
                      </button>
                      <button
                        className="login-menu-item"
                        onClick={() => {
                          setLoginMenuOpen(false);
                          window.electronAPI?.openManualLogin();
                        }}
                      >
                        Войти вручную (cookies из браузера)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <OfflineBanner />

          <div className="content-scroll">
            {/* Ключ по типу страницы и её id: при навигации контент
                мягко проступает, а не подменяется щелчком. */}
            <div
              className="page-fade"
              key={`${view}:${currentPlaylistId ?? ""}:${currentArtistId ?? ""}:${currentTrackId ?? ""}`}
            >
              {renderView()}
            </div>
          </div>
        </div>

        {queuePresence.mounted && (
          <div
            className={`queue-panel ${queuePresence.closing ? "closing" : ""}`}
          >
            <div className="queue-panel-inner">
            <div className="queue-header">
              <span>Очередь</span>
              <button className="icon-btn" onClick={toggleQueue}>
                <X size={16} />
              </button>
            </div>
            <div className="queue-list">
              {queue.length === 0 && (
                <div style={{ padding: 16, fontSize: 13, color: "var(--text-secondary)" }}>
                  Очередь пуста
                </div>
              )}
              {queue.map((t, i) => (
                <div
                  key={`${t.id}-${i}`}
                  className={`track-row ${currentTrack?.id === t.id ? "playing" : ""}`}
                  style={{ gridTemplateColumns: "1fr 28px", height: 46 }}
                >
                  <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
                    <span className="track-title" style={{ fontSize: 13 }}>
                      {t.title}
                    </span>
                    <span className="track-artist" style={{ fontSize: 11 }}>
                      {trackArtist(t)}
                    </span>
                  </div>
                  <button
                    className="icon-btn"
                    onClick={() => removeFromQueue(i)}
                    title="Убрать"
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
            </div>
          </div>
        )}

        {lyricsPresence.mounted && (
          <LyricsPanel closing={lyricsPresence.closing} />
        )}
      </div>

      <Player />

      <ToastHost />

      {karaokePresence.mounted && (
        <KaraokeFullscreen closing={karaokePresence.closing} />
      )}
      {settingsOpen && <SettingsModal />}
    </div>
  );
}
