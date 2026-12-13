import { detectRedirect, episodeOrderings, HttpError, type Tmdb, type Tvdb, type TvdbEpisodeLike } from '@muse/metadata';
import type pg from 'pg';
import { enqueue, logActivity, publish } from './jobs.ts';

export type TmdbType = 'movie' | 'tv';
type Db = pg.Pool | pg.ClientBase;
export type Alias = { provider: string; namespace: string; value: string; status?: 'current' | 'redirected'; redirectTo?: string };

export type LibraryEntry = {
  id: string;
  type: TmdbType | 'music';
  kind: string;
  tmdbId: number | null;
  mbid?: string | null;
  title: string;
  artistName?: string | null;
  albumTitle?: string | null;
  albumMbid?: string | null;
  lengthMs?: number | null;
  parentWorkId?: string | null;
  year: number | null;
  monitored: boolean;
  addedAt: string;
  status: 'wanted' | 'available' | 'skipped'; // skipped: in the library, nothing on disk, and not downloading
  overview: string | null;
  posterPath: string | null;
  backdropPath: string | null;
  path: string | null;
  targetId: string | null;
  ordering: 'aired' | 'dvd' | 'absolute';
  /** Extra quality targets this title also keeps a copy at. */
  versions: string[];
  sizeOnDisk: number;
  episodes: { have: number; total: number } | null;
  tracks?: { have: number; total: number } | null;
  albums?: { have: number; total: number } | null;
  /** The resolution most of its files have (best wins a tie), for the badge beside "In library". */
  resolution: string | null;
  /** Dominant audio format for music albums (e.g. "FLAC 24-bit", "FLAC", "MP3 320"). */
  audioFormat?: string | null;
  tags: string[];
};

const KIND = { movie: 'movie', tv: 'series' } as const;
const TYPE: Record<string, LibraryEntry['type']> = { movie: 'movie', series: 'tv', artist: 'music', album: 'music', track: 'music' };

const AUDIO_FORMAT_SQL = `(
  select coalesce(
    nullif(f.facts->'mediaInfo'->>'musicFormat', ''),
    case
      when lower(f.path) like '%.flac' then 'flac'
      when lower(f.path) like '%.alac' then 'alac'
      when lower(f.path) like '%.wav' then 'wav'
      when lower(f.path) like '%.opus' then 'opus'
      when lower(f.path) like '%.ogg' then 'ogg'
      when lower(f.path) like '%.m4a' then 'aac'
      when lower(f.path) like '%.mp3' then 'mp3'
    end
  )
  from file f where f.work_id = w.id
  group by 1 order by count(*) desc limit 1
)`;

const FORMAT_LABELS: Record<string, string> = {
  'flac-24bit': '24-bit FLAC',
  flac: 'FLAC',
  alac: 'ALAC',
  wav: 'WAV',
  'mp3-320': 'MP3 320',
  'mp3-v0': 'MP3 V0',
  'mp3-256': 'MP3 256',
  'mp3-v2': 'MP3 V2',
  'mp3-192': 'MP3 192',
  'mp3-128': 'MP3 128',
  mp3: 'MP3',
  aac: 'AAC',
  opus: 'Opus',
  ogg: 'OGG',
};

// Aired, monitored episodes of a series and how many have a file. `unit.file_count` is maintained by triggers on `file`;
// `w.kind = 'series'` is a one-time filter, so movies skip it.
const EPISODES = `
    select count(*)::int as total, count(*) filter (where u.file_count > 0)::int as have
    from unit u
    where w.kind = 'series' and u.work_id = w.id and u.kind = 'episode' and u.monitored and u.air_date <= current_date`;

const TRACKS = `
    select count(*)::int as total, count(*) filter (where u.file_count > 0)::int as have
    from unit u
    where w.kind = 'album' and u.work_id = w.id and u.kind = 'track'`;

const ARTIST_ALBUMS = `
    select count(*)::int as total,
           count(*) filter (where coalesce(afs.file_count, 0) > 0)::int as have,
           coalesce(sum(afs.size_on_disk), 0)::float8 as size,
           coalesce(sum(afs.file_count), 0)::int as files,
           (select coalesce(a2.metadata->>'poster_path', case when a2mb.value is not null then 'https://coverartarchive.org/release-group/' || a2mb.value || '/front-500' end)
            from work a2
            left join work_file_stats a2fs on a2fs.work_id = a2.id
            left join external_id a2mb on a2mb.work_id = a2.id and a2mb.provider = 'musicbrainz' and a2mb.namespace = 'release_group' and a2mb.status = 'current'
            where a2.kind = 'album' and a2.status = 'active' and a2.metadata->>'parentWorkId' = w.id::text
              and (a2.metadata->>'poster_path' is not null or a2mb.value is not null)
            order by (coalesce(a2fs.file_count, 0) > 0) desc, a2.year desc nulls last limit 1) as fallback_cover
    from work a
    left join work_file_stats afs on afs.work_id = a.id
    where w.kind = 'artist' and a.kind = 'album' and a.status = 'active' and a.metadata->>'parentWorkId' = w.id::text`;

// Series with at least one aired, monitored episode still missing a file. Backed by `work_missing_episode`
// (O(incomplete series) instead of scanning all episodes and files on every read).
// Unique on work_id so Postgres drops the join entirely when a query doesn't read these columns.
export const ALL_EPISODES = `
    select work_id, 1 as total, 0 as have
    from work_missing_episode
    where earliest_air_date <= current_date`;
export const ALL_FILES = `select work_id, size_on_disk::float8 as size, file_count as files from work_file_stats`;
const ARTIST_ALL_FILES = `
    select a.metadata->>'parentWorkId' as artist_id, coalesce(sum(fs.size), 0)::float8 as size, coalesce(sum(fs.files), 0)::int as files
    from work a join (${ALL_FILES}) fs on fs.work_id = a.id
    where a.kind = 'album' and a.status = 'active' and a.metadata ? 'parentWorkId'
    group by 1`;

