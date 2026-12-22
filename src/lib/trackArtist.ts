/**
 * Отображаемое имя исполнителя трека.
 *
 * В объекте SoundCloud `user` — это загрузивший (иногда лейбл), а всех
 * заявленных исполнителей дистрибьютор пишет строкой в
 * `publisher_metadata.artist` («Skrillex, Justin Bieber & Don Toliver»).
 * Раньше интерфейс показывал только `user.username`, поэтому у совместных
 * треков терялись остальные авторы. Если метаданных нет — остаётся ник
 * загрузившего.
 */
type TrackArtistSource =
  | {
      user?: { username?: string | null } | null;
      publisher_metadata?: { artist?: string | null } | null;
    }
  | null
  | undefined;

export function trackArtist(
  track: TrackArtistSource,
  fallback = "Неизвестный автор"
): string {
  const credited = String(track?.publisher_metadata?.artist ?? "").trim();
  if (credited) return credited;

  const username = String(track?.user?.username ?? "").trim();
  return username || fallback;
}
