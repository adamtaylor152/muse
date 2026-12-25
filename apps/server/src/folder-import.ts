// Import files from any folder (movies, TV episodes, and music albums): MUSE proposes which title (and episodes)
// each file is, warns if a better copy already exists, you correct what's wrong, then the files are linked, copied
// or moved into the library under your naming format.
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { parse } from '@muse/parser';
import { parseMusic } from '@muse/quality';
import type pg from 'pg';
import { AUDIO, importFile, plannedPath, qualityLabel, refreshHook, TITLES_SQL, VIDEO, workInfo, type ImportMode } from './acquire.ts';
import { logActivity, raise } from './jobs.ts';
import { canonicalize, extractAfterDashFallback, stripMoviePackPrefix, stripOrderPrefix, stripSplitPartSuffix, stripTrailingGenreSuffix } from './library-import.ts';
import { mapMusicFiles } from './music.ts';

export type Proposal = {
  path: string;
  size: number;
  mediaKind: 'video' | 'audio';
  quality: string;
  existingQuality?: string | null;
  downgradeWarning?: string | null;
  match: { workId: string; title: string; year: number | null; kind: string; season?: number; episodes?: number[]; label: string } | null;
  confidence: 'high' | 'low' | 'none';
  /** Why the match is less than certain, or why there is none. */
  reason: string;
  inLibrary: boolean;
};
/** `fileId`: a file the library already lists, moving to another title. What is known about it goes with it. */
export type ImportItem = { path: string; workId: string; season?: number; episodes?: number[]; fileId?: string };
type FileFacts = Parameters<typeof importFile>[4];

const MAX_FILES = 1000;
const norm = (s: string) => canonicalize(s).replace(/^the\s+/, '').trim();
const sxe = (s: number, eps: number[]) => `S${String(s).padStart(2, '0')}${eps.map((e) => `E${String(e).padStart(2, '0')}`).join('')}`;
const RES_RANK: Record<string, number> = { '2160p': 4, '1080p': 3, '720p': 2, '576p': 1, '480p': 1 };

async function walk(dir: string, out: string[]): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (out.length >= MAX_FILES) return;
    const full = join(dir, e.name);
    if (e.isDirectory() && !e.name.startsWith('.')) await walk(full, out);
    else if (e.isFile() && (VIDEO.test(e.name) || AUDIO.test(e.name)) && !/(^|[\W_])sample([\W_]|$)/i.test(e.name)) out.push(full);
  }
}

/** Facts for a file: its own name, with a richer parent folder name ("Show.S01.1080p.WEB-DL-GRP/01.mkv") filling the gaps. */
function factsFor(path: string) {
  const own = parse(basename(path, extname(path)));
  const folder = parse(basename(dirname(path)));
  if (own.resolution || !folder.resolution) return { facts: own, folder };
  return { facts: { ...folder, season: own.season ?? folder.season, episodes: own.episodes ?? folder.episodes }, folder };
}

function musicQualityLabel(path: string): string {
  const ext = extname(path).replace(/^\./, '').toUpperCase();
  const mf = parseMusic(`${basename(dirname(path))} ${basename(path)}`);
  if (mf.formats.includes('flac-24bit')) return mf.sampleRateKhz ? `FLAC 24-bit ${mf.sampleRateKhz}kHz` : 'FLAC 24-bit';
  if (mf.formats.includes('flac')) return 'FLAC';
  if (mf.formats.includes('alac')) return 'ALAC';
  if (mf.bitrateKbps) return `${ext || 'Audio'} ${mf.bitrateKbps}kbps`;
  return ext || 'Audio';
}

