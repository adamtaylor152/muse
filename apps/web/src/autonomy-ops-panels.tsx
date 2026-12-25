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
import { Advanced, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from './settings-primitives.tsx';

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
  const { data, error, reload } = useApi<HunterStatusRes>('/hunter/status', ['activity']);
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
      toast('Saved the missing titles search.');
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
        toast(r.skippedReason ? `Search not started: ${r.skippedReason}` : `Started searches for ${r.missing.length} missing titles and ${r.upgrades.length} upgrades.`);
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
      toast(`${r.cleared} recently searched titles can be searched again.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Missing titles search"
      lede="Searches again for a few missing titles and upgrades at a time, and waits while people are streaming remotely or the indexers' daily limit is nearly used."
      badge={data ? (
        <StatusPill tone={data.guards.blocked ? 'warn' : data.config.enabled ? 'ok' : 'muted'}>
          {data.guards.blocked ? 'Waiting' : data.config.enabled ? 'On' : 'Off'}
        </StatusPill>
      ) : undefined}
    >
      {!data || !activeCfg ? (
        error ? <LoadError what="the missing titles search" error={error} retry={reload} /> : <p className="muted">Loading…</p>
      ) : (
        <>
          {data.guards.blocked && data.guards.reason && <p className="settings-note">Waiting: {data.guards.reason}</p>}
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>Missing titles</dt><dd>{data.backlog.totalMissing}</dd></div>
            <div className="kpi-card"><dt>Time to get through them</dt><dd>{data.backlog.estimatedDaysToClear > 0 ? `About ${data.backlog.estimatedDaysToClear} days` : 'Done'}</dd></div>
            <div className="kpi-card"><dt>Searched recently</dt><dd>{data.backlog.inCooldown}</dd></div>
            <div className="kpi-card"><dt>Indexer use limit</dt><dd>{data.guards.maxBudgetPct}%</dd></div>
          </dl>

          <form onSubmit={(e) => void saveConfig(e)} className="settings-stack">
            <div className="settings-list">
              <SettingSwitch
                label="Search for missing titles automatically"
                checked={activeCfg.enabled}
                onChange={(on) => setCfg({ ...activeCfg, enabled: on })}
              />
              <SettingRow
                label="Search every"
                hint="The wait between one round of searches and the next."
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={15} max={1440} value={activeCfg.intervalMinutes} onChange={(e) => setCfg({ ...activeCfg, intervalMinutes: Number(e.target.value) || 60 })} />
                    <span>minutes</span>
                  </span>
                )}
              />
              <SettingRow
                label="Search first"
                hint="Which missing titles go to the front of the line."
                control={(ids) => (
                  <select {...ids} value={activeCfg.priority} onChange={(e) => setCfg({ ...activeCfg, priority: e.target.value as HunterConfig['priority'] })}>
                    <option value="newest-first">Newest titles</option>
                    <option value="oldest-missing">Titles missing the longest</option>
                    <option value="most-requested">Most requested titles</option>
                    <option value="near-complete">Seasons that are nearly complete</option>
                  </select>
                )}
              />
              <SettingRow
                label="Missing titles each round"
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={0} max={25} value={activeCfg.missingPerRun} onChange={(e) => setCfg({ ...activeCfg, missingPerRun: Number(e.target.value) || 0 })} />
                    <span>titles</span>
                  </span>
                )}
              />
              <SettingRow
                label="Upgrades each round"
                hint="Titles you have that could be replaced with a better copy."
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={0} max={25} value={activeCfg.upgradesPerRun} onChange={(e) => setCfg({ ...activeCfg, upgradesPerRun: Number(e.target.value) || 0 })} />
                    <span>titles</span>
                  </span>
                )}
              />
              <SettingSwitch
                label="Wait during remote streams"
                hint="Holds off while someone away from home is watching, on Muse 360 or on a connected server."
                checked={activeCfg.pauseOnRemoteStreams}
                onChange={(on) => setCfg({ ...activeCfg, pauseOnRemoteStreams: on })}
              />
            </div>
            <Advanced>
              <SettingRow
                label="Search the same title again after"
                hint="A title that was searched and not found is left alone for this long."
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={1} max={365} value={activeCfg.recheckDays} onChange={(e) => setCfg({ ...activeCfg, recheckDays: Number(e.target.value) || 14 })} />
                    <span>days</span>
                  </span>
                )}
              />
              <SettingRow
                label="Indexer use limit"
                hint="Searching waits once this much of the indexers' daily limit has been used."
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={10} max={100} value={activeCfg.maxIndexerBudgetPct} onChange={(e) => setCfg({ ...activeCfg, maxIndexerBudgetPct: Number(e.target.value) || 75 })} />
                    <span>%</span>
                  </span>
                )}
              />
            </Advanced>
            <div className="settings-actions">
              <button type="submit" className="pill pill-white" disabled={busy}>Save changes</button>
              <button type="button" className="pill pill-glass" disabled={busy} onClick={() => void runCycle(true)}>Preview next round</button>
              <button type="button" className="pill pill-glass" disabled={busy} onClick={() => void runCycle(false)}>Search now</button>
              <button type="button" className="pill pill-glass" disabled={busy} onClick={() => void resetCooldowns()}>Allow searching all again</button>
            </div>
          </form>

          {preview && (
            <div className="callout">
              <strong>Next round: {preview.missing.length} missing, {preview.upgrades.length} upgrades</strong>
              {preview.skippedReason && <p className="s-wanted">{preview.skippedReason}</p>}
              {preview.missing.length + preview.upgrades.length === 0 ? (
                <p className="muted">Nothing to search for right now: every title is either complete or was searched recently.</p>
              ) : (
                <ul className="rows">
                  {[...preview.missing, ...preview.upgrades].map((c) => (
                    <li key={`${c.huntKind}-${c.workId}`} className="row">
                      <div className="row-main">
                        <Link to="/work/$id" params={{ id: c.workId }} className="row-title">{c.title}{c.year ? ` (${c.year})` : ''}</Link>
                        <small className="muted">{c.reason}</small>
                      </div>
                      <StatusPill tone={c.huntKind === 'missing' ? 'warn' : 'info'}>{c.huntKind === 'missing' ? 'Missing' : 'Upgrade'}</StatusPill>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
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
  const { data, error, reload } = useApi<Companion4kOverview>('/companion-4k/overview', ['activity']);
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
      toast('Saved the 1080p copy settings.');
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
      toast(`Searching for a 1080p copy of ${title}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pruneOne = async (workId: string, title: string) => {
    if (!confirm(`Remove the 1080p copy of ${title}? Its file goes to the recycle bin and the 4K copy stays.`)) return;
    setBusy(true);
    try {
      const r = await api<{ removedFiles: number; recycledBytes: number }>(`/companion-4k/works/${workId}/prune`, { method: 'POST', json: {} });
      toast(`Removed the 1080p copy of ${title} (${bytes(r.recycledBytes)}).`);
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
      toast(r.error ? r.error : `Added ${r.added.length} 1080p copies and removed ${r.pruned.length}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Keep a 1080p copy of 4K titles"
      lede="Adds a 1080p copy beside a 4K title that keeps being converted for people watching remotely, so they can play it as it is."
      badge={data ? (
        <StatusPill tone={data.summary.remoteTranscodeHotspots > 0 ? 'warn' : 'ok'}>
          {data.summary.remoteTranscodeHotspots > 0 ? `${data.summary.remoteTranscodeHotspots} need a copy` : 'None need a copy'}
        </StatusPill>
      ) : undefined}
    >
      {!data || !activeCfg ? (
        error ? <LoadError what="your 4K titles" error={error} retry={reload} /> : <p className="muted">Loading…</p>
      ) : (
        <>
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>4K titles</dt><dd>{data.summary.total4kWorks}</dd></div>
            <div className="kpi-card"><dt>With a 1080p copy</dt><dd>{data.summary.withCompanion}</dd></div>
            <div className="kpi-card"><dt>Often converted for remote viewers</dt><dd>{data.summary.remoteTranscodeHotspots}</dd></div>
            <div className="kpi-card"><dt>Copies added automatically</dt><dd>{data.summary.autoManagedCount}</dd></div>
          </dl>

          <form onSubmit={(e) => void saveConfig(e)} className="settings-stack">
            <div className="settings-list">
              <SettingSwitch
                label="Add 1080p copies automatically"
                checked={activeCfg.enabled}
                onChange={(on) => setCfg({ ...activeCfg, enabled: on })}
              />
              <SettingRow
                label="Quality target for the copy"
                hint="The quality target used to find and grade the 1080p copy."
                control={(ids) => (
                  <select
                    {...ids}
                    value={activeCfg.companionTargetId ?? data.resolvedTargetId ?? ''}
                    onChange={(e) => setCfg({ ...activeCfg, companionTargetId: e.target.value || null })}
                  >
                    <option value="">Choose for me</option>
                    {data.videoTargets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                )}
              />
              <SettingRow
                label="Add a copy after"
                hint="How many times a 4K title was converted for a remote viewer in the last 90 days; 0 turns this off."
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={0} max={50} value={activeCfg.transcodeThreshold} onChange={(e) => setCfg({ ...activeCfg, transcodeThreshold: Number(e.target.value) || 0 })} />
                    <span>conversions</span>
                  </span>
                )}
              />
              <SettingRow
                label="Remove a copy nobody has played for"
                hint="Only the 1080p copy is removed; 0 keeps every copy."
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={0} max={365} value={activeCfg.pruneIdleDays} onChange={(e) => setCfg({ ...activeCfg, pruneIdleDays: Number(e.target.value) || 0 })} />
                    <span>days</span>
                  </span>
                )}
              />
            </div>
            <Advanced>
              <SettingRow
                label="Always keep a copy of titles tagged"
                hint="Titles with this tag get a 1080p copy however they are watched, and it is never removed automatically."
                control={(ids) => <input {...ids} type="text" value={activeCfg.autoTag} onChange={(e) => setCfg({ ...activeCfg, autoTag: e.target.value })} />}
              />
            </Advanced>
            <div className="settings-actions">
              <button type="submit" className="pill pill-white" disabled={busy}>Save changes</button>
              <button type="button" className="pill pill-glass" disabled={busy} onClick={() => void runSync()}>Check now</button>
            </div>
          </form>

          {data.hotspots.length > 0 && (
            <>
              <h4 className="settings-subhead">4K titles without a 1080p copy</h4>
              <ul className="rows">
                {data.hotspots.slice(0, 10).map((h) => (
                  <li key={h.workId} className="row">
                    <div className="row-main">
                      <Link to="/work/$id" params={{ id: h.workId }} className="row-title">{h.title}{h.year ? ` (${h.year})` : ''}</Link>
                      <small className="muted">
                        {bytes(h.sizeBytes)} · {h.remoteTranscodes > 0 ? `Converted for remote viewers ${h.remoteTranscodes} times` : 'Not converted for remote viewers yet'}
                      </small>
                    </div>
                    <div className="row-actions">
                      <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void enableOne(h.workId, h.title)}>
                        Get a 1080p copy
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}

          {data.managedCompanions.length > 0 && (
            <>
              <h4 className="settings-subhead">Titles with a 1080p copy ({data.managedCompanions.length})</h4>
              <ul className="rows">
                {data.managedCompanions.slice(0, 10).map((m) => (
                  <li key={m.workId} className="row">
                    <div className="row-main">
                      <Link to="/work/$id" params={{ id: m.workId }} className="row-title">{m.title}{m.year ? ` (${m.year})` : ''}</Link>
                      <small className="muted">
                        {m.hasCompanionFile ? `1080p copy on disk (${bytes(m.companionBytes)})` : 'Searching for a 1080p copy'}
                        {m.managedReason ? ` · ${m.managedReason}` : ''}
                      </small>
                    </div>
                    <div className="row-actions">
                      <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy} onClick={() => void pruneOne(m.workId, m.title)}>
                        Remove 1080p copy
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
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
  const { data, error, reload } = useApi<NewsletterConfigRes>('/newsletter/config');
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
    if (!confirm('Send the newsletter now to every channel subscribed to the media digest?')) return;
    setBusy(true);
    try {
      const r = await api<{ sent: number; itemCount: number; skippedReason?: string }>('/newsletter/send', { method: 'POST', json: { force: true } });
      toast(r.sent > 0 ? `Sent the newsletter (${r.itemCount} titles) to ${r.sent} channels.` : r.skippedReason ?? 'The newsletter was not sent.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Newsletter"
      lede="Goes to every notification channel subscribed to the media digest, as an email with posters or a short message on chat channels."
      badge={data ? <StatusPill tone={data.config.enabled ? 'ok' : 'muted'}>{data.config.enabled ? 'On' : 'Off'}</StatusPill> : undefined}
    >
      {!data || !activeCfg ? (
        error ? <LoadError what="the newsletter settings" error={error} retry={reload} /> : <p className="muted">Loading…</p>
      ) : (
        <>
          <form onSubmit={(e) => void saveConfig(e)} className="settings-stack">
            <div className="settings-list">
              <SettingSwitch
                label="Send on a schedule"
                checked={activeCfg.enabled}
                onChange={(on) => setCfg({ ...activeCfg, enabled: on })}
              />
              <SettingRow
                label="Send every"
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={1} max={30} value={activeCfg.frequencyDays} onChange={(e) => setCfg({ ...activeCfg, frequencyDays: Number(e.target.value) || 7 })} />
                    <span>days</span>
                  </span>
                )}
              />
              <SettingRow
                label="Cover titles added in the last"
                control={(ids) => (
                  <span className="with-unit">
                    <input {...ids} type="number" min={1} max={30} value={activeCfg.lookbackDays} onChange={(e) => setCfg({ ...activeCfg, lookbackDays: Number(e.target.value) || 7 })} />
                    <span>days</span>
                  </span>
                )}
              />
              <SettingRow
                label="Heading"
                hint="Shown at the top of every newsletter."
                control={(ids) => <input {...ids} type="text" value={activeCfg.title} onChange={(e) => setCfg({ ...activeCfg, title: e.target.value })} />}
              />
              <SettingRow
                label="Accent colour"
                control={(ids) => <input {...ids} type="color" value={activeCfg.accentColor} onChange={(e) => setCfg({ ...activeCfg, accentColor: e.target.value })} />}
              />
            </div>
            <h4 className="settings-subhead">What goes in</h4>
            <div className="settings-list">
              <SettingSwitch label="Movies" checked={activeCfg.includeMovies} onChange={(on) => setCfg({ ...activeCfg, includeMovies: on })} />
              <SettingSwitch label="TV shows" checked={activeCfg.includeShows} onChange={(on) => setCfg({ ...activeCfg, includeShows: on })} />
              <SettingSwitch label="Music" checked={activeCfg.includeMusic} onChange={(on) => setCfg({ ...activeCfg, includeMusic: on })} />
              <SettingSwitch
                label="Titles leaving soon"
                hint="Lists what is about to be removed from the library."
                checked={activeCfg.includeLeavingSoon}
                onChange={(on) => setCfg({ ...activeCfg, includeLeavingSoon: on })}
              />
              <SettingSwitch
                label="Follow each person's rating limit"
                hint="Leaves out titles rated above what the person receiving it is allowed to watch."
                checked={activeCfg.respectRatingCaps}
                onChange={(on) => setCfg({ ...activeCfg, respectRatingCaps: on })}
              />
            </div>
            <div className="settings-actions">
              <button type="submit" className="pill pill-white" disabled={busy}>Save changes</button>
              <button type="button" className="pill pill-glass" disabled={busy} onClick={() => void sendNow()}>Send now</button>
            </div>
          </form>

          <h4 className="settings-subhead">Preview</h4>
          <div className="settings-list">
            <SettingRow
              label="Preview for"
              hint="Shows the newsletter as someone with this rating limit would get it."
              control={(ids) => (
                <>
                  <select {...ids} value={previewCap} onChange={(e) => setPreviewCap(e.target.value)}>
                    <option value="">Everyone (all ratings)</option>
                    <option value="PG-13">PG-13 and under</option>
                    <option value="PG">PG and under</option>
                    <option value="G">G only</option>
                  </select>
                  <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void loadPreview()}>Show preview</button>
                </>
              )}
            />
          </div>

          {preview && (
            <div className="callout">
              <strong>{preview.subject} ({preview.itemCount} titles)</strong>
              <iframe title="Newsletter preview" sandbox="" srcDoc={preview.html} width="100%" height={420} frameBorder={0} />
              <div className="settings-actions">
                <button type="button" className="pill pill-glass" onClick={() => setPreview(null)}>Close preview</button>
              </div>
            </div>
          )}

          {data.history.length > 0 && (
            <>
              <h4 className="settings-subhead">Recently sent</h4>
              <ul className="rows">
                {data.history.slice(0, 5).map((h) => (
                  <li key={h.id} className="row">
                    <div className="row-main">
                      <span className="row-title">{h.subject}</span>
                      <small className="muted">{h.sentAt.slice(0, 16).replace('T', ' ')} · {h.recipientCount} channels · {h.itemCount} titles{h.detail ? ` · ${h.detail}` : ''}</small>
                    </div>
                    <StatusPill tone={h.status === 'sent' ? 'ok' : h.status === 'skipped' ? 'muted' : 'warn'}>{h.status === 'sent' ? 'Sent' : h.status === 'skipped' ? 'Skipped' : h.status}</StatusPill>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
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
  const { data: syncData, error: syncError, reload: reloadSync } = useApi<ProwlarrSyncRes>('/indexers/prowlarr/sync');
  const { data: jackettData, error: jackettError, reload: reloadJackett } = useApi<JackettSyncRes>('/indexers/jackett/sync');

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
      toast(`Connected Prowlarr and synced ${r.total} indexer${r.total === 1 ? '' : 's'}${r.added ? ` (${r.added} new)` : ''}.${r.failingCount ? ` ${r.failingCount} are failing in Prowlarr.` : ''}`);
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
      toast('Saved the Prowlarr settings.');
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
      : 'Disconnect Prowlarr? The indexers already synced from it stay until you remove them.';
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
      toast(`Connected Jackett and synced ${r.total} tracker${r.total === 1 ? '' : 's'}${r.added ? ` (${r.added} new)` : ''}.`);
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
      toast('Saved the Jackett settings.');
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
      : 'Disconnect Jackett? The trackers already synced from it stay until you remove them.';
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
      lede="Muse 360 reads your indexers from Prowlarr or Jackett, so add them there and they are copied here."
    >
      {syncError && <LoadError what="the Prowlarr connection" error={syncError} retry={reloadSync} />}
      {jackettError && <LoadError what="the Jackett connection" error={jackettError} retry={reloadJackett} />}
      <ul className="rows">
        <li className={`row${open === 'prowlarr' ? ' row-open' : ''}`}>
          <div className="row-main">
            <span className="row-title">
              Prowlarr
              {pConnected ? (
                syncData?.lastResult?.error ? (
                  <StatusPill tone="bad">Sync failed</StatusPill>
                ) : (
                  <StatusPill tone="ok">Connected</StatusPill>
                )
              ) : (
                <StatusPill tone="muted">Not connected</StatusPill>
              )}
            </span>
            <small className="muted">
              {pConnected
                ? [
                    hostOf(syncData?.url),
                    syncData?.lastResult?.version ? `version ${syncData.lastResult.version}` : null,
                    syncData?.lastResult?.failingCount ? `${syncData.lastResult.failingCount} failing in Prowlarr` : null,
                    `${prowlarrCount} ${prowlarrCount === 1 ? 'indexer' : 'indexers'} synced`,
                    syncData?.enabled ? `syncs every ${syncData.intervalHours} hours` : 'scheduled sync is off',
                    syncData?.lastSyncAt ? `last synced ${syncData.lastSyncAt.slice(0, 10)}` : null,
                  ].filter(Boolean).join(' · ')
                : 'Recommended: it handles both torrent and Usenet indexers, and brings their seeding rules and daily limits with them.'}
            </small>
            {syncData?.lastResult?.error && (
              <div className="callout callout-bad" role="alert">
                <span>The last sync failed: {syncData.lastResult.error}</span>
              </div>
            )}
            {(syncData?.lastResult?.healthWarnings ?? []).map((w, idx) => (
              <div key={`${w.code}-${idx}`} className={`callout${w.severity === 'error' ? ' callout-bad' : ' callout-warn'}`}>
                <strong>{w.title}</strong>
                <small className="muted">{w.detail}</small>
              </div>
            ))}
          </div>
          <div className="row-actions">
            {pConnected && (
              <button type="button" className="pill pill-glass pill-sm" disabled={busy !== null} onClick={() => void runProwlarrSync()}>
                {busy === 'p-run' ? 'Syncing…' : 'Sync now'}
              </button>
            )}
            <button
              type="button"
              className={`pill pill-sm ${!pConnected && !jConnected && open === null ? 'pill-white' : 'pill-glass'}`}
              aria-expanded={open === 'prowlarr'}
              onClick={() => setOpen(open === 'prowlarr' ? null : 'prowlarr')}
            >
              {pConnected ? (open === 'prowlarr' ? 'Close' : 'Settings') : open === 'prowlarr' ? 'Cancel' : 'Connect Prowlarr'}
            </button>
          </div>
          {open === 'prowlarr' && (
            <div className="row-detail">
              {!pConnected ? (
                <form onSubmit={(e) => void connectProwlarr(e)} className="settings-stack">
                  <div className="settings-list">
                    <SettingRow
                      label="Prowlarr address"
                      control={(ids) => <input {...ids} type="url" className="input-mono" placeholder="http://192.168.1.10:9696" value={pUrl} onChange={(e) => setPUrl(e.target.value)} required />}
                    />
                    <SettingRow
                      label="Prowlarr API key"
                      hint="In Prowlarr, under Settings then General."
                      control={(ids) => <input {...ids} type="password" autoComplete="off" value={pKey} onChange={(e) => setPKey(e.target.value)} required />}
                    />
                  </div>
                  <div className="settings-actions">
                    <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                      {busy === 'p-connect' ? 'Connecting…' : 'Connect and sync'}
                    </button>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                  </div>
                </form>
              ) : (
                <form onSubmit={(e) => void saveProwlarrSettings(e)} className="settings-stack">
                  <div className="settings-list">
                    <SettingRow
                      label="Prowlarr address"
                      control={(ids) => <input {...ids} type="url" className="input-mono" placeholder="http://192.168.1.10:9696" value={pUrl} onChange={(e) => setPUrl(e.target.value)} required />}
                    />
                    <SettingRow
                      label="Prowlarr API key"
                      hint={syncData?.hasApiKey ? 'Leave empty to keep the saved key.' : 'In Prowlarr, under Settings then General.'}
                      state={syncData?.hasApiKey ? 'Saved' : 'Not set'}
                      control={(ids) => <input {...ids} type="password" autoComplete="off" value={pKey} onChange={(e) => setPKey(e.target.value)} />}
                    />
                    <SettingSwitch
                      label="Sync on a schedule"
                      hint="Keeps the indexers here matching the ones in Prowlarr."
                      checked={pEnabled}
                      onChange={setPEnabled}
                    />
                    <SettingRow
                      label="Sync every"
                      control={(ids) => (
                        <span className="with-unit">
                          <input {...ids} type="number" min={1} max={168} value={pHours} onChange={(e) => setPHours(Number(e.target.value) || 6)} />
                          <span>hours</span>
                        </span>
                      )}
                    />
                    <SettingSwitch
                      label="Turn off indexers removed from Prowlarr"
                      checked={pRemove}
                      onChange={setPRemove}
                    />
                  </div>
                  <div className="settings-actions">
                    <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                      {busy === 'p-save' ? 'Saving…' : 'Save changes'}
                    </button>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                    <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectProwlarr(false)}>
                      Disconnect
                    </button>
                    {prowlarrCount > 0 && (
                      <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectProwlarr(true)}>
                        Disconnect and remove {prowlarrCount} {prowlarrCount === 1 ? 'indexer' : 'indexers'}
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>
          )}
        </li>
        <li className={`row${open === 'jackett' ? ' row-open' : ''}`}>
          <div className="row-main">
            <span className="row-title">
              Jackett
              {jConnected ? (
                jackettData?.lastResult?.error ? (
                  <StatusPill tone="bad">Sync failed</StatusPill>
                ) : (
                  <StatusPill tone="ok">Connected</StatusPill>
                )
              ) : (
                <StatusPill tone="muted">Not connected</StatusPill>
              )}
            </span>
            <small className="muted">
              {jConnected
                ? [
                    hostOf(jackettData?.url),
                    `${jackettCount} ${jackettCount === 1 ? 'tracker' : 'trackers'} synced`,
                    jackettData?.enabled ? `syncs every ${jackettData.intervalHours} hours` : 'scheduled sync is off',
                    jackettData?.lastSyncAt ? `last synced ${jackettData.lastSyncAt.slice(0, 10)}` : null,
                  ].filter(Boolean).join(' · ')
                : 'Adds each tracker you have set up in Jackett as its own indexer.'}
            </small>
            {jackettData?.lastResult?.error && (
              <div className="callout callout-bad" role="alert">
                <span>The last sync failed: {jackettData.lastResult.error}</span>
              </div>
            )}
          </div>
          <div className="row-actions">
            {jConnected && (
              <button type="button" className="pill pill-glass pill-sm" disabled={busy !== null} onClick={() => void runJackettSync()}>
                {busy === 'j-run' ? 'Syncing…' : 'Sync now'}
              </button>
            )}
            <button
              type="button"
              className="pill pill-glass pill-sm"
              aria-expanded={open === 'jackett'}
              onClick={() => setOpen(open === 'jackett' ? null : 'jackett')}
            >
              {jConnected ? (open === 'jackett' ? 'Close' : 'Settings') : open === 'jackett' ? 'Cancel' : 'Connect Jackett'}
            </button>
          </div>
          {open === 'jackett' && (
            <div className="row-detail">
              {!jConnected ? (
                <form onSubmit={(e) => void connectJackett(e)} className="settings-stack">
                  <div className="settings-list">
                    <SettingRow
                      label="Jackett address"
                      control={(ids) => <input {...ids} type="url" className="input-mono" placeholder="http://192.168.1.10:9117" value={jUrl} onChange={(e) => setJUrl(e.target.value)} required />}
                    />
                    <SettingRow
                      label="Jackett API key"
                      hint="At the top right of the Jackett dashboard."
                      control={(ids) => <input {...ids} type="password" autoComplete="off" value={jKey} onChange={(e) => setJKey(e.target.value)} required />}
                    />
                  </div>
                  <div className="settings-actions">
                    <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                      {busy === 'j-connect' ? 'Connecting…' : 'Connect and sync'}
                    </button>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                  </div>
                </form>
              ) : (
                <form onSubmit={(e) => void saveJackettSettings(e)} className="settings-stack">
                  <div className="settings-list">
                    <SettingRow
                      label="Jackett address"
                      control={(ids) => <input {...ids} type="url" className="input-mono" placeholder="http://192.168.1.10:9117" value={jUrl} onChange={(e) => setJUrl(e.target.value)} required />}
                    />
                    <SettingRow
                      label="Jackett API key"
                      hint={jackettData?.hasApiKey ? 'Leave empty to keep the saved key.' : 'At the top right of the Jackett dashboard.'}
                      state={jackettData?.hasApiKey ? 'Saved' : 'Not set'}
                      control={(ids) => <input {...ids} type="password" autoComplete="off" value={jKey} onChange={(e) => setJKey(e.target.value)} />}
                    />
                    <SettingSwitch
                      label="Sync on a schedule"
                      hint="Keeps the trackers here matching the ones in Jackett."
                      checked={jEnabled}
                      onChange={setJEnabled}
                    />
                    <SettingRow
                      label="Sync every"
                      control={(ids) => (
                        <span className="with-unit">
                          <input {...ids} type="number" min={1} max={168} value={jHours} onChange={(e) => setJHours(Number(e.target.value) || 6)} />
                          <span>hours</span>
                        </span>
                      )}
                    />
                    <SettingSwitch
                      label="Turn off trackers removed from Jackett"
                      checked={jRemove}
                      onChange={setJRemove}
                    />
                  </div>
                  <div className="settings-actions">
                    <button type="submit" className="pill pill-white pill-sm" disabled={busy !== null}>
                      {busy === 'j-save' ? 'Saving…' : 'Save changes'}
                    </button>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setOpen(null)}>Cancel</button>
                    <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectJackett(false)}>
                      Disconnect
                    </button>
                    {jackettCount > 0 && (
                      <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={busy !== null} onClick={() => void disconnectJackett(true)}>
                        Disconnect and remove {jackettCount} {jackettCount === 1 ? 'tracker' : 'trackers'}
                      </button>
                    )}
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
      title="Test a search"
      lede="Runs one search on every indexer and shows how quickly each answered and which results the quality target would accept."
    >
      <form onSubmit={(e) => void runDiagnosticSearch(e)} className="settings-stack">
        <div className="settings-list">
          <SettingRow
            label="Search for"
            hint="A title as you would type it, with a year or an episode number if it helps."
            control={(ids) => <input {...ids} type="text" placeholder="Big Buck Bunny 2008" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} />}
          />
          <SettingRow
            label="Type"
            control={(ids) => (
              <select {...ids} value={searchKind} onChange={(e) => setSearchKind(e.target.value as 'movie' | 'series' | 'music')}>
                <option value="movie">Movies</option>
                <option value="series">TV shows</option>
                <option value="music">Music</option>
              </select>
            )}
          />
          {targets && targets.length > 0 && (
            <SettingRow
              label="Quality target"
              hint="Results are accepted or rejected by this target's rules."
              control={(ids) => (
                <select {...ids} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                  <option value="">Default quality target</option>
                  {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              )}
            />
          )}
        </div>
        <div className="settings-actions">
          <button type="submit" className="pill pill-white" disabled={searching || !searchQuery.trim()}>
            {searching ? 'Searching…' : 'Test search'}
          </button>
        </div>
      </form>

      {searchRes && (
        <>
          <p className="settings-note">
            Searched {searchRes.queriedCount} indexers using <strong>{searchRes.targetName}</strong> · {searchRes.totalHits} results · {searchRes.totalAccepted} accepted
          </p>
          <ul className="rows">
            {searchRes.indexers.map((idx) => (
              <li key={idx.indexerId} className="row row-wrap">
                <div className="row-main">
                  <span className="row-title">
                    {idx.name}{' '}
                    <StatusPill tone={idx.ok ? 'ok' : 'bad'}>{idx.ok ? `${idx.latencyMs} ms · ${idx.acceptedCount} of ${idx.hitCount} accepted` : idx.error ?? 'Failed'}</StatusPill>
                  </span>
                  {idx.topResults.slice(0, 3).map((r, rIdx) => (
                    <small key={`${r.title}-${rIdx}`} className={r.accepted ? 's-available row-sub' : 'muted row-sub'}>
                      {r.accepted ? '✓' : '✕'} {r.title}{r.seeders !== undefined ? ` (${r.seeders} seeds)` : ''}: {r.verdict}
                    </small>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}
