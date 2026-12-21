/**
 * Приглушение музыки при звуке от других приложений.
 *
 * Бэкенд (ducking.rs, только Windows) раз в секунду опрашивает активные
 * аудио-сессии устройства вывода и шлёт событие `other-audio-active` —
 * играет ли сейчас что-то чужое. Свои процессы (плеер и его WebView2)
 * исключены, поэтому наша музыка сама себя не глушит.
 *
 * Когда чужой звук появился, эффективная громкость плеера умножается на
 * уровень приглушения из настроек (`duckVolumeLevel`), когда исчез —
 * возвращается исходная. Пользовательская громкость (`volume`) при этом
 * не трогается: после ухода чужого звука она восстанавливается как была.
 */

import { usePlayerStore } from "../stores/playerStore";
import { useSettingsStore } from "../stores/settingsStore";
import { logAction } from "./actionLog";
import { refreshPlaybackVolume } from "./fade";
import { isDucked, setDucked } from "./duckState";

/** Эффективная громкость с учётом приглушения. */
function effectiveVolume(volume: number, level: number): number {
  return Math.max(0, Math.min(1, volume * level));
}

/**
 * Применяет громкость с учётом текущего состояния приглушения.
 *
 * Прямо пишет и в стор, и в audio-элемент: `setVolume` здесь не подходит,
 * потому что он сохраняет пользовательское значение, а нам нужно лишь
 * временно опустить фактическую громкость воспроизведения.
 */
function applyVolume(): void {
  const { volume, audio } = usePlayerStore.getState();
  const { duckVolumeEnabled, duckVolumeLevel } = useSettingsStore.getState();

  const effective = duckVolumeEnabled && isDucked() ? effectiveVolume(volume, duckVolumeLevel) : volume;

  // Сначала меняем базовую громкость, затем накладываем коэффициент фейда.
  // Mute остаётся отдельным флагом и не мешает запоминать приглушение.
  usePlayerStore.setState({ effectiveVolume: effective });
  refreshPlaybackVolume(audio, effective);
}

/** Подписка на события бэкенда и сторов. Возвращает функцию отписки. */
export function initDucking(): () => void {
  const offEvent = window.electronAPI?.onOtherAudioActive?.((active) => {
    if (isDucked() === active) return;
    setDucked(active);
    logAction(active ? "duck_on" : "duck_off");
    applyVolume();
  });

  // Пользователь крутил громкость — пересчитываем эффективную с приглушением.
  const unsubPlayer = usePlayerStore.subscribe((state, prev) => {
    if (state.volume !== prev.volume || state.audio !== prev.audio) {
      applyVolume();
    }
  });

  // Настройки приглушения изменились — тоже пересчитываем.
  const unsubSettings = useSettingsStore.subscribe((state, prev) => {
    if (state.duckVolumeEnabled !== prev.duckVolumeEnabled || state.duckVolumeLevel !== prev.duckVolumeLevel) {
      applyVolume();
    }
  });

  return () => {
    offEvent?.();
    unsubPlayer();
    unsubSettings();
    // Уходя, снимаем приглушение и восстанавливаем обычную громкость.
    setDucked(false);
    applyVolume();
  };
}
