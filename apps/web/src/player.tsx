// Muse's own video player: a file the browser can play as it is (direct play) or a stream Muse converts while it
// plays, with resume, quality, audio and subtitle tracks, speed, picture-in-picture, keyboard shortcuts and the next
// episode. Progress goes to the playback session API, which keeps watched state. A file that cannot be played gets a
// plain explanation, not a spinner.
import './player.css';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError, bytes } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { FindSubtitles } from './play-subtitles.tsx';
import { SLEEP_MINUTES, setSleep, useSleep } from './play-sleep.ts';
import { currentQueue, placeOf, playLink, queueLabel, QueueSection, setQueue, useQueue, useQueueEndsWithPlayer } from './play-queue.tsx';
import { airplay, castTo, chromecastOffered, loadCastSender, RECEIVER_PROFILE, type CastLink, type Remote } from './player-cast.ts';
import { browserProfile } from './player-profile.ts';
import { playHls, type StreamError, playsHlsItself } from './player-stream.ts';

type Target = {
  workId: string; kind: 'movie' | 'series'; title: string; year: number | null;
  unit: { id: string; season: number; episode: number; title: string | null } | null;
  file: { id: string; durationMs: number | null } | null;
  positionMs: number; watched: boolean;
  extra?: boolean; // a trailer or other extra of the title: it has no watched state of its own
  next: { unitId: string; season: number; episode: number; title: string | null } | null;
  versions?: { fileId: string; label: string; size: number }[];
};
type AudioTrack = { index: number; codec: string | null; language: string | null; title: string | null; channels: number | null; isDefault: boolean; playable: boolean; selectable: boolean };
/** The person's playback choices (Settings → Audio and subtitles), as the decision returns them for this device. */
type SkipChoice = 'off' | 'ask' | 'auto';
type Preferences = {
  autoPlayNext: boolean; skipBackSeconds: number; skipForwardSeconds: number; subtitleSize: string; subtitleColor: string; subtitleBackground: string;
  skipIntro: SkipChoice; skipCredits: SkipChoice; skipRecap: SkipChoice; skipPreview: SkipChoice;
};
/** A file's chapters, and the parts a viewer may want to skip; `fixed` is the kinds an admin set or cleared by hand. */
type SegmentKind = 'intro' | 'credits' | 'recap' | 'preview';
type Segment = { kind: SegmentKind; startMs: number; endMs: number; source: 'file' | 'detected' | 'manual' };
type Chapter = { startMs: number; endMs: number; title: string | null };
type Markers = { chapters: Chapter[]; segments: Segment[]; fixed: SegmentKind[] };
const SEGMENT: Record<SegmentKind, { name: string; choice: 'skipIntro' | 'skipCredits' | 'skipRecap' | 'skipPreview' }> = {
  intro: { name: 'intro', choice: 'skipIntro' }, credits: { name: 'credits', choice: 'skipCredits' },
  recap: { name: 'recap', choice: 'skipRecap' }, preview: { name: 'preview', choice: 'skipPreview' },
};
const SOURCE = { file: 'from the chapter’s name', detected: 'found by its sound', manual: 'set by hand' };
type Decision = {
  decision: 'direct play' | 'remux' | 'transcode audio' | 'transcode'; reasons: { code: string; message: string }[]; refusal: string | null;
  convert: object | null; mayConvert: boolean; canEncode: boolean; bitrateKbps: number | null; videoHeight: number | null; audioStreamIndex: number | null; audio: AudioTrack[];
  selected: { subtitleStreamIndex: number | null }; quality: { maxKbps: number | null }; preferences: Preferences;
  /** What this person picked for this title before, in a player: followed over their general choices. */
  remembered: { audioLanguage?: string; subtitleLanguage?: string }; container: string;
};
/** A stream Muse is converting for this player. */
type Converted = { id: string; playlist: string; decision: 'remux' | 'transcode audio' | 'transcode'; height: number | null; burnSubtitleStreamIndex: number | null };
/** null: the file's own quality. A number: the most the stream may use, in kbps. auto: Muse picks by the connection's measured speed. */
type Quality = number | 'auto' | null;
type Sub = { id: string; source: 'embedded' | 'file'; language: string | null; title: string | null; codec: string | null; isForced: boolean; isHearingImpaired: boolean; isText: boolean; isImage: boolean; url: string | null };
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
/** A track's language as the server keeps a choice by it, or undefined where the track does not say. */
const choiceCode = (l: string | null | undefined) => (l && /^[a-z]{2,3}$/.test(l) && l !== 'und' ? l : undefined);
/** Whether two codes name one language: "en", "eng" and "en-GB" do, as the browser's own table has it. */
// (A track that does not say its language is nobody's; Bokmål and Nynorsk both answer to "Norwegian".)
// Safari's older names for the same things: full screen before 16.4, and on an iPhone, where only the video itself
// goes full screen and picture-in-picture is a "presentation mode".
type OldDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };
type OldVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void; webkitExitFullscreen?: () => void; webkitDisplayingFullscreen?: boolean;
  webkitSupportsPresentationMode?: (mode: string) => boolean; webkitSetPresentationMode?: (mode: string) => void; webkitPresentationMode?: string;
};
const fullElement = () => document.fullscreenElement ?? (document as OldDocument).webkitFullscreenElement ?? null;
const CAN_PIP = typeof document !== 'undefined'
  && (document.pictureInPictureEnabled || Boolean((document.createElement('video') as OldVideo).webkitSupportsPresentationMode?.('picture-in-picture')));