const SELECT = `
  select w.id, w.kind, w.title, w.year, w.monitored, w.added_at, w.path, w.target_id, coalesce(w.metadata->>'ordering', 'aired') as ordering, coalesce(w.metadata->'versions', '[]') as versions, coalesce(w.tags, '{}') as tags,
         e.value as tmdb_id,
         mb.value as mbid,
         w.metadata->>'artistName' as artist_name,
         w.metadata->>'albumTitle' as album_title,
         w.metadata->>'albumMbid' as album_mbid,
         (w.metadata->>'lengthMs')::int as length_ms,
         w.metadata->>'parentWorkId' as parent_work_id,
         coalesce(s.payload->>'overview', w.metadata->>'overview') as overview,
         coalesce(
           s.payload->>'poster_path',
           w.metadata->>'poster_path',
           aa.fallback_cover,
           case when w.kind = 'album' and mb.value is not null then 'https://coverartarchive.org/release-group/' || mb.value || '/front-500' end
         ) as poster_path,
         coalesce(s.payload->>'backdrop_path', w.metadata->>'backdrop_path') as backdrop_path,
         (coalesce(fs.size_on_disk, 0) + coalesce(aa.size, 0))::float8 as size,
         (coalesce(fs.file_count, 0) + coalesce(aa.files, 0))::int as files,
         ep.total, ep.have,
         tr.total as track_total, tr.have as track_have,
         aa.total as album_total, aa.have as album_have,
         (select f.facts->>'resolution' from file f where f.work_id = w.id and f.facts ? 'resolution'
          group by 1 order by count(*) desc, array_position(array['2160p','1080p','720p','576p','480p'], f.facts->>'resolution') limit 1) as resolution,
         case when w.kind in ('album', 'track') then ${AUDIO_FORMAT_SQL} end as audio_format
  from work w
  left join work_file_stats fs on fs.work_id = w.id
  left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
  left join external_id mb on mb.work_id = w.id and mb.provider = 'musicbrainz' and mb.namespace in ('artist', 'release_group', 'recording') and mb.status = 'current'
  left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
  left join lateral (${EPISODES}) ep on true
  left join lateral (${TRACKS}) tr on true
  left join lateral (${ARTIST_ALBUMS}) aa on true
  where w.added_at is not null and w.status = 'active'`;

type Row = {
  id: string; kind: string; title: string; year: number | null; monitored: boolean; added_at: Date; path: string | null; target_id: string | null; ordering: string; versions: string[]; tags: string[]; tmdb_id: string | null; mbid: string | null;
  artist_name: string | null; album_title: string | null; album_mbid: string | null; length_ms: number | null; parent_work_id: string | null;
  overview: string | null; poster_path: string | null; backdrop_path: string | null; size: number; files: number; total: number | null; have: number | null;
  track_total: number | null; track_have: number | null; album_total: number | null; album_have: number | null;
  resolution: string | null; audio_format: string | null;
};

const toEntry = (r: Row): LibraryEntry => ({
  id: r.id,
  type: TYPE[r.kind] ?? 'movie',
  kind: r.kind,
  tmdbId: r.tmdb_id ? Number(r.tmdb_id) : null,
  title: r.title,
  year: r.year,
  monitored: r.monitored,
  addedAt: r.added_at.toISOString(),
  // A series is available once every aired, monitored episode has a file; artists, albums, and tracks are available when files exist.
  status: r.files > 0 && (r.total ?? 0) === (r.have ?? 0) ? 'available' : r.monitored ? 'wanted' : 'skipped',
  overview: r.overview,
  posterPath: r.poster_path,
  backdropPath: r.backdrop_path,
  path: r.path,
  targetId: r.target_id,
  ordering: r.ordering as LibraryEntry['ordering'],
  versions: r.versions,
  sizeOnDisk: r.size,
  episodes: r.kind === 'series' ? { have: r.have ?? 0, total: r.total ?? 0 } : null,
  resolution: r.resolution,
  tags: r.tags ?? [],
  ...(r.kind === 'artist' || r.kind === 'album' || r.kind === 'track' ? {
    mbid: r.mbid ?? null,
    artistName: r.artist_name ?? null,
    ...(r.kind === 'track' ? { albumTitle: r.album_title ?? null, albumMbid: r.album_mbid ?? null, lengthMs: r.length_ms ?? null } : {}),
    parentWorkId: r.parent_work_id ?? null,
    tracks: r.kind === 'album' ? { have: r.track_have ?? 0, total: r.track_total ?? 0 } : null,
    albums: r.kind === 'artist' ? { have: r.album_have ?? 0, total: r.album_total ?? 0 } : null,
    audioFormat: r.audio_format ? (FORMAT_LABELS[r.audio_format.toLowerCase()] ?? r.audio_format.toUpperCase()) : null,
  } : {}),
});

/**
 * Ratings someone may see (from `allowedRatings`), or null for everything. With a list, a film or show is kept only
 * if its US rating is on it: unrated ones go too. Music has no ratings and always stays. `p` is the SQL parameter.
 */
export type Allowed = string[] | null;
export const withinAllowed = (p: string) => `(${p}::text[] is null or w.kind not in ('movie', 'series') or (
  select tmdb_certification(s.payload) from external_id e join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
  where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1) = any (${p}::text[]))`;

/** Which of these works someone with these allowed ratings may see. */
export async function visibleWorks(db: Db, ids: string[], allowed: Allowed): Promise<Set<string>> {
  if (!allowed) return new Set(ids);
  return new Set((await db.query<{ id: string }>(`select w.id from work w where w.id = any ($1::uuid[]) and ${withinAllowed('$2')}`, [ids, allowed])).rows.map((r) => r.id));
}

export async function listLibrary(db: Db, allowed: Allowed = null): Promise<LibraryEntry[]> {
  return (await db.query<Row>(`${SELECT} and ${withinAllowed('$1')} order by w.added_at desc`, [allowed])).rows.map(toEntry);
}

export type LibraryQuery = {
  type: 'movie' | 'tv' | 'music'; kind?: 'artist' | 'album' | 'track'; q?: string; status?: 'available' | 'wanted' | 'skipped'; decade?: number; genre?: string; tag?: string; monitored?: boolean;
  sort?: 'added' | 'title' | 'year' | 'size'; dir?: 'asc' | 'desc'; offset?: number; limit?: number;
};

const SORTS = { added: 'added_at', title: 'lower(title)', year: 'year', size: 'size' } as const;
const AVAILABLE = `(files > 0 and coalesce(total, 0) = coalesce(have, 0))`;

