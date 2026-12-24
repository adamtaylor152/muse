// What Muse is doing with the library folders right now. A first scan can take minutes, and until it ends the library
// pages have nothing to show, so they carry this line instead of looking empty.
import { useEffect, useRef } from 'react';
import { useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { reloadLibrary } from './library.ts';

export type FolderScan = { rootId: string; path: string; kind: 'movie' | 'series' | 'music'; state: 'queued' | 'running'; done: number | null; total: number | null; titles: number };
type Scans = { folders: FolderScan[]; matching: number };

const titles = (n: number) => `${n} ${n === 1 ? 'title' : 'titles'}`;

/** One folder's progress in words: "12 of 40 folders read, 12 titles so far". */
export const scanText = (f: FolderScan) =>
  f.state === 'queued' ? 'Waiting to be scanned'
    : f.total ? `Scanning: ${f.done} of ${f.total} folders read, ${titles(f.titles)} so far`
    : `Scanning, ${titles(f.titles)} so far`;

/** Folder scans in progress, for an admin. Asks often while something is running and rarely when nothing is. */
export function useScans(): Scans | undefined {
  const admin = canDo(useMe(), 'admin');
  const { data, reload } = useApi<Scans>(admin ? '/library/scans' : null, ['activity']);
  const busy = Boolean(data && (data.folders.length || data.matching));
  useEffect(() => {
    if (!admin) return;
    const t = setInterval(() => { if (!document.hidden) void reload(); }, busy ? 3000 : 20000);
    return () => clearInterval(t);
  }, [admin, busy, reload]);
  // The library pages read a cached index: refresh it as titles arrive and once more when the work ends.
  const seen = useRef('');
  const mark = data ? `${data.folders.map((f) => f.titles).join()}:${data.matching}` : '';
  useEffect(() => {
    if (seen.current && seen.current !== mark) void reloadLibrary();
    seen.current = mark;
  }, [mark]);
  return data;
}

/** The status line. `kind` keeps it to one library's folders (the Movies page has no use for the music scan). */
export function ScanStatus({ kind }: { kind?: FolderScan['kind'] }) {
  const scans = useScans();
  const folders = scans?.folders.filter((f) => !kind || f.kind === kind) ?? [];
  if (!folders.length && !scans?.matching) return null;
  return (
    <div className="scan-status">
      {/* Read out once when a scan starts or ends, not at every count. */}
      <p className="sr-only" role="status">{folders.length ? `Scanning ${folders.length === 1 ? folders[0]!.path : `${folders.length} folders`}` : 'Fetching details and artwork'}</p>
      {folders.map((f) => <p key={f.rootId}><code>{f.path}</code> <span>{scanText(f)}</span></p>)}
      {scans!.matching > 0 && <p>Fetching details and artwork for {titles(scans!.matching)}. They appear here as each one is matched.</p>}
    </div>
  );
}
