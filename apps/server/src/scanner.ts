import { watch, type FSWatcher } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { Tmdb } from '@muse/metadata';
import { parse } from '@muse/parser';
import type pg from 'pg';
import { enqueue, logActivity, raise, resolve } from './jobs.ts';
import { upsertWork, type Alias } from './library.ts';
import { mergeMediaInfo, probeFile, type ProbeRunner } from './mediainfo.ts';
import { mapMusicFiles } from './music.ts';

export type RootFolder = { id: string; path: string; kind: 'movie' | 'series' | 'music' };

const VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|wmv|mov|mpg)$/i;
const AUDIO = /\.(flac|mp3|m4a|aac|ogg|opus|wav|alac|ape|wv|dsf)$/i;
const SAMPLE = /(^|[ ._-])sample([ ._-]|$)/i;

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Aliases embedded in folder names, e.g. "Dune (2021) {tmdb-438631}" or "[imdbid-tt1160419]". */
export function folderAliases(name: string, kind: RootFolder['kind']): Alias[] {
  const ns = kind === 'movie' ? 'movie' : 'series';
  const out: Alias[] = [];
  const tmdb = name.match(/[{[]tmdb(?:id)?[-=](\d+)[}\]]/i);
  const tvdb = name.match(/[{[]tvdb(?:id)?[-=](\d+)[}\]]/i);
  const imdb = name.match(/[{[]imdb(?:id)?[-=](tt\d+)[}\]]/i);
  if (tmdb) out.push({ provider: 'tmdb', namespace: kind === 'movie' ? 'movie' : 'tv', value: tmdb[1]! });
  if (tvdb) out.push({ provider: 'tvdb', namespace: ns, value: tvdb[1]! });
  if (imdb) out.push({ provider: 'imdb', namespace: ns, value: imdb[1]! });
  return out;
}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();

/** Title and year from a folder like "The Expanse (2015)" or "Dune.2021.2160p...". */
export function folderTitle(name: string): { title: string; year?: number } {
  const clean = name.replace(/[{[][^}\]]*[}\]]/g, '').trim();
  const m = clean.match(/^(.*?)[ ._]*\(?((?:19|20)\d{2})\)?$/);
  if (m && m[1]) return { title: m[1].replace(/[._]/g, ' ').trim(), year: Number(m[2]) };
  const p = parse(clean);
  return { title: p.title || clean, year: p.year };
}

async function identify(db: pg.Pool, tmdb: Tmdb | undefined, root: RootFolder, dir: string): Promise<string | undefined> {
  const name = basename(dir);
  const kind = root.kind === 'movie' ? 'movie' : root.kind === 'series' ? 'series' : 'artist';
  const aliases = root.kind === 'music' ? [] : folderAliases(name, root.kind);
  const { title, year } = folderTitle(name);
  if (aliases.length) return (await upsertWork(db, { kind, title, year, aliases, path: dir, rootFolderId: root.id })).id;

  // A work already in the library with the same title and year, not yet tied to a folder.
  const { rows } = await db.query<{ id: string; title: string; year: number | null }>(
    `select id, title, year from work where kind = $1 and path is null and status = 'active' and title % $2 order by similarity(title, $2) desc limit 10`,
    [kind, title],
  );
  const same = rows.find((r) => norm(r.title) === norm(title) && (!year || !r.year || r.year === year));
  if (same) {
    await db.query(`update work set path = $2, root_folder_id = $3, added_at = coalesce(added_at, now()) where id = $1`, [same.id, dir, root.id]);
    return same.id;
  }

  if (root.kind === 'music') {
    const w = await upsertWork(db, { kind, title: name, aliases: [], path: dir, rootFolderId: root.id });
    await enqueue(db, 'identify-artist', { workId: w.id }, { dedupeKey: `identify-artist:${w.id}` });
    return w.id;
  }

  if (tmdb) {
    const type = root.kind === 'movie' ? 'movie' : 'tv';
    const params: Record<string, string> = { query: title };
    if (year) params[type === 'movie' ? 'year' : 'first_air_date_year'] = String(year);
    const res = await tmdb.get<{ results: { id: number; title?: string; name?: string; original_title?: string; original_name?: string; release_date?: string; first_air_date?: string }[] }>(`/search/${type}`, params);
    // Only an exact title match is trusted; anything fuzzier goes to Needs attention for one-click confirmation.
    const hit = res.results.find((r) => [r.title, r.name, r.original_title, r.original_name].some((t) => t && norm(t) === norm(title)));
    if (hit) {
      const date = hit.release_date || hit.first_air_date;
      const work = await upsertWork(db, { kind, title: hit.title ?? hit.name ?? title, year: date ? Number(date.slice(0, 4)) : year, aliases: [{ provider: 'tmdb', namespace: type, value: String(hit.id) }], path: dir, rootFolderId: root.id });
      await enqueue(db, 'refresh-metadata', { workId: work.id }, { dedupeKey: `refresh-metadata:${work.id}` });
      return work.id;
    }
    const guess = res.results[0];
    await raise(db, {
      kind: 'unmatched-folder',
      title: `Couldn’t identify “${name}”`,
      detail: guess ? `Closest match is ${guess.title ?? guess.name} (${(guess.release_date || guess.first_air_date || '').slice(0, 4) || 'no year'}).` : 'No TMDB match found. Rename the folder to “Title (Year)” or match it by hand.',
      actions: [
        ...(guess ? [{ label: `Use ${guess.title ?? guess.name}`, action: 'match-folder', payload: { dir, rootId: root.id, type, tmdbId: guess.id } }] : []),
        { label: 'Ignore', action: 'dismiss' },
      ],
      dedupeKey: `unmatched:${dir}`,
    });
    return undefined;
  }
  // No metadata source configured: keep the title so it shows under Library health, ready to match by hand.
  return (await upsertWork(db, { kind, title, year, aliases: [], path: dir, rootFolderId: root.id })).id;
}

