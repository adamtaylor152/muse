// Ecosystem & Operations UI panels:
// 1. Sonarr / Radarr v3 Compatibility Bridge (nzb360, LunaSea, Ruddarr, Homepage, autobrr)
// 2. Kometa-Grade Visual Poster Overlays (zero YAML, live preview, one-click backup & restore)
// 3. Seeding, Ratio & Cross-Seed Manager (orphan/tracker-error audit, seed goal enforcement, cross-seed search)
// 4. Household Request Voting Auto-Approve threshold
import { useEffect, useRef, useState } from 'react';
import { absolute, api, bytes, useApi } from './api.ts';
import { tmdbImg } from './data.ts';
import { toast } from './library.ts';
import { Empty, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from './settings-primitives.tsx';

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
      toast(`Couldn’t copy ${label}. The text is selected so you can copy it yourself.`);
    }
  };
  return (
    <div className="copy-field">
      <div className="copy-field-main">
        <span className="row-title">{label}</span>
        {hint && <small className="muted">{hint}</small>}
        <code ref={codeRef} className="copy-field-code">{value}</code>
        {copyError && <small className="s-problem">Couldn’t copy. Copy the selected text yourself.</small>}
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
      title="Apps that expect Sonarr or Radarr"
      lede="Point nzb360, LunaSea, Ruddarr, Homepage, Homarr or autobrr at these addresses as if they were Radarr and Sonarr."
    >
      <div className="settings-stack">
        <CopyField
          label="Radarr address, for movies"
          value={radarrUrl}
          hint="Answers the Radarr v3 calls for movies, queue, calendar, missing, root folders, quality profiles, commands and release push."
        />
        <CopyField
          label="Sonarr address, for TV shows"
          value={sonarrUrl}
          hint="Answers the Sonarr v3 calls for series, queue, calendar, missing, root folders, quality profiles, commands and release push."
        />
        <p className="settings-note">
          For the API key, use your admin key from <a href="#/settings?s=account" className="link-btn">Settings → Your account</a>.
          It works as the <code>X-Api-Key</code> header or the <code>?apikey=</code> query parameter.
        </p>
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
      lede="Draws 4K, HDR, Atmos, rating and leaving-soon badges on posters in Plex, Jellyfin and Emby, and keeps a copy of every original."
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
            {' '}The copies were kept, so you can try again.
          </span>
        </div>
      )}
      {cfgErr ? <LoadError what="poster overlay settings" error={cfgErr} retry={reloadCfg} /> : !draft ? <p className="muted">Loading…</p> : (
        <div className="settings-stack">
          <div className="settings-list">
            <SettingSwitch label="Draw overlays on posters" hint="Turns the badges below on for your media servers." disabled={busy !== null} checked={draft.enabled} onChange={(on) => void update({ enabled: on })} />
            <SettingSwitch label="Update posters every day" hint="Redraws posters whose badges have changed." disabled={busy !== null} checked={draft.autoSync} onChange={(on) => void update({ autoSync: on })} />
            <SettingRow label="Badge corner" control={(ids) => (
              <select {...ids} disabled={busy !== null} value={draft.corner} onChange={(e) => void update({ corner: e.target.value as OverlayCorner })}>
                <option value="top-left">Top left</option>
                <option value="top-right">Top right</option>
                <option value="bottom-left">Bottom left</option>
                <option value="bottom-right">Bottom right</option>
              </select>
            )} />
            <SettingRow label="Badge style" control={(ids) => (
              <select {...ids} disabled={busy !== null} value={draft.style} onChange={(e) => void update({ style: e.target.value as OverlayStyle })}>
                <option value="pill">Pills</option>
                <option value="ribbon">Compact ribbons</option>
              </select>
            )} />
          </div>
          <h4 className="settings-subhead">Badges to draw</h4>
          <div className="settings-list">
            <SettingSwitch label="4K" disabled={busy !== null} checked={draft.show4k} onChange={(on) => void update({ show4k: on })} />
            <SettingSwitch label="Dolby Vision and HDR" disabled={busy !== null} checked={draft.showHdr} onChange={(on) => void update({ showHdr: on })} />
            <SettingSwitch label="Dolby Atmos" disabled={busy !== null} checked={draft.showAtmos} onChange={(on) => void update({ showAtmos: on })} />
            <SettingSwitch label="Rating" disabled={busy !== null} checked={draft.showRating} onChange={(on) => void update({ showRating: on })} />
            <SettingSwitch label="Leaving soon ribbon" disabled={busy !== null} checked={draft.showLeavingSoon} onChange={(on) => void update({ showLeavingSoon: on })} />
          </div>

          {previewRes && previewRes.items.length > 0 && (
            <>
              <h4 className="settings-subhead">Preview from your library</h4>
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
            </>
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

  // Cross-seed finder state (debounced search so typing doesn't hammer /library/search)
  const [searchQ, setSearchQ] = useState('');
  const [debouncedSearchQ, setDebouncedSearchQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearchQ(searchQ.trim()), 250);
    return () => clearTimeout(t);
  }, [searchQ]);
  const { data: libHits } = useApi<{ id: string; title: string; year: number | null; kind: string }[]>(
    debouncedSearchQ.length >= 2 ? `/library/search?q=${encodeURIComponent(debouncedSearchQ)}&limit=8` : null,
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
  const { data, error, reload } = useApi<{ autoApproveVotes: number }>('/settings/requests');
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
      toast(n > 0 ? `Pending requests are approved once they reach ${n} votes.` : 'Approval by votes is off.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!data && !error) return null;

  return (
    <Panel
      title="Voting on requests"
      lede="People can vote for a pending request instead of asking for the same thing again."
    >
      {!data ? <LoadError what="the voting setting" error={error!} retry={reload} /> : (
        <>
          <div className="settings-list">
            <SettingRow
              label="Approve after"
              hint="A pending request is approved once it has this many votes; 0 turns this off."
              control={(ids) => (
                <span className="with-unit">
                  <input {...ids} type="number" min={0} max={50} value={votes} onChange={(e) => setVotes(e.target.value)} />
                  <span>votes</span>
                </span>
              )}
            />
          </div>
          <div className="settings-actions">
            <button type="button" className="pill pill-white" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </>
      )}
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
  const { data: policy, error: policyErr, reload: reloadPolicy } = useApi<OptimizerPolicy>('/settings/optimizer');
  const { data: audit, error: auditErr, reload: reloadAudit } = useApi<OptimizerAuditRes>('/optimizer/audit');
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
      toast('Direct play settings saved.');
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
      toast(r.ok ? `File is intact: ${r.detail}` : `File has a problem: ${r.detail}`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setFileRunning(fileId, false);
    }
  };

  if (!policy && !policyErr) return null;
  return (
    <Panel
      title="Files that force a transcode"
      lede="Finds files that Plex or Jellyfin has to transcode and fixes them on request with ffmpeg, without re-encoding the video."
      badge={<StatusPill tone="muted">Manual</StatusPill>}
      actions={<button type="button" className="pill pill-glass" onClick={reloadAudit}>Scan again</button>}
    >
      {!policy ? <LoadError what="the direct play settings" error={policyErr!} retry={reloadPolicy} /> : (
        <div className="settings-list">
          <SettingRow
            label="Compatibility audio track"
            hint="Adds a stereo AAC or 5.1 AC3 track beside TrueHD or DTS-HD so players that cannot decode those still play the file directly."
            control={(ids) => (
              <select {...ids} value={policy.addCompatAudio} disabled={busy} onChange={(e) => void save({ addCompatAudio: e.target.value as OptimizerPolicy['addCompatAudio'] })}>
                <option value="aac">AAC stereo, 192 kbps</option>
                <option value="ac3">AC3 5.1, 384 kbps</option>
                <option value="off">Off</option>
              </select>
            )}
          />
          <SettingSwitch
            label="Flag MP4 files that start slowly"
            hint="Lists MP4 files that would start playing sooner after a faststart remux."
            checked={policy.faststartMp4}
            disabled={busy}
            onChange={(on) => void save({ faststartMp4: on })}
          />
        </div>
      )}

      {auditErr && !audit && <LoadError what="the file scan" error={auditErr} retry={reloadAudit} />}
      {audit && (
        <>
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>Files scanned</dt><dd>{audit.totalScanned}</dd></div>
            <div className="kpi-card"><dt>Old containers</dt><dd className={audit.summary.legacyContainers > 0 ? 's-wanted' : 's-available'}>{audit.summary.legacyContainers}</dd></div>
            <div className="kpi-card"><dt>Lossless audio only</dt><dd className={audit.summary.losslessAudioOnly > 0 ? 's-wanted' : 's-available'}>{audit.summary.losslessAudioOnly}</dd></div>
            <div className="kpi-card"><dt>Image subtitles only</dt><dd>{audit.summary.imageSubsOnly}</dd></div>
          </dl>
          {audit.items.length === 0 ? (
            <Empty>Every scanned video file can play directly.</Empty>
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
                            className="pill pill-glass pill-sm"
                            disabled={isRunning}
                            onClick={() => void runAction(item.fileId, actionIssue.recommendedAction!)}
                          >
                            {isRunning ? 'Working…' : actionIssue.recommendedAction === 'remux-mkv' ? 'Remux to MKV' : actionIssue.recommendedAction === 'add-compat-audio' ? 'Add compatible audio' : 'Fix file'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="pill pill-glass pill-sm"
                          disabled={isRunning}
                          onClick={() => void checkIntegrity(item.fileId)}
                        >
                          Check file
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {audit.items.length > visibleCount && (
                <div className="toolbar">
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => setVisibleCount((c) => c + 25)}>
                    Show more ({audit.items.length - visibleCount} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
}

// ---------- 6. Custom Automation Hooks (Webhooks & Scripts) ----------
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
  const { data, error, reload } = useApi<{ events: string[]; hooks: HookItem[] }>('/hooks');
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'webhook' | 'script'>('webhook');
  const [url, setUrl] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [events, setEvents] = useState<string[]>(['import', 'upgrade']);
  const [busy, setBusy] = useState(false);

  const toggleEvent = (ev: string) => setEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));

  const hasTarget = kind === 'webhook' ? Boolean(url.trim()) : Boolean(scriptPath.trim());

  const createHook = async () => {
    if (!name.trim() || !events.length || !hasTarget) return;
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
      toast(`Added “${name.trim()}”.`);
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
    if (!confirm(`Delete “${h.name}”?`)) return;
    setBusy(true);
    try {
      await api(`/hooks/${h.id}`, { method: 'DELETE' });
      toast(`Deleted “${h.name}”.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Webhooks and scripts"
      lede="Calls a webhook or runs a local script when something is grabbed, imported, upgraded, renamed or requested."
      actions={
        <button type="button" className={adding ? 'pill pill-glass' : 'pill pill-white'} onClick={() => setAdding((v) => !v)}>
          {adding ? 'Cancel' : 'Add hook'}
        </button>
      }
    >
      {adding && (
        <div className="settings-subcard">
          <div className="settings-list">
            <SettingRow label="Name" control={(ids) => <input {...ids} placeholder="Tell the NAS" value={name} onChange={(e) => setName(e.target.value)} />} />
            <SettingRow label="Type" control={(ids) => (
              <select {...ids} value={kind} onChange={(e) => setKind(e.target.value as 'webhook' | 'script')}>
                <option value="webhook">HTTP webhook</option>
                <option value="script">Local script</option>
              </select>
            )} />
            {kind === 'webhook' ? (
              <SettingRow label="Webhook URL" hint="Muse 360 posts a JSON body to this address." control={(ids) => <input {...ids} type="url" className="input-mono" placeholder="https://hooks.example.com/muse" value={url} onChange={(e) => setUrl(e.target.value)} />} />
            ) : (
              <SettingRow label="Script path" hint="The file must be executable; details arrive in MUSE_* environment variables." control={(ids) => <input {...ids} className="input-mono" placeholder="/scripts/on-import.sh" value={scriptPath} onChange={(e) => setScriptPath(e.target.value)} />} />
            )}
          </div>
          <h4 className="settings-subhead">Run on</h4>
          <div className="chips" role="group" aria-label="Run on">
            {(data?.events ?? ['grab', 'import', 'upgrade', 'rename', 'delete', 'request', 'health']).map((ev) => (
              <button key={ev} type="button" aria-pressed={events.includes(ev)} onClick={() => toggleEvent(ev)}>{ev}</button>
            ))}
          </div>
          <div className="settings-actions">
            <button type="button" className="pill pill-white" disabled={busy || !name.trim() || !events.length || !hasTarget} onClick={() => void createHook()}>
              {busy ? 'Saving…' : 'Save hook'}
            </button>
          </div>
        </div>
      )}

      {error && !data ? <LoadError what="webhooks and scripts" error={error} retry={reload} /> : !data?.hooks.length ? (
        !adding && <Empty>No webhooks or scripts yet. Add one to run something when a download is imported.</Empty>
      ) : (
        <ul className="rows">
          {data.hooks.map((h) => (
            <li key={h.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  {h.name}{' '}
                  <StatusPill tone="muted">{h.kind === 'webhook' ? 'Webhook' : 'Script'}</StatusPill>{' '}
                  {h.lastStatus && <StatusPill tone={h.lastStatus === 'ok' ? 'ok' : 'bad'}>{h.lastStatus === 'ok' ? 'Last run worked' : `Last run: ${h.lastStatus}`}</StatusPill>}
                </span>
                <small className="muted row-sub">
                  Runs on {h.events.join(', ')} · {h.kind === 'webhook' ? h.config.url : h.config.scriptPath}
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