/** One page of a library tab, filtered and sorted in Postgres, with the total and the decades and genres present. */
export async function libraryPage(db: Db, q: LibraryQuery, allowed: Allowed = null) {
  const kinds = q.type === 'music' ? [q.kind === 'album' ? 'album' : q.kind === 'track' ? 'track' : 'artist'] : [q.type === 'movie' ? 'movie' : 'series'];
  const args: unknown[] = [kinds];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const where = ['w.added_at is not null', `w.status = 'active'`, 'w.kind = any ($1)'];
  const text = q.q?.trim();
  if (text) {
    const p = arg(text);
    where.push(q.type === 'music' && (q.kind === 'album' || q.kind === 'track')
      ? `(strpos(lower(w.title), lower(${p})) > 0 or strpos(lower(coalesce(w.metadata->>'artistName', '')), lower(${p})) > 0 or strpos(lower(coalesce(w.metadata->>'albumTitle', '')), lower(${p})) > 0)`
      : `strpos(lower(w.title), lower(${p})) > 0`);
  }
  if (q.decade) where.push(`w.year between ${arg(q.decade)} and ${arg(q.decade + 9)}`);
  if (q.genre) where.push(`w.genres @> array[${arg(q.genre)}::text]`); // @>, not = any: only @> uses the GIN index
  if (q.tag) where.push(`w.tags @> array[${arg(q.tag.trim().toLowerCase())}::text]`);
  if (q.monitored !== undefined) where.push(`w.monitored = ${arg(q.monitored)}`);
  if (allowed) where.push(withinAllowed(arg(allowed)));
  const sort = q.sort ?? 'added';
  const dir = (q.dir ?? (sort === 'title' ? 'asc' : 'desc')) === 'asc' ? 'asc' : 'desc';
  const limit = Math.min(q.limit ?? 60, 200);
  const offset = Math.max(0, q.offset ?? 0);
  const isArtist = q.type === 'music' && q.kind !== 'album' && q.kind !== 'track';
  // First rank the matching works on cheap columns only (the window count gives the total without a second scan),
  // then load artwork and overviews for just the page.
  const { rows: ids } = await db.query<{ id: string; n: number }>(
    `select id, count(*) over ()::int as n from (
       select w.id, w.title, w.year, w.added_at, w.monitored,
              (coalesce(fs.size, 0) ${isArtist ? '+ coalesce(af.size, 0)' : ''}) as size,
              (coalesce(fs.files, 0) ${isArtist ? '+ coalesce(af.files, 0)' : ''}) as files,
              ep.total, ep.have
       from work w
       left join (${ALL_FILES}) fs on fs.work_id = w.id
       ${isArtist ? `left join (${ARTIST_ALL_FILES}) af on af.artist_id = w.id::text` : ''}
       left join (${ALL_EPISODES}) ep on ep.work_id = w.id
       where ${where.join(' and ')}
     ) x ${q.status ? `where ${q.status === 'available' ? AVAILABLE : `not ${AVAILABLE} and ${q.status === 'wanted' ? '' : 'not '}monitored`}` : ''}
     order by ${SORTS[sort]} ${dir} nulls last, id limit ${limit} offset ${offset}`,
    args,
  );
  const byId = new Map((await db.query<Row>(`${SELECT} and w.id = any ($1) and ${withinAllowed('$2')}`, [ids.map((r) => r.id), allowed])).rows.map((r) => [r.id, r]));
  const rows = ids.flatMap((r) => byId.get(r.id) ?? []);
  const { rows: d } = await db.query<{ decade: number }>(
    `select distinct (year / 10 * 10)::int as decade from work where added_at is not null and status = 'active' and kind = any ($1) and year is not null order by 1 desc`, [kinds],
  );
  const { rows: g } = await db.query<{ genre: string }>(
    `select distinct unnest(genres) as genre from work where added_at is not null and status = 'active' and kind = any ($1) order by 1`, [kinds],
  );
  const { rows: tg } = await db.query<{ tag: string }>(
    `select distinct unnest(tags) as tag from work where added_at is not null and status = 'active' and kind = any ($1) order by 1`, [kinds],
  );
  // ponytail: an offset past the end reports total 0; clients only page forward from 0.
  return { total: ids[0]?.n ?? 0, items: rows.map(toEntry), decades: d.map((r) => r.decade), genres: g.map((r) => r.genre), tags: tg.map((r) => r.tag) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const entriesFor = async (db: Db, ids: string[], allowed: Allowed = null) =>
  new Map((await db.query<Row>(`${SELECT} and w.id = any ($1::uuid[]) and ${withinAllowed('$2')}`, [ids, allowed])).rows.map((r) => [r.id, toEntry(r)]));

/**
 * Library entries for the titles a screen shows, by the keys the web app uses: "movie-<tmdb id>", "tv-<tmdb id>",
 * "artist-<mbid>", "album-<mbid>", or a work id. Keys not in the library are left out. Older IDs of merged titles still find the surviving title.
 */
export async function libraryLookup(db: Db, keys: string[], allowed: Allowed = null): Promise<Record<string, LibraryEntry>> {
  const tmdb = keys.map((k) => /^(movie|tv)-(\d+)$/.exec(k)).filter((m): m is RegExpExecArray => Boolean(m));
  const mb = keys.map((k) => /^(artist|album|track)-([0-9a-f-]{36})$/i.exec(k)).filter((m): m is RegExpExecArray => Boolean(m));
  const byKey = new Map<string, string>(keys.filter((k) => UUID.test(k)).map((k) => [k, k]));
  if (tmdb.length) {
    const { rows } = await db.query<{ k: string; work_id: string }>(
      `select x.k, e.work_id from unnest($1::text[], $2::text[], $3::text[]) as x(k, ns, v)
       join external_id e on e.provider = 'tmdb' and e.namespace = x.ns and e.value = x.v and e.work_id is not null`,
      [tmdb.map((m) => m[0]), tmdb.map((m) => m[1]), tmdb.map((m) => m[2])],
    );
    for (const r of rows) byKey.set(r.k, r.work_id);
  }
  if (mb.length) {
    const { rows } = await db.query<{ k: string; work_id: string }>(
      `select x.k, e.work_id from unnest($1::text[], $2::text[], $3::text[]) as x(k, ns, v)
       join external_id e on e.provider = 'musicbrainz' and e.namespace = x.ns and lower(e.value) = lower(x.v) and e.work_id is not null`,
      [mb.map((m) => m[0]), mb.map((m) => (m[1] === 'album' ? 'release_group' : m[1] === 'track' ? 'recording' : 'artist')), mb.map((m) => m[2])],
    );
    for (const r of rows) byKey.set(r.k, r.work_id);
  }
  const entries = await entriesFor(db, [...new Set(byKey.values())], allowed);
  const out: Record<string, LibraryEntry> = {};
  for (const [k, id] of byKey) { const e = entries.get(id); if (e) out[k] = e; }
  return out;
}

/** Quick search over the whole library (exact title, then starts-with, then contains); without a query, the latest added. */
export async function librarySearch(db: Db, q: string | undefined, limit: number, allowed: Allowed = null) {
  const text = q?.trim().toLowerCase();
  const { rows } = text
    ? await db.query<{ id: string }>(
        `select id from work w where added_at is not null and status = 'active' and strpos(lower(title), $1) > 0 and ${withinAllowed('$3')}
         order by case when lower(title) = $1 then 0 when starts_with(lower(title), $1) then 1 else 2 end, added_at desc limit $2`,
        [text, limit, allowed],
      )
    : await db.query<{ id: string }>(`select id from work w where added_at is not null and status = 'active' and kind <> 'album' and ${withinAllowed('$2')} order by added_at desc limit $1`, [limit, allowed]);
  const entries = await entriesFor(db, rows.map((r) => r.id), allowed);
  return rows.flatMap((r) => entries.get(r.id) ?? []);
}

/** Slim list of everything in the library, for status badges and quick search: no overviews, sizes or episodes. */
export async function libraryIndex(db: Db, allowed: Allowed = null) {
  const { rows } = await db.query<{ id: string; kind: string; title: string; year: number | null; monitored: boolean; added_at: Date; tmdb_id: string | null; poster_path: string | null; available: boolean }>(
    `select w.id, w.kind, w.title, w.year, w.monitored, w.added_at, e.value as tmdb_id,
            coalesce(
              s.payload->>'poster_path',
              w.metadata->>'poster_path',
              case when w.kind = 'album' and mb.value is not null then 'https://coverartarchive.org/release-group/' || mb.value || '/front-500' end
            ) as poster_path,
            coalesce(fs.files, 0) > 0 and coalesce(ep.total, 0) = coalesce(ep.have, 0) as available
     from work w
     left join (${ALL_FILES}) fs on fs.work_id = w.id
     left join (${ALL_EPISODES}) ep on ep.work_id = w.id
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join external_id mb on mb.work_id = w.id and mb.provider = 'musicbrainz' and mb.namespace = 'release_group' and mb.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.added_at is not null and w.status = 'active' and ${withinAllowed('$1')} order by w.added_at desc`, [allowed],
  );
  return rows.map((r) => ({
    id: r.id, type: TYPE[r.kind] ?? 'movie', kind: r.kind, tmdbId: r.tmdb_id ? Number(r.tmdb_id) : null, title: r.title, year: r.year, monitored: r.monitored,
    addedAt: r.added_at.toISOString(), posterPath: r.poster_path, status: r.available ? ('available' as const) : r.monitored ? ('wanted' as const) : ('skipped' as const),
  }));
}

export async function entryById(db: Db, id: string, allowed: Allowed = null): Promise<LibraryEntry | undefined> {
  const r = (await db.query<Row>(`${SELECT} and w.id = $1 and ${withinAllowed('$2')}`, [id, allowed])).rows[0];
  return r && toEntry(r);
}

/** The work owning any of these aliases (current or redirected). */
export async function workForAliases(db: Db, aliases: Alias[]): Promise<string | undefined> {
  if (!aliases.length) return undefined;
  const r = await db.query<{ work_id: string }>(
    `select work_id from external_id e join unnest($1::text[], $2::text[], $3::text[]) as a(p, n, v) on e.provider = a.p and e.namespace = a.n and e.value = a.v
     where work_id is not null limit 1`,
    [aliases.map((a) => a.provider), aliases.map((a) => a.namespace), aliases.map((a) => a.value)],
  );
  return r.rows[0]?.work_id;
}

const workForAlias = (db: Db, type: TmdbType, tmdbId: number) => workForAliases(db, [{ provider: 'tmdb', namespace: type, value: String(tmdbId) }]);

export async function attachAliases(db: Db, workId: string, aliases: Alias[]) {
  for (const a of aliases) {
    // ponytail: an alias already owned by another work is a duplicate signal; it is kept on its owner and left for the merge flow.
    await db.query(
      `insert into external_id (provider, namespace, value, work_id, status, redirect_to) values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
      [a.provider, a.namespace, a.value, workId, a.status ?? 'current', a.status === 'redirected' ? a.redirectTo : null],
    );
  }
}

/** Finds or creates a work from what an importer or the scanner knows, without calling TMDB. Metadata is filled in by a job. */
export async function upsertWork(db: Db, w: { kind: string; title: string; year?: number | null; aliases: Alias[]; path?: string | null; rootFolderId?: string | null; monitored?: boolean; addedAt?: string | null; inLibrary?: boolean }): Promise<{ id: string; created: boolean }> {
  const inLib = w.inLibrary ?? true;
  const known = await workForAliases(db, w.aliases);
  let id = known;
  if (!id) {
    const ins = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, root_folder_id, added_at, monitored) values ($1, $2, $3, $4, $5, case when $8 then coalesce($6::timestamptz, now()) end, $7) returning id`,
      [w.kind, w.title, w.year ?? null, w.path ?? null, w.rootFolderId ?? null, w.addedAt ?? null, w.monitored ?? inLib, inLib],
    );
    id = ins.rows[0]!.id;
  } else {
    await db.query(
      `update work set added_at = case when $6 then coalesce(added_at, coalesce($2::timestamptz, now())) else added_at end, path = coalesce(path, $3), root_folder_id = coalesce(root_folder_id, $4), monitored = case when $6 then coalesce($5, monitored) else monitored end, updated_at = now() where id = $1`,
      [id, w.addedAt ?? null, w.path ?? null, w.rootFolderId ?? null, w.monitored ?? null, inLib],
    );
  }
  await attachAliases(db, id, w.aliases);
  return { id, created: !known };
}

type TmdbDetails = {
  id: number;
  title?: string;
  name?: string;
  overview?: string | null;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  first_air_date?: string;
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
};

const tmdbAliases = (type: TmdbType, d: TmdbDetails): Alias[] => {
  const ns = type === 'movie' ? 'movie' : 'series';
  const out: Alias[] = [{ provider: 'tmdb', namespace: type, value: String(d.id) }];
  if (d.external_ids?.imdb_id) out.push({ provider: 'imdb', namespace: ns, value: d.external_ids.imdb_id });
  if (d.external_ids?.tvdb_id) out.push({ provider: 'tvdb', namespace: ns, value: String(d.external_ids.tvdb_id) });
  return out;
};

export async function saveTmdbRecord(db: Db, type: TmdbType, details: TmdbDetails) {
  await db.query(
    `insert into source_record (provider, namespace, value, payload) values ('tmdb', $1, $2, $3)
     on conflict (provider, namespace, value) do update set payload = excluded.payload, fetched_at = now()`,
    [type, String(details.id), details],
  );
}

/** Adds a TMDB title to the library. Idempotent: an existing alias (current or redirected) resolves to the same work. */
export async function addToLibrary(
  db: pg.Pool,
  tmdb: Tmdb,
  type: TmdbType,
  tmdbId: number,
  opts: {
    targetId?: string | null;
    rootFolderId?: string | null;
    monitored?: boolean;
    search?: boolean;
    searchAfterSync?: boolean;
  } = {},
): Promise<LibraryEntry> {
  const monitored = opts.monitored ?? true;
  const shouldSearch = opts.search ?? (opts.monitored !== false);
  const searchAfterSync = Boolean(opts.searchAfterSync);
  const enqueueWorkJobs = async (c: pg.ClientBase, workId: string) => {
    if (type === 'tv') {
      await enqueue(
        c,
        'sync-episodes',
        searchAfterSync ? { workId, searchAfter: true } : { workId },
        { dedupeKey: `sync-episodes:${workId}`, ...(searchAfterSync ? { priority: 10 } : {}) },
      );
    }
    if (shouldSearch && !(type === 'tv' && searchAfterSync)) {
      await enqueue(c, 'search-work', { workId }, { dedupeKey: `search-work:${workId}` });
    }
  };

  const known = await workForAlias(db, type, tmdbId);
  if (known) {
    const client = await db.connect();
    try {
      await client.query('begin');
      await client.query(
        `update work
         set added_at = coalesce(added_at, now()),
             monitored = $2,
             target_id = coalesce($3, target_id),
             root_folder_id = coalesce($4, root_folder_id),
             updated_at = now()
         where id = $1`,
        [known, monitored, opts.targetId ?? null, opts.rootFolderId ?? null],
      );
      await enqueueWorkJobs(client, known);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    return (await entryById(db, known))!;
  }

  const details = (type === 'movie' ? await tmdb.movie(tmdbId) : await tmdb.tv(tmdbId)) as TmdbDetails;
  const redirectedTo = detectRedirect(tmdbId, details);
  const client = await db.connect();
  let workId: string;
  try {
    await client.query('begin');
    // Serialize concurrent additions of the same TMDB ID from alias lookup through commit so duplicates can't race.
    const lockKey = `tmdb:${type}:${redirectedTo ?? tmdbId}`;
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [lockKey]);
    // TMDB merged this ID into one we may already hold; otherwise any cross-ID (IMDb, TVDB) may already be ours.
    workId = (await workForAliases(client, tmdbAliases(type, details))) ?? '';
    if (!workId) {
      const date = details.release_date || details.first_air_date;
      const ins = await client.query<{ id: string }>(
        `insert into work (kind, title, year, target_id, root_folder_id, added_at, monitored)
         values ($1, $2, $3, $4, $5, now(), $6) returning id`,
        [KIND[type], details.title ?? details.name ?? 'Untitled', date ? Number(date.slice(0, 4)) : null, opts.targetId ?? null, opts.rootFolderId ?? null, monitored],
      );
      workId = ins.rows[0]!.id;
    } else {
      await client.query(
        `update work
         set added_at = coalesce(added_at, now()),
             monitored = $2,
             target_id = coalesce($3, target_id),
             root_folder_id = coalesce($4, root_folder_id),
             updated_at = now()
         where id = $1`,
        [workId, monitored, opts.targetId ?? null, opts.rootFolderId ?? null],
      );
    }
    await attachAliases(client, workId, tmdbAliases(type, details));
    if (redirectedTo) await attachAliases(client, workId, [{ provider: 'tmdb', namespace: type, value: String(tmdbId), status: 'redirected', redirectTo: String(redirectedTo) }]);
    await saveTmdbRecord(client, type, details);
    await enqueueWorkJobs(client, workId);
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
  const entry = (await entryById(db, workId))!;
  await logActivity(db, { kind: 'added', workId, message: `Added ${entry.title} to the library` });
  return entry;
}

/** Removes from the library but keeps the work and its aliases, so re-adding is instant and history survives. Files are never touched. */
export async function removeFromLibrary(db: pg.Pool, id: string): Promise<boolean> {
  const r = await db.query<{ title: string }>(`update work set added_at = null, monitored = false, updated_at = now() where id = $1 and added_at is not null returning title`, [id]);
  if (r.rowCount !== 1) return false;
  // A list put it there: exclude it, so no list adds it again (people can lift that in Settings → Lists).
  await db.query(
    `insert into list_exclusion (type, tmdb_id, title, reason)
     select e.namespace, e.value::int, $2, 'Removed from the library after a list added it' from external_id e
     where e.work_id = $1 and e.provider = 'tmdb' and e.status = 'current'
       and exists (select 1 from list_subscription_item i where i.type = e.namespace and i.tmdb_id::text = e.value and i.acted in ('added', 'requested'))
     on conflict do nothing`, [id, r.rows[0]!.title]);
  await db.query(
    `insert into music_list_exclusion (kind, mbid, title, artist_name, reason)
     select case when e.namespace = 'release_group' then 'album' when e.namespace = 'recording' then 'track' else 'artist' end, lower(e.value), w.title, w.metadata->>'artistName', 'Removed from the library after a list added it'
     from external_id e join work w on w.id = e.work_id
     where e.work_id = $1 and e.provider = 'musicbrainz' and e.namespace in ('artist', 'release_group', 'recording') and e.status = 'current'
       and exists (select 1 from music_list_subscription_item i where i.kind = case when e.namespace = 'release_group' then 'album' when e.namespace = 'recording' then 'track' else 'artist' end and lower(i.mbid) = lower(e.value) and i.acted in ('added', 'requested'))
     on conflict do nothing`, [id]);
  await logActivity(db, { kind: 'removed', workId: id, message: `Removed ${r.rows[0]!.title} from the library`, undo: { action: 'readd', workId: id } });
  const { dispatchAutomationHooks } = await import('./hooks.ts');
  void dispatchAutomationHooks(db, { event: 'delete', workId: id, title: r.rows[0]!.title, message: `Removed ${r.rows[0]!.title} from the library` }).catch(() => undefined);
  return true;
}

/** Fills in TMDB metadata for works created from imports or folders (resolving TMDB via IMDb/TVDB when needed). */
export async function refreshMetadata(db: pg.Pool, tmdb: Tmdb, workId: string) {
  const { rows } = await db.query<{ kind: string; provider: string; value: string }>(
    `select w.kind, e.provider, e.value from work w join external_id e on e.work_id = w.id and e.status = 'current' where w.id = $1`,
    [workId],
  );
  const kind = rows[0]?.kind;
  if (kind !== 'movie' && kind !== 'series') return;
  const type: TmdbType = kind === 'movie' ? 'movie' : 'tv';
  let tmdbId = Number(rows.find((r) => r.provider === 'tmdb')?.value) || undefined;
  if (!tmdbId) {
    for (const [provider, source] of [['imdb', 'imdb_id'], ['tvdb', 'tvdb_id']] as const) {
      const v = rows.find((r) => r.provider === provider)?.value;
      if (!v) continue;
      const found = await tmdb.find(v, source);
      tmdbId = (type === 'movie' ? found.movie_results : found.tv_results)[0]?.id;
      if (tmdbId) break;
    }
  }
  if (!tmdbId) return;
  const details = (type === 'movie' ? await tmdb.movie(tmdbId) : await tmdb.tv(tmdbId)) as TmdbDetails;
  await attachAliases(db, workId, tmdbAliases(type, details));
  await saveTmdbRecord(db, type, details);
  const date = details.release_date || details.first_air_date;
  const metaPatch: Record<string, unknown> = {};
  if (details.poster_path) metaPatch.poster_path = details.poster_path;
  if (details.backdrop_path) metaPatch.backdrop_path = details.backdrop_path;
  if (details.overview) metaPatch.overview = details.overview;
  await db.query(
    `update work set title = $2, year = coalesce($3, year), metadata = metadata || $4::jsonb, updated_at = now() where id = $1`,
    [workId, details.title ?? details.name, date ? Number(date.slice(0, 4)) : null, metaPatch],
  );
  if (type === 'tv') await enqueue(db, 'sync-episodes', { workId }, { dedupeKey: `sync-episodes:${workId}` });
}

type HydrationTracker = { inFlight: Set<string>; failedAt: Map<string, number> };
const hydrationTrackers = new WeakMap<pg.Pool, HydrationTracker>();
const HYDRATE_COOLDOWN_MS = 10 * 60_000;

function trackerFor(db: pg.Pool): HydrationTracker {
  let t = hydrationTrackers.get(db);
  if (!t) {
    t = { inFlight: new Set(), failedAt: new Map() };
    hydrationTrackers.set(db, t);
  }
  return t;
}

async function hasPoster(db: pg.Pool, workId: string): Promise<boolean> {
  const { rows: [r] } = await db.query<{ ok: boolean }>(
    `select coalesce(
       (select s.payload->>'poster_path' from external_id e join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1),
       w.metadata->>'poster_path'
     ) is not null as ok from work w where w.id = $1`,
    [workId],
  );
  return Boolean(r?.ok);
}

async function hydrateOneWork(db: pg.Pool, tmdb: Tmdb, workId: string): Promise<boolean> {
  try {
    await refreshMetadata(db, tmdb, workId);
    if (await hasPoster(db, workId)) {
      await db.query(`update job set status = 'done', finished_at = now() where dedupe_key = $1 and status = 'queued'`, [`refresh-metadata:${workId}`]).catch(() => undefined);
      return true;
    }
    // No TMDB/IMDb/TVDB hit yet (e.g. missing/unlinked IDs): try high-confidence rematch.
    const { rematchWork } = await import('./changes.ts');
    const rec = await rematchWork(db, workId, tmdb, undefined, { enqueueRefresh: false }).catch(() => ({ status: 'unmatched' as const }));
    if (rec.status === 'matched') {
      await refreshMetadata(db, tmdb, workId);
      await db.query(`update job set status = 'done', finished_at = now() where dedupe_key = $1 and status = 'queued'`, [`refresh-metadata:${workId}`]).catch(() => undefined);
      return await hasPoster(db, workId);
    }
    return false;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) {
      // Stale TMDB ID (common in Radarr/Sonarr imports): try automatic recovery right away.
      const { rows } = await db.query<{ namespace: string; value: string }>(
        `select namespace, value from external_id where work_id = $1 and provider = 'tmdb' and status = 'current'`,
        [workId],
      );
      for (const r of rows) {
        await db.query(
          `update external_id set status = 'deleted', last_seen = now() where provider = 'tmdb' and namespace = $1 and value = $2`,
          [r.namespace, r.value],
        );
      }
      const { rematchWork } = await import('./changes.ts');
      const rec = await rematchWork(db, workId, tmdb, undefined, { enqueueRefresh: false }).catch(() => ({ status: 'unmatched' as const }));
      if (rec.status === 'matched') {
        await refreshMetadata(db, tmdb, workId);
        await db.query(`update job set status = 'done', finished_at = now() where dedupe_key = $1 and status = 'queued'`, [`refresh-metadata:${workId}`]).catch(() => undefined);
        return await hasPoster(db, workId);
      }
    }
    return false;
  }
}

/**
 * On-demand artwork hydration for visible library pages: immediately hydrates missing posters/backdrops
 * for the items the user is viewing (bounded inline wait so first paint already has cover art, with the
 * rest of the page finishing in parallel and triggering an SSE reload) instead of waiting behind 100k+ queued jobs.
 */
export async function hydratePageArtwork(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  entries: LibraryEntry[],
  opts: { inlineBudgetMs?: number; inlineMax?: number; concurrency?: number } = {},
): Promise<LibraryEntry[]> {
  if (!tmdb || !entries.length) return entries;
  const tracker = trackerFor(db);
  const now = Date.now();
  const missingIds: string[] = [];
  for (const e of entries) {
    if (e.posterPath || (e.kind !== 'movie' && e.kind !== 'series')) continue;
    if (tracker.inFlight.has(e.id)) continue;
    const failed = tracker.failedAt.get(e.id);
    if (failed && now - failed < HYDRATE_COOLDOWN_MS) continue;
    missingIds.push(e.id);
  }
  if (!missingIds.length) return entries;

  for (const id of missingIds) tracker.inFlight.add(id);

  const inlineBudgetMs = opts.inlineBudgetMs ?? 1500;
  const inlineMax = Math.max(1, opts.inlineMax ?? 18);
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 6, 8));

  const inlineIds = missingIds.slice(0, inlineMax);
  const bgIds = missingIds.slice(inlineMax);
  const hydratedInline: string[] = [];

  const runPool = async (ids: string[], onDone: (id: string, ok: boolean) => void) => {
    let idx = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
        while (idx < ids.length) {
          const id = ids[idx++]!;
          let ok = false;
          try {
            ok = await hydrateOneWork(db, tmdb, id);
          } finally {
            tracker.inFlight.delete(id);
            if (!ok) tracker.failedAt.set(id, Date.now());
            else tracker.failedAt.delete(id);
            onDone(id, ok);
          }
        }
      }),
    );
  };

  let inlineFinished = false;
  let lateHydrated = 0;
  const inlinePromise = runPool(inlineIds, (id, ok) => {
    if (ok) {
      if (!inlineFinished) hydratedInline.push(id);
      else lateHydrated++;
    }
  });

  if (inlineBudgetMs > 0) {
    await Promise.race([
      inlinePromise,
      new Promise<void>((r) => setTimeout(r, inlineBudgetMs).unref()),
    ]);
  }
  inlineFinished = true;

  // Continue any in-flight inline work + remaining items on the visible page in the background,
  // then notify open library views via SSE so the remaining posters pop in smoothly.
  void (async () => {
    await inlinePromise;
    let bgHydrated = lateHydrated;
    if (bgIds.length) {
      await runPool(bgIds, (_id, ok) => { if (ok) bgHydrated++; });
    }
    if (bgHydrated > 0) publish('activity', { kind: 'artwork-hydrated', count: bgHydrated });
  })().catch(() => undefined);

  if (!hydratedInline.length) return entries;

  const refreshed = (await db.query<{ id: string; poster_path: string | null; backdrop_path: string | null; overview: string | null; tmdb_id: string | null }>(
    `select w.id,
            coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as poster_path,
            coalesce(s.payload->>'backdrop_path', w.metadata->>'backdrop_path') as backdrop_path,
            coalesce(s.payload->>'overview', w.metadata->>'overview') as overview,
            e.value as tmdb_id
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.id = any ($1::uuid[])`,
    [hydratedInline],
  )).rows;
  const patchById = new Map(refreshed.map((r) => [r.id, r]));
  return entries.map((e) => {
    const p = patchById.get(e.id);
    if (!p) return e;
    return {
      ...e,
      posterPath: p.poster_path ?? e.posterPath,
      backdropPath: p.backdrop_path ?? e.backdropPath,
      overview: p.overview ?? e.overview,
      tmdbId: p.tmdb_id ? Number(p.tmdb_id) : e.tmdbId,
    };
  });
}