/** Every video and audio file under `dir` (up to 1000), each with the library title and episodes MUSE thinks it is. */
export async function proposeImports(db: pg.Pool, dir: string): Promise<{ files: Proposal[]; truncated: boolean }> {
  const s = await stat(dir).catch(() => undefined);
  if (!s?.isDirectory()) throw Object.assign(new Error(`MUSE can’t see a folder at ${dir}. Check the path from MUSE’s side (inside Docker it may differ).`), { statusCode: 400 });
  const paths: string[] = [];
  await walk(dir, paths);
  paths.sort();
  const known = new Set((await db.query<{ path: string }>(`select path from file where path = any ($1)`, [paths])).rows.map((r) => r.path));
  const { rows: works } = await db.query<{ id: string; kind: string; title: string; year: number | null; artistName: string | null; titles: string[] }>(
    `select w.id, w.kind, w.title, w.year, w.metadata->>'artistName' as "artistName", ${TITLES_SQL} as titles from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.added_at is not null and w.kind in ('movie', 'series', 'album')`);
  const byTitle = new Map<string, typeof works>();
  const albums: typeof works = [];
  for (const w of works) {
    if (w.kind === 'album') { albums.push(w); continue; }
    for (const t of new Set(w.titles.filter(Boolean).map(norm))) byTitle.set(t, [...(byTitle.get(t) ?? []), w]);
  }
  const episodes = new Map<string, Set<string>>(); // workId → "season:episode" it has
  const episodesOf = async (workId: string) => {
    if (!episodes.has(workId)) {
      const { rows } = await db.query<{ k: string }>(`select concat(numbering->'aired'->>'season', ':', numbering->'aired'->>'episode') as k from unit where work_id = $1 and kind = 'episode'`, [workId]);
      episodes.set(workId, new Set(rows.map((r) => r.k)));
    }
    return episodes.get(workId)!;
  };
  const existingMovieFile = new Map<string, { quality: string; res: string | null }>();
  const { rows: existingMovies } = await db.query<{ work_id: string; facts: ReturnType<typeof parse> }>(
    `select f.work_id, f.facts from file f join work w on w.id = f.work_id where w.kind = 'movie' and coalesce(f.facts->>'version', '') = '' order by f.size desc`,
  );
  for (const r of existingMovies) {
    if (!existingMovieFile.has(r.work_id)) existingMovieFile.set(r.work_id, { quality: qualityLabel(r.facts), res: r.facts.resolution ?? null });
  }

  const files: Proposal[] = [];
  for (const path of paths) {
    const size = (await stat(path).catch(() => ({ size: 0 }))).size;
    if (AUDIO.test(path)) {
      const albumFolder = norm(basename(dirname(path)).replace(/\(?\b(19|20)\d{2}\b\)?/g, '').replace(/\[[^\]]*\]/g, ''));
      const artistFolder = norm(basename(dirname(dirname(path))));
      const albumMatch =
        albums.find((a) => norm(a.title) === albumFolder && (!a.artistName || norm(a.artistName) === artistFolder))
        ?? albums.find((a) => norm(a.title) === albumFolder)
        ?? albums.find((a) => albumFolder.includes(norm(a.title)) && a.artistName && (artistFolder.includes(norm(a.artistName)) || albumFolder.includes(norm(a.artistName))));
      const base = { path, size, mediaKind: 'audio' as const, quality: musicQualityLabel(path), inLibrary: known.has(path) };
      if (!albumMatch) {
        files.push({ ...base, match: null, confidence: 'none', reason: 'No matching album in your library. Add the artist or album first, or pick one.' });
        continue;
      }
      files.push({
        ...base,
        match: {
          workId: albumMatch.id,
          title: albumMatch.title,
          year: albumMatch.year,
          kind: 'album',
          label: albumMatch.artistName ? `${albumMatch.artistName} — ${albumMatch.title}` : albumMatch.title,
        },
        confidence: norm(albumMatch.title) === albumFolder ? 'high' : 'low',
        reason: norm(albumMatch.title) === albumFolder ? '' : 'Matched from folder name — double-check the album.',
      });
      continue;
    }

    const { facts, folder } = factsFor(path);
    const grand = parse(basename(dirname(dirname(path))));
    const tv = facts.season !== undefined || Boolean(facts.episodes?.length);
    // Only a file named without a title ("S01E02.mkv", "01.mkv") takes it (and the year) from the folders above.
    const own = parse(basename(path, extname(path)));
    const sources = own.title && /\p{L}/u.test(own.title) ? [own] : [folder, grand];
    const resolveTitleHit = (rawTitle?: string): string | undefined => {
      if (!rawTitle) return undefined;
      if (byTitle.has(norm(rawTitle))) return norm(rawTitle);
      const pack = stripMoviePackPrefix(rawTitle);
      const cleaned = stripTrailingGenreSuffix(stripSplitPartSuffix(stripOrderPrefix(pack.stripped).stripped)).stripped;
      if (cleaned && byTitle.has(norm(cleaned))) return norm(cleaned);
      if (pack.packName && cleaned && byTitle.has(norm(`${pack.packName} ${cleaned}`))) return norm(`${pack.packName} ${cleaned}`);
      const loose = cleaned.match(/^\s*(?!007\b)\d{1,3}\s+(.+)$/)?.[1]?.trim();
      if (loose && byTitle.has(norm(loose))) return norm(loose);
      const afterDash = extractAfterDashFallback(cleaned);
      if (afterDash && byTitle.has(norm(afterDash))) return norm(afterDash);
      return undefined;
    };
    const named = sources.find((p) => Boolean(resolveTitleHit(p.title)));
    const namedKey = resolveTitleHit(named?.title);
    const year = named?.year ?? own.year ?? folder.year;
    const base = { path, size, mediaKind: 'video' as const, quality: qualityLabel(facts), inLibrary: known.has(path) };
    const title = named?.title ?? sources.find((p) => p.title)?.title;
    const cands = namedKey ? byTitle.get(namedKey)! : [];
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
      const existing = existingMovieFile.get(pick.id);
      const existingRank = existing?.res ? (RES_RANK[existing.res] ?? 0) : 0;
      const incomingRank = facts.resolution ? (RES_RANK[facts.resolution] ?? 0) : 0;
      const downgradeWarning = existing && existingRank > incomingRank ? `Library already has ${existing.quality} (importing this is lower resolution)` : null;
      files.push({
        ...base,
        existingQuality: existing?.quality ?? null,
        downgradeWarning,
        match: { ...match, label: pick.year ? `${pick.title} (${pick.year})` : pick.title },
        confidence: year !== undefined && !off ? 'high' : 'low',
        reason: off ? `The name says ${year}, but ${pick.title} is from ${pick.year}.` : year === undefined ? 'No year in the name: check it’s the right film.' : '',
      });
    }
  }
  return { files, truncated: paths.length >= MAX_FILES };
}

