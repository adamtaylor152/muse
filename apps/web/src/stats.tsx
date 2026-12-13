// The Stats page: what people watch and what the library holds. Charts are plain SVG and HTML, no chart library.
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ago, api, bytes, useApi } from './api.ts';
import { tmdbImg } from './data.ts';
import { canDo, useMe } from './auth.tsx';
import { Face } from './history.tsx';
import { MusicStatsSection } from './music-extras.tsx';

type Totals = { plays: number; watchedMs: number; people: number; titles: number; movieMs: number; episodeMs: number; musicMs?: number; trackPlays?: number };
type Face_ = { name: string; avatar: string | null };
type Stats = {
  range: { from: string; to: string; tz: string };
  totals: Totals; previous: Totals;
  daily: { day: string; plays: number; watchedMs: number }[];
  heatmap: { dow: number; hour: number; plays: number; watchedMs: number }[];
  calendar: { day: string; plays: number; watchedMs: number }[];
  streaks: { current: number; longest: number };
  titles: { workId: string | null; title: string; year: number | null; mediaType: string; plays: number; watchedMs: number; people: number; posterPath: string | null; watchers: Face_[] | null }[];
  people: { account: string; name: string; avatar: string | null; userId: string | null; plays: number; watchedMs: number; lastAt: string }[];
  players: { product: string; platform: string; plays: number; watchedMs: number }[];
  decisions: { decision: string; plays: number }[];
  peak: { streams: number; at: string | null };
  binge: { show: string; name: string; day: string; episodes: number } | null;
  library: { composition: { kind: string; titles: number; files: number; bytes: number }[]; resolutions: { resolution: string; files: number; bytes: number }[]; growth: { snapshots: { day: string; titles: number; bytes: number }[]; imports: { day: string; bytes: number; files: number }[] } };
  disk: { bucket: string; kind: string; titles: number; bytes: number }[] | null;
  cleanup: { neverWatched: Clean[]; stale: Clean[] } | null;
  firstWatch: { seconds: number | null; titles: number };
  flow: { requested: number; approved: number; downloaded: number; watched: number };
  taste: { a: string; aAvatar: string | null; b: string; bAvatar: string | null; shared: number; score: number }[];
  profile: { name: string; avatar: string | null; joined: string | null; firstAt: string; lastAt: string; plays: number; watchedMs: number } | null;
  hidden: boolean;
  music?: {
    topAlbums: { album: string; artist: string | null; workId: string | null; plays: number; watchedMs: number }[];
    topArtists: { artist: string; plays: number; watchedMs: number }[];
  };
  unwatchedRequests: { total: number; items: { workId: string; title: string; username: string; requestedAt: string }[] };
};
type Clean = { workId: string; kind: string; title: string; bytes: number; addedAt?: string; lastAt?: string };

// Dark-surface categorical slots (validated: CVD ΔE ≥ 11 on #0f0f0f). Colour follows the thing, never its rank.
const C = { blue: '#338ced', orange: '#e76624', aqua: '#00a888', yellow: '#d28e05' };
const KIND: Record<string, [string, string]> = { movie: ['Movies', C.blue], series: ['TV', C.orange], artist: ['Artists', C.aqua], album: ['Albums', C.yellow] };
const NOUN: Record<string, string> = { movie: 'movies', series: 'shows', artist: 'artists', album: 'albums' };
const DECISION: Record<string, [string, string]> = { 'direct play': ['Direct play', C.blue], 'direct stream': ['Direct stream', C.aqua], transcode: ['Transcoding', C.orange] };
// Last watched, newest to never: one blue ramp, then orange for never (what can go).
const BUCKET: [string, string, string][] = [['month', 'This month', '#84b9f3'], ['months', '1–6 months', '#338ced'], ['year', '6–12 months', '#1b64be'], ['older', 'Over a year', '#0f4a96'], ['never', 'Never watched', C.orange]];
const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '12 months']] as const;
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const hours = (ms: number) => ms / 3_600_000;
const fmtHours = (ms: number) => { const h = hours(ms); return h >= 100 ? Math.round(h).toLocaleString() : h >= 10 ? h.toFixed(0) : h.toFixed(1); };
const dayLabel = (d: string, o: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, o);
const span = (sec: number) => (sec < 3600 ? `${Math.round(sec / 60)} min` : sec < 172_800 ? `${Math.round(sec / 3600)} hr` : `${Math.round(sec / 86_400)} days`);
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });

function Delta({ now, before }: { now: number; before: number }) {
  if (!before) return now ? <span className="delta">New this period</span> : null;
  const pct = Math.round(((now - before) / before) * 100);
  if (!pct) return <span className="delta muted">Same as the period before</span>;
  return <span className={`delta ${pct > 0 ? 'up' : 'down'}`}>{pct > 0 ? '▲' : '▼'} {Math.abs(pct)}% <span className="muted">vs the period before</span></span>;
}

