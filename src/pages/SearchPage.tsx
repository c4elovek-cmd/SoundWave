import { useEffect, useRef, useState } from "react";
import { MagnifyingGlass, X, MusicNotes } from "../lib/icons";
import { useAppStore } from "../stores/appStore";
import { scApi } from "../lib/soundcloud-api";
import { SCTrack, SCUser, SCPlaylist } from "../types/soundcloud";
import TrackRow from "../components/Track/TrackRow";
import Card from "../components/Track/Card";
import "./Pages.css";
import { errorText } from "../lib/errorText";
import { withViewTransition } from "../lib/viewTransition";
import { useNetworkStore } from "../stores/networkStore";

type Tab = "all" | "tracks" | "artists" | "albums" | "playlists";

const TABS: { id: Tab; label: string }[] = [
  { id: "all", label: "Всё" },
  { id: "tracks", label: "Треки" },
  { id: "artists", label: "Артисты" },
  { id: "albums", label: "Альбомы" },
  { id: "playlists", label: "Плейлисты" },
];

/** Сколько результатов каждой категории показываем в общем режиме. */
const ALL_TRACKS = 5;
const ALL_CARDS = 6;

/**
 * Целая строка запроса — ссылка на SoundCloud?
 *
 * SoundCloud ищет по словам: вставленная ссылка как текст не находится
 * вовсе (total_results: 0). Поэтому ссылку ловим и открываем напрямую
 * через /resolve — трек, автор, плейлист или короткая on.soundcloud.com.
 */
const SOUNDCLOUD_URL =
  /^https?:\/\/(www\.|m\.)?(on\.)?soundcloud\.com\/\S+$/i;

/** На какой вкладке показывать объект по его kind. */
function tabForKind(kind: unknown): Tab | null {
  if (kind === "track") return "tracks";
  if (kind === "user") return "artists";
  if (kind === "playlist") return "playlists";
  return null;
}