const tongue = (l: string | null | undefined) => {
  if (!l || l === 'und') return undefined;
  try { const t = new Intl.Locale(l).maximize().language; return t === 'nb' || t === 'nn' ? 'no' : t; } catch { return undefined; }
};
const sameLanguage = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && (a === b || (tongue(a) !== undefined && tongue(a) === tongue(b))));
/** A file with no chapters of its own is offered in this many equal parts, when it is long enough to want them. */
const PARTS = 8, PARTS_FROM_SEC = 20 * 60;
const SUB_STEP = 0.25, SUB_MOST = 30;
/** How many times a stream that broke off is started again before the player says so (about 15 seconds in all). */
const RETRIES = 5;
function deviceId() {
  let id = pref('device');
  if (!id) {
    id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `web-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    setPref('device', id);
  }
  return id;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
/** The qualities offered below the file's own: [kbps, picture height], as the server sizes them. */
const LADDER: [number, number][] = [[12_000, 1080], [8000, 1080], [4000, 720], [2000, 480], [1000, 360]];
const mbps = (kbps: number) => `${kbps >= 10_000 || kbps % 1000 === 0 ? Math.round(kbps / 1000) : (kbps / 1000).toFixed(1)} Mbps`;
const UP_NEXT_SEC = 10;

// ---------- Icons: 22px, drawn for the player ----------
const line = (d: ReactNode) => <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>;
const solid = (d: ReactNode) => <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">{d}</svg>;
const count = (n: number) => <text x="12" y="13.4" fontSize="7" fontWeight="700" textAnchor="middle" dominantBaseline="central" fill="currentColor" stroke="none">{n}</text>;
const I = {
  play: solid(<path d="M7 4.6v14.8a.8.8 0 0 0 1.2.7l12.4-7.4a.8.8 0 0 0 0-1.4L8.2 3.9a.8.8 0 0 0-1.2.7Z" />),
  pause: solid(<path d="M6.5 4h3.6v16H6.5zM13.9 4h3.6v16h-3.6z" />),
  back: (n: number) => line(<><path d="M12 6a7.4 7.4 0 1 1-7.4 7.4" /><path d="M12 2.6 8.6 6 12 9.4" />{count(n)}</>),
  forward: (n: number) => line(<><path d="M12 6a7.4 7.4 0 1 0 7.4 7.4" /><path d="M12 2.6 15.4 6 12 9.4" />{count(n)}</>),
  next: <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M5 5.2v13.6a.7.7 0 0 0 1.1.6L16 12.6a.7.7 0 0 0 0-1.2L6.1 4.6a.7.7 0 0 0-1.1.6Z" /><path d="M19 5v14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>,
  volume: line(<><path d="M4 9.5v5h3.6l4.9 4V5.5l-4.9 4H4Z" /><path d="M16 9a4.2 4.2 0 0 1 0 6M18.6 6.4a8 8 0 0 1 0 11.2" /></>),
  muted: line(<><path d="M4 9.5v5h3.6l4.9 4V5.5l-4.9 4H4Z" /><path d="m16.5 9.5 5 5m0-5-5 5" /></>),
  tracks: line(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 11.5h3.5M13.5 11.5H17M7 15h6M16 15h1" /></>),
  cast: line(<><path d="M3 8.5V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5.5" /><path d="M3 12.2A6.8 6.8 0 0 1 9.8 19M3 15.6A3.4 3.4 0 0 1 6.4 19" /><circle cx="3.4" cy="18.6" r="0.7" fill="currentColor" stroke="none" /></>),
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

/** What the viewer had chosen when a file is opened again another way, so the change is not theirs to notice. */
type Chosen = { quality: Quality; audioIdx: number | null; audioConvert: boolean; subId: string | null };

function PlayerView({ workId, unitId }: { workId: string; unitId?: string }) {
  const [load, setLoad] = useState<Loaded>({ subs: [], links: [] });
  // Asked for again after it stopped: opened afresh, at the place it had reached.
  const [again, setAgain] = useState<{ n: number; at?: number; refused?: 'file' | 'streams'; chosen?: Chosen; file?: string; paused?: boolean }>({ n: 0 });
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
        const target = await api<Target>(`/video/play/${workId}?${new URLSearchParams({ ...(unitId ? { unit: unitId } : {}), ...(again.file ? { file: again.file } : {}) })}`);
        // Other places to play it, for when this player cannot: not Muse itself.
        const links = (await api<(PlayLink & { kind?: string })[]>(`/works/${workId}/play`).catch(() => [])).filter((l) => l.kind !== 'muse');
        if (again.at) target.positionMs = Math.round(again.at * 1000);
        if (!target.file) { if (live) setLoad({ target, subs: [], links }); return; }
        // One after the other: the decision reads a file Muse has not looked inside yet, and its subtitle tracks come from that.
        const decision = await api<Decision>('/playback/decision', { json: { fileId: target.file.id, profile: { ...await browserProfile(), refused: again.refused }, deviceId: deviceId() } });
        const subs = await api<Sub[]>(`/video/files/${target.file.id}/subtitles`).catch(() => []);
        if (live) setLoad({ target, decision, subs, links });
      } catch (e) {
        if (live) setLoad({ subs: [], links: [], error: (e as Error).message });
      }
    })();
    return () => { live = false; };
  }, [workId, unitId, again]);

  // The player owns the whole window while it is open.
  useEffect(() => {
    const was = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = was; };
  }, []);

  const { target, decision, subs, links, error } = load;
  if (error) return <Blocked heading="This could not be opened" lines={[error]} links={[]} onClose={close} at={{ workId, unitId }} onAgain={() => { setLoad({ subs: [], links: [] }); setAgain((a) => ({ ...a, n: a.n + 1 })); }} />;
  if (!target) return <div className="pl" aria-busy="true"><p className="pl-loading">Opening…</p></div>;
  const name = target.unit ? `${target.title} — ${episodeLabel(target.unit)}` : target.title;
  if (!target.file || !decision) {
    return <Blocked title={name} heading={`Muse has no file for this ${target.kind === 'movie' ? 'film' : 'episode'}`} lines={['Once it is in your library it can be played here.']} links={links} onClose={close} at={{ workId: target.workId, unitId: target.unit?.id }} />;
  }
  // Refused by a rule on this person (converting is turned off for them), a file Muse cannot read at all, or one that
  // needs converting in a browser that cannot play what Muse converts to.
  if (decision.refusal || (decision.decision !== 'direct play' && !decision.convert)) {
    return (
      <Blocked
        title={name}
        heading={decision.refusal ? 'This can’t be played on your account' : decision.reasons.some((r) => r.code === 'unreadable') ? 'Muse could not read this file' : 'This can’t be played in this browser'}
        lines={decision.refusal ? [decision.refusal] : decision.reasons.filter((r) => !r.code.endsWith('-copy')).map((r) => r.message)}
        note={decision.refusal ? 'Whoever runs this server can change that for you in Settings, under People.' : undefined}
        links={links}
        onClose={close}
        at={{ workId: target.workId, unitId: target.unit?.id }}
      />
    );
  }
  return <Stage target={target as Target & { file: NonNullable<Target['file']> }} decision={decision} subs={subs} links={links} onClose={close}
    onSubs={(now) => setLoad((l) => (l.target === target ? { ...l, subs: now } : l))}
    refused={again.refused} chosen={again.chosen} onAgain={(at, refused, chosen) => { setLoad({ subs: [], links: [] }); setAgain((a) => ({ n: a.n + 1, at, refused, chosen, file: target.file!.id })); }}
    paused={again.paused} onVersion={(file, at, paused) => { setLoad({ subs: [], links: [] }); setAgain((a) => ({ n: a.n + 1, at, file, paused })); }} />;
}

/** Why there is nothing to watch, and where else it can be watched. From a queue, the next one in it is a button away. */
function Blocked({ title, heading, lines, note, links, onClose, onAgain, at }: { title?: string; heading: string; lines: string[]; note?: string; links: PlayLink[]; onClose: () => void; onAgain?: () => void; at?: { workId: string; unitId?: string } }) {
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
          {onAgain && <button type="button" className="pl-btn pl-btn-primary" onClick={onAgain}>Try again</button>}
          {links.map((l) => <a key={l.url} className="pl-btn pl-btn-primary" href={l.url} target="_blank" rel="noreferrer">Play on {l.server}</a>)}
          {queued && <button type="button" className="pl-btn" onClick={() => { setQueue({ ...queue!, index: place + 1 }); void navigate({ ...playLink(queued), replace: true }); }}>Skip to {queueLabel(queued)}</button>}
          <button type="button" className={`pl-btn${links.length || onAgain ? '' : ' pl-btn-primary'}`} onClick={onClose}>Go back</button>
        </div>
      </div>
    </div>
  );
}

// ---------- The seek bar ----------
type Previews = { ready: boolean; pending?: boolean; intervalSec: number; width: number; height: number; cols: number; rows: number; sheets: number; count: number; sheetUrl: string };

/** The picture of the film at `sec`, as the styles that cut it out of its sheet, drawn `scale` times its size. */
function shot(previews: Previews, sec: number, scale = 1) {
  const per = previews.cols * previews.rows;
  const i = Math.max(0, Math.min(previews.count - 1, Math.floor(sec / previews.intervalSec)));
  const [col, row] = [(i % per) % previews.cols, Math.floor((i % per) / previews.cols)];
  return {
    width: Math.round(previews.width * scale), height: Math.floor(previews.height * scale), // Without its first slash: Muse may be served under a path (https://host/muse/), as the `api` helper allows for.
    backgroundImage: `url(${previews.sheetUrl.slice(1).replace('{n}', String(Math.floor(i / per)))})`,
    backgroundPosition: `-${col * previews.width * scale}px -${row * previews.height * scale}px`,
    backgroundSize: `${previews.cols * previews.width * scale}px auto`,
  };
}

function usePreviews(fileId: string) {
  // Small pictures of the film, shown over the bar where the pointer is. A file that has none yet gets them made by
  // asking, so ask again now and then while it plays.
  const [previews, setPreviews] = useState<Previews | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined, gone = false, asked = 0;
    const ask = async () => {
      const p = await api<Previews>(`/video/files/${fileId}/trickplay`).catch(() => null);
      if (gone) return;
      if (p?.ready) return setPreviews(p);
      // An episode's are made in seconds, a long film's in a minute or two. None are coming (turned off, or the file
      // cannot be read), or twenty minutes have gone by: stop asking.
      if (p?.pending !== false && asked++ < 40) timer = setTimeout(() => void ask(), asked <= 3 ? 4000 : 30_000);
    };
    setPreviews(null);
    void ask();
    return () => { gone = true; clearTimeout(timer); };
  }, [fileId]);
  return previews;
}

function Seek({ previews, time, duration, buffered, chapters, onSeek }: { previews: Previews | null; time: number; duration: number; buffered: number; chapters: Chapter[]; onSeek: (sec: number) => void }) {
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
  const chapterAt = (sec: number) => chapters.find((c) => sec * 1000 >= c.startMs && sec * 1000 < c.endMs)?.title;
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
        {/* Where each chapter starts: a gap in the bar. */}
        {chapters.filter((c) => c.startMs > 0 && c.startMs < duration * 1000).map((c) => <i key={c.startMs} className="pl-seek-mark" style={{ left: pct(c.startMs / 1000) }} />)}
      </div>
      <div className="pl-seek-head" style={{ left: pct(shown) }} />
      {hover !== null && previews && <div className="pl-seek-preview" style={{ left: `clamp(${previews.width / 2}px, ${pct(hover)}, calc(100% - ${previews.width / 2}px))`, ...shot(previews, hover) }} />}
      {hover !== null && <output className="pl-seek-tip" style={{ left: pct(hover) }}>{chapterAt(hover) && <b>{chapterAt(hover)}</b>}{clock(hover)}</output>}
    </div>
  );
}

// ---------- The player itself ----------
type AudioTrackList = { length: number; [i: number]: { enabled: boolean } };

function Stage({ target, decision, subs, links, refused, chosen, paused, onClose, onAgain, onVersion, onSubs }: { onSubs: (subs: Sub[]) => void; onVersion: (fileId: string, atSec: number, paused: boolean) => void; paused?: boolean; refused?: 'file' | 'streams'; chosen?: Chosen; target: Target & { file: NonNullable<Target['file']> }; decision: Decision; subs: Sub[]; links: PlayLink[]; onClose: () => void; onAgain: (atSec: number, refused?: 'file' | 'streams', chosen?: Chosen) => void }) {
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const cueBox = useRef<HTMLDivElement>(null);
  const [s, setS] = useState({ paused: true, time: 0, duration: (target.file.durationMs ?? 0) / 1000, buffered: 0, volume: 1, muted: false, rate: 1, waiting: true, started: false, ended: false, loaded: false });
  const [failed, setFailed] = useState<{ heading: string; line: string; note?: string; again?: boolean }>();
  // The stream broke off and is being started again: said on screen while it is.
  const [recovering, setRecovering] = useState<false | 'again' | 'offline'>(false);
  const [idle, setIdle] = useState(false);
  const [menu, setMenu] = useState<false | 'settings' | 'cast'>(false);
  const [full, setFull] = useState(false);
  const [inPip, setInPip] = useState(false);
  const [notice, setNotice] = useState<string>();
  // Playing on another screen: what it fetches, and through what.
  const [casting, setCasting] = useState<{ via: 'airplay' | 'chromecast'; link: CastLink; transcodeId?: string; device?: string } | null>(null);
  const [castBusy, setCastBusy] = useState(false);
  const [castNote, setCastNote] = useState<string>();
  const [sender, setSender] = useState<boolean>(); // Google's Cast script: not asked for yet, loaded, or failed
  const [wireless, setWireless] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [watched, setWatched] = useState(target.watched);
  const prefs = decision.preferences;
  const [autoNext, setAutoNext] = useState(prefs.autoPlayNext);
  const admin = canDo(useMe(), 'admin');
  const [markers, setMarkers] = useState<Markers>({ chapters: [], segments: [], fixed: [] });
  const previews = usePreviews(target.file.id);
  useEffect(() => {
    let live = true;
    api<Markers>(`/video/files/${target.file.id}/markers`).then((m) => { if (live) setMarkers(m); }, () => undefined); // none: it plays without them
    return () => { live = false; };
  }, [target.file.id]);
  const [audioIdx, setAudioIdx] = useState(chosen ? chosen.audioIdx : decision.audioStreamIndex);
  const textSubs = subs.filter((t) => t.isText && t.url);
  // What this person picked for this title before (in any player) comes first, so it carries to the next episode;
  // otherwise it is the track their choices in Settings pick in this file.
  const [subId, setSubId] = useState<string | null>(() => {
    if (chosen) return chosen.subId;
    const here = decision.remembered.subtitleLanguage;
    if (here === 'off') return null;
    // (Subtitles in a file beside the video are only known here; the server's pick below covers those inside it.)
    const mine = here ? textSubs.filter((t) => sameLanguage(t.language, here)) : [];
    const beside = (mine.find((t) => !t.isForced && !t.isHearingImpaired) ?? mine[0])?.id;
    if (beside) return beside;
    // (A picture track is only picked there when this person lets Muse draw subtitles into the video, and is only
    // followed here when Muse can.)
    const want = decision.selected.subtitleStreamIndex;
    const picked = want === null ? undefined : subs.find((t) => t.id === `e${want}`);
    return picked && ((picked.isText && picked.url) || (picked.isImage && decision.convert && decision.mayConvert && decision.canEncode)) ? picked.id : null;
  });

  // ----- What plays: the file itself, or a stream Muse converts -----
  // The file plays as it is when nothing but the person's chosen quality stands in the way and they pick the original.
  const directOk = decision.reasons.every((r) => r.code === 'quality');
  // It starts at the quality this person chose for where they are, when the file is above it.
  const [quality, setQuality] = useState<Quality>(chosen ? chosen.quality : decision.reasons.some((r) => r.code === 'quality') ? decision.quality.maxKbps : null);
  // A limit on their account for watching away from home: the best they can have is below the file's own quality.
  const limited = decision.reasons.some((r) => r.code === 'bitrate-limit');
  // Converted streams are on offer: this browser plays them, and this person's rules allow converting.
  const converts = Boolean(decision.convert) && decision.mayConvert;
  const [autoKbps, setAutoKbps] = useState<number | null>(null);
  const cap = quality === 'auto' ? autoKbps : quality;
  // An audio track the browser cannot switch to inside the file: Muse sends a stream with that track instead.
  const [audioConvert, setAudioConvert] = useState(chosen?.audioConvert ?? false);
  // Subtitles that are pictures (from a disc) cannot be laid over the video by the browser: Muse draws the chosen
  // track into the picture, which means converting it.
  const canBurn = converts && decision.canEncode;
  const chosenSub = subs.find((t) => t.id === subId);
  const burn = canBurn && chosenSub?.isImage && chosenSub.source === 'embedded' ? Number(chosenSub.id.slice(1)) : null;
  const direct = directOk && cap === null && !audioConvert && burn === null;
  const [converted, setConverted] = useState<Converted>();
  const [attempt, setAttempt] = useState(0);
  const streamId = useRef<string | undefined>(undefined);
  const start = target.positionMs / 1000;
  // Where the next source starts: at first where this person left off (unless that is the very start or the very end), later where the last one stopped.
  const resumeAt = useRef(start > 5 && (!target.file.durationMs || start < target.file.durationMs / 1000 - 10) ? start : 0);
  const loads = useRef(0);
  const wasPlaying = useRef(!paused);
  const retries = useRef(0);
  const good = useRef<{ quality: Quality; autoKbps: number | null; audioIdx: number | null; audioConvert: boolean; burn: number | null; subId: string | null } | undefined>(undefined);
  // The last stream being let go of: the next one waits for that, so it never finds the server still at its limit.
  const dropping = useRef<Promise<unknown>>(Promise.resolve());
  const loadedFor = useRef('');

  // Where playback stands, kept apart from the element: React has let go of the <video> by the time the player closes.
  const at = useRef({ time: target.positionMs / 1000, paused: true });
  // A Chromecast playing this: the place and the controls are the device's, not this page's <video>.
  const remote = useRef<Remote | undefined>(undefined);
  const sync = useCallback(() => {
    const v = video.current;
    if (!v || remote.current) return;
    // Between two sources the element is empty and says 0:00; the place is still where the last one stopped.
    if (v.readyState > 0) at.current = { time: v.currentTime, paused: v.paused };
    let buffered = 0;
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) > buffered) buffered = v.buffered.end(i);
    setS((p) => ({
      paused: v.paused, time: v.currentTime, duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : p.duration, buffered,
      volume: v.volume, muted: v.muted, rate: v.playbackRate, waiting: v.seeking || (v.readyState < 3 && !v.ended), started: p.started || !v.paused, ended: v.ended, loaded: v.readyState > 0,
    }));
  }, []);

  // ----- Progress: one playback session per play, reported while it plays and closed when it stops -----
  const session = useRef<Promise<string | undefined> | undefined>(undefined);
  // Muse ended or refused the stream (a playback rule, an admin): playback pauses and says why. Playing again asks anew.
  const [halted, setHalted] = useState<string>();
  const haltedNow = useRef(false);
  haltedNow.current = Boolean(halted);
  const halt = useCallback((why: string) => {
    session.current = undefined;
    setHalted(why);
    video.current?.pause();
    // The reason is drawn on the page: come out of picture-in-picture and full screen, where it would not be seen.
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    if (fullElement()) void (document.exitFullscreen ? document.exitFullscreen().catch(() => {}) : (document as OldDocument).webkitExitFullscreen?.());
    const v = video.current as OldVideo | null;
    if (v?.webkitDisplayingFullscreen) v.webkitExitFullscreen?.(); // an iPhone's own full screen
  }, []);
  const begin = useCallback(() => {
    const v = video.current;
    if (!v || session.current) return;
    setHalted(undefined);
    const durationMs = Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration * 1000) : undefined;
    const sub = subId?.startsWith('e') ? Number(subId.slice(1)) : undefined;
    const mine: Promise<string | undefined> = api<{ id: string }>('/playback/sessions', { json: {
      fileId: target.file.id, ...(target.unit ? { unitId: target.unit.id } : {}), positionMs: Math.round((remote.current ? at.current.time : v.currentTime) * 1000), ...(durationMs ? { durationMs } : {}),
      state: 'playing', ...(streamId.current ? { transcodeId: streamId.current } : { decision: 'direct play' }), ...(audioIdx !== null ? { audioStreamIndex: audioIdx } : {}), ...(sub !== undefined ? { subtitleStreamIndex: sub } : {}),
      device: { id: deviceId(), name: 'Web browser', app: 'Muse Web', platform: (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform },
    } }).then((r) => r.id, (e: unknown) => {
      if (session.current !== mine) return undefined; // an earlier play's start: a newer one is under way
      // Refused for a reason that trying again will not change (too many streams, outside set hours, a rule on the
      // account): say why and stop, rather than play on from what the browser already holds.
      const code = e instanceof ApiError ? (e.body as { code?: string } | undefined)?.code : undefined;
      if (e instanceof ApiError && ((e.status === 429 && code === 'stream-limit') || (e.status === 403 && code === 'playback-policy'))) halt(e.message);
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
    const now = v && !remote.current ? { time: v.currentTime, paused: v.paused } : at.current;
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
    if (remote.current ? remote.current.paused() : v.paused) report('heartbeat'); // a paused session stays alive on the server
    else if (session.current) report('progress');
    else begin();
  };
  useEffect(() => {
    const every = setInterval(() => tick.current(), 10_000);
    const leave = () => report('stop');
    window.addEventListener('pagehide', leave);
    return () => { clearInterval(every); window.removeEventListener('pagehide', leave); leave(); };
  }, [report]);

  // ----- The source: set here, not in the markup, so a change of quality or audio keeps the place -----
  // ponytail: a change of quality or audio track waits until it plays here again; a cast device gets what was chosen when it started.
  const source = casting ? `cast/${casting.via}/${casting.link.url}` : direct ? 'direct' : `${cap ?? ''}/${audioIdx ?? ''}/${burn ?? ''}`;
  const tryingNow = useRef<string | undefined>(undefined);
  useEffect(() => { tryingNow.current = `${source}#${attempt}`; return () => { tryingNow.current = undefined; }; }, [source, attempt]);
  const failedNow = useRef((_e: StreamError) => {}); // the newest render's: a stream outlives many, and what was chosen since
  const speed = useRef((_kbps: number) => {});
  const measured = useRef<number | undefined>(undefined);
  speed.current = (kbps) => {
    measured.current = kbps;
    // Automatic quality: step down when the stream needs most of what the connection carries. ponytail: it never steps
    // back up during a play, and a file that plays as it is is not measured; both need a bandwidth probe of our own.
    const now = cap ?? decision.bitrateKbps ?? LADDER[0]![0];
    const fits = (LADDER.find(([k]) => k <= kbps * 0.7) ?? LADDER[LADDER.length - 1]!)[0];
    if (quality === 'auto' && now > kbps * 0.8 && fits < now) setAutoKbps(fits);
  };
  useEffect(() => {
    const v = video.current;
    if (!v || failed) return;
    let live = true;
    let stop: (() => void) | undefined;
    let id: string | undefined;
    clearTimeout(retryTimer.current);
    retryTimer.current = undefined;
    loadedFor.current = ''; // a source set anew is a new start, even one named as the last was (back from a cast device)
    const drop = () => { if (id) dropping.current = api(`/video/transcodes/${id}`, { method: 'DELETE', keepalive: true }).catch(() => undefined); };
    // The open session follows the player to its new source, so history says how it was really played.
    const tell = (body: object) => void session.current?.then((s) => s && api(`/playback/sessions/${s}/progress`, { json: { positionMs: Math.round(resumeAt.current * 1000), ...body } })).catch(() => undefined);
    if (casting) {
      // The stream the cast device fetches (and, for AirPlay, that this <video> hands to it). It ends with this source like any other.
      streamId.current = id = casting.transcodeId;
      setConverted(undefined);
      tell(casting.transcodeId ? { transcodeId: casting.transcodeId } : { decision: 'direct play' });
      if (casting.via === 'airplay') {
        v.src = casting.link.url;
        stop = () => { v.removeAttribute('src'); v.load(); };
      }
    } else if (direct) {
      streamId.current = undefined;
      setConverted(undefined);
      v.src = `api/video/files/${target.file.id}/stream`;
      tell({ decision: 'direct play' });
      stop = () => { v.removeAttribute('src'); v.load(); };
    } else {
      void (async () => {
        try {
          await dropping.current;
          if (!live) return;
          const made = await api<Converted>('/video/transcodes', { json: {
            fileId: target.file.id, profile: { ...await browserProfile(), refused }, startMs: Math.round(resumeAt.current * 1000),
            ...(audioIdx !== null ? { audioStreamIndex: audioIdx } : {}), ...(cap !== null ? { maxKbps: cap } : {}),
            ...(burn !== null ? { burnSubtitleStreamIndex: burn } : {}),
          } });
          id = made.id;
          if (!live) return drop();
          streamId.current = made.id;
          setConverted(made);
          tell({ transcodeId: made.id });
          const end = await playHls(v, new URL(rel(made.playlist), document.baseURI).href, resumeAt.current, () => live, (e) => { if (live) failedNow.current(e); }, (kbps) => speed.current(kbps));
          if (live) stop = end; else end();
        } catch (e) {
          if (live) cannotStart(e as Error);
        }
      })();
    }
    return () => {
      live = false;
      // A source that never loaded (a switch that failed, two quick choices) says nothing about the place or about
      // whether it was playing: what the last one that did load said still stands.
      if (v.readyState > 0) {
        if (v.currentTime > 0) resumeAt.current = v.currentTime;
        wasPlaying.current = !v.paused && !v.ended;
      }
      stop?.();
      drop();
    };
    // The source string says everything that decides what is loaded; the handlers read the latest state themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, attempt, target.file.id, Boolean(failed)]);
  // ----- Carrying on after the stream breaks off -----
  // The connection dropped, the converter died, the server restarted or let the stream go: the same thing is loaded
  // again where it stopped, a few times with a growing pause between, before the player says it cannot go on.
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const offline = useRef(false);
  const lost = (line: string) => () => setFailed({ heading: 'This stopped playing', line, note: 'Muse tried to carry on from the same place and could not. Your place is kept.', again: true });
  const recover = (giveUp: () => void) => {
    // Not a stream Muse ended on purpose (that says why and waits to be asked), and not one a cast device is
    // fetching: starting again would end the stream under the device.
    if (haltedNow.current) return;
    if (casting) return giveUp();
    // A person with a limit on streams gets the file only while a session is playing it: one the server let go
    // (a long sleep), or never started (opened paused), is started before the file is asked for again.
    if (!session.current) begin();
    if (retryTimer.current !== undefined) return; // one break is often reported twice, by the stream and by the <video>
    if (loads.current > 0) {
      resumeAt.current = at.current.time;
      wasPlaying.current = !at.current.paused;
    }
    // With no connection the tries are not counted, and it tries the moment there is one. (It still tries now and
    // then meanwhile: a browser can say it is offline while Muse is on this very machine.)
    offline.current = !navigator.onLine;
    if (!offline.current && retries.current >= RETRIES) { setRecovering(false); return giveUp(); }
    setRecovering(offline.current ? 'offline' : 'again');
    retryTimer.current = setTimeout(() => setAttempt((a) => a + 1), offline.current ? 8000 : Math.min(500 * 2 ** retries.current++, 8000));
  };
  useEffect(() => {
    const back = () => { if (!offline.current) return; offline.current = false; setRecovering((r) => r && 'again'); setAttempt((a) => a + 1); };
    window.addEventListener('online', back);
    return () => { window.removeEventListener('online', back); clearTimeout(retryTimer.current); };
  }, []);
  // It arrived and the browser could not play it: ask Muse to repackage it, and if that does not play either, to
  // convert it. (Not where this person may not have titles converted: they are told what the browser said.)
  const cannotDecode = (line: string) => {
    if (haltedNow.current) return;
    if (casting || refused === 'streams' || !converts) return setFailed({ heading: 'This browser could not play this file', line, note: 'The file looked playable but the browser gave up on it. It may be damaged, or use a variant of its format this browser does not handle.', again: true });
    // (A stream can announce itself at 0:00 and then turn out not to play: the place is still where it was to start.)
    onAgain(loads.current > 0 && at.current.time > 0 ? at.current.time : resumeAt.current, direct && !refused ? 'file' : 'streams', { quality, audioIdx, audioConvert, subId });
  };
  /**
   * The file could not be opened. A browser says the same of a file it cannot play and of one it could not fetch, so
   * it is tried again, and Muse is asked for its first byte: only one that arrives and then fails twice is a file it
   * cannot play.
   */
  const unopened = useRef({ source: '', times: 0 });
  const cannotOpen = async (line: string) => {
    const gone = lost('The connection to Muse was lost.'), trying = `${source}#${attempt}`;
    if (loadedFor.current.replace(/#\d+$/, '') === source || (retries.current === 0 && navigator.onLine)) return recover(gone); // (offline, tries are not counted, and Muse may be on this very machine)
    const there = await fetch(`api/video/files/${target.file.id}/stream`, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false);
    if (tryingNow.current !== trying) return; // closed, tried again, or something else chosen, meanwhile
    unopened.current = { source, times: there ? (unopened.current.source === source ? unopened.current.times : 0) + 1 : 0 };
    if (unopened.current.times >= 2) cannotDecode(line); else recover(gone);
  };
  const streamFailed = (e: StreamError) => (e.media ? cannotDecode(e.message) : recover(lost(e.message)));
  failedNow.current = streamFailed;
  const cannotStart = (e: Error) => {
    const was = good.current;
    // A change the server would not make (a quality, another audio track, subtitles drawn in): say why and carry on as before.
    if (was && (was.quality !== quality || was.autoKbps !== autoKbps || was.audioIdx !== audioIdx || was.burn !== burn)) {
      setNotice(e.message);
      setQuality(was.quality); setAutoKbps(was.autoKbps); setAudioIdx(was.audioIdx); setAudioConvert(was.audioConvert);
      if (was.burn !== burn) setSubId(was.subId);
      return;
    }
    // The request never reached Muse, or this is a try after the stream broke and the server is not back yet.
    if (e instanceof TypeError || (e instanceof ApiError && retries.current > 0 && e.status >= 500)) return recover(lost(e instanceof ApiError ? e.message : 'Muse could not be reached.'));
    const code = e instanceof ApiError ? (e.body as { code?: string } | undefined)?.code : undefined;
    setFailed({
      again: code !== 'playback-policy',
      heading: code === 'playback-policy' ? 'This can’t be played on your account' : code === 'transcode-busy' ? 'The server is busy' : 'This could not be played',
      line: e.message,
      note: code === 'transcode-busy' ? 'This file has to be converted for your browser, and the server is converting as many as it is set to. Try again when someone else has finished.' : undefined,
    });
  };

  // ----- Controls that come and go -----
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wake = useCallback(() => {
    setIdle(false);
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setIdle(true), 3000);
  }, []);
  useEffect(() => { wake(); return () => clearTimeout(idleTimer.current); }, [wake, s.paused, menu]);
  const [focusInside, setFocusInside] = useState(false);
  const tap = useRef({ touch: false, hidden: false, at: 0, side: 0 });
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hidden = idle && !s.paused && !menu && countdown === null && !focusInside;

  useEffect(() => {
    const v = video.current;
    const onFull = () => setFull(fullElement() === root.current || Boolean((v as OldVideo | null)?.webkitDisplayingFullscreen));
    const onPip = () => setInPip(document.pictureInPictureElement === v || (v as OldVideo | null)?.webkitPresentationMode === 'picture-in-picture');
    const fullEvents = ['fullscreenchange', 'webkitfullscreenchange'], videoFull = ['webkitbeginfullscreen', 'webkitendfullscreen'];
    const pipEvents = ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged'];
    for (const e of fullEvents) document.addEventListener(e, onFull);
    for (const e of videoFull) v?.addEventListener(e, onFull);
    for (const e of pipEvents) v?.addEventListener(e, onPip);
    return () => {
      for (const e of fullEvents) document.removeEventListener(e, onFull);
      for (const e of videoFull) v?.removeEventListener(e, onFull);
      for (const e of pipEvents) v?.removeEventListener(e, onPip);
    };
  }, []);

  // ----- Actions -----
  const toggle = () => { const v = video.current; if (remote.current) remote.current.toggle(); else if (v) void (v.paused ? v.play().catch(() => undefined) : v.pause()); };
  const seekTo = (sec: number) => {
    const v = video.current;
    if (remote.current) remote.current.seek(Math.min(Math.max(0, sec), s.duration || sec));
    else if (v) v.currentTime = Math.min(Math.max(0, sec), Number.isFinite(v.duration) ? v.duration : sec);
    setCountdown(null);
  };
  const skip = (by: number) => seekTo((remote.current?.time() ?? video.current?.currentTime ?? 0) + by);

  // ----- Another screen: AirPlay through Safari, Chromecast through Chrome -----
  /** A link the device can fetch: the file as it is where the device plays that, or a stream converted for it. */
  const castLink = async (): Promise<{ link: CastLink; transcodeId?: string }> => {
    if (!session.current) begin();
    const sessionId = await session.current;
    if (!sessionId) throw new Error('Press play first, then choose a screen.');
    const audio = audioIdx !== null ? { audioStreamIndex: audioIdx } : {};
    const d = await api<Decision>('/playback/decision', { json: { fileId: target.file.id, profile: RECEIVER_PROFILE, deviceId: deviceId(), ...audio } });
    if (d.refusal) throw new Error(d.refusal);
    if (d.decision === 'direct play') return { link: await api<CastLink>('/video/cast', { json: { sessionId } }) };
    if (!d.convert || !d.mayConvert) throw new Error(d.mayConvert ? 'Muse cannot convert this file for another screen.' : 'This file has to be converted for another screen, and your account does not allow that.');
    await dropping.current;
    const made = await api<Converted>('/video/transcodes', { json: {
      fileId: target.file.id, profile: RECEIVER_PROFILE, startMs: Math.round((video.current?.currentTime || resumeAt.current) * 1000), ...audio, ...(burn !== null ? { burnSubtitleStreamIndex: burn } : {}),
    } });
    try {
      return { link: await api<CastLink>('/video/cast', { json: { sessionId, transcodeId: made.id } }), transcodeId: made.id };
    } catch (e) {
      void api(`/video/transcodes/${made.id}`, { method: 'DELETE' }).catch(() => undefined);
      throw e;
    }
  };
  const startAirplay = async () => {
    setCastBusy(true);
    setCastNote(undefined);
    try { setCasting({ via: 'airplay', ...(await castLink()) }); } catch (e) { setCastNote((e as Error).message); }
    setCastBusy(false);
  };
  const startChromecast = async () => {
    setCastBusy(true);
    setCastNote(undefined);
    let made: Awaited<ReturnType<typeof castLink>> | undefined;
    /** The device's place and state, shown by this page's own controls and reported as this session's. */
    const show = (r: Remote) => {
      at.current = { time: r.time(), paused: r.paused() };
      setS((p) => ({ ...p, time: r.time(), paused: r.paused(), waiting: false, started: true, loaded: true, ended: false }));
    };
    try {
      const r = await castTo(async () => (made = await castLink()).link, video.current?.currentTime || resumeAt.current, target.title, {
        change: () => { if (remote.current) show(remote.current); },
        ended: () => {
          if (!remote.current) return;
          // The film ran out on the device: finished, as when it ends here.
          if (s.duration > 0 && at.current.time >= s.duration - 3) {
            report('stop');
            followNow.current();
          }
          // Back in this browser where the device left off, paused.
          remote.current = undefined;
          resumeAt.current = at.current.time;
          wasPlaying.current = false;
          setCasting(null);
        },
      });
      if (!live.current) { // the player was closed while Chrome's list was open
        r.stop();
        if (made?.transcodeId) void api(`/video/transcodes/${made.transcodeId}`, { method: 'DELETE' }).catch(() => undefined);
        return;
      }
      video.current?.pause();
      remote.current = r;
      show(r);
      setCasting({ via: 'chromecast', ...made!, device: r.device });
    } catch (e) {
      if (made?.transcodeId) void api(`/video/transcodes/${made.transcodeId}`, { method: 'DELETE' }).catch(() => undefined);
      if (e !== 'cancel') setCastNote(e instanceof Error ? e.message : 'The Chromecast did not connect.');
    }
    setCastBusy(false);
  };
  /** Plays in this browser again. (AirPlay is ended from Safari's own list; this then follows.) */
  const playHere = () => { if (remote.current) remote.current.stop(); else setCasting(null); };
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; remote.current?.stop(); }; }, []);
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const changed = () => { const on = airplay.wireless(v); setWireless(on); if (!on) setCasting((c) => (c?.via === 'airplay' ? null : c)); };
    v.addEventListener(airplay.CHANGED, changed);
    return () => v.removeEventListener(airplay.CHANGED, changed);
  }, []);
  // Google's Cast sender is fetched when this menu is first opened, and only where it can work.
  useEffect(() => { if (menu === 'cast' && chromecastOffered() && window.isSecureContext) void loadCastSender().then(setSender); }, [menu]);
  const setVolume = (x: number) => { const v = video.current; if (v) { v.volume = Math.min(1, Math.max(0, x)); v.muted = v.volume === 0; setPref('volume', String(v.volume)); } };
  const mute = () => { const v = video.current; if (v) v.muted = !v.muted; };
  const setRate = (r: number) => { const v = video.current; if (v) { v.playbackRate = r; setPref('rate', String(r)); } };
  const fullscreen = () => {
    const v = video.current as OldVideo | null, el = root.current as (HTMLElement & { webkitRequestFullscreen?: () => void }) | null;
    if (fullElement()) void (document.exitFullscreen ? document.exitFullscreen().catch(() => undefined) : (document as OldDocument).webkitExitFullscreen?.());
    else if (v?.webkitDisplayingFullscreen) v.webkitExitFullscreen?.();
    else if (el?.requestFullscreen) void el.requestFullscreen().catch(() => undefined);
    else if (el?.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else v?.webkitEnterFullscreen?.(); // iPhone: only the video itself can go full screen
  };
  const canPip = CAN_PIP;
  const pip = () => {
    const v = video.current as OldVideo | null;
    if (!v || !canPip) return;
    if (!document.pictureInPictureEnabled) return v.webkitSetPresentationMode?.(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
    void (document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture()).catch(() => undefined);
  };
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
  // ----- The sleep timer: pauses at its time, or lets this title end without moving on -----
  const sleep = useSleep();
  const sleepAtEnd = sleep?.minutes === null;
  useEffect(() => {
    if (!sleep?.at || !s.started) return; // (not while the next episode is still opening: it would start after being paused)
    const timer = setTimeout(() => {
      setSleep(undefined);
      setCountdown(null);
      if (remote.current) { if (!remote.current.paused()) remote.current.toggle(); } else video.current?.pause();
      // Between two sources (the line is down, another quality) there is nothing to pause: it must not start again when it loads.
      wasPlaying.current = false;
      at.current.paused = true;
      setNotice('Paused by the sleep timer');
    }, Math.max(0, sleep.at - Date.now()));
    return () => clearTimeout(timer);
  }, [sleep, s.started]);
  // At the end of a title nothing follows by itself, and the timer has done its work.
  const followNow = useRef(() => {}); // (the cast device calls back long after the render that started it)
  const follow = followNow.current = () => { if (sleepAtEnd) { setSleep(undefined); setNotice('Stopped by the sleep timer'); } else if (next && autoNext) setCountdown(UP_NEXT_SEC); };
  const next = place >= 0 ? (queued ? { label: queueLabel(queued) } : null) : target.next ? { label: episodeLabel(target.next) } : null;
  const goNext = useCallback(() => {
    if (place >= 0) jumpTo(place + 1);
    else if (target.next) void navigate({ to: '/play/$id/$unit', params: { id: target.workId, unit: target.next.unitId }, replace: true });
  }, [navigate, jumpTo, place, target.next, target.workId]);
  // ----- Intro, credits, recap and preview: a button to skip one, or skipped at once, as this person chose in Settings -----
  const skippedFrom = useRef(0);
  const autoSkipped = useRef(new Set<SegmentKind>());
  const creditsCountdown = useRef(false);
  // (Not between two sources, when the element is empty and says 0:00.)
  const segment = s.started && s.loaded && !s.ended ? markers.segments.find((g) => prefs[SEGMENT[g.kind].choice] !== 'off' && s.time * 1000 >= g.startMs && s.time * 1000 < g.endMs - 1000) : undefined;
  // Credits that run to the end, with something to play after them: skipping them is moving on.
  const leadsOn = (g: Segment) => g.kind === 'credits' && Boolean(next) && g.endMs >= s.duration * 1000 - 1500;
  const skipSegment = (g: Segment) => { if (leadsOn(g)) goNext(); else seekTo(g.endMs / 1000); };
  useEffect(() => {
    // Gone back out of the credits: the countdown they started is off.
    if (creditsCountdown.current && !s.ended && !(segment && leadsOn(segment))) { creditsCountdown.current = false; setCountdown(null); }
    if (!segment || menu || prefs[SEGMENT[segment.kind].choice] !== 'auto' || autoSkipped.current.has(segment.kind)) return;
    autoSkipped.current.add(segment.kind); // once: going back to watch it does not skip it again
    if (leadsOn(segment)) { if (autoNext && !sleepAtEnd) { creditsCountdown.current = true; setCountdown(UP_NEXT_SEC); } return; }
    if (!resumeChecked.current && target.positionMs > segment.startMs) return; // resumed inside it: they left off here, and the button is there
    skippedFrom.current = segment.startMs / 1000;
    seekTo(segment.endMs / 1000);
    setNotice(`Skipped the ${SEGMENT[segment.kind].name}`);
  }, [segment, menu]); // eslint-disable-line react-hooks/exhaustive-deps -- acts when playback enters a segment, not when anything else changes
  const resumeChecked = useRef(false);
  useEffect(() => { if (s.started && s.loaded && !segment) resumeChecked.current = true; }, [s.started, s.loaded, segment]);
  const offerSkip = segment && countdown === null && !menu && (prefs[SEGMENT[segment.kind].choice] === 'ask' || autoSkipped.current.has(segment.kind));
  /** An admin puts a segment's start or end at this moment, clears it, or hands it back to Muse. */
  const editMarker = async (kind: SegmentKind, change: 'start' | 'end' | 'clear' | 'auto') => {
    const path = `/video/files/${target.file.id}/markers/${kind}`;
    const now = Math.floor((video.current?.currentTime ?? 0) * 1000), // down: the moment it was set at is inside it
      total = Math.round(target.file.durationMs ?? s.duration * 1000);
    const cur = markers.segments.find((g) => g.kind === kind);
    autoSkipped.current.add(kind); // the admin is placing it, not watching: nothing jumps
    try {
      if (change === 'clear' || change === 'auto') return setMarkers(await api<Markers>(`${path}${change === 'auto' ? '?auto=true' : ''}`, { method: 'DELETE' }));
      // The other end stays where it is when that still makes a segment; otherwise credits run to the end, an intro from the start, and anything else half a minute.
      const range = change === 'start'
        ? { startMs: now, endMs: cur && cur.endMs > now ? cur.endMs : kind === 'credits' ? total : Math.min(total, now + 30_000) }
        : { startMs: cur && cur.startMs < now ? cur.startMs : kind === 'intro' ? 0 : Math.max(0, now - 30_000), endMs: Math.min(now, total) };
      if (range.endMs <= range.startMs) return setNotice(`Move to where the ${SEGMENT[kind].name} ends first`);
      setMarkers(await api<Markers>(path, { method: 'PUT', json: range }));
    } catch (e) { setNotice((e as Error).message); }
  };

  /** Kept for this title on the server, so its next episode starts the same way on any device. Losing it only loses that. */
  /** (null: a track that does not say its language cannot be kept, so what was kept before is forgotten.) */
  const remember = (choice: { audioLanguage?: string | null; subtitleLanguage?: string | null }) => {
    api(`/works/${target.workId}/playback-choice`, { method: 'PUT', json: choice }).catch(() => undefined);
  };
  const chooseSub = (id: string | null) => {
    setSubId(id);
    remember({ subtitleLanguage: id ? choiceCode(subs.find((t) => t.id === id)?.language) ?? null : 'off' });
  };
  /** A subtitle file has been saved beside this video: it is listed, and shown. */
  const subsSaved = async (language: string) => {
    const now = await api<Sub[]>(`/video/files/${target.file.id}/subtitles`);
    const mine = now.filter((t) => t.source === 'file' && t.url && sameLanguage(t.language, language));
    const saved = mine.find((t) => !subs.some((old) => old.id === t.id)) ?? mine.find((t) => !t.isForced && !t.isHearingImpaired) ?? mine[0];
    // (A replaced file keeps its address, and the browser keeps what it read from there: asked for as a new one.)
    onSubs(now.map((t) => (t === saved ? { ...t, url: `${t.url}?v=${Date.now()}` } : t)));
    if (!saved) return;
    setSubId(saved.id);
    remember({ subtitleLanguage: choiceCode(saved.language) ?? null });
  };
  // Subtitles that run early or late against the picture: moved, for this file, in this browser.
  const [subOffset, setSubOffset] = useState(() => Number(pref(`subOffset.${target.file.id}`)) || 0);
  const moveSubs = (by: number) => {
    const to = by === 0 ? 0 : Math.round(Math.min(SUB_MOST, Math.max(-SUB_MOST, subOffset + by)) / SUB_STEP) * SUB_STEP;
    setSubOffset(to);
    if (to) setPref(`subOffset.${target.file.id}`, String(to));
    else try { localStorage.removeItem(`muse.player.subOffset.${target.file.id}`); } catch { /* private mode: nothing was kept */ }
  };
  /** Switches the audio track inside the file the browser is playing, where it can. */
  const nativeAudio = (index: number | null) => {
    const list = (video.current as { audioTracks?: AudioTrackList } | null)?.audioTracks;
    const at = decision.audio.findIndex((t) => t.index === index);
    if (!list || list.length !== decision.audio.length || at < 0) return false;
    for (let i = 0; i < list.length; i++) list[i]!.enabled = i === at;
    return true;
  };
  const chooseAudio = (t: AudioTrack) => {
    if (t.index === audioIdx) return;
    const native = direct && t.selectable && nativeAudio(t.index);
    if (!native && !converts) return;
    setAudioConvert(!native && t.index !== decision.audioStreamIndex);
    setAudioIdx(t.index);
    remember({ audioLanguage: choiceCode(t.language) ?? null });
  };
  const chooseAutoNext = (on: boolean) => {
    setAutoNext(on);
    // The same choice as the switch in Settings, so the two never disagree.
    api('/me/playback-preferences', { method: 'PATCH', json: { autoPlayNext: on } }).catch((e: unknown) => setNotice((e as Error).message));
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
    // Which lines are due is worked out here, from the clock less the offset, on every frame: browsers disagree on
    // when they look again at a paused video's cues, and the cues themselves are left as the file has them.
    let shown = '', frame = 0;
    const draw = () => {
      const t = v.currentTime - subOffset;
      const due = [...(track.cues ?? [])].filter((c) => c.startTime <= t && c.endTime > t) as VTTCue[];
      const key = due.map((c) => `${c.startTime} ${c.text}`).join('\n');
      if (key !== shown) {
        shown = key;
        box.replaceChildren(...due.map((c) => {
          const p = document.createElement('p');
          p.append(c.getCueAsHTML());
          return p;
        }));
      }
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [subId, subOffset, chosenSub?.url]);

  // ----- Playback information: what is playing and how it is going, for when something looks wrong -----
  const [info, setInfo] = useState(false);
  const [stats, setStats] = useState({ ahead: 0, dropped: 0, frames: 0, width: 0, height: 0 });
  useEffect(() => {
    if (!info) return;
    const read = () => {
      const v = video.current;
      if (!v) return;
      let ahead = 0;
      for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) > v.currentTime) ahead = v.buffered.end(i) - v.currentTime;
      const q = v.getVideoPlaybackQuality?.();
      setStats({ ahead, dropped: q?.droppedVideoFrames ?? 0, frames: q?.totalVideoFrames ?? 0, width: v.videoWidth, height: v.videoHeight });
    };
    read();
    const every = setInterval(read, 1000);
    return () => clearInterval(every);
  }, [info]);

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
  const wasOpen = useRef<typeof menu>(false);
  useEffect(() => {
    if (menu) menuBox.current?.querySelector<HTMLElement>('[aria-checked="true"], button:not(:disabled)')?.focus();
    else if (wasOpen.current) root.current?.querySelector<HTMLElement>(`.pl-bar [aria-haspopup="dialog"][aria-label${wasOpen.current === 'cast' ? '^="Play on"' : '^="Quality"'}]`)?.focus();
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
    if (input && !['range', 'checkbox'].includes(input) && !(el?.tagName === 'SELECT' && e.key === 'Escape')) return;
    if (input === 'range' && e.key.startsWith('Arrow')) return;
    if (input === 'checkbox' && e.key === ' ') return;
    if (el?.closest('[role="slider"]') && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    if ((e.key === ' ' || e.key === 'Enter') && (el?.tagName === 'BUTTON' || el?.tagName === 'A')) return;
    const v = video.current;
    if (!v) return;
    const act: Record<string, () => void> = {
      ' ': toggle, k: toggle, ArrowLeft: () => skip(-prefs.skipBackSeconds), j: () => skip(-prefs.skipBackSeconds), ArrowRight: () => skip(prefs.skipForwardSeconds), l: () => skip(prefs.skipForwardSeconds),
      ArrowUp: () => setVolume(v.volume + 0.05), ArrowDown: () => setVolume(v.volume - 0.05), m: mute, f: fullscreen, p: pip,
      c: () => chooseSub(subId ? null : textSubs.find((t) => t.language === pref('subLast'))?.id ?? textSubs[0]?.id ?? null),
      s: () => { if (offerSkip) skipSegment(segment); }, i: () => setInfo((on) => !on),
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
    // Once for each source: a decoder that restarts itself announces the same stream again, and that is not a new start.
    if (loadedFor.current === `${source}#${attempt}`) return sync();
    loadedFor.current = `${source}#${attempt}`;
    unopened.current.times = 0;
    setRecovering(false);
    const first = loads.current++ === 0;
    good.current = { quality, autoKbps, audioIdx, audioConvert, burn, subId };
    if (casting) {
      if (resumeAt.current > 0) v.currentTime = resumeAt.current;
      airplay.pick(v); // Safari may open its list by itself here; if not, the button in the menu does
    } else if (direct) {
      // A converted stream starts at the right place itself; the file is moved there, and to this person's audio track.
      if (resumeAt.current > 0) v.currentTime = resumeAt.current;
      nativeAudio(audioIdx);
    }
    if (first && resumeAt.current > 0) setNotice(`Resumed at ${clock(resumeAt.current)}`);
    // A browser may refuse to start without a click: the play button is there. A change of quality while paused stays paused.
    if ((first && !paused) || wasPlaying.current) void v.play().catch(() => undefined);
    sync();
  };

  // Where the menu offers to jump to: the file's chapters, or equal parts of a long file that has none.
  const places: Chapter[] = markers.chapters.length > 1 ? markers.chapters
    : s.duration >= PARTS_FROM_SEC ? Array.from({ length: PARTS }, (_, i) => ({ startMs: Math.round((s.duration * 1000 * i) / PARTS), endMs: Math.round((s.duration * 1000 * (i + 1)) / PARTS), title: null })) : [];

  if (failed) {
    return <Blocked at={{ workId: target.workId, unitId: target.unit?.id }} title={target.title} heading={failed.heading} lines={[failed.line]} note={failed.note} links={links} onClose={onClose} onAgain={failed.again ? () => onAgain(at.current.time, undefined, { quality, audioIdx, audioConvert, subId }) : undefined} />;
  }

  // The qualities on offer: the file's own, automatic, and each step below the file's bitrate (and the one in use, whatever it is).
  const steps = LADDER.filter(([k]) => decision.bitrateKbps === null || k < decision.bitrateKbps);
  if (typeof quality === 'number' && !steps.some(([k]) => k === quality)) steps.push([quality, quality >= 8000 ? 1080 : quality >= 4000 ? 720 : quality >= 2000 ? 480 : 360]);
  steps.sort((a, b) => b[0] - a[0]);
  const heightOf = (h: number) => `${Math.min(h, decision.videoHeight ?? h)}p`;
  const how = !converted ? undefined
    : converted.decision === 'remux' ? 'Playing the file’s own picture and sound, repackaged for this browser.'
      : converted.decision === 'transcode audio' ? 'Playing the file’s own picture. The sound is converted for this browser.'
        : `The picture is converted${converted.height ? ` to ${converted.height}p` : ''} as it plays${converted.burnSubtitleStreamIndex != null ? ', with the subtitles drawn into it' : ''}.`;
  return (
    <div ref={root} className="pl" data-hidden={hidden || undefined} onPointerMove={wake} onPointerDown={wake}
      onFocus={(e) => { wake(); setFocusInside(e.target instanceof HTMLElement && e.target.matches(':focus-visible') && Boolean(e.target.closest('.pl-top, .pl-bar'))); }}
      onBlur={() => setFocusInside(false)}>
      <video
        ref={video} className="pl-video" playsInline preload="auto"
        onPointerDown={(e) => { tap.current = { touch: e.pointerType === 'touch', hidden, at: tap.current.at, side: tap.current.side }; }}
        onClick={(e) => {
          if (menu) return setMenu(false); // a click beside an open menu puts it away
          if (!tap.current.touch) return toggle();
          // A finger: a tap brings the controls up or puts them away, and two quick taps on one side of the picture skip
          // back or on. Playing and pausing is the button's job, which a finger cannot hit by accident.
          const box = e.currentTarget.getBoundingClientRect();
          const side = e.clientX < box.left + box.width / 3 ? -1 : e.clientX > box.right - box.width / 3 ? 1 : 0;
          const twice = side !== 0 && side === tap.current.side && e.timeStamp - tap.current.at < 350;
          tap.current = { ...tap.current, at: twice ? 0 : e.timeStamp, side };
          clearTimeout(hideTimer.current);
          if (twice) { skip(side < 0 ? -prefs.skipBackSeconds : prefs.skipForwardSeconds); wake(); }
          // (On a side it waits to see whether a second tap follows, so skipping does not make the controls blink.)
          else if (!tap.current.hidden) hideTimer.current = setTimeout(() => setIdle(true), side ? 350 : 0);
          tap.current.touch = false; // the next click says for itself what made it
        }}
        onDoubleClick={() => { if (!tap.current.touch) fullscreen(); }}
        onLoadedMetadata={onLoaded}
        // The tries are given back once it has played well past where it broke: a stream that breaks at the same
        // point every time runs out of them instead of being started again for ever.
        onTimeUpdate={(e) => { if (retries.current && e.currentTarget.currentTime > resumeAt.current + 10) retries.current = 0; sync(); }}
        onDurationChange={sync} onProgress={sync} onVolumeChange={sync} onRateChange={sync}
        onWaiting={sync} onCanPlay={sync} onSeeking={sync}
        onPlaying={() => {
          sync();
          // Playing again after a pause says so at once, so a session Muse ended meanwhile is heard of now, not mid-scene.
          if (session.current) report('progress'); else begin();
          if (!creditsCountdown.current) setCountdown(null);
          setRecovering(false);
        }}
        onPause={() => { sync(); if (!video.current?.ended) report('pause'); }}
        onSeeked={() => { sync(); report('progress'); }}
        onEnded={() => { sync(); report('stop'); follow(); }}
        onError={() => {
          const error = video.current?.error;
          const line = error?.message || 'The browser reported a playback error.';
          if (error?.code === MediaError.MEDIA_ERR_DECODE) cannotDecode(line);
          else if (error?.code === MediaError.MEDIA_ERR_NETWORK) recover(lost('The connection to Muse was lost.'));
          else if (direct) void cannotOpen(line);
          else recover(loads.current === 0 ? () => cannotDecode(line) : lost('The connection to Muse was lost.'));
        }}
      >
        {textSubs.map((t) => <track key={t.url} data-id={t.id} kind="subtitles" src={rel(t.url!)} srcLang={t.language ?? 'und'} label={languageName(t.language)} />)}
      </video>
      <div ref={cueBox} className="pl-cues" data-size={prefs.subtitleSize} data-color={prefs.subtitleColor} data-back={prefs.subtitleBackground} />
      {info && (() => {
        const playing = decision.audio.find((t) => t.index === audioIdx);
        const sound = playing ? [CODEC[playing.codec ?? ''] ?? playing.codec?.toUpperCase(), channelName(playing.channels), playing.language && languageName(playing.language)].filter(Boolean).join(', ') : 'None';
        const how = casting ? `On ${casting.device ?? 'another screen'}`
          : direct ? 'The file as it is'
            : !converted ? 'Starting'
              : converted.decision === 'remux' ? 'Repackaged as it plays; picture and sound copied'
                : converted.decision === 'transcode audio' ? 'Sound converted as it plays; picture copied'
                  : `Picture and sound converted as it plays${converted.height ? `, to ${converted.height}p` : ''}`;
        const why = decision.reasons.filter((r) => !r.code.endsWith('-copy')).map((r) => r.message);
        const mbps = (kbps: number) => `${(kbps / 1000).toFixed(1)} Mbps`;
        return (
          <dl className="pl-info" role="group" aria-label="Playback information">
            <div><dt>Playing</dt><dd>{how}</dd></div>
            {!direct && why.length > 0 && <div><dt>Because</dt><dd>{why.join(' ')}</dd></div>}
            <div><dt>File</dt><dd>{[decision.container.toUpperCase(), decision.videoHeight && `${decision.videoHeight}p`, decision.bitrateKbps && mbps(decision.bitrateKbps)].filter(Boolean).join(', ')}</dd></div>
            <div><dt>Picture</dt><dd>{stats.width ? `${stats.width} × ${stats.height} shown` : 'Not yet'}{!direct && cap ? `, at most ${mbps(cap)}` : ''}</dd></div>
            <div><dt>Sound</dt><dd>{sound}{converted && converted.decision !== 'remux' ? ', converted to AAC' : ''}</dd></div>
            {!direct && measured.current !== undefined && <div><dt>Connection</dt><dd>{mbps(measured.current)} measured</dd></div>}
            <div><dt>Ahead</dt><dd>{casting ? 'On the other screen' : `${Math.round(stats.ahead)} s loaded`}</dd></div>
            <div><dt>Frames</dt><dd>{stats.frames ? `${stats.dropped} dropped of ${stats.frames}` : 'Not counted by this browser'}</dd></div>
          </dl>
        );
      })()}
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

      {recovering && <p className="pl-notice" role="status">{recovering === 'offline' ? 'You are offline. This carries on when the connection is back.' : 'The stream stopped. Trying again from the same place…'}</p>}
      {notice && !recovering && (
        <p className="pl-notice" role="status">
          {notice}
          {notice.startsWith('Resumed') && <button type="button" onClick={() => { seekTo(0); setNotice(undefined); }}>Start from the beginning</button>}
          {notice.startsWith('Skipped') && <button type="button" onClick={() => { seekTo(skippedFrom.current); setNotice(undefined); }}>Watch it</button>}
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

      {/* Always there, so a screen reader says so when the button arrives. */}
      <p className="pl-skip" role="status">
        {offerSkip && <button type="button" className="pl-btn" onClick={() => skipSegment(segment)} title={`Skip ${SEGMENT[segment.kind].name} (S)`}>Skip {SEGMENT[segment.kind].name}</button>}
      </p>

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

      {casting?.via === 'chromecast' && (
        <div className="pl-elsewhere">
          <p>Playing on {casting.device}</p>
          <button type="button" className="pl-btn" onClick={playHere}>Play here again</button>
        </div>
      )}

      {menu === 'cast' && (
        <div className="pl-menu" role="dialog" aria-label="Play on another screen" ref={menuBox}>
          <section aria-labelledby="pl-menu-cast">
            <h2 id="pl-menu-cast">Play on another screen</h2>
            {casting ? <>
              <p className="pl-menu-note" role="status">{casting.via === 'chromecast' ? `Playing on ${casting.device}.` : wireless ? 'Playing over AirPlay.' : 'Ready. Choose where to play it.'}</p>
              {casting.via === 'airplay' && <button type="button" onClick={() => airplay.pick(video.current)}><i /><span>Choose an Apple TV or speaker</span></button>}
              {!(casting.via === 'airplay' && wireless) && <button type="button" onClick={playHere}><i /><span>Play here again</span></button>}
            </> : <>
              {airplay.offered() && <button type="button" disabled={castBusy} onClick={() => void startAirplay()}><i /><span>AirPlay</span></button>}
              {chromecastOffered() && <button type="button" disabled={castBusy || !sender} onClick={() => void startChromecast()}><i /><span>Chromecast</span></button>}
              {castBusy && <p className="pl-menu-note" role="status">Getting it ready…</p>}
            </>}
            {castNote && <p className="pl-menu-note" role="alert">{castNote}</p>}
            {chromecastOffered() && <p className="pl-menu-note">{!window.isSecureContext ? 'Chrome only casts from a page opened over HTTPS. Open Muse by its HTTPS address to use Chromecast.'
              : sender === false ? 'Google’s Cast script did not load, so Chromecast is not available.'
                : 'Chromecast uses Google’s Cast script, loaded from gstatic.com when this list is opened.'}</p>}
            <p className="pl-menu-note">The other screen fetches the video from Muse itself, so it has to be on a network that can reach this server. Subtitles are not shown there yet, unless they are drawn into the picture.</p>
          </section>
        </div>
      )}

      {menu === 'settings' && (
        <div className="pl-menu" role="dialog" aria-label="Quality, audio, subtitles and speed" ref={menuBox}>
          {converts && decision.canEncode && <section role="radiogroup" aria-labelledby="pl-menu-quality">
            <h2 id="pl-menu-quality">Quality</h2>
            <button type="button" role="radio" aria-checked={quality === null} onClick={() => setQuality(null)}>
              <i>{quality === null && I.check}</i><span>{limited ? 'Best your account allows' : 'Original'}</span>
              <small>{[decision.videoHeight && `${decision.videoHeight}p`, decision.bitrateKbps && mbps(decision.bitrateKbps)].filter(Boolean).join(' · ')}</small>
            </button>
            {/* Safari plays the stream itself and does not say how fast it arrives, so there is nothing to choose by. */}
            {(quality === 'auto' || !playsHlsItself()) && <button type="button" role="radio" aria-checked={quality === 'auto'} onClick={() => setQuality('auto')}>
              <i>{quality === 'auto' && I.check}</i><span>Automatic</span>
              <small>{quality === 'auto' ? (autoKbps ? `Now ${mbps(autoKbps)}` : direct ? 'Playing the file as it is' : 'Now the best there is') : 'Lowers a converted stream on a slow connection'}</small>
            </button>}
            {steps.map(([kbps, height]) => (
              <button key={kbps} type="button" role="radio" aria-checked={quality === kbps} onClick={() => setQuality(kbps)}>
                <i>{quality === kbps && I.check}</i><span>{mbps(kbps)}</span><small>{heightOf(height)}</small>
              </button>
            ))}
            {how && <p className="pl-menu-note">{how}</p>}
          </section>}
          <section role="radiogroup" aria-labelledby="pl-menu-audio">
            <h2 id="pl-menu-audio">Audio</h2>
            {decision.audio.length === 0 && <p className="pl-menu-note">This file has no sound.</p>}
            {decision.audio.map((t) => (
              <button key={t.index} type="button" role="radio" aria-checked={t.index === audioIdx} disabled={!converts && !t.selectable && t.index !== audioIdx} onClick={() => chooseAudio(t)}>
                <i>{t.index === audioIdx && I.check}</i>
                <span>{languageName(t.language)}{t.title ? ` · ${t.title}` : ''}</span>
                <small>{[CODEC[t.codec ?? ''] ?? t.codec?.toUpperCase(), channelName(t.channels)].filter(Boolean).join(' ')}{t.playable ? '' : converts ? ' · converted' : ' · not playable here'}</small>
              </button>
            ))}
            {!converts && decision.audio.some((t) => !t.selectable && t.index !== audioIdx) && <p className="pl-menu-note">{decision.mayConvert ? 'Muse cannot convert this file for this browser, so only a track it plays as it is can be chosen.' : 'Converting is turned off for your account, so only a track this browser plays as it is can be chosen.'}</p>}
          </section>
          <section role="radiogroup" aria-labelledby="pl-menu-subs">
            <h2 id="pl-menu-subs">Subtitles</h2>
            <button type="button" role="radio" aria-checked={subId === null} onClick={() => chooseSub(null)}><i>{subId === null && I.check}</i><span>Off</span></button>
            {subs.map((t) => (
              <button key={t.id} type="button" role="radio" aria-checked={t.id === subId} disabled={!t.isText && !(t.isImage && canBurn)} onClick={() => chooseSub(t.id)}>
                <i>{t.id === subId && I.check}</i>
                <span>{languageName(t.language)}{t.title ? ` · ${t.title}` : ''}</span>
                <small>{[t.isForced && 'Forced', t.isHearingImpaired && 'SDH', t.isText ? (t.source === 'file' ? 'File' : 'In the video') : t.isImage ? 'Picture subtitles' : 'Not supported'].filter(Boolean).join(' · ')}</small>
              </button>
            ))}
            {textSubs.some((t) => t.id === subId) && (
              <div className="pl-timing" role="group" aria-label="Subtitle timing">
                <span>Timing</span>
                <output>{subOffset === 0 ? 'In time' : `${Math.abs(subOffset)} s ${subOffset > 0 ? 'later' : 'earlier'}`}</output>
                <button type="button" onClick={() => moveSubs(-SUB_STEP)} disabled={subOffset <= -SUB_MOST}>Earlier</button>
                <button type="button" onClick={() => moveSubs(SUB_STEP)} disabled={subOffset >= SUB_MOST}>Later</button>
                <button type="button" onClick={() => moveSubs(0)} disabled={subOffset === 0}>Reset</button>
              </div>
            )}
            {subs.some((t) => t.isImage) && <p className="pl-menu-note">{canBurn ? 'Picture subtitles (from discs) are drawn into the video, so choosing one converts it as it plays.' : 'Picture subtitles (from discs) have to be drawn into the video, which Muse cannot do for this browser or on your account.'}</p>}
            {admin && <FindSubtitles workId={target.workId} fileId={target.file.id} unit={target.unit} language={choiceCode(chosenSub?.language ?? pref('subLast')) ?? choiceCode(navigator.language.slice(0, 2))} onSaved={subsSaved} />}
          </section>
          {target.versions && !casting && <section role="radiogroup" aria-labelledby="pl-menu-version">
            <h2 id="pl-menu-version">Version</h2>
            {target.versions.map((v) => (
              <button key={v.fileId} type="button" role="radio" aria-checked={v.fileId === target.file.id} onClick={() => { if (v.fileId !== target.file.id) onVersion(v.fileId, loads.current > 0 ? at.current.time : resumeAt.current, loads.current > 0 && at.current.paused); }}>
                <i>{v.fileId === target.file.id && I.check}</i><span>{v.label}</span><small>{bytes(v.size)}</small>
              </button>
            ))}
          </section>}
          <section role="radiogroup" aria-labelledby="pl-menu-sleep">
            <h2 id="pl-menu-sleep">Sleep timer</h2>
            <div className="pl-speeds">
              <button type="button" role="radio" aria-checked={!sleep} onClick={() => setSleep(undefined)}>Off</button>
              {SLEEP_MINUTES.map((m) => <button key={m} type="button" role="radio" aria-checked={sleep?.minutes === m} aria-label={`${m} minutes`} onClick={() => setSleep(m)}>{m}</button>)}
            </div>
            <button type="button" role="radio" aria-checked={sleepAtEnd} onClick={() => { setSleep(null); setCountdown(null); }}><i>{sleepAtEnd && I.check}</i><span>At the end of this {target.unit ? 'episode' : target.extra ? 'video' : 'film'}</span></button>
            <p className="pl-menu-note" role="status">{sleep?.at ? `Pauses at ${new Date(sleep.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : 'Minutes until it pauses.'}</p>
          </section>
          <section>
            <h2>Speed</h2>
            <div className="pl-speeds" role="radiogroup" aria-label="Playback speed">
              {SPEEDS.map((r) => <button key={r} type="button" role="radio" aria-checked={s.rate === r} onClick={() => setRate(r)}>{r}×</button>)}
            </div>
          </section>
          {places.length > 1 && <section aria-labelledby="pl-menu-chapters">
            <h2 id="pl-menu-chapters">{markers.chapters.length > 1 ? 'Chapters' : 'Jump to'}</h2>
            {places.map((c, i) => {
              const here = s.time * 1000 >= c.startMs && s.time * 1000 < c.endMs;
              return (
                <button key={c.startMs} type="button" className={previews ? 'pl-place' : undefined} aria-current={here || undefined} onClick={() => seekTo(c.startMs / 1000)}>
                  <i>{here && I.check}</i>
                  {/* A little way in: a chapter often opens on black. */}
                  {previews && <span className="pl-place-shot" aria-hidden="true" style={shot(previews, (c.startMs + Math.min((c.endMs - c.startMs) / 10, 10_000)) / 1000, 96 / previews.width)} />}
                  <span>{markers.chapters.length > 1 ? c.title ?? `Chapter ${i + 1}` : clock(c.startMs / 1000)}</span>
                  {markers.chapters.length > 1 && <small>{clock(c.startMs / 1000)}</small>}
                </button>
              );
            })}
          </section>}
          {admin && <section aria-labelledby="pl-menu-markers">
            <h2 id="pl-menu-markers">Intro and credits</h2>
            {(['intro', 'credits'] as const).map((kind) => {
              const g = markers.segments.find((x) => x.kind === kind);
              const fixed = markers.fixed.includes(kind);
              const label = kind === 'intro' ? 'Intro' : 'Credits';
              return (
                <div key={kind} className="pl-marker" role="group" aria-label={label}>
                  <p><span>{label}</span><small>{g ? `${clock(g.startMs / 1000)} to ${clock(g.endMs / 1000)}, ${SOURCE[g.source]}` : fixed ? 'None, cleared by hand' : 'None found'}</small></p>
                  <div className="pl-marker-acts">
                    <button type="button" onClick={() => void editMarker(kind, 'start')}>Starts here</button>
                    <button type="button" onClick={() => void editMarker(kind, 'end')}>Ends here</button>
                    <button type="button" disabled={!g} onClick={() => void editMarker(kind, 'clear')}>Clear</button>
                    <button type="button" disabled={!fixed} onClick={() => void editMarker(kind, 'auto')} title="Let Muse find it again">Automatic</button>
                  </div>
                </div>
              );
            })}
            <p className="pl-menu-note">Only admins see this. Move to the moment in the video, then say what starts or ends there. It changes this file for everyone.</p>
          </section>}
          <QueueSection place={place} onJump={jumpTo} />
          <section>
            {next && (
              <label className="pl-check">
                <input type="checkbox" checked={autoNext} onChange={(e) => chooseAutoNext(e.target.checked)} />
                {place >= 0 ? 'Play the next in the queue automatically' : 'Play the next episode automatically'}
              </label>
            )}
            <button type="button" aria-pressed={info} onClick={() => setInfo((on) => !on)}><i>{info && I.check}</i><span>Playback information</span></button>
            {!target.extra && <button type="button" onClick={() => void toggleWatched()}><i>{watched && I.check}</i><span>{watched ? 'Watched' : 'Mark as watched'}</span></button>}
          </section>
          <p className="pl-keys"><kbd>Space</kbd> play · <kbd>←</kbd><kbd>→</kbd> skip · <kbd>↑</kbd><kbd>↓</kbd> volume · <kbd>M</kbd> mute · <kbd>C</kbd> subtitles · <kbd>F</kbd> full screen · <kbd>P</kbd> picture-in-picture · <kbd>I</kbd> information · <kbd>S</kbd> skip intro or credits · <kbd>N</kbd> next · <kbd>0</kbd>–<kbd>9</kbd> jump</p>
        </div>
      )}

      <footer className="pl-bar">
        <Seek previews={previews} time={s.time} duration={s.duration} buffered={s.buffered} chapters={markers.chapters} onSeek={seekTo} />
        <div className="pl-row">
          <button type="button" className="pl-icon" onClick={toggle} aria-label={s.paused ? 'Play' : 'Pause'} title={s.paused ? 'Play (Space)' : 'Pause (Space)'}>{s.paused ? I.play : I.pause}</button>
          <button type="button" className="pl-icon" onClick={() => skip(-prefs.skipBackSeconds)} aria-label={`Back ${prefs.skipBackSeconds} seconds`} title={`Back ${prefs.skipBackSeconds} seconds (←)`}>{I.back(prefs.skipBackSeconds)}</button>
          <button type="button" className="pl-icon" onClick={() => skip(prefs.skipForwardSeconds)} aria-label={`Forward ${prefs.skipForwardSeconds} seconds`} title={`Forward ${prefs.skipForwardSeconds} seconds (→)`}>{I.forward(prefs.skipForwardSeconds)}</button>
          {next && <button type="button" className="pl-icon" onClick={goNext} aria-label={place >= 0 ? 'Next in the queue' : 'Next episode'} title={`Next: ${next.label} (N)`}>{I.next}</button>}
          <button type="button" className="pl-icon pl-wide" onClick={mute} aria-label={s.muted ? 'Unmute' : 'Mute'} title="Mute (M)">{s.muted || s.volume === 0 ? I.muted : I.volume}</button>
          <input className="pl-volume" type="range" min={0} max={1} step={0.01} value={s.muted ? 0 : s.volume} onChange={(e) => setVolume(Number(e.target.value))} aria-label="Volume" />
          <p className="pl-time"><span>{clock(s.time)}</span> / {clock(s.duration)}</p>
          <span className="pl-gap" />
          {s.rate !== 1 && <span className="pl-rate">{s.rate}×</span>}
          {(airplay.offered() || chromecastOffered()) && <button type="button" className="pl-icon" onClick={() => setMenu((m) => (m === 'cast' ? false : 'cast'))} aria-label="Play on another screen" aria-haspopup="dialog" aria-expanded={menu === 'cast'} aria-pressed={Boolean(casting)} title="Play on another screen">{I.cast}</button>}
          <button type="button" className="pl-icon" onClick={() => setMenu((m) => (m === 'settings' ? false : 'settings'))} aria-label="Quality, audio, subtitles and speed" aria-haspopup="dialog" aria-expanded={menu === 'settings'} title="Quality, audio, subtitles and speed">{I.tracks}</button>
          {canPip && <button type="button" className="pl-icon pl-wide" onClick={pip} aria-label="Picture-in-picture" title="Picture-in-picture (P)">{I.pip}</button>}
          <button type="button" className="pl-icon" onClick={fullscreen} aria-label={full ? 'Leave full screen' : 'Full screen'} title="Full screen (F)">{full ? I.window : I.full}</button>
        </div>
      </footer>
    </div>
  );
}
