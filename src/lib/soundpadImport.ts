/**
 * Импорт звука с диска в саундпад.
 *
 * Открывает системный диалог выбора файлов (бэкенд сам копирует их в папку
 * саундпада, подбирает уникальные имена и узнаёт длительность), затем
 * добавляет готовые записи в стор.
 */

import { soundpadId, useSoundpadStore } from "../stores/soundpadStore";
import { showToast } from "../stores/toastStore";
import { logAction } from "./actionLog";

/**
 * Диалог выбора → импорт → запись в саундпад.
 * Возвращает число добавленных звуков (0 — отмена или ничего не вышло).
 */
export async function importSoundpadFiles(): Promise<number> {
  let picked: { name: string; path: string; duration: number }[] = [];

  try {
    picked = (await window.electronAPI?.soundpadImportDialog?.()) ?? [];
  } catch (error) {
    showToast({
      kind: "error",
      title: "Не удалось открыть диалог",
      message: error instanceof Error ? error.message : undefined,
      timeout: 6000,
    });
    return 0;
  }

  if (picked.length === 0) return 0;

  const store = useSoundpadStore.getState();
  for (const item of picked) {
    store.add({
      id: soundpadId(),
      name: item.name,
      artist: "",
      trackId: null,
      kind: "track",
      path: item.path,
      duration: item.duration,
      artworkUrl: undefined,
      createdAt: Date.now(),
    });
  }

  logAction("soundpad.import", { count: picked.length });
  showToast({
    kind: "success",
    title: picked.length === 1 ? "Звук добавлен в саундпад" : `Добавлено звуков: ${picked.length}`,
    timeout: 4000,
  });

  return picked.length;
}
