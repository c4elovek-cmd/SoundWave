/**
 * Движок «Моей волны» — бесконечного потока рекомендаций.
 *
 * Официального API рекомендаций у SoundCloud нет, поэтому волна собирается
 * из внутреннего API веб-клиента:
 *   • /mixed-selections и /me/new-for-you — персональные подборки SoundCloud
 *     (Your Mix, Daily Drops, Weekly Wave, «More of what you like»);
 *   • /stations/.../tracks — радио SoundCloud от трека и исполнителя;
 *   • /tracks/{id}/related — похожие треки;
 *   • /stream и /users/{id}/toptracks — подписки и любимые артисты;
 *   • /search/tracks и /recent-tracks/:tag — свежие треки по вкусам;
 *   • /charts — общие тренды и запасной источник для пустого аккаунта;
 *   • /me/play-history/tracks — недавно прослушанное на SoundCloud.
 *
 * Каждый источник даёт треки со своим весом (зависит от режима волны),
 * дальше идёт взвешенная случайная выборка с ограничением на артиста.
 * Поэтому два запуска волны подряд не повторяются, а один артист не
 * заполняет всю очередь.
 */

import { SCSelection, SCTrack, SCUser } from "../types/soundcloud";
import { scApi } from "./soundcloud-api";

export type WaveMode = "familiar" | "mixed" | "fresh";

export const WAVE_MODES: { id: WaveMode; label: string; hint: string }[] = [
  { id: "familiar", label: "Знакомое", hint: "Больше похожего на лайки" },
  { id: "mixed", label: "Всё вместе", hint: "Любимое и новое вперемешку" },
  { id: "fresh", label: "Новое", hint: "Больше незнакомых артистов" },
];

export interface WaveSeed {
  likes: SCTrack[];
  followings: SCUser[];
  /** Недавно прослушанные на SoundCloud треки (история аккаунта), новые сверху. */
  history: SCTrack[];
}

export interface CollectOptions {
  seed: WaveSeed;
  mode: WaveMode;
  /** id треков, которые нельзя предлагать: уже играли или дизлайкнули */
  exclude: Set<number>;
  /** артисты, которых пользователь дизлайкнул несколько раз */
  blockedArtists?: Set<number>;
  limit?: number;
}

interface Candidate {
  track: SCTrack;
  weight: number;
}

interface WeightSet {
  /** вес треков из /me/new-for-you */
  newForYou: number;
  /** вес треков из персональных подборок /mixed-selections */
  mix: number;
  /** сколько радио-якорей брать из лайков и истории */
  trackStationAnchors: { likes: number; history: number };
  /** вес треков из радио от трека */
  trackStation: number;
  /** сколько якорей брать для /tracks/{id}/related */
  relatedAnchors: number;
  related: number;
  /** сколько радио от исполнителя запускать */
  artistStations: number;
  artistStation: number;
  /** искать похожих артистов через relatedartists (для режима «Новое») */
  freshArtistStations: boolean;
  /** сколько любимых артистов брать для их популярных треков */
  favouriteArtists: number;
  favourite: number;
  /** лента подписок */
  followingFeed: boolean;
  following: number;
  /** сколько свежих поисковых запросов делать */
  freshQueries: number;
  /** добавить один запрос по свежим трекам тега */
  recentTag: boolean;
  fresh: number;
  /** общие тренды */
  trending: number;
  /** максимум треков одного артиста в одной порции */
  maxPerArtist: number;
}

const WEIGHTS: Record<WaveMode, WeightSet> = {
  familiar: {
    newForYou: 1.8,
    mix: 2.8,
    trackStationAnchors: { likes: 2, history: 1 },
    trackStation: 3.0,
    relatedAnchors: 2,
    related: 2.4,
    artistStations: 2,
    artistStation: 2.6,
    freshArtistStations: false,
    favouriteArtists: 2,
    favourite: 2.4,
    followingFeed: true,
    following: 2.2,
    freshQueries: 0,
    recentTag: false,
    fresh: 1.0,
    trending: 0.4,
    maxPerArtist: 2,
  },
  mixed: {
    newForYou: 2.8,
    mix: 3.0,
    trackStationAnchors: { likes: 1, history: 2 },
    trackStation: 2.5,
    relatedAnchors: 1,
    related: 1.8,
    artistStations: 2,
    artistStation: 2.2,
    freshArtistStations: false,
    favouriteArtists: 1,
    favourite: 1.8,
    followingFeed: true,
    following: 1.8,
    freshQueries: 2,
    recentTag: false,
    fresh: 2.0,
    trending: 1.2,
    maxPerArtist: 2,
  },
  fresh: {
    newForYou: 3.4,
    mix: 2.0,
    trackStationAnchors: { likes: 0, history: 2 },
    trackStation: 1.8,
    relatedAnchors: 0,
    related: 0,
    artistStations: 1,
    artistStation: 1.6,
    freshArtistStations: true,
    favouriteArtists: 0,
    favourite: 0,
    followingFeed: false,
    following: 0,
    freshQueries: 3,
    recentTag: true,
    fresh: 3.0,
    trending: 2.0,
    maxPerArtist: 2,
  },
};