function Tile({ label, value, unit, now, before }: { label: string; value: string; unit?: string; now: number; before: number }) {
  return (
    <div className="tile">
      <span className="tile-label">{label}</span>
      <span className="tile-value">{value}{unit && <small> {unit}</small>}</span>
      <Delta now={now} before={before} />
    </div>
  );
}

/** One series over time: an area with a crosshair and a readout. */
function Trend({ points, format, label, color = C.blue, formatX, formatAxisX }: {
  points: { x: string; y: number }[];
  format: (v: number) => string;
  label: string;
  color?: string;
  formatX?: (x: string) => string;
  formatAxisX?: (x: string) => string;
}) {
  const [hover, setHover] = useState<number>();
  const ref = useRef<SVGSVGElement>(null);
  const W = 800, H = 220, P = 8;
  const max = Math.max(...points.map((p) => p.y), 1);
  const x = (i: number) => P + (points.length < 2 ? 0 : (i / (points.length - 1)) * (W - 2 * P));
  const y = (v: number) => H - P - (v / max) * (H - 2 * P);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join('');
  const id = `g${label.replace(/\W/g, '')}`;
  if (!points.length) return null;
  const h = hover !== undefined ? points[hover] : undefined;
  const renderX = formatX ?? ((v: string) => dayLabel(v, { weekday: 'short', month: 'short', day: 'numeric' }));
  const renderAxisX = formatAxisX ?? ((v: string) => dayLabel(v));
  return (
    <figure className="trend">
      <div className="trend-readout" aria-live="polite">{h ? <><strong>{format(h.y)}</strong> <span className="muted">{renderX(h.x)}</span></> : <span className="muted">Max {format(max)}</span>}</div>
      <div className="trend-plot">
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} preserveAspectRatio="none"
        onMouseMove={(e) => { const r = ref.current!.getBoundingClientRect(); setHover(Math.max(0, Math.min(points.length - 1, Math.round(((e.clientX - r.left) / r.width) * (points.length - 1))))); }}
        onMouseLeave={() => setHover(undefined)}>
        <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={color} stopOpacity="0.45" /><stop offset="1" stopColor={color} stopOpacity="0" /></linearGradient></defs>
        {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={0} x2={W} y1={y(max * f)} y2={y(max * f)} className="grid-line" vectorEffect="non-scaling-stroke" />)}
        <path d={`${line}L${x(points.length - 1)},${H - P}L${x(0)},${H - P}Z`} fill={`url(#${id})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        {hover !== undefined && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} className="crosshair" vectorEffect="non-scaling-stroke" />}
      </svg>
      {hover !== undefined && <span className="trend-dot" style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(points[hover]!.y) / H) * 100}%`, background: color }} />}
      </div>
      <div className="trend-axis muted"><span>{renderAxisX(points[0]!.x)}</span><span>{renderAxisX(points.at(-1)!.x)}</span></div>
    </figure>
  );
}

/** Weekday × hour: when people watch. One blue, stronger for more. */
function Heatmap({ cells }: { cells: Stats['heatmap'] }) {
  const [hover, setHover] = useState<string>();
  const at = new Map(cells.map((c) => [`${c.dow}:${c.hour}`, c]));
  const max = Math.max(...cells.map((c) => c.watchedMs), 1);
  const best = cells.reduce<Stats['heatmap'][number] | undefined>((b, c) => (!b || c.watchedMs > b.watchedMs ? c : b), undefined);
  return (
    <div className="heatmap-wrap">
      <div className="heatmap" role="img" aria-label={best ? `Busiest: ${DAYS[best.dow - 1]} around ${hourLabel(best.hour)}` : 'No plays yet'}>
        {DAYS.map((d, di) => (
          <div key={d} className="heat-row">
            <span className="heat-day muted">{d}</span>
            {Array.from({ length: 24 }, (_, h) => {
              const c = at.get(`${di + 1}:${h}`);
              const v = c ? c.watchedMs / max : 0;
              return <span key={h} className="heat-cell" style={{ '--v': v } as CSSProperties}
                onMouseEnter={() => setHover(`${d} ${hourLabel(h)}: ${c ? `${fmtHours(c.watchedMs)} hr, ${c.plays} ${c.plays === 1 ? 'play' : 'plays'}` : 'nothing'}`)} onMouseLeave={() => setHover(undefined)} />;
            })}
          </div>
        ))}
        <div className="heat-row heat-hours muted"><span className="heat-day" />{[0, 6, 12, 18].map((h) => <span key={h} style={{ gridColumn: `${h + 2} / span 6` }}>{hourLabel(h)}</span>)}</div>
      </div>
      <p className="muted readout">{hover ?? (best ? `Busiest: ${DAY_NAMES[best.dow - 1]}s around ${hourLabel(best.hour)}` : 'Hover a square for details.')}</p>
    </div>
  );
}

