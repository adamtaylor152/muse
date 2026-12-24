// What people watch: faces on each title, a title's watch history, and the History page with what's playing now.
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ago, announce, api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { img } from './data.ts';
import { toast } from './library.ts';
import { LogoMark } from './logo.tsx';

/** Plex avatars through MUSE's image cache (plex.tv isn't asked again, and the browser never calls it). */
export const avatarSrc = (url: string) => (url.startsWith('https://plex.tv/') ? img(url) : url);

export type StreamInfo = {
  sessionId?: string; bandwidth?: number; location?: 'lan' | 'wan'; relayed?: boolean;
  videoDecision?: string; audioDecision?: string; subtitleDecision?: string;
  videoCodec?: string; audioCodec?: string; videoResolution?: string; audioChannels?: number;
  transcodeVideoCodec?: string; transcodeAudioCodec?: string; transcodeResolution?: string; transcodeHw?: boolean;
  container?: string; ip?: string;
};

export type Play = {
  serverId: string; id: string; account: string; accountName: string | null; accountThumb: string | null;
  userId: string | null; username: string | null; avatar: string | null; mediaType: string; title: string; showTitle: string | null;
  albumTitle?: string | null; season: number | null; episode: number | null; workId: string | null; startedAt: string; stoppedAt: string; watchedMs: number;
  positionMs: number; durationMs: number | null; complete: boolean; decision: string | null; player: { title?: string; product?: string; platform?: string; local?: boolean };
  stream?: StreamInfo; source: string; sessions: number;
};
type Watcher = { account: string; name: string; avatar: string | null; userId: string | null; plays: number; finished: number; watchedMs: number; lastAt: string };
type Live = {
  id: string; serverId: string | null; serverName?: string; serverKind: string; sessionId?: string | null; account: string; name: string; avatar: string | null;
  mediaType: string; title: string; showTitle: string | null; albumTitle?: string | null; season: number | null; episode: number | null;
  workId: string | null; workKind?: string | null; versions?: string[]; state: string; positionMs: number; durationMs: number | null;
  decision: string | null; player: Play['player']; stream?: StreamInfo;
};