type TmdbSeason = { season_number: number; name: string; air_date: string | null; poster_path?: string | null; overview?: string; episodes?: { id: number; episode_number: number; season_number: number; name: string; air_date: string | null; overview: string; runtime?: number | null; still_path?: string | null }[] };

export type MonitorPreset = 'all' | 'future' | 'missing' | 'first-season' | 'latest-season' | 'none';

/** Applies a Sonarr-style monitoring preset across a series' seasons and episodes. */
export async function applyMonitorPreset(db: Db, workId: string, preset: MonitorPreset) {
  if (preset === 'all') {
    await db.query(`update unit set monitored = ((numbering->'aired'->>'season')::int > 0) where work_id = $1 and kind in ('season', 'episode')`, [workId]);
  } else if (preset === 'none') {
    await db.query(`update unit set monitored = false where work_id = $1 and kind in ('season', 'episode')`, [workId]);
  } else if (preset === 'future') {
    await db.query(`update unit set monitored = (air_date is null or air_date > current_date) where work_id = $1 and kind = 'episode'`, [workId]);
    await db.query(`update unit s set monitored = exists (select 1 from unit e where e.parent_id = s.id and e.monitored) where s.work_id = $1 and s.kind = 'season'`, [workId]);
  } else if (preset === 'missing') {
    await db.query(`update unit u set monitored = ((u.numbering->'aired'->>'season')::int > 0 and not exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids))) where u.work_id = $1 and u.kind = 'episode'`, [workId]);
    await db.query(`update unit s set monitored = exists (select 1 from unit e where e.parent_id = s.id and e.monitored) where s.work_id = $1 and s.kind = 'season'`, [workId]);
  } else if (preset === 'first-season' || preset === 'latest-season') {
    const agg = preset === 'first-season' ? 'min' : 'max';
    const { rows: [sn] } = await db.query<{ s: number | null }>(`select ${agg}((numbering->'aired'->>'season')::int) as s from unit where work_id = $1 and kind = 'season' and (numbering->'aired'->>'season')::int > 0`, [workId]);
    const targetSeason = sn?.s ?? 1;
    await db.query(`update unit set monitored = ((numbering->'aired'->>'season')::int = $2) where work_id = $1 and kind in ('season', 'episode')`, [workId, targetSeason]);
  }
  await db.query(`update work set monitored = $2, updated_at = now() where id = $1`, [workId, preset !== 'none']);
}