/** The last year, a square a day. */
function Calendar({ days, streaks }: { days: Stats['calendar']; streaks: Stats['streaks'] }) {
  const [hover, setHover] = useState<string>();
  const by = new Map(days.map((d) => [d.day, d]));
  const max = Math.max(...days.map((d) => d.watchedMs), 1);
  const today = new Date();
  const start = new Date(today);
  start.setDate(start.getDate() - 364 - ((start.getDay() + 6) % 7)); // a Monday, about a year ago
  const cells: string[] = [];
  for (const d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) cells.push(d.toLocaleDateString('en-CA'));
  const total = days.reduce((n, d) => n + d.watchedMs, 0);
  return (
    <div>
      <div className="calendar" role="img" aria-label={`${days.length} days with something watched in the last year`}>
        {cells.map((d) => {
          const c = by.get(d);
          return <span key={d} style={{ '--v': c ? 0.2 + 0.8 * (c.watchedMs / max) : 0 } as CSSProperties} className="heat-cell"
            onMouseEnter={() => setHover(`${dayLabel(d, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}: ${c ? `${fmtHours(c.watchedMs)} hr` : 'nothing watched'}`)} onMouseLeave={() => setHover(undefined)} />;
        })}
      </div>
      <p className="muted readout">{hover ?? `${fmtHours(total)} hours over ${days.length} days. Current streak ${streaks.current} ${streaks.current === 1 ? 'day' : 'days'}, longest ${streaks.longest}.`}</p>
    </div>
  );
}

/** Parts of a whole as one bar with 2px gaps, plus a labelled legend. */
function Split({ parts, format }: { parts: { label: string; value: number; color: string }[]; format: (v: number) => string }) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  if (!total) return <p className="muted">Nothing yet.</p>;
  return (
    <div className="split">
      <div className="split-bar" role="img" aria-label={parts.map((p) => `${p.label} ${format(p.value)}`).join(', ')}>
        {parts.filter((p) => p.value > 0).map((p) => <span key={p.label} title={`${p.label}: ${format(p.value)} (${Math.round((p.value / total) * 100)}%)`} style={{ flexGrow: p.value, background: p.color }} />)}
      </div>
      <ul className="legend">{parts.filter((p) => p.value > 0).map((p) => <li key={p.label}><i style={{ background: p.color }} />{p.label} <strong>{format(p.value)}</strong> <span className="muted">{Math.round((p.value / total) * 100)}%</span></li>)}</ul>
    </div>
  );
}

/** Steps that each keep part of the one before: bars shrink, with what share carried on. */
function Funnel({ steps }: { steps: [string, number][] }) {
  const top = Math.max(steps[0]?.[1] ?? 0, 1);
  return (
    <ol className="funnel">
      {steps.map(([label, n], i) => (
        <li key={label}>
          <span className="funnel-bar" style={{ width: `${Math.max((n / top) * 100, 2)}%` }} />
          <span className="funnel-label">{label}</span>
          <strong>{n.toLocaleString()}</strong>
          {i > 0 && <span className="muted">{steps[i - 1]![1] ? `${Math.round((n / steps[i - 1]![1]) * 100)}%` : '–'}</span>}
        </li>
      ))}
    </ol>
  );
}

/** A ranked list with bars. */
function Bars({ rows }: { rows: { key: string; label: ReactNode; value: number; text: string; lead?: ReactNode }[] }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <ol className="bars">
      {rows.map((r) => (
        <li key={r.key}>
          {r.lead}
          <div className="bar-main"><span className="bar-label">{r.label}</span><span className="bar-track"><span style={{ width: `${(r.value / max) * 100}%` }} /></span></div>
          <span className="bar-value">{r.text}</span>
        </li>
      ))}
    </ol>
  );
}

function Card({ title, lede, wide, children }: { title: string; lede?: string; wide?: boolean; children: ReactNode }) {
  return <section className={`stat-card${wide ? ' wide' : ''}`}><h2>{title}</h2>{lede && <p className="muted">{lede}</p>}{children}</section>;
}

function growthSeries(g: Stats['library']['growth']) {
  // From each file's arrival until the first snapshot, then the snapshots themselves.
  const first = g.snapshots[0]?.day;
  let sum = 0;
  const pts = g.imports.filter((i) => !first || i.day < first).map((i) => ({ x: i.day, y: (sum += i.bytes) }));
  const all = [...pts, ...g.snapshots.map((s) => ({ x: s.day, y: s.bytes }))];
  const today = new Date().toLocaleDateString('en-CA');
  return all.length && all.at(-1)!.x < today ? [...all, { x: today, y: all.at(-1)!.y }] : all; // carry the line to today
}