/**
 * Трек годится в волну: есть id, название, автор и SoundCloud разрешает
 * его воспроизведение.
 *
 * Важно: `policy` бывает "ALLOW" и "MONETIZE" — оба варианта нормально
 * играются (MONETIZE стоит почти на всех треках). Неиграбельные — только
 * "SNIP" (30-секундный фрагмент) и "BLOCK".
 */
export function isPlayableTrack(value: unknown): value is SCTrack {
  const track = value as SCTrack | null | undefined;
  const policy = String(track?.policy ?? "").toUpperCase();

  return Boolean(
    track &&
      typeof track.id === "number" &&
      typeof track.title === "string" &&
      track.title.length > 0 &&
      track.user &&
      typeof track.user.id === "number" &&
      (track.kind === undefined || track.kind === "track") &&
      policy !== "BLOCK" &&
      policy !== "SNIP" &&
      track.streamable !== false
  );
}

/** Лайки приходят как { track: ... }, иногда как сам трек. */
export function normalizeLikes(items: unknown[]): SCTrack[] {
  return (items ?? [])
    .map((item) => {
      const entry = item as { track?: SCTrack } | SCTrack | null;
      return entry && "track" in entry && entry.track ? entry.track : (entry as SCTrack);
    })
    .filter(isPlayableTrack);
}

function uniqueTracks(tracks: SCTrack[]): SCTrack[] {
  const seen = new Set<number>();
  return tracks.filter((track) => {
    if (!track || seen.has(track.id)) return false;
    seen.add(track.id);
    return true;
  });
}

function pickRandom<T>(items: T[], count: number): T[] {
  if (count <= 0) return [];
  if (items.length <= count) return [...items];

  const copy = [...items];
  const result: T[] = [];

  while (result.length < count && copy.length > 0) {
    result.push(copy.splice(Math.floor(Math.random() * copy.length), 1)[0]);
  }

  return result;
}

function pickRandomExcluding<T extends { id: number }>(
  items: T[],
  count: number,
  excluded: Set<number>
): T[] {
  return pickRandom(
    items.filter((item) => !excluded.has(item.id)),
    count
  );
}

function topArtists(tracks: SCTrack[], count: number): SCUser[] {
  const counter = new Map<number, { user: SCUser; likes: number }>();

  for (const track of tracks) {
    if (!isPlayableTrack(track)) continue;
    const prev = counter.get(track.user.id);
    if (prev) prev.likes += 1;
    else counter.set(track.user.id, { user: track.user, likes: 1 });
  }

  return [...counter.values()]
    .sort((a, b) => b.likes - a.likes)
    .slice(0, count)
    .map((item) => item.user);
}

const TAG_STOP_WORDS = new Set([
  "music",
  "audio",
  "sound",
  "song",
  "songs",
  "track",
  "tracks",
  "artist",
  "official",
  "new",
  "hot",
  "top",
]);

/**
 * Вкусовые теги из жанров и tag_list лайков/истории.
 * В SoundCloud поле genre часто пустое или содержит год, а теги в tag_list
 * бывают через пробел, запятую или в кавычках — разбираем все варианты.
 */