/** Creates/updates season and episode units from TMDB. Episodes gone upstream are marked orphaned, never deleted. */
export async function syncEpisodes(db: pg.Pool, tmdb: Tmdb, workId: string) {
  const { rows: [t] } = await db.query<{ value: string }>(
    `select value from external_id where work_id = $1 and provider = 'tmdb' and namespace = 'tv' and status = 'current'`,
    [workId],
  );
  if (!t) return;
  const show = await tmdb.get<{ seasons: TmdbSeason[] }>(`/tv/${t.value}`);
  // Season monitoring carried over from an import applies when the units are first created.
  const { rows: [w] } = await db.query<{ m: Record<string, boolean> | null; preset: MonitorPreset | null }>(
    `select metadata->'importedMonitoring' as m, metadata->>'importedMonitorPreset' as preset from work where id = $1`, [workId],
  );
  const monitoredSeason = (n: number) => w?.m?.[n] ?? n > 0;
  const seen = new Set<string>();
  for (const s of show.seasons) {
    const season = await tmdb.get<TmdbSeason>(`/tv/${t.value}/season/${s.season_number}`);
    const seasonUnit = await upsertUnit(db, workId, null, 'season', `tmdb-season:${t.value}:${s.season_number}`, { title: s.name, airDate: s.air_date, numbering: { aired: { season: s.season_number } }, monitored: monitoredSeason(s.season_number), metadata: { poster: season.poster_path ?? s.poster_path ?? null, overview: season.overview || null } });
    seen.add(seasonUnit);
    for (const e of season.episodes ?? []) {
      seen.add(await upsertUnit(db, workId, seasonUnit, 'episode', String(e.id), {
        title: e.name, airDate: e.air_date, numbering: { aired: { season: e.season_number, episode: e.episode_number } },
        monitored: monitoredSeason(e.season_number), metadata: { overview: e.overview, runtime: e.runtime ?? null, still: e.still_path ?? null },
      }));
    }
  }
  await db.query(`update unit set status = 'orphaned' where work_id = $1 and status = 'active' and not (id = any ($2::uuid[]))`, [workId, [...seen]]);
  await computeAbsolute(db, workId);
  if (w?.preset) {
    if (w.preset === 'missing') {
      const { mapFileUnits } = await import('./scanner.ts');
      await mapFileUnits(db, workId);
    }
    await applyMonitorPreset(db, workId, w.preset);
    await db.query(`update work set metadata = metadata - 'importedMonitorPreset' where id = $1`, [workId]);
  }
}

