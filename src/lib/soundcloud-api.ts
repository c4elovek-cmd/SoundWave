/**
 * SoundCloud API wrapper (внутренний API веб-версии)
 *
 * Официального API у SoundCloud нет, поэтому используем внутреннее API
 * веб-клиента (api-v2.soundcloud.com).
 *
 * Запросы уходят в main-процесс: оттуда нет CORS-ограничений, и там можно
 * передать заголовок Cookie — в renderer браузер такой заголовок вырезает.
 * Авторизация — cookie сессии, полученные после входа в окне входа.
 */

const API_V2 = "https://api-v2.soundcloud.com";

let scCookies: string | null = null;

export function setAuthCookies(cookies: string) {
  scCookies = cookies;
}

export function getAuthCookies(): string | null {
  return scCookies;
}

// ID текущего пользователя: нужен для приватных коллекций
let currentUserId: number | null = null;

/** Сброс кэша ID при выходе/смене аккаунта. */
export function resetCurrentUserId() {
  currentUserId = null;
}

/**
 * Запрос к внутреннему API SoundCloud через main-процесс.
 * Путь может быть относительным ("/search") или абсолютным (next_href).
 */
async function apiRequest<T>(
  path: string,
  params: Record<string, string | number> = {}
): Promise<T> {
  if (!window.electronAPI?.scRequest) {
    throw new Error("API SoundCloud доступно только в десктопном приложении");
  }

  return window.electronAPI.scRequest(path, params) as Promise<T>;
}

/**
 * ID пользователя, под которым мы вошли.
 * В api-v2 приватные коллекции лежат по пути /users/{id}/..., а не /me/...
 */
async function myId(): Promise<number> {
  if (currentUserId) return currentUserId;
  const me = await apiRequest<import("../types/soundcloud").SCUser>("/me");
  currentUserId = me.id;
  return me.id;
}

/**
 * Загружает коллекцию SoundCloud постранично через next_href.
 * Нужна для альбомов, плейлистов и репостов автора.
 */
