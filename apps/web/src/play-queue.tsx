// The play queue for Muse's own video player: what plays after the film or episode on screen. A collection's or a
// playlist's Play fills it; the player moves through it and lets the person rearrange what is still to come.
// ponytail: kept in this tab (sessionStorage), not on the server; a queue that follows a person across devices when someone asks.
import { useEffect, useSyncExternalStore } from 'react';

export type QueueItem = { workId: string; unitId?: string | null; title: string; sub?: string | null };
export type PlayQueue = { name: string; items: QueueItem[]; index: number };

const KEY = 'muse.playQueue';
function read(): PlayQueue | null {
  try {
    const q = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as PlayQueue | null;
    return q && Array.isArray(q.items) ? q : null;
  } catch {
    return null;
  }
}
let queue = read();
const subs = new Set<() => void>();

export function setQueue(q: PlayQueue | null) {
  queue = q;
  try {
    if (q) sessionStorage.setItem(KEY, JSON.stringify(q));
    else sessionStorage.removeItem(KEY);
  } catch { /* private browsing: the queue lasts until the page reloads */ }
  subs.forEach((s) => s());
}
export const useQueue = () => useSyncExternalStore((l) => (subs.add(l), () => subs.delete(l)), () => queue);

export const playLink = (i: QueueItem) =>
  (i.unitId ? { to: '/play/$id/$unit' as const, params: { id: i.workId, unit: i.unitId } } : { to: '/play/$id' as const, params: { id: i.workId } });
export const queueLabel = (i: QueueItem) => (i.sub ? `${i.title}: ${i.sub}` : i.title);

/** The queue as it is now, for a handler that must not be rebuilt each time the queue changes. */
export const currentQueue = () => queue;

// A show queued without an episode plays whichever of its episodes is next, so any episode of it counts.
const same = (i: QueueItem, workId: string, unitId?: string) => i.workId === workId && (!i.unitId || i.unitId === unitId);
/**
 * Where in the queue the title on screen is, or -1 when it is not the one the queue is at: something opened from its
 * own page plays as it always does, even when an old queue happens to hold it.
 */
export function placeOf(q: PlayQueue | null, workId: string, unitId?: string) {
  const at = q?.items[q.index];
  return q && at && same(at, workId, unitId) ? q.index : -1;
}

/** The queue ends when the person leaves the player. Moving between its items stays inside the player, and keeps it. */
export function useQueueEndsWithPlayer() {
  useEffect(() => () => {
    // After the move, not during it: the address is what says whether this was a move to the next item or a way out.
    setTimeout(() => { if (!location.hash.startsWith('#/play/')) setQueue(null); }, 0);
  }, []);
}

/** The queue inside the player's menu: jump to an item, or move and remove the ones still to come. */
export function QueueSection({ place, onJump }: { place: number; onJump: (index: number) => void }) {
  const q = useQueue();
  if (!q || place < 0 || q.items.length < 2) return null;
  // After a move or a removal the rows are drawn again, so focus is put back on the same control of the row it belongs to.
  const refocus = (row: number, control: string) => requestAnimationFrame(() => {
    const tools = document.querySelectorAll<HTMLElement>('.pl-queue li')[row];
    (tools?.querySelector<HTMLButtonElement>(`[data-q="${control}"]:not(:disabled)`) ?? tools?.querySelector<HTMLButtonElement>('.pl-queue-tools button:not(:disabled)'))?.focus();
  });
  const swap = (i: number, j: number) => {
    const items = [...q.items];
    [items[i], items[j]] = [items[j]!, items[i]!];
    setQueue({ ...q, items, index: place });
    refocus(j, j < i ? 'up' : 'down');
  };
  return (
    <section className="pl-queue" aria-labelledby="pl-menu-queue">
      <h2 id="pl-menu-queue">Queue: {q.name}</h2>
      <ol>
        {q.items.map((it, i) => (
          <li key={`${it.workId}/${it.unitId ?? ''}/${i}`} aria-current={i === place ? 'true' : undefined}>
            <button type="button" className="pl-queue-item" disabled={i === place} onClick={() => onJump(i)}>
              <span>{it.title}</span>
              {it.sub && <small>{it.sub}</small>}
              {i === place && <small>Playing now</small>}
            </button>
            {i > place && (
              <span className="pl-queue-tools">
                <button type="button" aria-label={`Move ${queueLabel(it)} earlier`} data-q="up" disabled={i === place + 1} onClick={() => swap(i, i - 1)}>↑</button>
                <button type="button" aria-label={`Move ${queueLabel(it)} later`} data-q="down" disabled={i === q.items.length - 1} onClick={() => swap(i, i + 1)}>↓</button>
                <button type="button" aria-label={`Take ${queueLabel(it)} out of the queue`} data-q="out" onClick={() => { setQueue({ ...q, items: q.items.filter((_, k) => k !== i), index: place }); refocus(Math.min(i, q.items.length - 2), 'out'); }}>×</button>
              </span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