/** Absolute numbers (anime) from aired order: specials excluded, counting across seasons. TVDB's own numbers replace these when available. */
async function computeAbsolute(db: pg.Pool, workId: string) {
  await db.query(
    `update unit u set numbering = u.numbering || jsonb_build_object('absolute', x.n)
     from (select id, row_number() over (order by (numbering->'aired'->>'season')::int, (numbering->'aired'->>'episode')::int) as n
           from unit where work_id = $1 and kind = 'episode' and status = 'active' and (numbering->'aired'->>'season')::int > 0) x
     where u.id = x.id and not coalesce((u.numbering->>'absoluteFromTvdb')::boolean, false)`,
    [workId],
  );
}

/** TVDB's absolute and DVD orders, matched onto units by aired season/episode. */
export async function syncTvdbOrderings(db: pg.Pool, tvdb: Pick<Tvdb, 'episodes'>, workId: string) {
  const { rows: [t] } = await db.query<{ value: string }>(`select value from external_id where work_id = $1 and provider = 'tvdb' and namespace = 'series' and status = 'current'`, [workId]);
  if (!t) return 0;
  const all = async (type: string) => {
    const out: TvdbEpisodeLike[] = [];
    for (let page = 0; ; page++) {
      const r = await tvdb.episodes(Number(t.value), type, page);
      out.push(...(r.episodes as TvdbEpisodeLike[]));
      if (!r.hasMore || page > 50) return out;
    }
  };
  const aired = await all('default');
  const dvd = await all('dvd').catch(() => []);
  let n = 0;
  for (const { numbering } of episodeOrderings(aired, dvd)) {
    const extra = { ...(numbering.absolute ? { absolute: numbering.absolute, absoluteFromTvdb: true } : {}), ...(numbering.dvd ? { dvd: numbering.dvd } : {}) };
    if (!Object.keys(extra).length) continue;
    n += (await db.query(
      `update unit set numbering = numbering || $4::jsonb where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = $2 and (numbering->'aired'->>'episode')::int = $3`,
      [workId, numbering.aired.season, numbering.aired.episode, extra],
    )).rowCount ?? 0;
  }
  return n;
}

