/**
 * Время саундпада: границы фрагментов вводятся как «1:23.4» или «83.4».
 */

/** «1:23.4» или «83.4» → секунды; null, если текст не разобран. */
export function parseSoundpadTime(text: string): number | null {
  const trimmed = text.trim().replace(",", ".");
  if (!trimmed) return null;
  const parts = trimmed.split(":");
  if (parts.length > 2) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return parts.length === 2 ? nums[0] * 60 + nums[1] : nums[0];
}

/** Секунды → «1:23.4» (десятые только если есть). */
export function formatSoundpadTime(seconds: number): string {
  const clamped = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  // Округляем сразу до десятых, чтобы 59.96 не превратилось в «0:60».
  const totalTenths = Math.round(clamped * 10);
  const minutes = Math.floor(totalTenths / 600);
  const restTenths = totalTenths % 600;
  const whole = Math.floor(restTenths / 10);
  const tenth = restTenths % 10;
  const base = `${minutes}:${String(whole).padStart(2, "0")}`;
  return tenth > 0 ? `${base}.${tenth}` : base;
}