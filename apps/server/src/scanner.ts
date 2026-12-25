import { watch, type FSWatcher } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import type { Aggregator } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import { parse } from '@muse/parser';
import type pg from 'pg';
import { enqueue, logActivity, raise, resolve } from './jobs.ts';
import { attachAliases, upsertWork, workForAliases, type Alias } from './library.ts';
import {
  buildMediaServerIndex,
  canonicalize,
  compileIgnorePatterns,
  extractEmbeddedIds,
  extractFolderMeta,
  getIgnoredPaths,
  getIgnorePatterns,
  isSystemJunkDir,
  lookupMediaServerHint,
  matchesIgnorePattern,
  matchVideoItem,
  parseEpisodeInContext,
  parseNfoContent,
  summarizeSeriesFiles,
  type MediaServerIndex,
} from './library-import.ts';
import { mediaInfoPatch, mergeMediaInfo, parseFfprobeOutput, probeRaw, type FfprobeOutput, type ProbeRunner } from './mediainfo.ts';
import { saveFileStreams } from './streams.ts';
import { mapMusicFiles } from './music.ts';
import { getSceneMappings, sceneToCanonical } from './xem.ts';
import { extraKind } from './extras.ts';

export type RootFolder = { id: string; path: string; kind: 'movie' | 'series' | 'music' };

const VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|wmv|mov|mpg)$/i;
const AUDIO = /\.(flac|mp3|m4a|aac|ogg|opus|wav|alac|ape|wv|dsf)$/i;
const SAMPLE = /(^|[ ._-])sample([ ._-]|$)/i;

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (isSystemJunkDir(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Aliases embedded in folder names, e.g. "Dune (2021) {tmdb-438631}" or "[imdbid-tt1160419]". */
export function folderAliases(name: string, kind: RootFolder['kind']): Alias[] {
  return extractEmbeddedIds(name, kind);
}

const norm = (s: string) => canonicalize(s).replace(/^the\s+/, '').trim();

/** Title and year from a folder like "The Expanse (2015)" or "Dune.2021.2160p...". */
export function folderTitle(name: string): { title: string; year?: number } {
  const meta = extractFolderMeta(name, 'movie');
  return meta.year !== null ? { title: meta.title, year: meta.year } : { title: meta.title };
}

async function readNfoAliases(dir: string, kind: RootFolder['kind']): Promise<{ aliases: Alias[]; title?: string; year?: number }> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const nfos = entries.filter((e) => e.isFile() && /\.nfo$/i.test(e.name)).map((e) => e.name);
  for (const n of nfos.slice(0, 2)) {
    const full = join(dir, n);
    const s = await stat(full).catch(() => undefined);
    if (!s || s.size > 65_536) continue;
    const text = await readFile(full, 'utf8').catch(() => '');
    const parsed = parseNfoContent(text, kind);
    if (parsed.aliases.length || parsed.title) return parsed;
  }
  return { aliases: [] };
}

export type ScanOptions = {
  agg?: Aggregator;
  mediaServerIndex?: MediaServerIndex;
};

async function identify(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  root: RootFolder,
  dir: string,
  sampleFile?: string,
  filePaths: string[] = [],
  opts: ScanOptions = {},
): Promise<string | undefined> {
  const name = basename(dir);
  const kind = root.kind === 'movie' ? 'movie' : root.kind === 'series' ? 'series' : 'artist';
  const nfo = await readNfoAliases(dir, root.kind);
  const folderIds = folderAliases(name, root.kind);
  const fileIds = sampleFile && root.kind !== 'music' ? extractEmbeddedIds(basename(sampleFile), root.kind) : [];
  const aliases = [...folderIds, ...nfo.aliases, ...fileIds].filter((a, idx, arr) =>
    arr.findIndex((b) => b.provider === a.provider && b.namespace === a.namespace && b.value === a.value) === idx,
  );
  const meta = extractFolderMeta(name, root.kind, sampleFile);
  const title = meta.title;
  const year = meta.year ?? nfo.year ?? undefined;

  if (aliases.length) {
    const work = await upsertWork(db, { kind, title, year, aliases, path: dir, rootFolderId: root.id });
    if (root.kind === 'movie' || root.kind === 'series') {
      const hasTmdb = aliases.some((a) => a.provider === 'tmdb' && /^\d+$/.test(a.value));
      let alreadyHasRecord = false;
      if (!work.created && hasTmdb) {
        const { rows: [sr] } = await db.query<{ ok: boolean }>(
          `select exists (
             select 1 from external_id e
             join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
             where e.work_id = $1 and e.provider = 'tmdb' and e.status = 'current'
           ) as ok`,
          [work.id],
        );
        alreadyHasRecord = Boolean(sr?.ok);
      }
      if (!alreadyHasRecord) {
        await enqueue(db, 'refresh-metadata', { workId: work.id }, { dedupeKey: `refresh-metadata:${work.id}` });
      }
    } else if (root.kind === 'music') {
      await enqueue(db, 'identify-artist', { workId: work.id }, { dedupeKey: `identify-artist:${work.id}` });
    }
    return work.id;
  }

  // Zero-API-call match from connected Plex/Jellyfin/Emby media_item table (resolves yearless TV remakes immediately).
  const msIndex = opts.mediaServerIndex ?? (await buildMediaServerIndex(db, root.kind));
  const mediaServerHint = lookupMediaServerHint(msIndex, { path: dir, name, primaryFile: sampleFile ?? null });
  if (mediaServerHint?.aliases.length) {
    const work = await upsertWork(db, {
      kind,
      title: mediaServerHint.title || title,
      year: mediaServerHint.year ?? year,
      aliases: mediaServerHint.aliases,
      path: dir,
      rootFolderId: root.id,
    });
    if (root.kind === 'movie' || root.kind === 'series') {
      const hasTmdb = mediaServerHint.aliases.some((a) => a.provider === 'tmdb' && /^\d+$/.test(a.value));
      if (work.created || !hasTmdb) {
        await enqueue(db, 'refresh-metadata', { workId: work.id }, { dedupeKey: `refresh-metadata:${work.id}` });
      }
    } else if (root.kind === 'music') {
      const hasMb = mediaServerHint.aliases.some((a) => a.provider === 'musicbrainz');
      if (!hasMb) await enqueue(db, 'identify-artist', { workId: work.id }, { dedupeKey: `identify-artist:${work.id}` });
    }
    return work.id;
  }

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
    // Avoid re-querying TMDB on every 12h scan for folders already flagged (or dismissed) as unmatched.
    // Renaming the folder still resolves it; a film kept under its folder name is matched on its own page.
    const { rows: [knownUnmatched] } = await db.query<{ ok: boolean }>(
      `select true as ok from attention where dedupe_key = $1 limit 1`,
      [`unmatched:${dir}`],
    );
    if (knownUnmatched?.ok) return undefined;

    const type = root.kind === 'movie' ? 'movie' : 'tv';
    const outcome = await matchVideoItem(tmdb, {
      kind: root.kind,
      parsedTitle: title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases: [],
      nfoSource: false,
      nfoTitle: nfo.title ?? null,
      nfoYear: nfo.year ?? null,
    }, {
      agg: opts.agg,
      primaryFile: sampleFile,
      mediaServerHint,
      seriesDiskStats: root.kind === 'series' ? summarizeSeriesFiles(filePaths) : null,
    });
    if ((outcome.confidence === 'exact' || outcome.confidence === 'high') && outcome.match) {
      const m = outcome.match;
      const work = await upsertWork(db, {
        kind,
        title: m.title,
        year: m.year ?? year,
        aliases: m.aliases,
        path: dir,
        rootFolderId: root.id,
      });
      await enqueue(db, 'refresh-metadata', { workId: work.id }, { dedupeKey: `refresh-metadata:${work.id}` });
      return work.id;
    }
    const guess = outcome.match ?? outcome.alternatives[0];
    // A film nothing matched still plays: it is kept under its folder name until someone picks the match.
    // ponytail: films only; a show needs its episode list to play, so an unmatched show waits for a match.
    const kept = root.kind === 'movie' ? (await upsertWork(db, { kind, title, year, aliases: [], path: dir, rootFolderId: root.id })).id : undefined;
    await raise(db, {
      kind: 'unmatched-folder',
      title: `Couldn’t identify “${name}”`,
      detail: guess
        ? `Closest match is ${guess.title} (${guess.year || 'no year'}).${outcome.reason ? ` ${outcome.reason}` : ''}`
        : kept ? 'No match found. It plays under its folder name. Pick the match on its page, or rename the folder to “Title (Year)”.'
        : 'No match found. Use Library import to match it by hand, or rename the folder to “Title (Year)”.',
      actions: [
        ...(guess ? [{ label: `Use ${guess.title}`, action: 'match-folder', payload: { dir, rootId: root.id, type, tmdbId: Number(guess.id) } }] : []),
        // Library import leaves a folder that already holds a title alone, so a kept film is matched on its own page.
        kept ? { label: 'Pick the match', action: 'open', payload: { to: `/work/${kept}` } }
          : { label: 'Review in Library import', action: 'open', payload: { to: `/library-import?path=${encodeURIComponent(root.path)}&kind=${root.kind}&autostart=1` } },
        { label: 'Ignore', action: 'dismiss' },
      ],
      dedupeKey: `unmatched:${dir}`,
    });
    if (kept) return kept;
    return undefined;
  }
  // No metadata source configured: keep the title so it shows under Library health, ready to match by hand.
  return (await upsertWork(db, { kind, title, year, aliases: [], path: dir, rootFolderId: root.id })).id;
}

