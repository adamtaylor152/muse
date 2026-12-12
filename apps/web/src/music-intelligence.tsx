// Milestone 5 — "Own Your Algorithm" Muse Web Studio UI:
// Guest DJs (Stretch, Deep Cuts, Time Machine, Twofer, Contiguous),
// Smart Shuffle + 1-click Acquire FLAC Discovery Injections,
// Infinite Entity/Mood/Decade Radio, Sonic Adventures (Track A → Track B),
// Natural-Language Vibe Search, Sonic AI Sidecar Config, Expanded Mixes, and Muse Wrapped.
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { img } from './data.ts';
import { toast } from './library.ts';
import {
  addToMusicQueue,
  playMusicQueue,
  useMusicPreview,
  type PlayableTrack,
} from './music-extras.tsx';
import { Shelf } from './ui.tsx';

export type GuestDjMode = 'stretch' | 'deep_cuts' | 'time_machine' | 'twofer' | 'contiguous';

export type IntelligenceTrackDto = PlayableTrack & {
  fileId: string;
  workId: string;
  artistMbid?: string | null;
  year?: number | null;
  lossless?: boolean;
  hiRes?: boolean;
  genres?: string[];
  plays?: number;
  bpm?: number | null;
  energy?: number | null;
  valence?: number | null;
  isDiscoveryInjection?: boolean;
  previewUrl?: string | null;
  reason?: string;
};

type ExpandedMix = {
  id: string;
  kind: 'daily' | 'on_repeat' | 'repeat_rewind' | 'time_capsule' | 'lossless_showcase';
  title: string;
  subtitle: string;
  reason: string;
  accent: string;
  covers: string[];
  tracks: IntelligenceTrackDto[];
};

function toPlayable(t: IntelligenceTrackDto): PlayableTrack {
  return {
    key: t.key,
    title: t.title,
    artist: t.artist,
    album: t.album ?? null,
    coverUrl: t.coverUrl ?? null,
    fileId: t.fileId || null,
    workId: t.workId || null,
    mbid: t.mbid ?? null,
    albumMbid: t.albumMbid ?? null,
    durationMs: t.durationMs ?? null,
    audioFormat: t.audioFormat ?? null,
    bitDepth: t.bitDepth ?? null,
    sampleRateKhz: t.sampleRateKhz ?? null,
    bitrateKbps: t.bitrateKbps ?? null,
    streamUrl: t.isDiscoveryInjection ? (t.previewUrl ?? t.streamUrl ?? null) : (t.streamUrl ?? null),
  };
}