export function StatsPage() {
  const admin = canDo(useMe(), 'admin');
  const [days, setDays] = useState<number>(30);
  const [who, setWho] = useState('');
  const [wrapped, setWrapped] = useState<'user' | 'household' | null>(null);
  const [statsTab, setStatsTab] = useState<'overview' | 'music'>('overview');
  const { data: me } = useApi<{ account: string | null }>('/me/sharing');
  const path = useMemo(() => {
    const to = new Date();
    const from = new Date(to.getTime() - days * 86_400_000);
    return `/stats?from=${from.toISOString()}&to=${to.toISOString()}&tz=${encodeURIComponent(tz)}${who ? `&account=${encodeURIComponent(who)}` : ''}`;
  }, [days, who]);
  const { data: s, error } = useApi<Stats>(path);
  const [people, setPeople] = useState<Stats['people']>([]);
  useEffect(() => { if (s && !who) setPeople(s.people); }, [s, who]);

  return (
    <div className="page stats-page">
      <div className="stats-head">
        <div className="page-title-block">
          <h1 className="page-title">Stats</h1>
          <p className="lede">What everyone’s watching and listening to, and what your library holds.</p>
        </div>
        <div className="toolbar">
          {me?.account && <button className="pill pill-brand" onClick={() => setWrapped('user')}>Your {new Date().getFullYear()} Wrapped</button>}
          {(admin || people.length >= 3) && <button className="pill pill-glass" onClick={() => setWrapped('household')}>Household {new Date().getFullYear()} Wrapped</button>}
        </div>
      </div>
      <div className="stats-filters">
        <div className="chips" role="tablist" aria-label="Stats section">
          <button role="tab" aria-selected={statsTab === 'overview'} aria-pressed={statsTab === 'overview'} onClick={() => setStatsTab('overview')}>Overview</button>
          <button role="tab" aria-selected={statsTab === 'music'} aria-pressed={statsTab === 'music'} onClick={() => setStatsTab('music')}>Music</button>
        </div>
        <div className="chips chips-scroll" role="group" aria-label="Time range">{RANGES.map(([d, l]) => <button key={d} aria-pressed={days === d} onClick={() => setDays(d)}>{l}</button>)}</div>
        {statsTab === 'overview' && people.length > 1 && (
          <select className="select-pill" aria-label="Whose watching" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Everyone</option>
            {people.map((p) => <option key={p.account} value={p.account}>{p.name}</option>)}
          </select>
        )}
      </div>
      {statsTab === 'music' ? <MusicStatsSection days={days} /> : <>
      {error && <p className="empty">{error}</p>}
      {!s ? !error && <div className="stats-grid" aria-busy="true">{[1, 2, 3, 4].map((i) => <div key={i} className="stat-card skeleton" />)}</div> : (
        <div className="stats-grid">
          {s.profile && (
            <section className="profile wide">
              <Face name={s.profile.name} avatar={s.profile.avatar} size={72} />
              <div>
                <h2>{s.profile.name}</h2>
                <p className="muted">{fmtHours(s.profile.watchedMs)} hours over {s.profile.plays.toLocaleString()} plays, all time. Watching since {dayLabel(s.profile.firstAt.slice(0, 10), { month: 'long', year: 'numeric' })}{s.profile.joined ? `, here since ${dayLabel(s.profile.joined.slice(0, 10), { month: 'long', year: 'numeric' })}` : ''}. Last watched {ago(s.profile.lastAt)}.</p>
              </div>
            </section>
          )}
          {s.hidden && <p className="muted wide">Breakdowns by person show once at least three people share what they watch.</p>}
          <div className="tiles wide">
            <Tile label="Hours watched" value={fmtHours(s.totals.watchedMs)} now={s.totals.watchedMs} before={s.previous.watchedMs} />
            <Tile label="Plays" value={s.totals.plays.toLocaleString()} now={s.totals.plays} before={s.previous.plays} />
            <Tile label="Titles" value={s.totals.titles.toLocaleString()} now={s.totals.titles} before={s.previous.titles} />
            <Tile label={who ? 'Longest streak' : 'People watching'} value={String(who ? s.streaks.longest : s.totals.people)} unit={who ? 'days' : undefined} now={who ? 0 : s.totals.people} before={who ? 0 : s.previous.people} />
          </div>

          <Card title="Hours watched each day" wide>
            <Trend label="Hours watched each day" points={s.daily.map((d) => ({ x: d.day, y: d.watchedMs }))} format={(v) => `${fmtHours(v)} hr`} />
            <details className="data-table"><summary>Show as a table</summary>
              <table><thead><tr><th>Day</th><th>Plays</th><th>Hours</th></tr></thead><tbody>{s.daily.filter((d) => d.plays).map((d) => <tr key={d.day}><td>{dayLabel(d.day, { weekday: 'short', month: 'short', day: 'numeric' })}</td><td>{d.plays}</td><td>{fmtHours(d.watchedMs)}</td></tr>)}</tbody></table>
            </details>
          </Card>

          {s.titles.length > 0 && (
            <Card title="Most watched">
              <table className="data rank-list">
                <tbody>
                  {s.titles.map((t, i) => (
                    <tr key={t.workId ?? t.title}>
                      <td className="rank">{i + 1}</td>
                      <td className="col-main">
                        <span className="cell-title">
                          {t.posterPath ? <img src={tmdbImg('w92', t.posterPath)} alt="" loading="lazy" /> : <span className="thumb" aria-hidden="true" />}
                          {t.workId ? <Link to="/work/$id" params={{ id: t.workId }}>{t.title}</Link> : t.title}
                        </span>
                      </td>
                      <td className="col-extra">{t.watchers && <span className="watchers small">{t.watchers.map((w) => <span key={w.name} title={w.name}><Face name={w.name} avatar={w.avatar} size={20} /></span>)}</span>}</td>
                      <td className="num muted">{t.plays} {t.plays === 1 ? 'play' : 'plays'}</td>
                      <td className="num">{fmtHours(t.watchedMs)} hr</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}

          {!who && s.people.length > 0 && (
            <Card title="Who watches most">
              <Bars rows={s.people.map((p) => ({ key: p.account, lead: <Face name={p.name} avatar={p.avatar} size={28} />, label: <button className="link-btn" onClick={() => setWho(p.account)}>{p.name}</button>, value: p.watchedMs, text: `${fmtHours(p.watchedMs)} hr` }))} />
            </Card>
          )}

          <Card title="When people watch"><Heatmap cells={s.heatmap} /></Card>
          <Card title="The last year"><Calendar days={s.calendar} streaks={s.streaks} /></Card>

          <Card title={s.totals.musicMs ? 'Movies, TV and music' : 'Movies and TV'}>
            <Split parts={[
              { label: 'Movies', value: s.totals.movieMs, color: C.blue },
              { label: 'TV', value: s.totals.episodeMs, color: C.orange },
              ...(s.totals.musicMs ? [{ label: 'Music', value: s.totals.musicMs, color: C.aqua }] : []),
            ]} format={(v) => `${fmtHours(v)} hr`} />
            <div className="facts-row">
              {s.binge && <p><strong>Biggest binge</strong><br />{s.binge.name} watched {s.binge.episodes} episodes of {s.binge.show} on {dayLabel(s.binge.day, { weekday: 'long', month: 'short', day: 'numeric' })}.</p>}
              {s.firstWatch.seconds !== null && <p><strong>Download to first watch</strong><br />Usually {span(s.firstWatch.seconds)}, over {s.firstWatch.titles} titles.</p>}
            </div>
          </Card>

          {s.music && (s.music.topAlbums.length > 0 || s.music.topArtists.length > 0) && (
            <Card title="Music & Plexamp" lede={`${fmtHours(s.totals.musicMs ?? 0)} hr across ${(s.totals.trackPlays ?? 0).toLocaleString()} track plays`} wide>
              <div className="music-stats-grid">
                {s.music.topAlbums.length > 0 && (
                  <div>
                    <h3>Top albums</h3>
                    <Bars rows={s.music.topAlbums.map((a) => ({
                      key: `${a.artist ?? ''}:${a.album}`,
                      label: a.workId ? <Link to="/work/$id" params={{ id: a.workId }}>{a.album}{a.artist ? ` · ${a.artist}` : ''}</Link> : <>{a.album}{a.artist ? ` · ${a.artist}` : ''}</>,
                      value: a.plays,
                      text: `${a.plays} ${a.plays === 1 ? 'play' : 'plays'}`,
                    }))} />
                  </div>
                )}
                {s.music.topArtists.length > 0 && (
                  <div>
                    <h3>Top artists</h3>
                    <Bars rows={s.music.topArtists.map((a) => ({
                      key: a.artist,
                      label: a.artist,
                      value: a.watchedMs,
                      text: `${fmtHours(a.watchedMs)} hr`,
                    }))} />
                  </div>
                )}
              </div>
            </Card>
          )}

          <Card title="Playback">
            <Split parts={s.decisions.map((d) => ({ label: DECISION[d.decision]?.[0] ?? d.decision, value: d.plays, color: DECISION[d.decision]?.[1] ?? '#8e8e93' }))} format={(v) => `${v} ${v === 1 ? 'play' : 'plays'}`} />
            <p className="muted">Most at once: <strong className="ink">{s.peak.streams}</strong> {s.peak.streams === 1 ? 'stream' : 'streams'}{s.peak.at && `, ${new Date(s.peak.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`}.</p>
            {s.players.length > 0 && <Bars rows={s.players.map((p) => ({ key: p.product + p.platform, label: <>{p.product} <span className="muted">{p.platform}</span></>, value: p.plays, text: String(p.plays) }))} />}
          </Card>

          <Card title="Library">
            <Split parts={s.library.composition.map((c) => ({ label: KIND[c.kind]?.[0] ?? c.kind, value: c.bytes, color: KIND[c.kind]?.[1] ?? '#8e8e93' }))} format={bytes} />
            <p className="muted">{s.library.composition.map((c) => `${c.titles.toLocaleString()} ${NOUN[c.kind] ?? c.kind}`).join(', ')}.</p>
            <Bars rows={s.library.resolutions.map((r) => ({ key: r.resolution, label: r.resolution === 'unknown' ? 'Unknown' : r.resolution === '2160p' ? '4K' : r.resolution, value: r.bytes, text: `${bytes(r.bytes)} · ${r.files} files` }))} />
          </Card>

          <Card title="Library size over time">
            <Trend label="Library size over time" points={growthSeries(s.library.growth)} format={bytes} color={C.aqua} />
          </Card>

          <PlexBandwidthCard />

          {s.disk && (
            <Card title="Disk space by when it was last watched" wide>
              {(() => {
                const sum = (b: string) => s.disk!.filter((d) => d.bucket === b).reduce((n, d) => n + d.bytes, 0);
                const reclaim = sum('never') + sum('older');
                return (
                  <>
                    <Split parts={BUCKET.map(([b, label, color]) => ({ label, value: sum(b), color }))} format={bytes} />
                    {reclaim > 0 && <p className="callout"><span>Never watched, or not watched in over a year: <strong>{bytes(reclaim)}</strong>. A clean-up rule in Settings can clear these.</span></p>}
                  </>
                );
              })()}
              {s.cleanup && (
                <div className="cleanup">
                  {([['Never watched, biggest first', s.cleanup.neverWatched, (c: Clean) => `added ${dayLabel(c.addedAt!.slice(0, 10), { month: 'short', year: 'numeric' })}`], ['Not watched in a year', s.cleanup.stale, (c: Clean) => `last ${dayLabel(c.lastAt!.slice(0, 10), { month: 'short', year: 'numeric' })}`]] as const).map(([h, list, sub]) => list.length > 0 && (
                    <div key={h}><h3>{h}</h3>
                      <table className="data">
                        <tbody>{list.map((c) => <tr key={c.workId}><td><Link to="/work/$id" params={{ id: c.workId }}>{c.title}</Link></td><td className="muted">{sub(c)}</td><td className="num">{bytes(c.bytes)}</td></tr>)}</tbody>
                      </table>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}

          {s.flow.requested > 0 && (
            <Card title="From request to watched">
              <Funnel steps={[['Asked for', s.flow.requested], ['Approved', s.flow.approved], ['Downloaded', s.flow.downloaded], ['Watched by whoever asked', s.flow.watched]]} />
            </Card>
          )}
          {s.taste.length > 0 && (
            <Card title="Whose tastes match">
              <ol className="taste">{s.taste.map((t) => (
                <li key={t.a + t.b}>
                  <span className="pair"><Face name={t.a} avatar={t.aAvatar} size={30} /><Face name={t.b} avatar={t.bAvatar} size={30} /></span>
                  <span className="row-main"><span>{t.a} and {t.b}</span><small className="muted">{t.shared} {t.shared === 1 ? 'title' : 'titles'} in common</small></span>
                  <strong>{Math.round(t.score * 100)}%</strong>
                </li>
              ))}</ol>
            </Card>
          )}

          {s.unwatchedRequests.total > 0 && (
            <Card title="Asked for, never watched" wide>
              <p className="muted">{s.unwatchedRequests.total} {s.unwatchedRequests.total === 1 ? 'title' : 'titles'} came in on request but the person who asked hasn’t watched {s.unwatchedRequests.total === 1 ? 'it' : 'them'} yet.</p>
              <ul className="rows">{s.unwatchedRequests.items.map((r) => <li key={r.workId + r.username} className="row"><div className="row-main"><Link className="row-title" to="/work/$id" params={{ id: r.workId }}>{r.title}</Link><small className="muted">{r.username}, asked {dayLabel(r.requestedAt.slice(0, 10))}</small></div></li>)}</ul>
            </Card>
          )}
        </div>
      )}
      </>}
      {wrapped && <WrappedDialog account={wrapped === 'user' ? me?.account ?? undefined : undefined} onClose={() => setWrapped(null)} />}
    </div>
  );
}

/** Plex LAN vs WAN bandwidth breakdown from /api/stats/bandwidth (admin only). */
function PlexBandwidthCard() {
  const admin = canDo(useMe(), 'admin');
  const [spanKey, setSpanKey] = useState<4 | 3 | 2>(4);
  const { data } = useApi<{ totalLan: number; totalWan: number; series: { at: number; lanBytes: number; wanBytes: number }[] }>(
    admin ? `/stats/bandwidth?timespan=${spanKey}` : null,
  );
  if (!admin || !data) return null;
  const total = data.totalLan + data.totalWan;
  const hourly = spanKey === 4;
  return (
    <Card title="Plex bandwidth (LAN vs WAN)" lede={total > 0 ? `${bytes(total)} transferred` : 'No traffic recorded in this range'}>
      <div className="chips" role="group" aria-label="Bandwidth span">
        {([[4, '24 hours'], [3, '7 days'], [2, '30 days']] as const).map(([k, l]) => (
          <button key={k} aria-pressed={spanKey === k} onClick={() => setSpanKey(k)}>{l}</button>
        ))}
      </div>
      {total === 0 ? (
        <p className="muted">No Plex bandwidth recorded during the selected period. Try a wider range above.</p>
      ) : (
        <>
          <Split parts={[{ label: 'Local (LAN)', value: data.totalLan, color: C.aqua }, { label: 'Remote (WAN)', value: data.totalWan, color: C.blue }]} format={bytes} />
          {data.series.length > 1 && (
            <Trend
              label="Plex bandwidth over time"
              points={data.series.map((p) => ({
                x: hourly ? new Date(p.at * 1000).toISOString() : new Date(p.at * 1000).toISOString().slice(0, 10),
                y: p.lanBytes + p.wanBytes,
              }))}
              format={bytes}
              formatX={hourly ? (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : undefined}
              formatAxisX={hourly ? (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : undefined}
              color={C.blue}
            />
          )}
        </>
      )}
    </Card>
  );
}

type WrappedRes = {
  year: number;
  scope: 'user' | 'household';
  totals: { plays: number; watchedMs: number; titles: number; movies: number; episodes: number; tracks: number; movieMs: number; episodeMs: number; musicMs: number; people: number };
  directPlayPct: number | null;
  topMovies: { workId: string | null; title: string; year: number | null; posterPath: string | null; plays: number; watchedMs: number }[];
  topShows: { workId: string | null; title: string; year: number | null; posterPath: string | null; plays: number; watchedMs: number }[];
  topArtists: { artist: string; plays: number; watchedMs: number }[];
  topAlbums: { album: string; artist: string | null; plays: number; watchedMs: number }[];
  topGenres: { genre: string; plays: number }[];
  peakWindow: { dow: number; hour: number } | null;
  longestStreak: number;
  biggestBinge: { show: string; name: string | null; day: string; episodes: number } | null;
  topWatchers: { account: string; name: string; avatar: string | null; plays: number; watchedMs: number }[];
  tasteTwin: { name: string; avatar: string | null; shared: number; score: number } | null;
};

/** Personal or Household Year in Review ("Muse Wrapped"): one vivid fact per slide. */
function WrappedDialog({ account, onClose }: { account?: string; onClose: () => void }) {
  const year = new Date().getFullYear();
  const [w, setW] = useState<WrappedRes>();
  const [err, setErr] = useState<string>();
  const [i, setI] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
    setErr(undefined);
    const qs = new URLSearchParams({ year: String(year), tz });
    if (account) qs.set('account', account);
    let live = true;
    api<WrappedRes>(`/stats/wrapped?${qs}`).then(
      (res) => { if (live) setW(res); },
      (e) => { if (live) { setW(undefined); setErr((e as Error).message || 'Could not load Wrapped.'); } },
    );
    return () => { live = false; };
  }, [account, year]);

  const subject = account ? 'you' : 'your household';
  const poss = account ? 'Your' : 'Household';
  const slides: ReactNode[] = err ? [<p key="err" className="muted">{err}</p>] : !w ? [<p key="l" className="muted">Gathering {year}…</p>] : !w.totals.plays ? [
    <><h2 key="e">Nothing yet</h2><p>Watch or listen on Plex or Jellyfin and your {year} Wrapped will appear here.</p></>,
  ] : [
    <>
      <p className="rw-kicker">In {year}, {subject} streamed</p>
      <p className="rw-big">{fmtHours(w.totals.watchedMs)}<small> hours</small></p>
      <p>{w.totals.plays.toLocaleString()} plays across {w.totals.titles} titles{w.totals.tracks ? ` and ${w.totals.tracks} tracks` : ''}.</p>
      {w.directPlayPct !== null && <p className="muted">{w.directPlayPct}% Direct Play / Direct Stream</p>}
    </>,
    w.topGenres.length > 0 && (
      <>
        <p className="rw-kicker">{poss} top genres</p>
        <p className="rw-big">{w.topGenres[0]!.genre}</p>
        <div className="chips" style={{ justifyContent: 'center', marginTop: '0.75rem' }}>
          {w.topGenres.map((g) => <span key={g.genre} className="now-tag">{g.genre} · {g.plays}</span>)}
        </div>
      </>
    ),
    w.topMovies[0] && (
      <>
        <p className="rw-kicker">{poss} #1 movie</p>
        {w.topMovies[0].posterPath && <img className="rw-poster" src={tmdbImg('w342', w.topMovies[0].posterPath)} alt="" />}
        <p className="rw-title">{w.topMovies[0].title}</p>
        <p>{w.topMovies[0].plays} {w.topMovies[0].plays === 1 ? 'play' : 'plays'} · {fmtHours(w.topMovies[0].watchedMs)} hours</p>
      </>
    ),
    w.topShows[0] && (
      <>
        <p className="rw-kicker">{poss} #1 TV show</p>
        {w.topShows[0].posterPath && <img className="rw-poster" src={tmdbImg('w342', w.topShows[0].posterPath)} alt="" />}
        <p className="rw-title">{w.topShows[0].title}</p>
        <p>{w.topShows[0].plays} episodes · {fmtHours(w.topShows[0].watchedMs)} hours</p>
      </>
    ),
    w.topArtists[0] && (
      <>
        <p className="rw-kicker">{poss} top music artist</p>
        <p className="rw-big">{w.topArtists[0].artist}</p>
        <p>{w.topArtists[0].plays} track plays{w.topAlbums[0] ? ` · Top album: ${w.topAlbums[0].album}` : ''}.</p>
      </>
    ),
    w.peakWindow && (
      <>
        <p className="rw-kicker">{poss} prime time</p>
        <p className="rw-big">{DAY_NAMES[w.peakWindow.dow - 1]}s<small> around {hourLabel(w.peakWindow.hour)}</small></p>
        <p>Movies {Math.round((w.totals.movieMs / (w.totals.watchedMs || 1)) * 100)}% · TV {Math.round((w.totals.episodeMs / (w.totals.watchedMs || 1)) * 100)}%{w.totals.musicMs ? ` · Music ${Math.round((w.totals.musicMs / (w.totals.watchedMs || 1)) * 100)}%` : ''}</p>
      </>
    ),
    (w.biggestBinge || w.longestStreak > 1) && (
      <>
        <p className="rw-kicker">{w.biggestBinge ? 'Biggest binge' : 'Longest streak'}</p>
        {w.biggestBinge ? (
          <>
            <p className="rw-big">{w.biggestBinge.episodes}<small> episodes</small></p>
            <p>of {w.biggestBinge.show} on {dayLabel(w.biggestBinge.day, { month: 'long', day: 'numeric' })}{w.longestStreak > 1 ? ` · Longest streak: ${w.longestStreak} days` : ''}.</p>
          </>
        ) : (
          <>
            <p className="rw-big">{w.longestStreak}<small> days</small></p>
            <p>in a row with something playing.</p>
          </>
        )}
      </>
    ),
    w.tasteTwin && (
      <>
        <p className="rw-kicker">Your taste twin</p>
        <div style={{ display: 'flex', justifyContent: 'center', margin: '0.75rem 0' }}><Face name={w.tasteTwin.name} avatar={w.tasteTwin.avatar} size={64} /></div>
        <p className="rw-title">{w.tasteTwin.name}</p>
        <p>{Math.round(w.tasteTwin.score * 100)}% match · {w.tasteTwin.shared} shared {w.tasteTwin.shared === 1 ? 'title' : 'titles'}</p>
      </>
    ),
    !account && w.topWatchers.length > 0 && (
      <>
        <p className="rw-kicker">Top household watchers</p>
        <ol className="rw-list">{w.topWatchers.map((p) => <li key={p.account}>{p.name} — {fmtHours(p.watchedMs)} hr</li>)}</ol>
      </>
    ),
  ].filter(Boolean);

  const last = slides.length - 1;
  return (
    <dialog ref={ref} className="rewind" onClose={onClose} aria-label={`${poss} ${year} Wrapped`}
      onKeyDown={(e) => { if (e.key === 'ArrowRight') setI((n) => Math.min(last, n + 1)); if (e.key === 'ArrowLeft') setI((n) => Math.max(0, n - 1)); }}>
      <div className="rw-progress">{slides.map((_, n) => <span key={n} className={n <= i ? 'on' : ''} />)}</div>
      <div className="rw-slide" key={i} onClick={() => setI((n) => (n < last ? n + 1 : n))}>{slides[Math.min(i, last)]}</div>
      <div className="rw-nav">
        <button className="pill pill-glass" disabled={i === 0} onClick={() => setI(i - 1)}>Back</button>
        {i < last ? <button className="pill pill-white" onClick={() => setI(i + 1)}>Next</button> : <button className="pill pill-white" onClick={() => ref.current?.close()}>Done</button>}
      </div>
    </dialog>
  );
}
