// Autonomy & Ops Suite UI Panels:
// 1. Smart Missing & Upgrade Backlog Hunter (Huntarr replacement)
// 2. Dual-Version 4K + 1080p Companion Manager
// 3. Rich Weekly Household Newsletter & Digest Studio
// 4. Actionable Media Issue Auto-Fix Bar (Overseerr Issues 2.0)
// 5. Indexer Managers (Prowlarr & Jackett) & Multi-Indexer Search Tester
import { Link } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { api, bytes, useApi } from './api.ts';
import { toast } from './library.ts';
import { Panel, StatusPill } from './settings-primitives.tsx';

// ---------- 1. Smart Missing & Upgrade Backlog Hunter ----------

type HunterConfig = {
  enabled: boolean;
  intervalMinutes: number;
  missingPerRun: number;
  upgradesPerRun: number;
  recheckDays: number;
  priority: 'newest-first' | 'oldest-missing' | 'most-requested' | 'near-complete';
  kinds: ('movie' | 'series' | 'album')[];
  pauseOnRemoteStreams: boolean;
  maxIndexerBudgetPct: number;
  quietHoursStart: number | null;
  quietHoursEnd: number | null;
};

type HunterCandidate = { workId: string; title: string; year: number | null; kind: string; huntKind: 'missing' | 'upgrade'; reason: string };

type HunterStatusRes = {
  config: HunterConfig;
  guards: { blocked: boolean; reason: string | null; remoteStreams: number; maxBudgetPct: number };
  backlog: { missingMovies: number; missingSeries: number; missingAlbums: number; totalMissing: number; inCooldown: number; estimatedDaysToClear: number };
  runs: { id: number; startedAt: string; mode: string; searchedMissing: number; searchedUpgrades: number; skippedReason: string | null }[];
};

