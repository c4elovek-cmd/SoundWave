import { create } from "zustand";
import { SCUser, SCTrack, SCPlaylist } from "../types/soundcloud";
import {
  CustomTheme,
  applyTheme,
  loadCustomThemes,
  saveCustomThemes,
  themeBase,
  themeDataId,
} from "../lib/themes";
import { logAction } from "../lib/actionLog";
import { withViewTransition } from "../lib/viewTransition";

export type Theme = string;
export type View = "home" | "wave" | "search" | "library" | "likes" | "uploads" | "playlist" | "downloads" | "artist" | "track";

interface AppState {
  // Тема
  theme: Theme;
  customThemes: CustomTheme[];
  setTheme: (t: Theme) => void;
  saveCustomTheme: (theme: CustomTheme) => void;
  deleteCustomTheme: (id: string) => void;

  // Текущий вид
  view: View;
  setView: (v: View) => void;

  // Параметры навигации
  currentPlaylistId: number | null;
  currentArtistId: number | null;
  // Открытый трек или автор — страницы внутри приложения
  currentTrackId: number | null;
  openTrack: (id: number) => void;
  openArtist: (id: number) => void;
  openPlaylist: (id: number) => void;
  // История переходов — для кнопки «Назад»
  history: { view: View; trackId: number | null; artistId: number | null; playlistId?: number | null }[];
  goBack: () => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;

  // Авторизация
  isLoggedIn: boolean;
  currentUser: SCUser | null;
  setLoggedIn: (v: boolean, user?: SCUser) => void;

  // Данные библиотеки
  likedTracks: SCTrack[];
  uploadedTracks: SCTrack[];
  playlists: SCPlaylist[];
  setLikedTracks: (t: SCTrack[]) => void;
  /** Лайки текущей сессии, которых ещё нет в ответе API. */
  pendingLikes: SCTrack[];
  setUploadedTracks: (t: SCTrack[]) => void;
  setPlaylists: (p: SCPlaylist[]) => void;
  /** Лайк или снятие лайка трека. */
  toggleLike: (track: SCTrack) => Promise<void>;
  likeError: string | null;
  clearLikeError: () => void;

  // Sidebar collapsed
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
  setSidebarCollapsed: (value: boolean) => void;

  // Панель настроек
  settingsOpen: boolean;
  openSettings: () => void;
  closeSettings: () => void;

  // Queue panel
  queueVisible: boolean;
  toggleQueue: () => void;

  // Панель текста песни
  lyricsVisible: boolean;
  toggleLyrics: () => void;
  closeLyrics: () => void;

  // Караоке на весь экран
  karaokeFullscreen: boolean;
  openKaraokeFullscreen: () => void;
  closeKaraokeFullscreen: () => void;
  toggleKaraokeFullscreen: () => void;

  // Версия приложения и оболочка (Rust или Electron) — для надписи в тайтбаре
  appVersion: string;
  runtime: string;
  setAppInfo: (version: string, runtime: string) => void;
}

const LIKED_CACHE_KEY = "sw-liked-tracks-cache";

/** Кэш лайков для офлайн-режима: «Мне нравится» работает без сети. */
function loadCachedLikedTracks(): SCTrack[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(LIKED_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (track): track is SCTrack =>
        Boolean(
          track &&
            typeof track.id === "number" &&
            typeof track.title === "string" &&
            track.user &&
            typeof track.user.id === "number"
        )
    );
  } catch {
    return [];
  }
}

function saveCachedLikedTracks(tracks: SCTrack[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(LIKED_CACHE_KEY, JSON.stringify(tracks.slice(0, 500)));
  } catch {
    /* localStorage может быть недоступен или переполнен — не критично */
  }
}

