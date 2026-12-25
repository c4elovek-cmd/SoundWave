// Активность Discord Rich Presence.
//
// Renderer знает, что сейчас играет, а подключением к Discord занимается
// main-процесс. Здесь собираем payload и отправляем его в main.

import { usePlayerStore } from "../stores/playerStore";
import { trackArtist } from "./trackArtist";

export const SOUNDWAVE_DOWNLOAD_URL =
  "https://github.com/c4elovek-cmd/SoundWave/releases/latest";

/** Кнопка под активностью Discord: ведёт на страницу последнего релиза. */
export const SOUNDWAVE_DOWNLOAD_BUTTON: { label: string; url: string } = {
  label: "Скачать SoundWave",
  url: SOUNDWAVE_DOWNLOAD_URL,
};

const DISCORD_BUTTONS: { label: string; url: string }[] = [
  SOUNDWAVE_DOWNLOAD_BUTTON,
];

let lastTrackId: number | null = null;
/** Сколько трек уже прослушан без учёта пауз (мс). */
let listenedMs = 0;
/** Момент начала текущего отрезка воспроизведения; null — пауза. */
let playingSince: number | null = null;

/**
 * Ссылка на обложку в размере, который Discord покажет без мыла.
 *
 * SoundCloud отдаёт картинки вида `artworks-...-large.jpg` (100×100).
 * Discord умеет принимать внешний URL вместо ассета из Developer Portal,
 * поэтому подставляем обложку самого трека — так в профиле видно, что играет.
 */
function artworkForDiscord(url: string | null | undefined): string {
  if (!url) return "";

  // Меняем суффикс размера на 500×500: у SoundCloud это готовый вариант.
  const resized = url.replace(
    /-(large|t\d+x\d+|small|badge|crop|original)\.(jpg|jpeg|png|webp)$/i,
    "-t500x500.$2"
  );

  return resized.startsWith("https://") ? resized : "";
}

/**
 * Убирает имя исполнителя из начала названия для карточки Discord.
 *
 * На SoundCloud многие треки называются «Артист — Название», а имя артиста
 * Discord показывает отдельной строкой (state). Без чистки одно и то же имя
 * выводилось бы дважды. Название самого приложения не меняется.
 */
function discordTitle(title: string, artist: string): string {
  const cleanTitle = title.trim();
  const cleanArtist = artist.trim();
  if (!cleanTitle || !cleanArtist) return cleanTitle;

  const escaped = cleanArtist.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefix = new RegExp(
    `^\\s*${escaped}\\s*(?:[-–—|:]\\s*)+`,
    "i"
  );
  const stripped = cleanTitle.replace(prefix, "").trim();
  return stripped || cleanTitle;
}

/** Отправляет текущее состояние плеера в Discord. */
export function pushDiscordPresence(): void {
  const { currentTrack, isPlaying } = usePlayerStore.getState();

  if (!currentTrack) {
    lastTrackId = null;
    listenedMs = 0;
    playingSince = null;
    // Пока ничего не играет, оставляем спокойную активность с кнопкой
    // «Скачать SoundWave» — она видна в Discord всё время, пока приложение
    // открыто, а не только во время воспроизведения.
    void window.electronAPI?.setDiscordPresence?.({
      details: "SoundCloud в SoundWave",
      state: "Слушай любимые треки",
      smallText: "SoundWave",
      buttons: DISCORD_BUTTONS,
    });
    return;
  }

  const now = Date.now();

  if (currentTrack.id !== lastTrackId) {
    lastTrackId = currentTrack.id;
    listenedMs = 0;
    playingSince = isPlaying ? now : null;
  } else if (isPlaying && playingSince === null) {
    playingSince = now;
  } else if (!isPlaying && playingSince !== null) {
    listenedMs += Math.max(0, now - playingSince);
    playingSince = null;
  }

  const artist = trackArtist(currentTrack, "SoundWave");
  // Таймер Discord считает от startTimestamp и сам его не останавливает.
  // На паузе не передаём метку — время исчезает, а при возобновлении
  // ставим startTimestamp так, чтобы отсчёт продолжился с накопленного
  // времени без учёта паузы.
  const elapsed =
    listenedMs + (playingSince !== null ? Math.max(0, now - playingSince) : 0);
  const startTimestamp = isPlaying
    ? Math.floor((now - elapsed) / 1000)
    : undefined;

  void window.electronAPI?.setDiscordPresence?.({
    details: discordTitle(currentTrack.title, artist),
    state: isPlaying ? artist : "пауза",
    // Обложка трека вместо статичного ассета приложения.
    artworkUrl: artworkForDiscord(currentTrack.artwork_url),
    // Название уже показано в details — не дублируем его в подсказке
    // к обложке (largeText), иначе Discord выводит трек дважды.
    smallText: isPlaying ? "Сейчас играет" : "На паузе",
    buttons: DISCORD_BUTTONS,
    ...(startTimestamp !== undefined ? { startTimestamp } : {}),
  });
}
