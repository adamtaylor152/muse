// The music player's playback session: the same one video uses, so what is playing shows in Now Playing with its
// device, an admin can end it, and the hours on an account end it. The play itself is handed in once enough of it was
// heard (music-extras.tsx, scrobble-play), so the session records none (`recordPlay: false`).
import { api, ApiError } from './api.ts';

export type Heard = { fileId: string; playing: boolean; positionSec: number; durationSec: number };

// Each open page is a player of its own: two tabs do not end each other's.
const PAGE = `music-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
const EVERY_MS = 10_000;
/** The server lets a session go after three minutes without a report (a long pause, a laptop asleep): a new one is started then. */
const QUIET_MS = 170_000;

let open: { fileId: string; id: Promise<string | undefined>; playing: boolean; at: number; heardAt: number } | null = null;

const stop = () => {
  const was = open;
  open = null;
  void was?.id.then((id) => id && api(`/playback/sessions/${id}/stop`, { json: {}, keepalive: true })).catch(() => undefined);
};

/** Told of every change in the music player. `null`: nothing, or nothing of Muse's own (a radio station, a preview). `ended`: Muse ended it, and playing stops. */
export function reportMusic(now: Heard | null, ended: (why: string) => void) {
  if (!now) return stop();
  const at = Date.now();
  const positionMs = Math.round(now.positionSec * 1000);
  if (open?.fileId !== now.fileId) {
    if (!now.playing) return stop(); // a queue brought back after a reload plays nothing yet
    // (Starting again on the same player ends the track before it.)
    const id = api<{ id: string }>('/playback/sessions', { json: {
      fileId: now.fileId, positionMs, ...(now.durationSec > 0 ? { durationMs: Math.max(1, Math.round(now.durationSec * 1000)) } : {}), state: 'playing', recordPlay: false,
      device: { id: PAGE, name: 'Web browser', app: 'Muse Web', platform: (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform },
    } }).then((s) => s.id, () => undefined); // the stream itself is refused where a rule says so; without a session it only goes unseen
    open = { fileId: now.fileId, id, playing: true, at, heardAt: at };
    return;
  }
  const mine = open;
  if (now.playing === mine.playing && at - mine.at < EVERY_MS) return;
  if (now.playing && at - mine.heardAt > QUIET_MS) { open = null; return reportMusic(now, ended); }
  mine.at = at;
  mine.playing = now.playing;
  void mine.id.then(async (id) => {
    if (!id) { if (open === mine && now.playing) open = null; return; } // it did not start: tried again
    await api(`/playback/sessions/${id}/progress`, { json: { positionMs, state: now.playing ? 'playing' : 'paused' } });
    mine.heardAt = Date.now();
  }).catch((e: unknown) => {
    if (open !== mine || !(e instanceof ApiError) || ![404, 409].includes(e.status)) return; // a passing network error keeps it
    open = null;
    const why = (e.body as { session?: { endMessage?: string | null } } | undefined)?.session?.endMessage;
    if (now.playing && e.status === 409) ended(why ?? 'Playback was ended by whoever runs this server.');
  });
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', stop);
