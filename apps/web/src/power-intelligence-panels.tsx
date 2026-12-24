// Settings and library panels:
// 1. Ready-made quality rules (TRaSH Guides) and the release tester
// 2. Disk space
// 4. Anime & Scene Numbering (XEM) Editor
// 5. Personalized "For You" Shelf (the Movie Night page lives in movie-night.tsx)
import { Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { api, bytes, useApi } from './api.ts';
import { tmdbImg } from './data.ts';
import { toast } from './library.ts';
import { Empty, LoadError, Panel, SettingRow, StatusPill } from './settings-primitives.tsx';
import { Shelf } from './ui.tsx';

// ---------- 1. Ready-made quality rules and the release tester ----------

type QualityPackItem = {
  id: string;
  name: string;
  version: string;
  category: 'movies-tv' | 'anime' | 'music';
  tagline: string;
  description: string;
  highlights: string[];
  syncedTargets: { targetId: string; targetName: string; version: string; syncedAt: string; updateAvailable: boolean }[];
};

type QualityTargetLite = { id: string; name: string; isDefault: boolean };

const PACK_CATEGORY: Record<string, string> = { 'movies-tv': 'Movies and TV', anime: 'Anime', music: 'Music' };

type PackPreview = {
  pack: { id: string; name: string; version: string };
  mode: 'create' | 'update';
  targetId: string | null;
  targetName: string;
  configHash: string;
  changedFields: number;
  diffs: { field: string; before: unknown; after: unknown }[];
};

type ReleaseTestRes = {
  targetName: string;
  parsed: {
    title?: string;
    year?: number;
    resolution?: string;
    source?: string;
    hdr?: string[];
    videoCodec?: string;
    audioCodecs?: string[];
    releaseGroup?: string;
    streamingService?: string;
    season?: number;
    episodes?: number[];
  };
  evaluation: {
    accepted: boolean;
    verdict: string;
    matches: string[];
    rejections: string[];
    misses: string[];
  };
  wouldUpgrade: boolean | null;
};

export function QualityPacksAndDebuggerPanel() {
  const { data: packsData, error: packsError, reload: reloadPacks } = useApi<{ source: string; version: string; packs: QualityPackItem[] }>('/quality-packs');
  const { data: targets, reload: reloadTargets } = useApi<QualityTargetLite[]>('/quality/targets');
  const [preview, setPreview] = useState<PackPreview | null>(null);
  const [targetByPack, setTargetByPack] = useState<Record<string, string>>({});
  const [busyPack, setBusyPack] = useState<string | null>(null);

  const [testTargetId, setTestTargetId] = useState('');
  const [releaseTitle, setReleaseTitle] = useState('');
  const [sizeGb, setSizeGb] = useState('');
  const [currentTitle, setCurrentTitle] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ReleaseTestRes | null>(null);

  const effectiveTargetId = testTargetId || targets?.[0]?.id || '';

  const previewPack = async (packId: string) => {
    setBusyPack(packId);
    try {
      const targetId = targetByPack[packId] || undefined;
      const res = await api<PackPreview>(`/quality-packs/${packId}/preview`, { method: 'POST', json: targetId ? { targetId } : {} });
      setPreview(res);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyPack(null);
    }
  };

  const applyPack = async (packId: string, targetId?: string | null, expectedHash?: string) => {
    setBusyPack(packId);
    try {
      const res = await api<{ targetName: string; version: string }>(`/quality-packs/${packId}/apply`, {
        method: 'POST',
        json: {
          ...(targetId ? { targetId } : {}),
          ...(expectedHash ? { expectedHash } : {}),
        },
      });
      toast(`Updated “${res.targetName}” to version ${res.version}.`);
      setPreview(null);
      reloadPacks();
      reloadTargets();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyPack(null);
    }
  };

  const runTest = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!effectiveTargetId || !releaseTitle.trim()) return;
    setTesting(true);
    try {
      const res = await api<ReleaseTestRes>(`/quality-targets/${effectiveTargetId}/test-release`, {
        method: 'POST',
        json: {
          releaseTitle: releaseTitle.trim(),
          ...(sizeGb.trim() && Number.isFinite(Number(sizeGb)) ? { sizeGb: Number(sizeGb) } : {}),
          ...(currentTitle.trim() ? { currentTitle: currentTitle.trim() } : {}),
        },
      });
      setTestResult(res);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <Panel
        title="Ready-made quality rules"
        lede="Install a rule set from TRaSH Guides as a new quality target, or use it to update a target you already have."
        badge={packsData ? <StatusPill tone={packsData.source === 'aggregator' ? 'ok' : 'info'}>{packsData.source === 'aggregator' ? `Up to date, version ${packsData.version}` : `Built in, version ${packsData.version}`}</StatusPill> : undefined}
      >
        {!packsData ? (
          packsError ? <LoadError what="the rule sets" error={packsError} retry={reloadPacks} /> : <p className="muted">Loading…</p>
        ) : packsData.packs.length === 0 ? (
          <Empty>No rule sets are available right now.</Empty>
        ) : (
          <ul className="rows">
            {packsData.packs.map((pack) => (
              <li key={pack.id} className="row row-wrap">
                <div className="row-main">
                  <span className="row-title">
                    {pack.name}{' '}
                    <span className="tag">{PACK_CATEGORY[pack.category] ?? pack.category}</span>
                  </span>
                  <small className="muted">{pack.tagline}</small>
                  {pack.syncedTargets.length > 0 && (
                    <small className="muted">Used by {pack.syncedTargets.map((s) => s.targetName).join(', ')}</small>
                  )}
                  <div className="chips">
                    {pack.highlights.map((h) => <span key={h} className="chip">{h}</span>)}
                  </div>
                </div>
                <div className="row-actions">
                  {targets && targets.length > 0 && (
                    <select
                      aria-label={`Where to apply ${pack.name}`}
                      value={targetByPack[pack.id] ?? ''}
                      onChange={(e) => setTargetByPack((p) => ({ ...p, [pack.id]: e.target.value }))}
                    >
                      <option value="">Create a new target</option>
                      {targets.map((t) => <option key={t.id} value={t.id}>Update {t.name}</option>)}
                    </select>
                  )}
                  <button type="button" className="pill pill-glass pill-sm" disabled={busyPack === pack.id} onClick={() => void previewPack(pack.id)}>
                    Preview changes
                  </button>
                  <button type="button" className="pill pill-glass pill-sm" disabled={busyPack === pack.id} onClick={() => void applyPack(pack.id, targetByPack[pack.id] || null)}>
                    {busyPack === pack.id ? 'Applying…' : targetByPack[pack.id] ? 'Update target' : 'Install'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {preview && (
          <div className="settings-subcard">
            <div className="subcard-head">
              <strong>
                {preview.mode === 'update' ? `Changes to “${preview.targetName}”` : `New target “${preview.targetName}”`}: {preview.changedFields} {preview.changedFields === 1 ? 'setting' : 'settings'}
              </strong>
              <div className="toolbar">
                <button type="button" className="pill pill-white pill-sm" onClick={() => void applyPack(preview.pack.id, preview.targetId, preview.configHash)}>Apply changes</button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setPreview(null)}>Close</button>
              </div>
            </div>
            {preview.diffs.length === 0 ? (
              <p className="muted">This target already matches the rule set.</p>
            ) : (
              <ul className="rows">
                {preview.diffs.map((d) => (
                  <li key={d.field} className="row">
                    <div className="row-main">
                      <span className="row-title">{d.field}</span>
                      <small className="muted"><code>{JSON.stringify(d.after)}</code></small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Panel>

      <Panel
        title="Why a release was accepted or rejected"
        lede="Paste a release name to see how Muse 360 reads it and whether a quality target would take it."
      >
        <form className="settings-stack" onSubmit={(e) => void runTest(e)}>
          <div className="settings-list">
            <SettingRow
              label="Quality target"
              control={(ids) => (
                <select {...ids} value={effectiveTargetId} onChange={(e) => setTestTargetId(e.target.value)}>
                  {(targets ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              )}
            />
            <SettingRow
              label="Release name"
              control={(ids) => (
                <input
                  {...ids}
                  type="text"
                  className="input-mono"
                  placeholder="Paper.Lanterns.2001.2160p.UHD.BluRay.REMUX.DV.HDR10.TrueHD.Atmos-GRP"
                  value={releaseTitle}
                  onChange={(e) => setReleaseTitle(e.target.value)}
                />
              )}
            />
            <SettingRow
              label="Size"
              hint="Optional."
              control={(ids) => (
                <span className="with-unit">
                  <input {...ids} type="number" step="0.1" min="0" placeholder="62" value={sizeGb} onChange={(e) => setSizeGb(e.target.value)} />
                  <span>GB</span>
                </span>
              )}
            />
            <SettingRow
              label="File you have now"
              hint="Optional. Shows whether the release would replace this file."
              control={(ids) => (
                <input
                  {...ids}
                  type="text"
                  className="input-mono"
                  placeholder="Paper.Lanterns.2001.1080p.WEB-DL.DDP5.1-GRP"
                  value={currentTitle}
                  onChange={(e) => setCurrentTitle(e.target.value)}
                />
              )}
            />
          </div>
          <div className="settings-actions">
            <button type="submit" className="pill pill-white" disabled={testing || !releaseTitle.trim()}>
              {testing ? 'Checking…' : 'Test release'}
            </button>
          </div>
        </form>

        {testResult && (
          <div className="callout">
            <div className="toolbar">
              <StatusPill tone={testResult.evaluation.accepted ? 'ok' : 'bad'}>
                {testResult.evaluation.accepted ? 'Accepted' : 'Rejected'}
              </StatusPill>
              <strong>{testResult.evaluation.verdict}</strong>
              {testResult.wouldUpgrade !== null && (
                <StatusPill tone={testResult.wouldUpgrade ? 'ok' : 'muted'}>
                  {testResult.wouldUpgrade ? 'Would replace the file you have' : 'Not an upgrade'}
                </StatusPill>
              )}
            </div>
            <small className="muted">
              Read as: {[
                testResult.parsed.resolution,
                testResult.parsed.source,
                testResult.parsed.videoCodec,
                ...(testResult.parsed.hdr ?? []),
                ...(testResult.parsed.audioCodecs ?? []),
                testResult.parsed.streamingService,
                testResult.parsed.releaseGroup && `Group: ${testResult.parsed.releaseGroup}`,
              ].filter(Boolean).join(' · ') || 'Nothing recognised'}
            </small>
            {testResult.evaluation.matches.length > 0 && (
              <small className="s-available">Matched: {testResult.evaluation.matches.join(' · ')}</small>
            )}
            {testResult.evaluation.rejections.length > 0 && (
              <small className="s-problem">Rejected: {testResult.evaluation.rejections.join(' · ')}</small>
            )}
          </div>
        )}
      </Panel>
    </>
  );
}

// ---------- 2. Disk space ----------

type StorageOverviewRes = {
  summary: { totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number; orphanBytes: number; unwatched4kBytes: number; extraVersionsBytes: number };
  runway: { bytesPerDay: number; daysTo95Pct: number | null; daysToFull: number | null; sampleDays: number };
  roots: { id: string; path: string; kind: string; totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number; trackedBytes: number; fileCount: number; accessible: boolean }[];
  spaceHogs: { workId: string; title: string; year: number | null; kind: string; totalBytes: number; fileCount: number; lastWatched: string | null }[];
  orphans: { path: string; rootPath: string; size: number }[];
  orphansTruncated?: boolean;
};

type ReclaimPlanRes = {
  totalReclaimableBytes: number;
  skippedProtected: number;
  items: { id: string; strategy: 'extra-versions' | 'unwatched-4k' | 'old-unwatched' | 'orphan-files'; workId?: string; fileId?: string; path?: string; title: string; bytes: number; reason: string }[];
};

export function StorageIntelPanel() {
  const { data, error, reload } = useApi<StorageOverviewRes>('/storage/overview');
  const [plan, setPlan] = useState<ReclaimPlanRes | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [minAgeDays, setMinAgeDays] = useState(60);
  const [busy, setBusy] = useState(false);

  const buildPlan = async () => {
    setBusy(true);
    try {
      const res = await api<ReclaimPlanRes>('/storage/reclaim/plan', {
        method: 'POST',
        json: { strategies: ['extra-versions', 'unwatched-4k', 'orphan-files'], minAgeDays },
      });
      setPlan(res);
      setSelectedIds(new Set(res.items.map((i) => i.id)));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const executePlan = async () => {
    if (!plan) return;
    const chosen = plan.items.filter((i) => selectedIds.has(i.id));
    if (!chosen.length) { toast('Select at least one item to remove.'); return; }
    if (!confirm(`Move ${chosen.length} item(s) (${bytes(chosen.reduce((s, x) => s + x.bytes, 0))}) to the recycle bin?`)) return;
    setBusy(true);
    try {
      const r = await api<{ processed: number; reclaimedBytes: number; recycledBytes?: number }>('/storage/reclaim/execute', {
        method: 'POST',
        json: {
          items: chosen.map((c) => ({
            strategy: c.strategy,
            ...(c.workId ? { workId: c.workId } : {}),
            ...(c.fileId ? { fileId: c.fileId } : {}),
            ...(c.path ? { path: c.path } : {}),
          })),
        },
      });
      toast(`Moved ${bytes(r.recycledBytes ?? r.reclaimedBytes)} to the recycle bin across ${r.processed} item(s).`);
      setPlan(null);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="Disk space"
      lede="See how full each library folder is, what takes the most room, and move files you no longer need to the recycle bin."
      badge={data?.runway.daysTo95Pct != null ? <StatusPill tone={data.runway.daysTo95Pct < 30 ? 'warn' : 'ok'}>95% full in about {data.runway.daysTo95Pct} days</StatusPill> : undefined}
      actions={<button type="button" className="pill pill-glass" onClick={reload}>Refresh</button>}
    >
      {!data ? (
        error ? <LoadError what="disk space" error={error} retry={reload} /> : <p className="muted">Checking disk space…</p>
      ) : (
        <>
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>Free space</dt><dd>{bytes(data.summary.freeBytes)}</dd></div>
            <div className="kpi-card"><dt>Growth</dt><dd>{data.runway.bytesPerDay > 0 ? `${bytes(data.runway.bytesPerDay)} a day` : 'Steady'}</dd></div>
            <div className="kpi-card"><dt>Unwatched 4K</dt><dd>{bytes(data.summary.unwatched4kBytes)}</dd></div>
            <div className="kpi-card"><dt>Files not in the library{data.orphansTruncated ? ' (first 100)' : ''}</dt><dd>{bytes(data.summary.orphanBytes)}</dd></div>
          </dl>

          {data.roots.length > 0 && (
            <ul className="rows">
              {data.roots.map((r) => (
                <li key={r.id} className="row">
                  <div className="row-main">
                    <span className="row-title">{r.path} <small className="muted">({r.kind})</small></span>
                    <small className="muted">
                      {r.accessible
                        ? `${bytes(r.freeBytes)} free of ${bytes(r.totalBytes)} (${r.usedPct}% used) · ${r.fileCount} library files (${bytes(r.trackedBytes)})`
                        : 'This folder can’t be reached right now'}
                    </small>
                    {r.accessible && <div className="meter"><span style={{ width: `${Math.min(100, r.usedPct)}%` }} /></div>}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {data.spaceHogs.length > 0 && (
            <>
              <h4 className="settings-subhead">Largest titles</h4>
              <ul className="rows">
                {data.spaceHogs.slice(0, 8).map((h) => (
                  <li key={h.workId} className="row">
                    <div className="row-main">
                      <Link to="/work/$id" params={{ id: h.workId }} className="row-title">{h.title}{h.year ? ` (${h.year})` : ''}</Link>
                      <small className="muted">{h.fileCount} file(s) · {h.lastWatched ? `Last watched ${h.lastWatched.slice(0, 10)}` : 'Never watched'}</small>
                    </div>
                    <strong>{bytes(h.totalBytes)}</strong>
                  </li>
                ))}
              </ul>
            </>
          )}

          <h4 className="settings-subhead">Free up space</h4>
          <p className="settings-note">Titles you marked to keep, and downloads that still have to seed, are never listed.</p>
          <div className="settings-list">
            <SettingRow
              label="Only list files older than"
              control={(ids) => (
                <span className="with-unit">
                  <input {...ids} type="number" min={0} max={3650} value={minAgeDays} onChange={(e) => setMinAgeDays(Number(e.target.value) || 0)} />
                  <span>days</span>
                </span>
              )}
            />
          </div>
          <div className="settings-actions">
            <button type="button" className="pill pill-white" disabled={busy} onClick={() => void buildPlan()}>
              {busy ? 'Checking…' : 'Find files to remove'}
            </button>
          </div>

          {plan && (
            <>
              <p className="settings-note">
                Found {plan.items.length} item(s) totalling <strong>{bytes(plan.totalReclaimableBytes)}</strong>
                {plan.skippedProtected > 0 ? ` (${plan.skippedProtected} left out because they are kept or still seeding)` : ''}.
              </p>
              {plan.items.length > 0 && (
                <>
                  <ul className="rows">
                    {plan.items.map((item) => (
                      <li key={item.id} className="row">
                        <input
                          type="checkbox"
                          id={`reclaim-${item.id}`}
                          checked={selectedIds.has(item.id)}
                          onChange={(e) => {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(item.id);
                              else next.delete(item.id);
                              return next;
                            });
                          }}
                        />
                        <div className="row-main">
                          <label htmlFor={`reclaim-${item.id}`} className="row-title">{item.title}</label>
                          <small className="muted">{item.reason}</small>
                        </div>
                        <strong>{bytes(item.bytes)}</strong>
                      </li>
                    ))}
                  </ul>
                  <div className="settings-actions">
                    <button type="button" className="pill pill-glass pill-danger" disabled={busy} onClick={() => void executePlan()}>
                      Move selected to the recycle bin ({bytes(plan.items.filter((i) => selectedIds.has(i.id)).reduce((s, x) => s + x.bytes, 0))})
                    </button>
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
}

// ---------- 4. Anime & Scene Numbering (XEM) Tab ----------

type SceneMapRow = {
  id: string;
  source: 'xem' | 'manual';
  sceneSeason: number;
  sceneEpisodeStart: number;
  sceneEpisodeEnd: number | null;
  canonicalSeason: number;
  canonicalEpisodeStart: number;
  absoluteStart: number | null;
  note?: string | null;
};

export function SceneMappingsTab({ workId }: { workId: string }) {
  const { data, reload } = useApi<{ workId: string; tvdbId: number | null; mappings: SceneMapRow[] }>(`/works/${workId}/scene-mappings`);
  const [sceneSeason, setSceneSeason] = useState(2);
  const [sceneStart, setSceneStart] = useState(1);
  const [sceneEnd, setSceneEnd] = useState('');
  const [canonSeason, setCanonSeason] = useState(1);
  const [canonStart, setCanonStart] = useState(14);
  const [absStart, setAbsStart] = useState('');
  const [busy, setBusy] = useState(false);

  const syncXem = async () => {
    setBusy(true);
    try {
      const r = await api<{ synced: number; source: string }>(`/works/${workId}/scene-mappings/sync`, { method: 'POST', json: {} });
      toast(r.synced > 0 ? `Synced ${r.synced} XEM mapping rule(s) from ${r.source}.` : 'No XEM scene numbering rules found for this series.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addManual = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy(true);
    try {
      await api(`/works/${workId}/scene-mappings`, {
        method: 'POST',
        json: {
          sceneSeason,
          sceneEpisodeStart: sceneStart,
          ...(sceneEnd.trim() ? { sceneEpisodeEnd: Number(sceneEnd) } : {}),
          canonicalSeason: canonSeason,
          canonicalEpisodeStart: canonStart,
          ...(absStart.trim() ? { absoluteStart: Number(absStart) } : {}),
        },
      });
      toast('Saved custom scene numbering mapping.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (mapId: string) => {
    try {
      await api(`/works/${workId}/scene-mappings/${mapId}`, { method: 'DELETE' });
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <div style={{ display: 'grid', gap: '0.85rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
        <small className="muted">
          Translates scene/anime release numbering (split cours, absolute numbers) into canonical TVDB/TMDB episodes during search and import.
        </small>
        <button type="button" className="pill pill-white pill-sm" disabled={busy || !data?.tvdbId} onClick={() => void syncXem()}>
          {busy ? 'Syncing…' : 'Sync from XEM'}
        </button>
      </div>

      {data && data.mappings.length > 0 ? (
        <ul className="rows">
          {data.mappings.map((m) => (
            <li key={m.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  Scene S{String(m.sceneSeason).padStart(2, '0')}E{String(m.sceneEpisodeStart).padStart(2, '0')}
                  {m.sceneEpisodeEnd ? `–E${String(m.sceneEpisodeEnd).padStart(2, '0')}` : '+'} → TVDB S{String(m.canonicalSeason).padStart(2, '0')}E{String(m.canonicalEpisodeStart).padStart(2, '0')}
                  {m.absoluteStart ? ` (Abs #${m.absoluteStart}+)` : ''}
                </span>
                <small className="muted">{m.source === 'xem' ? 'Synced from XEM' : 'Custom manual override'}{m.note ? ` · ${m.note}` : ''}</small>
              </div>
              <button type="button" className="pill pill-glass pill-sm pill-danger" onClick={() => void remove(m.id)}>Remove</button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No scene numbering overrides yet — standard season/episode numbering is used.</p>
      )}

      <form onSubmit={(e) => void addManual(e)} className="callout" style={{ display: 'grid', gap: '0.5rem' }}>
        <strong>Add custom scene mapping</strong>
        <div className="inline-form" style={{ flexWrap: 'wrap' }}>
          <label className="select-label"><span>Scene S</span><input type="number" min={0} value={sceneSeason} onChange={(e) => setSceneSeason(Number(e.target.value))} style={{ width: '4.5rem' }} /></label>
          <label className="select-label"><span>Scene E start</span><input type="number" min={1} value={sceneStart} onChange={(e) => setSceneStart(Number(e.target.value))} style={{ width: '5rem' }} /></label>
          <label className="select-label"><span>Scene E end</span><input type="number" min={1} placeholder="opt" value={sceneEnd} onChange={(e) => setSceneEnd(e.target.value)} style={{ width: '5rem' }} /></label>
          <label className="select-label"><span>TVDB S</span><input type="number" min={0} value={canonSeason} onChange={(e) => setCanonSeason(Number(e.target.value))} style={{ width: '4.5rem' }} /></label>
          <label className="select-label"><span>TVDB E start</span><input type="number" min={1} value={canonStart} onChange={(e) => setCanonStart(Number(e.target.value))} style={{ width: '5rem' }} /></label>
          <label className="select-label"><span>Abs #</span><input type="number" min={1} placeholder="opt" value={absStart} onChange={(e) => setAbsStart(e.target.value)} style={{ width: '5rem' }} /></label>
          <button type="submit" className="pill pill-white pill-sm" disabled={busy}>Add rule</button>
        </div>
      </form>
    </div>
  );
}

// ---------- 5. Personalized "For You" Shelf ----------

type ForYouRes = {
  scope: 'personal' | 'household';
  topGenres: string[];
  seedTitle: { workId: string; title: string; kind: string } | null;
  unwatchedForYou: { workId: string; kind: string; title: string; year: number | null; matchedGenres: string[]; posterPath: string | null; rating: number | null }[];
  becauseYouWatched: { tmdbId: number; type: 'movie' | 'tv'; title: string; year: number | null; posterPath: string | null; rating: number | null; inLibrary: boolean; workId?: string }[];
};

/** `libraryOnly` (Home from the library) leaves out the suggestions that are not in the library. */
export function ForYouShelf({ libraryOnly = false }: { libraryOnly?: boolean }) {
  const { data: all } = useApi<ForYouRes>('/discover/for-you', ['watched', 'activity']);
  const data = all && libraryOnly ? { ...all, becauseYouWatched: all.becauseYouWatched.filter((b) => b.inLibrary) } : all;
  if (!data || (!data.unwatchedForYou.length && !data.becauseYouWatched.length)) return null;

  return (
    <>
      {data.unwatchedForYou.length > 0 && (
        <Shelf
          title={data.topGenres.length ? `Picked for you · ${data.topGenres.slice(0, 3).join(', ')}` : 'Picked for you'}
          more={{ to: '/movie-night', label: 'Movie Night' }}
        >
          {data.unwatchedForYou.map((u) => (
            <Link key={u.workId} to="/work/$id" params={{ id: u.workId }} className="card poster-card">
              <div className="card-frame">
                {u.posterPath ? <img className="art" src={tmdbImg('w342', u.posterPath)} alt="" loading="lazy" decoding="async" /> : <div className="art art-fallback art-poster"><span>{u.title}</span></div>}
              </div>
              <span className="card-title">{u.title}</span>
              <span className="card-sub">{[u.year, u.rating && `★ ${u.rating}`].filter(Boolean).join(' · ')}</span>
            </Link>
          ))}
        </Shelf>
      )}
      {data.seedTitle && data.becauseYouWatched.length > 0 && (
        <Shelf title={`Because you watched ${data.seedTitle.title}`}>
          {data.becauseYouWatched.map((b) => (
            <Link key={`${b.type}-${b.tmdbId}`} to="/title/$id" params={{ id: `${b.type}-${b.tmdbId}` }} className="card poster-card">
              <div className="card-frame">
                {b.posterPath ? <img className="art" src={tmdbImg('w342', b.posterPath)} alt="" loading="lazy" decoding="async" /> : <div className="art art-fallback art-poster"><span>{b.title}</span></div>}
                {b.inLibrary && <div className="poster-marks"><span className="badge badge-available">In library</span></div>}
              </div>
              <span className="card-title">{b.title}</span>
              <span className="card-sub">{[b.year, b.rating && `★ ${b.rating}`].filter(Boolean).join(' · ')}</span>
            </Link>
          ))}
        </Shelf>
      )}
    </>
  );
}