/**
 * Points each episode file at its episode units using the facts stored at import time, in the show's
 * chosen episode order (aired, DVD, or absolute for anime). Files matched by hand are left alone.
 */
export async function mapFileUnits(db: pg.Pool | pg.ClientBase, workId: string) {
  await db.query(
    `update file f set unit_ids = coalesce((
       select array_agg(u.id) from unit u
       where u.work_id = f.work_id and u.kind = 'episode' and case
         when f.facts ? 'absoluteEpisodes' and (not (f.facts ? 'episodes') or w.o = 'absolute')
           then (u.numbering->>'absolute')::int in (select jsonb_array_elements_text(f.facts->'absoluteEpisodes')::int)
         else (u.numbering->w.k->>'season')::int = (f.facts->>'season')::int
           and (u.numbering->w.k->>'episode')::int in (select jsonb_array_elements_text(f.facts->'episodes')::int)
       end
     ), '{}')
     from (select coalesce(metadata->>'ordering', 'aired') as o, case when metadata->>'ordering' = 'dvd' then 'dvd' else 'aired' end as k from work where id = $1) w
     where f.work_id = $1 and (f.facts ? 'episodes' or f.facts ? 'absoluteEpisodes') and not coalesce((f.facts->>'manual')::boolean, false)`,
    [workId],
  );
}

export type ScanResult = { workId?: string; added: number; removed: number; unchanged: number };

