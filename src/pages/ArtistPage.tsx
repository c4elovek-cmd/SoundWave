import { useEffect, useState } from "react";
import { MusicNotes, ArrowSquareOut } from "../lib/icons";
import { scApi } from "../lib/soundcloud-api";
import { errorText } from "../lib/errorText";
import { useAppStore } from "../stores/appStore";
import { logAction } from "../lib/actionLog";
import { SCTrack, SCUser, SCPlaylist, SCArtistRepost } from "../types/soundcloud";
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
 * Секции: всё, популярные треки, треки, альбомы, плейлисты и репосты.
 */
export default function ArtistPage({ artistId }: { artistId: number }) {
  const [section, setSection] = useState<Section>("all");
  const [artist, setArtist] = useState<SCUser | null>(null);
  const [tracks, setTracks] = useState<SCTrack[]>([]);
  const [popular, setPopular] = useState<SCTrack[]>([]);
  const [albums, setAlbums] = useState<SCPlaylist[]>([]);
  const [playlists, setPlaylists] = useState<SCPlaylist[]>([]);
  const [reposts, setReposts] = useState<SCArtistRepost[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const openPlaylist = useAppStore((s) => s.openPlaylist);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setSection("all");
    setArtist(null);
    setTracks([]);
    setPopular([]);
    setAlbums([]);
    setPlaylists([]);
    setReposts([]);

    Promise.allSettled([
      scApi.getUser(artistId),
      scApi.getAllUserTracks(artistId, { max: 1000, pageSize: 100 }),
      scApi.getUserTopTracks(artistId, 50),
      scApi.getUserAlbums(artistId, 100),
      scApi.getUserPlaylistsWithoutAlbums(artistId, 100),
      scApi.getUserReposts(artistId, 200),
    ]).then(
      ([profileRes, tracksRes, popularRes, albumsRes, playlistsRes, repostsRes]) => {
        if (!alive) return;

        if (profileRes.status === "fulfilled") setArtist(profileRes.value);
        setTracks(tracksRes.status === "fulfilled" ? tracksRes.value : []);
        setPopular(popularRes.status === "fulfilled" ? popularRes.value : []);
        setAlbums(albumsRes.status === "fulfilled" ? albumsRes.value : []);
        setPlaylists(
          playlistsRes.status === "fulfilled" ? playlistsRes.value : []
        );
        setReposts(repostsRes.status === "fulfilled" ? repostsRes.value : []);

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

  const avatar = artist?.avatar_url
    ? artist.avatar_url.replace("-large", "-t300x300")
    : "";

  const repostTracks = reposts
    .filter((item): item is Extract<SCArtistRepost, { kind: "track" }> => item.kind === "track")
    .map((item) => item.track);
  const repostPlaylists = reposts
    .filter((item): item is Extract<SCArtistRepost, { kind: "playlist" }> => item.kind === "playlist")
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
      .filter((item): item is Extract<SCArtistRepost, { kind: "track" }> => item.kind === "track")
      .map((item) => item.track);
    const playlistItems = list
      .filter((item): item is Extract<SCArtistRepost, { kind: "playlist" }> => item.kind === "playlist")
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

  const sectionHeader = (
    title: string,
    count: number,
    preview: number,
    target: Section
  ) => (
    <div className="section-header">
      <h2 className="section-title">{title}</h2>
      {count > preview && (
        <button className="section-more" onClick={() => setSection(target)}>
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

          <div className="detail-stats">
            {artist?.followers_count != null && (
              <span>Подписчиков: {artist.followers_count}</span>
            )}
            {artist?.track_count != null && (
              <span>Треков: {artist.track_count}</span>
            )}
          </div>

          {artist?.permalink_url && (
            <button
              className="btn-ghost"
              onClick={() => {
                const url = artist.permalink_url as string;
                logAction("open_external", { url });
                void window.electronAPI?.openExternal?.(url);
              }}
              title="Открыть на SoundCloud"
            >
              <ArrowSquareOut size={16} />
              SoundCloud
            </button>
          )}
        </div>
      </div>

      <div className="search-tabs detail-tabs">
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            className={`search-tab ${section === item.id ? "active" : ""}`}
            onClick={() => setSection(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error ? (
        <div className="empty-state">{error}</div>
      ) : loading ? (
        <div className="empty-state">Загружаем треки…</div>
      ) : section === "all" ? (
        !hasAny ? (
          emptyBlock("У автора пока нет треков, альбомов, плейлистов и репостов")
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
                {sectionHeader("Альбомы", albums.length, PREVIEW_CARDS, "albums")}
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
                {sectionHeader("Треки", tracks.length, PREVIEW_TRACKS, "tracks")}
                {renderTracks(tracks.slice(0, PREVIEW_TRACKS))}
              </section>
            )}

            {reposts.length > 0 && (
              <section className="search-section">
                {sectionHeader("Репосты", reposts.length, PREVIEW_TRACKS, "reposts")}
                {repostTracks.length > 0 && renderTracks(repostTracks.slice(0, PREVIEW_TRACKS))}
                {repostPlaylists.length > 0 &&
                  renderPlaylistCards(repostPlaylists.slice(0, PREVIEW_CARDS))}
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
  );
}
