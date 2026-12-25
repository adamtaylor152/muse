// The player's sleep timer: pauses at a set time, or at the end of what is playing. Kept here and not in the player,
// which starts afresh with each episode; it ends when it goes off or the person leaves the player.
import { useSyncExternalStore } from 'react';

/** `minutes`: what was chosen, so the menu can mark it; null means the end of this title. */
export type Sleep = { minutes: number | null; at: number | null };
export const SLEEP_MINUTES = [15, 30, 45, 60, 90];

let sleep: Sleep | null = null;
const subs = new Set<() => void>();
export function setSleep(minutes: number | null | undefined) {
  sleep = minutes === undefined ? null : { minutes, at: minutes === null ? null : Date.now() + minutes * 60_000 };
  subs.forEach((s) => s());
}
export const useSleep = () => useSyncExternalStore((l) => (subs.add(l), () => subs.delete(l)), () => sleep);