/** Scans one title folder: identifies it, records new or changed files, forgets files gone from disk. Never deletes anything on disk. */
export async function scanFolder(db: pg.Pool, tmdb: Tmdb | undefined, root: RootFolder, dir: string, probeRunner?: ProbeRunner): Promise<ScanResult> {
  const result: ScanResult = { added: 0, removed: 0, unchanged: 0 };
  const media = root.kind === 'music' ? AUDIO : VIDEO;
  const files = [];
  for (const p of await walk(dir)) {
    if (!media.test(p)) continue;
    const s = await stat(p).catch(() => undefined);
    if (!s) continue;
    if (SAMPLE.test(basename(p)) && s.size < 300 * 2 ** 20) continue;
    files.push({ path: p, size: s.size, mtime: s.mtime });
  }

  let workId = (await db.query<{ id: string }>(`select id from work where path = $1`, [dir])).rows[0]?.id;
  if (!workId && files.length) workId = await identify(db, tmdb, root, dir);
  if (!workId) return result;
  result.workId = workId;
  await resolve(db, `unmatched:${dir}`);

  const { rows: known } = await db.query<{ path: string; size: string; mtime: Date | null }>(`select path, size, mtime from file where work_id = $1`, [workId]);
  const byPath = new Map(known.map((k) => [k.path, k]));
  const changed: { path: string; size: number; mtime: Date; facts: object }[] = [];
  for (const f of files) {
    const k = byPath.get(f.path);
    byPath.delete(f.path);
    if (k && Number(k.size) === f.size && k.mtime?.getTime() === f.mtime.getTime()) {
      result.unchanged++;
      continue;
    }
    const baseFacts = fileFacts(f.path);
    const probed = await probeFile(f.path, probeRunner).catch(() => null);
    changed.push({ ...f, facts: mergeMediaInfo(baseFacts, probed) });
  }
  if (changed.length) {
    // One statement per title folder, however many episodes it holds.
    await db.query(
      `insert into file (work_id, path, size, mtime, release_title, facts)
       select $1, p, s, m, r, f::jsonb from unnest($2::text[], $3::bigint[], $4::timestamptz[], $5::text[], $6::text[]) as t(p, s, m, r, f)
       on conflict (path) do update set work_id = excluded.work_id, size = excluded.size, mtime = excluded.mtime,
         -- Same size: the same file (touched, or never stamped). Keep the facts from its release name: a renamed file's name has fewer.
         facts = case when file.size = excluded.size then file.facts else excluded.facts end`,
      [workId, changed.map((f) => f.path), changed.map((f) => f.size), changed.map((f) => f.mtime), changed.map((f) => basename(f.path)), changed.map((f) => JSON.stringify(f.facts))],
    );
    result.added = changed.length;
  }
  if (byPath.size) {
    await db.query(`delete from file where path = any ($1::text[])`, [[...byPath.keys()]]);
    result.removed = byPath.size;
  }
  await mapFileUnits(db, workId);
  if (root.kind === 'music') await mapMusicFiles(db, workId);
  return result;
}

/** Facts from the file name, or its folder when the file name says little (e.g. "movie.mkv"). */
export function fileFacts(path: string) {
  const own = parse(basename(path).replace(/\.[^.]+$/, ''));
  return own.resolution || own.episodes ? own : { ...parse(basename(dirname(path))), ...stripEmpty(own) };
}

const stripEmpty = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length) && v !== false));

/** Scans every title folder in a root folder (and loose movie files at its top level are reported, not moved). */
export async function scanRoot(db: pg.Pool, tmdb: Tmdb | undefined, root: RootFolder) {
  const entries = await readdir(root.path, { withFileTypes: true });
  let added = 0, removed = 0, folders = 0;
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const r = await scanFolder(db, tmdb, root, join(root.path, e.name));
    folders++;
    added += r.added;
    removed += r.removed;
  }
  // Folders that disappeared: forget their files (the work stays, now wanted again).
  const gone = await db.query<{ id: string }>(`select id from work where root_folder_id = $1 and path is not null`, [root.id]);
  for (const w of gone.rows) {
    const { rows: [p] } = await db.query<{ path: string }>(`select path from work where id = $1`, [w.id]);
    if (p && !(await stat(p.path).catch(() => undefined))) removed += (await db.query(`delete from file where work_id = $1`, [w.id])).rowCount ?? 0;
  }
  if (added || removed) await logActivity(db, { kind: 'scan', message: `Scanned ${root.path}: ${added} new or changed files, ${removed} gone`, data: { rootId: root.id, folders, added, removed } });
  return { folders, added, removed };
}

/** Watches root folders and queues a scan of just the title folder that changed. */
export function watchRoots(db: pg.Pool, roots: RootFolder[]): () => void {
  const timers = new Map<string, NodeJS.Timeout>();
  const watchers: FSWatcher[] = [];
  for (const root of roots) {
    try {
      watchers.push(watch(root.path, { recursive: true }, (_event, file) => {
        if (!file) return;
        const top = String(file).split(sep)[0];
        if (!top || top.startsWith('.')) return;
        const dir = join(root.path, top);
        clearTimeout(timers.get(dir));
        // Wait for copies to settle before scanning.
        timers.set(dir, setTimeout(() => void enqueue(db, 'scan-folder', { rootId: root.id, dir }, { dedupeKey: `scan-folder:${dir}` }), 5000));
      }));
    } catch {
      // ponytail: unwatchable roots (some network shares) rely on the scheduled full scan.
    }
  }
  return () => {
    watchers.forEach((w) => w.close());
    timers.forEach(clearTimeout);
  };
}

export const isInside = (root: string, p: string) => !relative(root, p).startsWith('..');
