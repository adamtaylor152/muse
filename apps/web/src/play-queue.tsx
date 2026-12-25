// The play queue for Muse's own video player: what plays after the film or episode on screen. A collection's or a
// playlist's Play fills it; the player moves through it and lets the person rearrange what is still to come.
// ponytail: kept in this tab (sessionStorage), not on the server; a queue that follows a person across devices when someone asks.
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { toast } from './library.ts';
import { playedFile } from './play-info.tsx';
import { setSleep } from './play-sleep.ts';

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

/** The same items in a random order (every order as likely as any other). */
export function shuffled<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
}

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

/** The queue (and a sleep timer) ends when the person leaves the player. Moving between its items stays inside the player, and keeps it. */
export function useQueueEndsWithPlayer() {
  useEffect(() => () => {
    // After the move, not during it: the address is what says whether this was a move to the next item or a way out.
    setTimeout(() => { if (!location.hash.startsWith('#/play/')) { setQueue(null); setSleep(undefined); } }, 0);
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
      {q.items.length - place > 2 && <button type="button" onClick={() => setQueue({ ...q, items: [...q.items.slice(0, place + 1), ...shuffled(q.items.slice(place + 1))], index: place })}><i /><span>Shuffle what is still to come</span></button>}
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

/** Plays a show's episodes in a random order: every one Muse has a file for, specials aside, or those of one season. */
export function ShuffleShow({ workId, name, season, className }: { workId: string; name: string; season?: number; className: string }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const play = async () => {
    setBusy(true);
    try {
      const { seasons } = await api<{ seasons: { number: number; episodes: { id: string; number: number; title: string | null; hasFile: boolean }[] }[] }>(`/works/${workId}`);
      // A file that holds two episodes is played once, from the first of them.
      const files = await api<{ fileId: string; unitIds: string[]; size: number | null }[]>(`/works/${workId}/streams`).catch(() => undefined);
      const taken = new Set<string>();
      const again = (id: string) => { const f = playedFile(files, id)?.fileId; if (!f) return false; const had = taken.has(f); taken.add(f); return had; };
      const items = shuffled(seasons.filter((s) => (season === undefined ? s.number > 0 : s.number === season)).flatMap((s) => s.episodes.filter((e) => e.hasFile && !again(e.id))
        .map((e): QueueItem => ({ workId, unitId: e.id, title: name, sub: `S${s.number} E${e.number}${e.title ? ` ${e.title}` : ''}` }))));
      if (!items.length) return toast('Muse has no file to play for these yet.');
      setQueue({ name: `${name}, shuffled`, items, index: 0 });
      void navigate(playLink(items[0]!));
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  return <button type="button" className={className} disabled={busy} onClick={() => void play()}>{season === undefined ? 'Shuffle' : 'Shuffle season'}</button>;
}
