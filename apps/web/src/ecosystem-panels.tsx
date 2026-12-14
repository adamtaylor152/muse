// Ecosystem & Operations UI panels:
// 1. Sonarr / Radarr v3 Compatibility Bridge (nzb360, LunaSea, Ruddarr, Homepage, autobrr)
// 2. Kometa-Grade Visual Poster Overlays (zero YAML, live preview, one-click backup & restore)
// 3. Seeding, Ratio & Cross-Seed Manager (orphan/tracker-error audit, seed goal enforcement, cross-seed search)
// 4. Household Request Voting Auto-Approve threshold
import { useEffect, useRef, useState } from 'react';
import { absolute, api, bytes, useApi } from './api.ts';
import { tmdbImg } from './data.ts';
import { toast } from './library.ts';
import { Panel, StatusPill } from './settings.tsx';

function CopyField({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const codeRef = useRef<HTMLElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const copy = async () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setCopyError(false);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable');
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast(`Copied ${label}.`);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
      setCopyError(true);
      if (codeRef.current && window.getSelection) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(codeRef.current);
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      toast(`Couldn’t copy ${label} automatically — the text is selected so you can copy it manually.`);
    }
  };
  return (
    <div className="copy-field">
      <div className="copy-field-main">
        <span className="row-title">{label}</span>
        {hint && <small className="muted">{hint}</small>}
        <code ref={codeRef} className="copy-field-code">{value}</code>
        {copyError && <small className="s-problem">Clipboard write failed — copy the highlighted value manually.</small>}
      </div>
      <button type="button" className="pill pill-glass pill-sm" onClick={() => void copy()}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

// ---------- 1. Sonarr / Radarr v3 Compatibility Bridge ----------

export function ExternalAppsBridgePanel() {
  const radarrUrl = absolute('/api/compat/radarr');
  const sonarrUrl = absolute('/api/compat/sonarr');
  return (
    <Panel
      title="External app bridge (*arr v3)"
      lede="Connect nzb360, LunaSea, Ruddarr, Homepage, Homarr, and autobrr straight to Muse 360 using standard Radarr v3 and Sonarr v3 URLs."
      badge={<StatusPill tone="ok">v3 Ready</StatusPill>}
    >
      <div className="settings-stack">
        <CopyField
          label="Radarr v3 base URL (Movies)"
          value={radarrUrl}
          hint="Supports /api/v3/movie, queue, calendar, wanted/missing, rootfolder, qualityprofile, command, and release/push."
        />
        <CopyField
          label="Sonarr v3 base URL (TV Shows)"
          value={sonarrUrl}
          hint="Supports /api/v3/series, queue, calendar, wanted/missing, rootfolder, qualityprofile, command, and release/push."
        />
        <div className="callout">
          <strong>Authentication</strong>
          <p className="muted">
            Paste your admin API key from <a href="#/settings?s=account" className="link-btn">Settings → Your account</a> as the Radarr or Sonarr API key.
            Both the <code>X-Api-Key</code> header and <code>?apikey=</code> query parameter are supported.
          </p>
        </div>
      </div>
    </Panel>
  );
}

// ---------- 2. Kometa-Grade Visual Poster Overlays ----------

type OverlayCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
type OverlayStyle = 'pill' | 'ribbon';
type OverlayConfig = {
  enabled: boolean;
  show4k: boolean;
  showHdr: boolean;
  showAtmos: boolean;
  showRating: boolean;
  showLeavingSoon: boolean;
  corner: OverlayCorner;
  style: OverlayStyle;
  autoSync: boolean;
};
type OverlayBadge = { kind: '4k' | 'hdr' | 'atmos' | 'rating' | 'leaving'; label: string; bgHex: string; fgHex: string };
type OverlayPreviewItem = {
  workId: string;
  title: string;
  year: number | null;
  kind: string;
  posterPath: string | null;
  onPlex: boolean;
  appliedBadges: string[];
  badges: OverlayBadge[];
};

const hexCss = (h: string) => `#${h.replace(/^0x/i, '')}`;

export function PosterOverlaysPanel() {
  const { data: cfgRes, error: cfgErr, reload: reloadCfg } = useApi<{ config: OverlayConfig; ffmpegAvailable: boolean; backedUpCount: number }>('/overlays/config');
  const { data: previewRes, reload: reloadPreview } = useApi<{ config: OverlayConfig; items: OverlayPreviewItem[] }>('/overlays/preview');
  const [draft, setDraft] = useState<OverlayConfig | null>(null);
  const [busy, setBusy] = useState<'save' | 'apply' | 'restore' | null>(null);
  const [restoreIssue, setRestoreIssue] = useState<{ failed: number; errors: string[] } | null>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    if (cfgRes?.config) setDraft(cfgRes.config);
  }, [cfgRes?.config]);

  const update = async (patch: Partial<OverlayConfig>) => {
    if (!draft || savingRef.current || busy !== null) return;
    const prev = cfgRes?.config ?? draft;
    const next = { ...draft, ...patch };
    savingRef.current = true;
    setDraft(next);
    setBusy('save');
    try {
      await api('/overlays/config', { method: 'PUT', json: next });
      await Promise.all([reloadCfg(), reloadPreview()]);
    } catch (e) {
      setDraft(prev);
      toast((e as Error).message);
      await reloadCfg();
    } finally {
      savingRef.current = false;
      setBusy(null);
    }
  };

  const applyAll = async () => {
    if (savingRef.current || busy !== null) return;
    setBusy('apply');
    setRestoreIssue(null);
    try {
      const r = await api<{ applied: number; skipped: number; failed: number; errors: string[] }>('/overlays/apply', { method: 'POST', json: {} });
      if (r.failed > 0 && r.applied === 0) {
        toast(r.errors[0] ?? `Failed to apply ${r.failed} overlays.`);
      } else {
        toast(`Applied overlays to ${r.applied} ${r.applied === 1 ? 'poster' : 'posters'} (${r.skipped} already up to date${r.failed ? `, ${r.failed} failed` : ''}).`);
      }
      await Promise.all([reloadCfg(), reloadPreview()]);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const restoreAll = async () => {
    if (savingRef.current || busy !== null) return;
    if (!confirm('Restore all clean original posters back to your media servers?')) return;
    setBusy('restore');
    setRestoreIssue(null);
    try {
      const r = await api<{ restored: number; failed: number; errors?: string[] }>('/overlays/restore', { method: 'POST', json: {} });
      const errs = r.errors ?? [];
      if (r.failed > 0 && r.restored === 0) {
        setRestoreIssue({ failed: r.failed, errors: errs });
        toast(`Failed to restore ${r.failed} original ${r.failed === 1 ? 'poster' : 'posters'}${errs[0] ? `: ${errs[0]}` : '.'}`);
      } else if (r.failed > 0) {
        setRestoreIssue({ failed: r.failed, errors: errs });
        toast(`Restored ${r.restored} original ${r.restored === 1 ? 'poster' : 'posters'}, but ${r.failed} failed${errs[0] ? `: ${errs[0]}` : '.'}`);
      } else {
        toast(`Restored ${r.restored} original ${r.restored === 1 ? 'poster' : 'posters'}.`);
      }
      await Promise.all([reloadCfg(), reloadPreview()]);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Panel
      title="Poster overlays"
      lede="Add crisp 4K, Dolby Vision / HDR, Atmos, rating, and Leaving Soon badges to Plex, Jellyfin, and Emby posters with zero YAML. Every original poster is backed up automatically so you can restore anytime."
      badge={cfgRes ? (
        <StatusPill tone={cfgRes.ffmpegAvailable ? 'ok' : 'warn'}>
          {cfgRes.ffmpegAvailable ? 'ffmpeg ready' : 'ffmpeg missing'}
        </StatusPill>
      ) : undefined}
      actions={cfgRes && (
        <>
          <button type="button" className="pill pill-white" disabled={busy !== null || !cfgRes.ffmpegAvailable} onClick={() => void applyAll()}>
            {busy === 'apply' ? 'Applying…' : 'Apply overlays'}
          </button>
          {cfgRes.backedUpCount > 0 && (
            <button type="button" className="pill pill-glass" disabled={busy !== null} onClick={() => void restoreAll()}>
              {busy === 'restore' ? 'Restoring…' : `Restore originals (${cfgRes.backedUpCount})`}
            </button>
          )}
        </>
      )}
    >
      {restoreIssue && (
        <div className="callout callout-bad" role="alert">
          <span className="s-problem">
            {restoreIssue.failed} {restoreIssue.failed === 1 ? 'poster' : 'posters'} failed to restore
            {restoreIssue.errors[0] ? `: ${restoreIssue.errors[0]}` : '.'}
            {' '}Backups were kept so you can retry.
          </span>
        </div>
      )}
      {cfgErr ? <p className="s-problem">{cfgErr}</p> : !draft ? <p className="muted">Loading overlay settings…</p> : (
        <div className="settings-stack">
          <div className="overlay-toggles">
            <label className="switch small"><input type="checkbox" disabled={busy !== null} checked={draft.enabled} onChange={(e) => void update({ enabled: e.target.checked })} /> <span>Enable poster overlays</span></label>
            <label className="switch small"><input type="checkbox" disabled={busy !== null} checked={draft.autoSync} onChange={(e) => void update({ autoSync: e.target.checked })} /> <span>Auto-sync daily</span></label>
            <label className="switch small"><input type="checkbox" disabled={busy !== null} checked={draft.show4k} onChange={(e) => void update({ show4k: e.target.checked })} /> <span>4K UHD badge</span></label>
            <label className="switch small"><input type="checkbox" disabled={busy !== null} checked={draft.showHdr} onChange={(e) => void update({ showHdr: e.target.checked })} /> <span>Dolby Vision / HDR</span></label>
            <label className="switch small"><input type="checkbox" disabled={busy !== null} checked={draft.showAtmos} onChange={(e) => void update({ showAtmos: e.target.checked })} /> <span>Dolby Atmos</span></label>
            <label className="switch small"><input type="checkbox" disabled={busy !== null} checked={draft.showRating} onChange={(e) => void update({ showRating: e.target.checked })} /> <span>Rating score</span></label>
            <label className="switch small"><input type="checkbox" disabled={busy !== null} checked={draft.showLeavingSoon} onChange={(e) => void update({ showLeavingSoon: e.target.checked })} /> <span>Leaving Soon ribbon</span></label>
          </div>
          <div className="member-fields">
            <label className="select-label">
              Badge corner
              <select disabled={busy !== null} value={draft.corner} onChange={(e) => void update({ corner: e.target.value as OverlayCorner })}>
                <option value="top-left">Top left</option>
                <option value="top-right">Top right</option>
                <option value="bottom-left">Bottom left</option>
                <option value="bottom-right">Bottom right</option>
              </select>
            </label>
            <label className="select-label">
              Badge style
              <select disabled={busy !== null} value={draft.style} onChange={(e) => void update({ style: e.target.value as OverlayStyle })}>
                <option value="pill">Pill badges</option>
                <option value="ribbon">Compact ribbons</option>
              </select>
            </label>
          </div>

          {previewRes && previewRes.items.length > 0 && (
            <div className="panel-sub">
              <h3 className="sub-label">Live preview (your library)</h3>
              <div className="overlay-preview-grid">
                {previewRes.items.map((item) => {
                  const regular = item.badges.filter((b) => b.kind !== 'leaving');
                  const leaving = item.badges.find((b) => b.kind === 'leaving');
                  return (
                    <div key={item.workId} className="overlay-card">
                      <div className="overlay-poster">
                        {item.posterPath
                          ? <img src={tmdbImg('w342', item.posterPath)!} alt={item.title} loading="lazy" />
                          : <div className="overlay-poster-empty">{item.title}</div>}
                        {regular.length > 0 && (
                          <div className={`overlay-badges overlay-${draft.corner} overlay-style-${draft.style}`}>
                            {regular.map((b) => (
                              <span key={b.kind} className="overlay-badge" style={{ background: hexCss(b.bgHex), color: hexCss(b.fgHex) }}>
                                {b.label}
                              </span>
                            ))}
                          </div>
                        )}
                        {leaving && (
                          <div className={`overlay-leaving ${draft.corner.startsWith('bottom') ? 'overlay-leaving-top' : 'overlay-leaving-bottom'}`}>
                            {leaving.label}
                          </div>
                        )}
                      </div>
                      <small className="overlay-title" title={item.title}>{item.title}</small>
                      <small className="muted">
                        {item.appliedBadges.length > 0 ? 'Applied on Plex' : item.onPlex ? 'Ready for Plex' : 'Not linked to Plex'}
                      </small>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

// ---------- 3. Seeding, Ratio & Cross-Seed Manager ----------

type AuditedTorrent = {
  clientId: string;
  clientName: string;
  hash: string;
  name: string;
  sizeBytes: number;
  state: string;
  ratio: number | null;
  seedingMinutes: number;
  workId: string | null;
  workTitle: string | null;
  indexer: string | null;
  hnrProtected?: boolean;
  hnrRemainingMinutes?: number;
  hnrRemainingRatio?: number;
  issue: 'tracker-error' | 'orphaned' | null;
  issueDetail: string | null;
};

type AuditRes = {
  clients: { id: string; name: string; implementation: string; ok: boolean; error?: string }[];
  torrents: AuditedTorrent[];
  summary: { total: number; seeding: number; hnrProtected?: number; orphaned: number; trackerErrors: number; reclaimableBytes: number };
};

type CrossSeedRes = {
  work: { id: string; title: string; year: number | null };
  file: { path: string; sizeBytes: number; releaseTitle: string | null };
  searchedIndexers: number;
  matches: {
    release: { guid: string; title: string; downloadUrl: string; indexer: string; sizeBytes?: number; seeders?: number };
    matchKind: 'exact-size' | 'near-size' | 'release-name';
    sizeDeltaBytes: number;
    sizeDeltaPct: number;
  }[];
};

const seedDuration = (mins: number) => (mins >= 1440 ? `${(mins / 1440).toFixed(1)}d` : mins >= 60 ? `${(mins / 60).toFixed(1)}h` : `${mins}m`);

export function SeedingPage() {
  return (
    <div className="page">
      <div className="page-title-block">
        <h1 className="page-title">Seeding</h1>
      </div>
      <p className="lede">Monitor active torrent seeds, hit-and-run protection, orphaned torrents, and cross-seed matches across your clients.</p>
      <SeedingManagerPanel />
    </div>
  );
}

export function SeedingManagerPanel() {
  const { data: audit, error: auditErr, reload } = useApi<AuditRes>('/seeding/audit');
  const [filter, setFilter] = useState<'issues' | 'all'>('issues');
  const [visibleTorrents, setVisibleTorrents] = useState(50);
  const [busy, setBusy] = useState(false);

  // Cross-seed finder state
  const [searchQ, setSearchQ] = useState('');
  const { data: libHits } = useApi<{ id: string; title: string; year: number | null; kind: string }[]>(
    searchQ.trim().length >= 2 ? `/library/search?q=${encodeURIComponent(searchQ.trim())}&limit=8` : null,
  );
  const [crossResult, setCrossResult] = useState<CrossSeedRes | null>(null);
  const [crossClientId, setCrossClientId] = useState('');
  const [crossBusy, setCrossBusy] = useState(false);

  const enforce = async () => {
    setBusy(true);
    try {
      const r = await api<{ checked: number; removed: number; skipped: number }>('/seeding/enforce', { method: 'POST' });
      toast(`Checked ${r.checked} imported seeds — removed ${r.removed} that met your ratio/time goals.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeTorrent = async (t: AuditedTorrent, deleteData: boolean) => {
    if (t.hnrProtected) {
      const rem = t.hnrRemainingMinutes
        ? `${seedDuration(t.hnrRemainingMinutes)} remaining`
        : t.hnrRemainingRatio
          ? `+${t.hnrRemainingRatio.toFixed(2)} ratio remaining`
          : 'seed goal not yet met';
      if (!confirm(`Hit-and-run warning: "${t.name}" is still protected (${rem}). Remove it from ${t.clientName}${deleteData ? ' AND delete its files' : ''} anyway?`)) return;
    } else if (deleteData && !confirm(`Remove "${t.name}" AND delete its client data from ${t.clientName}?`)) {
      return;
    }
    setBusy(true);
    try {
      await api(`/seeding/torrents/${t.clientId}/${encodeURIComponent(t.hash)}?deleteData=${deleteData}`, { method: 'DELETE' });
      toast(`Removed ${t.name} from ${t.clientName}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runCrossSeed = async (workId: string) => {
    setCrossBusy(true);
    setCrossResult(null);
    try {
      const r = await api<CrossSeedRes>('/seeding/cross-seed/search', { method: 'POST', json: { workId } });
      setCrossResult(r);
      if (!r.matches.length) toast(`Searched ${r.searchedIndexers} torrent indexers — no size-matched cross-seeds found.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setCrossBusy(false);
    }
  };

  const addCrossSeed = async (downloadUrl: string, title: string, workId?: string) => {
    setCrossBusy(true);
    try {
      const r = await api<{ clientName: string; savePath?: string | null }>('/seeding/cross-seed/add', {
        method: 'POST',
        json: {
          downloadUrl,
          title,
          ...(workId ? { workId } : {}),
          ...(crossClientId ? { clientId: crossClientId } : {}),
        },
      });
      toast(`Added "${title}" paused to ${r.clientName}${r.savePath ? ` (${r.savePath})` : ''} for data verification.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setCrossBusy(false);
    }
  };

  const shown = (audit?.torrents ?? []).filter((t) => filter === 'all' || t.issue !== null);

  return (
    <Panel
      title="Seeding and cross-seed manager"
      lede="Enforce per-indexer seed ratio and seed-time goals (set in Settings → Indexers → Options), spot orphaned or unregistered torrents, and cross-seed existing library files."
      actions={
        <>
          <button type="button" className="pill pill-white" disabled={busy} onClick={() => void enforce()}>
            {busy ? 'Working…' : 'Enforce seed goals now'}
          </button>
          <button type="button" className="pill pill-glass" disabled={busy} onClick={reload}>Audit torrents</button>
        </>
      }
    >
      {auditErr ? <p className="s-problem">{auditErr}</p> : !audit ? <p className="muted">Auditing torrent clients…</p> : (
        <div className="settings-stack">
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>Total torrents</dt><dd>{audit.summary.total}</dd></div>
            <div className="kpi-card"><dt>Seeding</dt><dd>{audit.summary.seeding}</dd></div>
            <div className="kpi-card"><dt>Orphaned</dt><dd className={audit.summary.orphaned > 0 ? 's-wanted' : 's-available'}>{audit.summary.orphaned}</dd></div>
            <div className="kpi-card"><dt>Tracker errors</dt><dd className={audit.summary.trackerErrors > 0 ? 's-problem' : 's-available'}>{audit.summary.trackerErrors}</dd></div>
            <div className="kpi-card"><dt>Reclaimable</dt><dd>{bytes(audit.summary.reclaimableBytes)}</dd></div>
          </dl>

          {audit.clients.some((c) => !c.ok) && (
            <p className="s-problem">
              Could not reach: {audit.clients.filter((c) => !c.ok).map((c) => `${c.name} (${c.error})`).join(', ')}
            </p>
          )}

          <div className="chips" role="group" aria-label="Filter torrents">
            <button type="button" aria-pressed={filter === 'issues'} onClick={() => { setFilter('issues'); setVisibleTorrents(50); }}>
              Issues ({audit.summary.orphaned + audit.summary.trackerErrors})
            </button>
            <button type="button" aria-pressed={filter === 'all'} onClick={() => { setFilter('all'); setVisibleTorrents(50); }}>
              All torrents ({audit.summary.total})
            </button>
          </div>

          {shown.length === 0 ? (
            <div className="settings-empty">
              <p>{filter === 'issues' ? 'No orphaned or unregistered torrents found.' : 'No active torrents across your connected torrent clients.'}</p>
            </div>
          ) : (
            <>
              <ul className="rows">
                {shown.slice(0, visibleTorrents).map((t) => (
                  <li key={`${t.clientId}:${t.hash}`} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        {t.name}
                        {t.issue === 'tracker-error' && <StatusPill tone="bad">Tracker error</StatusPill>}
                        {t.issue === 'orphaned' && <StatusPill tone="warn">Orphaned</StatusPill>}
                        {!t.issue && <StatusPill tone="ok">{t.state}</StatusPill>}
                        {t.hnrProtected && (
                          <StatusPill tone="info">
                            H&amp;R protected{t.hnrRemainingMinutes ? ` · ${seedDuration(t.hnrRemainingMinutes)} left` : t.hnrRemainingRatio ? ` · +${t.hnrRemainingRatio.toFixed(2)} ratio` : ''}
                          </StatusPill>
                        )}
                      </span>
                      <small className="muted row-sub">
                        {[t.clientName, bytes(t.sizeBytes), t.ratio !== null ? `Ratio ${t.ratio.toFixed(2)}` : null, t.seedingMinutes > 0 ? `Seeded ${seedDuration(t.seedingMinutes)}` : null, t.indexer].filter(Boolean).join(' · ')}
                      </small>
                      {t.issueDetail && <small className={t.issue === 'tracker-error' ? 's-problem' : 's-wanted'}>{t.issueDetail}</small>}
                    </div>
                    <div className="row-actions">
                      <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void removeTorrent(t, false)}>Remove</button>
                      <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy} onClick={() => void removeTorrent(t, true)}>Remove + data</button>
                    </div>
                  </li>
                ))}
              </ul>
              {shown.length > visibleTorrents && (
                <div className="toolbar" style={{ marginTop: '0.5rem' }}>
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => setVisibleTorrents((n) => n + 50)}>
                    Show more ({shown.length - visibleTorrents} remaining)
                  </button>
                  <button type="button" className="link-btn" onClick={() => setVisibleTorrents(shown.length)}>
                    Show all ({shown.length})
                  </button>
                </div>
              )}
            </>
          )}

          <div className="panel-sub">
            <h3 className="sub-label">Cross-seed matcher</h3>
            <p className="muted">Pick a title already in your library to search your other Torznab indexers for matching file sizes and add them paused for verification.</p>
            <div className="inline-form">
              <input
                type="search"
                className="grow"
                placeholder="Search your library for a title to cross-seed…"
                aria-label="Search library for cross-seed"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
              />
              {audit.clients.length > 0 && (
                <label className="select-label">
                  Target torrent client
                  <select aria-label="Target torrent client for cross-seed" value={crossClientId} onChange={(e) => setCrossClientId(e.target.value)}>
                    <option value="">Auto (original client)</option>
                    {audit.clients.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}{!c.ok ? ' (unreachable)' : ''}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {libHits && libHits.length > 0 && (
              <div className="toolbar">
                {libHits.map((h) => (
                  <button key={h.id} type="button" className="pill pill-glass pill-sm" disabled={crossBusy} onClick={() => void runCrossSeed(h.id)}>
                    {h.title}{h.year ? ` (${h.year})` : ''}
                  </button>
                ))}
              </div>
            )}
            {crossBusy && <p className="muted">Searching Torznab indexers for exact/near file-size matches…</p>}
            {crossResult && (
              <div className="settings-subcard">
                <div className="subcard-head">
                  <strong>{crossResult.work.title} — {bytes(crossResult.file.sizeBytes)}</strong>
                  <small className="muted">{crossResult.matches.length} {crossResult.matches.length === 1 ? 'match' : 'matches'} across {crossResult.searchedIndexers} {crossResult.searchedIndexers === 1 ? 'indexer' : 'indexers'}</small>
                </div>
                {crossResult.matches.length === 0 ? (
                  <p className="muted">No matching cross-seed releases found on other enabled torrent indexers.</p>
                ) : (
                  <ul className="rows">
                    {crossResult.matches.map((m) => (
                      <li key={`${m.release.indexer}:${m.release.guid}`} className="row">
                        <div className="row-main">
                          <span className="row-title">
                            {m.release.title}
                            <StatusPill tone={m.matchKind === 'exact-size' ? 'ok' : 'info'}>
                              {m.matchKind === 'exact-size' ? 'Exact size' : m.matchKind === 'near-size' ? `±${m.sizeDeltaPct}%` : 'Exact release'}
                            </StatusPill>
                          </span>
                          <small className="muted">
                            {[m.release.indexer, m.release.sizeBytes ? bytes(m.release.sizeBytes) : null, m.release.seeders !== undefined ? `${m.release.seeders} seeders` : null].filter(Boolean).join(' · ')}
                          </small>
                        </div>
                        <div className="row-actions">
                          <button type="button" className="pill pill-white pill-sm" disabled={crossBusy} onClick={() => void addCrossSeed(m.release.downloadUrl, m.release.title, crossResult.work.id)}>
                            Add paused
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Panel>
  );
}

// ---------- 4. Household Request Voting Settings ----------

export function HouseholdVotingPanel() {
  const { data, reload } = useApi<{ autoApproveVotes: number }>('/settings/requests');
  const [votes, setVotes] = useState<string>('0');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data) setVotes(String(data.autoApproveVotes ?? 0));
  }, [data]);

  const save = async () => {
    setBusy(true);
    try {
      const n = Math.max(0, Math.min(50, Math.floor(Number(votes) || 0)));
      await api('/settings/requests', { method: 'PUT', json: { autoApproveVotes: n } });
      toast(n > 0 ? `Pending requests will auto-approve once they reach ${n} household votes.` : 'Vote-based auto-approval turned off.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Household request voting"
      lede="Let household members click +1 on pending requests instead of creating duplicates. Optionally auto-approve popular requests once enough people vote for them."
    >
      <div className="inline-form">
        <label className="stacked-field" style={{ flex: 1 }}>
          Auto-approve pending requests after this many votes (0 = off)
          <input
            type="number"
            min={0}
            max={50}
            value={votes}
            onChange={(e) => setVotes(e.target.value)}
          />
        </label>
        <button type="button" className="pill pill-white" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Panel>
  );
}

// ---------- 5. Direct-Play Media Optimizer (Tdarr / Unmanic-lite) ----------
type OptimizerPolicy = {
  enabled: boolean;
  autoOptimizeOnImport: boolean;
  remuxLegacyContainers: boolean;
  addCompatAudio: 'off' | 'aac' | 'ac3';
  faststartMp4: boolean;
  keepAudioLanguages: string[];
  keepSubtitleLanguages: string[];
};
type OptimizerIssue = {
  fileId: string;
  workId: string;
  title: string;
  kind: string;
  path: string;
  size: number;
  issues: { code: string; severity: 'warning' | 'info'; label: string; recommendedAction?: 'remux-mkv' | 'remux-mp4-faststart' | 'add-compat-audio' | 'strip-streams' }[];
};
type OptimizerAuditRes = {
  totalScanned: number;
  issueFiles: number;
  summary: { legacyContainers: number; losslessAudioOnly: number; imageSubsOnly: number; unwantedLanguages: number };
  items: OptimizerIssue[];
};

export function MediaOptimizerPanel() {
  const { data: policy, reload: reloadPolicy } = useApi<OptimizerPolicy>('/settings/optimizer');
  const { data: audit, reload: reloadAudit } = useApi<OptimizerAuditRes>('/optimizer/audit');
  const [busy, setBusy] = useState(false);
  const [runningFiles, setRunningFiles] = useState<ReadonlySet<string>>(() => new Set());
  const [visibleCount, setVisibleCount] = useState(20);

  const setFileRunning = (fileId: string, active: boolean) => {
    setRunningFiles((prev) => {
      const next = new Set(prev);
      if (active) next.add(fileId);
      else next.delete(fileId);
      return next;
    });
  };

  const save = async (patch: Partial<OptimizerPolicy>) => {
    setBusy(true);
    try {
      await api('/settings/optimizer', { method: 'PUT', json: patch });
      toast('Direct-Play optimizer settings saved.');
      reloadPolicy();
      reloadAudit();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (fileId: string, action: 'remux-mkv' | 'remux-mp4-faststart' | 'add-compat-audio' | 'strip-streams') => {
    setFileRunning(fileId, true);
    try {
      const r = await api<{ detail: string }>('/optimizer/run', { method: 'POST', json: { fileId, action } });
      toast(r.detail);
      reloadAudit();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setFileRunning(fileId, false);
    }
  };

  const checkIntegrity = async (fileId: string) => {
    setFileRunning(fileId, true);
    try {
      const r = await api<{ ok: boolean; detail: string }>(`/optimizer/integrity/${fileId}`, { method: 'POST' });
      toast(r.ok ? `Integrity OK: ${r.detail}` : `Integrity issue: ${r.detail}`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setFileRunning(fileId, false);
    }
  };

  if (!policy) return null;
  return (
    <Panel
      title="Direct-Play media optimizer"
      lede="Find files that trigger Plex or Jellyfin transcodes (legacy containers, TrueHD/DTS-HD without AAC/AC3, PGS-only subtitles) and fix them on demand with lossless ffmpeg stream copy."
      badge={<StatusPill tone="muted">Manual</StatusPill>}
      actions={<button type="button" className="pill pill-glass pill-sm" onClick={reloadAudit}>Re-scan audit</button>}
    >
      <div className="settings-list">
        <div className="setting-row">
          <div className="setting-row-main">
            <span className="setting-row-title">Compatibility audio track</span>
            <small className="muted">Append a stereo AAC or 5.1 AC3 track alongside TrueHD/DTS-HD so clients direct-play without video transcoding.</small>
          </div>
          <select value={policy.addCompatAudio} disabled={busy} onChange={(e) => void save({ addCompatAudio: e.target.value as OptimizerPolicy['addCompatAudio'] })}>
            <option value="aac">AAC Stereo (192k)</option>
            <option value="ac3">AC3 5.1 (384k)</option>
            <option value="off">Off</option>
          </select>
        </div>
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Faststart MP4 remux</span>
            <small className="muted">Flag MP4 files that can be remuxed with +faststart for instant playback start.</small>
          </span>
          <input type="checkbox" checked={policy.faststartMp4} disabled={busy} onChange={(e) => void save({ faststartMp4: e.target.checked })} />
        </label>
      </div>

      {audit && (
        <div className="panel-sub">
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>Files audited</dt><dd>{audit.totalScanned}</dd></div>
            <div className="kpi-card"><dt>Legacy containers</dt><dd className={audit.summary.legacyContainers > 0 ? 's-wanted' : 's-available'}>{audit.summary.legacyContainers}</dd></div>
            <div className="kpi-card"><dt>Lossless-only audio</dt><dd className={audit.summary.losslessAudioOnly > 0 ? 's-wanted' : 's-available'}>{audit.summary.losslessAudioOnly}</dd></div>
            <div className="kpi-card"><dt>Image subs only</dt><dd>{audit.summary.imageSubsOnly}</dd></div>
          </dl>
          {audit.items.length === 0 ? (
            <p className="muted">Every scanned video file is Direct-Play friendly.</p>
          ) : (
            <>
              <ul className="rows">
                {audit.items.slice(0, visibleCount).map((item) => {
                  const actionIssue = item.issues.find((x) => x.recommendedAction);
                  const isRunning = runningFiles.has(item.fileId);
                  return (
                    <li key={item.fileId} className="row">
                      <div className="row-main">
                        <span className="row-title">{item.title} <small className="muted">({bytes(item.size)})</small></span>
                        <small className="muted row-sub">{item.issues.map((i) => i.label).join(' · ')}</small>
                      </div>
                      <div className="row-actions">
                        {actionIssue?.recommendedAction && (
                          <button
                            type="button"
                            className="pill pill-white pill-sm"
                            disabled={isRunning}
                            onClick={() => void runAction(item.fileId, actionIssue.recommendedAction!)}
                          >
                            {isRunning ? 'Optimizing…' : actionIssue.recommendedAction === 'remux-mkv' ? 'Remux MKV' : actionIssue.recommendedAction === 'add-compat-audio' ? 'Add compat audio' : 'Optimize'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="pill pill-glass pill-sm"
                          disabled={isRunning}
                          onClick={() => void checkIntegrity(item.fileId)}
                        >
                          Verify file
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {audit.items.length > visibleCount && (
                <div className="toolbar" style={{ marginTop: '0.5rem' }}>
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => setVisibleCount((c) => c + 25)}>
                    Show more ({audit.items.length - visibleCount} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Panel>
  );
}

// ---------- 6. Indexer Health, Daily API Budgets & Cooldowns ----------
type IndexerHealthItem = {
  indexerId: string;
  name: string;
  implementation: string;
  enabled: boolean;
  requestsToday: number;
  dailyApiLimit: number;
  grabsToday: number;
  dailyGrabLimit: number;
  consecutiveFailures: number;
  avgLatencyMs: number;
  lastError: string | null;
  cooldownUntil: string | null;
  status: 'healthy' | 'cooldown' | 'budget-exceeded' | 'disabled';
};

export function IndexerHealthPanel() {
  const { data, reload } = useApi<{ indexers: IndexerHealthItem[] }>('/indexers/health');
  const [busyId, setBusyId] = useState<string>();
  if (!data?.indexers.length) return null;

  const reset = async (id: string, name: string) => {
    setBusyId(id);
    try {
      await api(`/indexers/${id}/reset-health`, { method: 'POST' });
      toast(`Cleared cooldown for ${name}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyId(undefined);
    }
  };

  return (
    <Panel
      title="Indexer health & daily budgets"
      lede="Live request latency, daily API/grab caps, and automatic cooldown backoff when indexers rate-limit or fail."
      actions={<button type="button" className="pill pill-glass pill-sm" onClick={reload}>Refresh</button>}
    >
      <ul className="rows">
        {data.indexers.map((ix) => (
          <li key={ix.indexerId} className="row">
            <div className="row-main">
              <span className="row-title">
                {ix.name}{' '}
                <StatusPill tone={ix.status === 'healthy' ? 'ok' : ix.status === 'disabled' ? 'muted' : ix.status === 'budget-exceeded' ? 'warn' : 'bad'}>
                  {ix.status === 'healthy' ? 'Healthy' : ix.status === 'cooldown' ? 'Cooling down' : ix.status === 'budget-exceeded' ? 'Budget reached' : 'Disabled'}
                </StatusPill>
              </span>
              <small className="muted row-sub">
                API today: {ix.requestsToday}{ix.dailyApiLimit > 0 ? `/${ix.dailyApiLimit}` : ''} · Grabs today: {ix.grabsToday}{ix.dailyGrabLimit > 0 ? `/${ix.dailyGrabLimit}` : ''}
                {ix.avgLatencyMs > 0 ? ` · ${ix.avgLatencyMs}ms avg` : ''}
                {ix.lastError ? ` · Last error: ${ix.lastError}` : ''}
              </small>
            </div>
            {(ix.status === 'cooldown' || ix.consecutiveFailures > 0) && (
              <button type="button" className="pill pill-glass pill-sm" disabled={busyId === ix.indexerId} onClick={() => void reset(ix.indexerId, ix.name)}>
                Reset cooldown
              </button>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

// ---------- 7. Custom Automation Hooks (Webhooks & Scripts) ----------
type HookItem = {
  id: string;
  name: string;
  kind: 'webhook' | 'script';
  events: string[];
  enabled: boolean;
  config: { url?: string; scriptPath?: string; bodyTemplate?: string };
  timeoutMs: number;
  lastStatus: string | null;
  lastRunAt: string | null;
};

export function AutomationHooksPanel() {
  const { data, reload } = useApi<{ events: string[]; hooks: HookItem[] }>('/hooks');
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'webhook' | 'script'>('webhook');
  const [url, setUrl] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [events, setEvents] = useState<string[]>(['import', 'upgrade']);
  const [busy, setBusy] = useState(false);

  const toggleEvent = (ev: string) => setEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));

  const createHook = async () => {
    if (!name.trim() || !events.length) return;
    setBusy(true);
    try {
      await api('/hooks', {
        method: 'POST',
        json: {
          name: name.trim(),
          kind,
          events,
          enabled: true,
          config: kind === 'webhook' ? { url: url.trim() } : { scriptPath: scriptPath.trim() },
        },
      });
      toast(`Added automation hook “${name.trim()}”.`);
      setName('');
      setUrl('');
      setScriptPath('');
      setAdding(false);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const testHook = async (h: HookItem) => {
    setBusy(true);
    try {
      const r = await api<{ status: string; statusCode?: number; durationMs: number; output: string }>(`/hooks/${h.id}/test`, { method: 'POST', json: {} });
      toast(r.status === 'ok' ? `Test succeeded (${r.durationMs}ms${r.statusCode ? `, HTTP ${r.statusCode}` : ''}).` : `Test ${r.status}: ${r.output || 'failed'}`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deleteHook = async (h: HookItem) => {
    if (!confirm(`Delete automation hook “${h.name}”?`)) return;
    try {
      await api(`/hooks/${h.id}`, { method: 'DELETE' });
      toast(`Deleted “${h.name}”.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <Panel
      title="Automation hooks & scripts"
      lede="Run custom webhooks (templated JSON) or local scripts (no shell injection, MUSE_* env vars) on grab, import, upgrade, rename, or request events."
      actions={
        <button type="button" className="pill pill-white pill-sm" onClick={() => setAdding((v) => !v)}>
          {adding ? 'Cancel' : 'Add hook'}
        </button>
      }
    >
      {adding && (
        <div className="callout" style={{ display: 'grid', gap: '0.65rem', marginBottom: '0.75rem' }}>
          <div className="inline-form">
            <input placeholder="Hook name (e.g. Notify NAS script)" value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 2 }} />
            <select value={kind} onChange={(e) => setKind(e.target.value as 'webhook' | 'script')}>
              <option value="webhook">HTTP webhook</option>
              <option value="script">Local script</option>
            </select>
          </div>
          {kind === 'webhook' ? (
            <input type="url" placeholder="https://hooks.example.com/muse" value={url} onChange={(e) => setUrl(e.target.value)} />
          ) : (
            <input placeholder="/scripts/on-import.sh (must be executable)" value={scriptPath} onChange={(e) => setScriptPath(e.target.value)} />
          )}
          <div className="chips" role="group" aria-label="Trigger events">
            {(data?.events ?? ['grab', 'import', 'upgrade', 'rename', 'delete', 'request', 'health']).map((ev) => (
              <button key={ev} type="button" aria-pressed={events.includes(ev)} onClick={() => toggleEvent(ev)}>{ev}</button>
            ))}
          </div>
          <div>
            <button type="button" className="pill pill-white pill-sm" disabled={busy || !name.trim() || !events.length} onClick={() => void createHook()}>
              {busy ? 'Saving…' : 'Save hook'}
            </button>
          </div>
        </div>
      )}

      {!data?.hooks.length ? (
        <p className="muted">No custom automation hooks configured yet.</p>
      ) : (
        <ul className="rows">
          {data.hooks.map((h) => (
            <li key={h.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  {h.name}{' '}
                  <StatusPill tone="muted">{h.kind}</StatusPill>{' '}
                  {h.lastStatus && <StatusPill tone={h.lastStatus === 'ok' ? 'ok' : 'bad'}>{h.lastStatus}</StatusPill>}
                </span>
                <small className="muted row-sub">
                  Events: {h.events.join(', ')} · {h.kind === 'webhook' ? h.config.url : h.config.scriptPath}
                </small>
              </div>
              <div className="row-actions">
                <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void testHook(h)}>Test</button>
                <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy} onClick={() => void deleteHook(h)}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
