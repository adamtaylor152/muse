// Import files from any folder: MUSE proposes which title (and episodes) each file is, you correct what's wrong, then
// the files are linked, copied or moved into the library under your naming format.
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { parse } from '@muse/parser';
import type pg from 'pg';
import { ALT_TITLES_SQL, importFile, qualityLabel, refreshHook, VIDEO, workInfo, type ImportMode } from './acquire.ts';
import { logActivity, raise } from './jobs.ts';

export type Proposal = {
  path: string; size: number; quality: string;
  match: { workId: string; title: string; year: number | null; kind: string; season?: number; episodes?: number[]; label: string } | null;
  confidence: 'high' | 'low' | 'none';
  /** Why the match is less than certain, or why there is none. */
  reason: string;
  inLibrary: boolean;
};
export type ImportItem = { path: string; workId: string; season?: number; episodes?: number[] };

const MAX_FILES = 1000;
const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
const sxe = (s: number, eps: number[]) => `S${String(s).padStart(2, '0')}${eps.map((e) => `E${String(e).padStart(2, '0')}`).join('')}`;

async function walk(dir: string, out: string[]): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (out.length >= MAX_FILES) return;
    const full = join(dir, e.name);
    if (e.isDirectory() && !e.name.startsWith('.')) await walk(full, out);
    else if (e.isFile() && VIDEO.test(e.name) && !/(^|[\W_])sample([\W_]|$)/i.test(e.name)) out.push(full);
  }
}

/** Facts for a file: its own name, with a richer parent folder name ("Show.S01.1080p.WEB-DL-GRP/01.mkv") filling the gaps. */
function factsFor(path: string) {
  const own = parse(basename(path, extname(path)));
  const folder = parse(basename(dirname(path)));
  if (own.resolution || !folder.resolution) return { facts: own, folder };
  return { facts: { ...folder, season: own.season ?? folder.season, episodes: own.episodes ?? folder.episodes }, folder };
}

