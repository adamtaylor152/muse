// Library cleanup: more than one copy of the same movie or episode (same version and edition), from MUSE's own files
// and from what Plex and Jellyfin hold. The title's Quality Target picks the copy to keep; the rest go to the recycle
// folder, undoable from Activity. Nothing moves without a click.
import { stat } from 'node:fs/promises';
import { basename, dirname, sep } from 'node:path';
import type { Release } from '@muse/parser';
import { rank, type Candidate } from '@muse/quality';
import type pg from 'pg';
import { qualityLabel, recycle, refreshHook, targetFor } from './acquire.ts';
import { logActivity } from './jobs.ts';
import { fromServerPath, type FolderMapping } from './routes-mediaserver.ts';
import { fileFacts } from './scanner.ts';

type Facts = Release & { version?: string };
type Copy = { path: string; size: number; workId: string; unitIds: string[]; title: string; facts: Facts; fileId?: string; inFolder: boolean };
export type CopyOut = { path: string; size: number; quality: string; servers: string[]; inLibrary: boolean };
export type DuplicateGroup = { id: string; workId: string; title: string; year: number | null; label: string; keep: CopyOut; remove: (CopyOut & { why: string })[] };

const inside = (dir: string | null, p: string) => Boolean(dir) && p.startsWith(dir + sep);

/**
 * What a file's own name says it holds beyond the title: episode numbers (a series pack filed under a movie) and a part
 * marker (CD1, Disc 2, Part 2, pt2). Files that differ here are different content, never copies of each other.
 */
export function contentKey(path: string, facts: Pick<Facts, 'season' | 'episodes' | 'absoluteEpisodes'>) {
  const part = /(?:^|[^a-z])(?:cd|dis[ck]|part|pt)[ ._-]?(\d{1,2})(?!\d)/i.exec(basename(path))?.[1];
  return [facts.season ?? '', (facts.episodes ?? []).join('-'), (facts.absoluteEpisodes ?? []).join('-'), part ? Number(part) : ''].join('/');
}

/**
 * Every set of copies of one movie or episode. A copy only joins a group when it holds exactly the same episodes, so
 * removing it never loses one (a season pack next to single episodes is left alone); likewise files whose names carry
 * different episode or part numbers (see contentKey). Media server copies count only
 * when MUSE can reach the file through the folder mappings.
 * ponytail: reads every movie and episode file in one go; fine to a few hundred thousand, page by title if it isn't.
 */