const mappingQueues = new Map<string, Promise<void>>();

/**
 * Points each episode file at its episode units using the facts stored at import time, in the show's
 * chosen episode order (aired, DVD, or absolute for anime). Applies XEM/custom scene mappings when present.
 * Serialized per workId so concurrent mapping edits cannot overwrite newer links; files matched by hand are left alone.
 */
export function mapFileUnits(db: pg.Pool | pg.ClientBase, workId: string): Promise<void> {
  const prev = mappingQueues.get(workId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => mapFileUnitsUnlocked(db, workId));
  mappingQueues.set(workId, next);
  return next.finally(() => {
    if (mappingQueues.get(workId) === next) mappingQueues.delete(workId);
  });
}

async function mapFileUnitsUnlocked(db: pg.Pool | pg.ClientBase, workId: string) {
  const mappings = await getSceneMappings(db, workId);
  if (mappings.length > 0) {
    const [filesRes, unitsRes, workRes] = await Promise.all([
      db.query<{ id: string; facts: { season?: number; episodes?: number[]; absoluteEpisodes?: number[]; manual?: boolean } }>(
        `select id, facts from file where work_id = $1 and extra is null and (facts ? 'episodes' or facts ? 'absoluteEpisodes') and not coalesce((facts->>'manual')::boolean, false)`,
        [workId],
      ),
      db.query<{ id: string; aired_s: number | null; aired_e: number | null; dvd_s: number | null; dvd_e: number | null; abs: number | null }>(
        `select id,
                (numbering->'aired'->>'season')::int as aired_s,
                (numbering->'aired'->>'episode')::int as aired_e,
                (numbering->'dvd'->>'season')::int as dvd_s,
                (numbering->'dvd'->>'episode')::int as dvd_e,
                (numbering->>'absolute')::int as abs
         from unit where work_id = $1 and kind = 'episode'`,
        [workId],
      ),
      db.query<{ ordering: string }>(`select coalesce(metadata->>'ordering', 'aired') as ordering from work where id = $1`, [workId]),
    ]);
    const ordering = workRes.rows[0]?.ordering ?? 'aired';
    const byAiredSE = new Map<string, string>();
    const byDvdSE = new Map<string, string>();
    const byAbs = new Map<number, string>();
    for (const u of unitsRes.rows) {
      if (u.aired_s !== null && u.aired_e !== null) byAiredSE.set(`${u.aired_s}:${u.aired_e}`, u.id);
      if (u.dvd_s !== null && u.dvd_e !== null) byDvdSE.set(`${u.dvd_s}:${u.dvd_e}`, u.id);
      if (u.abs !== null) byAbs.set(u.abs, u.id);
    }
    const fallbackSE = ordering === 'dvd' ? byDvdSE : byAiredSE;
    for (const f of filesRes.rows) {
      const matched = new Set<string>();
      const absEps = f.facts?.absoluteEpisodes ?? [];
      const eps = f.facts?.episodes ?? [];
      const season = f.facts?.season;
      const alreadyCanonical = Boolean((f.facts as { canonicalMapped?: boolean } | null)?.canonicalMapped);
      if (absEps.length && (!eps.length || ordering === 'absolute')) {
        for (const a of absEps) {
          const translated = alreadyCanonical ? null : sceneToCanonical(mappings, { absolute: a });
          const uid = translated ? byAiredSE.get(`${translated.season}:${translated.episode}`) : byAbs.get(a);
          if (uid) matched.add(uid);
        }
      } else if (season !== undefined && eps.length) {
        for (const ep of eps) {
          const translated = alreadyCanonical ? null : sceneToCanonical(mappings, { season, episode: ep });
          const uid = translated ? byAiredSE.get(`${translated.season}:${translated.episode}`) : fallbackSE.get(`${season}:${ep}`);
          if (uid) matched.add(uid);
        }
      }
      await db.query(
        `update file set unit_ids = $2 where id = $1 and not coalesce((facts->>'manual')::boolean, false)`,
        [f.id, [...matched]],
      );
    }
    return;
  }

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
     where f.work_id = $1 and f.extra is null and (f.facts ? 'episodes' or f.facts ? 'absoluteEpisodes') and not coalesce((f.facts->>'manual')::boolean, false)`,
    [workId],
  );
}

export type ScanResult = { workId?: string; added: number; removed: number; unchanged: number };

const excludedWorks = new Map<string, number>();

/** True while an in-flight filesystem move owns this work so background scans don't drop its file rows mid-move. */
export const isWorkExcludedFromScan = (workId: string): boolean => (excludedWorks.get(workId) ?? 0) > 0;

/** Runs `fn` while excluding `workId` from background scanner file reconciliation. */
export async function withScannerExclusion<T>(workId: string, fn: () => Promise<T>): Promise<T> {
  excludedWorks.set(workId, (excludedWorks.get(workId) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const next = (excludedWorks.get(workId) ?? 1) - 1;
    if (next <= 0) excludedWorks.delete(workId);
    else excludedWorks.set(workId, next);
  }
}

/** Scans one title folder: identifies it, records new or changed files, forgets files gone from disk. Never deletes anything on disk. */
/**
 * Whether a video under a title's folder is an extra. In a show, a numbered file in a plain Extras folder is still an
 * episode (specials are often kept there); a named folder such as Featurettes or a name ending says otherwise.
 */
function extraOf(kind: 'movie' | 'series', dir: string, path: string) {
  const extra = extraKind(dir, path);
  if (kind === 'series' && extra === 'other' && fileFacts(path).episodes?.length) return null;
  return extra;
}

export async function scanFolder(db: pg.Pool, tmdb: Tmdb | undefined, root: RootFolder, dir: string, probeRunner?: ProbeRunner, opts: ScanOptions = {}): Promise<ScanResult> {
  const result: ScanResult = { added: 0, removed: 0, unchanged: 0 };
  const media = root.kind === 'music' ? AUDIO : VIDEO;
  const files = [];
  for (const p of await walk(dir)) {
    if (!media.test(p)) continue;
    const s = await stat(p).catch(() => undefined);
    if (!s) continue;
    if (SAMPLE.test(basename(p)) && s.size < 300 * 2 ** 20) continue;
    files.push({ path: p, size: s.size, mtime: s.mtime, extra: root.kind === 'music' ? null : extraOf(root.kind, dir, p) });
  }
  // A film whose own name ends like an extra's (“…-Short”) is still the film: with nothing else in the folder to be
  // the film, a file called an extra only by how its name ends is not one.
  if (!files.some((f) => !f.extra)) for (const f of files) if (dirname(f.path) === dir) f.extra = null;

  let workId = (await db.query<{ id: string }>(`select id from work where path = $1`, [dir])).rows[0]?.id;
  if (workId && isWorkExcludedFromScan(workId)) return result;
  if (!workId && files.length) {
    // A long making-of must not be what names the folder.
    const largest = [...files].sort((a, b) => Number(!!a.extra) - Number(!!b.extra) || b.size - a.size)[0]?.path;
    workId = await identify(db, tmdb, root, dir, largest, files.map((f) => f.path), opts);
  }
  if (!workId || isWorkExcludedFromScan(workId)) return result;
  result.workId = workId;
  // A film kept under its folder name is not looked up again on every scan, but an ID since written into the folder
  // name is read here. ponytail: the folder name only; an .nfo added later is matched by hand or after a rename.
  const named = root.kind === 'movie' ? folderAliases(basename(dir), root.kind) : [];
  if (named.length && !(await workForAliases(db, named))) {
    await attachAliases(db, workId, named);
    await enqueue(db, 'refresh-metadata', { workId }, { dedupeKey: `refresh-metadata:${workId}` });
  }
  // A film kept under its folder name is still waiting for its match, so its notice stays.
  if ((await db.query(`select 1 from external_id where work_id = $1 and provider in ('tmdb', 'tvdb', 'imdb', 'muse') limit 1`, [workId])).rowCount || root.kind === 'music') await resolve(db, `unmatched:${dir}`);

  const { rows: known } = root.kind === 'music'
    ? await db.query<{ path: string; size: string; mtime: Date | null }>(
      `select path, size, mtime from file
        where work_id = $1
           or work_id in (select id from work where kind = 'album' and status = 'active' and metadata->>'parentWorkId' = $1::text)`,
      [workId],
    )
    : await db.query<{ path: string; size: string; mtime: Date | null }>(`select path, size, mtime from file where work_id = $1`, [workId]);
  const byPath = new Map(known.map((k) => [k.path, k]));
  const changed: { path: string; size: number; mtime: Date; facts: object; probePatch: object | null; raw: FfprobeOutput | null }[] = [];
  for (const f of files) {
    const k = byPath.get(f.path);
    byPath.delete(f.path);
    if (k && Number(k.size) === f.size && k.mtime?.getTime() === f.mtime.getTime()) {
      result.unchanged++;
      continue;
    }
    const baseFacts = fileFacts(f.path);
    const raw = await probeRaw(f.path, probeRunner).catch(() => null);
    const probed = raw && parseFfprobeOutput(raw);
    changed.push({ ...f, facts: mergeMediaInfo(baseFacts, probed), probePatch: probed ? mediaInfoPatch(probed) : null, raw });
  }
  if (changed.length) {
    // One statement per title folder, however many episodes it holds.
    // For music roots, preserve existing active album work_id assignments so rescanning an artist folder never
    // steals Lidarr-imported or already-mapped album tracks back onto the parent artist work.
    await db.query(
      `insert into file (work_id, path, size, mtime, release_title, facts)
       select $1, p, s, m, r, f::jsonb from unnest($2::text[], $3::bigint[], $4::timestamptz[], $5::text[], $6::text[]) as t(p, s, m, r, f)
       on conflict (path) do update set
         work_id = case
           when $7::boolean and exists (select 1 from work ow where ow.id = file.work_id and ow.kind = 'album' and ow.status = 'active')
             then file.work_id
           else excluded.work_id
         end,
         size = excluded.size,
         mtime = excluded.mtime,
         -- Same size: keep release-name provenance; fresh probe fields are merged right below.
         facts = case when file.size = excluded.size then file.facts else excluded.facts end`,
      [workId, changed.map((f) => f.path), changed.map((f) => f.size), changed.map((f) => f.mtime), changed.map((f) => basename(f.path)), changed.map((f) => JSON.stringify(f.facts)), root.kind === 'music'],
    );
    const probedChanged = changed.filter((f) => f.probePatch !== null);
    if (probedChanged.length) {
      await db.query(
        `update file f set facts = coalesce(f.facts, '{}'::jsonb) || t.pp::jsonb
         from unnest($1::text[], $2::text[]) as t(p, pp)
         where f.path = t.p`,
        [probedChanged.map((f) => f.path), probedChanged.map((f) => JSON.stringify(f.probePatch))],
      );
      // Per-stream rows from the same probe. Files ffprobe could not read now are picked up by the index-streams sweep.
      const { rows: ids } = await db.query<{ id: string; path: string }>(`select id, path from file where path = any ($1::text[])`, [probedChanged.map((f) => f.path)]);
      const idByPath = new Map(ids.map((r) => [r.path, r.id]));
      for (const f of probedChanged) {
        const id = idByPath.get(f.path);
        if (id && f.raw) await saveFileStreams(db, id, f.raw).catch(() => undefined);
      }
    }
    result.added = changed.length;
  }
  // Extras are marked on every scan, not only for new files, so a library scanned before this existed catches up.
  if (root.kind !== 'music' && files.length) {
    await db.query(
      // An extra is nobody's episode: a deleted scene named S01E03 must not make that episode look present.
      `update file f set extra = t.e, unit_ids = case when t.e is null then f.unit_ids else '{}' end
       from unnest($1::text[], $2::text[]) as t(p, e) where f.path = t.p and (f.extra is distinct from t.e or (t.e is not null and f.unit_ids <> '{}'))`,
      [files.map((f) => f.path), files.map((f) => f.extra)],
    );
  }
  const gonePaths = root.kind === 'music' ? [...byPath.keys()].filter((p) => isInside(dir, p)) : [...byPath.keys()];
  if (gonePaths.length) {
    await db.query(`delete from file where path = any ($1::text[])`, [gonePaths]);
    result.removed = gonePaths.length;
  }
  await mapFileUnits(db, workId);
  if (root.kind === 'music') await mapMusicFiles(db, workId);
  return result;
}

/** Facts from the file name (with season-folder context for TV episodes), or its folder when the file name says little (e.g. "movie.mkv"). */
export function fileFacts(path: string) {
  const own = parseEpisodeInContext(path);
  return own.resolution || own.episodes || own.absoluteEpisodes ? own : { ...parse(basename(dirname(path))), ...stripEmpty(own) };
}

const stripEmpty = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length) && v !== false));

/** How far each folder scan has got, for the scan status line (`GET /api/library/scans`).
 *  ponytail: held in this process, so a worker running in another process reports a scan with no count. */
export const scanProgress = new Map<string, { done: number; total: number }>();

/** Scans every title folder in a root folder (and flags loose files at its top level, which no title folder holds). */
export async function scanRoot(db: pg.Pool, tmdb: Tmdb | undefined, root: RootFolder, opts: { agg?: Aggregator } = {}) {
  const entries = await readdir(root.path, { withFileTypes: true });
  const ignored = new Set(await getIgnoredPaths(db));
  const ignorePatterns = compileIgnorePatterns(await getIgnorePatterns(db));
  const mediaServerIndex = await buildMediaServerIndex(db, root.kind);
  let added = 0, removed = 0, folders = 0;
  const looseVideos: string[] = [];
  const progress = { done: 0, total: entries.filter((e) => e.isDirectory()).length };
  scanProgress.set(root.id, progress);
  try {
  for (const e of entries) {
    if (isSystemJunkDir(e.name)) continue;
    const full = join(root.path, e.name);
    if (ignored.has(full) || matchesIgnorePattern(e.name, ignorePatterns)) continue;
    if (e.isDirectory()) {
      const r = await scanFolder(db, tmdb, root, full, undefined, { agg: opts.agg, mediaServerIndex });
      folders++;
      progress.done++;
      added += r.added;
      removed += r.removed;
    } else if (e.isFile() && (root.kind === 'music' ? AUDIO : VIDEO).test(e.name) && !SAMPLE.test(e.name)) {
      looseVideos.push(full);
    }
  }
  } finally {
    scanProgress.delete(root.id); // read, or failed part way: either way nothing is counting now
  }
  if (looseVideos.length) {
    const known = new Set((await db.query<{ path: string }>(`select path from file where path = any ($1::text[])`, [looseVideos])).rows.map((r) => r.path));
    const untracked = looseVideos.filter((p) => !known.has(p));
    if (untracked.length) {
      const n = `${untracked.length} loose ${root.kind === 'movie' ? 'movie ' : ''}file${untracked.length === 1 ? '' : 's'} in ${root.path}`;
      // A film can be imported from a loose file. A show or an artist needs its own folder, so say that and leave the files alone.
      await raise(db, root.kind === 'movie' ? {
        kind: 'loose-files',
        tone: 'info',
        title: n,
        detail: `Files sitting directly inside a movie root folder aren’t auto-created by background scans. Review and import them (optionally organizing them into folders) in Library import.`,
        actions: [
          { label: 'Open Library import', action: 'open', payload: { to: `/library-import?path=${encodeURIComponent(root.path)}&kind=movie&autostart=1` } },
          { label: 'Dismiss', action: 'dismiss' },
        ],
        dedupeKey: `loose-files:${root.id}`,
      } : {
        kind: 'loose-files',
        tone: 'info',
        title: n,
        detail: `Muse reads one folder for each ${root.kind === 'music' ? 'artist' : 'show'}, so files sitting directly inside ${root.path} were left out. Move each into a folder named after its ${root.kind === 'music' ? 'artist' : 'show'} and scan the folder again.`,
        actions: [{ label: 'Dismiss', action: 'dismiss' }],
        dedupeKey: `loose-files:${root.id}`,
      });
    } else {
      await resolve(db, `loose-files:${root.id}`);
    }
  } else {
    await resolve(db, `loose-files:${root.id}`);
  }
  // Folders that disappeared: forget their files (the work stays, now wanted again).
  // A completely empty root is almost always a dropped mount, not a deleted library: forgetting every file would re-download it all.
  const gone = entries.length ? await db.query<{ id: string; path: string }>(`select id, path from work where root_folder_id = $1 and path is not null`, [root.id]) : { rows: [] };
  for (const w of gone.rows) {
    if (isWorkExcludedFromScan(w.id)) continue;
    if (!(await stat(w.path).catch(() => undefined))) {
      removed += (await db.query(`delete from file where work_id = $1`, [w.id])).rowCount ?? 0;
      if (root.kind === 'music') {
        const { rows: childFiles } = await db.query<{ id: string; path: string }>(
          `select f.id, f.path from file f
            where f.work_id in (select id from work where kind = 'album' and metadata->>'parentWorkId' = $1::text)`,
          [w.id],
        );
        const insideIds = childFiles.filter((f) => isInside(w.path, f.path)).map((f) => f.id);
        if (insideIds.length) {
          removed += (await db.query(`delete from file where id = any($1::uuid[])`, [insideIds])).rowCount ?? 0;
        }
      }
    }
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
        timers.set(dir, setTimeout(() => void enqueue(db, 'scan-folder', { rootId: root.id, dir }, { dedupeKey: `scan-folder:${dir}` }).catch((e: Error) => console.error(`could not queue a scan of a changed folder: ${e.message}`)), 5000).unref());
      }));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC' && process.platform === 'linux') {
        void raise(db, {
          kind: 'watch-limit',
          tone: 'info',
          title: `Live folder watching reached the Linux inotify limit for ${root.path}`,
          detail: 'Increase fs.inotify.max_user_watches (for example: sudo sysctl -w fs.inotify.max_user_watches=524288) for instant folder updates. Scheduled scans still run automatically.',
          actions: [{ label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `watch-limit:${root.id}`,
        }).catch(() => undefined);
      }
      // ponytail: unwatchable roots (some network shares) rely on the scheduled full scan.
    }
  }
  // A change already seen is still scanned: this also runs when the folders are only being read again.
  return () => watchers.forEach((w) => w.close());
}

export const isInside = (root: string, p: string) => !relative(root, p).startsWith('..');
