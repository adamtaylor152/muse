// Smart Collections & Seasonal Auto-Pinning (Kometa-lite visual builder for Plex, Jellyfin, and Emby).
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { ago, api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { img, tmdbImg } from './data.ts';
import { toast } from './library.ts';
import { LogoMark } from './logo.tsx';

type Rules = {
  genres?: string[];
  tags?: string[];
  resolution?: string;
  hdr?: string;
  lossless?: boolean;
  audioFormat?: string;
  minRating?: number;
  yearMin?: number;
  yearMax?: number;
  unwatchedOnly?: boolean;
  maxDaysAdded?: number;
  workIds?: string[];
};

type SmartCollectionRow = {
  id: string;
  name: string;
  description: string | null;
  mediaType: 'movie' | 'series' | 'album';
  rules: Rules;
  seasonStart: string | null;
  seasonEnd: string | null;
  pinToHome: boolean;
  syncServers: boolean;
  enabled: boolean;
  sortBy: 'added' | 'rating' | 'year' | 'title';
  limitCount: number;
  lastSyncedAt: string | null;
  inSeason: boolean;
  matchCount: number;
  previewPosters: string[];
};

type PreviewItem = {
  id: string;
  title: string;
  year: number | null;
  kind: string;
  tmdbId: string | null;
  posterPath: string | null;
  rating: number | null;
  resolution: string | null;
};

const PRESETS: { label: string; name: string; description: string; mediaType: 'movie' | 'series' | 'album'; rules: Rules; seasonStart?: string; seasonEnd?: string; pinToHome: boolean; sortBy: SmartCollectionRow['sortBy'] }[] = [
  { label: '4K Dolby Vision', name: '4K Dolby Vision', description: 'Reference 4K Dolby Vision films in the library.', mediaType: 'movie', rules: { resolution: '2160p', hdr: 'DV' }, pinToHome: true, sortBy: 'added' },
  { label: 'Unwatched Gems (7.5+)', name: 'Unwatched Gems', description: 'Highly rated movies nobody has watched yet.', mediaType: 'movie', rules: { minRating: 7.5, unwatchedOnly: true }, pinToHome: true, sortBy: 'rating' },
  { label: '90s Classics', name: '90s Classics', description: 'Top-rated films from 1990 through 1999.', mediaType: 'movie', rules: { yearMin: 1990, yearMax: 1999, minRating: 7 }, pinToHome: false, sortBy: 'rating' },
  { label: 'Holiday Movies (Seasonal)', name: 'Holiday Movies', description: 'Auto-pinned to Home from Nov 25 to Jan 5.', mediaType: 'movie', rules: { genres: ['Family', 'Comedy'] }, seasonStart: '11-25', seasonEnd: '01-05', pinToHome: true, sortBy: 'rating' },
  { label: 'Lossless Albums', name: 'Lossless Albums', description: 'FLAC, ALAC, and 24-bit hi-res albums in your music library.', mediaType: 'album', rules: { lossless: true }, pinToHome: false, sortBy: 'added' },
  { label: 'Unplayed Albums', name: 'Unplayed Albums', description: 'Albums in your library waiting for their first spin.', mediaType: 'album', rules: { unwatchedOnly: true }, pinToHome: false, sortBy: 'added' },
];

function ruleChips(c: SmartCollectionRow): string[] {
  const r = c.rules ?? {};
  const out: string[] = [c.mediaType === 'series' ? 'TV shows' : c.mediaType === 'album' ? 'Music albums' : 'Movies'];
  if (r.resolution) out.push(r.resolution === '2160p' ? '4K' : r.resolution);
  if (r.hdr) out.push(r.hdr === 'any' ? 'Any HDR' : r.hdr);
  if (r.lossless) out.push('Lossless');
  if (r.audioFormat) out.push(r.audioFormat.toUpperCase());
  if (r.genres?.length) out.push(r.genres.join(', '));
  if (r.tags?.length) out.push(r.tags.map((t) => `#${t}`).join(' '));
  if (r.minRating) out.push(`★ ${r.minRating}+`);
  if (r.yearMin || r.yearMax) out.push(`${r.yearMin ?? '…'}–${r.yearMax ?? '…'}`);
  if (r.unwatchedOnly) out.push(c.mediaType === 'album' ? 'Unplayed' : 'Unwatched');
  if (r.maxDaysAdded) out.push(`Last ${r.maxDaysAdded}d`);
  if (r.workIds?.length) out.push(`+${r.workIds.length} pinned`);
  if (c.seasonStart && c.seasonEnd) out.push(`Seasonal ${c.seasonStart} → ${c.seasonEnd}`);
  if (c.pinToHome) out.push('Pin to Home');
  return out;
}

export function SmartCollectionsPanel() {
  const admin = canDo(useMe(), 'admin');
  const { data, error, reload } = useApi<SmartCollectionRow[]>('/smart-collections');
  const [creating, setCreating] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [inspectId, setInspectId] = useState<string>();
  const { data: inspected } = useApi<{ items: PreviewItem[] }>(inspectId ? `/smart-collections/${inspectId}/items` : null);

  // Builder state
  const [name, setName] = useState('');
  const [mediaType, setMediaType] = useState<'movie' | 'series' | 'album'>('movie');
  const [genres, setGenres] = useState('');
  const [tags, setTags] = useState('');
  const [resolution, setResolution] = useState('');
  const [hdr, setHdr] = useState('');
  const [lossless, setLossless] = useState(false);
  const [audioFormat, setAudioFormat] = useState('');
  const [minRating, setMinRating] = useState('');
  const [yearMin, setYearMin] = useState('');
  const [yearMax, setYearMax] = useState('');
  const [unwatchedOnly, setUnwatchedOnly] = useState(false);
  const [seasonStart, setSeasonStart] = useState('');
  const [seasonEnd, setSeasonEnd] = useState('');
  const [pinToHome, setPinToHome] = useState(true);
  const [sortBy, setSortBy] = useState<SmartCollectionRow['sortBy']>('added');
  const [preview, setPreview] = useState<{ count: number; items: PreviewItem[] }>();
  const [busy, setBusy] = useState(false);

  const buildRules = (): Rules => ({
    ...(genres.trim() ? { genres: genres.split(',').map((g) => g.trim()).filter(Boolean) } : {}),
    ...(tags.trim() ? { tags: tags.split(',').map((t) => t.trim().toLowerCase().replace(/^#/, '')).filter(Boolean) } : {}),
    ...(mediaType !== 'album' && resolution ? { resolution } : {}),
    ...(mediaType !== 'album' && hdr ? { hdr } : {}),
    ...(mediaType === 'album' && lossless ? { lossless: true } : {}),
    ...(mediaType === 'album' && audioFormat ? { audioFormat } : {}),
    ...(minRating ? { minRating: Number(minRating) } : {}),
    ...(yearMin ? { yearMin: Number(yearMin) } : {}),
    ...(yearMax ? { yearMax: Number(yearMax) } : {}),
    ...(unwatchedOnly ? { unwatchedOnly: true } : {}),
  });

  useEffect(() => {
    if (!creating) return;
    const t = setTimeout(() => {
      void api<{ count: number; items: PreviewItem[] }>('/smart-collections/preview', {
        json: { mediaType, rules: buildRules(), sortBy, limitCount: 50 },
      }).then(setPreview, () => setPreview(undefined));
    }, 220);
    return () => clearTimeout(t);
  }, [creating, mediaType, genres, tags, resolution, hdr, lossless, audioFormat, minRating, yearMin, yearMax, unwatchedOnly, sortBy]);

  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await api('/smart-collections', {
        json: {
          name: name.trim(),
          mediaType,
          rules: buildRules(),
          seasonStart: seasonStart.trim() || null,
          seasonEnd: seasonEnd.trim() || null,
          pinToHome,
          syncServers: true,
          sortBy,
        },
      });
      toast(`Created smart collection “${name.trim()}”.`);
      setName(''); setGenres(''); setResolution(''); setHdr(''); setLossless(false); setAudioFormat(''); setMinRating(''); setYearMin(''); setYearMax(''); setUnwatchedOnly(false); setSeasonStart(''); setSeasonEnd('');
      setCreating(false);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addPreset = async (p: (typeof PRESETS)[number]) => {
    setBusy(true);
    try {
      await api('/smart-collections', {
        json: {
          name: p.name,
          description: p.description,
          mediaType: p.mediaType,
          rules: p.rules,
          seasonStart: p.seasonStart ?? null,
          seasonEnd: p.seasonEnd ?? null,
          pinToHome: p.pinToHome,
          syncServers: true,
          sortBy: p.sortBy,
        },
      });
      toast(`Added smart collection “${p.name}”.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const syncAll = async () => {
    setSyncing(true);
    try {
      const r = await api<{ collections: number; synced: number }>('/smart-collections/sync', { json: {} });
      toast(`Synced ${r.collections} smart ${r.collections === 1 ? 'collection' : 'collections'} (${r.synced} items across media servers).`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncing(false);
    }
  };

  const toggle = async (c: SmartCollectionRow) => {
    await api(`/smart-collections/${c.id}`, { method: 'PUT', json: { enabled: !c.enabled } }).catch((e: Error) => toast(e.message));
    reload();
  };

  const remove = async (c: SmartCollectionRow) => {
    if (!confirm(`Delete “${c.name}”? It will also be removed from your Plex/Jellyfin servers.`)) return;
    await api(`/smart-collections/${c.id}`, { method: 'DELETE' }).catch((e: Error) => toast(e.message));
    if (inspectId === c.id) setInspectId(undefined);
    reload();
  };

  return (
    <section aria-label="Smart collections">
      {admin && (
        <div className="toolbar" style={{ marginBottom: '1rem' }}>
          <button className="pill pill-white" onClick={() => setCreating((v) => !v)}>{creating ? 'Cancel' : 'New smart collection'}</button>
          <button className="pill pill-glass" disabled={syncing} onClick={() => void syncAll()}>{syncing ? 'Syncing…' : 'Sync to media servers now'}</button>
          <div className="chips" role="group" aria-label="Quick presets">
            {PRESETS.map((p) => (
              <button key={p.label} type="button" disabled={busy} onClick={() => void addPreset(p)}>+ {p.label}</button>
            ))}
          </div>
        </div>
      )}

      {creating && admin && (
        <div className="panel" style={{ marginBottom: '1.25rem' }}>
          <div className="panel-head">
            <h2>Build a smart collection</h2>
            <p className="muted">The rules always match your library as it is now. They are copied to Plex and Jellyfin collections on a schedule, set under Health and tasks.</p>
          </div>
          <div className="form">
            <label>Collection name<input aria-label="Collection name" placeholder="e.g. 4K Sci-Fi Classics" value={name} onChange={(e) => setName(e.target.value)} /></label>
            <div className="member-fields">
              <label className="select-label">Library
                <select value={mediaType} onChange={(e) => setMediaType(e.target.value as 'movie' | 'series' | 'album')}>
                  <option value="movie">Movies</option>
                  <option value="series">TV shows</option>
                  <option value="album">Music albums</option>
                </select>
              </label>
              <label>Genres (comma separated)<input placeholder={mediaType === 'album' ? 'Rock, Electronic' : 'Sci-Fi, Thriller'} value={genres} onChange={(e) => setGenres(e.target.value)} /></label>
              <label>Tags (comma separated)<input placeholder="anime, keep-forever" value={tags} onChange={(e) => setTags(e.target.value)} /></label>
              {mediaType === 'album' ? (
                <label className="select-label">Audio format
                  <select value={audioFormat} onChange={(e) => setAudioFormat(e.target.value)}>
                    <option value="">Any format</option>
                    <option value="flac-24bit">24-bit FLAC</option>
                    <option value="flac">FLAC</option>
                    <option value="alac">ALAC</option>
                    <option value="mp3">MP3</option>
                  </select>
                </label>
              ) : (
                <>
                  <label className="select-label">Resolution
                    <select value={resolution} onChange={(e) => setResolution(e.target.value)}>
                      <option value="">Any resolution</option>
                      <option value="2160p">4K (2160p)</option>
                      <option value="1080p">1080p</option>
                      <option value="720p">720p</option>
                    </select>
                  </label>
                  <label className="select-label">HDR / Dynamic range
                    <select value={hdr} onChange={(e) => setHdr(e.target.value)}>
                      <option value="">Any</option>
                      <option value="any">Any HDR</option>
                      <option value="DV">Dolby Vision</option>
                      <option value="HDR10">HDR10 / HDR10+</option>
                    </select>
                  </label>
                </>
              )}
              <label>Minimum rating (0–10)<input type="number" step="0.5" min="0" max="10" placeholder="7.5" value={minRating} onChange={(e) => setMinRating(e.target.value)} /></label>
              <label>Year from<input type="number" min="1900" max="2035" placeholder="1990" value={yearMin} onChange={(e) => setYearMin(e.target.value)} /></label>
              <label>Year to<input type="number" min="1900" max="2035" placeholder="1999" value={yearMax} onChange={(e) => setYearMax(e.target.value)} /></label>
              <label className="select-label">Sort order
                <select value={sortBy} onChange={(e) => setSortBy(e.target.value as SmartCollectionRow['sortBy'])}>
                  <option value="added">Recently added</option>
                  <option value="rating">Highest rated</option>
                  <option value="year">Newest release</option>
                  <option value="title">A → Z</option>
                </select>
              </label>
              <label>Seasonal start (MM-DD)<input placeholder="11-25 (optional)" value={seasonStart} onChange={(e) => setSeasonStart(e.target.value)} /></label>
              <label>Seasonal end (MM-DD)<input placeholder="01-05 (optional)" value={seasonEnd} onChange={(e) => setSeasonEnd(e.target.value)} /></label>
            </div>
            <div className="toolbar">
              {mediaType === 'album' && (
                <label className="switch small"><input type="checkbox" checked={lossless} onChange={(e) => setLossless(e.target.checked)} /> <span>Lossless audio only</span></label>
              )}
              <label className="switch small"><input type="checkbox" checked={unwatchedOnly} onChange={(e) => setUnwatchedOnly(e.target.checked)} /> <span>{mediaType === 'album' ? 'Unplayed albums only' : 'Unwatched titles only'}</span></label>
              <label className="switch small"><input type="checkbox" checked={pinToHome} onChange={(e) => setPinToHome(e.target.checked)} /> <span>Pin to Plex Home when active</span></label>
            </div>
            {preview && (
              <p className="muted">
                Live preview: <strong>{preview.count}</strong> matching {preview.count === 1 ? 'title' : 'titles'}
                {preview.items.length > 0 && ` — ${preview.items.slice(0, 5).map((i) => i.title).join(', ')}${preview.count > 5 ? '…' : ''}`}
              </p>
            )}
            <div className="toolbar">
              <button type="button" className="pill pill-white" disabled={busy || !name.trim()} onClick={() => void save()}>{busy ? 'Saving…' : 'Create collection'}</button>
            </div>
          </div>
        </div>
      )}

      {!data ? <p className="empty">{error ?? 'Loading…'}</p> : !data.length ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">No smart collections yet. Pick a preset above or build your own rule-based hub to sync automatically to Plex and Jellyfin.</p>
        </div>
      ) : (
        <ul className="rows">
          {data.map((c) => (
            <li key={c.id} className="row row-wrap">
              <div className="row-main" style={{ display: 'flex', gap: '0.75rem', alignItems: 'flex-start' }}>
                <a href={`api/smart-collections/${c.id}/poster.svg`} target="_blank" rel="noreferrer" title="Open dynamic collection poster SVG">
                  <img
                    src={`api/smart-collections/${c.id}/poster.svg`}
                    alt=""
                    style={{ width: 42, height: 63, borderRadius: 6, objectFit: 'cover', flexShrink: 0, border: '1px solid var(--border-subtle, rgba(255,255,255,0.12))' }}
                  />
                </a>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span className="row-title">{c.name}</span>
                    <span className={`now-tag ${!c.enabled ? '' : c.inSeason ? 'now-tag-ok' : 'now-tag-warn'}`}>
                      {!c.enabled ? 'Paused' : c.inSeason ? `${c.matchCount} titles` : 'Out of season'}
                    </span>
                  </div>
                  <div className="now-tags" style={{ marginTop: '0.25rem' }}>
                    {ruleChips(c).map((ch) => <span key={ch} className="now-tag">{ch}</span>)}
                  </div>
                  {c.lastSyncedAt && <small className="muted">Last synced {ago(c.lastSyncedAt)}</small>}
                </div>
              </div>
              <div className="row-actions">
                <button className="pill pill-glass pill-sm" onClick={() => setInspectId(inspectId === c.id ? undefined : c.id)}>
                  {inspectId === c.id ? 'Hide titles' : 'Preview'}
                </button>
                {admin && (
                  <>
                    <button className="pill pill-glass pill-sm" onClick={() => void toggle(c)}>{c.enabled ? 'Pause' : 'Enable'}</button>
                    <button className="pill pill-glass pill-sm" onClick={() => void remove(c)}>Delete</button>
                  </>
                )}
              </div>
              {inspectId === c.id && inspected && (
                <div className="row-detail">
                  {inspected.items.length === 0 ? <p className="muted">No library titles currently match these rules.</p> : (
                    <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
                      {inspected.items.slice(0, 12).map((it) => (
                        <Link key={it.id} to="/work/$id" params={{ id: it.id }} style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', padding: '0.25rem 0.5rem', borderRadius: 8, background: 'var(--surface-2)', textDecoration: 'none', color: 'inherit' }}>
                          {it.posterPath && <img src={it.posterPath.startsWith('http') ? img(it.posterPath) : tmdbImg('w92', it.posterPath)} alt="" style={{ width: it.kind === 'album' ? 30 : 24, height: it.kind === 'album' ? 30 : 36, objectFit: 'cover', borderRadius: 4 }} />}
                          <span>{it.title}{it.year ? ` (${it.year})` : ''}</span>
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
