// Muse's own video player: a file the browser can play as it is (direct play), with resume, audio and subtitle
// tracks, speed, picture-in-picture, keyboard shortcuts and the next episode. Progress goes to the playback session
// API, which keeps watched state. A file the browser cannot play gets a plain explanation, not a spinner.
import './player.css';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from './api.ts';
import { currentQueue, placeOf, playLink, queueLabel, QueueSection, setQueue, useQueue, useQueueEndsWithPlayer } from './play-queue.tsx';
import { browserProfile } from './player-profile.ts';

type Target = {
  workId: string; kind: 'movie' | 'series'; title: string; year: number | null;
  unit: { id: string; season: number; episode: number; title: string | null } | null;
  file: { id: string; durationMs: number | null } | null;
  positionMs: number; watched: boolean;
  next: { unitId: string; season: number; episode: number; title: string | null } | null;
};
type AudioTrack = { index: number; codec: string | null; language: string | null; title: string | null; channels: number | null; isDefault: boolean; playable: boolean; selectable: boolean };
type Decision = { decision: 'direct play' | 'remux' | 'transcode audio' | 'transcode'; reasons: { code: string; message: string }[]; audioStreamIndex: number | null; audio: AudioTrack[] };
type Sub = { id: string; source: 'embedded' | 'file'; language: string | null; title: string | null; codec: string | null; isForced: boolean; isHearingImpaired: boolean; isText: boolean; url: string | null };
type PlayLink = { server: string; kind: string; url: string };

