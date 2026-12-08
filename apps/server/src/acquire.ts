import { copyFile, link, mkdir, readdir, rename, rmdir, stat, statfs, unlink, utimes } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { createDownloadClient, createIndexer, type DownloadClient, type IndexerRelease, type QueueItem } from '@muse/acquire';
import { parse } from '@muse/parser';
import { evaluate, isUpgrade, label, preset, rank, type Candidate, type QualityTarget, type Ranked } from '@muse/quality';
import type pg from 'pg';
import { CLIENT_OPTIONS, getConfig, INDEXER_OPTIONS, type ClientOptions, type Config, type IndexerOptions } from './config.ts';
import { enqueue, getSetting, logActivity, publish, raise, resolve } from './jobs.ts';
import { mapMusicFiles } from './music.ts';
import { mapFileUnits } from './scanner.ts';

type Fetch = typeof fetch;
export type IntegrationRow = { id: string; name: string; implementation: string; settings: Record<string, unknown>; options?: Record<string, unknown>; enabled: boolean; category?: string; priority?: number };

export const indexerFor = (r: IntegrationRow, f?: Fetch) => createIndexer(r.implementation, { ...(r.settings as { url: string; apiKey: string }), name: r.name, fetch: f });
export const indexerOptions = (r: IntegrationRow): IndexerOptions => ({ ...INDEXER_OPTIONS, ...r.options });
export const clientOptions = (r: IntegrationRow): ClientOptions => ({ ...CLIENT_OPTIONS, ...r.options });
export type SearchMode = 'automatic' | 'interactive' | 'rss';
const MODE_OPTION = { automatic: 'enableAutomaticSearch', interactive: 'enableInteractiveSearch', rss: 'enableRss' } as const;

