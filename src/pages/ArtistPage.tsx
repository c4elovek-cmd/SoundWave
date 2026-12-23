import { useEffect, useRef, useState } from "react";
import { usePresence } from "../lib/usePresence";
import { withViewTransition } from "../lib/viewTransition";
import {
  MusicNotes,
  ArrowSquareOut,
  ArrowsClockwise,
  Check,
  Ellipsis,
  Envelope,
  Globe,
  LinkSimple,
  Share,
  SpinnerGap,
  User,
  UserPlus,
  Waveform,
} from "../lib/icons";
import { scApi, formatNumber } from "../lib/soundcloud-api";
import { errorText } from "../lib/errorText";
import { useAppStore } from "../stores/appStore";
import { usePlayerStore } from "../stores/playerStore";
import { useSettingsStore } from "../stores/settingsStore";
import { showToast } from "../stores/toastStore";
import { logAction } from "../lib/actionLog";
import { isPlayableTrack } from "../lib/wave";
import {
  SCTrack,
  SCUser,
  SCPlaylist,
  SCArtistRepost,
  SCWebProfile,
} from "../types/soundcloud";
import TrackRow from "../components/Track/TrackRow";
import Card from "../components/Track/Card";
import "./Pages.css";

type Section = "all" | "popular" | "tracks" | "albums" | "playlists" | "reposts";

const SECTIONS: { id: Section; label: string }[] = [
  { id: "all", label: "Всё" },
  { id: "popular", label: "Популярные треки" },
  { id: "tracks", label: "Треки" },
  { id: "albums", label: "Альбомы" },
  { id: "playlists", label: "Плейлисты" },
  { id: "reposts", label: "Репосты" },
];

const PREVIEW_TRACKS = 5;
const PREVIEW_CARDS = 6;

/**
 * Страница автора — как на SoundCloud, но в нашем оформлении.
 *
 * Открывается кликом по имени автора или по аватару в плеере.
 * Показывает кнопки радио/подписки/поделиться, статистику, описание,
 * ссылки профиля, похожих исполнителей и секции: всё, популярные треки,
 * треки, альбомы, плейлисты и репосты.
 */