export default function SearchPage() {
  // Запрос может прийти с другой страницы — например, с карточек жанров.
  const { isLoggedIn, searchQuery, openArtist, openPlaylist } = useAppStore();
  const [query, setQuery] = useState(searchQuery);
  const [tab, setTab] = useState<Tab>("all");
  const [tracks, setTracks] = useState<SCTrack[]>([]);
  const [artists, setArtists] = useState<SCUser[]>([]);
  const [albums, setAlbums] = useState<SCPlaylist[]>([]);
  const [playlists, setPlaylists] = useState<SCPlaylist[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Подсказка, когда результат открыт по вставленной ссылке. */
  const [linkInfo, setLinkInfo] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<number | null>(null);
  /** Последняя ссылка, по которой вкладка переключалась — чтобы не гонять. */
  const linkTabRef = useRef<string | null>(null);
  /** Номер последнего запроса: ответы устаревших запросов игнорируются. */
  const requestIdRef = useRef(0);
  /** Предыдущая вкладка: её смена запускает поиск сразу, без задержки ввода. */
  const tabRef = useRef<Tab>(tab);

  // Ctrl+F — фокус в поиск
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.code === "KeyF") {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (query.trim().length < 2) {
      tabRef.current = tab;
      requestIdRef.current += 1;
      setTracks([]);
      setArtists([]);
      setAlbums([]);
      setPlaylists([]);
      setLoading(false);
      setError(null);
      setLinkInfo(null);
      return;
    }

    if (tabRef.current !== tab) {
      tabRef.current = tab;
      void runSearch(query.trim(), tab);
      return;
    }

    debounceRef.current = window.setTimeout(() => {
      void runSearch(query.trim(), tab);
    }, 350);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query, tab]);

  // Автоматический повтор поиска при восстановлении сети
  useEffect(() => {
    return useNetworkStore.getState().onReconnect(() => {
      if (query.trim().length >= 2) {
        void runSearch(query.trim(), tab);
      }
    });
  }, [query, tab]);

  const runSearch = async (q: string, activeTab: Tab) => {
    const requestId = ++requestIdRef.current;
    const isCurrent = () => requestId === requestIdRef.current;

    setLoading(true);
    setError(null);
    setLinkInfo(null);

    try {
      // Ссылка на SoundCloud: открываем напрямую, текстовый поиск по ней пуст.
      if (SOUNDCLOUD_URL.test(q)) {
        try {
          const entity = await scApi.resolve(q);
          if (!isCurrent()) return;
          const target = tabForKind(entity.kind);
          if (target) {
            const name =
              (entity.title as string) || (entity.username as string) || "объект";
            setLinkInfo(`Открыли по ссылке: ${name}`);

            // Найденное кладём в свою вкладку, остальные очищаем.
            if (target === "tracks") {
              setTracks([entity as unknown as SCTrack]);
              setArtists([]);
              setAlbums([]);
              setPlaylists([]);
            } else if (target === "artists") {
              setArtists([entity as unknown as SCUser]);
              setTracks([]);
              setAlbums([]);
              setPlaylists([]);
            } else {
              setPlaylists([entity as unknown as SCPlaylist]);
              setTracks([]);
              setArtists([]);
              setAlbums([]);
            }

            // Вкладку переключаем один раз на ссылку: клик по другой вкладке
            // снова запустит поиск, и принудительный возврат бы зациклил.
            if (linkTabRef.current !== q) {
              linkTabRef.current = q;
              setTab(target);
            }
            return;
          }
        } catch {
          if (!isCurrent()) return;
          // Ссылка не открылась — продолжаем искать как по обычному тексту.
        }
      }

      if (activeTab === "all") {
        const [tracksRes, artistsRes, albumsRes, playlistsRes] =
          await Promise.allSettled([
            scApi.searchTracks(q, 20),
            scApi.searchUsers(q, 12),
            scApi.searchAlbums(q, 12),
            scApi.searchPlaylists(q, 12),
          ]);
        if (!isCurrent()) return;

        const allFailed = [tracksRes, artistsRes, albumsRes, playlistsRes].every(
          (result) => result.status === "rejected"
        );
        if (allFailed) {
          setError(
            errorText(
              tracksRes.status === "rejected" ? tracksRes.reason : null,
              "Ошибка поиска"
            )
          );
          return;
        }

        setTracks(
          tracksRes.status === "fulfilled"
            ? ((tracksRes.value as any).collection ?? []).filter(
                (t: any) => t && typeof t.id === "number" && t.title
              )
            : []
        );
        setArtists(
          artistsRes.status === "fulfilled"
            ? ((artistsRes.value as any).collection ?? [])
            : []
        );
        setAlbums(
          albumsRes.status === "fulfilled"
            ? ((albumsRes.value as any).collection ?? []).map(
                (i: any) => i.playlist ?? i
              )
            : []
        );
        setPlaylists(
          playlistsRes.status === "fulfilled"
            ? ((playlistsRes.value as any).collection ?? []).map(
                (i: any) => i.playlist ?? i
              )
            : []
        );
      } else if (activeTab === "tracks") {
        const res = await scApi.searchTracks(q, 40);
        if (!isCurrent()) return;
        // В результатах SoundCloud иногда попадаются объекты без user
        // (и без id) — такие строки рендерить нельзя
        setTracks(
          ((res as any).collection ?? []).filter(
            (t: any) => t && typeof t.id === "number" && t.title
          )
        );
      } else if (activeTab === "artists") {
        const res = await scApi.searchUsers(q, 24);
        if (!isCurrent()) return;
        setArtists((res as any).collection ?? []);
      } else if (activeTab === "albums") {
        const res = await scApi.searchAlbums(q, 24);
        if (!isCurrent()) return;
        setAlbums(
          ((res as any).collection ?? [])
            .map((i: any) => i.playlist ?? i)
            .filter(Boolean)
        );
      } else {
        const res = await scApi.searchPlaylists(q, 24);
        if (!isCurrent()) return;
        setPlaylists(
          ((res as any).collection ?? [])
            .map((i: any) => i.playlist ?? i)
            .filter(Boolean)
        );
      }
    } catch (e) {
      if (isCurrent()) setError(errorText(e, "Ошибка поиска"));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  const selectTab = (next: Tab) => {
    if (next === tab) return;
    withViewTransition(() => {
      if (query.trim().length >= 2) {
        setLoading(true);
        setError(null);
        setLinkInfo(null);
      }
      setTab(next);
    }, "tab");
  };

  const hasAllResults =
    tracks.length > 0 ||
    artists.length > 0 ||
    albums.length > 0 ||
    playlists.length > 0;

  const previewTracks = tracks.slice(0, ALL_TRACKS);
  const previewArtists = artists.slice(0, ALL_CARDS);
  const previewAlbums = albums.slice(0, ALL_CARDS);
  const previewPlaylists = playlists.slice(0, ALL_CARDS);

  const playlistSubtitle = (p: SCPlaylist) => {
    const parts = [p.user?.username];
    if (p.track_count) parts.push(`${p.track_count} треков`);
    return parts.filter(Boolean).join(" · ");
  };

  return (
    <div className="page">
      <div className="page-header">
        <div className="page-title">Поиск</div>
        <div className="page-subtitle">
          Треки, артисты, альбомы и плейлисты SoundCloud
        </div>
      </div>

      <div className="search-input-wrap">
        <MagnifyingGlass size={18} style={{ color: "var(--text-secondary)" }} />
        <input
          ref={inputRef}
          className="search-input"
          placeholder="Что хочешь послушать?"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
        {query && (
          <button
            onClick={() => setQuery("")}
            style={{ display: "flex", color: "var(--text-secondary)" }}
          >
            <X size={16} />
          </button>
        )}
      </div>

      <div className="search-tabs">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`search-tab ${tab === t.id ? "active" : ""}`}
            onClick={() => selectTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="tab-panel">
      {linkInfo && (
        <div className="search-link-hint">
          <MusicNotes size={14} /> {linkInfo}
        </div>
      )}

      {loading && (
        <div>
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="skeleton skeleton-row" />
          ))}
        </div>
      )}

      {error && !loading && (
        <div className="empty-state">
          <div className="empty-icon">
            <MagnifyingGlass size={30} />
          </div>
          <div className="empty-title">{error}</div>
          {!isLoggedIn && (
            <div className="empty-text">
              Войди в аккаунт в настройках, чтобы искать музыку.
            </div>
          )}
        </div>
      )}

      {!loading && !error && query.trim().length < 2 && (
        <div className="empty-state">
          <div className="empty-icon">
            <MagnifyingGlass size={30} />
          </div>
          <div className="empty-title">Начни вводить запрос</div>
          <div className="empty-text">
            Ищи треки, артистов, альбомы и плейлисты. Минимум 2 символа.
          </div>
        </div>
      )}

      {!loading && !error && query.trim().length >= 2 && tab === "all" && (
        <>
          {!hasAllResults ? (
            <NoResults query={query} />
          ) : (
            <>
              {previewTracks.length > 0 && (
                <section className="search-section">
                  <div className="section-header">
                    <h2 className="section-title">Треки</h2>
                    {tracks.length > ALL_TRACKS && (
                      <button
                        className="section-more"
                        onClick={() => selectTab("tracks")}
                      >
                        Все
                      </button>
                    )}
                  </div>
                  <div className="track-list">
                    {previewTracks.map((track, i) => (
                      <TrackRow
                        key={track.id}
                        track={track}
                        index={i}
                        queue={previewTracks}
                      />
                    ))}
                  </div>
                </section>
              )}

              {previewArtists.length > 0 && (
                <section className="search-section">
                  <div className="section-header">
                    <h2 className="section-title">Артисты</h2>
                    {artists.length > ALL_CARDS && (
                      <button
                        className="section-more"
                        onClick={() => selectTab("artists")}
                      >
                        Все
                      </button>
                    )}
                  </div>
                  <div className="card-grid">
                    {previewArtists.map((a) => (
                      <Card
                        key={a.id}
                        title={a.username}
                        subtitle={`${a.track_count ?? 0} треков · ${a.followers_count ?? 0} подписчиков`}
                        artwork={a.avatar_url}
                        round
                        onClick={() => openArtist(a.id)}
                      />
                    ))}
                  </div>
                </section>
              )}

              {previewAlbums.length > 0 && (
                <section className="search-section">
                  <div className="section-header">
                    <h2 className="section-title">Альбомы</h2>
                    {albums.length > ALL_CARDS && (
                      <button
                        className="section-more"
                        onClick={() => selectTab("albums")}
                      >
                        Все
                      </button>
                    )}
                  </div>
                  <div className="card-grid">
                    {previewAlbums.map((album) => (
                      <Card
                        key={album.id}
                        title={album.title}
                        subtitle={playlistSubtitle(album)}
                        artwork={album.artwork_url}
                        onClick={() => openPlaylist(album.id)}
                      />
                    ))}
                  </div>
                </section>
              )}

              {previewPlaylists.length > 0 && (
                <section className="search-section">
                  <div className="section-header">
                    <h2 className="section-title">Плейлисты</h2>
                    {playlists.length > ALL_CARDS && (
                      <button
                        className="section-more"
                        onClick={() => selectTab("playlists")}
                      >
                        Все
                      </button>
                    )}
                  </div>
                  <div className="card-grid">
                    {previewPlaylists.map((p) => (
                      <Card
                        key={p.id}
                        title={p.title}
                        subtitle={playlistSubtitle(p)}
                        artwork={p.artwork_url}
                        onClick={() => openPlaylist(p.id)}
                      />
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </>
      )}

      {!loading && !error && query.trim().length >= 2 && tab === "tracks" && (
        <>
          {tracks.length === 0 ? (
            <NoResults query={query} />
          ) : (
            <>
              <div className="track-list-header">
                <span>#</span>
                <span>Трек</span>
                <span>Жанр</span>
                <span>Статистика</span>
                <span className="right">Время</span>
                <span />
                <span />
              </div>
              {tracks.map((track, i) => (
                <TrackRow key={track.id} track={track} index={i} queue={tracks} />
              ))}
            </>
          )}
        </>
      )}

      {!loading && !error && tab === "artists" && (
        <>
          {artists.length === 0 ? (
            <NoResults query={query} />
          ) : (
            <div className="card-grid">
              {artists.map((a) => (
                <Card
                  key={a.id}
                  title={a.username}
                  subtitle={`${a.track_count ?? 0} треков · ${a.followers_count ?? 0} подписчиков`}
                  artwork={a.avatar_url}
                  round
                  onClick={() => openArtist(a.id)}
                />
              ))}
            </div>
          )}
        </>
      )}

      {!loading && !error && tab === "albums" && (
        <>
          {albums.length === 0 ? (
            <NoResults query={query} />
          ) : (
            <div className="card-grid">
              {albums.map((album) => (
                <Card
                  key={album.id}
                  title={album.title}
                  subtitle={playlistSubtitle(album)}
                  artwork={album.artwork_url}
                  onClick={() => openPlaylist(album.id)}
                />
              ))}
            </div>
          )}
        </>
      )}

      {!loading && !error && tab === "playlists" && (
        <>
          {playlists.length === 0 ? (
            <NoResults query={query} />
          ) : (
            <div className="card-grid">
              {playlists.map((p) => (
                <Card
                  key={p.id}
                  title={p.title}
                  subtitle={playlistSubtitle(p)}
                  artwork={p.artwork_url}
                  onClick={() => openPlaylist(p.id)}
                />
              ))}
            </div>
          )}
        </>
      )}
      </div>
    </div>
  );
}

function NoResults({ query }: { query: string }) {
  return (
    <div className="empty-state">
      <div className="empty-icon">
        <MusicNotes size={30} />
      </div>
      <div className="empty-title">Ничего не нашлось</div>
      <div className="empty-text">По запросу «{query}» пусто. Попробуй другое название.</div>
    </div>
  );
}