function tasteTags(tracks: SCTrack[], count: number): string[] {
  const counter = new Map<string, number>();

  const add = (raw: unknown) => {
    const text = String(raw ?? "").trim().toLowerCase();
    if (text.length < 2 || text.length > 32) return;
    if (/^\d+$/.test(text)) return;
    if (/^[\d\s.,\-_/]+$/.test(text)) return;
    if (TAG_STOP_WORDS.has(text)) return;
    counter.set(text, (counter.get(text) ?? 0) + 1);
  };

  for (const track of tracks) {
    if (!isPlayableTrack(track)) continue;
    add(track.genre);
    const raw = String(track.tag_list ?? "");
    const tokens = raw.match(/"([^"]{2,32})"|'([^']{2,32})'|[^\s,]+/g) ?? [];
    for (const token of tokens) {
      add(token.replace(/^["']|["']$/g, "").replace(/^#/, ""));
    }
  }

  return [...counter.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([tag]) => tag);
}

/** Взвешенная выборка без повторов. */
function weightedSample(
  pool: Map<number, Candidate>,
  count: number,
  maxPerArtist = Number.POSITIVE_INFINITY
): SCTrack[] {
  const items = [...pool.values()];
  const result: SCTrack[] = [];
  const artistCounts = new Map<number, number>();

  while (result.length < count && items.length > 0) {
    // Сначала выбираем только из артистов, не превысивших лимит.
    let eligible = items.filter(
      (item) => (artistCounts.get(item.track.user.id) ?? 0) < maxPerArtist
    );
    // Если лимит слишком строгий и выборка не набралась — добираем из остатка.
    if (eligible.length === 0) eligible = items;

    const total = eligible.reduce((sum, item) => sum + item.weight, 0);
    let roll = Math.random() * total;
    let chosen = eligible[eligible.length - 1];

    for (const item of eligible) {
      roll -= item.weight;
      if (roll <= 0) {
        chosen = item;
        break;
      }
    }

    result.push(chosen.track);
    artistCounts.set(
      chosen.track.user.id,
      (artistCounts.get(chosen.track.user.id) ?? 0) + 1
    );
    items.splice(items.indexOf(chosen), 1);
  }

  return result;
}

/** Взвешенная выборка id из карты «id → вес». */
function weightedIdSample(weights: Map<number, number>, count: number): number[] {
  const entries = [...weights.entries()].filter(([, weight]) => weight > 0);
  const result: number[] = [];

  while (result.length < count && entries.length > 0) {
    const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = Math.random() * total;
    let index = 0;

    for (; index < entries.length - 1; index++) {
      roll -= entries[index][1];
      if (roll <= 0) break;
    }

    result.push(entries[index][0]);
    entries.splice(index, 1);
  }

  return result;
}

function findSelection(
  selections: SCSelection[],
  marker: string
): SCSelection | undefined {
  const needle = marker.toLowerCase();
  return selections.find((selection) =>
    String(selection.id ?? "").toLowerCase().includes(needle)
  );
}

/** Собирает id треков из item-ов персональной подборки SoundCloud. */
function collectSelectionIds(
  selection: SCSelection | undefined,
  itemLimit: number,
  weight: number,
  target: Map<number, number>,
  skipFirst = false
) {
  if (!selection) return;
  const items = selection.items?.collection ?? [];
  if (items.length === 0) return;

  for (const item of pickRandom(items, itemLimit)) {
    const stubs = item.tracks ?? [];
    for (const stub of skipFirst ? stubs.slice(1) : stubs) {
      if (!stub || typeof stub.id !== "number") continue;
      const policy = String(stub.policy ?? "").toUpperCase();
      if (policy === "BLOCK" || policy === "SNIP") continue;
      target.set(stub.id, Math.max(target.get(stub.id) ?? 0, weight));
    }
  }
}

/** Собирает порцию треков для волны. */
export async function collectWaveCandidates({
  seed,
  mode,
  exclude,
  blockedArtists = new Set<number>(),
  limit = 12,
}: CollectOptions): Promise<SCTrack[]> {
  const weights = WEIGHTS[mode];
  const pool = new Map<number, Candidate>();
  const likes = uniqueTracks((seed.likes ?? []).filter(isPlayableTrack));
  const history = uniqueTracks((seed.history ?? []).filter(isPlayableTrack));
  const recentHistory = history.slice(0, 40);
  const followings = (seed.followings ?? []).filter(
    (user) => user && typeof user.id === "number" && typeof user.username === "string"
  );

  const add = (track: SCTrack, weight: number) => {
    if (!isPlayableTrack(track)) return;
    if (exclude.has(track.id)) return;
    if (blockedArtists.has(track.user.id)) return;

    const prev = pool.get(track.id);
    if (prev) prev.weight = Math.max(prev.weight, weight);
    else pool.set(track.id, { track, weight });
  };

  const jobs: Promise<void>[] = [];

  // Источник не должен ронять всю волну: ошибки просто пропускаем.
  const fromSource = <T>(request: Promise<T>, apply: (data: T) => void) => {
    jobs.push(
      request
        .then((data) => {
          try {
            apply(data);
          } catch {
            /* некорректный ответ источника — пропускаем */
          }
        })
        .catch(() => undefined)
    );
  };

  const runJob = (task: () => Promise<void>) => {
    jobs.push(
      task().catch(() => {
        /* источник недоступен — остальные всё равно соберут волну */
      })
    );
  };

  // 1. Персональные рекомендации SoundCloud: Daily Drops (/me/new-for-you).
  if (weights.newForYou > 0) {
    runJob(async () => {
      const tracks = await scApi.getNewForYou();
      for (const track of tracks) add(track, weights.newForYou);
    });
  }

  // 2. Персональные миксы SoundCloud (/mixed-selections):
  //    Your Mix, Daily Drops, Weekly Wave, «More of what you like», Picks.
  if (weights.mix > 0) {
    runJob(async () => {
      const selections = await scApi.getMixedSelections();
      if (!selections.length) return;

      const idWeights = new Map<number, number>();

      // В подборках «Related tracks: …» первый элемент — сам лайкнутый трек.
      collectSelectionIds(
        findSelection(selections, "personalized-tracks"),
        3,
        weights.mix * 1.25,
        idWeights,
        true
      );
      collectSelectionIds(
        findSelection(selections, "your-moods"),
        3,
        weights.mix * 1.15,
        idWeights
      );
      collectSelectionIds(
        findSelection(selections, "made-for-you"),
        4,
        weights.mix,
        idWeights
      );
      collectSelectionIds(
        findSelection(selections, "liked-by"),
        1,
        weights.mix * 0.85,
        idWeights
      );

      // /tracks?ids= принимает не больше 50 id за раз.
      const ids = weightedIdSample(idWeights, 50);
      if (ids.length === 0) return;

      const tracks = await scApi.getTracksByIds(ids);
      for (const track of tracks) {
        add(track, idWeights.get(track.id) ?? weights.mix);
      }
    });
  }

  // 3. Радио от трека: недавно прослушанные и случайные лайки.
  const stationAnchors: SCTrack[] = [];
  const stationAnchorIds = new Set<number>();
  const addStationAnchors = (source: SCTrack[], count: number) => {
    if (count <= 0) return;
    for (const track of pickRandomExcluding(source, count, stationAnchorIds)) {
      stationAnchorIds.add(track.id);
      stationAnchors.push(track);
    }
  };
  addStationAnchors(likes, weights.trackStationAnchors.likes);
  addStationAnchors(recentHistory, weights.trackStationAnchors.history);
  const totalStationAnchors =
    weights.trackStationAnchors.likes + weights.trackStationAnchors.history;
  if (stationAnchors.length < totalStationAnchors) {
    addStationAnchors([...likes, ...recentHistory], totalStationAnchors - stationAnchors.length);
  }

  for (const anchor of stationAnchors) {
    fromSource(scApi.getTrackStation(anchor.id), (tracks) => {
      for (const track of tracks) {
        // Радио SoundCloud ставит трек-якорь первым — он уже в лайках/истории.
        if (track.id === anchor.id) continue;
        add(track, weights.trackStation);
      }
    });
  }

  // 4. Похожие треки (/tracks/{id}/related) — дополнение к радио.
  if (weights.related > 0 && weights.relatedAnchors > 0) {
    const relatedPool = mode === "familiar" ? likes : [...likes, ...recentHistory];
    const relatedAnchors = pickRandomExcluding(
      relatedPool,
      weights.relatedAnchors,
      stationAnchorIds
    );
    const fallbackRelated =
      relatedAnchors.length < weights.relatedAnchors
        ? pickRandomExcluding(relatedPool, weights.relatedAnchors - relatedAnchors.length, new Set(relatedAnchors.map((t) => t.id)))
        : [];
    for (const anchor of [...relatedAnchors, ...fallbackRelated]) {
      fromSource(scApi.getRelated(anchor.id, 20), (res) => {
        for (const track of res?.collection ?? []) add(track, weights.related);
      });
    }
  }

  // 5. Любимые артисты из лайков и подписок.
  const favouriteArtists = topArtists(likes, 8);
  const historyArtists = topArtists(recentHistory, 8);
  const artistStationTargets: SCUser[] = [];
  const artistTargetIds = new Set<number>();
  const addArtistTargets = (source: SCUser[], count: number) => {
    if (count <= 0) return;
    for (const user of pickRandomExcluding(source, count, artistTargetIds)) {
      artistTargetIds.add(user.id);
      artistStationTargets.push(user);
    }
  };

  if (weights.freshArtistStations) {
    // «Новое»: берём похожего исполнителя к любимому артисту, а не его самого.
    runJob(async () => {
      const basePool = [...favouriteArtists, ...followings, ...historyArtists];
      const base = pickRandom(basePool, 1)[0];
      if (!base) return;

      let target = base;
      try {
        const relatedArtists = await scApi.getRelatedArtists(base.id, 10);
        if (relatedArtists.length > 0) {
          target = pickRandom(relatedArtists, 1)[0];
        }
      } catch {
        /* остаёмся на исходном артисте */
      }

      const tracks = await scApi.getArtistStation(target.id);
      for (const track of tracks) add(track, weights.artistStation);
    });
  } else {
    addArtistTargets(favouriteArtists, mode === "familiar" ? weights.artistStations : 1);
    addArtistTargets(
      followings.length > 0 ? followings : favouriteArtists,
      weights.artistStations - artistStationTargets.length
    );
    if (artistStationTargets.length < weights.artistStations) {
      addArtistTargets([...favouriteArtists, ...historyArtists], weights.artistStations - artistStationTargets.length);
    }

    for (const artist of artistStationTargets) {
      fromSource(scApi.getArtistStation(artist.id), (tracks) => {
        for (const track of tracks) add(track, weights.artistStation);
      });
    }
  }

  // 6. Популярные треки любимых артистов.
  if (weights.favouriteArtists > 0) {
    for (const artist of pickRandom(favouriteArtists, weights.favouriteArtists)) {
      fromSource(scApi.getUserTopTracks(artist.id, 10), (tracks) => {
        for (const track of tracks) add(track, weights.favourite);
      });
    }
  }

  // 7. Лента подписок (новые треки и репосты авторов, на которых подписан).
  if (weights.followingFeed && followings.length > 0) {
    runJob(async () => {
      let tracks: SCTrack[] = [];
      try {
        tracks = await scApi.getFollowingFeed(60);
      } catch {
        tracks = [];
      }

      if (tracks.length === 0) {
        const fallbackArtists = pickRandom(followings, 2);
        const results = await Promise.allSettled(
          fallbackArtists.map((artist) => scApi.getUserTracks(artist.id, 10))
        );
        for (const result of results) {
          if (result.status === "fulfilled") {
            tracks.push(...(result.value?.collection ?? []));
          }
        }
      }

      for (const track of tracks) add(track, weights.following);
    });
  }

  // 8. Свежие треки по вкусовым тегам и жанрам.
  if (weights.freshQueries > 0) {
    const tags = tasteTags([...recentHistory, ...likes], 8);
    const queryPool = tags.length > 0 ? tags : ["electronic", "hip-hop", "indie"];
    const queries = pickRandom(queryPool, weights.freshQueries);

    queries.forEach((tag, index) => {
      const useRecentTag =
        weights.recentTag && queries.length > 1 && index === queries.length - 1;
      const request = useRecentTag
        ? scApi.getRecentTracksByTag(tag, 25)
        : scApi.searchFreshTracks(
            tag,
            mode === "fresh" ? "last_week" : "last_month",
            25
          );

      fromSource(request, (tracks) => {
        for (const track of tracks) {
          // Свежие треки тега SoundCloud иногда содержат пустые загрузки —
          // в волну берём только те, что уже кто-то слушал.
          if (useRecentTag && (track.playback_count ?? 0) < 50) continue;
          add(track, weights.fresh);
        }
      });
    });
  }

  // 9. Общие тренды.
  if (weights.trending > 0) {
    fromSource(scApi.getTrending(30), (res) => {
      for (const track of res?.collection ?? []) add(track, weights.trending);
    });
  }

  await Promise.allSettled(jobs);

  // Запасной вариант: если все источники упали или аккаунт совсем пустой.
  if (pool.size === 0) {
    try {
      const res = await scApi.getTrending(50);
      for (const track of res?.collection ?? []) add(track, 1);
    } catch {
      /* сеть недоступна — вернём пустую порцию */
    }
  }

  return weightedSample(pool, limit, weights.maxPerArtist);
}

/** Загружает лайки, подписки и историю прослушиваний для волны. */
export async function loadWaveSeed(): Promise<WaveSeed> {
  const [likesResult, followingsResult, historyResult] = await Promise.allSettled([
    scApi.getMyLikes(undefined, 200),
    scApi.getMyFollowings(undefined, 200),
    scApi.getPlayHistory(100),
  ]);

  const likes =
    likesResult.status === "fulfilled"
      ? uniqueTracks(
          normalizeLikes((likesResult.value.collection ?? []) as unknown[])
        )
      : [];

  const followings =
    followingsResult.status === "fulfilled"
      ? (followingsResult.value.collection ?? []).filter(
          (user) => user && typeof user.id === "number"
        )
      : [];

  const history =
    historyResult.status === "fulfilled"
      ? uniqueTracks(historyResult.value.filter(isPlayableTrack))
      : [];

  return { likes, followings, history };
}