async function fetchAllPages<T>(
  path: string,
  params: Record<string, string | number>,
  max: number,
  mapItem: (item: any) => T | null
): Promise<T[]> {
  const result: T[] = [];
  const seen = new Set<number>();
  let page: any = await apiRequest<any>(path, params);
  let pages = 0;

  while (page && pages < 30 && result.length < max) {
    pages += 1;
    const items = (page.collection ?? []) as any[];
    let added = 0;

    for (const item of items) {
      const value = mapItem(item);
      if (!value) continue;
      const id = (value as any).id;
      if (typeof id === "number") {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      result.push(value);
      added += 1;
      if (result.length >= max) break;
    }

    if (items.length === 0 || added === 0) break;
    const next: string | null = page.next_href ?? null;
    if (!next) break;
    page = await apiRequest<any>(next);
  }

  return result;
}

function mapStationTracks(res: any): import("../types/soundcloud").SCTrack[] {
  return (res?.collection ?? [])
    .map((item: any) => item?.track ?? item)
    .filter(
      (t: any) =>
        t &&
        typeof t.id === "number" &&
        typeof t.title === "string" &&
        t.user
    );
}

// ———————————————————————————————————————————————
// Endpoints
// ———————————————————————————————————————————————

export const scApi = {
  // Профиль текущего пользователя
  async getMe(): Promise<import("../types/soundcloud").SCUser> {
    return apiRequest("/me");
  },

  // Треки текущего пользователя (загрузки)
  async getMyTracks(
    userId?: number,
    limit = 50
  ): Promise<import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCTrack>> {
    const id = userId ?? (await myId());
    return apiRequest(`/users/${id}/tracks`, { limit });
  },

  // Лайкнутые треки
  async getMyLikes(
    userId?: number,
    limit = 50
  ): Promise<import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCTrack>> {
    const id = userId ?? (await myId());
    return apiRequest(`/users/${id}/likes`, { limit });
  },

  // Плейлисты текущего пользователя
  async getMyPlaylists(
    userId?: number,
    limit = 50
  ): Promise<import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCPlaylist>> {
    const id = userId ?? (await myId());
    return apiRequest(`/users/${id}/playlists`, { limit });
  },

  // Подписки (артисты)
  async getMyFollowings(
    userId?: number,
    limit = 50
  ): Promise<import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCUser>> {
    const id = userId ?? (await myId());
    return apiRequest(`/users/${id}/followings`, { limit });
  },

  // Треки пользователя
  // Автор по id
  async getUser(userId: number): Promise<import("../types/soundcloud").SCUser> {
    return apiRequest(`/users/${userId}`);
  },

  async getUserTracks(userId: number, limit = 50): Promise<import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCTrack>> {
    return apiRequest(`/users/${userId}/tracks`, { limit });
  },

  // Плейлист по ID
  async getPlaylist(id: number): Promise<import("../types/soundcloud").SCPlaylist> {
    return apiRequest(`/playlists/${id}`);
  },

  // Трек по ID
  async getTrack(id: number): Promise<import("../types/soundcloud").SCTrack> {
    return apiRequest(`/tracks/${id}`);
  },

  // Похожие треки — основа «Моей волны»
  async getRelated(
    trackId: number,
    limit = 20
  ): Promise<import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCTrack>> {
    const res = await apiRequest<any>(`/tracks/${trackId}/related`, { limit });
    const collection = (res?.collection ?? [])
      .map((item: any) => item?.track ?? item)
      .filter((t: any) => t && typeof t.id === "number" && t.title && t.user);
    return { collection, next_href: res?.next_href ?? null };
  },

  /**
   * Все треки пользователя: SoundCloud отдаёт коллекцию постранично через
   * next_href (в ответе бывает и пустой «хвост» без новых треков).
   * Используется на странице автора, чтобы не терять записи после первых 50.
   */
  async getAllUserTracks(
    userId: number,
    options: { max?: number; pageSize?: number } = {}
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const max = options.max ?? 1000;
    const pageSize = options.pageSize ?? 100;
    const result: import("../types/soundcloud").SCTrack[] = [];
    const seen = new Set<number>();

    let page: import("../types/soundcloud").SCPaginatedResponse<any> | null =
      await this.getUserTracks(userId, pageSize);
    let pages = 0;

    while (page && pages < 50 && result.length < max) {
      pages += 1;
      const items = (page.collection ?? []) as any[];
      let added = 0;

      for (const item of items) {
        const track = item?.track ?? item;
        if (!track || typeof track.id !== "number" || seen.has(track.id)) continue;
        seen.add(track.id);
        result.push(track as import("../types/soundcloud").SCTrack);
        added += 1;
        if (result.length >= max) break;
      }

      // Пустая страница или страница без новых треков — дальше только хвост.
      if (items.length === 0 || added === 0) break;

      const next: string | null = page.next_href ?? null;
      if (!next) break;
      const nextPage = await this.loadNext<any>(next);
      page = nextPage as import("../types/soundcloud").SCPaginatedResponse<any>;
    }

    return result;
  },

  // Ссылки из профиля автора: соцсети, сайт, e-mail.
  async getUserWebProfiles(
    userId: number
  ): Promise<import("../types/soundcloud").SCWebProfile[]> {
    const res = await apiRequest<any>(
      `/users/soundcloud:users:${userId}/web-profiles`
    );
    return (Array.isArray(res) ? res : [])
      .filter((p: any) => p && typeof p.url === "string" && p.url.trim())
      .map((p: any) => ({
        url: String(p.url).trim(),
        network: p.network ?? null,
        title: p.title ?? null,
        username: p.username ?? null,
      }));
  },

  // ID авторов, на которых подписан текущий пользователь.
  async getMyFollowingIds(): Promise<number[]> {
    const id = await myId();
    const result: number[] = [];
    const seen = new Set<number>();
    let path: string | null = `/users/${id}/followings/ids`;
    let pages = 0;

    while (path && pages < 20) {
      pages += 1;
      const res: any = await apiRequest<any>(
        path,
        pages === 1 ? { limit: 500 } : {}
      );
      const items = (res?.collection ?? []) as any[];
      let added = 0;
      for (const item of items) {
        const value = typeof item === "number" ? item : item?.id;
        if (typeof value === "number" && !seen.has(value)) {
          seen.add(value);
          result.push(value);
          added += 1;
        }
      }
      if (items.length === 0 || added === 0) break;
      const next: string | null = res?.next_href ?? null;
      if (!next) break;
      path = next;
    }

    return result;
  },

  // Подписаться / отписаться от автора (PUT/DELETE /me/followings/{id}).
  async followUser(userId: number, follow: boolean): Promise<boolean> {
    if (!window.electronAPI?.scWrite) {
      throw new Error("Подписка доступна только в десктопном приложении");
    }
    await window.electronAPI.scWrite(
      follow ? "PUT" : "DELETE",
      `/me/followings/${userId}`,
      {}
    );
    return follow;
  },

  // Альбомы и EP автора (SoundCloud хранит их как playlists с is_album = true).
  async getUserAlbums(
    userId: number,
    limit = 100
  ): Promise<import("../types/soundcloud").SCPlaylist[]> {
    return fetchAllPages(
      `/users/${userId}/albums`,
      { limit: 100 },
      limit,
      (item) => {
        const playlist = item?.playlist ?? item;
        return playlist &&
          typeof playlist.id === "number" &&
          typeof playlist.title === "string"
          ? (playlist as import("../types/soundcloud").SCPlaylist)
          : null;
      }
    );
  },

  // Плейлисты автора без альбомов и EP.
  async getUserPlaylistsWithoutAlbums(
    userId: number,
    limit = 100
  ): Promise<import("../types/soundcloud").SCPlaylist[]> {
    return fetchAllPages(
      `/users/${userId}/playlists_without_albums`,
      { limit: 100 },
      limit,
      (item) => {
        const playlist = item?.playlist ?? item;
        return playlist &&
          typeof playlist.id === "number" &&
          typeof playlist.title === "string"
          ? (playlist as import("../types/soundcloud").SCPlaylist)
          : null;
      }
    );
  },

  // Репосты автора: треки и плейлисты из ленты /stream/users/{id}/reposts.
  async getUserReposts(
    userId: number,
    limit = 200
  ): Promise<import("../types/soundcloud").SCArtistRepost[]> {
    return fetchAllPages(
      `/stream/users/${userId}/reposts`,
      { limit: 100 },
      limit,
      (item): import("../types/soundcloud").SCArtistRepost | null => {
        const track = item?.track;
        if (
          track &&
          typeof track.id === "number" &&
          typeof track.title === "string" &&
          track.user
        ) {
          return { kind: "track", id: track.id, track };
        }
        const playlist = item?.playlist;
        if (
          playlist &&
          typeof playlist.id === "number" &&
          typeof playlist.title === "string"
        ) {
          return { kind: "playlist", id: playlist.id, playlist };
        }
        return null;
      }
    );
  },

  // Популярные треки автора (для подборок и «Моей волны»)
  async getUserTopTracks(
    userId: number,
    limit = 10
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>(`/users/${userId}/toptracks`, { limit });
    return (res?.collection ?? []).filter(
      (t: any) => t && typeof t.id === "number" && t.title && t.user
    );
  },

  // Похожие исполнители (SoundCloud Related Artists)
  async getRelatedArtists(
    userId: number,
    limit = 10
  ): Promise<import("../types/soundcloud").SCUser[]> {
    const res = await apiRequest<any>(`/users/${userId}/relatedartists`, {
      limit,
    });
    return (res?.collection ?? []).filter(
      (u: any) => u && typeof u.id === "number" && u.username
    );
  },

  // История прослушиваний аккаунта на SoundCloud (последние треки).
  async getPlayHistory(
    limit = 100
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>("/me/play-history/tracks", { limit });
    return (res?.collection ?? [])
      .map((item: any) => item?.track ?? item)
      .filter((t: any) => t && typeof t.id === "number" && t.title);
  },

  // «Daily Drops»: персональные новинки дня от SoundCloud.
  async getNewForYou(): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>("/me/new-for-you");
    return (res?.tracks ?? []).filter(
      (t: any) => t && typeof t.id === "number" && t.title
    );
  },

  // «Смешанные подборки» главной: ваши миксы, Daily Drops, Weekly Wave,
  // «More of what you like» и другие персональные selection-ы.
  async getMixedSelections(): Promise<import("../types/soundcloud").SCSelection[]> {
    const res = await apiRequest<any>("/mixed-selections");
    return Array.isArray(res?.collection) ? res.collection : [];
  },

  /**
   * Треки по списку id одним запросом (SoundCloud принимает не больше 50 id).
   * Возвращает полные объекты треков, порядок ответа не гарантируется.
   */
  async getTracksByIds(
    ids: number[]
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const unique = [...new Set(ids.filter((id) => Number.isFinite(id)))];
    const result: import("../types/soundcloud").SCTrack[] = [];
    const seen = new Set<number>();

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const res = await apiRequest<any>("/tracks", { ids: chunk.join(",") });
      const items = Array.isArray(res)
        ? res
        : Array.isArray(res?.collection)
          ? res.collection
          : [];

      for (const track of items) {
        if (!track || typeof track.id !== "number" || seen.has(track.id)) continue;
        seen.add(track.id);
        result.push(track);
      }
    }

    return result;
  },

  // Радио SoundCloud от трека: до 50 похожих треков за один запрос.
  async getTrackStation(
    trackId: number
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>(`/stations/soundcloud:track-stations:${trackId}/tracks`);
    return mapStationTracks(res);
  },

  // Радио SoundCloud от исполнителя: артист и похожие на него.
  async getArtistStation(
    userId: number
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>(`/stations/soundcloud:artist-stations:${userId}/tracks`);
    return mapStationTracks(res);
  },

  // Лента подписок: новые треки и репосты авторов, на которых подписан.
  async getFollowingFeed(
    limit = 60
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>("/stream", {
      limit,
      promoted_playlist: "true",
    });
    const result: import("../types/soundcloud").SCTrack[] = [];

    for (const activity of res?.collection ?? []) {
      const track = activity?.track ?? activity?.track_data;
      if (track && typeof track === "object" && typeof track.id === "number") {
        result.push(track);
      }
    }

    return result;
  },

  // Прямая ссылка на аудиофайл трека
  async getStreamUrl(trackId: number): Promise<{ url: string; protocol: string }> {
    if (!window.electronAPI?.resolveStream) {
      throw new Error("Воспроизведение доступно только в десктопном приложении");
    }
    return window.electronAPI.resolveStream(trackId) as Promise<{
      url: string;
      protocol: string;
    }>;
  },

  // Открыть ссылку SoundCloud (трек/автор/плейлист) — /resolve
  //
  // Понимает и короткие ссылки on.soundcloud.com. Нужен, когда в поиск
  // вставили URL: текстовый поиск SoundCloud по ссылке ничего не находит.
  async resolve(url: string): Promise<{
    kind?: string;
    id?: number;
    title?: string;
    username?: string;
    [key: string]: unknown;
  }> {
    return apiRequest("/resolve", { url });
  },

  // Поиск
  async search(
    query: string,
    type: "tracks" | "users" | "playlists" = "tracks",
    limit = 30
  ): Promise<import("../types/soundcloud").SCPaginatedResponse<any>> {
    return apiRequest("/search", { q: query, type, limit });
  },

  // Поиск треков
  //
  // SoundCloud подмешивает в выдачу `type=tracks` профили пользователей
  // (`kind=user`): у них нет ни `title`, ни `user`, и рендер на них падал
  // с «Cannot read properties of undefined (reading 'username')» —
  // React размонтировал всё дерево, и окно становилось чёрным.
  // /search/tracks: старый /search?type=tracks теперь подмешивает
  // плейлисты и профили, поэтому идём в типизированный endpoint.
  async searchTracks(query: string, limit = 30) {
    const res = (await apiRequest<any>("/search/tracks", {
      q: query,
      limit,
    })) as import("../types/soundcloud").SCPaginatedResponse<any>;
    const collection = (res.collection ?? []).filter(
      (t: any) =>
        t &&
        (t.kind === undefined || t.kind === "track") &&
        typeof t.id === "number" &&
        t.title &&
        t.user
    );
    return { ...res, collection } as typeof res;
  },

  // Поиск пользователей
  async searchUsers(query: string, limit = 20) {
    const res = await apiRequest<any>("/search/users", { q: query, limit });
    return {
      ...res,
      collection: (res?.collection ?? []).filter(
        (u: any) => u && typeof u.id === "number" && typeof u.username === "string"
      ),
    } as import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCUser>;
  },

  // Поиск плейлистов (без альбомов и EP — для них отдельный поиск).
  async searchPlaylists(query: string, limit = 20) {
    const res = await apiRequest<any>("/search/playlists", { q: query, limit });
    const collection = (res?.collection ?? [])
      .map((i: any) => i?.playlist ?? i)
      .filter(
        (p: any) =>
          p &&
          typeof p.id === "number" &&
          typeof p.title === "string" &&
          p.is_album !== true &&
          p.set_type !== "album" &&
          p.set_type !== "ep"
      );
    return {
      ...res,
      collection,
    } as import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCPlaylist>;
  },

  // Поиск альбомов и EP.
  async searchAlbums(query: string, limit = 20) {
    const res = await apiRequest<any>("/search/albums", { q: query, limit });
    const collection = (res?.collection ?? [])
      .map((i: any) => i?.playlist ?? i)
      .filter(
        (p: any) =>
          p &&
          typeof p.id === "number" &&
          typeof p.title === "string"
      );
    return {
      ...res,
      collection,
    } as import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCPlaylist>;
  },

  /**
   * Свежие треки по запросу: /search/tracks с фильтром по дате загрузки.
   * SoundCloud поддерживает filter.created_at = last_day/last_week/last_month/last_year.
   */
  async searchFreshTracks(
    query: string,
    createdAt: "last_day" | "last_week" | "last_month" | "last_year" = "last_week",
    limit = 25
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>("/search/tracks", {
      q: query,
      limit,
      "filter.created_at": createdAt,
      sort: "hotness",
    });
    return (res?.collection ?? []).filter(
      (t: any) =>
        t &&
        (t.kind === undefined || t.kind === "track") &&
        typeof t.id === "number" &&
        t.title &&
        t.user
    );
  },

  // Свежие треки по тегу (страница тега SoundCloud, /recent-tracks/:tag).
  async getRecentTracksByTag(
    tag: string,
    limit = 25
  ): Promise<import("../types/soundcloud").SCTrack[]> {
    const res = await apiRequest<any>(`/recent-tracks/${encodeURIComponent(tag)}`, { limit });
    return (res?.collection ?? []).filter(
      (t: any) =>
        t &&
        (t.kind === undefined || t.kind === "track") &&
        typeof t.id === "number" &&
        t.title &&
        t.user
    );
  },

  // Загрузить следующую страницу
  async loadNext<T>(nextHref: string): Promise<import("../types/soundcloud").SCPaginatedResponse<T>> {
    return apiRequest(nextHref);
  },

  // Трендовые/популярные треки (для главной)
  async getTrending(limit = 20): Promise<import("../types/soundcloud").SCPaginatedResponse<import("../types/soundcloud").SCTrack>> {
    const res = await apiRequest<any>("/charts", {
      kind: "trending",
      genre: "soundcloud:genres:all-music",
      limit,
    });

    // charts отдаёт элементы вида { track: {...} }
    const collection = (res?.collection ?? []).map((item: any) => item.track ?? item).filter(Boolean);

    return {
      collection,
      next_href: res?.next_href ?? null,
    };
  },
};

// Утилиты

export function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

// Заглушки изображений
export function getArtwork(track: { artwork_url: string | null }): string {
  if (track.artwork_url) {
    return track.artwork_url.replace("-large", "-t300x300");
  }
  return "";
}