export function BacklogHunterPanel() {
  const { data, reload } = useApi<HunterStatusRes>('/hunter/status', ['activity']);
  const [cfg, setCfg] = useState<HunterConfig | null>(null);
  const [preview, setPreview] = useState<{ skippedReason: string | null; missing: HunterCandidate[]; upgrades: HunterCandidate[] } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data?.config && !cfg) setCfg(data.config);
  }, [data, cfg]);

  const activeCfg = cfg ?? data?.config;

  const saveConfig = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!activeCfg) return;
    setBusy(true);
    try {
      const saved = await api<HunterConfig>('/hunter/config', { method: 'PUT', json: activeCfg });
      setCfg(saved);
      toast('Saved Backlog Hunter schedule.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runCycle = async (dryRun: boolean) => {
    setBusy(true);
    try {
      const r = await api<{ ran: boolean; dryRun: boolean; skippedReason: string | null; missing: HunterCandidate[]; upgrades: HunterCandidate[] }>('/hunter/run', {
        method: 'POST',
        json: { dryRun, force: !dryRun },
      });
      if (dryRun) {
        setPreview({ skippedReason: r.skippedReason, missing: r.missing, upgrades: r.upgrades });
      } else {
        setPreview(null);
        toast(r.skippedReason ? `Hunt paused: ${r.skippedReason}` : `Queued ${r.missing.length} missing + ${r.upgrades.length} upgrade search(es).`);
        reload();
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const resetCooldowns = async () => {
    setBusy(true);
    try {
      const r = await api<{ cleared: number }>('/hunter/reset-cooldowns', { method: 'POST', json: {} });
      toast(`Cleared cooldowns on ${r.cleared} title(s).`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Smart Backlog Hunter"
      lede="Paced, budget-safe background hunting for missing titles and quality upgrades — automatically pauses on active remote streams or high daily indexer API usage."
      badge={data ? (
        <StatusPill tone={data.guards.blocked ? 'warn' : data.config.enabled ? 'ok' : 'muted'}>
          {data.guards.blocked ? `Paused: ${data.guards.reason}` : data.config.enabled ? 'Active' : 'Paused'}
        </StatusPill>
      ) : undefined}
    >
      {!data || !activeCfg ? (
        <p className="muted">Loading backlog telemetry…</p>
      ) : (
        <div style={{ display: 'grid', gap: '0.85rem' }}>
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>Missing backlog</dt><dd>{data.backlog.totalMissing}</dd></div>
            <div className="kpi-card"><dt>Est. clear time</dt><dd>{data.backlog.estimatedDaysToClear > 0 ? `~${data.backlog.estimatedDaysToClear}d` : 'Done'}</dd></div>
            <div className="kpi-card"><dt>In cooldown</dt><dd>{data.backlog.inCooldown}</dd></div>
            <div className="kpi-card"><dt>Peak indexer cap</dt><dd>{data.guards.maxBudgetPct}%</dd></div>
          </dl>

          <form onSubmit={(e) => void saveConfig(e)} style={{ display: 'grid', gap: '0.65rem' }}>
            <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
              <span>Enable automatic backlog hunting</span>
              <input type="checkbox" checked={activeCfg.enabled} onChange={(e) => setCfg({ ...activeCfg, enabled: e.target.checked })} />
            </label>
            <div className="inline-form" style={{ flexWrap: 'wrap' }}>
              <label className="select-label">
                <span>Interval (min)</span>
                <input type="number" min={15} max={1440} value={activeCfg.intervalMinutes} onChange={(e) => setCfg({ ...activeCfg, intervalMinutes: Number(e.target.value) || 60 })} style={{ width: '5.5rem' }} />
              </label>
              <label className="select-label">
                <span>Missing / run</span>
                <input type="number" min={0} max={25} value={activeCfg.missingPerRun} onChange={(e) => setCfg({ ...activeCfg, missingPerRun: Number(e.target.value) || 0 })} style={{ width: '5rem' }} />
              </label>
              <label className="select-label">
                <span>Upgrades / run</span>
                <input type="number" min={0} max={25} value={activeCfg.upgradesPerRun} onChange={(e) => setCfg({ ...activeCfg, upgradesPerRun: Number(e.target.value) || 0 })} style={{ width: '5rem' }} />
              </label>
              <label className="select-label">
                <span>Recheck (days)</span>
                <input type="number" min={1} max={365} value={activeCfg.recheckDays} onChange={(e) => setCfg({ ...activeCfg, recheckDays: Number(e.target.value) || 14 })} style={{ width: '5rem' }} />
              </label>
              <label className="select-label">
                <span>Budget cap (%)</span>
                <input type="number" min={10} max={100} value={activeCfg.maxIndexerBudgetPct} onChange={(e) => setCfg({ ...activeCfg, maxIndexerBudgetPct: Number(e.target.value) || 75 })} style={{ width: '5rem' }} />
              </label>
              <label className="select-label">
                <span>Priority</span>
                <select value={activeCfg.priority} onChange={(e) => setCfg({ ...activeCfg, priority: e.target.value as HunterConfig['priority'] })}>
                  <option value="newest-first">Newest first</option>
                  <option value="oldest-missing">Oldest missing first</option>
                  <option value="most-requested">Most requested first</option>
                  <option value="near-complete">Near-complete seasons first</option>
                </select>
              </label>
            </div>
            <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
              <span>Pause automatically during remote Plex/Jellyfin streams</span>
              <input type="checkbox" checked={activeCfg.pauseOnRemoteStreams} onChange={(e) => setCfg({ ...activeCfg, pauseOnRemoteStreams: e.target.checked })} />
            </label>
            <div className="toolbar" style={{ gap: '0.4rem', flexWrap: 'wrap' }}>
              <button type="submit" className="pill pill-white pill-sm" disabled={busy}>Save settings</button>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void runCycle(true)}>Preview next batch</button>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void runCycle(false)}>Hunt now</button>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void resetCooldowns()}>Reset cooldowns</button>
            </div>
          </form>

          {preview && (
            <div className="callout">
              <strong>Next batch preview ({preview.missing.length} missing, {preview.upgrades.length} upgrade)</strong>
              {preview.skippedReason && <p className="s-wanted" style={{ margin: '0.25rem 0' }}>{preview.skippedReason}</p>}
              {preview.missing.length + preview.upgrades.length === 0 ? (
                <p className="muted" style={{ margin: '0.35rem 0 0' }}>No eligible titles right now (either complete or inside cooldown window).</p>
              ) : (
                <ul className="rows" style={{ marginTop: '0.4rem' }}>
                  {[...preview.missing, ...preview.upgrades].map((c) => (
                    <li key={`${c.huntKind}-${c.workId}`} className="row">
                      <div className="row-main">
                        <Link to="/work/$id" params={{ id: c.workId }} className="row-title">{c.title}{c.year ? ` (${c.year})` : ''}</Link>
                        <small className="muted">{c.reason}</small>
                      </div>
                      <StatusPill tone={c.huntKind === 'missing' ? 'warn' : 'info'}>{c.huntKind}</StatusPill>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

// ---------- 2. Dual-Version 4K + 1080p Companion Manager ----------

type Companion4kConfig = {
  enabled: boolean;
  companionTargetId: string | null;
  autoTag: string;
  transcodeThreshold: number;
  pruneIdleDays: number;
};

type Companion4kItem = {
  workId: string;
  title: string;
  year: number | null;
  kind: string;
  tags: string[];
  sizeBytes: number;
  hasCompanionVersion: boolean;
  hasCompanionFile: boolean;
  companionBytes: number;
  remoteTranscodes: number;
  lastRemotePlay: string | null;
  managedReason: string | null;
};

type Companion4kOverview = {
  config: Companion4kConfig;
  resolvedTargetId: string | null;
  videoTargets: { id: string; name: string }[];
  summary: { total4kWorks: number; withCompanion: number; remoteTranscodeHotspots: number; autoManagedCount: number };
  hotspots: Companion4kItem[];
  managedCompanions: Companion4kItem[];
};

export function Companion4kPanel() {
  const { data, reload } = useApi<Companion4kOverview>('/companion-4k/overview', ['activity']);
  const [cfg, setCfg] = useState<Companion4kConfig | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data?.config && !cfg) setCfg(data.config);
  }, [data, cfg]);

  const activeCfg = cfg ?? data?.config;

  const saveConfig = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!activeCfg) return;
    setBusy(true);
    try {
      const saved = await api<Companion4kConfig>('/companion-4k/config', { method: 'PUT', json: activeCfg });
      setCfg(saved);
      toast('Saved 4K companion rules.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const enableOne = async (workId: string, title: string) => {
    setBusy(true);
    try {
      await api(`/companion-4k/works/${workId}/enable`, { method: 'POST', json: { targetId: activeCfg?.companionTargetId ?? undefined } });
      toast(`Enabled 1080p Direct-Play companion for ${title} and queued search.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pruneOne = async (workId: string, title: string) => {
    if (!confirm(`Remove the 1080p companion copy for ${title} and recycle its secondary file? Your 4K copy stays untouched.`)) return;
    setBusy(true);
    try {
      const r = await api<{ removedFiles: number; recycledBytes: number }>(`/companion-4k/works/${workId}/prune`, { method: 'POST', json: {} });
      toast(`Pruned 1080p companion for ${title} (${r.removedFiles} file(s), ${bytes(r.recycledBytes)}).`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runSync = async () => {
    setBusy(true);
    try {
      const r = await api<{ added: { title: string }[]; pruned: { title: string }[]; error?: string }>('/companion-4k/sync', { method: 'POST', json: {} });
      toast(r.error ? r.error : `4K Companion sync: enabled ${r.added.length}, pruned ${r.pruned.length}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Dual-version 4K + 1080p companion manager"
      lede="Keep 4K Remuxes for local home theater and automatically maintain 1080p Direct-Play companions for remote transcode hotspots — no second Radarr/Sonarr instance required."
      badge={data ? <StatusPill tone={data.summary.remoteTranscodeHotspots > 0 ? 'warn' : 'ok'}>{data.summary.remoteTranscodeHotspots} transcode hotspot(s)</StatusPill> : undefined}
    >
      {!data || !activeCfg ? (
        <p className="muted">Analyzing 4K library and remote transcode history…</p>
      ) : (
        <div style={{ display: 'grid', gap: '0.85rem' }}>
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>4K / Remux titles</dt><dd>{data.summary.total4kWorks}</dd></div>
            <div className="kpi-card"><dt>With 1080p copy</dt><dd>{data.summary.withCompanion}</dd></div>
            <div className="kpi-card"><dt>Remote transcode hotspots</dt><dd>{data.summary.remoteTranscodeHotspots}</dd></div>
            <div className="kpi-card"><dt>Auto-managed</dt><dd>{data.summary.autoManagedCount}</dd></div>
          </dl>

          <form onSubmit={(e) => void saveConfig(e)} style={{ display: 'grid', gap: '0.65rem' }}>
            <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
              <span>Automatically maintain 1080p companions</span>
              <input type="checkbox" checked={activeCfg.enabled} onChange={(e) => setCfg({ ...activeCfg, enabled: e.target.checked })} />
            </label>
            <div className="inline-form" style={{ flexWrap: 'wrap' }}>
              <label className="select-label">
                <span>1080p Companion Target</span>
                <select
                  value={activeCfg.companionTargetId ?? data.resolvedTargetId ?? ''}
                  onChange={(e) => setCfg({ ...activeCfg, companionTargetId: e.target.value || null })}
                >
                  <option value="">Auto-pick 1080p target</option>
                  {data.videoTargets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </label>
              <label className="select-label">
                <span>Auto-sync tag</span>
                <input type="text" value={activeCfg.autoTag} onChange={(e) => setCfg({ ...activeCfg, autoTag: e.target.value })} style={{ width: '8rem' }} />
              </label>
              <label className="select-label">
                <span>Remote transcodes (90d)</span>
                <input type="number" min={0} max={50} value={activeCfg.transcodeThreshold} onChange={(e) => setCfg({ ...activeCfg, transcodeThreshold: Number(e.target.value) || 0 })} style={{ width: '5rem' }} />
              </label>
              <label className="select-label">
                <span>Prune idle (days, 0=off)</span>
                <input type="number" min={0} max={365} value={activeCfg.pruneIdleDays} onChange={(e) => setCfg({ ...activeCfg, pruneIdleDays: Number(e.target.value) || 0 })} style={{ width: '5.5rem' }} />
              </label>
            </div>
            <div className="toolbar" style={{ gap: '0.4rem' }}>
              <button type="submit" className="pill pill-white pill-sm" disabled={busy}>Save rules</button>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void runSync()}>Run sync now</button>
            </div>
          </form>

          {data.hotspots.length > 0 && (
            <div>
              <strong style={{ display: 'block', marginBottom: '0.35rem' }}>4K titles without a 1080p companion</strong>
              <ul className="rows">
                {data.hotspots.slice(0, 10).map((h) => (
                  <li key={h.workId} className="row">
                    <div className="row-main">
                      <Link to="/work/$id" params={{ id: h.workId }} className="row-title">{h.title}{h.year ? ` (${h.year})` : ''}</Link>
                      <small className="muted">
                        {bytes(h.sizeBytes)} · {h.remoteTranscodes > 0 ? `${h.remoteTranscodes} remote 4K transcode(s)` : 'No remote transcodes yet'}
                      </small>
                    </div>
                    <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void enableOne(h.workId, h.title)}>
                      + Grab 1080p copy
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.managedCompanions.length > 0 && (
            <div>
              <strong style={{ display: 'block', marginBottom: '0.35rem' }}>Active 1080p companions ({data.managedCompanions.length})</strong>
              <ul className="rows">
                {data.managedCompanions.slice(0, 10).map((m) => (
                  <li key={m.workId} className="row">
                    <div className="row-main">
                      <Link to="/work/$id" params={{ id: m.workId }} className="row-title">{m.title}{m.year ? ` (${m.year})` : ''}</Link>
                      <small className="muted">
                        {m.hasCompanionFile ? `1080p on disk (${bytes(m.companionBytes)})` : 'Searching for 1080p copy'}
                        {m.managedReason ? ` · ${m.managedReason}` : ''}
                      </small>
                    </div>
                    <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy} onClick={() => void pruneOne(m.workId, m.title)}>
                      Prune 1080p
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

// ---------- 3. Rich Weekly Household Newsletter & Digest Studio ----------

type NewsletterConfig = {
  enabled: boolean;
  title: string;
  lookbackDays: number;
  frequencyDays: number;
  includeMovies: boolean;
  includeShows: boolean;
  includeMusic: boolean;
  includeLeavingSoon: boolean;
  maxItemsPerSection: number;
  respectRatingCaps: boolean;
  accentColor: string;
  publicUrl: string;
};

type NewsletterConfigRes = {
  config: NewsletterConfig;
  history: { id: number; sentAt: string; recipientCount: number; itemCount: number; subject: string; status: string; detail: string | null }[];
};

type NewsletterPreviewRes = {
  subject: string;
  itemCount: number;
  html: string;
  text: string;
};

export function NewsletterStudioPanel() {
  const { data, reload } = useApi<NewsletterConfigRes>('/newsletter/config');
  const [cfg, setCfg] = useState<NewsletterConfig | null>(null);
  const [previewCap, setPreviewCap] = useState('');
  const [preview, setPreview] = useState<NewsletterPreviewRes | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data?.config && !cfg) setCfg(data.config);
  }, [data, cfg]);

  const activeCfg = cfg ?? data?.config;

  const saveConfig = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!activeCfg) return;
    setBusy(true);
    try {
      const saved = await api<NewsletterConfig>('/newsletter/config', { method: 'PUT', json: activeCfg });
      setCfg(saved);
      toast('Saved newsletter settings.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const loadPreview = async (cap = previewCap) => {
    setBusy(true);
    try {
      const r = await api<NewsletterPreviewRes>(`/newsletter/preview${cap ? `?ratingCap=${encodeURIComponent(cap)}` : ''}`);
      setPreview(r);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendNow = async () => {
    if (!confirm('Send the household newsletter to all enabled channels subscribed to media.digest right now?')) return;
    setBusy(true);
    try {
      const r = await api<{ sent: number; itemCount: number; skippedReason?: string }>('/newsletter/send', { method: 'POST', json: { force: true } });
      toast(r.sent > 0 ? `Sent newsletter (${r.itemCount} items) to ${r.sent} channel(s).` : r.skippedReason ?? 'Newsletter skipped.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Household newsletter & digest studio"
      lede="Send rich HTML emails (with posters, ratings, Play buttons, and Leaving Soon alerts) and formatted Discord/Telegram digests — automatically filtered per user rating cap."
    >
      {!data || !activeCfg ? (
        <p className="muted">Loading newsletter settings…</p>
      ) : (
        <div style={{ display: 'grid', gap: '0.85rem' }}>
          <form onSubmit={(e) => void saveConfig(e)} style={{ display: 'grid', gap: '0.65rem' }}>
            <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
              <span>Enable scheduled household newsletter</span>
              <input type="checkbox" checked={activeCfg.enabled} onChange={(e) => setCfg({ ...activeCfg, enabled: e.target.checked })} />
            </label>
            <div className="inline-form" style={{ flexWrap: 'wrap' }}>
              <label className="select-label grow">
                <span>Newsletter heading</span>
                <input type="text" value={activeCfg.title} onChange={(e) => setCfg({ ...activeCfg, title: e.target.value })} />
              </label>
              <label className="select-label">
                <span>Lookback (days)</span>
                <input type="number" min={1} max={30} value={activeCfg.lookbackDays} onChange={(e) => setCfg({ ...activeCfg, lookbackDays: Number(e.target.value) || 7 })} style={{ width: '5rem' }} />
              </label>
              <label className="select-label">
                <span>Frequency (days)</span>
                <input type="number" min={1} max={30} value={activeCfg.frequencyDays} onChange={(e) => setCfg({ ...activeCfg, frequencyDays: Number(e.target.value) || 7 })} style={{ width: '5rem' }} />
              </label>
              <label className="select-label">
                <span>Accent</span>
                <input type="color" value={activeCfg.accentColor} onChange={(e) => setCfg({ ...activeCfg, accentColor: e.target.value })} style={{ width: '3.2rem', height: '2.2rem', padding: 2 }} />
              </label>
            </div>
            <div className="chips">
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <input type="checkbox" checked={activeCfg.includeMovies} onChange={(e) => setCfg({ ...activeCfg, includeMovies: e.target.checked })} /> Movies
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <input type="checkbox" checked={activeCfg.includeShows} onChange={(e) => setCfg({ ...activeCfg, includeShows: e.target.checked })} /> TV shows
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <input type="checkbox" checked={activeCfg.includeMusic} onChange={(e) => setCfg({ ...activeCfg, includeMusic: e.target.checked })} /> Music
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <input type="checkbox" checked={activeCfg.includeLeavingSoon} onChange={(e) => setCfg({ ...activeCfg, includeLeavingSoon: e.target.checked })} /> Leaving Soon warnings
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <input type="checkbox" checked={activeCfg.respectRatingCaps} onChange={(e) => setCfg({ ...activeCfg, respectRatingCaps: e.target.checked })} /> Enforce recipient rating caps
              </label>
            </div>
            <div className="toolbar" style={{ gap: '0.4rem', flexWrap: 'wrap' }}>
              <button type="submit" className="pill pill-white pill-sm" disabled={busy}>Save newsletter</button>
              <select aria-label="Preview rating cap" value={previewCap} onChange={(e) => setPreviewCap(e.target.value)}>
                <option value="">Preview: All ratings</option>
                <option value="PG-13">Preview: ≤ PG-13</option>
                <option value="PG">Preview: ≤ PG (Kids)</option>
                <option value="G">Preview: G only</option>
              </select>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void loadPreview()}>Live HTML preview</button>
              <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void sendNow()}>Send newsletter now</button>
            </div>
          </form>

          {preview && (
            <div className="callout">
              <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                <strong>{preview.subject} ({preview.itemCount} item(s))</strong>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setPreview(null)}>Close preview</button>
              </div>
              <iframe
                title="Newsletter HTML preview"
                sandbox=""
                srcDoc={preview.html}
                style={{ width: '100%', height: 420, border: '1px solid var(--hairline)', borderRadius: 10, background: '#0e1015' }}
              />
            </div>
          )}

          {data.history.length > 0 && (
            <ul className="rows">
              {data.history.slice(0, 5).map((h) => (
                <li key={h.id} className="row">
                  <div className="row-main">
                    <span className="row-title">{h.subject}</span>
                    <small className="muted">{h.sentAt.slice(0, 16).replace('T', ' ')} · {h.recipientCount} channel(s) · {h.itemCount} item(s){h.detail ? ` · ${h.detail}` : ''}</small>
                  </div>
                  <StatusPill tone={h.status === 'sent' ? 'ok' : h.status === 'skipped' ? 'muted' : 'warn'}>{h.status}</StatusPill>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Panel>
  );
}

// ---------- 4. Actionable Media Issue Auto-Fix Bar ----------

type RecommendedFix = {
  action: 'fetch-subtitles' | 'optimize-direct-play' | 'check-integrity' | 'replace-release';
  label: string;
  description: string;
  primary: boolean;
  available: boolean;
};

export function IssueAutoFixBar({ issueId, onFixed }: { issueId: string; onFixed: () => void }) {
  const [open, setOpen] = useState(false);
  const { data } = useApi<{ fixes: RecommendedFix[]; recentGrabId: string | null }>(open ? `/issues/${issueId}/remediations` : null);
  const [running, setRunning] = useState<string | null>(null);

  const runFix = async (fix: RecommendedFix) => {
    if (fix.action === 'replace-release' && !confirm('Blocklist this release, move the bad file to the recycle bin, and queue a replacement search?')) return;
    setRunning(fix.action);
    try {
      const r = await api<{ summary: string; resolved: boolean }>(`/issues/${issueId}/remediate`, {
        method: 'POST',
        json: { action: fix.action },
      });
      toast(r.summary.replace(/^\[Auto-Fix\]\s*/, ''));
      onFixed();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setRunning(null);
    }
  };

  if (!open) {
    return (
      <button type="button" className="pill pill-white pill-sm" onClick={() => setOpen(true)}>
        Auto-fix tools
      </button>
    );
  }

  return (
    <div className="toolbar" style={{ gap: '0.35rem', flexWrap: 'wrap' }}>
      {!data ? (
        <span className="muted">Loading fixes…</span>
      ) : (
        data.fixes.map((fix) => (
          <button
            key={fix.action}
            type="button"
            title={fix.description}
            className={fix.primary ? 'pill pill-white pill-sm' : 'pill pill-glass pill-sm'}
            disabled={!fix.available || running !== null}
            onClick={() => void runFix(fix)}
          >
            {running === fix.action ? 'Running…' : fix.label}
          </button>
        ))
      )}
      <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(false)}>Close</button>
    </div>
  );
}

// ---------- 5. Prowlarr Live Auto-Sync, Aggregator Presets & Multi-Indexer Search Tester ----------

type ProwlarrSyncRes = {
  enabled: boolean;
  url: string;
  hasApiKey: boolean;
  intervalHours: number;
  removeMissing: boolean;
  lastSyncAt: string | null;
  lastResult: {
    added: number;
    updated: number;
    disabled: number;
    total: number;
    version?: string;
    failingCount?: number;
    healthWarnings?: { code: string; severity: 'error' | 'warning' | 'info'; title: string; detail: string }[];
    error?: string;
  } | null;
};

type JackettSyncRes = {
  enabled: boolean;
  url: string;
  hasApiKey: boolean;
  intervalHours: number;
  removeMissing: boolean;
  lastSyncAt: string | null;
  lastResult: { added: number; updated: number; disabled: number; total: number; error?: string } | null;
};

type TestSearchRes = {
  query: string;
  targetName: string;
  queriedCount: number;
  totalHits: number;
  totalAccepted: number;
  indexers: {
    indexerId: string;
    name: string;
    implementation: string;
    ok: boolean;
    latencyMs: number;
    hitCount: number;
    acceptedCount: number;
    error: string | null;
    topResults: { title: string; sizeBytes?: number; seeders?: number; accepted: boolean; verdict: string; rejections: string[] }[];
  }[];
};

function hostOf(raw?: string | null): string {
  if (!raw) return '';
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

export function IndexerManagersPanel({
  indexers,
  onIndexersChanged,
}: {
  indexers?: { id: string; options?: Record<string, unknown> }[];
  onIndexersChanged?: () => void;
}) {
  const { data: syncData, reload: reloadSync } = useApi<ProwlarrSyncRes>('/indexers/prowlarr/sync');
  const { data: jackettData, reload: reloadJackett } = useApi<JackettSyncRes>('/indexers/jackett/sync');

  const [open, setOpen] = useState<'prowlarr' | 'jackett' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [pUrl, setPUrl] = useState('');
  const [pKey, setPKey] = useState('');
  const [pEnabled, setPEnabled] = useState(true);
  const [pHours, setPHours] = useState(6);
  const [pRemove, setPRemove] = useState(false);

  const [jUrl, setJUrl] = useState('');
  const [jKey, setJKey] = useState('');
  const [jEnabled, setJEnabled] = useState(true);
  const [jHours, setJHours] = useState(6);
  const [jRemove, setJRemove] = useState(false);

  const pConnected = Boolean(syncData?.url);
  const jConnected = Boolean(jackettData?.url);

  const prowlarrCount = (indexers ?? []).filter((i) => i.options?.managedBy === 'prowlarr').length;
  const jackettCount = (indexers ?? []).filter((i) => i.options?.managedBy === 'jackett').length;

  useEffect(() => {
    if (!syncData) return;
    setPUrl(syncData.url || '');
    setPEnabled(syncData.url ? syncData.enabled : true);
    setPHours(syncData.intervalHours || 6);
    setPRemove(syncData.removeMissing);
  }, [syncData]);

  useEffect(() => {
    if (!jackettData) return;
    setJUrl(jackettData.url || '');
    setJEnabled(jackettData.url ? jackettData.enabled : true);
    setJHours(jackettData.intervalHours || 6);
    setJRemove(jackettData.removeMissing);
  }, [jackettData]);

  const connectProwlarr = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy('p-connect');
    try {
      const r = await api<{ added: number; total: number; failingCount?: number }>('/indexers/prowlarr', {
        json: { url: pUrl.trim(), apiKey: pKey.trim() },
      });
      setPKey('');
      setOpen(null);
      toast(`Connected Prowlarr — synced ${r.total} indexer${r.total === 1 ? '' : 's'}${r.added ? ` (${r.added} new)` : ''}.${r.failingCount ? ` (${r.failingCount} failing in Prowlarr)` : ''}`);
      reloadSync();
      onIndexersChanged?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveProwlarrSettings = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy('p-save');
    try {
      await api('/indexers/prowlarr/sync', {
        method: 'PUT',
        json: {
          enabled: pEnabled,
          url: pUrl.trim(),
          ...(pKey.trim() ? { apiKey: pKey.trim() } : {}),
          intervalHours: pHours,
          removeMissing: pRemove,
        },
      });
      setPKey('');
      toast('Saved Prowlarr connection settings.');
      setOpen(null);
      reloadSync();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runProwlarrSync = async () => {
    setBusy('p-run');
    try {
      const r = await api<{ added: number; updated: number; disabled: number; total: number }>('/indexers/prowlarr/sync/run', { method: 'POST', json: {} });
      toast(`Prowlarr synced: ${r.total} indexers (${r.added} added, ${r.updated} updated, ${r.disabled} disabled).`);
      reloadSync();
      onIndexersChanged?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const disconnectProwlarr = async (removeIndexers: boolean) => {
    const msg = removeIndexers
      ? 'Disconnect Prowlarr and remove all indexers synced from it?'
      : 'Disconnect Prowlarr auto-sync? Your existing synced indexers will remain until removed manually.';
    if (!confirm(msg)) return;
    setBusy('p-disconnect');
    try {
      await api(`/indexers/prowlarr/sync?removeIndexers=${removeIndexers ? 'true' : 'false'}`, { method: 'DELETE' });
      setPUrl('');
      setPKey('');
      setOpen(null);
      toast(removeIndexers ? 'Disconnected Prowlarr and removed its synced indexers.' : 'Disconnected Prowlarr.');
      reloadSync();
      onIndexersChanged?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connectJackett = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy('j-connect');
    try {
      const r = await api<{ added: number; total: number }>('/indexers/jackett', {
        json: { url: jUrl.trim(), apiKey: jKey.trim() },
      });
      setJKey('');
      setOpen(null);
      toast(`Connected Jackett — synced ${r.total} tracker${r.total === 1 ? '' : 's'}${r.added ? ` (${r.added} new)` : ''}.`);
      reloadJackett();
      onIndexersChanged?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveJackettSettings = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy('j-save');
    try {
      await api('/indexers/jackett/sync', {
        method: 'PUT',
        json: {
          enabled: jEnabled,
          url: jUrl.trim(),
          ...(jKey.trim() ? { apiKey: jKey.trim() } : {}),
          intervalHours: jHours,
          removeMissing: jRemove,
        },
      });
      setJKey('');
      toast('Saved Jackett connection settings.');
      setOpen(null);
      reloadJackett();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runJackettSync = async () => {
    setBusy('j-run');
    try {
      const r = await api<{ added: number; updated: number; disabled: number; total: number }>('/indexers/jackett/sync/run', { method: 'POST', json: {} });
      toast(`Jackett synced: ${r.total} trackers (${r.added} added, ${r.updated} updated, ${r.disabled} disabled).`);
      reloadJackett();
      onIndexersChanged?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const disconnectJackett = async (removeIndexers: boolean) => {
    const msg = removeIndexers
      ? 'Disconnect Jackett and remove all trackers synced from it?'
      : 'Disconnect Jackett auto-sync? Your existing synced trackers will remain until removed manually.';
    if (!confirm(msg)) return;
    setBusy('j-disconnect');
    try {
      await api(`/indexers/jackett/sync?removeIndexers=${removeIndexers ? 'true' : 'false'}`, { method: 'DELETE' });
      setJUrl('');
      setJKey('');
      setOpen(null);
      toast(removeIndexers ? 'Disconnected Jackett and removed its synced trackers.' : 'Disconnected Jackett.');
      reloadJackett();
      onIndexersChanged?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Panel
      title="Indexer managers"
      lede="Muse 360 connects to Prowlarr or Jackett rather than third-party indexer sites directly. Add your trackers and Usenet indexers there, and Muse 360 syncs them automatically."
    >
      <ul className="rows">
        {/* Prowlarr */}
        <li className={`row${open === 'prowlarr' ? ' row-open' : ''}`}>
          <div className="row-main">
            <span className="row-title">
              Prowlarr
              {pConnected ? (
                syncData?.lastResult?.error ? (
                  <StatusPill tone="bad">Sync error</StatusPill>
                ) : (
                  <StatusPill tone="ok">{syncData?.lastResult?.version ? `v${syncData.lastResult.version}` : 'Connected'}</StatusPill>
                )
              ) : (
                <StatusPill tone="muted">Not connected</StatusPill>
              )}
              {pConnected && syncData?.enabled && (
                <span className="tag" style={{ fontSize: 10 }}>Auto-sync every {syncData.intervalHours}h</span>
              )}
            </span>
            <small className="muted">
              {pConnected
                ? [
                    hostOf(syncData?.url),
                    `${prowlarrCount} synced ${prowlarrCount === 1 ? 'indexer' : 'indexers'}`,
                    syncData?.lastSyncAt ? `synced ${syncData.lastSyncAt.slice(0, 10)}` : null,
                    syncData?.lastResult?.failingCount ? `${syncData.lastResult.failingCount} failing in Prowlarr` : null,
                  ].filter(Boolean).join(' · ')
                : 'Recommended — manages both Torrent and Usenet indexers and brings in H&R ratios, seed times, and daily caps automatically.'}
            </small>
            {syncData?.lastResult?.error && (
              <div className="callout callout-bad" style={{ marginTop: '0.45rem' }}>
                <span className="s-problem">Last sync failed: {syncData.lastResult.error}</span>
              </div>
            )}
            {(syncData?.lastResult?.healthWarnings ?? []).map((w, idx) => (
              <div key={`${w.code}-${idx}`} className={`callout${w.severity === 'error' ? ' callout-bad' : ' callout-warn'}`} style={{ marginTop: '0.45rem' }}>
                <strong>{w.title}</strong> — <small className="muted">{w.detail}</small>
              </div>
            ))}
          </div>
          <div className="row-actions">
            {pConnected ? (
              <>
                <button type="button" className="pill pill-white pill-sm" disabled={busy !== null} onClick={() => void runProwlarrSync()}>
                  {busy === 'p-run' ? 'Syncing…' : 'Sync now'}
                </button>
                <button
                  type="button"
                  className="pill pill-glass pill-sm"
                  aria-expanded={open === 'prowlarr'}
                  onClick={() => setOpen(open === 'prowlarr' ? null : 'prowlarr')}
                >
                  {open === 'prowlarr' ? 'Close' : 'Settings'}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="pill pill-white pill-sm"
                aria-expanded={open === 'prowlarr'}
                onClick={() => setOpen(open === 'prowlarr' ? null : 'prowlarr')}
              >
                {open === 'prowlarr' ? 'Cancel' : 'Connect Prowlarr'}
              </button>
            )}
          </div>
          {open === 'prowlarr' && (
            <div className="row-detail">
              {!pConnected ? (
                <form onSubmit={(e) => void connectProwlarr(e)} style={{ display: 'grid', gap: '0.65rem' }}>
                  <div className="inline-form" style={{ flexWrap: 'wrap' }}>
                    <label className="select-label grow">
                      <span>Prowlarr address</span>
                      <input type="url" placeholder="http://192.168.1.10:9696" value={pUrl} onChange={(e) => setPUrl(e.target.value)} required />
                    </label>
                    <label className="select-label grow">
                      <span>Prowlarr API key</span>
                      <input type="password" placeholder="Settings → General in Prowlarr" value={pKey} onChange={(e) => setPKey(e.target.value)} required />
                    </label>
                  </div>
                  <div className="toolbar" style={{ gap: '0.4rem' }}>
                    <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                      {busy === 'p-connect' ? 'Connecting…' : 'Connect & sync Prowlarr'}
                    </button>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                  </div>
                </form>
              ) : (
                <form onSubmit={(e) => void saveProwlarrSettings(e)} style={{ display: 'grid', gap: '0.65rem' }}>
                  <div className="inline-form" style={{ flexWrap: 'wrap' }}>
                    <label className="select-label grow">
                      <span>Prowlarr address</span>
                      <input type="url" placeholder="http://prowlarr:9696" value={pUrl} onChange={(e) => setPUrl(e.target.value)} required />
                    </label>
                    <label className="select-label">
                      <span>Prowlarr API key {syncData?.hasApiKey ? '(saved)' : ''}</span>
                      <input type="password" placeholder={syncData?.hasApiKey ? 'Leave blank to keep saved key' : 'Paste Prowlarr key'} value={pKey} onChange={(e) => setPKey(e.target.value)} />
                    </label>
                    <label className="select-label">
                      <span>Sync every (hrs)</span>
                      <input type="number" min={1} max={168} value={pHours} onChange={(e) => setPHours(Number(e.target.value) || 6)} style={{ width: '5rem' }} />
                    </label>
                  </div>
                  <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
                    <span>Keep indexers synced automatically on a schedule</span>
                    <input type="checkbox" checked={pEnabled} onChange={(e) => setPEnabled(e.target.checked)} />
                  </label>
                  <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
                    <span>Disable indexers removed from Prowlarr</span>
                    <input type="checkbox" checked={pRemove} onChange={(e) => setPRemove(e.target.checked)} />
                  </label>
                  <div className="toolbar" style={{ gap: '0.4rem', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                        {busy === 'p-save' ? 'Saving…' : 'Save settings'}
                      </button>
                      <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectProwlarr(false)}>
                        Disconnect
                      </button>
                      {prowlarrCount > 0 && (
                        <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectProwlarr(true)}>
                          Disconnect &amp; remove {prowlarrCount} synced
                        </button>
                      )}
                    </div>
                  </div>
                </form>
              )}
            </div>
          )}
        </li>

        {/* Jackett */}
        <li className={`row${open === 'jackett' ? ' row-open' : ''}`}>
          <div className="row-main">
            <span className="row-title">
              Jackett
              {jConnected ? (
                jackettData?.lastResult?.error ? (
                  <StatusPill tone="bad">Sync error</StatusPill>
                ) : (
                  <StatusPill tone="ok">Connected</StatusPill>
                )
              ) : (
                <StatusPill tone="muted">Not connected</StatusPill>
              )}
              {jConnected && jackettData?.enabled && (
                <span className="tag" style={{ fontSize: 10 }}>Auto-sync every {jackettData.intervalHours}h</span>
              )}
            </span>
            <small className="muted">
              {jConnected
                ? [
                    hostOf(jackettData?.url),
                    `${jackettCount} synced ${jackettCount === 1 ? 'tracker' : 'trackers'}`,
                    jackettData?.lastSyncAt ? `synced ${jackettData.lastSyncAt.slice(0, 10)}` : null,
                  ].filter(Boolean).join(' · ')
                : 'Connects each configured Jackett tracker individually (never the slow /all aggregate feed).'}
            </small>
            {jackettData?.lastResult?.error && (
              <div className="callout callout-bad" style={{ marginTop: '0.45rem' }}>
                <span className="s-problem">Last sync failed: {jackettData.lastResult.error}</span>
              </div>
            )}
          </div>
          <div className="row-actions">
            {jConnected ? (
              <>
                <button type="button" className="pill pill-white pill-sm" disabled={busy !== null} onClick={() => void runJackettSync()}>
                  {busy === 'j-run' ? 'Syncing…' : 'Sync now'}
                </button>
                <button
                  type="button"
                  className="pill pill-glass pill-sm"
                  aria-expanded={open === 'jackett'}
                  onClick={() => setOpen(open === 'jackett' ? null : 'jackett')}
                >
                  {open === 'jackett' ? 'Close' : 'Settings'}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="pill pill-glass pill-sm"
                aria-expanded={open === 'jackett'}
                onClick={() => setOpen(open === 'jackett' ? null : 'jackett')}
              >
                {open === 'jackett' ? 'Cancel' : 'Connect Jackett'}
              </button>
            )}
          </div>
          {open === 'jackett' && (
            <div className="row-detail">
              {!jConnected ? (
                <form onSubmit={(e) => void connectJackett(e)} style={{ display: 'grid', gap: '0.65rem' }}>
                  <div className="inline-form" style={{ flexWrap: 'wrap' }}>
                    <label className="select-label grow">
                      <span>Jackett address</span>
                      <input type="url" placeholder="http://192.168.1.10:9117" value={jUrl} onChange={(e) => setJUrl(e.target.value)} required />
                    </label>
                    <label className="select-label grow">
                      <span>Jackett API key</span>
                      <input type="password" placeholder="Top-right of Jackett dashboard" value={jKey} onChange={(e) => setJKey(e.target.value)} required />
                    </label>
                  </div>
                  <div className="toolbar" style={{ gap: '0.4rem' }}>
                    <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                      {busy === 'j-connect' ? 'Connecting…' : 'Connect & sync Jackett'}
                    </button>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                  </div>
                </form>
              ) : (
                <form onSubmit={(e) => void saveJackettSettings(e)} style={{ display: 'grid', gap: '0.65rem' }}>
                  <div className="inline-form" style={{ flexWrap: 'wrap' }}>
                    <label className="select-label grow">
                      <span>Jackett address</span>
                      <input type="url" placeholder="http://jackett:9117" value={jUrl} onChange={(e) => setJUrl(e.target.value)} required />
                    </label>
                    <label className="select-label">
                      <span>Jackett API key {jackettData?.hasApiKey ? '(saved)' : ''}</span>
                      <input type="password" placeholder={jackettData?.hasApiKey ? 'Leave blank to keep saved key' : 'Paste Jackett key'} value={jKey} onChange={(e) => setJKey(e.target.value)} />
                    </label>
                    <label className="select-label">
                      <span>Sync every (hrs)</span>
                      <input type="number" min={1} max={168} value={jHours} onChange={(e) => setJHours(Number(e.target.value) || 6)} style={{ width: '5rem' }} />
                    </label>
                  </div>
                  <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
                    <span>Keep trackers synced automatically on a schedule</span>
                    <input type="checkbox" checked={jEnabled} onChange={(e) => setJEnabled(e.target.checked)} />
                  </label>
                  <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
                    <span>Disable trackers removed from Jackett</span>
                    <input type="checkbox" checked={jRemove} onChange={(e) => setJRemove(e.target.checked)} />
                  </label>
                  <div className="toolbar" style={{ gap: '0.4rem', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                        {busy === 'j-save' ? 'Saving…' : 'Save settings'}
                      </button>
                      <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectJackett(false)}>
                        Disconnect
                      </button>
                      {jackettCount > 0 && (
                        <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectJackett(true)}>
                          Disconnect &amp; remove {jackettCount} synced
                        </button>
                      )}
                    </div>
                  </div>
                </form>
              )}
            </div>
          )}
        </li>
      </ul>
    </Panel>
  );
}

export function IndexerDiagnosticSearchPanel() {
  const { data: targets } = useApi<{ id: string; name: string; isDefault: boolean }[]>('/quality/targets');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchKind, setSearchKind] = useState<'movie' | 'series' | 'music'>('movie');
  const [targetId, setTargetId] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchRes, setSearchRes] = useState<TestSearchRes | null>(null);

  const runDiagnosticSearch = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    try {
      const r = await api<TestSearchRes>('/indexers/test-search', {
        method: 'POST',
        json: {
          query: searchQuery.trim(),
          kind: searchKind,
          ...(targetId ? { targetId } : {}),
        },
      });
      setSearchRes(r);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSearching(false);
    }
  };

  return (
    <Panel
      title="Multi-indexer diagnostic search"
      lede="Test a search query across your synced indexers to compare latency, hit counts, and Quality Target accept/reject decisions."
    >
      <form onSubmit={(e) => void runDiagnosticSearch(e)} className="inline-form" style={{ flexWrap: 'wrap', marginBottom: '0.65rem' }}>
        <input
          type="text"
          className="grow"
          aria-label="Diagnostic search query"
          placeholder="e.g. Dune Part Two 2024 or Severance S02E01"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        <select aria-label="Media kind" value={searchKind} onChange={(e) => setSearchKind(e.target.value as 'movie' | 'series' | 'music')}>
          <option value="movie">Movies</option>
          <option value="series">TV shows</option>
          <option value="music">Music</option>
        </select>
        {targets && targets.length > 0 && (
          <select aria-label="Quality Target" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">Default Quality Target</option>
            {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
        <button type="submit" className="pill pill-white pill-sm" disabled={searching || !searchQuery.trim()}>
          {searching ? 'Querying…' : 'Test search'}
        </button>
      </form>

      {searchRes && (
        <div style={{ display: 'grid', gap: '0.55rem' }}>
          <small className="muted">
            Queried {searchRes.queriedCount} indexer(s) against <strong>{searchRes.targetName}</strong> · {searchRes.totalHits} raw hit(s) · {searchRes.totalAccepted} accepted
          </small>
          <ul className="rows">
            {searchRes.indexers.map((idx) => (
              <li key={idx.indexerId} className="row row-wrap">
                <div className="row-main">
                  <span className="row-title">
                    {idx.name}{' '}
                    <StatusPill tone={idx.ok ? 'ok' : 'bad'}>{idx.ok ? `${idx.latencyMs}ms · ${idx.acceptedCount}/${idx.hitCount} accepted` : idx.error ?? 'Failed'}</StatusPill>
                  </span>
                  {idx.topResults.slice(0, 3).map((r, rIdx) => (
                    <small key={`${r.title}-${rIdx}`} className={r.accepted ? 's-available row-sub' : 'muted row-sub'}>
                      {r.accepted ? '✓' : '✕'} {r.title}{r.seeders !== undefined ? ` (${r.seeders} seeds)` : ''} — {r.verdict}
                    </small>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