// ---------- Small helpers ----------
export const clock = (sec: number) => {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
};
const languages = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(undefined, { type: 'language' }) : undefined;
const languageName = (code: string | null) => {
  if (!code || code === 'und') return 'Unknown language';
  try { return languages?.of(code) ?? code; } catch { return code; }
};
const CODEC: Record<string, string> = { aac: 'AAC', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS', flac: 'FLAC', opus: 'Opus', mp3: 'MP3', vorbis: 'Vorbis' };
const channelName = (n: number | null) => (n === null ? '' : n === 1 ? 'Mono' : n === 2 ? 'Stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} ch`);
const episodeLabel = (u: { season: number; episode: number; title: string | null }) => `S${u.season} · E${u.episode}${u.title ? ` — ${u.title}` : ''}`;
/** Server paths come absolute ("/api/…"); the app may be served under a sub-path, so they are made relative to it. */
const rel = (path: string) => path.replace(/^\//, '');

const pref = (key: string) => { try { return localStorage.getItem(`muse.player.${key}`); } catch { return null; } };
const setPref = (key: string, value: string) => { try { localStorage.setItem(`muse.player.${key}`, value); } catch { /* private mode: the choice lasts for this page */ } };
function deviceId() {
  let id = pref('device');
  if (!id) {
    id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `web-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    setPref('device', id);
  }
  return id;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const UP_NEXT_SEC = 10;

// ---------- Icons: 22px, drawn for the player ----------
const line = (d: ReactNode) => <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>;
const solid = (d: ReactNode) => <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">{d}</svg>;
const ten = <text x="12" y="13.4" fontSize="7" fontWeight="700" textAnchor="middle" dominantBaseline="central" fill="currentColor" stroke="none">10</text>;
const I = {
  play: solid(<path d="M7 4.6v14.8a.8.8 0 0 0 1.2.7l12.4-7.4a.8.8 0 0 0 0-1.4L8.2 3.9a.8.8 0 0 0-1.2.7Z" />),
  pause: solid(<path d="M6.5 4h3.6v16H6.5zM13.9 4h3.6v16h-3.6z" />),
  back: line(<><path d="M12 6a7.4 7.4 0 1 1-7.4 7.4" /><path d="M12 2.6 8.6 6 12 9.4" />{ten}</>),
  forward: line(<><path d="M12 6a7.4 7.4 0 1 0 7.4 7.4" /><path d="M12 2.6 15.4 6 12 9.4" />{ten}</>),
  next: <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M5 5.2v13.6a.7.7 0 0 0 1.1.6L16 12.6a.7.7 0 0 0 0-1.2L6.1 4.6a.7.7 0 0 0-1.1.6Z" /><path d="M19 5v14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>,
  volume: line(<><path d="M4 9.5v5h3.6l4.9 4V5.5l-4.9 4H4Z" /><path d="M16 9a4.2 4.2 0 0 1 0 6M18.6 6.4a8 8 0 0 1 0 11.2" /></>),
  muted: line(<><path d="M4 9.5v5h3.6l4.9 4V5.5l-4.9 4H4Z" /><path d="m16.5 9.5 5 5m0-5-5 5" /></>),
  tracks: line(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 11.5h3.5M13.5 11.5H17M7 15h6M16 15h1" /></>),
  pip: line(<><rect x="3" y="5" width="18" height="14" rx="2" /><rect x="11.5" y="11" width="7" height="5.5" rx="0.8" fill="currentColor" stroke="none" /></>),
  full: line(<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />),
  window: line(<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />),
  close: line(<path d="m15 5-7 7 7 7" />),
  check: line(<path d="m5 12.5 4.5 4.5L19 7" />),
};

// ---------- The page ----------
export function Player() {
  const { id, unit } = useParams({ strict: false }) as { id: string; unit?: string };
  // Into the body, not the page: the player covers the whole window, the app's own header included.
  return createPortal(<PlayerView key={`${id}/${unit ?? ''}`} workId={id} unitId={unit} />, document.body);
}

type Loaded = { target?: Target; decision?: Decision; subs: Sub[]; links: PlayLink[]; error?: string };

function PlayerView({ workId, unitId }: { workId: string; unitId?: string }) {
  const [load, setLoad] = useState<Loaded>({ subs: [], links: [] });
  // The app underneath is out of reach of Tab and screen readers while the player covers it.
  useEffect(() => {
    const app = document.getElementById('root');
    app?.setAttribute('inert', '');
    return () => app?.removeAttribute('inert');
  }, []);
  useQueueEndsWithPlayer();
  const navigate = useNavigate();
  const close = useCallback(() => {
    if (window.history.length > 1) window.history.back();
    else void navigate({ to: '/work/$id', params: { id: workId } });
  }, [navigate, workId]);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const target = await api<Target>(`/video/play/${workId}${unitId ? `?unit=${unitId}` : ''}`);
        // Other places to play it, for when this player cannot: not Muse itself.
        const links = (await api<(PlayLink & { kind?: string })[]>(`/works/${workId}/play`).catch(() => [])).filter((l) => l.kind !== 'muse');
        if (!target.file) { if (live) setLoad({ target, subs: [], links }); return; }
        // One after the other: the decision reads a file Muse has not looked inside yet, and its subtitle tracks come from that.
        const decision = await api<Decision>('/playback/decision', { json: { fileId: target.file.id, profile: browserProfile() } });
        const subs = await api<Sub[]>(`/video/files/${target.file.id}/subtitles`).catch(() => []);
        if (live) setLoad({ target, decision, subs, links });
      } catch (e) {
        if (live) setLoad({ subs: [], links: [], error: (e as Error).message });
      }
    })();
    return () => { live = false; };
  }, [workId, unitId]);

  // The player owns the whole window while it is open.
  useEffect(() => {
    const was = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = was; };
  }, []);

  const { target, decision, subs, links, error } = load;
  if (error) return <Blocked heading="This could not be opened" lines={[error]} links={[]} onClose={close} at={{ workId, unitId }} />;
  if (!target) return <div className="pl" aria-busy="true"><p className="pl-loading">Opening…</p></div>;
  const name = target.unit ? `${target.title} — ${episodeLabel(target.unit)}` : target.title;
  if (!target.file || !decision) {
    return <Blocked title={name} heading={`Muse has no file for this ${target.kind === 'movie' ? 'film' : 'episode'}`} lines={['Once it is in your library it can be played here.']} links={links} onClose={close} at={{ workId: target.workId, unitId: target.unit?.id }} />;
  }
  // A file only this person's chosen quality would convert plays as it is until the player can play converted streams.
  if (!decision.reasons.every((r) => r.code === 'quality')) {
    return (
      <Blocked
        title={name}
        heading="This can’t be played in this browser yet"
        lines={decision.reasons.map((r) => r.message)}
        note="Muse plays files that a browser can play as they are. Converting a file while it plays (transcoding) comes in a later release."
        links={links}
        onClose={close}
        at={{ workId: target.workId, unitId: target.unit?.id }}
      />
    );
  }
  return <Stage target={target as Target & { file: NonNullable<Target['file']> }} decision={decision} subs={subs} links={links} onClose={close} />;
}

/** Why there is nothing to watch, and where else it can be watched. From a queue, the next one in it is a button away. */
function Blocked({ title, heading, lines, note, links, onClose, at }: { title?: string; heading: string; lines: string[]; note?: string; links: PlayLink[]; onClose: () => void; at?: { workId: string; unitId?: string } }) {
  const navigate = useNavigate();
  const queue = useQueue();
  const place = at ? placeOf(queue, at.workId, at.unitId) : -1;
  const queued = place >= 0 ? queue!.items[place + 1] : undefined;
  return (
    <div className="pl pl-blocked" role="alert">
      <div className="pl-blocked-body">
        {title && <p className="pl-blocked-title">{title}</p>}
        <h1>{heading}</h1>
        {lines.length > 0 && <ul>{lines.map((l) => <li key={l}>{l}</li>)}</ul>}
        {note && <p className="pl-blocked-note">{note}</p>}
        <div className="pl-actions">
          {links.map((l) => <a key={l.url} className="pl-btn pl-btn-primary" href={l.url} target="_blank" rel="noreferrer">Play on {l.server}</a>)}
          {queued && <button type="button" className="pl-btn" onClick={() => { setQueue({ ...queue!, index: place + 1 }); void navigate({ ...playLink(queued), replace: true }); }}>Skip to {queueLabel(queued)}</button>}
          <button type="button" className={`pl-btn${links.length ? '' : ' pl-btn-primary'}`} onClick={onClose}>Go back</button>
        </div>
      </div>
    </div>
  );
}

// ---------- The seek bar ----------
function Seek({ time, duration, buffered, onSeek }: { time: number; duration: number; buffered: number; onSeek: (sec: number) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  // A ref, not the state: a quick tap lifts before React has drawn the press, and must still seek.
  const dragging = useRef(false);
  const at = (e: ReactPointerEvent) => {
    const r = bar.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * duration;
  };
  const shown = drag ?? time;
  const pct = (x: number) => `${duration > 0 ? Math.min(100, (x / duration) * 100) : 0}%`;
  return (
    <div
      ref={bar} className="pl-seek" role="slider" tabIndex={0} aria-label="Seek"
      aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(shown)} aria-valuetext={`${clock(shown)} of ${clock(duration)}`}
      onPointerDown={(e) => { if (!duration) return; e.currentTarget.setPointerCapture(e.pointerId); dragging.current = true; setDrag(at(e)); }}
      onPointerMove={(e) => { if (!duration) return; setHover(at(e)); if (dragging.current) setDrag(at(e)); }}
      onPointerUp={(e) => { if (dragging.current) { dragging.current = false; onSeek(at(e)); setDrag(null); } }}
      onPointerCancel={() => { dragging.current = false; setDrag(null); }}
      onPointerLeave={() => setHover(null)}
    >
      <div className="pl-seek-track">
        <div className="pl-seek-buffered" style={{ width: pct(buffered) }} />
        <div className="pl-seek-played" style={{ width: pct(shown) }} />
      </div>
      <div className="pl-seek-head" style={{ left: pct(shown) }} />
      {hover !== null && <output className="pl-seek-tip" style={{ left: pct(hover) }}>{clock(hover)}</output>}
    </div>
  );
}

// ---------- The player itself ----------
type AudioTrackList = { length: number; [i: number]: { enabled: boolean } };

function Stage({ target, decision, subs, links, onClose }: { target: Target & { file: NonNullable<Target['file']> }; decision: Decision; subs: Sub[]; links: PlayLink[]; onClose: () => void }) {
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const cueBox = useRef<HTMLDivElement>(null);
  const [s, setS] = useState({ paused: true, time: 0, duration: (target.file.durationMs ?? 0) / 1000, buffered: 0, volume: 1, muted: false, rate: 1, waiting: true, started: false, ended: false });
  const [failed, setFailed] = useState<string>();
  const [idle, setIdle] = useState(false);
  const [menu, setMenu] = useState(false);
  const [full, setFull] = useState(false);
  const [inPip, setInPip] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [countdown, setCountdown] = useState<number | null>(null);
  const [watched, setWatched] = useState(target.watched);
  const [autoNext, setAutoNext] = useState(pref('autoNext') !== 'off');
  const [audioIdx, setAudioIdx] = useState(decision.audioStreamIndex);
  const textSubs = subs.filter((t) => t.isText && t.url);
  const [subId, setSubId] = useState<string | null>(() => {
    const want = pref('sub');
    return want && want !== 'off' ? textSubs.find((t) => t.language === want)?.id ?? null : null;
  });

  // Where playback stands, kept apart from the element: React has let go of the <video> by the time the player closes.
  const at = useRef({ time: target.positionMs / 1000, paused: true });
  const sync = useCallback(() => {
    const v = video.current;
    if (!v) return;
    at.current = { time: v.currentTime, paused: v.paused };
    let buffered = 0;
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) > buffered) buffered = v.buffered.end(i);
    setS((p) => ({
      paused: v.paused, time: v.currentTime, duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : p.duration, buffered,
      volume: v.volume, muted: v.muted, rate: v.playbackRate, waiting: v.seeking || (v.readyState < 3 && !v.ended), started: p.started || !v.paused, ended: v.ended,
    }));
  }, []);

  // ----- Progress: one playback session per play, reported while it plays and closed when it stops -----
  const session = useRef<Promise<string | undefined> | undefined>(undefined);
  // Muse ended or refused the stream (a playback rule, an admin): playback pauses and says why. Playing again asks anew.
  const [halted, setHalted] = useState<string>();
  const halt = useCallback((why: string) => {
    session.current = undefined;
    setHalted(why);
    video.current?.pause();
    // The reason is drawn on the page: come out of picture-in-picture and full screen, where it would not be seen.
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  }, []);
  const begin = useCallback(() => {
    const v = video.current;
    if (!v || session.current) return;
    setHalted(undefined);
    const durationMs = Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration * 1000) : undefined;
    const sub = subId?.startsWith('e') ? Number(subId.slice(1)) : undefined;
    const mine: Promise<string | undefined> = api<{ id: string }>('/playback/sessions', { json: {
      fileId: target.file.id, ...(target.unit ? { unitId: target.unit.id } : {}), positionMs: Math.round(v.currentTime * 1000), ...(durationMs ? { durationMs } : {}),
      state: 'playing', decision: 'direct play', ...(audioIdx !== null ? { audioStreamIndex: audioIdx } : {}), ...(sub !== undefined ? { subtitleStreamIndex: sub } : {}),
      device: { id: deviceId(), name: 'Web browser', app: 'Muse Web', platform: (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform },
    } }).then((r) => r.id, (e: unknown) => {
      if (session.current !== mine) return undefined; // an earlier play's start: a newer one is under way
      if (e instanceof ApiError && e.status === 429 && (e.body as { code?: string } | undefined)?.code === 'stream-limit') halt(e.message);
      session.current = undefined; // a start that failed is tried again by the next report
      return undefined;
    });
    session.current = mine;
  }, [target, audioIdx, subId, halt]);
  const report = useCallback((kind: 'progress' | 'pause' | 'stop' | 'heartbeat') => {
    const open = session.current;
    if (!open) return;
    if (kind === 'stop') session.current = undefined;
    const v = video.current;
    const now = v ? { time: v.currentTime, paused: v.paused } : at.current;
    const body = kind === 'heartbeat' ? {} : { positionMs: Math.round(now.time * 1000), ...(kind === 'progress' ? { state: now.paused ? 'paused' : 'playing' } : {}) };
    // keepalive: the last report still goes out when the page is closing.
    void open.then((id) => id && api(`/playback/sessions/${id}/${kind}`, { json: body, keepalive: true })).catch((e: unknown) => {
      // The server let the session go (a long pause, a restart): the next report starts a new one. A passing network
      // error keeps it.
      if (session.current !== open || !(e instanceof ApiError) || ![404, 409, 410].includes(e.status)) return;
      const why = (e.body as { session?: { endMessage?: string | null } } | undefined)?.session?.endMessage;
      if (why) halt(why);
      else session.current = undefined;
    });
  }, [halt]);
  const tick = useRef(() => {});
  tick.current = () => {
    const v = video.current;
    if (!v) return;
    if (v.paused) report('heartbeat'); // a paused session stays alive on the server
    else if (session.current) report('progress');
    else begin();
  };
  useEffect(() => {
    const every = setInterval(() => tick.current(), 10_000);
    const leave = () => report('stop');
    window.addEventListener('pagehide', leave);
    return () => { clearInterval(every); window.removeEventListener('pagehide', leave); leave(); };
  }, [report]);

  // ----- Controls that come and go -----
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wake = useCallback(() => {
    setIdle(false);
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setIdle(true), 3000);
  }, []);
  useEffect(() => { wake(); return () => clearTimeout(idleTimer.current); }, [wake, s.paused, menu]);
  const [focusInside, setFocusInside] = useState(false);
  const hidden = idle && !s.paused && !menu && countdown === null && !focusInside;

  useEffect(() => {
    const v = video.current;
    const onFull = () => setFull(document.fullscreenElement === root.current);
    const onPip = () => setInPip(document.pictureInPictureElement === v);
    document.addEventListener('fullscreenchange', onFull);
    v?.addEventListener('enterpictureinpicture', onPip);
    v?.addEventListener('leavepictureinpicture', onPip);
    return () => {
      document.removeEventListener('fullscreenchange', onFull);
      v?.removeEventListener('enterpictureinpicture', onPip);
      v?.removeEventListener('leavepictureinpicture', onPip);
    };
  }, []);

  // ----- Actions -----
  const toggle = () => { const v = video.current; if (v) void (v.paused ? v.play().catch(() => undefined) : v.pause()); };
  const seekTo = (sec: number) => { const v = video.current; if (v) { v.currentTime = Math.min(Math.max(0, sec), Number.isFinite(v.duration) ? v.duration : sec); setCountdown(null); } };
  const skip = (by: number) => seekTo((video.current?.currentTime ?? 0) + by);
  const setVolume = (x: number) => { const v = video.current; if (v) { v.volume = Math.min(1, Math.max(0, x)); v.muted = v.volume === 0; setPref('volume', String(v.volume)); } };
  const mute = () => { const v = video.current; if (v) v.muted = !v.muted; };
  const setRate = (r: number) => { const v = video.current; if (v) { v.playbackRate = r; setPref('rate', String(r)); } };
  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (root.current?.requestFullscreen) void root.current.requestFullscreen().catch(() => undefined);
    else (video.current as { webkitEnterFullscreen?: () => void } | null)?.webkitEnterFullscreen?.(); // iPhone: only the video itself can go full screen
  };
  const canPip = typeof document !== 'undefined' && document.pictureInPictureEnabled;
  const pip = () => { const v = video.current; if (v && canPip) void (document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture()).catch(() => undefined); };
  // Playing from a collection's or playlist's queue (play-queue.tsx), what follows is the queue's next item; otherwise the next episode.
  const queue = useQueue();
  const place = placeOf(queue, target.workId, target.unit?.id);
  const queued = place >= 0 ? queue!.items[place + 1] : undefined;
  const jumpTo = useCallback((index: number) => {
    const q = currentQueue(); // read when it is used: moving on changes the queue, and must not rebuild this handler
    const item = q?.items[index];
    if (!q || !item) return;
    setQueue({ ...q, index });
    void navigate({ ...playLink(item), replace: true });
  }, [navigate]);
  const next = place >= 0 ? (queued ? { label: queueLabel(queued) } : null) : target.next ? { label: episodeLabel(target.next) } : null;
  const goNext = useCallback(() => {
    if (place >= 0) jumpTo(place + 1);
    else if (target.next) void navigate({ to: '/play/$id/$unit', params: { id: target.workId, unit: target.next.unitId }, replace: true });
  }, [navigate, jumpTo, place, target.next, target.workId]);
  const chooseSub = (id: string | null) => { setSubId(id); setPref('sub', id ? subs.find((t) => t.id === id)?.language ?? 'und' : 'off'); };
  const chooseAudio = (t: AudioTrack) => {
    const list = (video.current as { audioTracks?: AudioTrackList } | null)?.audioTracks;
    const at = decision.audio.indexOf(t);
    if (!list || list.length !== decision.audio.length || !t.selectable) return;
    for (let i = 0; i < list.length; i++) list[i]!.enabled = i === at;
    setAudioIdx(t.index);
    if (t.language) setPref('audio', t.language);
  };
  const toggleWatched = async () => {
    const to = !watched;
    setWatched(to);
    try { await api(`/works/${target.workId}/watched`, { method: 'PUT', json: { watched: to, ...(target.unit ? { unitId: target.unit.id } : {}) } }); }
    catch (e) { setWatched(!to); setNotice((e as Error).message); }
  };

  // ----- Subtitles: the browser reads the WebVTT, Muse draws the lines (so they sit clear of the controls) -----
  useEffect(() => {
    const v = video.current;
    const box = cueBox.current;
    if (!v || !box) return;
    box.replaceChildren();
    let active: TextTrack | undefined;
    for (const el of v.querySelectorAll('track')) {
      const on = el.dataset.id === subId;
      el.track.mode = on ? 'hidden' : 'disabled';
      if (on) active = el.track;
    }
    if (!active) return;
    const track = active;
    const draw = () => box.replaceChildren(...[...(track.activeCues ?? [])].map((c) => {
      const p = document.createElement('p');
      p.append((c as VTTCue).getCueAsHTML());
      return p;
    }));
    track.addEventListener('cuechange', draw);
    draw();
    return () => track.removeEventListener('cuechange', draw);
  }, [subId]);

  // ----- Up next -----
  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) { setCountdown(null); goNext(); return; } // once: moving on must not count as another tick
    const t = setTimeout(() => setCountdown((c) => (c === null ? null : c - 1)), 1000);
    return () => clearTimeout(t);
  }, [countdown, goNext]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(undefined), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  // The menu takes focus when it opens and hands it back to its button when it closes.
  const menuBox = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (menu) menuBox.current?.querySelector<HTMLElement>('[aria-checked="true"], button:not(:disabled)')?.focus();
    else if (wasOpen.current) root.current?.querySelector<HTMLElement>('[aria-haspopup="dialog"]')?.focus();
    wasOpen.current = menu;
  }, [menu]);

  // ----- Keyboard -----
  const keys = useRef((_e: KeyboardEvent) => {});
  keys.current = (e) => {
    wake(); // any key brings the controls back, Tab included
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const el = e.target as HTMLElement | null;
    const input = el?.tagName === 'INPUT' ? (el as HTMLInputElement).type : el?.tagName === 'SELECT' || el?.tagName === 'TEXTAREA' ? 'text' : null;
    // Typing belongs to a text field; a slider keeps its arrows and a checkbox its space, and the rest still work.
    if (input && !['range', 'checkbox'].includes(input)) return;
    if (input === 'range' && e.key.startsWith('Arrow')) return;
    if (input === 'checkbox' && e.key === ' ') return;
    if (el?.closest('[role="slider"]') && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    if ((e.key === ' ' || e.key === 'Enter') && (el?.tagName === 'BUTTON' || el?.tagName === 'A')) return;
    const v = video.current;
    if (!v) return;
    const act: Record<string, () => void> = {
      ' ': toggle, k: toggle, ArrowLeft: () => skip(-10), j: () => skip(-10), ArrowRight: () => skip(10), l: () => skip(10),
      ArrowUp: () => setVolume(v.volume + 0.05), ArrowDown: () => setVolume(v.volume - 0.05), m: mute, f: fullscreen, p: pip,
      c: () => chooseSub(subId ? null : textSubs.find((t) => t.language === pref('subLast'))?.id ?? textSubs[0]?.id ?? null),
      n: goNext, Escape: () => { if (menu) setMenu(false); else if (countdown !== null) setCountdown(null); },
      '<': () => setRate(SPEEDS[Math.max(0, SPEEDS.indexOf(v.playbackRate) - 1)] ?? 1), '>': () => setRate(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(v.playbackRate) + 1)] ?? 1),
    };
    const fn = act[e.key.length === 1 ? e.key.toLowerCase() : e.key] ?? (/^\d$/.test(e.key) && Number.isFinite(v.duration) ? () => seekTo((v.duration * Number(e.key)) / 10) : undefined);
    if (!fn) return;
    e.preventDefault();
    fn();
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
  useEffect(() => { if (subId) setPref('subLast', subs.find((t) => t.id === subId)?.language ?? ''); }, [subId, subs]);

  const onLoaded = () => {
    const v = video.current;
    if (!v) return;
    const volume = Number(pref('volume') ?? '1');
    if (volume >= 0 && volume <= 1) v.volume = volume;
    const rate = Number(pref('rate') ?? '1');
    if (SPEEDS.includes(rate)) v.playbackRate = rate;
    // Pick up where this person left off, unless that is the very start or the very end.
    const at = target.positionMs / 1000;
    if (at > 5 && (!Number.isFinite(v.duration) || at < v.duration - 10)) {
      v.currentTime = at;
      setNotice(`Resumed at ${clock(at)}`);
    }
    // The audio language chosen last time, where the browser can switch tracks itself.
    const wanted = decision.audio.find((t) => t.selectable && t.language === pref('audio') && t.index !== audioIdx);
    if (wanted) chooseAudio(wanted);
    void v.play().catch(() => undefined); // a browser may refuse to start without a click: the play button is there
    sync();
  };

  if (failed) {
    return <Blocked at={{ workId: target.workId, unitId: target.unit?.id }} title={target.title} heading="This browser could not play this file" lines={[failed]} note="The file looked playable but the browser gave up on it. It may be damaged, or use a variant of its format this browser does not handle." links={links} onClose={onClose} />;
  }

  const audioLocked = decision.audio.some((t) => t.playable && !t.selectable);
  return (
    <div ref={root} className="pl" data-hidden={hidden || undefined} onPointerMove={wake} onPointerDown={wake}
      onFocus={(e) => { wake(); setFocusInside(e.target instanceof HTMLElement && e.target.matches(':focus-visible') && Boolean(e.target.closest('.pl-top, .pl-bar'))); }}
      onBlur={() => setFocusInside(false)}>
      <video
        ref={video} className="pl-video" src={`api/video/files/${target.file.id}/stream`} playsInline preload="auto"
        onClick={toggle} onDoubleClick={fullscreen}
        onLoadedMetadata={onLoaded} onTimeUpdate={sync} onDurationChange={sync} onProgress={sync} onVolumeChange={sync} onRateChange={sync}
        onWaiting={sync} onCanPlay={sync} onSeeking={sync}
        onPlaying={() => {
          sync();
          // Playing again after a pause says so at once, so a session Muse ended meanwhile is heard of now, not mid-scene.
          if (session.current) report('progress'); else begin();
          setCountdown(null);
        }}
        onPause={() => { sync(); if (!video.current?.ended) report('pause'); }}
        onSeeked={() => { sync(); report('progress'); }}
        onEnded={() => { sync(); report('stop'); if (next && autoNext) setCountdown(UP_NEXT_SEC); }}
        onError={() => setFailed(video.current?.error?.message || 'The browser reported a playback error.')}
      >
        {textSubs.map((t) => <track key={t.id} data-id={t.id} kind="subtitles" src={rel(t.url!)} srcLang={t.language ?? 'und'} label={languageName(t.language)} />)}
      </video>
      <div ref={cueBox} className="pl-cues" />
      {s.waiting && !s.ended && <div className="pl-wait" role="status" aria-label="Loading" />}
      {s.paused && !s.started && !s.waiting && <button type="button" className="pl-start" onClick={toggle} aria-label="Play">{I.play}</button>}
      {inPip && <p className="pl-loading">Playing in picture-in-picture</p>}

      <header className="pl-top">
        <button type="button" className="pl-icon" onClick={onClose} aria-label="Back" title="Back">{I.close}</button>
        <div className="pl-title">
          <strong>{target.title}</strong>
          <span>{target.unit ? episodeLabel(target.unit) : target.year}</span>
        </div>
      </header>

      {notice && (
        <p className="pl-notice" role="status">
          {notice}
          {notice.startsWith('Resumed') && <button type="button" onClick={() => { seekTo(0); setNotice(undefined); }}>Start from the beginning</button>}
        </p>
      )}

      {halted && (
        <div className="pl-halted" role="alertdialog" aria-label="Playback stopped" aria-describedby="pl-halted-why">
          <p id="pl-halted-why">{halted}</p>
          <div className="pl-actions">
            <button type="button" className="pl-btn pl-btn-primary" autoFocus
              onClick={() => { void video.current?.play(); document.querySelector<HTMLElement>('.pl-bar button')?.focus(); }}>Keep watching</button>
            <button type="button" className="pl-btn" onClick={onClose}>Go back</button>
          </div>
        </div>
      )}

      {countdown !== null && next && (
        <aside className="pl-upnext" aria-live="polite">
          <p className="pl-eyebrow">Up next in {countdown}</p>
          <p className="pl-upnext-title">{next.label}</p>
          <div className="pl-actions">
            <button type="button" className="pl-btn pl-btn-primary" onClick={goNext}>Play now</button>
            <button type="button" className="pl-btn" onClick={() => setCountdown(null)}>Cancel</button>
          </div>
        </aside>
      )}

      {menu && (
        <div className="pl-menu" role="dialog" aria-label="Audio, subtitles and speed" ref={menuBox}>
          <section role="radiogroup" aria-labelledby="pl-menu-audio">
            <h2 id="pl-menu-audio">Audio</h2>
            {decision.audio.length === 0 && <p className="pl-menu-note">This file has no sound.</p>}
            {decision.audio.map((t) => (
              <button key={t.index} type="button" role="radio" aria-checked={t.index === audioIdx} disabled={!t.selectable && t.index !== audioIdx} onClick={() => chooseAudio(t)}>
                <i>{t.index === audioIdx && I.check}</i>
                <span>{languageName(t.language)}{t.title ? ` · ${t.title}` : ''}</span>
                <small>{[CODEC[t.codec ?? ''] ?? t.codec?.toUpperCase(), channelName(t.channels)].filter(Boolean).join(' ')}{t.playable ? '' : ' · not playable here'}</small>
              </button>
            ))}
            {audioLocked && <p className="pl-menu-note">This browser plays only a file’s first audio track. The others need transcoding, which Muse cannot do yet.</p>}
          </section>
          <section role="radiogroup" aria-labelledby="pl-menu-subs">
            <h2 id="pl-menu-subs">Subtitles</h2>
            <button type="button" role="radio" aria-checked={subId === null} onClick={() => chooseSub(null)}><i>{subId === null && I.check}</i><span>Off</span></button>
            {subs.map((t) => (
              <button key={t.id} type="button" role="radio" aria-checked={t.id === subId} disabled={!t.isText} onClick={() => chooseSub(t.id)}>
                <i>{t.id === subId && I.check}</i>
                <span>{languageName(t.language)}{t.title ? ` · ${t.title}` : ''}</span>
                <small>{[t.isForced && 'Forced', t.isHearingImpaired && 'SDH', t.isText ? (t.source === 'file' ? 'File' : 'In the video') : 'Picture subtitles'].filter(Boolean).join(' · ')}</small>
              </button>
            ))}
            {subs.some((t) => !t.isText) && <p className="pl-menu-note">Picture subtitles (from discs) need transcoding, which Muse cannot do yet.</p>}
          </section>
          <section>
            <h2>Speed</h2>
            <div className="pl-speeds" role="radiogroup" aria-label="Playback speed">
              {SPEEDS.map((r) => <button key={r} type="button" role="radio" aria-checked={s.rate === r} onClick={() => setRate(r)}>{r}×</button>)}
            </div>
          </section>
          <QueueSection place={place} onJump={jumpTo} />
          <section>
            {next && (
              <label className="pl-check">
                <input type="checkbox" checked={autoNext} onChange={(e) => { setAutoNext(e.target.checked); setPref('autoNext', e.target.checked ? 'on' : 'off'); }} />
                {place >= 0 ? 'Play the next in the queue automatically' : 'Play the next episode automatically'}
              </label>
            )}
            <button type="button" onClick={() => void toggleWatched()}><i>{watched && I.check}</i><span>{watched ? 'Watched' : 'Mark as watched'}</span></button>
          </section>
          <p className="pl-keys"><kbd>Space</kbd> play · <kbd>←</kbd><kbd>→</kbd> 10 s · <kbd>↑</kbd><kbd>↓</kbd> volume · <kbd>M</kbd> mute · <kbd>C</kbd> subtitles · <kbd>F</kbd> full screen · <kbd>P</kbd> picture-in-picture · <kbd>N</kbd> next · <kbd>0</kbd>–<kbd>9</kbd> jump</p>
        </div>
      )}

      <footer className="pl-bar">
        <Seek time={s.time} duration={s.duration} buffered={s.buffered} onSeek={seekTo} />
        <div className="pl-row">
          <button type="button" className="pl-icon" onClick={toggle} aria-label={s.paused ? 'Play' : 'Pause'} title={s.paused ? 'Play (Space)' : 'Pause (Space)'}>{s.paused ? I.play : I.pause}</button>
          <button type="button" className="pl-icon" onClick={() => skip(-10)} aria-label="Back 10 seconds" title="Back 10 seconds (←)">{I.back}</button>
          <button type="button" className="pl-icon" onClick={() => skip(10)} aria-label="Forward 10 seconds" title="Forward 10 seconds (→)">{I.forward}</button>
          {next && <button type="button" className="pl-icon" onClick={goNext} aria-label={place >= 0 ? 'Next in the queue' : 'Next episode'} title={`Next: ${next.label} (N)`}>{I.next}</button>}
          <button type="button" className="pl-icon" onClick={mute} aria-label={s.muted ? 'Unmute' : 'Mute'} title="Mute (M)">{s.muted || s.volume === 0 ? I.muted : I.volume}</button>
          <input className="pl-volume" type="range" min={0} max={1} step={0.01} value={s.muted ? 0 : s.volume} onChange={(e) => setVolume(Number(e.target.value))} aria-label="Volume" />
          <p className="pl-time"><span>{clock(s.time)}</span> / {clock(s.duration)}</p>
          <span className="pl-gap" />
          {s.rate !== 1 && <span className="pl-rate">{s.rate}×</span>}
          <button type="button" className="pl-icon" onClick={() => setMenu((m) => !m)} aria-label="Audio, subtitles and speed" aria-haspopup="dialog" aria-expanded={menu} title="Audio, subtitles and speed">{I.tracks}</button>
          {canPip && <button type="button" className="pl-icon" onClick={pip} aria-label="Picture-in-picture" title="Picture-in-picture (P)">{I.pip}</button>}
          <button type="button" className="pl-icon" onClick={fullscreen} aria-label={full ? 'Leave full screen' : 'Full screen'} title="Full screen (F)">{full ? I.window : I.full}</button>
        </div>
      </footer>
    </div>
  );
}