export const duration = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`;
};
const DECISION: Record<string, string> = { 'direct play': 'Direct play', 'direct stream': 'Direct stream', transcode: 'Transcoding' };
const itemLabel = (p: { mediaType?: string; showTitle: string | null; albumTitle?: string | null; season: number | null; episode: number | null; title: string }) => {
  if (p.mediaType === 'track') return [p.showTitle, p.albumTitle, p.title].filter(Boolean).join(' · ');
  return p.showTitle ? `${p.showTitle} · S${p.season ?? '?'} E${p.episode ?? '?'} · ${p.title}` : p.title;
};
const streamTags = (st?: StreamInfo): string[] => {
  if (!st) return [];
  const out: string[] = [];
  if (st.videoResolution || st.videoCodec) {
    const src = [st.videoResolution, st.videoCodec?.toUpperCase()].filter(Boolean).join(' ');
    const dst = [st.transcodeResolution, st.transcodeVideoCodec?.toUpperCase()].filter(Boolean).join(' ');
    out.push(dst && st.videoDecision === 'transcode' ? `${src} → ${dst}${st.transcodeHw ? ' (HW)' : ''}` : src);
  }
  if (st.audioCodec) {
    const aDst = st.audioDecision === 'transcode' && st.transcodeAudioCodec ? ` → ${st.transcodeAudioCodec.toUpperCase()}` : '';
    out.push(`${st.audioCodec.toUpperCase()}${aDst}`);
  }
  if (st.subtitleDecision === 'burn') out.push('Burn-in subs');
  if (st.location) out.push(st.relayed ? 'Relay' : st.location.toUpperCase());
  if (st.bandwidth) out.push(`${(st.bandwidth / 1000).toFixed(1)} Mbps`);
  return out;
};

const AVATAR_TONES = [
  ['#2b8fc7', '#13324d', '#dff4ff'], // sapphire cyan
  ['#5b59d6', '#1c1d52', '#e6e5ff'], // studio indigo
  ['#9b4bc9', '#38174d', '#f5e0ff'], // plum violet
  ['#248f84', '#0e3633', '#d6faf5'], // deep teal
  ['#c47c2b', '#45280d', '#ffeed6'], // warm amber
  ['#be4b69', '#471826', '#ffe3ea'], // cinema rose
  ['#3f6ec4', '#16274a', '#e0ecff'], // slate cobalt
  ['#2c8c5b', '#103623', '#dafae8'], // pine emerald
] as const;

function avatarTone(name: string) {
  let h = 2166136261;
  for (const ch of name.trim().toLowerCase()) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return AVATAR_TONES[(h >>> 0) % AVATAR_TONES.length]!;
}

function initialsOf(name: string) {
  const parts = name.trim().split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (parts[0]?.slice(0, 1) || '?').toUpperCase();
}

/** A person's picture, or a deterministic studio-toned monogram when there isn't one. */
export function Face({ name, avatar, size = 32 }: { name: string; avatar: string | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (avatar && !broken) {
    return <img className="avatar" src={avatarSrc(avatar)} alt="" style={{ width: size, height: size }} onError={() => setBroken(true)} referrerPolicy="no-referrer" />;
  }
  const [hi, lo, fg] = avatarTone(name);
  const label = initialsOf(name);
  const style = {
    width: size,
    height: size,
    fontSize: Math.round(size * (label.length > 1 ? 0.37 : 0.44)),
    background: `radial-gradient(120% 120% at 25% 15%, ${hi}, ${lo} 85%)`,
    color: fg,
  };
  return <span className="avatar avatar-mono" style={style} aria-hidden="true">{label}</span>;
}

/** Mark a movie, a season or one episode watched (or not) for yourself, here and on any connected server. Says what happened, and everything showing who watched what reloads. */
export async function markWatched(workId: string, body: { watched: boolean; season?: number; unitId?: string }) {
  try {
    const r = await api<{ marked: number; onPlex: boolean; onJellyfin?: boolean; note?: string }>(`/works/${workId}/watched`, { method: 'PUT', json: body });
    const where = r.onPlex && r.onJellyfin ? ', here and on your media servers' : r.onJellyfin ? ', here and on Jellyfin/Emby' : r.onPlex ? ', here and on Plex' : '';
    toast(r.note ?? `Marked ${body.watched ? 'watched' : 'unwatched'}${where}.`);
    announce('watched');
  } catch (e) {
    toast((e as Error).message);
  }
}

/** Everyone who watched this title, as a row of faces. `movie`: also a button to mark it watched yourself. */
/** Your rating, as 5 stars (1–10 underneath, like Plex): click a star's left half for a half star; click your rating again to clear it. */
function Stars({ workId }: { workId: string }) {
  const { data, reload } = useApi<{ rating: number | null }>(`/works/${workId}/rating`);
  const [hover, setHover] = useState<number | null>(null);
  const rating = data?.rating ?? null;
  const set = (r: number) => void api<{ note?: string }>(`/works/${workId}/rating`, { method: 'PUT', json: { rating: r === rating ? null : r } })
    .then((res) => { if (res.note) toast(res.note); reload(); }, (e: Error) => toast(e.message));
  const shown = hover ?? rating ?? 0;
  return (
    <span className="stars" role="group" aria-label={rating ? `Your rating: ${rating / 2} of 5 stars` : 'Rate it'} onMouseLeave={() => setHover(null)}>
      {[1, 2, 3, 4, 5].map((n) => (
        <span key={n} className="star" data-fill={shown >= n * 2 ? 'full' : shown === n * 2 - 1 ? 'half' : 'none'}>
          {[n * 2 - 1, n * 2].map((r) => (
            <button key={r} type="button" aria-label={`${r / 2} stars`} aria-pressed={rating === r} onMouseEnter={() => setHover(r)} onFocus={() => setHover(r)} onBlur={() => setHover(null)} onClick={() => set(r)} />
          ))}
        </span>
      ))}
    </span>
  );
}

export function Watchers({ workId, movie = false, rate = false }: { workId: string; movie?: boolean; rate?: boolean }) {
  const me = useMe();
  const { data } = useApi<Watcher[]>(`/works/${workId}/watchers`, ['watched']);
  const seen = Boolean(data?.some((w) => w.userId === me?.id && w.finished > 0));
  const mark = (movie || rate) && me && (
    <>
      {movie && <button className="pill pill-glass watched-btn" aria-pressed={seen} onClick={() => markWatched(workId, { watched: !seen })}>{seen ? 'Watched ✓' : 'Mark watched'}</button>}
      {rate && <Stars key={workId} workId={workId} />}
    </>
  );
  if (!data?.length) return mark ? <div className="watchers-row">{mark}</div> : null;
  const shown = data.slice(0, 8);
  const label = (w: Watcher) => `${w.name}: ${w.finished ? 'watched' : 'started'}${w.plays > 1 ? ` ${w.plays} times` : ''}, ${ago(w.lastAt)}`;
  return (
    <div className="watchers-row">
      <ul className="watchers" aria-label={`Watched by ${data.map((w) => w.name).join(', ')}`}>
        {shown.map((w) => <li key={w.account} title={label(w)}><Face name={w.name} avatar={w.avatar} />{!w.finished && <span className="watcher-part" aria-hidden="true" />}</li>)}
        {data.length > shown.length && <li className="watchers-more">+{data.length - shown.length}</li>}
      </ul>
      {mark}
    </div>
  );
}

function PlayRow({ p }: { p: Play }) {
  const name = p.username ?? p.accountName ?? 'Someone';
  const pct = p.durationMs ? Math.min(100, Math.round((p.positionMs / p.durationMs) * 100)) : null;
  return (
    <tr>
      <td><span className="cell-person"><Face name={name} avatar={p.avatar ?? p.accountThumb} size={22} />{name}</span></td>
      <td className="col-main">{p.workId ? <Link to="/work/$id" params={{ id: p.workId }}>{itemLabel(p)}</Link> : itemLabel(p)}</td>
      <td className="col-fit col-extra">{p.complete ? 'Finished' : pct !== null ? `Stopped at ${pct}%` : 'Watched'}</td>
      <td className="col-fit num col-extra">{(p.source === 'live' || p.source === 'tautulli') && p.watchedMs > 0 ? duration(p.watchedMs) : ''}</td>
      <td className="col-fit col-extra">{p.player?.title || p.player?.product || ''}</td>
      <td className="col-fit col-extra">{p.decision ? DECISION[p.decision] ?? p.decision : p.source === 'plex_history' ? 'From Plex history' : p.source === 'tautulli' ? 'From Tautulli' : ''}</td>
      <td className="col-fit num"><time dateTime={p.startedAt} title={new Date(p.startedAt).toLocaleString()}>{ago(p.startedAt)}</time></td>
    </tr>
  );
}

/** One play on a title's page: what was watched leads (the episode, or the person for a movie), then who, where and how. */
function TitlePlay({ p }: { p: Play }) {
  const name = p.username ?? p.accountName ?? 'Someone';
  const pct = !p.complete && p.durationMs ? Math.min(100, Math.round((p.positionMs / p.durationMs) * 100)) : null;
  const sub = [
    p.showTitle && name,
    p.player?.title,
    p.decision && (DECISION[p.decision] ?? p.decision),
    (p.source === 'live' || p.source === 'tautulli') && p.watchedMs > 0 && duration(p.watchedMs),
    p.source === 'plex_history' && 'From Plex history',
    p.source === 'tautulli' && 'From Tautulli',
  ].filter(Boolean).join(' · ');
  return (
    <li className="title-play">
      <Face name={name} avatar={p.avatar ?? p.accountThumb} size={30} />
      <div className="row-main">
        <span className="row-title">
          {p.showTitle ? <><span className="ep-code">S{p.season} E{p.episode}</span>{p.title}</> : name}
        </span>
        {sub && <small className="muted row-sub">{sub}</small>}
      </div>
      <div className="title-play-end">
        <time className="muted" dateTime={p.startedAt} title={new Date(p.startedAt).toLocaleString()}>{ago(p.startedAt)}</time>
        {pct !== null && <span className="play-pct" role="img" aria-label={`Stopped at ${pct}%`}><span className="progress"><span style={{ width: `${pct}%` }} /></span>{pct}%</span>}
      </div>
    </li>
  );
}

const SHOWN = 5;
export function useWorkPlays(workId: string) {
  return useApi<Play[]>(`/history?workId=${workId}&limit=20`);
}

/** The plays of one title, on its page (or embedded inside the Library & Activity hub). */
export function WatchHistory({ workId, embedded = false }: { workId: string; embedded?: boolean }) {
  const { data, error, reload } = useWorkPlays(workId);
  const [all, setAll] = useState(false);
  if (embedded) {
    if (error) {
      return (
        <div className="hub-empty">
          <p className="muted" role="alert">Couldn’t load watch history: {error}</p>
          <button className="link-btn" onClick={reload}>Try again</button>
        </div>
      );
    }
    if (!data) return <p className="hub-empty muted">Loading…</p>;
    if (!data.length) return <p className="hub-empty muted">No plays recorded yet.</p>;
    const people = new Set(data.map((p) => p.account)).size;
    const summary = `${data.length}${data.length === 20 ? '+' : ''} play${data.length > 1 ? 's' : ''}${people > 1 ? ` by ${people} people` : ''}`;
    return (
      <div className="watch-history-embedded">
        <ol className="hub-list">{(all ? data : data.slice(0, SHOWN)).map((p) => <TitlePlay key={`${p.serverId}:${p.id}`} p={p} />)}</ol>
        <div className="hub-list-foot">
          <span className="muted">{summary}</span>
          {data.length > SHOWN && <button className="link-btn" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all (${data.length})`}</button>}
        </div>
      </div>
    );
  }
  if (!data?.length) return null;
  const people = new Set(data.map((p) => p.account)).size;
  // ponytail: counts what the last 20 plays hold; a server-side total if anyone needs the true count.
  const summary = `${data.length}${data.length === 20 ? '+' : ''} play${data.length > 1 ? 's' : ''}${people > 1 ? ` by ${people} people` : ''}`;
  return (
    <section className="watch-history" aria-labelledby="watch-history">
      <div className="section-head">
        <h2 id="watch-history">Watch history <small className="muted">{summary}</small></h2>
        {data.length > SHOWN && <button className="link-btn" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show more'}</button>}
      </div>
      <ol className="grouped">{(all ? data : data.slice(0, SHOWN)).map((p) => <TitlePlay key={`${p.serverId}:${p.id}`} p={p} />)}</ol>
    </section>
  );
}