export async function findDuplicates(db: pg.Pool): Promise<DuplicateGroup[]> {
  const [{ rows: files }, { rows: items }] = await Promise.all([
    db.query<{ id: string; path: string; size: number; work_id: string; unit_ids: string[]; title: string; facts: Facts; work_path: string | null }>(
      `select f.id, f.path, f.size::float8 as size, f.work_id, f.unit_ids, coalesce(f.release_title, '') as title, f.facts, w.path as work_path
       from file f join work w on w.id = f.work_id where w.kind in ('movie', 'series') and f.extra is null and (w.kind = 'movie' or cardinality(f.unit_ids) > 0)`),
    db.query<{ server: string; folders: FolderMapping[] | null; work_id: string; unit_id: string | null; path: string; work_path: string | null }>(
      `select m.name as server, m.settings->'folders' as folders, i.work_id, i.unit_id, p.path, w.path as work_path
       from media_item i join media_server m on m.id = i.server_id join work w on w.id = i.work_id cross join unnest(i.files) as p(path)
       where i.type = 'movie' or (i.type = 'episode' and i.unit_id is not null)`),
  ]);

  const copies = new Map<string, Copy>(files.map((f) => [f.path, {
    path: f.path, size: f.size, workId: f.work_id, unitIds: f.unit_ids, title: f.title || basename(f.path), facts: f.facts, fileId: f.id, inFolder: inside(f.work_path, f.path),
  }]));
  const servers = new Map<string, Set<string>>();
  const extra = new Map<string, { workId: string; unitIds: string[]; workPath: string | null }>();
  for (const i of items) {
    const path = fromServerPath(i.path, i.folders ?? []);
    (servers.get(path) ?? servers.set(path, new Set()).get(path)!).add(i.server);
    if (!copies.has(path) && !extra.has(path)) extra.set(path, { workId: i.work_id, unitIds: i.unit_id ? [i.unit_id] : [], workPath: i.work_path });
  }
  for (const [path, e] of extra) {
    const s = await stat(path).catch(() => undefined);
    if (s?.isFile()) copies.set(path, { path, size: s.size, workId: e.workId, unitIds: e.unitIds, title: basename(path), facts: fileFacts(path), inFolder: inside(e.workPath, path) });
  }

  const groups = [...Map.groupBy(copies.values(), (c) => [c.workId, [...c.unitIds].sort().join(','), c.facts.version ?? '', c.facts.edition ?? '', contentKey(c.path, c.facts)].join('|'))]
    .filter(([, g]) => g.length > 1);
  if (!groups.length) return [];
  const ids = groups.map(([, g]) => g[0]!);
  const [{ rows: works }, { rows: units }] = await Promise.all([
    db.query<{ id: string; title: string; year: number | null }>(`select id, title, year from work where id = any ($1::uuid[])`, [[...new Set(ids.map((c) => c.workId))]]),
    db.query<{ id: string; season: number | null; episode: number | null }>(
      `select id, (numbering->'aired'->>'season')::int as season, (numbering->'aired'->>'episode')::int as episode from unit where id = any ($1::uuid[])`, [ids.flatMap((c) => c.unitIds)]),
  ]);
  const out = (c: Copy): CopyOut => ({ path: c.path, size: c.size, quality: qualityLabel(c.facts) || 'Unknown quality', servers: [...(servers.get(c.path) ?? [])].sort(), inLibrary: Boolean(c.fileId) });

  const result: DuplicateGroup[] = [];
  for (const [id, group] of groups) {
    const first = group[0]!;
    const target = await targetFor(db, first.workId, first.facts.version ?? null);
    // Ties keep the copy in the title's own folder, then the larger one: rank() leaves equal copies in this order.
    group.sort((a, b) => Number(b.inFolder) - Number(a.inFolder) || Number(Boolean(b.fileId)) - Number(Boolean(a.fileId)) || b.size - a.size);
    const byCandidate = new Map<Candidate, Copy>(group.map((c) => [{ release: c.facts, title: c.title, sizeBytes: c.size }, c]));
    const [best, ...rest] = rank([...byCandidate.keys()], target);
    const keep = byCandidate.get(best!.candidate)!;
    const eps = first.unitIds.map((u) => units.find((x) => x.id === u)).filter((u) => u?.episode != null)
      .map((u) => `S${String(u!.season).padStart(2, '0')}E${String(u!.episode).padStart(2, '0')}`);
    const w = works.find((x) => x.id === first.workId);
    result.push({
      id, workId: first.workId, title: w?.title ?? '', year: w?.year ?? null,
      label: [eps.join(' '), first.facts.edition].filter(Boolean).join(', '),
      keep: out(keep),
      remove: rest.map((r) => {
        const c = byCandidate.get(r.candidate)!;
        const tie = keep.inFolder && !c.inFolder ? 'Same quality; the kept copy is in the title’s own folder'
          : keep.size > c.size ? 'Same quality; the kept copy is larger' : 'Same quality as the kept copy';
        const why = !r.accepted ? `Doesn’t meet your quality target: ${(r.rejections[0] ?? 'ranked lower').replace(/^./, (ch) => ch.toLowerCase())}`
          : r.verdict.includes('has more seeders or is newer') ? tie : r.verdict.replace('Passed over: the chosen release', 'The kept copy');
        return { ...out(c), why };
      }),
    });
  }
  return result.sort((a, b) => a.title.localeCompare(b.title) || a.label.localeCompare(b.label));
}

/**
 * Moves the extra copies to the recycle folder: all of them, or only the paths given (which must still be extras when
 * looked at again, never a kept copy). One undoable Activity entry per title; media servers rescan the folders.
 */
export async function removeDuplicates(db: pg.Pool, only?: string[]) {
  const groups = await findDuplicates(db);
  const want = only && new Set(only);
  const { rows: roots } = await db.query<{ path: string }>(`select path from root_folder`);
  let removed = 0, freed = 0;
  const dirs = new Set<string>();
  for (const [workId, gs] of Map.groupBy(groups, (g) => g.workId)) {
    const moves: { from: string; to: string }[] = [];
    for (const c of gs.flatMap((g) => g.remove).filter((c) => !want || want.has(c.path))) {
      const root = roots.find((r) => inside(r.path, c.path))?.path ?? null;
      moves.push({ from: await recycle(db, c.path, root), to: c.path });
      await db.query(`delete from file where path = $1`, [c.path]);
      dirs.add(dirname(c.path));
      removed++;
      freed += c.size;
    }
    if (moves.length) {
      await logActivity(db, {
        kind: 'cleanup', workId, message: `Moved ${moves.length === 1 ? 'an extra copy' : `${moves.length} extra copies`} of ${gs[0]!.title} to the recycle folder, keeping the best one`,
        undo: { action: 'rename-back', moves },
      });
    }
  }
  if (dirs.size) await refreshHook.refresh?.(db, [...dirs]);
  return { removed, freedBytes: freed };
}