export default function ArtistPage({ artistId }: { artistId: number }) {
  const { isLoggedIn, currentUser, openArtist, openPlaylist } = useAppStore();

  const [section, setSection] = useState<Section>("all");
  const [artist, setArtist] = useState<SCUser | null>(null);
  const [tracks, setTracks] = useState<SCTrack[]>([]);
  const [popular, setPopular] = useState<SCTrack[]>([]);
  const [albums, setAlbums] = useState<SCPlaylist[]>([]);
  const [playlists, setPlaylists] = useState<SCPlaylist[]>([]);
  const [reposts, setReposts] = useState<SCArtistRepost[]>([]);
  const [webProfiles, setWebProfiles] = useState<SCWebProfile[]>([]);
  const [relatedArtists, setRelatedArtists] = useState<SCUser[]>([]);
  const [followingIds, setFollowingIds] = useState<Set<number>>(new Set());
  const [followBusy, setFollowBusy] = useState<Set<number>>(new Set());
  const [relatedLoading, setRelatedLoading] = useState(false);
  const [stationLoading, setStationLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const morePresence = usePresence(moreOpen, 180);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setMoreOpen(false);
    setSection("all");
    setArtist(null);
    setTracks([]);
    setPopular([]);
    setAlbums([]);
    setPlaylists([]);
    setReposts([]);
    setWebProfiles([]);
    setRelatedArtists([]);

    Promise.allSettled([
      scApi.getUser(artistId),
      scApi.getAllUserTracks(artistId, { max: 1000, pageSize: 100 }),
      scApi.getUserTopTracks(artistId, 50),
      scApi.getUserAlbums(artistId, 100),
      scApi.getUserPlaylistsWithoutAlbums(artistId, 100),
      scApi.getUserReposts(artistId, 200),
      scApi.getUserWebProfiles(artistId),
      scApi.getRelatedArtists(artistId, 20),
    ]).then(
      ([
        profileRes,
        tracksRes,
        popularRes,
        albumsRes,
        playlistsRes,
        repostsRes,
        profilesRes,
        relatedRes,
      ]) => {
        if (!alive) return;

        if (profileRes.status === "fulfilled") setArtist(profileRes.value);
        setTracks(tracksRes.status === "fulfilled" ? tracksRes.value : []);
        setPopular(popularRes.status === "fulfilled" ? popularRes.value : []);
        setAlbums(albumsRes.status === "fulfilled" ? albumsRes.value : []);
        setPlaylists(
          playlistsRes.status === "fulfilled" ? playlistsRes.value : []
        );
        setReposts(repostsRes.status === "fulfilled" ? repostsRes.value : []);
        setWebProfiles(
          profilesRes.status === "fulfilled" ? profilesRes.value : []
        );
        setRelatedArtists(
          relatedRes.status === "fulfilled" ? relatedRes.value : []
        );

        const musicResults = [
          tracksRes,
          popularRes,
          albumsRes,
          playlistsRes,
          repostsRes,
        ];
        if (musicResults.every((result) => result.status === "rejected")) {
          setError(
            errorText(
              tracksRes.status === "rejected" ? tracksRes.reason : null,
              "Не удалось загрузить треки автора"
            )
          );
        }
        setLoading(false);
      }
    );

    return () => {
      alive = false;
    };
  }, [artistId]);

  // Список подписок — чтобы правильно показывать кнопки «Подписаться» /
  // «Вы подписаны» у автора и похожих исполнителей.
  useEffect(() => {
    let alive = true;
    if (!isLoggedIn) {
      setFollowingIds(new Set());
      return;
    }

    scApi
      .getMyFollowingIds()
      .then((ids) => {
        if (alive) setFollowingIds(new Set(ids));
      })
      .catch(() => {
        if (alive) setFollowingIds(new Set());
      });

    return () => {
      alive = false;
    };
  }, [isLoggedIn, artistId]);

  const avatar = artist?.avatar_url
    ? artist.avatar_url.replace("-large", "-t300x300")
    : "";
  const artistLink =
    artist?.permalink_url ||
    (artist?.permalink ? `https://soundcloud.com/${artist.permalink}` : "");

  const refreshRelated = async () => {
    if (relatedLoading) return;
    setRelatedLoading(true);
    try {
      const list = await scApi.getRelatedArtists(artistId, 20);
      setRelatedArtists(list);
    } catch (e) {
      showToast({
        title: "Не удалось обновить похожих исполнителей",
        message: errorText(e, ""),
        kind: "error",
      });
    } finally {
      setRelatedLoading(false);
    }
  };

  const playStation = async () => {
    if (!artist || stationLoading) return;
    setStationLoading(true);
    try {
      const station = await scApi.getArtistStation(artist.id);
      const excludeDrm = useSettingsStore.getState().excludeDrmTracks;
      const list = station
        .filter(isPlayableTrack)
        .filter((track) => !excludeDrm || !track.drm);

      if (list.length === 0) {
        showToast({
          title: "Радио не найдено",
          message: "У этого автора пока нет доступных треков для станции",
        });
        return;
      }

      logAction("artist.station", { id: artist.id });
      const player = usePlayerStore.getState();
      player.setRefill(null);
      player.play(list[0], list, 0);
      showToast({
        title: "Радио включено",
        message: artist.username,
        kind: "success",
      });
    } catch (e) {
      showToast({
        title: "Не удалось включить радио",
        message: errorText(e, ""),
        kind: "error",
      });
    } finally {
      setStationLoading(false);
    }
  };

  const toggleFollow = async (user: SCUser) => {
    if (!isLoggedIn) {
      showToast({
        title: "Войди в SoundCloud",
        message: "Чтобы подписываться на авторов",
      });
      return;
    }
    if (followBusy.has(user.id)) return;

    const willFollow = !followingIds.has(user.id);
    setFollowBusy((prev) => new Set(prev).add(user.id));

    try {
      await scApi.followUser(user.id, willFollow);
      setFollowingIds((prev) => {
        const next = new Set(prev);
        if (willFollow) next.add(user.id);
        else next.delete(user.id);
        return next;
      });

      const delta = willFollow ? 1 : -1;
      if (user.id === artistId) {
        setArtist((prev) =>
          prev
            ? {
                ...prev,
                followers_count: Math.max(
                  0,
                  (prev.followers_count ?? 0) + delta
                ),
              }
            : prev
        );
      }
      setRelatedArtists((prev) =>
        prev.map((item) =>
          item.id === user.id
            ? {
                ...item,
                followers_count: Math.max(
                  0,
                  (item.followers_count ?? 0) + delta
                ),
              }
            : item
        )
      );
      showToast({
        title: willFollow
          ? `Подписка: ${user.username}`
          : `Отписка: ${user.username}`,
        kind: "success",
      });
    } catch (e) {
      showToast({
        title: "Не удалось изменить подписку",
        message: errorText(e, ""),
        kind: "error",
      });
    } finally {
      setFollowBusy((prev) => {
        const next = new Set(prev);
        next.delete(user.id);
        return next;
      });
    }
  };

  const copyArtistLink = async () => {
    if (!artistLink) return;
    try {
      await navigator.clipboard.writeText(artistLink);
      logAction("artist.share", { id: artistId });
      showToast({ title: "Ссылка скопирована", kind: "success" });
    } catch {
      showToast({ title: "Не удалось скопировать ссылку", kind: "error" });
    }
  };

  const openSoundCloud = () => {
    if (!artistLink) return;
    logAction("open_external", { url: artistLink });
    void window.electronAPI?.openExternal?.(artistLink);
  };

  const openProfile = (profile: SCWebProfile) => {
    if (/^https?:\/\//i.test(profile.url)) {
      logAction("open_external", { url: profile.url });
      void window.electronAPI?.openExternal?.(profile.url);
      return;
    }
    void navigator.clipboard
      .writeText(profile.url)
      .then(() => showToast({ title: "Контакты скопированы", kind: "success" }))
      .catch(() => undefined);
  };

  const profileLabel = (profile: SCWebProfile) => {
    const title = String(profile.title ?? "").trim();
    if (title) return title;
    if (profile.url.includes("@") && !profile.url.startsWith("http")) {
      return profile.url;
    }
    return String(profile.username ?? profile.network ?? profile.url).trim();
  };

  const repostTracks = reposts
    .filter(
      (item): item is Extract<SCArtistRepost, { kind: "track" }> =>
        item.kind === "track"
    )
    .map((item) => item.track);
  const repostPlaylists = reposts
    .filter(
      (item): item is Extract<SCArtistRepost, { kind: "playlist" }> =>
        item.kind === "playlist"
    )
    .map((item) => item.playlist);

  const playlistSubtitle = (playlist: SCPlaylist) => {
    const parts = [playlist.user?.username];
    if (playlist.track_count) parts.push(`${playlist.track_count} треков`);
    return parts.filter(Boolean).join(" · ");
  };

  const renderTracks = (list: SCTrack[]) => (
    <div className="track-list">
      {list.map((track, i) => (
        <TrackRow key={track.id} track={track} index={i} queue={list} />
      ))}
    </div>
  );

  const renderPlaylistCards = (list: SCPlaylist[]) => (
    <div className="card-grid">
      {list.map((playlist) => (
        <Card
          key={playlist.id}
          title={playlist.title}
          subtitle={playlistSubtitle(playlist)}
          artwork={playlist.artwork_url}
          onClick={() => openPlaylist(playlist.id)}
        />
      ))}
    </div>
  );

  const renderReposts = (list: SCArtistRepost[]) => {
    const trackItems = list
      .filter(
        (item): item is Extract<SCArtistRepost, { kind: "track" }> =>
          item.kind === "track"
      )
      .map((item) => item.track);
    const playlistItems = list
      .filter(
        (item): item is Extract<SCArtistRepost, { kind: "playlist" }> =>
          item.kind === "playlist"
      )
      .map((item) => item.playlist);

    return (
      <>
        {trackItems.length > 0 && renderTracks(trackItems)}
        {playlistItems.length > 0 && (
          <>
            {trackItems.length > 0 && (
              <h3 className="detail-subsection">Плейлисты</h3>
            )}
            {renderPlaylistCards(playlistItems)}
          </>
        )}
      </>
    );
  };

  const selectSection = (next: Section) => {
    if (next === section) return;
    withViewTransition(() => setSection(next), "tab");
  };

  const sectionHeader = (
    title: string,
    count: number,
    preview: number,
    target: Section
  ) => (
    <div className="section-header">
      <h2 className="section-title">{title}</h2>
      {count > preview && (
        <button className="section-more" onClick={() => selectSection(target)}>
          Все
        </button>
      )}
    </div>
  );

  const emptyBlock = (text: string) => (
    <div className="empty-state detail-empty">
      <div className="empty-icon">
        <MusicNotes size={26} />
      </div>
      <div className="empty-text">{text}</div>
    </div>
  );

  const hasAny =
    tracks.length > 0 ||
    popular.length > 0 ||
    albums.length > 0 ||
    playlists.length > 0 ||
    reposts.length > 0;

  const isOwnPage = Boolean(currentUser && currentUser.id === artistId);
  const isFollowing = followingIds.has(artistId);

  return (
    <div className="detail-page">
      <div className="detail-head">
        <div className="detail-art round">
          {avatar ? <img src={avatar} alt="" /> : <MusicNotes size={40} />}
        </div>

        <div className="detail-info">
          <span className="detail-kind">Автор</span>
          <h1 className="detail-title">{artist?.username ?? "Автор"}</h1>
          {artist?.full_name && (
            <span className="detail-subtitle">{artist.full_name}</span>
          )}

          {artist && (
            <div className="artist-actions">
              <button
                className="btn-ghost artist-action"
                onClick={() => void playStation()}
                disabled={stationLoading}
                title="Включить радио этого автора"
              >
                {stationLoading ? (
                  <SpinnerGap size={17} />
                ) : (
                  <Waveform size={17} />
                )}
                Радио
              </button>

              {!isOwnPage && (
                <button
                  className={`btn-ghost artist-action ${isFollowing ? "active" : ""}`}
                  onClick={() => void toggleFollow(artist)}
                  disabled={followBusy.has(artist.id)}
                  title={isFollowing ? "Отписаться" : "Подписаться"}
                >
                  {isFollowing ? (
                    <Check size={17} />
                  ) : (
                    <UserPlus size={17} />
                  )}
                  {isFollowing ? "Вы подписаны" : "Подписаться"}
                </button>
              )}

              <button
                className="btn-ghost artist-action"
                onClick={() => void copyArtistLink()}
                title="Скопировать ссылку на автора"
              >
                <Share size={17} />
                Поделиться
              </button>

              <div className="artist-more" ref={moreRef}>
                <button
                  type="button"
                  className="btn-ghost artist-action artist-more-btn"
                  title="Ещё"
                  aria-label="Ещё"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((value) => !value)}
                >
                  <Ellipsis size={18} />
                </button>
                {morePresence.mounted && (
                  <div
                    className={`artist-more-menu ${
                      morePresence.closing ? "closing" : ""
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        openSoundCloud();
                      }}
                    >
                      <ArrowSquareOut size={15} />
                      Открыть на SoundCloud
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        void copyArtistLink();
                      }}
                    >
                      <LinkSimple size={15} />
                      Скопировать ссылку
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {artist && (
            <div className="artist-stats">
              <div className="artist-stat">
                <span className="artist-stat-label">Подписчики</span>
                <span className="artist-stat-value">
                  {formatNumber(artist.followers_count ?? 0)}
                </span>
              </div>
              <div className="artist-stat">
                <span className="artist-stat-label">Подписки</span>
                <span className="artist-stat-value">
                  {formatNumber(
                    artist.followings_count ?? artist.following_count ?? 0
                  )}
                </span>
              </div>
              <div className="artist-stat">
                <span className="artist-stat-label">Треки</span>
                <span className="artist-stat-value">
                  {formatNumber(artist.track_count ?? 0)}
                </span>
              </div>
            </div>
          )}

          {artist?.description?.trim() && (
            <p className="artist-bio">{artist.description}</p>
          )}

          {webProfiles.length > 0 && (
            <div className="artist-links">
              {webProfiles.map((profile, index) => {
                const isUrl = /^https?:\/\//i.test(profile.url);
                const Icon = isUrl ? Globe : Envelope;
                return (
                  <button
                    key={`${profile.url}-${index}`}
                    type="button"
                    className="artist-link"
                    onClick={() => openProfile(profile)}
                    title={isUrl ? profile.url : "Скопировать"}
                  >
                    <Icon size={15} />
                    <span>{profileLabel(profile)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {error ? (
        <div className="empty-state">{error}</div>
      ) : loading ? (
        <div className="empty-state">Загружаем треки…</div>
      ) : (
        <div
          className={`artist-layout ${
            relatedArtists.length > 0 ? "has-side" : ""
          }`}
        >
          <div className="artist-main">
            <div className="search-tabs detail-tabs">
              {SECTIONS.map((item) => (
                <button
                  key={item.id}
                  className={`search-tab ${section === item.id ? "active" : ""}`}
                  onClick={() => selectSection(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="tab-panel">
            {section === "all" ? (
              !hasAny ? (
                emptyBlock(
                  "У автора пока нет треков, альбомов, плейлистов и репостов"
                )
              ) : (
                <>
                  {popular.length > 0 && (
                    <section className="search-section">
                      {sectionHeader(
                        "Популярные треки",
                        popular.length,
                        PREVIEW_TRACKS,
                        "popular"
                      )}
                      {renderTracks(popular.slice(0, PREVIEW_TRACKS))}
                    </section>
                  )}

                  {albums.length > 0 && (
                    <section className="search-section">
                      {sectionHeader(
                        "Альбомы",
                        albums.length,
                        PREVIEW_CARDS,
                        "albums"
                      )}
                      {renderPlaylistCards(albums.slice(0, PREVIEW_CARDS))}
                    </section>
                  )}

                  {playlists.length > 0 && (
                    <section className="search-section">
                      {sectionHeader(
                        "Плейлисты",
                        playlists.length,
                        PREVIEW_CARDS,
                        "playlists"
                      )}
                      {renderPlaylistCards(playlists.slice(0, PREVIEW_CARDS))}
                    </section>
                  )}

                  {tracks.length > 0 && (
                    <section className="search-section">
                      {sectionHeader(
                        "Треки",
                        tracks.length,
                        PREVIEW_TRACKS,
                        "tracks"
                      )}
                      {renderTracks(tracks.slice(0, PREVIEW_TRACKS))}
                    </section>
                  )}

                  {reposts.length > 0 && (
                    <section className="search-section">
                      {sectionHeader(
                        "Репосты",
                        reposts.length,
                        PREVIEW_TRACKS,
                        "reposts"
                      )}
                      {repostTracks.length > 0 &&
                        renderTracks(repostTracks.slice(0, PREVIEW_TRACKS))}
                      {repostPlaylists.length > 0 &&
                        renderPlaylistCards(
                          repostPlaylists.slice(0, PREVIEW_CARDS)
                        )}
                    </section>
                  )}
                </>
              )
            ) : section === "popular" ? (
              popular.length > 0 ? (
                renderTracks(popular)
              ) : (
                emptyBlock("Популярных треков пока нет")
              )
            ) : section === "tracks" ? (
              tracks.length > 0 ? (
                renderTracks(tracks)
              ) : (
                emptyBlock("У автора нет треков")
              )
            ) : section === "albums" ? (
              albums.length > 0 ? (
                renderPlaylistCards(albums)
              ) : (
                emptyBlock("У автора нет альбомов")
              )
            ) : section === "playlists" ? (
              playlists.length > 0 ? (
                renderPlaylistCards(playlists)
              ) : (
                emptyBlock("У автора нет плейлистов")
              )
            ) : reposts.length > 0 ? (
              renderReposts(reposts)
            ) : (
              emptyBlock("У автора нет репостов")
            )}
            </div>
          </div>

          {relatedArtists.length > 0 && (
            <aside className="artist-side">
              <div className="artist-side-head">
                <h2>Похожие исполнители</h2>
                <button
                  type="button"
                  className="artist-refresh"
                  onClick={() => void refreshRelated()}
                  disabled={relatedLoading}
                  title="Обновить"
                >
                  <ArrowsClockwise
                    size={14}
                    className={relatedLoading ? "spin" : ""}
                  />
                  Обновить
                </button>
              </div>

              <div className="related-list">
                {relatedArtists.slice(0, 8).map((user) => {
                  const relatedAvatar = user.avatar_url
                    ? user.avatar_url.replace("-large", "-t120x120")
                    : "";
                  const followed = followingIds.has(user.id);
                  const busy = followBusy.has(user.id);

                  return (
                    <div className="related-row" key={user.id}>
                      <button
                        type="button"
                        className="related-user"
                        onClick={() => openArtist(user.id)}
                        title={`Открыть ${user.username}`}
                      >
                        <span className="related-avatar">
                          {relatedAvatar ? (
                            <img src={relatedAvatar} alt="" loading="lazy" />
                          ) : (
                            <MusicNotes size={18} />
                          )}
                        </span>
                        <span className="related-info">
                          <span className="related-name">{user.username}</span>
                          <span className="related-meta">
                            <span>
                              <User size={11} />
                              {formatNumber(user.followers_count ?? 0)}
                            </span>
                            <span>
                              <Waveform size={11} />
                              {formatNumber(user.track_count ?? 0)}
                            </span>
                          </span>
                        </span>
                      </button>

                      {currentUser?.id !== user.id && (
                        <button
                          type="button"
                          className={`artist-follow-btn ${followed ? "active" : ""}`}
                          onClick={() => void toggleFollow(user)}
                          disabled={busy}
                          title={followed ? "Отписаться" : "Подписаться"}
                        >
                          {busy ? (
                            <SpinnerGap size={13} />
                          ) : followed ? (
                            "Вы подписаны"
                          ) : (
                            "Подписаться"
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