/**
 * Why a file cannot move to this title, or undefined when it can. An import puts the file it is given in place of the
 * copy the title has, which is right for a better release and wrong for a move: that copy would go to the recycle bin.
 */
export async function moveRefused(db: pg.Pool, it: { path: string; facts: FileFacts; workId: string; season?: number; episodes?: number[] }): Promise<string | undefined> {
  const w = await workInfo(db, it.workId);
  if (!w) return 'That title is no longer in the library';
  let units: string[] = [];
  if (w.kind === 'series') {
    const eps = [...new Set(it.episodes ?? [])];
    const { rows } = await db.query<{ id: string }>(
      `select id from unit where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = $2 and (numbering->'aired'->>'episode')::int = any ($3::int[])`, [it.workId, it.season ?? 1, eps]);
    if (!eps.length || rows.length < eps.length) return `${w.title} has no ${sxe(it.season ?? 1, eps)} in its episode list`;
    units = rows.map((r) => r.id);
  }
  const facts = w.kind === 'series' ? { ...it.facts, season: it.season ?? 1, episodes: it.episodes } : it.facts;
  const to = await plannedPath(db, w, facts, extname(it.path));
  const paths = to ? [to, join(dirname(to), basename(it.path))] : [];
  const { rows: [have] } = await db.query<{ path: string }>(
    `select path from file where path <> $1 and (path = any ($2::text[]) or (work_id = $3 and extra is null
       and ($4 = 'movie' or unit_ids && $5::uuid[]) and coalesce(facts->>'version', '') = $6)) limit 1`,
    [it.path, paths, it.workId, w.kind, units, it.facts.version ?? '']);
  if (have) return `${w.title} already has ${w.kind === 'movie' ? 'a copy' : 'a file for that episode'}: ${basename(have.path)}. Delete that file or move it first, so it is not replaced`;
  // A file on disk the library does not list yet would be overwritten just the same.
  for (const p of paths) if (p !== it.path && await stat(p).catch(() => undefined)) return `There is already a file called ${basename(p)} in that title’s folder. Scan the library first`;
  return undefined;
}

