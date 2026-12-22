// Типы данных SoundCloud

export interface SCUser {
  id: number;
  username: string;
  full_name: string;
  avatar_url: string;
  /** Страница автора на SoundCloud. */
  permalink_url?: string;
  permalink?: string;
  urn?: string;
  description?: string | null;
  followers_count?: number;
  /** В v2 API поле называется followings_count, но встречается и following_count. */
  following_count?: number;
  followings_count?: number;
  playlist_count?: number;
  track_count?: number;
  likes_count?: number;
  verified?: boolean;
  city?: string | null;
}

/** Ссылка из профиля SoundCloud (соцсеть, сайт или e-mail). */
export interface SCWebProfile {
  url: string;
  network?: string | null;
  title?: string | null;
  username?: string | null;
}

export interface SCTrack {
  id: number;
  title: string;
  user: SCUser;
  // "track" для треков, "user" для профилей, которые SoundCloud
  // иногда подмешивает в выдачу поиска
  kind?: string;
  /**
   * Политика стриминга: "ALLOW" и "MONETIZE" — обычные треки,
   * "SNIP" — только 30-секундный фрагмент, "BLOCK" — играть нельзя.
   */
  policy?: string;
  streamable?: boolean;
  /**
   * Трек защищён DRM: у SoundCloud для него есть только зашифрованные
   * потоки (ctr — расшифровывает hls.js, cbc/FairPlay — нет). Играем
   * такие как обычные, но скачивание бэкенд для них запрещает.
   */
  drm?: boolean;
  artwork_url: string | null;
  waveform_url: string;
  duration: number; // мс
  genre: string | null;
  tag_list: string;
  label_name: string | null;
  playback_count: number;
  likes_count: number;
  reposts_count: number;
  permalink_url: string;
  stream_url: string;
  downloadable: boolean;
  created_at: string;
  description: string | null;
  // Для отображения
  display_title?: string;
  /**
   * Трек скачан и лежит в папке загрузок — плеер играет его с диска,
   * без сети. Заполняет downloadStore после проверки папки.
   */
  localPath?: string;
  /** Размер локального файла в байтах — только у строк страницы «Скачанные». */
  localSize?: number;
  /**
   * Метаданные правообладателя/дистрибьютора. `artist` — заявленные
   * исполнители строкой, у совместных треков их несколько («A, B & C»).
   * В `user` при этом лежит только загрузивший, поэтому для интерфейса
   * имя автора берётся отсюда (см. lib/trackArtist.ts).
   */
  publisher_metadata?: {
    artist?: string | null;
    album_title?: string | null;
    release_title?: string | null;
  } | null;
}

/** Участник «Смешанных подборок» SoundCloud (/mixed-selections). */
export interface SCSelectionItem {
  id?: number | string;
  kind?: string;
  urn?: string;
  title?: string;
  tracks?: { id: number; policy?: string }[];
}

export interface SCSelection {
  id?: string;
  title?: string;
  kind?: string;
  items?: {
    collection?: SCSelectionItem[];
    next_href?: string | null;
  };
}

export interface SCPlaylist {
  id: number;
  title: string;
  user: SCUser;
  artwork_url: string | null;
  duration: number;
  track_count: number;
  permalink_url: string;
  description: string | null;
  tracks?: SCTrack[];
  created_at: string;
  likes_count?: number;
  reposts_count?: number;
  /** Альбом или EP (SoundCloud хранит их как playlists с is_album = true). */
  is_album?: boolean;
  set_type?: string | null;
}

/** Запись из ленты репостов автора: трек или плейлист. */
export type SCArtistRepost =
  | { kind: "track"; id: number; track: SCTrack }
  | { kind: "playlist"; id: number; playlist: SCPlaylist };

export interface SCLike {
  track: SCTrack;
  created_at: string;
}

export interface SCComment {
  id: number;
  body: string;
  user: SCUser;
  timestamp: number;
  created_at: string;
}

// Типы для внутреннего API
export interface SCAuthToken {
  access_token: string;
  expires_in: number;
  scope: string;
  client_id: string;
}

export interface SCPaginatedResponse<T> {
  collection: T[];
  next_href: string | null;
  query_urn?: string;
}

// Player state
export type RepeatMode = "off" | "all" | "one";
export type PlayerView = "home" | "search" | "library" | "likes" | "playlist" | "artist" | "upload" | "auth";