/** Indexers usable right now for this kind of search (enabled, not backing off, and switched on for it). */
export async function activeIndexers(db: pg.Pool, mode: SearchMode) {
  const { rows } = await db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled from indexer where enabled and (disabled_until is null or disabled_until < now()) order by priority, name`);
  return rows.filter((r) => indexerOptions(r)[MODE_OPTION[mode]]);
}

export const clientFor = (r: IntegrationRow, f?: Fetch) => createDownloadClient(r.implementation, { ...(r.settings as { url: string }), fetch: f });

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();

// ---------- Quality target for a work ----------
/** Version: an extra quality target this work also keeps a copy at (e.g. 4K next to 1080p). Null is the main copy. */
export type Version = string | null;
const sameVersion = (col: string, n: number) => `coalesce(${col}->>'version', '') = coalesce($${n}::text, '')`;

export async function targetFor(db: pg.Pool | pg.ClientBase, workId: string, version: Version = null): Promise<QualityTarget> {
  const { rows: [t] } = await db.query<{ config: QualityTarget }>(
    `select coalesce((select config from quality_target where id = coalesce($2::uuid, w.target_id)), (select config from quality_target where is_default)) as config from work w where w.id = $1`,
    [workId, version],
  );
  return t?.config ?? preset('balanced1080p');
}

type WorkInfo = {
  id: string; kind: string; title: string; year: number | null; path: string | null; root_folder_id: string | null; artist: string | null;
  aliases: { provider: string; value: string }[]; runtime: number | null; original_language: string | null;
};

async function workInfo(db: pg.Pool, workId: string): Promise<WorkInfo | undefined> {
  const { rows: [w] } = await db.query<WorkInfo>(
    `select w.id, w.kind, w.title, w.year, w.path, w.root_folder_id, w.metadata->>'artistName' as artist,
            coalesce((select json_agg(json_build_object('provider', provider, 'value', value)) from external_id where work_id = w.id and status = 'current'), '[]') as aliases,
            coalesce((s.payload->>'runtime')::int, (s.payload->'episode_run_time'->>0)::int) as runtime, s.payload->>'original_language' as original_language
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.id = $1`,
    [workId],
  );
  return w;
}

type Want = { season?: number; episodes?: number[]; unitIds: string[]; label: string };

/** What a work still needs: the movie, or missing aired monitored episodes grouped into season packs where a whole season is missing. */
async function wants(db: pg.Pool, w: WorkInfo, version: Version = null): Promise<Want[]> {
  if (w.kind === 'movie') return [{ unitIds: [], label: w.title }];
  if (w.kind === 'album') return (await db.query(`select 1 from file where work_id = $1 limit 1`, [w.id])).rowCount ? [] : [{ unitIds: [], label: `${w.artist} – ${w.title}` }];
  const { rows } = await db.query<{ id: string; season: number; episode: number; has_file: boolean; season_total: number }>(
    `select u.id, (u.numbering->'aired'->>'season')::int as season, (u.numbering->'aired'->>'episode')::int as episode,
            exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids) and ${sameVersion('f.facts', 2)}) as has_file,
            count(*) over (partition by u.numbering->'aired'->>'season')::int as season_total
     from unit u where u.work_id = $1 and u.kind = 'episode' and u.monitored and u.status = 'active' and u.air_date <= current_date`,
    [w.id, version],
  );
  const out: Want[] = [];
  const bySeason = Map.groupBy(rows.filter((r) => !r.has_file), (r) => r.season);
  for (const [season, missing] of bySeason) {
    if (missing.length === missing[0]!.season_total && missing.length > 1) out.push({ season, unitIds: missing.map((m) => m.id), label: `Season ${season}` });
    else for (const m of missing.slice(0, 10)) out.push({ season, episodes: [m.episode], unitIds: [m.id], label: `S${String(season).padStart(2, '0')}E${String(m.episode).padStart(2, '0')}` });
  }
  return out;
}

// ---------- Search ----------
async function searchIndexers(db: pg.Pool, w: WorkInfo, want: Want, mode: SearchMode, f?: Fetch): Promise<IndexerRelease[]> {
  const rows = await activeIndexers(db, mode);
  const alias = (p: string) => w.aliases.find((a) => a.provider === p)?.value;
  const out: IndexerRelease[] = [];
  await Promise.all(rows.map(async (row) => {
    const idx = indexerFor(row, f);
    try {
      const q = w.kind === 'album'
        ? { type: 'music' as const, q: `${w.artist ?? ''} ${w.title}`.trim(), artist: w.artist ?? undefined, album: w.title }
        : w.kind === 'movie'
        ? { type: 'movie' as const, q: `${w.title}${w.year ? ` ${w.year}` : ''}`, imdbId: alias('imdb'), tmdbId: Number(alias('tmdb')) || undefined }
        : { type: 'tvsearch' as const, q: w.title, tvdbId: Number(alias('tvdb')) || undefined, imdbId: alias('imdb'), season: want.season, episode: want.episodes?.[0] };
      out.push(...(await idx.search(q)));
      await db.query(`update indexer set last_ok_at = now(), last_error = null, failures = 0, disabled_until = null, latency_ms = $2 where id = $1`, [row.id, idx.lastLatencyMs ?? null]);
      await resolve(db, `indexer:${row.id}`);
    } catch (err) {
      // Back off a failing indexer: 1h, 2h, 4h ... up to a day.
      const msg = (err as Error).message;
      const { rows: [r] } = await db.query<{ failures: number }>(
        `update indexer set failures = failures + 1, last_error = $2, disabled_until = now() + make_interval(hours => least(power(2, failures)::int, 24)) where id = $1 returning failures`,
        [row.id, msg],
      );
      await raise(db, { kind: 'indexer-failing', title: `${row.name} isn’t answering`, detail: `${msg}. MUSE will try it again later (${r?.failures ?? 1} failures in a row).`, actions: [{ label: 'Try now', action: 'indexer-retry', payload: { id: row.id } }, { label: 'Dismiss', action: 'dismiss' }], dedupeKey: `indexer:${row.id}` });
    }
  }));
  return out;
}

/** Only releases that are really this title (and this season/episode). */
function matches(w: WorkInfo, want: Want, rel: ReturnType<typeof parse>, raw: string): boolean {
  // Music releases are "Artist - Album (Year) [Format]": both names must appear.
  if (w.kind === 'album') return norm(raw).includes(norm(w.title)) && (!w.artist || norm(raw).includes(norm(w.artist)));
  if (norm(rel.title) !== norm(w.title)) return false;
  if (w.kind === 'movie') return !rel.season && !rel.episodes && (!rel.year || !w.year || Math.abs(rel.year - w.year) <= 1);
  if (want.season !== undefined) {
    const seasons = rel.seasons ?? (rel.season !== undefined ? [rel.season] : []);
    if (!seasons.includes(want.season)) return false;
    if (want.episodes) return rel.seasonPack || want.episodes.every((e) => rel.episodes?.includes(e));
    return rel.seasonPack;
  }
  return true;
}

export type Decision = Ranked & { release: IndexerRelease };

/** Searches every indexer for one want and ranks what comes back against the work's Quality Target. */
export async function findReleases(db: pg.Pool, workId: string, want?: Want, f?: Fetch, version: Version = null, mode: SearchMode = 'interactive'): Promise<{ work: WorkInfo; want: Want; decisions: Decision[]; target: QualityTarget }> {
  const w = await workInfo(db, workId);
  if (!w) throw Object.assign(new Error('Title not found'), { statusCode: 404 });
  const ws = want ? [want] : await wants(db, w, version);
  const target = await targetFor(db, workId, version);
  const wnt = ws[0] ?? { unitIds: [], label: w.title };
  const raw = await searchIndexers(db, w, wnt, mode, f);
  const blocked = new Set((await db.query<{ title: string }>(`select title from blocklist where work_id = $1`, [workId])).rows.map((r) => r.title));
  const seen = new Set<string>();
  const candidates: (Candidate & { r: IndexerRelease })[] = [];
  for (const r of raw) {
    const key = r.infoHash ?? r.title.toLowerCase();
    if (seen.has(key) || blocked.has(r.title)) continue;
    seen.add(key);
    const release = parse(r.title);
    if (!matches(w, wnt, release, r.title)) continue;
    candidates.push({ r, release, title: r.title, sizeBytes: r.sizeBytes, indexer: r.indexer, protocol: r.protocol, seeders: r.seeders, ageMinutes: r.publishedAt ? (Date.now() - r.publishedAt.getTime()) / 60000 : undefined });
  }
  const episodes = wnt.unitIds.length || 1;
  const ctx = { runtimeMinutes: w.runtime ? w.runtime * episodes : undefined, originalLanguage: w.original_language ?? undefined, current: await currentFile(db, workId, wnt.unitIds, version), ...(await engineOptions(db)) };
  const decisions = rank(candidates, target, ctx).map((d) => ({ ...d, release: (d.candidate as (typeof candidates)[number]).r }));
  return { work: w, want: wnt, decisions, target };
}

async function currentFile(db: pg.Pool, workId: string, unitIds: string[], version: Version = null) {
  const { rows: [f] } = await db.query<{ release_title: string; facts: ReturnType<typeof parse>; size: string; first: Date }>(
    `select release_title, facts, size, (select min(imported_at) from file where work_id = $1) as first from file
     where work_id = $1 and ($2::uuid[] = '{}' or unit_ids && $2::uuid[]) and ${sameVersion('facts', 3)} order by imported_at desc limit 1`,
    [workId, unitIds, version],
  );
  return f ? { release: f.facts, title: f.release_title, sizeBytes: Number(f.size), firstImportedDaysAgo: (Date.now() - f.first.getTime()) / 86_400_000 } : undefined;
}

/** Install-wide settings the decision engine applies to every search. */
export async function engineOptions(db: pg.Pool) {
  const [media, indexing, { rows: idx }] = await Promise.all([getConfig(db, 'media'), getConfig(db, 'indexing'), db.query<IntegrationRow>(`select name, options from indexer`)]);
  const minimumSeeders = Object.fromEntries(idx.map((r) => [r.name, indexerOptions(r).minimumSeeders]));
  return { propers: media.propers, limits: { minimumAgeMinutes: indexing.minimumAgeMinutes, retentionDays: indexing.retentionDays, maximumSizeMb: indexing.maximumSizeMb, minimumSeeders } };
}

/** Automatic search for everything a work still wants: grab the best acceptable release per want, or wait out the target's delay. */
export async function searchWork(db: pg.Pool, workId: string, f?: Fetch) {
  const w = await workInfo(db, workId);
  if (!w || w.kind === 'artist') return;
  const { rows: [{ monitored, added } = { monitored: false, added: false }] } = await db.query(`select monitored, added_at is not null as added from work where id = $1`, [workId]);
  if (!monitored || !added) return;
  await db.query(`update work set last_search_at = now() where id = $1`, [workId]);
  for (const version of w.kind === 'album' ? [null] : [null, ...await versionsOf(db, workId)]) await searchVersion(db, w, version, f);
}

/** Extra versions kept for a work, as quality target ids. */
export async function versionsOf(db: pg.Pool | pg.ClientBase, workId: string): Promise<string[]> {
  const { rows: [r] } = await db.query<{ v: string[] | null }>(`select array(select jsonb_array_elements_text(coalesce(metadata->'versions', '[]'))) as v from work where id = $1`, [workId]);
  return r?.v ?? [];
}

async function searchVersion(db: pg.Pool, w: WorkInfo, version: Version, f?: Fetch) {
  const workId = w.id;
  const list = await wants(db, w, version);
  const target = await targetFor(db, workId, version);
  // A movie with a file is only searched again for an upgrade.
  for (const want of list) {
    if (await activeGrab(db, workId, want.unitIds, version)) continue;
    const { decisions } = await findReleases(db, workId, want, f, version, 'automatic');
    const current = await currentFile(db, workId, want.unitIds, version);
    const opts = await engineOptions(db);
    const best = decisions.find((d) => d.accepted && (!current || isUpgrade(current, d.candidate, target, opts)));
    await logActivity(db, {
      kind: 'search', workId,
      message: best ? `Searched for ${want.label}: chose ${best.release.title}` : decisions.length ? `Searched for ${want.label}: nothing met your Quality Target` : `Searched for ${want.label}: no releases found`,
      data: { considered: decisions.length, accepted: decisions.filter((d) => d.accepted).length, top: decisions.slice(0, 10).map((d) => ({ title: d.release.title, indexer: d.release.indexer, verdict: d.verdict, rejections: d.rejections })) },
    });
    if (!best) continue;
    if (target.delay && (best.candidate.ageMinutes ?? Infinity) < target.delay.minutes && (!target.delay.protocol || target.delay.protocol === best.release.protocol)) {
      const waitMin = Math.ceil(target.delay.minutes - (best.candidate.ageMinutes ?? 0));
      await enqueue(db, 'search-work', { workId }, { runAfter: new Date(Date.now() + waitMin * 60000), dedupeKey: `search-work:${workId}:delay` });
      await logActivity(db, { kind: 'delay', workId, message: `Waiting ${waitMin} min for a better release of ${want.label}` });
      continue;
    }
    await grab(db, workId, want.unitIds, best, f, version);
  }
}

async function activeGrab(db: pg.Pool, workId: string, unitIds: string[], version: Version = null) {
  const r = await db.query(`select 1 from grab where work_id = $1 and status in ('grabbed', 'downloading', 'importing') and ($2::uuid[] = '{}' or unit_ids && $2::uuid[]) and ${sameVersion('release', 3)}`, [workId, unitIds, version]);
  return Boolean(r.rowCount);
}

/** Sends a release to the first enabled download client for its protocol. */
export async function grab(db: pg.Pool, workId: string, unitIds: string[], d: { release: IndexerRelease; verdict?: string }, f?: Fetch, version: Version = null) {
  const { rows } = await db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled order by created_at`);
  // The indexer's chosen client if it has one, else the client with the best priority for this protocol.
  const { rows: [ix] } = await db.query<IntegrationRow>(`select options from indexer where name = $1`, [d.release.indexer]);
  const preferred = ix ? indexerOptions(ix).downloadClientId : null;
  const usable = rows.filter((r) => clientFor(r, f).protocol === d.release.protocol).sort((a, b) => clientOptions(a).priority - clientOptions(b).priority);
  const row = usable.find((r) => r.id === preferred) ?? usable[0];
  if (!row) {
    await raise(db, { kind: 'no-client', title: `No ${d.release.protocol === 'torrent' ? 'torrent' : 'Usenet'} download client`, detail: `MUSE found ${d.release.title} but has nowhere to send it. Add a download client in Settings.`, actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings' } }], dedupeKey: `no-client:${d.release.protocol}` });
    return undefined;
  }
  const { id } = await clientFor(row, f).add({ url: d.release.downloadUrl, category: row.category, ...(clientOptions(row).addPaused ? { paused: true } : {}) });
  const { rows: [g] } = await db.query<{ id: string }>(
    `insert into grab (work_id, unit_ids, release, verdict, client_id, client_item_id) values ($1, $2, $3, $4, $5, $6) returning id`,
    [workId, unitIds, { ...d.release, publishedAt: d.release.publishedAt ? new Date(d.release.publishedAt).toISOString() : undefined, ...(version ? { version } : {}) }, d.verdict ?? null, row.id, id],
  );
  await logActivity(db, { kind: 'grabbed', workId, message: `Sent ${d.release.title} to ${row.name}`, data: { grabId: g!.id, verdict: d.verdict, indexer: d.release.indexer } });
  await notifyHook.send?.(db, { type: 'grabbed', workId, quality: d.release.title });
  return g!.id;
}

/** Set by the notifications module. */
export const notifyHook: { send?: (db: pg.Pool, e: { type: string; workId?: string; quality?: string; message?: string; userId?: string }) => Promise<void> } = {};

// ---------- Queue ----------
let lastQueue: (QueueItem & { grabId: string; workId: string; title: string; client: string })[] = [];
export const queueSnapshot = () => lastQueue;

/** Polls download clients: updates progress, imports finished downloads, retries failed or stalled ones with another release. */
export async function checkQueue(db: pg.Pool, f?: Fetch) {
  const { rows: grabs } = await db.query<{ id: string; work_id: string; title: string; client_id: string; client_item_id: string; status: string; release: IndexerRelease; updated_at: Date }>(
    `select g.id, g.work_id, w.title, g.client_id, g.client_item_id, g.status, g.release, g.updated_at from grab g join work w on w.id = g.work_id join download_client c on c.id = g.client_id
     where g.status in ('grabbed', 'downloading')
        or (g.status = 'imported' and (c.options->>'removeCompleted')::boolean and g.updated_at > now() - interval '30 days')`,
  );
  const handling = await getConfig(db, 'downloads');
  const byClient = Map.groupBy(grabs, (g) => g.client_id);
  const snapshot: typeof lastQueue = [];
  for (const [clientId, gs] of byClient) {
    const { rows: [row] } = await db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where id = $1`, [clientId]);
    if (!row) continue;
    let items: QueueItem[];
    try {
      items = await clientFor(row, f).list(row.category);
      await resolve(db, `client:${row.id}`);
    } catch (err) {
      await raise(db, { kind: 'client-down', title: `Can’t reach ${row.name}`, detail: (err as Error).message, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `client:${row.id}` });
      continue;
    }
    for (const g of gs) {
      const item = items.find((i) => i.id.toLowerCase() === g.client_item_id.toLowerCase());
      if (!item) continue;
      if (g.status === 'imported') {
        // Already in the library; the client's "remove when done" option clears it once seeding has stopped.
        if (item.state === 'completed') await clientFor(row, f).remove(item.id, true).catch(() => undefined);
        continue;
      }
      snapshot.push({ ...item, grabId: g.id, workId: g.work_id, title: g.title, client: row.name });
      if ((item.state === 'completed' || item.state === 'seeding') && handling.completedHandling) {
        await db.query(`update grab set status = 'importing', updated_at = now() where id = $1`, [g.id]);
        await enqueue(db, 'import-download', { grabId: g.id, path: item.savePath ? join(item.savePath, item.name) : null }, { dedupeKey: `import-download:${g.id}` });
      } else if (item.state === 'completed' || item.state === 'seeding') {
        // Automatic import is off: leave it for an import by hand (Activity → Downloads).
        if (g.status !== 'downloading') await db.query(`update grab set status = 'downloading', updated_at = now() where id = $1`, [g.id]);
      } else if (item.state === 'failed' || (item.state === 'stalled' && handling.stallMinutes > 0 && Date.now() - g.updated_at.getTime() > handling.stallMinutes * 60000)) {
        await failGrab(db, g, item.errorMessage ?? (item.state === 'stalled' ? 'Stalled with no peers' : 'Download failed'), row, handling, f);
      } else if (item.state !== 'stalled') {
        await db.query(`update grab set status = 'downloading', updated_at = now() where id = $1`, [g.id]);
      }
    }
  }
  lastQueue = snapshot;
  publish('queue', snapshot);
}

async function failGrab(db: pg.Pool, g: { id: string; work_id: string; client_item_id: string; release: IndexerRelease }, reason: string, row: IntegrationRow, handling: Config['downloads'], f?: Fetch) {
  await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [g.id, reason]);
  await db.query(`insert into blocklist (work_id, title, guid, reason) values ($1, $2, $3, $4)`, [g.work_id, g.release.title, g.release.guid, reason]);
  if (handling.removeFailed) await clientFor(row, f).remove(g.client_item_id, true).catch(() => undefined);
  await logActivity(db, { kind: 'failed', workId: g.work_id, message: `${g.release.title} failed (${reason}).${handling.redownloadFailed ? ' Trying another release.' : ''}` });
  await notifyHook.send?.(db, { type: 'failed', workId: g.work_id, message: reason });
  if (handling.redownloadFailed) await enqueue(db, 'search-work', { workId: g.work_id }, { dedupeKey: `search-work:${g.work_id}` });
}

// ---------- Import and rename ----------
const VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|wmv|mov)$/i;
const AUDIO = /\.(flac|mp3|m4a|aac|ogg|opus|wav|alac|ape|wv|dsf)$/i;
/** Side files that travel with a media file of the same name (Settings → Files and import → extra files). */
const sideFiles = (m: Config['media']) => {
  const exts = m.extraFileExtensions.split(',').map((e) => e.trim().replace(/^\./, '').toLowerCase()).filter((e) => /^[a-z0-9]{1,8}$/.test(e));
  return m.importExtraFiles && exts.length ? new RegExp(`\\.(${exts.join('|')})$`, 'i') : undefined;
};
const unsafe = (s: string) => s.replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();

/** Colons in titles become what Settings → Files and import says (file systems don't allow them). */
export function replaceColons(s: string, mode: Config['media']['colonReplacement']) {
  if (mode === 'dash') return s.replace(/:/g, '-');
  if (mode === 'spaceDash') return s.replace(/\s*:/g, ' -');
  if (mode === 'smart') return s.replace(/:(?=\s)/g, ' -').replace(/:/g, '-');
  return s;
}

/** Several episodes in one file, as S01E01 grows: S01E01-E03, S01E01-03, S01E01E02E03 or S01E01.S01E02.S01E03. */
export function multiEpisode(season: number, episodes: number[], style: Config['media']['multiEpisodeStyle']) {
  const p = (n: number) => String(n).padStart(2, '0');
  const first = `S${p(season)}E${p(episodes[0]!)}`;
  if (episodes.length < 2) return first;
  if (style === 'range') return `${first}-${p(episodes.at(-1)!)}`;
  if (style === 'repeat') return `${first}${episodes.slice(1).map((e) => `E${p(e)}`).join('')}`;
  if (style === 'duplicate') return episodes.map((e) => `S${p(season)}E${p(e)}`).join('.');
  return `${first}-E${p(episodes.at(-1)!)}`;
}

export type NamingFormat = { movieFolder: string; movieFile: string; seriesFolder: string; seasonFolder: string; episodeFile: string };
export const DEFAULT_NAMING: NamingFormat = {
  movieFolder: '{title} ({year})',
  movieFile: '{title} ({year}) [{quality}]',
  seriesFolder: '{title} ({year})',
  seasonFolder: 'Season {season:00}',
  episodeFile: '{title} - S{season:00}E{episode:00} - {episodeTitle} [{quality}]',
};

export function formatName(fmt: string, v: Record<string, string | number | undefined>, colons: Config['media']['colonReplacement'] = 'delete'): string {
  const out = fmt.replace(/\{(\w+)(?::(0+))?\}/g, (_m, k: string, pad?: string) => {
    const val = v[k];
    if (val === undefined || val === '') return '';
    return pad && typeof val === 'number' ? String(val).padStart(pad.length, '0') : String(val);
  });
  return unsafe(replaceColons(out, colons).replace(/\(\s*\)|\[\s*\]/g, '')).replace(/(\s+-)+\s*$/, '').replace(/ - (?=- )/g, '').replace(/ - (?=\[)/g, ' ');
}

const qualityLabel = (r: ReturnType<typeof parse>) => [r.resolution, r.source && label(r.source), r.hdr[0] && label(r.hdr[0])].filter(Boolean).join(' ');

/** Where a file for this work should live, following the naming format. */
export async function plannedPath(db: pg.Pool, w: { id: string; kind: string; title: string; year: number | null; path: string | null; root_folder_id: string | null }, facts: ReturnType<typeof parse>, ext: string): Promise<string | undefined> {
  const naming = { ...DEFAULT_NAMING, ...(await getSetting<Partial<NamingFormat>>(db, 'naming')) };
  const media = await getConfig(db, 'media');
  const name = (fmt: string, v: Record<string, string | number | undefined>) => formatName(fmt, v, media.colonReplacement);
  let folder = w.path;
  if (!folder && w.kind === 'album') {
    // Artist/Album (Year)/ under the music folder.
    const { rows: [m] } = await db.query<{ id: string; path: string; artist: string | null }>(
      `select r.id, r.path, (select metadata->>'artistName' from work where id = $1) as artist from root_folder r where r.kind = 'music' order by created_at limit 1`, [w.id]);
    if (!m) return undefined;
    folder = join(m.path, name('{title}', { title: m.artist ?? 'Unknown artist' }), name('{title} ({year})', { title: w.title, year: w.year ?? undefined }));
    await db.query(`update work set path = $2, root_folder_id = $3 where id = $1`, [w.id, folder, m.id]);
  }
  if (!folder) {
    const kind = w.kind === 'movie' ? 'movie' : 'series';
    const { rows: [root] } = await db.query<{ id: string; path: string }>(`select id, path from root_folder where (id = $1 or ($1::uuid is null and kind = $2)) order by created_at limit 1`, [w.root_folder_id, kind]);
    if (!root) return undefined;
    folder = join(root.path, name(kind === 'movie' ? naming.movieFolder : naming.seriesFolder, { title: w.title, year: w.year ?? undefined }));
    await db.query(`update work set path = $2, root_folder_id = $3 where id = $1`, [w.id, folder, root.id]);
  }
  const quality = qualityLabel(facts);
  if (w.kind === 'album') return join(folder, basename(String((facts as { file?: string }).file ?? 'track')) + ext);
  if (w.kind === 'movie') return join(folder, name(naming.movieFile, { title: w.title, year: w.year ?? undefined, quality }) + ext);
  const season = facts.season ?? facts.seasons?.[0] ?? 1;
  const ep = facts.episodes?.[0];
  const { rows: [u] } = await db.query<{ title: string | null }>(
    `select title from unit where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = $2 and (numbering->'aired'->>'episode')::int = $3`, [w.id, season, ep ?? -1],
  );
  let file = name(naming.episodeFile, { title: w.title, season, episode: ep, episodeTitle: u?.title ?? undefined, quality });
  // ponytail: multi-episode styles rewrite the first SxxEyy in the name; formats without one keep the first episode only.
  if (ep !== undefined && facts.episodes!.length > 1) file = file.replace(/S\d{2,}E\d{2,}/, multiEpisode(season, facts.episodes!, media.multiEpisodeStyle));
  return join(folder, name(naming.seasonFolder, { season }), file + ext);
}

async function place(from: string, to: string, hardlinkOnly: boolean, minFreeSpaceMb = 0) {
  await mkdir(dirname(to), { recursive: true });
  try {
    await link(from, to);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return;
    if (hardlinkOnly) throw new Error(`Couldn’t hardlink ${basename(from)} (${code}). Put downloads and the library on the same drive, or turn off hardlink-only mode.`);
    // A hardlink takes no space; a copy does, so check the library drive first.
    if (minFreeSpaceMb > 0) {
      const [fs, size] = await Promise.all([statfs(dirname(to)), stat(from).then((s) => s.size)]);
      const freeMb = (fs.bavail * fs.bsize - size) / 1e6;
      if (freeMb < minFreeSpaceMb) throw new Error(`Not enough space to copy ${basename(from)}: the library drive would have ${Math.max(0, Math.round(freeMb))} MB left, under your ${minFreeSpaceMb} MB minimum.`);
    }
    await copyFile(from, to);
  }
}

/**
 * Moves a file to the recycle bin (Settings → Files and import) and returns where it went, for undo. Keeps the path
 * under the library folder (Show/Season 1/file) so files with the same name don't collide; stamps the move time so
 * the bin can be emptied after the configured days.
 */
export async function recycle(db: pg.Pool, path: string, root: string | null) {
  const media = await getConfig(db, 'media');
  const rel = root && path.startsWith(root + sep) ? relative(root, path) : basename(path);
  const bin = join(media.recycleBinPath || join(root ?? dirname(path), '.recycle'), rel);
  await mkdir(dirname(bin), { recursive: true });
  try {
    await rename(path, bin);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') return bin; // already gone: nothing to move
    await copyFile(path, bin);
    await unlink(path);
  }
  const now = new Date();
  await utimes(bin, now, now).catch(() => undefined);
  if (media.deleteEmptyFolders && root) await removeEmptyFolders(dirname(path), root);
  return bin;
}

/** Removes empty folders from `dir` upwards, never `stopAt` itself or anything outside it. */
export async function removeEmptyFolders(dir: string, stopAt: string) {
  while (dir.startsWith(stopAt + sep)) {
    if (!(await rmdir(dir).then(() => true, () => false))) return; // not empty (or gone)
    dir = dirname(dir);
  }
}

/** Empties recycle-bin files older than the configured days, and the folders they leave behind. */
export async function emptyRecycleBin(db: pg.Pool) {
  const media = await getConfig(db, 'media');
  if (!media.recycleBinDays) return 0;
  const bins = media.recycleBinPath ? [media.recycleBinPath] : (await db.query<{ path: string }>(`select path from root_folder`)).rows.map((r) => join(r.path, '.recycle'));
  const cutoff = Date.now() - media.recycleBinDays * 86_400_000;
  let removed = 0;
  const sweep = async (dir: string, bin: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, e.name);
      if (e.isDirectory()) await sweep(full, bin);
      else if ((await stat(full)).mtimeMs < cutoff) { await unlink(full); removed++; }
    }
    if (dir !== bin) await rmdir(dir).catch(() => undefined);
  };
  for (const bin of bins) await sweep(bin, bin);
  return removed;
}

async function mediaFiles(p: string, media = VIDEO): Promise<string[]> {
  const s = await stat(p).catch(() => undefined);
  if (!s) return [];
  if (s.isFile()) return media.test(p) ? [p] : [];
  const out: string[] = [];
  for (const e of await readdir(p, { withFileTypes: true })) {
    const full = join(p, e.name);
    if (e.isDirectory()) out.push(...(await mediaFiles(full, media)));
    else if (media.test(e.name) && !/sample/i.test(e.name)) out.push(full);
  }
  return out;
}

/** Imports a finished download: hardlinks (or copies) into the library under the naming format, records facts from the release name, replaces worse files. */
export async function importDownload(db: pg.Pool, grabId: string, path: string | null) {
  const { rows: [g] } = await db.query<{ work_id: string; release: IndexerRelease & { version?: string }; unit_ids: string[] }>(`select work_id, release, unit_ids from grab where id = $1`, [grabId]);
  if (!g) return;
  const w = await workInfo(db, g.work_id);
  if (!w || !path) return;
  const hardlinkOnly = Boolean(await getSetting<boolean>(db, 'hardlinkOnly'));
  const media = await getConfig(db, 'media');
  const extras = sideFiles(media);
  const files = await mediaFiles(path, w.kind === 'album' ? AUDIO : VIDEO);
  if (!files.length) {
    await db.query(`update grab set status = 'failed', error = 'No video files in the download' where id = $1`, [grabId]);
    await raise(db, { kind: 'import-failed', workId: w.id, title: `Couldn’t import ${g.release.title}`, detail: `No video files found in ${path}.`, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `import:${grabId}` });
    return;
  }
  const releaseFacts = parse(g.release.title);
  const imported: string[] = [];
  for (const file of files) {
    // Facts come from the release name (richest), with the file name filling episode numbers for season packs.
    const own = parse(basename(file, extname(file)));
    const facts = { ...releaseFacts, ...(own.episodes ? { season: own.season, episodes: own.episodes } : {}), ...(w.kind === 'album' ? { file: basename(file, extname(file)) } : {}), ...(g.release.version ? { version: g.release.version } : {}) };
    const planned = await plannedPath(db, w, facts, extname(file));
    // Rename off: same folder layout, original file name (albums are always named by track).
    const to = planned && !media.renameOnImport && w.kind !== 'album' ? join(dirname(planned), basename(file)) : planned;
    if (!to) {
      await raise(db, { kind: 'no-root', title: `Add a ${w.kind === 'movie' ? 'movies' : 'TV'} folder`, detail: `MUSE downloaded ${g.release.title} but doesn’t know where your ${w.kind === 'movie' ? 'movies' : 'shows'} live.`, actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings' } }], dedupeKey: `no-root:${w.kind}` });
      return;
    }
    try {
      await place(file, to, hardlinkOnly, media.minFreeSpaceMb);
    } catch (err) {
      await db.query(`update grab set status = 'failed', error = $2 where id = $1`, [grabId, (err as Error).message]);
      await raise(db, { kind: 'import-failed', workId: w.id, title: `Couldn’t import ${g.release.title}`, detail: (err as Error).message, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `import:${grabId}` });
      return;
    }
    for (const sub of extras ? (await readdir(dirname(file)).catch(() => [])).filter((n) => extras.test(n) && n.startsWith(basename(file, extname(file)))) : []) {
      await place(join(dirname(file), sub), to.replace(/\.[^.]+$/, '') + sub.slice(basename(file, extname(file)).length), hardlinkOnly).catch(() => undefined);
    }
    const s = await stat(to);
    const { rows: [nf] } = await db.query<{ id: string }>(
      `insert into file (work_id, path, size, mtime, release_title, facts) values ($1, $2, $3, $4, $5, $6)
       on conflict (path) do update set size = excluded.size, mtime = excluded.mtime, release_title = excluded.release_title, facts = excluded.facts returning id`,
      [w.id, to, s.size, s.mtime, g.release.title, facts],
    );
    imported.push(to);
    if (w.kind === 'album') continue;
    await mapFileUnits(db, w.id);
    await replaceOlder(db, w, nf!.id, to);
  }
  if (w.kind === 'album') await mapMusicFiles(db, w.id);
  await db.query(`update grab set status = 'imported', updated_at = now() where id = $1`, [grabId]);
  await logActivity(db, { kind: 'imported', workId: w.id, message: `Imported ${g.release.title}`, data: { files: imported } });
  await notifyHook.send?.(db, { type: 'imported', workId: w.id, quality: qualityLabel(releaseFacts) });
  await refreshHook.refresh?.(db, [...new Set(imported.map((p) => dirname(p)))]);
  await db.query(`update request set status = 'available' where work_id = $1 and status = 'approved'`, [w.id]);
}

/** Set by the media server module. */
export const refreshHook: { refresh?: (db: pg.Pool, paths: string[]) => Promise<void> } = {};

/** An upgrade replaces the old file: it moves to the root folder's .recycle folder (undoable), never straight to deletion. */
async function replaceOlder(db: pg.Pool, w: WorkInfo, newFileId: string, newPath: string) {
  const { rows } = await db.query<{ id: string; path: string }>(
    `select o.id, o.path from file o join file n on n.id = $1
     where o.work_id = $2 and o.id <> n.id and (($3 = 'movie') or o.unit_ids && n.unit_ids) and coalesce(o.facts->>'version', '') = coalesce(n.facts->>'version', '')`,
    [newFileId, w.id, w.kind],
  );
  for (const old of rows) {
    if (old.path === newPath) continue;
    const { rows: [root] } = await db.query<{ path: string }>(`select path from root_folder where id = $1`, [w.root_folder_id]);
    const bin = await recycle(db, old.path, root?.path ?? null);
    await db.query(`delete from file where id = $1`, [old.id]);
    await logActivity(db, { kind: 'upgraded', workId: w.id, message: `Replaced ${basename(old.path)} with a better file`, undo: { action: 'restore-file', from: bin, to: old.path } });
  }
}

/** Rename preview: current path vs where the naming format would put each file. */
export async function renamePlan(db: pg.Pool, workId: string) {
  const w = await workInfo(db, workId);
  if (!w) return [];
  const { rows } = await db.query<{ id: string; path: string; facts: ReturnType<typeof parse> }>(`select id, path, facts from file where work_id = $1 order by path`, [workId]);
  const out = [];
  for (const f of rows) {
    const to = await plannedPath(db, w, f.facts, extname(f.path));
    if (to && to !== f.path) out.push({ fileId: f.id, from: f.path, to });
  }
  return out;
}

export async function applyRename(db: pg.Pool, workId: string) {
  const plan = await renamePlan(db, workId);
  const { deleteEmptyFolders } = await getConfig(db, 'media');
  const { rows: [root] } = await db.query<{ path: string | null }>(`select r.path from work w left join root_folder r on r.id = w.root_folder_id where w.id = $1`, [workId]);
  for (const p of plan) {
    await mkdir(dirname(p.to), { recursive: true });
    await rename(p.from, p.to);
    await db.query(`update file set path = $2 where id = $1`, [p.fileId, p.to]);
    if (deleteEmptyFolders && root?.path) await removeEmptyFolders(dirname(p.from), root.path);
  }
  if (plan.length) await logActivity(db, { kind: 'renamed', workId, message: `Renamed ${plan.length} file${plan.length === 1 ? '' : 's'}`, undo: { action: 'rename-back', moves: plan.map((p) => ({ from: p.to, to: p.from })) } });
  return plan.length;
}

export { evaluate };
