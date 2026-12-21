/**
 * Общее состояние приглушения при чужом звуке.
 *
 * Вынесено отдельным модулем, чтобы плеер мог узнать, приглушён ли сейчас
 * звук, не импортируя ducking.ts (тот сам импортирует стор плеера —
 * получился бы цикл).
 */

let ducked = false;

export function isDucked(): boolean {
  return ducked;
}

export function setDucked(value: boolean): void {
  ducked = value;
}