const STOP_PRESETS = [
  ['4K transcode', '4K HDR has to be converted for your TV, which this server cannot keep up with. Please choose 1080p quality and play it again.'],
  ['Paused too long', 'Your stream has been paused for a while, freeing up the server.'],
  ['Maintenance', 'The server is restarting for maintenance. It will be back in a couple of minutes.'],
] as const;

function NowPlaying() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, reload } = useApi<Live[]>('/now-playing');
  const { data: targets } = useApi<{ id: string; name: string; config?: { resolutions?: Record<string, string> } }[]>(admin ? '/quality/targets' : null);
  const [stopping, setStopping] = useState<Live>();
  const [reason, setReason] = useState<string>(STOP_PRESETS[0][1]);
  const [ending, setEnding] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [reload]);
  if (!data?.length) return null;

  // A stream Muse serves itself: its own session API ends it, and there is no player message to send. Anyone may stop their own.
  const isNative = (n: Live) => n.serverKind === 'muse';
  const mine = (n: Live) => !!me && n.account === `muse:${me.id}`;
  const stopNative = async (n: Live) => {
    const what = `${itemLabel(n)}${n.player?.title ? ` on ${n.player.title}` : ''}`;
    // Someone else's stream gets a question first, as the Plex flow does; your own just stops.
    if (!mine(n) && !confirm(`Stop ${n.name}’s stream of ${what}? Their player stops the next time it reports in, within a few seconds.`)) return;
    setEnding(n.id);
    try {
      await api(`/playback/sessions/${n.id}/stop`, { method: 'POST' });
      toast(mine(n) ? `Stopped ${what}.` : `Stopped ${n.name}’s stream of ${what}.`);
      heading.current?.focus(); // the card (and its button) is about to go
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setEnding(undefined);
    }
  };

  const target1080 = targets?.find((t) => /1080p/i.test(t.name) || ((t.config?.resolutions?.['1080p'] === 'must' || t.config?.resolutions?.['1080p'] === 'prefer') && t.config?.resolutions?.['2160p'] !== 'must' && t.config?.resolutions?.['2160p'] !== 'prefer'));
  const grab1080p = async (n: Live) => {
    if (!n.workId || !target1080) return;
    try {
      const next = [...new Set([...(n.versions ?? []), target1080.id])];
      await api(`/works/${n.workId}`, { method: 'PATCH', json: { versions: next } });
      toast(`Added “${target1080.name}” as an extra version for ${n.title} and started searching.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const confirmStop = async () => {
    if (!stopping) return;
    setBusy(true);
    try {
      await api(`/now-playing/${stopping.serverId}/stop`, { json: { session: stopping.id, reason } });
      toast(`Stopped ${stopping.name}’s stream${stopping.serverName ? ` on ${stopping.serverName}` : ''}.`);
      setStopping(undefined);
      setTimeout(reload, 1500);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="now-playing">
      <h2 id="now-playing" className="section-title" tabIndex={-1} ref={heading}>Playing now</h2>
      <ul className="now-playing">
        {data.map((n) => {
          const pct = n.durationMs ? Math.min(100, (n.positionMs / n.durationMs) * 100) : 0;
          const tags = streamTags(n.stream);
          const transcoding4k = admin && n.decision === 'transcode' && n.stream?.videoDecision === 'transcode' && /4k|2160/i.test(n.stream?.videoResolution ?? '') && n.workId && target1080 && !n.versions?.includes(target1080.id);
          return (
            <li key={n.id} className={`now-card${n.decision === 'transcode' ? ' now-transcode' : ''}`}>
              <div className="now-top">
                <Face name={n.name} avatar={n.avatar} size={44} />
                <div className="row-main">
                  <span className="row-title">{n.workId ? <Link to="/work/$id" params={{ id: n.workId }}>{itemLabel(n)}</Link> : itemLabel(n)}</span>
                  <small className="muted">
                    {n.name}{n.player?.title && ` on ${n.player.title}`}{n.state === 'paused' && ' · Paused'}
                  </small>
                  {(n.decision || tags.length > 0 || n.serverName) && (
                    <div className="now-tags">
                      {n.serverName && <span className="now-tag">{n.serverName}</span>}
                      {n.decision && <span className={`now-tag ${n.decision === 'transcode' ? 'now-tag-warn' : 'now-tag-ok'}`}>{DECISION[n.decision] ?? n.decision}</span>}
                      {tags.map((t) => <span key={t} className="now-tag">{t}</span>)}
                    </div>
                  )}
                  <div className="progress" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="How far through"><span style={{ width: `${pct}%` }} /></div>
                </div>
              </div>
              {(isNative(n) ? admin || mine(n) : admin && (transcoding4k || ['plex', 'jellyfin', 'emby'].includes(n.serverKind))) && (
                <div className="now-actions">
                  {transcoding4k && <button className="pill pill-brand pill-sm" onClick={() => void grab1080p(n)}>Also grab 1080p copy</button>}
                  {['plex', 'jellyfin', 'emby'].includes(n.serverKind) && (
                    <button className="pill pill-glass pill-sm" aria-label={`Stop ${n.name}’s stream`} onClick={() => { setStopping(n); setReason(transcoding4k ? STOP_PRESETS[0][1] : STOP_PRESETS[1][1]); }}>Stop stream</button>
                  )}
                  {isNative(n) && <button className="pill pill-glass pill-sm" disabled={ending === n.id} aria-label={`Stop stream: ${itemLabel(n)}${n.player?.title ? ` on ${n.player.title}` : ''}${mine(n) ? '' : `, ${n.name}`}`} onClick={() => void stopNative(n)}>{ending === n.id ? 'Stopping…' : 'Stop stream'}</button>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {stopping && (() => {
        const srvLabel = stopping.serverKind === 'jellyfin' ? 'Jellyfin' : stopping.serverKind === 'emby' ? 'Emby' : 'Plex';
        return (
          <div className="panel stop-panel">
            <div className="panel-head">
              <h2>Stop {stopping.name}’s stream of {stopping.title}</h2>
              <p className="muted">{srvLabel} shows this message directly on their screen when playback stops.</p>
            </div>
            <div className="chips">
              {STOP_PRESETS.map(([label, msg]) => <button key={label} type="button" aria-pressed={reason === msg} onClick={() => setReason(msg)}>{label}</button>)}
            </div>
            <div className="inline-form">
              <input aria-label="Message for viewer" value={reason} onChange={(e) => setReason(e.target.value)} className="grow" />
              <button className="pill pill-brand" disabled={busy} onClick={() => void confirmStop()}>{busy ? 'Stopping…' : `Stop stream on ${srvLabel}`}</button>
              <button className="pill pill-glass" type="button" onClick={() => setStopping(undefined)}>Cancel</button>
            </div>
          </div>
        );
      })()}
    </section>
  );
}

const PAGE = 50;
const MEDIA_FILTERS = [['', 'All'], ['movie', 'Movies'], ['episode', 'TV'], ['track', 'Music']] as const;
export function History() {
  const [who, setWho] = useState('');
  const [mediaType, setMediaType] = useState('');
  const [plays, setPlays] = useState<Play[]>();
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string>();
  const load = async (before?: string) => {
    try {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (who) qs.set('account', who);
      if (mediaType) qs.set('type', mediaType);
      if (before) qs.set('before', before);
      const page = await api<Play[]>(`/history?${qs}`);
      setPlays((p) => (before ? [...(p ?? []), ...page] : page));
      setMore(page.length === PAGE);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => { void load(); }, [who, mediaType]); // load only changes with filters
  // People to filter by: whoever shows up in what's loaded (the first page holds the regulars).
  const [people, setPeople] = useState<[string, string][]>([]);
  useEffect(() => {
    if (!plays || who) return;
    setPeople([...new Map(plays.map((p) => [p.account, p.username ?? p.accountName ?? p.account])).entries()]);
  }, [plays, who]);

  return (
    <div className="page">
      <div className="page-title-block">
        <h1 className="page-title">History</h1>
      </div>
      <NowPlaying />
      <div className="toolbar">
        <div className="chips chips-scroll" role="group" aria-label="Media type">
          {MEDIA_FILTERS.map(([id, label]) => <button key={id} aria-pressed={mediaType === id} onClick={() => setMediaType(id)}>{label}</button>)}
        </div>
        {people.length > 1 && (
          <select aria-label="Whose plays" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Everyone</option>
            {people.map(([acct, name]) => <option key={acct} value={acct}>{name}</option>)}
          </select>
        )}
      </div>
      {error && <p className="empty">{error}</p>}
      {plays && !plays.length && (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">Nothing watched yet. Plays show up here as people watch in Muse. If you connect Plex or Jellyfin, what is watched there shows here too.</p>
        </div>
      )}
      {plays && plays.length > 0 && (
        <table className="data data-page">
          <thead><tr><th>Who</th><th>Title</th><th className="col-extra">Progress</th><th className="num col-extra">Watched</th><th className="col-extra">Device</th><th className="col-extra">Stream</th><th className="num">When</th></tr></thead>
          <tbody>{plays.map((p) => <PlayRow key={`${p.serverId}:${p.id}`} p={p} />)}</tbody>
        </table>
      )}
      {more && <div className="toolbar"><button className="pill pill-glass" onClick={() => void load(plays?.at(-1)?.startedAt)}>Show more</button></div>}
    </div>
  );
}
