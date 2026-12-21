import { useEffect, useRef, useState } from "react";
import { CheckCircle, DownloadSimple, SpinnerGap, X } from "../../lib/icons";
import { logAction } from "../../lib/actionLog";
import "./UpdateBanner.css";

/**
 * Плашка обновления.
 *
 * Приложение само проверяет релиз при старте и периодически. Найденное
 * обновление устанавливается автоматически без перезапуска и без запроса —
 * применится при следующем запуске.
 */

type Phase = "available" | "installing" | "installed";

interface UpdateState {
  phase: Phase;
  version: string;
}

/** Первая проверка — не сразу, чтобы не мешать запуску и загрузке треков. */
const FIRST_CHECK_DELAY = 12_000;
/** Периодичность фоновых проверок. */
const CHECK_INTERVAL = 60_000;

export default function UpdateBanner() {
  const [update, setUpdate] = useState<UpdateState | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const installingRef = useRef<string | null>(null);
  const installRef = useRef<((version: string) => void) | null>(null);

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.checkForUpdates) return;

    let cancelled = false;

    const install = async (version: string, auto = false) => {
      if (cancelled || !api.installUpdate) return;
      if (installingRef.current === version) return;
      installingRef.current = version;
      logAction("update_install", { version, auto });
      setUpdate({ phase: "installing", version });
      try {
        const result = await api.installUpdate();
        if (cancelled) return;
        if (result?.ok) {
          setUpdate({ phase: "installed", version });
        } else {
          // Не получилось — сбрасываем, попробуем при следующей проверке.
          installingRef.current = null;
          setUpdate(null);
        }
      } catch {
        if (!cancelled) {
          installingRef.current = null;
          setUpdate(null);
        }
      }
    };

    installRef.current = (version: string) => void install(version);

    const adopt = (version: string) => {
      if (cancelled || !version) return;
      // Установку запускаем только по кнопке: автоскачивание и внезапный
      // перезапуск во время воспроизведения недопустимы.
      setUpdate((prev) =>
        prev && prev.version === version && prev.phase !== "available"
          ? prev
          : { phase: "available", version }
      );
    };

    const check = async () => {
      try {
        const result = await api.checkForUpdates?.();
        if (cancelled || !result?.ok || result.upToDate !== false) return;
        if (result.version) adopt(result.version);
      } catch {
        // Нет сети или лента недоступна — молчим, попробуем позже.
      }
    };

    const first = window.setTimeout(() => void check(), FIRST_CHECK_DELAY);
    const timer = window.setInterval(() => void check(), CHECK_INTERVAL);

    const offAvailable = api.onUpdateAvailable?.((info) => adopt(info.version));
    const offDownloaded = api.onUpdateDownloaded?.((info) => {
      if (info.version) adopt(info.version);
    });
    const offError = api.onUpdateError?.(() => {});

    return () => {
      cancelled = true;
      installRef.current = null;
      window.clearTimeout(first);
      window.clearInterval(timer);
      offAvailable?.();
      offDownloaded?.();
      offError?.();
    };
  }, []);

  if (!update || dismissedVersion === update.version) return null;

  const title =
    update.phase === "installing"
      ? "Устанавливается обновление…"
      : update.phase === "installed"
        ? `Обновление ${update.version} установлено`
        : `Доступно обновление ${update.version}`;

  const subtitle =
    update.phase === "installing"
      ? "Скачиваем и устанавливаем новую версию в фоне."
      : update.phase === "installed"
        ? "Изменения применятся при следующем запуске SoundWave."
        : "Нажмите «Установить», чтобы скачать новую версию.";

  const Icon = update.phase === "installed" ? CheckCircle : DownloadSimple;

  return (
    <div className={`update-banner ${update.phase}`} role="status">
      <div className="update-banner-content">
        <div className="update-icon-box">
          <Icon size={18} weight="bold" className={update.phase === "installing" ? "spin" : ""} />
        </div>

        <div className="update-text-block">
          <span className="update-title">{title}</span>
          <span className="update-subtitle">{subtitle}</span>
        </div>
      </div>

      {update.phase !== "installing" && (
        <div className="update-actions">
          {update.phase === "available" && (
            <button
              className="update-install-btn"
              onClick={() => installRef.current?.(update.version)}
              title="Установить обновление"
            >
              Установить
            </button>
          )}
          <button
            className="update-close-btn"
            onClick={() => {
              logAction("update_dismiss", { version: update.version });
              setDismissedVersion(update.version);
            }}
            title="Скрыть"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
