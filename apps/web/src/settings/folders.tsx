import { useState } from 'react';
import { announce, api, bytes, useApi } from '../api.ts';
import { desktopBridge } from '../desktop.ts';
import { reloadLibrary, toast } from '../library.ts';
import { useFocusBack } from '../ui.tsx';
import { Empty, Form, KindTag, LoadError, Panel, StatusPill } from '../settings-primitives.tsx';
import { scanText, useScans } from '../scan-status.tsx';
import { del } from './shared.ts';

// ---------- Library folders ----------
type RootFolderRow = {
  id: string;
  path: string;
  kind: string;
  works: number;
  exists?: boolean;
  readable?: boolean;
  writable?: boolean;
  status?: string;
  error?: string;
  suggestedPath?: string;
};
export function Folders() {
  const { data, error, reload } = useApi<RootFolderRow[]>('/root-folders', ['activity']);
  const { data: storage } = useApi<{
    summary: { totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number };
    roots: { id: string; kind: string; trackedBytes: number; totalBytes: number; freeBytes: number; accessible: boolean }[];
  }>('/storage/overview', ['activity']);
  const [adding, setAdding] = useState(false);
  useFocusBack(adding);
  const [scanningId, setScanningId] = useState<string | null>(null);
  const scans = useScans();
  const scanOf = (id: string) => scans?.folders.find((f) => f.rootId === id);
  const [remapping, setRemapping] = useState<RootFolderRow | null>(null);
  useFocusBack(!!remapping);
  const [remapBusyId, setRemapBusyId] = useState<string | null>(null);
  const [remapPatch, setRemapPatch] = useState<{ seq: number; values: Record<string, string> }>();
  const [pathPatch, setPathPatch] = useState<{ seq: number; values: Record<string, string> }>();
  const desktop = desktopBridge();

  const applyRemap = async (folder: RootFolderRow, nextPath: string) => {
    setRemapBusyId(folder.id);
    try {
      const res = await api<{ path: string; worksUpdated: number; filesUpdated: number; retriedDownloads?: number; writable?: boolean }>(
        `/root-folders/${folder.id}/remap`,
        { json: { path: nextPath } },
      );
      const parts = [`Changed ${folder.path} to ${res.path}`];
      if (res.worksUpdated > 0) parts.push(`${res.worksUpdated} ${res.worksUpdated === 1 ? 'title' : 'titles'} updated`);
      if (res.retriedDownloads && res.retriedDownloads > 0) {
        parts.push(`${res.retriedDownloads} blocked ${res.retriedDownloads === 1 ? 'download' : 'downloads'} queued for import`);
      }
      if (res.writable === false) parts.push('the folder is read-only, so check its permissions');
      toast(`${parts.join(' · ')}.`);
      setRemapping(null);
      setRemapPatch(undefined);
      reload();
      void reloadLibrary();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setRemapBusyId((cur) => (cur === folder.id ? null : cur));
    }
  };

  const lensStats = (() => {
    const roots = storage?.roots ?? [];
    if (!roots.length) return null;
    const movieBytes = roots.filter((r) => r.kind === 'movie').reduce((s, r) => s + r.trackedBytes, 0);
    const tvBytes = roots.filter((r) => r.kind === 'series').reduce((s, r) => s + r.trackedBytes, 0);
    const musicBytes = roots.filter((r) => r.kind === 'music').reduce((s, r) => s + r.trackedBytes, 0);
    const totalTracked = movieBytes + tvBytes + musicBytes;
    const totalVol = storage?.summary.totalBytes ?? 0;
    const denom = Math.max(totalVol, totalTracked, 1);
    return {
      movieBytes,
      tvBytes,
      musicBytes,
      freeBytes: storage?.summary.freeBytes ?? 0,
      totalVol,
      moviePct: (movieBytes / denom) * 100,
      tvPct: (tvBytes / denom) * 100,
      musicPct: (musicBytes / denom) * 100,
    };
  })();

  return (
    <Panel
      title="Library folders" bare
      lede="The folders your movies, shows and music are in."
      actions={
        <>
          <a className="pill pill-white" href="#/library-import">Import existing library</a>
          {!adding && <button className="pill pill-glass" onClick={() => { setPathPatch(undefined); setAdding(true); }}>Add a folder</button>}
        </>
      }
    >
      {lensStats && lensStats.totalVol > 0 && (
        <div className="st-lens-wrap" role="group" aria-label="Library storage breakdown">
          <div className="st-lens-top">
            <strong>Space used by your library</strong>
            <span className="muted tabular">{bytes(lensStats.freeBytes)} free of {bytes(lensStats.totalVol)}</span>
          </div>
          <div className="st-lens-bar" role="presentation">
            {lensStats.moviePct > 0 && <div className="st-lens-seg-movie" style={{ width: `${Math.max(1.5, lensStats.moviePct)}%` }} />}
            {lensStats.tvPct > 0 && <div className="st-lens-seg-tv" style={{ width: `${Math.max(1.5, lensStats.tvPct)}%` }} />}
            {lensStats.musicPct > 0 && <div className="st-lens-seg-music" style={{ width: `${Math.max(1.5, lensStats.musicPct)}%` }} />}
          </div>
          <div className="st-lens-legend tabular">
            <span><i className="st-lens-seg-movie" />Movies · {bytes(lensStats.movieBytes)}</span>
            <span><i className="st-lens-seg-tv" />TV · {bytes(lensStats.tvBytes)}</span>
            <span><i className="st-lens-seg-music" />Music · {bytes(lensStats.musicBytes)}</span>
          </div>
        </div>
      )}
      {data && data.length > 0 ? (
        <ul className="rows">
          {data.map((r) => (
            <li key={r.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  <KindTag kind={r.kind} />
                  <code>{r.path}</code>
                  {r.readable === false && <StatusPill tone="bad">{r.exists === false ? 'Not mounted' : 'Unreadable'}</StatusPill>}
                  {r.readable !== false && r.writable === false && <StatusPill tone="warn">Read-only</StatusPill>}
                </span>
                {scanOf(r.id)
                  ? <small className="muted">{{ movie: 'Movies', series: 'TV', music: 'Music' }[r.kind]}. <span className="sr-only" role="status">Scanning.</span> {scanText(scanOf(r.id)!)}</small>
                  : <small className="muted">{{ movie: 'Movies', series: 'TV', music: 'Music' }[r.kind]}, {r.works} {r.works === 1 ? 'title' : 'titles'}</small>}
                {r.error && <small className="s-problem">{r.error}</small>}
              </div>
              <div className="row-actions">
                {r.suggestedPath && r.readable === false && (
                  <button
                    className="pill pill-glass pill-sm"
                    disabled={remapBusyId === r.id}
                    onClick={() => void applyRemap(r, r.suggestedPath!)}
                  >
                    {remapBusyId === r.id ? 'Changing…' : `Use ${r.suggestedPath}`}
                  </button>
                )}
                <button className="pill pill-glass pill-sm" disabled={scanningId === r.id || r.readable === false} onClick={async () => {
                  setScanningId(r.id);
                  try { await api(`/root-folders/${r.id}/scan`, { method: 'POST' }); announce('activity'); }
                  catch (e) { toast((e as Error).message); }
                  finally { setScanningId((cur) => (cur === r.id ? null : cur)); }
                }}>{scanningId === r.id ? 'Scanning…' : 'Scan now'}</button>
                <a className="pill pill-glass pill-sm" href={`#/library-import?path=${encodeURIComponent(r.path)}&kind=${r.kind}`}>Review and import</a>
                <details className="row-more">
                  <summary className="pill pill-glass pill-sm">More</summary>
                  <div className="row-more-menu">
                    {desktop && r.readable !== false && <button className="pill pill-glass pill-sm" onClick={() => void desktop.openPath(r.path)}>Show folder</button>}
                    <button
                      className="pill pill-glass pill-sm"
                      onClick={(e) => {
                        e.currentTarget.closest('details')?.removeAttribute('open');
                        setRemapping(r);
                        setRemapPatch({ seq: (remapPatch?.seq ?? 0) + 1, values: { path: r.suggestedPath ?? r.path } });
                      }}
                    >
                      Change path
                    </button>
                    <button className="pill pill-glass pill-sm pill-danger" onClick={() => del(`/root-folders/${r.id}`, r.path, reload)}>Remove</button>
                  </div>
                </details>
              </div>
            </li>
          ))}
        </ul>
      ) : data ? (
        <Empty>No folders yet. Add the folder your films, shows or music are in. Muse scans it, matches each title and plays the files.</Empty>
      ) : error ? (
        <LoadError what="your library folders" error={error} retry={reload} />
      ) : null}
      {scans && scans.matching > 0 && <p className="muted" role="status">Fetching details and artwork for {scans.matching} {scans.matching === 1 ? 'title' : 'titles'}.</p>}
      {remapping && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Change the path of <code>{remapping.path}</code></strong>
            {desktop && (
              <button
                type="button"
                className="pill pill-glass pill-sm"
                onClick={async () => {
                  const chosen = await desktop.pickFolder(remapPatch?.values.path || undefined);
                  if (chosen) setRemapPatch((prev) => ({ seq: (prev?.seq ?? 0) + 1, values: { path: chosen } }));
                }}
              >
                Choose folder…
              </button>
            )}
          </div>
          <p className="settings-note">
            Points the {remapping.works} {remapping.works === 1 ? 'title' : 'titles'} in this folder at the new path and retries any downloads that were waiting on it.
          </p>
          <Form
            submit="Change path"
            onCancel={() => { setRemapping(null); setRemapPatch(undefined); }}
            patch={remapPatch}
            initial={{ path: remapping.suggestedPath ?? remapping.path }}
            fields={[
              { name: 'path', label: 'New path as Muse 360 sees it', placeholder: '/data/media/movies', required: true, mono: true },
            ]}
            onSubmit={async (v) => { if (v.path) await applyRemap(remapping, v.path); }}
          />
        </div>
      )}
      {adding && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Add a library folder</strong>
            {desktop && (
              <button
                type="button"
                className="pill pill-glass pill-sm"
                onClick={async () => {
                  const chosen = await desktop.pickFolder(pathPatch?.values.path || undefined);
                  if (chosen) setPathPatch((prev) => ({ seq: (prev?.seq ?? 0) + 1, values: { path: chosen } }));
                }}
              >
                Choose folder…
              </button>
            )}
          </div>
          <Form
            submit="Add folder"
            onCancel={() => { setAdding(false); setPathPatch(undefined); }}
            patch={pathPatch}
            fields={[
              { name: 'path', label: 'Folder', placeholder: desktop ? 'Choose a folder or type its full path' : '/media/movies', required: true, mono: true },
              { name: 'kind', label: 'Holds', type: 'select', options: [['movie', 'Movies'], ['series', 'TV shows'], ['music', 'Music']] },
            ]}
            onSubmit={async (v) => { await api('/root-folders', { json: v }); toast(`Added ${v.path}. Scanning it now.`); setAdding(false); setPathPatch(undefined); reload(); void reloadLibrary(); announce('activity'); }}
          />
        </div>
      )}
    </Panel>
  );
}
