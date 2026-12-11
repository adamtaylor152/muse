// Power Intelligence Suite UI Panels:
// 1. TRaSH Guides Quality Packs & Interactive Release Debugger
// 2. Interactive Queue Rescue & Manual Import Studio
// 3. Storage Intelligence & Disk Runway Planner
// 4. Anime & Scene Numbering (XEM) Editor
// 5. Personalized "For You" Shelf & Household Movie Night Picker
import { Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { api, bytes, useApi } from './api.ts';
import { tmdbImg } from './data.ts';
import { toast } from './library.ts';
import { Panel, StatusPill } from './settings.tsx';
import { Shelf } from './ui.tsx';

// ---------- 1. TRaSH Guides Quality Packs & Release Debugger ----------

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
  const { data: packsData, reload: reloadPacks } = useApi<{ source: string; version: string; packs: QualityPackItem[] }>('/quality-packs');
  const { data: targets, reload: reloadTargets } = useApi<QualityTargetLite[]>('/quality/targets');
  const [preview, setPreview] = useState<PackPreview | null>(null);
  const [targetByPack, setTargetByPack] = useState<Record<string, string>>({});
  const [busyPack, setBusyPack] = useState<string | null>(null);

  // Release debugger state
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
      toast(`Synced “${res.targetName}” with TRaSH pack ${res.version}.`);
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
        title="TRaSH Guides quality packs"
        lede="One-click, versioned community quality profiles with trusted release groups and LQ/3D/DV-trap protection. Zero YAML or Recyclarr sidecar required."
        badge={packsData ? <StatusPill tone={packsData.source === 'aggregator' ? 'ok' : 'info'}>{packsData.source === 'aggregator' ? `Synced · v${packsData.version}` : `Built-in · v${packsData.version}`}</StatusPill> : undefined}
      >
        {!packsData ? (
          <p className="muted">Loading quality packs…</p>
        ) : (
          <ul className="rows">
            {packsData.packs.map((pack) => (
              <li key={pack.id} className="row" style={{ alignItems: 'flex-start' }}>
                <div className="row-main">
                  <span className="row-title">
                    {pack.name}{' '}
                    <span className="tag" style={{ fontSize: 10 }}>{pack.category}</span>
                    {pack.syncedTargets.length > 0 && (
                      <span className="tag" style={{ fontSize: 10, marginLeft: '0.35rem' }}>
                        Synced ({pack.syncedTargets.map((s) => s.targetName).join(', ')})
                      </span>
                    )}
                  </span>
                  <small className="muted row-sub">{pack.tagline}</small>
                  <div className="chips" style={{ marginTop: '0.35rem' }}>
                    {pack.highlights.map((h) => <span key={h} className="chip">{h}</span>)}
                  </div>
                </div>
                <div className="row-actions" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  {targets && targets.length > 0 && (
                    <select
                      aria-label={`Apply ${pack.name} to target`}
                      value={targetByPack[pack.id] ?? ''}
                      onChange={(e) => setTargetByPack((p) => ({ ...p, [pack.id]: e.target.value }))}
                      style={{ maxWidth: '12rem' }}
                    >
                      <option value="">Create new target</option>
                      {targets.map((t) => <option key={t.id} value={t.id}>Update: {t.name}</option>)}
                    </select>
                  )}
                  <button type="button" className="pill pill-glass pill-sm" disabled={busyPack === pack.id} onClick={() => void previewPack(pack.id)}>
                    Preview diff
                  </button>
                  <button type="button" className="pill pill-white pill-sm" disabled={busyPack === pack.id} onClick={() => void applyPack(pack.id, targetByPack[pack.id] || null)}>
                    {busyPack === pack.id ? 'Syncing…' : targetByPack[pack.id] ? 'Sync target' : 'Install pack'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {preview && (
          <div className="callout" style={{ marginTop: '0.75rem' }}>
            <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.45rem' }}>
              <strong>
                {preview.mode === 'update' ? `Diff for “${preview.targetName}”` : `New target “${preview.targetName}”`} · {preview.changedFields} field(s)
              </strong>
              <div className="toolbar" style={{ gap: '0.35rem' }}>
                <button type="button" className="pill pill-white pill-sm" onClick={() => void applyPack(preview.pack.id, preview.targetId, preview.configHash)}>Confirm & apply</button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setPreview(null)}>Close</button>
              </div>
            </div>
            {preview.diffs.length === 0 ? (
              <p className="muted">Already matches this TRaSH pack identically.</p>
            ) : (
              <ul className="rows">
                {preview.diffs.map((d) => (
                  <li key={d.field} className="row">
                    <div className="row-main">
                      <span className="row-title" style={{ fontSize: '0.85rem' }}>{d.field}</span>
                      <small className="muted" style={{ wordBreak: 'break-word' }}>
                        {JSON.stringify(d.after)}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Panel>

      <Panel
        title="Release decision debugger"
        lede="Paste any release name to inspect exactly how Muse 360 parses, scores, accepts, or rejects it against a Quality Target."
      >
        <form onSubmit={(e) => void runTest(e)} style={{ display: 'grid', gap: '0.6rem' }}>
          <div className="inline-form" style={{ flexWrap: 'wrap' }}>
            <label className="select-label">
              <span>Quality Target</span>
              <select value={effectiveTargetId} onChange={(e) => setTestTargetId(e.target.value)}>
                {(targets ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
            <label className="select-label grow">
              <span>Release name</span>
              <input
                type="text"
                placeholder="Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10.TrueHD.Atmos-FraMeSToR"
                value={releaseTitle}
                onChange={(e) => setReleaseTitle(e.target.value)}
              />
            </label>
            <label className="select-label" style={{ width: '6.5rem' }}>
              <span>Size (GB)</span>
              <input type="number" step="0.1" min="0" placeholder="e.g. 62" value={sizeGb} onChange={(e) => setSizeGb(e.target.value)} />
            </label>
          </div>
          <div className="inline-form" style={{ flexWrap: 'wrap' }}>
            <label className="select-label grow">
              <span>Optional: compare as upgrade over current file</span>
              <input
                type="text"
                placeholder="Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1-FLUX"
                value={currentTitle}
                onChange={(e) => setCurrentTitle(e.target.value)}
              />
            </label>
            <button type="submit" className="pill pill-white pill-sm" disabled={testing || !releaseTitle.trim()}>
              {testing ? 'Evaluating…' : 'Test release'}
            </button>
          </div>
        </form>

        {testResult && (
          <div className="callout" style={{ marginTop: '0.75rem', display: 'grid', gap: '0.4rem' }}>
            <div className="toolbar" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
              <StatusPill tone={testResult.evaluation.accepted ? 'ok' : 'bad'}>
                {testResult.evaluation.accepted ? 'Accepted' : 'Rejected'}
              </StatusPill>
              <strong>{testResult.evaluation.verdict}</strong>
              {testResult.wouldUpgrade !== null && (
                <StatusPill tone={testResult.wouldUpgrade ? 'ok' : 'muted'}>
                  {testResult.wouldUpgrade ? 'Would upgrade current file' : 'Not an upgrade'}
                </StatusPill>
              )}
            </div>
            <small className="muted">
              Parsed: {[
                testResult.parsed.resolution,
                testResult.parsed.source,
                testResult.parsed.videoCodec,
                ...(testResult.parsed.hdr ?? []),
                ...(testResult.parsed.audioCodecs ?? []),
                testResult.parsed.streamingService,
                testResult.parsed.releaseGroup && `Group: ${testResult.parsed.releaseGroup}`,
              ].filter(Boolean).join(' · ') || 'Minimal metadata'}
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

// ---------- 2. Interactive Queue Rescue & Manual Import Studio ----------

type RescueInspectRes = {
  grab: { id: string; workId: string; workTitle: string; workKind: string; status: string; error: string | null; releaseTitle: string };
  downloadPath: string | null;
  archiveCount: number;
  stagingId?: string | null;
  units: { id: string; title: string | null; season: number | null; episode: number | null }[];
  files: {
    path: string;
    name: string;
    size: number;
    mediaKind: 'video' | 'audio';
    quality: string;
    season: number | null;
    episodes: number[];
    mappedSeason: number | null;
    mappedEpisodes: number[];
    suggestedUnitIds: string[];
    fromArchive?: boolean;
  }[];
};

export function QueueRescueDrawer({ grabId, onClose, onDone }: { grabId: string; onClose: () => void; onDone: () => void }) {
  const [customPath, setCustomPath] = useState('');
  const [queryPath, setQueryPath] = useState('');
  const [wantUnpack, setWantUnpack] = useState(false);
  const qs = new URLSearchParams();
  if (queryPath) qs.set('path', queryPath);
  if (wantUnpack) qs.set('unpack', '1');
  const qsStr = qs.toString();
  const { data, error, reload } = useApi<RescueInspectRes>(`/queue/rescue/${grabId}${qsStr ? `?${qsStr}` : ''}`);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [unitOverrides, setUnitOverrides] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<'keep' | 'move'>('keep');
  const [busy, setBusy] = useState(false);

  const scanFolder = () => {
    const trimmed = customPath.trim();
    if (trimmed === queryPath && !wantUnpack) reload();
    else {
      setWantUnpack(false);
      setQueryPath(trimmed);
    }
  };

  const importNow = async () => {
    if (!data) return;
    const picked = data.files.filter((f) => selected[f.path] ?? true);
    if (!picked.length) { toast('Select at least one file to import.'); return; }
    setBusy(true);
    try {
      const items = picked.map((f) => {
        const overrideUnit = unitOverrides[f.path];
        const unitIds = overrideUnit ? [overrideUnit] : f.suggestedUnitIds;
        return {
          filePath: f.path,
          ...(!overrideUnit && f.mappedSeason !== null ? { season: f.mappedSeason } : {}),
          ...(!overrideUnit && f.mappedEpisodes.length ? { episodes: f.mappedEpisodes } : {}),
          ...(unitIds.length ? { unitIds } : {}),
        };
      });
      const r = await api<{ imported: string[] }>(`/queue/rescue/${grabId}/import`, {
        method: 'POST',
        json: {
          downloadPath: data.downloadPath ?? (customPath || undefined),
          ...(data.stagingId ? { stagingId: data.stagingId } : {}),
          mode,
          items,
        },
      });
      toast(`Rescued and imported ${r.imported.length} file(s).`);
      onDone();
      onClose();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const blocklistAndRetry = async () => {
    if (!confirm('Blocklist this release, remove it from the download client, and search for the next best release?')) return;
    setBusy(true);
    try {
      await api(`/queue/rescue/${grabId}/retry-next`, { method: 'POST', json: { removeFromClient: true } });
      toast('Blocklisted release and queued search for next best.');
      onDone();
      onClose();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel" style={{ marginBottom: '1rem' }} aria-label="Queue Rescue Studio">
      <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
        <div>
          <h2 style={{ margin: 0 }}>Download rescue & manual import</h2>
          {data && <small className="muted">{data.grab.workTitle} · {data.grab.releaseTitle}</small>}
        </div>
        <div className="toolbar" style={{ gap: '0.35rem' }}>
          <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void blocklistAndRetry()}>
            Blocklist & grab next
          </button>
          <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Close</button>
        </div>
      </div>

      {error && <p className="s-problem">{error}</p>}
      {data?.grab.error && <p className="s-wanted" style={{ marginTop: 0 }}>Failure reason: {data.grab.error}</p>}

      <div className="inline-form" style={{ marginBottom: '0.65rem' }}>
        <input
          type="text"
          className="grow"
          placeholder={data?.downloadPath ?? '/downloads/complete/Release.Folder'}
          value={customPath}
          onChange={(e) => setCustomPath(e.target.value)}
        />
        <button type="button" className="pill pill-glass pill-sm" onClick={scanFolder}>
          Scan folder
        </button>
        {data && data.archiveCount > 0 && !wantUnpack && (
          <button type="button" className="pill pill-glass pill-sm" onClick={() => setWantUnpack(true)}>
            Unpack archives ({data.archiveCount})
          </button>
        )}
        <select value={mode} onChange={(e) => setMode(e.target.value as 'keep' | 'move')}>
          <option value="keep">Hardlink / copy (keep seeding)</option>
          <option value="move">Move into library</option>
        </select>
      </div>

      {!data ? (
        <p className="muted">{wantUnpack ? 'Unpacking archives and inspecting files…' : 'Inspecting download folder…'}</p>
      ) : data.files.length === 0 ? (
        <p className="muted">
          No media files detected at {data.downloadPath ?? 'resolved path'}
          {data.archiveCount > 0 ? ` (${data.archiveCount} archive(s) found — click “Unpack archives” above to inspect and import their contents).` : '. Enter the local download folder path above to scan.'}
        </p>
      ) : (
        <>
          <ul className="rows">
            {data.files.map((f) => {
              const checked = selected[f.path] ?? true;
              const currentUnit = unitOverrides[f.path] ?? f.suggestedUnitIds[0] ?? '';
              return (
                <li key={f.path} className="row">
                  <label className="row-main" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => setSelected((prev) => ({ ...prev, [f.path]: e.target.checked }))}
                    />
                    <span>
                      <span className="row-title">{f.name}{f.fromArchive ? ' (archive)' : ''}</span>
                      <small className="muted row-sub">
                        {bytes(f.size)} · {f.quality || f.mediaKind}
                        {f.mappedSeason !== null && f.mappedEpisodes.length > 0 ? ` · Mapped S${String(f.mappedSeason).padStart(2, '0')}E${f.mappedEpisodes.map((e) => String(e).padStart(2, '0')).join('E')}` : ''}
                      </small>
                    </span>
                  </label>
                  {data.units.length > 0 && (
                    <select
                      aria-label={`Episode mapping for ${f.name}`}
                      value={currentUnit}
                      onChange={(e) => setUnitOverrides((prev) => ({ ...prev, [f.path]: e.target.value }))}
                      style={{ maxWidth: '14rem' }}
                    >
                      <option value="">Auto-detect episode</option>
                      {data.units.map((u) => (
                        <option key={u.id} value={u.id}>
                          S{String(u.season ?? 0).padStart(2, '0')}E{String(u.episode ?? 0).padStart(2, '0')} {u.title ?? ''}
                        </option>
                      ))}
                    </select>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="toolbar" style={{ marginTop: '0.7rem', justifyContent: 'flex-end' }}>
            <button type="button" className="pill pill-white pill-sm" disabled={busy || !data} onClick={() => void importNow()}>
              {busy ? 'Importing…' : 'Import selected files'}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

// ---------- 3. Storage Intelligence & Disk Runway Planner ----------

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
  const { data, reload } = useApi<StorageOverviewRes>('/storage/overview');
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
    if (!chosen.length) { toast('Select at least one item to reclaim.'); return; }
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
      toast(`Moved ${bytes(r.recycledBytes ?? r.reclaimedBytes)} to recycle bin across ${r.processed} item(s).`);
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
      title="Storage intelligence & disk runway"
      lede="Live root volume capacity, growth-velocity forecasts, space hogs, untracked orphan files, and safe H&R-aware space reclamation."
      badge={data?.runway.daysTo95Pct != null ? <StatusPill tone={data.runway.daysTo95Pct < 30 ? 'warn' : 'ok'}>95% full in ~{data.runway.daysTo95Pct}d</StatusPill> : undefined}
      actions={<button type="button" className="pill pill-glass pill-sm" onClick={reload}>Refresh</button>}
    >
      {!data ? (
        <p className="muted">Scanning root folder capacities…</p>
      ) : (
        <div style={{ display: 'grid', gap: '0.85rem' }}>
          <dl className="kpi-grid">
            <div className="kpi-card"><dt>Free space</dt><dd>{bytes(data.summary.freeBytes)}</dd></div>
            <div className="kpi-card"><dt>Growth rate</dt><dd>{data.runway.bytesPerDay > 0 ? `${bytes(data.runway.bytesPerDay)}/day` : 'Steady'}</dd></div>
            <div className="kpi-card"><dt>Unwatched 4K</dt><dd>{bytes(data.summary.unwatched4kBytes)}</dd></div>
            <div className="kpi-card"><dt>Orphan files{data.orphansTruncated ? ' (first 100)' : ''}</dt><dd>{bytes(data.summary.orphanBytes)}</dd></div>
          </dl>

          {data.roots.length > 0 && (
            <ul className="rows">
              {data.roots.map((r) => (
                <li key={r.id} className="row">
                  <div className="row-main">
                    <span className="row-title">{r.path} <small className="muted">({r.kind})</small></span>
                    <small className="muted row-sub">
                      {r.accessible
                        ? `${bytes(r.freeBytes)} free of ${bytes(r.totalBytes)} (${r.usedPct}% used) · ${r.fileCount} tracked files (${bytes(r.trackedBytes)})`
                        : 'Volume currently unreachable'}
                    </small>
                    {r.accessible && <div className="meter" style={{ marginTop: '0.3rem' }}><span style={{ width: `${Math.min(100, r.usedPct)}%` }} /></div>}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {data.spaceHogs.length > 0 && (
            <div>
              <strong style={{ display: 'block', marginBottom: '0.35rem' }}>Largest titles on disk</strong>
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
            </div>
          )}

          <div className="callout">
            <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <strong>Reclaim space wizard</strong>
                <small className="muted" style={{ display: 'block' }}>Always protects private-tracker H&R seeds and keep-forever titles.</small>
              </div>
              <div className="toolbar" style={{ gap: '0.4rem' }}>
                <label className="select-label">
                  <span>Min age (days)</span>
                  <input type="number" min={0} max={3650} value={minAgeDays} onChange={(e) => setMinAgeDays(Number(e.target.value) || 0)} style={{ width: '5rem' }} />
                </label>
                <button type="button" className="pill pill-white pill-sm" disabled={busy} onClick={() => void buildPlan()}>
                  {busy ? 'Scanning…' : 'Preview reclaim plan'}
                </button>
              </div>
            </div>

            {plan && (
              <div style={{ marginTop: '0.65rem' }}>
                <p className="muted" style={{ margin: '0 0 0.45rem' }}>
                  Found {plan.items.length} safe candidate(s) totaling <strong>{bytes(plan.totalReclaimableBytes)}</strong>
                  {plan.skippedProtected > 0 ? ` (${plan.skippedProtected} protected by H&R or keep-forever)` : ''}.
                </p>
                {plan.items.length > 0 && (
                  <>
                    <ul className="rows">
                      {plan.items.map((item) => (
                        <li key={item.id} className="row">
                          <label className="row-main" style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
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
                            <span>
                              <span className="row-title">{item.title}</span>
                              <small className="muted row-sub">{item.reason}</small>
                            </span>
                          </label>
                          <strong>{bytes(item.bytes)}</strong>
                        </li>
                      ))}
                    </ul>
                    <div className="toolbar" style={{ justifyContent: 'flex-end', marginTop: '0.6rem' }}>
                      <button type="button" className="pill pill-white pill-sm" disabled={busy} onClick={() => void executePlan()}>
                        Recycle selected ({bytes(plan.items.filter((i) => selectedIds.has(i.id)).reduce((s, x) => s + x.bytes, 0))})
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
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
          Translates scene/anime release numbering (split cours, absolute numbers) into canonical TVDB/TMDB episodes during search & import.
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

// ---------- 5. Personalized "For You" Shelf & Household Movie Night Picker ----------

type ForYouRes = {
  scope: 'personal' | 'household';
  topGenres: string[];
  seedTitle: { workId: string; title: string; kind: string } | null;
  unwatchedForYou: { workId: string; kind: string; title: string; year: number | null; matchedGenres: string[]; posterPath: string | null; rating: number | null }[];
  becauseYouWatched: { tmdbId: number; type: 'movie' | 'tv'; title: string; year: number | null; posterPath: string | null; rating: number | null; inLibrary: boolean; workId?: string }[];
};

export function ForYouShelf() {
  const { data } = useApi<ForYouRes>('/discover/for-you', ['watched', 'activity']);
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

type MovieNightCandidate = {
  workId: string;
  kind: 'movie' | 'series';
  title: string;
  year: number | null;
  genres: string[];
  certification: string | null;
  runtime: number | null;
  posterPath: string | null;
  rating: number | null;
  overview: string | null;
  playUrl: string | null;
};

type MovieNightPickRes = {
  effectiveRatingCap: string | null;
  totalEligible: number;
  tonightsPick: MovieNightCandidate | null;
  candidates: MovieNightCandidate[];
};

export function MovieNightPage() {
  const { data: people } = useApi<{ users: { id: string; username: string; ratingCap: string | null }[] }>('/movie-night/participants');
  const { data: sessions, reload: reloadSessions } = useApi<{ sessions: { id: string; title: string; candidates: { workId: string; title: string; year: number | null }[]; votes: Record<string, string>; winnerWorkId: string | null }[] }>('/movie-night/sessions', ['activity']);
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [kind, setKind] = useState<'movie' | 'series' | 'both'>('movie');
  const [maxRuntime, setMaxRuntime] = useState('');
  const [unwatchedByAll, setUnwatchedByAll] = useState(true);
  const [result, setResult] = useState<MovieNightPickRes | null>(null);
  const [busy, setBusy] = useState(false);

  const spinPick = async () => {
    setBusy(true);
    try {
      const res = await api<MovieNightPickRes>('/movie-night/pick', {
        method: 'POST',
        json: {
          userIds: selectedUsers,
          kind,
          unwatchedByAll,
          seed: Math.floor(Math.random() * 1_000_000),
          ...(maxRuntime.trim() && Number(maxRuntime) >= 15 ? { maxRuntimeMinutes: Number(maxRuntime) } : {}),
        },
      });
      setResult(res);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const createBallot = async () => {
    if (!result || result.candidates.length < 2) return;
    setBusy(true);
    try {
      await api('/movie-night/sessions', {
        method: 'POST',
        json: {
          title: `Movie Night (${new Date().toLocaleDateString()})`,
          participantIds: selectedUsers,
          candidateWorkIds: result.candidates.slice(0, 5).map((c) => c.workId),
        },
      });
      toast('Started a Movie Night ballot! Everyone in the household can vote below.');
      reloadSessions();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const castVote = async (sessionId: string, workId: string) => {
    try {
      await api(`/movie-night/sessions/${sessionId}/vote`, { method: 'POST', json: { workId } });
      toast('Vote counted!');
      reloadSessions();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <div className="page">
      <div className="page-title-block">
        <span className="page-kicker">Household · Watch Together</span>
        <h1 className="page-title">Movie Night Picker</h1>
      </div>
      <p className="lede">Select who’s watching tonight. Muse 360 automatically enforces the strictest rating cap in the room, skips titles anyone already finished, and picks something everyone will enjoy.</p>

      <section className="panel" style={{ marginBottom: '1rem', display: 'grid', gap: '0.8rem' }}>
        {people && people.users.length > 0 && (
          <div>
            <strong style={{ display: 'block', marginBottom: '0.4rem' }}>Who’s watching?</strong>
            <div className="chips">
              {people.users.map((u) => {
                const active = selectedUsers.includes(u.id);
                return (
                  <button
                    key={u.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setSelectedUsers((prev) => (active ? prev.filter((x) => x !== u.id) : [...prev, u.id]));
                      setResult(null);
                    }}
                  >
                    {u.username}{u.ratingCap ? ` (≤ ${u.ratingCap})` : ''}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="inline-form" style={{ flexWrap: 'wrap' }}>
          <label className="select-label">
            <span>Format</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as 'movie' | 'series' | 'both')}>
              <option value="movie">Movies</option>
              <option value="series">TV shows</option>
              <option value="both">Both</option>
            </select>
          </label>
          <label className="select-label" style={{ width: '9rem' }}>
            <span>Max runtime (min)</span>
            <input type="number" min={15} max={400} placeholder="Any" value={maxRuntime} onChange={(e) => setMaxRuntime(e.target.value)} />
          </label>
          <label className="setting-row is-switch switch" style={{ padding: 0, border: 0 }}>
            <span>Unwatched by all</span>
            <input type="checkbox" checked={unwatchedByAll} onChange={(e) => setUnwatchedByAll(e.target.checked)} />
          </label>
          <button type="button" className="pill pill-white" disabled={busy} onClick={() => void spinPick()}>
            {busy ? 'Picking…' : 'Spin tonight’s pick'}
          </button>
        </div>
      </section>

      {result && (
        <section className="panel" style={{ marginBottom: '1rem' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.6rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <strong>
              {result.totalEligible} eligible title(s)
              {result.effectiveRatingCap ? ` · Capped at ${result.effectiveRatingCap}` : ''}
            </strong>
            {result.candidates.length >= 2 && (
              <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void createBallot()}>
                Start household vote (top {Math.min(5, result.candidates.length)})
              </button>
            )}
          </div>
          {!result.tonightsPick ? (
            <p className="muted">No library titles matched those filters. Try raising the max runtime or allowing already-watched picks.</p>
          ) : (
            <div style={{ display: 'grid', gap: '0.75rem' }}>
              <div className="callout" style={{ display: 'flex', gap: '1rem', alignItems: 'center', flexWrap: 'wrap' }}>
                {result.tonightsPick.posterPath && (
                  <img src={tmdbImg('w185', result.tonightsPick.posterPath)} alt="" style={{ width: 84, borderRadius: 8 }} />
                )}
                <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                  <span className="tag" style={{ fontSize: 10 }}>Tonight’s Pick</span>
                  <h2 style={{ margin: '0.2rem 0' }}>{result.tonightsPick.title} {result.tonightsPick.year ? `(${result.tonightsPick.year})` : ''}</h2>
                  <small className="muted">
                    {[result.tonightsPick.certification, result.tonightsPick.runtime && `${result.tonightsPick.runtime} min`, result.tonightsPick.rating && `★ ${result.tonightsPick.rating}`, result.tonightsPick.genres.slice(0, 3).join(', ')].filter(Boolean).join(' · ')}
                  </small>
                  {result.tonightsPick.overview && <p style={{ margin: '0.4rem 0 0', fontSize: '0.88rem' }}>{result.tonightsPick.overview}</p>}
                </div>
                <div className="toolbar" style={{ gap: '0.4rem' }}>
                  {result.tonightsPick.playUrl && (
                    <a className="pill pill-white pill-sm" href={result.tonightsPick.playUrl} target="_blank" rel="noreferrer">Play now</a>
                  )}
                  <Link className="pill pill-glass pill-sm" to="/work/$id" params={{ id: result.tonightsPick.workId }}>Details</Link>
                </div>
              </div>

              {result.candidates.length > 1 && (
                <ul className="rows">
                  {result.candidates.slice(1).map((c) => (
                    <li key={c.workId} className="row">
                      <div className="row-main">
                        <Link to="/work/$id" params={{ id: c.workId }} className="row-title">{c.title}{c.year ? ` (${c.year})` : ''}</Link>
                        <small className="muted">{[c.certification, c.runtime && `${c.runtime} min`, c.rating && `★ ${c.rating}`, c.genres.slice(0, 3).join(', ')].filter(Boolean).join(' · ')}</small>
                      </div>
                      {c.playUrl && <a className="pill pill-glass pill-sm" href={c.playUrl} target="_blank" rel="noreferrer">Play</a>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}

      {sessions && sessions.sessions.length > 0 && (
        <section className="panel">
          <h2 style={{ marginTop: 0 }}>Household ballots</h2>
          {sessions.sessions.map((s) => {
            const counts = new Map<string, number>();
            for (const wid of Object.values(s.votes ?? {})) counts.set(wid, (counts.get(wid) ?? 0) + 1);
            return (
              <div key={s.id} className="callout" style={{ marginBottom: '0.6rem' }}>
                <strong style={{ display: 'block', marginBottom: '0.4rem' }}>{s.title}</strong>
                <ul className="rows">
                  {s.candidates.map((c) => {
                    const n = counts.get(c.workId) ?? 0;
                    const isLeader = s.winnerWorkId === c.workId && n > 0;
                    return (
                      <li key={c.workId} className="row">
                        <div className="row-main">
                          <span className="row-title">
                            {c.title}{c.year ? ` (${c.year})` : ''}{' '}
                            {isLeader && <span className="tag" style={{ fontSize: 10 }}>Leading</span>}
                          </span>
                          <small className="muted">{n} vote{n === 1 ? '' : 's'}</small>
                        </div>
                        <button type="button" className="pill pill-glass pill-sm" onClick={() => void castVote(s.id, c.workId)}>Vote</button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