export function ExpandedMixesShelf() {
  const { data } = useApi<{ mixes: ExpandedMix[] }>('/music/mixes/expanded', ['activity']);
  if (!data?.mixes.length) return null;

  return (
    <Shelf title="Made For You · Mixes & Capsules">
      {data.mixes.map((mix) => (
        <article
          key={mix.id}
          className="card"
          style={{
            minWidth: 225,
            maxWidth: 255,
            padding: '0.85rem',
            borderRadius: 14,
            background: `linear-gradient(155deg, ${mix.accent}33 0%, rgba(255,255,255,0.03) 72%)`,
            border: '1px solid rgba(255,255,255,0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, borderRadius: 10, overflow: 'hidden', aspectRatio: '2 / 1', background: 'rgba(0,0,0,0.28)' }}>
            {(mix.covers.length ? mix.covers.slice(0, 4) : [null, null]).map((c, idx) => (
              c
                ? <img key={idx} src={img(c, { w: 160 })} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                : <div key={idx} style={{ background: `${mix.accent}44` }} />
            ))}
          </div>
          <div>
            <strong style={{ display: 'block', fontSize: 15 }}>{mix.title}</strong>
            <small className="muted" style={{ display: 'block', marginTop: 2 }}>{mix.subtitle}</small>
            <small className="muted" style={{ display: 'block', opacity: 0.78 }}>{mix.tracks.length} tracks · {mix.reason}</small>
          </div>
          <div className="toolbar" style={{ marginTop: 'auto', gap: 6 }}>
            <button
              type="button"
              className="pill pill-brand pill-sm"
              onClick={() => void playMusicQueue(mix.tracks.map(toPlayable), 0)}
            >
              ▶ Play
            </button>
            <button
              type="button"
              className="pill pill-glass pill-sm"
              onClick={() => {
                for (const t of mix.tracks.slice(0, 12)) addToMusicQueue(toPlayable(t));
                toast(`Queued ${Math.min(12, mix.tracks.length)} tracks from ${mix.title}`);
              }}
            >
              + Queue
            </button>
          </div>
        </article>
      ))}
    </Shelf>
  );
}

const GUEST_DJS: { mode: GuestDjMode; icon: string; name: string; desc: string; accent: string }[] = [
  { mode: 'stretch', icon: '〰️', name: 'DJ Stretch', desc: 'Bridges every song with sonically adjacent tracks across your library.', accent: '#1db954' },
  { mode: 'deep_cuts', icon: '💎', name: 'DJ Deep Cuts', desc: 'Unplayed and low-play gems from artists you already love.', accent: '#38bdf8' },
  { mode: 'time_machine', icon: '⏳', name: 'DJ Time Machine', desc: 'A smooth chronological journey across the decades in your library.', accent: '#f59e0b' },
  { mode: 'twofer', icon: '✌️', name: 'DJ Twofer', desc: 'Back-to-back double shots from your top artists.', accent: '#a855f7' },
  { mode: 'contiguous', icon: '💿', name: 'DJ Contiguous', desc: 'Keeps multi-track album suites intact in exact disc order.', accent: '#ec4899' },
];

const QUICK_VIBES = [
  'moody rainy night',
  'high energy workout',
  'chill acoustic focus',
  'dreamy 90s indie',
  'upbeat lossless funk',
  'midnight ambient study',
];

export function RadioAndDjsView() {
  const me = useMe();
  const isAdmin = !me || canDo(me, 'admin');
  const cur = useMusicPreview();

  const { data: libSample } = useApi<{ items: { fileId: string; title: string; artistName: string; albumTitle: string | null }[] }>(
    '/music/tracks?limit=120',
  );
  const { data: sonicCfg, reload: reloadSonic } = useApi<{
    sidecarUrl: string;
    provider: string;
    analyzedTracks: number;
    embeddedTracks: number;
  }>('/music/sonic/config');

  const [busy, setBusy] = useState<string | null>(null);
  const [activeTitle, setActiveTitle] = useState<string>('');
  const [results, setResults] = useState<IntelligenceTrackDto[]>([]);

  const [injectDiscovery, setInjectDiscovery] = useState(true);
  const [acquiringArtist, setAcquiringArtist] = useState<string | null>(null);

  const [vibeQuery, setVibeQuery] = useState('');
  const [vibeTier, setVibeTier] = useState<'builtin' | 'sidecar' | null>(null);

  const [advStart, setAdvStart] = useState('');
  const [advEnd, setAdvEnd] = useState('');
  const [advSteps, setAdvSteps] = useState(8);

  const [radioKind, setRadioKind] = useState<'track' | 'genre' | 'decade' | 'mood'>('mood');
  const [radioQuery, setRadioQuery] = useState('');

  const [sidecarInput, setSidecarInput] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const trackOptions = useMemo(() => libSample?.items ?? [], [libSample]);

  const runGuestDj = async (mode: GuestDjMode, autoPlay = true) => {
    const seq = ++reqSeqRef.current;
    setBusy(`dj:${mode}`);
    try {
      const res = await api<{ label: string; tracks: IntelligenceTrackDto[] }>('/music/dj/session', {
        json: { mode, seedTrackId: cur?.fileId ?? undefined, limit: 24 },
      });
      if (seq !== reqSeqRef.current) return;
      setActiveTitle(res.label);
      setResults(res.tracks);
      if (autoPlay && res.tracks.length > 0) {
        await playMusicQueue(res.tracks.map(toPlayable), 0);
        toast(`Started ${res.label} (${res.tracks.length} tracks)`);
      }
    } catch (e) {
      if (seq === reqSeqRef.current) toast((e as Error).message);
    } finally {
      if (seq === reqSeqRef.current) setBusy(null);
    }
  };

  const runSmartShuffle = async () => {
    const seq = ++reqSeqRef.current;
    setBusy('smart-shuffle');
    try {
      const res = await api<{ injectedCount: number; tracks: IntelligenceTrackDto[] }>('/music/dj/smart-shuffle', {
        json: { injectDiscovery, limit: 25 },
      });
      if (seq !== reqSeqRef.current) return;
      setActiveTitle(`Smart Shuffle${res.injectedCount > 0 ? ` (+${res.injectedCount} Discovery Injections)` : ''}`);
      setResults(res.tracks);
      if (res.tracks.length > 0) {
        await playMusicQueue(res.tracks.map(toPlayable), 0);
        toast(`Smart Shuffle ready — ${res.tracks.length} tracks`);
      }
    } catch (e) {
      if (seq === reqSeqRef.current) toast((e as Error).message);
    } finally {
      if (seq === reqSeqRef.current) setBusy(null);
    }
  };

  const runVibeSearch = async (queryText: string) => {
    const q = queryText.trim();
    if (!q) return;
    const seq = ++reqSeqRef.current;
    setVibeQuery(q);
    setBusy('vibe');
    try {
      const res = await api<{ query: string; tier: 'builtin' | 'sidecar'; tracks: IntelligenceTrackDto[] }>('/music/sonic/vibe', {
        json: { query: q, limit: 20 },
      });
      if (seq !== reqSeqRef.current) return;
      setVibeTier(res.tier);
      setActiveTitle(`Vibe: “${res.query}”`);
      setResults(res.tracks);
    } catch (e) {
      if (seq === reqSeqRef.current) toast((e as Error).message);
    } finally {
      if (seq === reqSeqRef.current) setBusy(null);
    }
  };

  const runSonicAdventure = async (e: FormEvent) => {
    e.preventDefault();
    if (!advStart || !advEnd) {
      toast('Pick both a Start Track and Destination Track.');
      return;
    }
    const seq = ++reqSeqRef.current;
    setBusy('adventure');
    try {
      const res = await api<{ steps: number; tracks: IntelligenceTrackDto[] }>('/music/sonic/adventure', {
        json: { startFileId: advStart, endFileId: advEnd, steps: advSteps },
      });
      if (seq !== reqSeqRef.current) return;
      setActiveTitle(`Sonic Adventure (${res.steps} steps)`);
      setResults(res.tracks);
      if (res.tracks.length > 0) {
        await playMusicQueue(res.tracks.map(toPlayable), 0);
        toast(`Charted ${res.steps}-track Sonic Adventure!`);
      }
    } catch (e2) {
      if (seq === reqSeqRef.current) toast((e2 as Error).message);
    } finally {
      if (seq === reqSeqRef.current) setBusy(null);
    }
  };

  const runSeedRadio = async (e: FormEvent) => {
    e.preventDefault();
    const seq = ++reqSeqRef.current;
    setBusy('seed-radio');
    try {
      const res = await api<{ label: string; tracks: IntelligenceTrackDto[] }>('/music/radio/seed', {
        json: {
          kind: radioKind,
          seedId: radioKind === 'track' ? (cur?.fileId ?? trackOptions[0]?.fileId) : undefined,
          query: radioQuery.trim() || undefined,
          limit: 24,
        },
      });
      if (seq !== reqSeqRef.current) return;
      setActiveTitle(res.label);
      setResults(res.tracks);
      if (res.tracks.length > 0) {
        await playMusicQueue(res.tracks.map(toPlayable), 0);
        toast(`Playing ${res.label}`);
      }
    } catch (e2) {
      if (seq === reqSeqRef.current) toast((e2 as Error).message);
    } finally {
      if (seq === reqSeqRef.current) setBusy(null);
    }
  };

  const acquireDiscoveryTrack = async (t: IntelligenceTrackDto) => {
    setAcquiringArtist(t.key);
    try {
      if (t.artistMbid) {
        await api('/music/artists', {
          json: { mbid: t.artistMbid },
        });
        toast(`Added ${t.artist} to your Wanted FLAC acquisition queue!`);
      } else {
        const search = await api<{ mbid: string; name: string }[]>(`/music/search?q=${encodeURIComponent(t.artist)}&type=artist`);
        const first = Array.isArray(search) ? search[0] : undefined;
        if (first?.mbid) {
          await api('/music/artists', {
            json: { mbid: first.mbid },
          });
          toast(`Added ${first.name} to Wanted FLAC acquisition queue!`);
        } else {
          toast(`Could not resolve MusicBrainz ID for ${t.artist}`);
        }
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setAcquiringArtist(null);
    }
  };

  const saveSidecar = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('sidecar');
    try {
      await api('/music/sonic/config', {
        method: 'PUT',
        json: { sidecarUrl: (sidecarInput ?? sonicCfg?.sidecarUrl ?? '').trim(), provider: 'sidecar' },
      });
      toast('Saved Sonic AI sidecar configuration');
      reloadSonic();
    } catch (e2) {
      toast((e2 as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runBackfill = async () => {
    setBusy('backfill');
    try {
      const res = await api<{ updated: number; scanned: number }>('/music/sonic/backfill', { method: 'POST' });
      toast(`Computed acoustic energy/valence profiles (${res.updated} updated across ${res.scanned} tracks)`);
      reloadSonic();
    } catch (e2) {
      toast((e2 as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="studio-section" style={{ display: 'flex', flexDirection: 'column', gap: '1.35rem' }}>
      <div className="studio-section-head">
        <div>
          <span className="page-kicker kicker-music">Own Your Algorithm · Tier 1 + Optional Sonic AI</span>
          <h1 className="studio-h1">Radio, Guest DJs &amp; Sonic Intelligence</h1>
        </div>
        <div className="toolbar" style={{ gap: 8 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={injectDiscovery}
              onChange={(e) => setInjectDiscovery(e.target.checked)}
            />
            1-in-5 Discovery Injections
          </label>
          <button
            type="button"
            className="pill pill-brand"
            disabled={busy === 'smart-shuffle'}
            onClick={() => void runSmartShuffle()}
          >
            {busy === 'smart-shuffle' ? 'Mixing…' : '✦ Smart Shuffle'}
          </button>
        </div>
      </div>

      {/* 1. Guest DJs */}
      <section>
        <h2 style={{ fontSize: 16, marginBottom: '0.65rem' }}>Guest DJs</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(215px, 1fr))', gap: 12 }}>
          {GUEST_DJS.map((dj) => (
            <article
              key={dj.mode}
              className="card"
              style={{
                padding: '0.9rem',
                borderRadius: 14,
                background: `linear-gradient(155deg, ${dj.accent}24 0%, rgba(255,255,255,0.03) 78%)`,
                border: '1px solid rgba(255,255,255,0.08)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 20 }}>{dj.icon}</span>
                <strong style={{ fontSize: 15 }}>{dj.name}</strong>
              </div>
              <small className="muted" style={{ lineHeight: 1.4 }}>{dj.desc}</small>
              <button
                type="button"
                className="pill pill-white pill-sm"
                style={{ marginTop: 'auto', alignSelf: 'flex-start' }}
                disabled={busy === `dj:${dj.mode}`}
                onClick={() => void runGuestDj(dj.mode, true)}
              >
                {busy === `dj:${dj.mode}` ? 'Building…' : '▶ Launch DJ'}
              </button>
            </article>
          ))}
        </div>
      </section>

      {/* 2. Natural-Language Vibe Search + Seed Radio */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
        <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong>Natural-Language Vibe Search</strong>
            {vibeTier && (
              <span className="studio-q-pill is-lossless">{vibeTier === 'sidecar' ? 'CLAP Sidecar' : 'Built-In Acoustic'}</span>
            )}
          </div>
          <form
            onSubmit={(e) => { e.preventDefault(); void runVibeSearch(vibeQuery); }}
            style={{ display: 'flex', gap: 8, marginBottom: 10 }}
          >
            <input
              type="text"
              value={vibeQuery}
              onChange={(e) => setVibeQuery(e.target.value)}
              placeholder="e.g. moody rainy night instrumental…"
              style={{ flex: 1 }}
            />
            <button type="submit" className="pill pill-brand pill-sm" disabled={busy === 'vibe'}>
              {busy === 'vibe' ? 'Searching…' : 'Match'}
            </button>
          </form>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {QUICK_VIBES.map((v) => (
              <button key={v} type="button" className="pill pill-glass pill-sm" onClick={() => void runVibeSearch(v)}>
                {v}
              </button>
            ))}
          </div>
        </section>

        <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
          <strong style={{ display: 'block', marginBottom: 8 }}>Infinite Station Seeder</strong>
          <form onSubmit={(e) => void runSeedRadio(e)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <select value={radioKind} onChange={(e) => setRadioKind(e.target.value as 'track' | 'genre' | 'decade' | 'mood')}>
                <option value="mood">Mood Radio</option>
                <option value="genre">Genre Radio</option>
                <option value="decade">Decade Radio</option>
                <option value="track">Current Track Radio</option>
              </select>
              {radioKind !== 'track' && (
                <input
                  type="text"
                  value={radioQuery}
                  onChange={(e) => setRadioQuery(e.target.value)}
                  placeholder={radioKind === 'decade' ? '1990s' : radioKind === 'genre' ? 'Synth-Pop' : 'late night'}
                  style={{ flex: 1 }}
                />
              )}
              <button type="submit" className="pill pill-brand pill-sm" disabled={busy === 'seed-radio'}>
                {busy === 'seed-radio' ? 'Starting…' : '▶ Start'}
              </button>
            </div>
            <small className="muted">
              Blends acoustic similarity, genre overlap, era proximity, and ListenBrainz / Aggregator similar artists.
            </small>
          </form>
        </section>
      </div>

      {/* 3. Sonic Adventures (Track A → Track B) */}
      <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
        <strong style={{ display: 'block', marginBottom: 8 }}>Sonic Adventures · Track A → Track B Acoustic Bridge</strong>
        <form onSubmit={(e) => void runSonicAdventure(e)} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <select value={advStart} onChange={(e) => setAdvStart(e.target.value)} style={{ flex: '1 1 200px' }}>
            <option value="">Start track…</option>
            {trackOptions.map((t) => (
              <option key={t.fileId} value={t.fileId}>{t.artistName} — {t.title}</option>
            ))}
          </select>
          <span className="muted">→</span>
          <select value={advEnd} onChange={(e) => setAdvEnd(e.target.value)} style={{ flex: '1 1 200px' }}>
            <option value="">Destination track…</option>
            {trackOptions.map((t) => (
              <option key={t.fileId} value={t.fileId}>{t.artistName} — {t.title}</option>
            ))}
          </select>
          <select value={advSteps} onChange={(e) => setAdvSteps(Number(e.target.value))}>
            {[5, 8, 12, 16].map((n) => <option key={n} value={n}>{n} tracks</option>)}
          </select>
          <button type="submit" className="pill pill-brand pill-sm" disabled={busy === 'adventure'}>
            {busy === 'adventure' ? 'Charting…' : 'Chart & Play'}
          </button>
        </form>
      </section>

      {/* 4. Generated Session / Vibe / Adventure Results */}
      {results.length > 0 && (
        <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <strong>{activeTitle} ({results.length} tracks)</strong>
            <button
              type="button"
              className="pill pill-brand pill-sm"
              onClick={() => void playMusicQueue(results.map(toPlayable), 0)}
            >
              ▶ Play All
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {results.map((t, idx) => (
              <div
                key={`${t.key}-${idx}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '6px 8px',
                  borderRadius: 10,
                  background: t.isDiscoveryInjection ? 'rgba(29, 185, 84, 0.09)' : 'rgba(255,255,255,0.02)',
                }}
              >
                <span className="muted" style={{ width: 22, fontSize: 12, textAlign: 'right' }}>{idx + 1}</span>
                {t.coverUrl ? (
                  <img src={img(t.coverUrl, { w: 72 })} alt="" style={{ width: 38, height: 38, borderRadius: 6, objectFit: 'cover' }} />
                ) : (
                  <span className="studio-track-art-ph" style={{ width: 38, height: 38, borderRadius: 6 }}>♪</span>
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.title}
                    {t.isDiscoveryInjection && <span className="studio-q-pill is-lossless" style={{ marginLeft: 8 }}>Discovery</span>}
                  </div>
                  <small className="muted" style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.artist}{t.reason ? ` · ${t.reason}` : ''}
                  </small>
                </div>
                {t.isDiscoveryInjection ? (
                  <div className="toolbar" style={{ gap: 6 }}>
                    {t.previewUrl && (
                      <button
                        type="button"
                        className="pill pill-glass pill-sm"
                        onClick={() => void playMusicQueue([toPlayable(t)], 0)}
                      >
                        ▶ 30s
                      </button>
                    )}
                    <button
                      type="button"
                      className="pill pill-brand pill-sm"
                      disabled={acquiringArtist === t.key}
                      onClick={() => void acquireDiscoveryTrack(t)}
                    >
                      {acquiringArtist === t.key ? 'Adding…' : '+ Acquire FLAC'}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    onClick={() => void playMusicQueue(results.map(toPlayable), idx)}
                  >
                    ▶
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 5. Optional Tier-2 Local Sonic AI Sidecar (Admin) */}
      {isAdmin && (
        <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong>Tier-2 Sonic AI Sidecar (Optional CLAP / AudioMuse-AI)</strong>
            <small className="muted">
              {sonicCfg ? `${sonicCfg.analyzedTracks} analyzed · ${sonicCfg.embeddedTracks} vector-embedded` : 'Loading…'}
            </small>
          </div>
          <form onSubmit={(e) => void saveSidecar(e)} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <input
              type="url"
              value={sidecarInput ?? sonicCfg?.sidecarUrl ?? ''}
              onChange={(e) => setSidecarInput(e.target.value)}
              placeholder="http://audiomuse-ai:8000 (leave blank for built-in Tier-1)"
              style={{ flex: '1 1 260px' }}
            />
            <button type="submit" className="pill pill-white pill-sm" disabled={busy === 'sidecar'}>Save</button>
            <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'backfill'} onClick={() => void runBackfill()}>
              {busy === 'backfill' ? 'Backfilling…' : 'Backfill Acoustic Vectors'}
            </button>
          </form>
        </section>
      )}
    </div>
  );
}

type WrappedResponse = {
  period: 'month' | 'year' | 'all';
  periodLabel: string;
  year: number;
  persona: { title: string; tagline: string };
  summary: {
    totalPlays: number;
    totalMinutes: number;
    totalHours: number;
    uniqueArtists: number;
    uniqueTracks: number;
    activeDays: number;
    longestStreakDays: number;
    peakHour: number | null;
  };
  audioPride: {
    totalFiles: number;
    losslessFiles: number;
    hiResFiles: number;
    losslessPct: number;
    hiResPct: number;
  };
  listeningClock: { hour: number; plays: number }[];
  topArtists: { name: string; plays: number; minutes: number }[];
  topAlbums: { title: string; artist: string | null; plays: number; minutes: number }[];
  topTracks: { title: string; artist: string | null; album: string | null; plays: number; minutes: number }[];
  cardSvgUrl: string;
};

export function MuseWrappedView() {
  const [period, setPeriod] = useState<'month' | 'year' | 'all'>('year');
  const { data: rawData, error } = useApi<WrappedResponse>(`/music/wrapped?period=${period}`, ['activity']);
  const data = rawData?.period === period ? rawData : undefined;

  const maxHourPlays = useMemo(
    () => Math.max(1, ...(data?.listeningClock.map((h) => h.plays) ?? [1])),
    [data],
  );

  const shareCardHref = data ? data.cardSvgUrl.replace(/^\/api\//, 'api/') : '';

  return (
    <div className="studio-section" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="studio-section-head">
        <div>
          <span className="page-kicker kicker-music">Muse Wrapped · Your Personal Listening Story</span>
          <h1 className="studio-h1">{data ? `${data.persona.title}` : 'Muse Wrapped'}</h1>
          {data && <p className="muted" style={{ marginTop: 4 }}>{data.persona.tagline}</p>}
        </div>
        <div className="toolbar" style={{ gap: 8 }}>
          {(['month', 'year', 'all'] as const).map((p) => (
            <button
              key={p}
              type="button"
              className={`pill ${period === p ? 'pill-brand' : 'pill-glass'} pill-sm`}
              onClick={() => setPeriod(p)}
            >
              {p === 'month' ? '30 Days' : p === 'year' ? 'This Year' : 'All Time'}
            </button>
          ))}
          {data && (
            <a
              href={shareCardHref}
              download={`muse-wrapped-${data.period}.svg`}
              target="_blank"
              rel="noreferrer"
              className="pill pill-white pill-sm"
            >
              ↓ Share Card
            </a>
          )}
        </div>
      </div>

      {error ? (
        <p className="muted">Could not load Muse Wrapped: {error}</p>
      ) : !data ? (
        <p className="muted">Compiling your listening story…</p>
      ) : (
        <>
          {/* Headline Metric Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: 12 }}>
            {[
              ['Minutes Listened', data.summary.totalMinutes.toLocaleString(), `${data.summary.totalHours} hours`],
              ['Tracks Played', data.summary.totalPlays.toLocaleString(), `${data.summary.uniqueTracks} unique songs`],
              ['Unique Artists', data.summary.uniqueArtists.toLocaleString(), `${data.summary.activeDays} active days`],
              ['Longest Streak', `${data.summary.longestStreakDays}d`, data.summary.peakHour !== null ? `Peak hour ${data.summary.peakHour}:00` : 'No plays yet'],
              ['Audio Quality Pride', `${data.audioPride.losslessPct}% FLAC`, `${data.audioPride.hiResPct}% Hi-Res 24-bit`],
            ].map(([label, val, sub]) => (
              <div
                key={label}
                className="card"
                style={{ padding: '0.95rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}
              >
                <small className="muted" style={{ display: 'block', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>{label}</small>
                <strong style={{ display: 'block', fontSize: 24, marginTop: 4 }}>{val}</strong>
                <small className="muted">{sub}</small>
              </div>
            ))}
          </div>

          {/* 24-Hour Listening Clock Heatmap */}
          <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 10 }}>
              <strong>24-Hour Listening Clock</strong>
              <small className="muted">{data.summary.peakHour !== null ? `Peak listening hour: ${data.summary.peakHour}:00` : 'No plays yet'}</small>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(24, 1fr)', gap: 4, alignItems: 'end', height: 96 }}>
              {data.listeningClock.map((h) => {
                const pct = Math.max(8, Math.round((h.plays / maxHourPlays) * 100));
                return (
                  <div key={h.hour} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, height: '100%', justifyContent: 'flex-end' }}>
                    <div
                      title={`${h.hour}:00 — ${h.plays} plays`}
                      style={{
                        width: '100%',
                        height: `${pct}%`,
                        borderRadius: 4,
                        background: h.hour === data.summary.peakHour ? '#1db954' : 'rgba(29,185,84,0.42)',
                      }}
                    />
                    <span style={{ fontSize: 9, opacity: h.hour % 6 === 0 ? 0.7 : 0.25 }}>{h.hour}</span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Top Artists / Tracks / Albums */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14 }}>
            <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
              <strong style={{ display: 'block', marginBottom: 10 }}>Top Artists</strong>
              {data.topArtists.length === 0 ? (
                <small className="muted">Play a few songs to populate your top artists.</small>
              ) : (
                data.topArtists.map((a, i) => (
                  <div key={a.name} style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <span><strong>{i + 1}.</strong> {a.name}</span>
                    <small className="muted">{a.plays} plays · {a.minutes}m</small>
                  </div>
                ))
              )}
            </section>

            <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
              <strong style={{ display: 'block', marginBottom: 10 }}>Top Tracks</strong>
              {data.topTracks.length === 0 ? (
                <small className="muted">No track plays recorded for this period yet.</small>
              ) : (
                data.topTracks.map((t, i) => (
                  <div key={`${t.title}-${i}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '5px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      <strong>{i + 1}.</strong> {t.title} <small className="muted">— {t.artist}</small>
                    </span>
                    <small className="muted">{t.plays}</small>
                  </div>
                ))
              )}
            </section>

            <section className="card" style={{ padding: '1rem', borderRadius: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
              <strong style={{ display: 'block', marginBottom: 10 }}>Top Albums</strong>
              {data.topAlbums.length === 0 ? (
                <small className="muted">No album plays recorded for this period yet.</small>
              ) : (
                data.topAlbums.map((a, i) => (
                  <div key={`${a.title}-${i}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '5px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      <strong>{i + 1}.</strong> {a.title}
                    </span>
                    <small className="muted">{a.plays} plays</small>
                  </div>
                ))
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