async function upsertUnit(db: pg.Pool, workId: string, parentId: string | null, kind: 'season' | 'episode', tmdbKey: string, u: { title: string; airDate: string | null; numbering: unknown; monitored: boolean; metadata?: unknown }): Promise<string> {
  const ns = kind === 'season' ? 'season' : 'episode';
  const existing = await db.query<{ unit_id: string }>(`select unit_id from external_id where provider = 'tmdb' and namespace = $1 and value = $2`, [ns, tmdbKey]);
  const id = existing.rows[0]?.unit_id;
  if (id) {
    await db.query(`update unit set title = $2, air_date = $3, numbering = numbering || $4::jsonb, metadata = $5, status = 'active', updated_at = now() where id = $1`, [id, u.title, u.airDate, u.numbering, u.metadata ?? {}]);
    return id;
  }
  const ins = await db.query<{ id: string }>(
    `insert into unit (work_id, parent_id, kind, title, air_date, numbering, monitored, metadata) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [workId, parentId, kind, u.title, u.airDate, u.numbering, u.monitored, u.metadata ?? {}],
  );
  await db.query(`insert into external_id (provider, namespace, value, unit_id) values ('tmdb', $1, $2, $3) on conflict do nothing`, [ns, tmdbKey, ins.rows[0]!.id]);
  return ins.rows[0]!.id;
}
