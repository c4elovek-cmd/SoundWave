import { WifiSlash, WifiHigh, ArrowClockwise, Folder } from "../../lib/icons";
import { useNetworkStore } from "../../stores/networkStore";
import { usePlayerStore } from "../../stores/playerStore";
import { useAppStore } from "../../stores/appStore";
import { logAction } from "../../lib/actionLog";
import "./OfflineBanner.css";

/**
 * Плашка защиты от потери интернета.
 *
 * Отображается в верхней части окна:
 * - При потере сети: предупреждает пользователя, даёт проверить соединение
 *   и открыть папку со скачанными треками.
 * - При восстановлении сети: сообщает, что связь восстановлена, и плавно исчезает.
 */
export default function OfflineBanner() {
  const { isOnline, wasOffline, isChecking, checkConnectivity, outage } =
    useNetworkStore();
  const waitingForNetwork = usePlayerStore((s) => s.waitingForNetwork);
  const currentTrack = usePlayerStore((s) => s.currentTrack);

  // Если всё хорошо и отключений не было — не рендерим.
  if (isOnline && !wasOffline) {
    return null;
  }

  const handleOpenDownloads = () => {
    logAction("offline_open_downloads_page");
    useAppStore.getState().setView("downloads");
  };

  const handleCheck = () => {
    logAction("offline_check_network");
    void checkConnectivity();
  };

  if (!isOnline) {
    const blocked = outage === "soundcloud";
    const subtitle = blocked
      ? waitingForNetwork && currentTrack
        ? `Интернет работает, но SoundCloud не отвечает — воспроизведение «${currentTrack.title}» продолжится, когда доступ восстановится. Возможно, это ограничение провайдера (DPI).`
        : "Интернет работает, но SoundCloud не отвечает — возможно, доступ ограничен провайдером (DPI). Включи VPN или прокси в настройках. Скачанные треки доступны."
      : waitingForNetwork && currentTrack
        ? `Воспроизведение «${currentTrack.title}» продолжится автоматически при появлении сети.`
        : "Проверьте Wi-Fi или сетевой кабель. Скачанные треки можно слушать без интернета.";

    return (
      <div
        className={`offline-banner offline-lost ${blocked ? "offline-blocked" : ""}`}
        role="alert"
      >
        <div className="offline-banner-content">
          <div className="offline-icon-box">
            <WifiSlash size={20} weight="bold" />
          </div>

          <div className="offline-text-block">
            <div className="offline-title-row">
              <span className="offline-badge">
                {blocked ? "БЛОКИРОВКА" : "ОФЛАЙН"}
              </span>
              <span className="offline-title">
                {blocked
                  ? "SoundCloud недоступен"
                  : "Нет подключения к интернету"}
              </span>
            </div>
            <p className="offline-subtitle">{subtitle}</p>
          </div>
        </div>

        <div className="offline-actions">
          <button
            className="offline-btn offline-btn-check"
            onClick={handleCheck}
            disabled={isChecking}
            title="Проверить сеть и доступность SoundCloud"
          >
            <ArrowClockwise
              size={14}
              weight="bold"
              className={isChecking ? "spin" : ""}
            />
            <span>{isChecking ? "Проверяем…" : "Проверить сеть"}</span>
          </button>

          <button
            className="offline-btn offline-btn-downloads"
            onClick={handleOpenDownloads}
            title="Открыть список скачанных треков в приложении"
          >
            <Folder size={14} weight="bold" />
            <span>Скачанные треки</span>
          </button>
        </div>
      </div>
    );
  }

  // Режим восстановления сети (isOnline && wasOffline)
  return (
    <div className="offline-banner offline-restored" role="status">
      <div className="offline-banner-content">
        <div className="offline-icon-box restored">
          <WifiHigh size={20} weight="bold" />
        </div>

        <div className="offline-text-block">
          <div className="offline-title-row">
            <span className="offline-badge restored">СВЯЗЬ ЕСТЬ</span>
            <span className="offline-title">Подключение к сети восстановлено</span>
          </div>
          <p className="offline-subtitle">
            SoundWave снова онлайн. Поиск, волна и воспроизведение работают в штатном режиме.
          </p>
        </div>
      </div>
    </div>
  );
}