/** Imports the files you confirmed. Each one that fails says why; the others still go in. */
export async function importFiles(db: pg.Pool, items: ImportItem[], mode: ImportMode) {
  const done: string[] = [];
  const failed: string[] = [];
  const musicWorks = new Set<string>();
  const works = new Map<string, Awaited<ReturnType<typeof workInfo>>>();
  for (const it of items) {
    if (!works.has(it.workId)) works.set(it.workId, await workInfo(db, it.workId));
    const w = works.get(it.workId);
    const name = basename(it.path);
    if (!w) { failed.push(`${name}: that title is no longer in your library`); continue; }
    const { rows: [listed] } = it.fileId ? await db.query<{ path: string; facts: FileFacts }>(`select path, facts from file where id = $1 and work_id <> $2`, [it.fileId, it.workId]) : { rows: [] };
    if (it.fileId && !listed) continue; // moved already, or no longer in the library
    if (listed) {
      const no = await moveRefused(db, { ...it, path: listed.path, facts: listed.facts }); // asked again: the title may have got a copy since
      if (no) { failed.push(`${name}: ${no}`); continue; }
      it.path = listed.path; // renamed while this waited
    }
    const facts: FileFacts = listed ? { ...listed.facts, manual: false } : factsFor(it.path).facts;
    // Your pick of episodes wins over the name; canonicalMapped prevents XEM from double-translating it during mapFileUnits.
    const f = it.episodes?.length ? { ...facts, season: it.season ?? facts.season ?? 1, episodes: it.episodes, manual: false, canonicalMapped: true } : facts;
    try {
      const to = await importFile(db, w, it.path, basename(it.path, extname(it.path)), f, mode);
      done.push(to);
      // The row it had carries on in the new place, so markers set by hand stay with the file. Only now that it is there.
      if (listed) await db.query(
        `with n as (delete from file where path = $2 and id <> $1 returning *)
         update file f set work_id = n.work_id, path = n.path, size = n.size, mtime = n.mtime, unit_ids = n.unit_ids, facts = n.facts from n where f.id = $1`, [it.fileId, to]);
      if (w.kind === 'album' || w.kind === 'artist') musicWorks.add(w.id);
    } catch (err) {
      failed.push(`${name}: ${(err as Error).message}`);
    }
  }
  if (!done.length && !failed.length) return { imported: 0, failed };
  for (const mw of musicWorks) await mapMusicFiles(db, mw).catch(() => {});
  await logActivity(db, {
    kind: 'imported', workId: works.size === 1 ? items[0]?.workId : null,
    message: `${mode === 'move' ? 'Moved' : 'Imported'} ${done.length} file${done.length === 1 ? '' : 's'} into the library${failed.length ? `; ${failed.length} couldn’t be imported` : ''}`,
    data: { files: done, failed },
  });
  if (failed.length) await raise(db, { kind: 'import-failed', title: `${failed.length} file${failed.length === 1 ? '' : 's'} couldn’t be imported`, detail: failed.slice(0, 10).join('\n'), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `folder-import:${Date.now()}` });
  if (done.length) await refreshHook.refresh?.(db, [...new Set(done.map((p) => dirname(p)))]);
  return { imported: done.length, failed };
}