export const useAppStore = create<AppState>((set, get) => ({
  theme: "dark",
  customThemes: loadCustomThemes(),

  setTheme: (theme) => {
    logAction("theme", { theme });
    applyTheme(theme, get().customThemes);
    window.electronAPI?.setTheme(theme, themeBase(theme, get().customThemes));
    set({ theme });
  },

  saveCustomTheme: (theme) => {
    const themes = get().customThemes;
    const exists = themes.some((item) => item.id === theme.id);
    const next = exists
      ? themes.map((item) => (item.id === theme.id ? theme : item))
      : [...themes, theme];

    saveCustomThemes(next);
    set({ customThemes: next });
    get().setTheme(themeDataId(theme));
  },

  deleteCustomTheme: (id) => {
    const next = get().customThemes.filter((theme) => theme.id !== id);
    saveCustomThemes(next);
    set({ customThemes: next });

    if (get().theme === `custom:${id}`) {
      get().setTheme("dark");
    }
  },

  view: "home",
  setView: (view) => {
    logAction("view", { view });
    withViewTransition(() =>
      set({ view, currentPlaylistId: null, currentArtistId: null })
    );
  },

  currentPlaylistId: null,
  currentArtistId: null,
  currentTrackId: null,
  history: [],
  openTrack: (id) =>
    withViewTransition(() =>
      set((s) => ({
        view: "track",
        currentTrackId: id,
        currentArtistId: null,
        history: [
          ...s.history,
          { view: s.view, trackId: s.currentTrackId, artistId: s.currentArtistId },
        ],
      }))
    ),
  openArtist: (id) =>
    withViewTransition(() =>
      set((s) => ({
        view: "artist",
        currentArtistId: id,
        currentTrackId: null,
        history: [
          ...s.history,
          { view: s.view, trackId: s.currentTrackId, artistId: s.currentArtistId },
        ],
      }))
    ),
  openPlaylist: (id) =>
    withViewTransition(() =>
      set((s) => ({
        view: "playlist",
        currentPlaylistId: id,
        currentTrackId: null,
        currentArtistId: null,
        history: [
          ...s.history,
          {
            view: s.view,
            trackId: s.currentTrackId,
            artistId: s.currentArtistId,
            playlistId: s.currentPlaylistId,
          },
        ],
      }))
    ),
  goBack: () => {
    const state = get();
    if (state.history.length === 0) return;
    withViewTransition(() =>
      set((s) => {
        const last = s.history[s.history.length - 1];
        if (!last) return s;
        return {
          view: last.view,
          currentTrackId: last.trackId,
          currentArtistId: last.artistId,
          currentPlaylistId: last.playlistId ?? null,
          history: s.history.slice(0, -1),
        };
      })
    );
  },
  searchQuery: "",
  setSearchQuery: (searchQuery) => set({ searchQuery }),

  isLoggedIn: false,
  currentUser: null,
  setLoggedIn: (isLoggedIn, currentUser) => {
    if (!isLoggedIn) saveCachedLikedTracks([]);
    set(
      isLoggedIn
        ? { isLoggedIn, currentUser }
        : {
            isLoggedIn: false,
            currentUser: null,
            // Данные прошлого аккаунта не должны оставаться в интерфейсе.
            likedTracks: [],
            pendingLikes: [],
            uploadedTracks: [],
            playlists: [],
            likeError: null,
          }
    );
  },

  likedTracks: loadCachedLikedTracks(),
  pendingLikes: [],
  uploadedTracks: [],
  playlists: [],
  setLikedTracks: (likedTracks) =>
    set((s) => {
      // Лайк, сделанный только что, в ответе API ещё не появился —
      // сохраняем его, иначе он пропадёт из «Мне нравится».
      const known = new Set(likedTracks.map((x) => x.id));
      const pending = s.pendingLikes.filter((x) => !known.has(x.id));
      const next = [...pending, ...likedTracks];
      saveCachedLikedTracks(next);
      return { likedTracks: next, pendingLikes: pending };
    }),
  setUploadedTracks: (uploadedTracks) => set({ uploadedTracks }),
  setPlaylists: (playlists) => set({ playlists }),

  likeError: null,
  clearLikeError: () => set({ likeError: null }),

  toggleLike: async (track) => {
    const state = get();
    const liked = state.likedTracks.some((item) => item.id === track.id);

    logAction("like", { id: track.id, title: track.title, liked: !liked });

    let res: Awaited<ReturnType<NonNullable<Window["electronAPI"]>["toggleLike"]>> | undefined;
    try {
      res = await window.electronAPI?.toggleLike(track.id, !liked);
    } catch (error) {
      set({
        likeError: error instanceof Error ? error.message : "Не удалось изменить лайк",
      });
      return;
    }

    if (!res?.ok) {
      set({ likeError: res?.error ?? "Не удалось изменить лайк" });
      return;
    }
    // Функциональное обновление от актуального состояния: параллельные
    // лайки разных треков не должны затирать друг друга.
    set((prev) => ({
      likeError: null,
      likedTracks: liked
        ? prev.likedTracks.filter((item) => item.id !== track.id)
        : prev.likedTracks.some((item) => item.id === track.id)
          ? prev.likedTracks
          : [track, ...prev.likedTracks],
      // Лайк ещё не появится в ответе API — запоминаем его отдельно.
      pendingLikes: liked
        ? prev.pendingLikes.filter((item) => item.id !== track.id)
        : prev.pendingLikes.some((item) => item.id === track.id)
          ? prev.pendingLikes
          : [track, ...prev.pendingLikes],
    }));
    saveCachedLikedTracks(get().likedTracks);
  },

  sidebarCollapsed: false,
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),

  settingsOpen: false,
  openSettings: () => set({ settingsOpen: true }),
  closeSettings: () => set({ settingsOpen: false }),

  queueVisible: false,
  // Очередь и текст занимают одно и то же место справа,
  // поэтому открытие одной панели закрывает другую.
  toggleQueue: () => set((s) => ({ queueVisible: !s.queueVisible, lyricsVisible: false })),

  lyricsVisible: false,
  toggleLyrics: () => set((s) => ({ lyricsVisible: !s.lyricsVisible, queueVisible: false })),
  closeLyrics: () => set({ lyricsVisible: false }),

  karaokeFullscreen: false,
  openKaraokeFullscreen: () => set({ karaokeFullscreen: true }),
  closeKaraokeFullscreen: () => set({ karaokeFullscreen: false }),
  toggleKaraokeFullscreen: () =>
    set((s) => ({ karaokeFullscreen: !s.karaokeFullscreen })),

  appVersion: "",
  runtime: "",
  setAppInfo: (appVersion, runtime) => set({ appVersion, runtime }),
}));