/** Every video file under `dir` (up to 1000), each with the library title and episodes MUSE thinks it is. */
export async function proposeImports(db: pg.Pool, dir: string): Promise<{ files: Proposal[]; truncated: boolean }> {
  const s = await stat(dir).catch(() => undefined);
  if (!s?.isDirectory()) throw Object.assign(new Error(`MUSE can’t see a folder at ${dir}. Check the path from MUSE’s side (inside Docker it may differ).`), { statusCode: 400 });
  const paths: string[] = [];
  await walk(dir, paths);
  paths.sort();
  const known = new Set((await db.query<{ path: string }>(`select path from file where path = any ($1)`, [paths])).rows.map((r) => r.path));
  const { rows: works } = await db.query<{ id: string; kind: string; title: string; year: number | null; titles: string[] }>(
    `select w.id, w.kind, w.title, w.year, array[w.title] || ${ALT_TITLES_SQL} as titles from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.added_at is not null and w.kind in ('movie', 'series')`);
  const byTitle = new Map<string, typeof works>();
  for (const w of works) for (const t of new Set(w.titles.filter(Boolean).map(norm))) byTitle.set(t, [...(byTitle.get(t) ?? []), w]);
  const episodes = new Map<string, Set<string>>(); // workId → "season:episode" it has
  const episodesOf = async (workId: string) => {
    if (!episodes.has(workId)) {
      const { rows } = await db.query<{ k: string }>(`select concat(numbering->'aired'->>'season', ':', numbering->'aired'->>'episode') as k from unit where work_id = $1 and kind = 'episode'`, [workId]);
      episodes.set(workId, new Set(rows.map((r) => r.k)));
    }
    return episodes.get(workId)!;
  };

  const files: Proposal[] = [];
  for (const path of paths) {
    const size = (await stat(path).catch(() => ({ size: 0 }))).size;
    const { facts, folder } = factsFor(path);
    const grand = parse(basename(dirname(dirname(path))));
    const tv = facts.season !== undefined || Boolean(facts.episodes?.length);
    // Only a file named without a title ("S01E02.mkv", "01.mkv") takes it (and the year) from the folders above.
    const own = parse(basename(path, extname(path)));
    const sources = own.title && /\p{L}/u.test(own.title) ? [own] : [folder, grand];
    const named = sources.find((p) => p.title && byTitle.has(norm(p.title)));
    const year = named?.year ?? own.year ?? folder.year;
    const base = { path, size, quality: qualityLabel(facts), inLibrary: known.has(path) };
    const title = named?.title ?? sources.find((p) => p.title)?.title;
    const cands = named ? byTitle.get(norm(named.title))! : [];
    const ofKind = cands.filter((w) => (w.kind === 'series') === tv);
    const pick = [...(ofKind.length ? ofKind : cands)].sort((a, b) => Math.abs((a.year ?? 0) - (year ?? 0)) - Math.abs((b.year ?? 0) - (year ?? 0)))[0];
    if (!pick) {
      files.push({ ...base, match: null, confidence: 'none', reason: title ? `Nothing in your library is called “${title}”. Add the title first, or pick one.` : 'MUSE can’t read a title from this name. Pick one.' });
      continue;
    }
    const match = { workId: pick.id, title: pick.title, year: pick.year, kind: pick.kind };
    if (pick.kind === 'series') {
      const season = facts.season ?? 1;
      const eps = facts.episodes ?? [];
      if (!eps.length) { files.push({ ...base, match: { ...match, label: 'Pick the episode' }, confidence: 'low', reason: 'No episode number in the name.' }); continue; }
      const have = await episodesOf(pick.id);
      const missing = eps.filter((e) => !have.has(`${season}:${e}`));
      files.push({ ...base, match: { ...match, season, episodes: eps, label: sxe(season, eps) }, confidence: missing.length ? 'low' : 'high',
        reason: missing.length ? `${sxe(season, missing)} isn’t in ${pick.title}’s episode list.` : '' });
    } else {
      const off = year !== undefined && pick.year !== null && Math.abs(year - pick.year) > 1;
      files.push({ ...base, match: { ...match, label: pick.year ? `${pick.title} (${pick.year})` : pick.title },
        confidence: year !== undefined && !off ? 'high' : 'low',
        reason: off ? `The name says ${year}, but ${pick.title} is from ${pick.year}.` : year === undefined ? 'No year in the name: check it’s the right film.' : '' });
    }
  }
  return { files, truncated: paths.length >= MAX_FILES };
}

/** Imports the files you confirmed. Each one that fails says why; the others still go in. */
export async function importFiles(db: pg.Pool, items: ImportItem[], mode: ImportMode) {
  const done: string[] = [];
  const failed: string[] = [];
  const works = new Map<string, Awaited<ReturnType<typeof workInfo>>>();
  for (const it of items) {
    if (!works.has(it.workId)) works.set(it.workId, await workInfo(db, it.workId));
    const w = works.get(it.workId);
    const name = basename(it.path);
    if (!w) { failed.push(`${name}: that title is no longer in your library`); continue; }
    const { facts } = factsFor(it.path);
    // Your pick of episodes wins over the name, and isn't re-guessed later.
    const f = it.episodes?.length ? { ...facts, season: it.season ?? facts.season ?? 1, episodes: it.episodes, manual: false } : facts;
    try {
      done.push(await importFile(db, w, it.path, basename(it.path, extname(it.path)), f, mode));
    } catch (err) {
      failed.push(`${name}: ${(err as Error).message}`);
    }
  }
  await logActivity(db, {
    kind: 'imported', workId: works.size === 1 ? items[0]?.workId : null,
    message: `${mode === 'move' ? 'Moved' : 'Imported'} ${done.length} file${done.length === 1 ? '' : 's'} into the library${failed.length ? `; ${failed.length} couldn’t be imported` : ''}`,
    data: { files: done, failed },
  });
  if (failed.length) await raise(db, { kind: 'import-failed', title: `${failed.length} file${failed.length === 1 ? '' : 's'} couldn’t be imported`, detail: failed.slice(0, 10).join('\n'), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `folder-import:${Date.now()}` });
  if (done.length) await refreshHook.refresh?.(db, [...new Set(done.map((p) => dirname(p)))]);
  return { imported: done.length, failed };
}
