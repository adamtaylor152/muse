import { randomUUID } from 'node:crypto';
import { shownOn, visibleWorks, withinScope, type Scope } from './access.ts';
import { cachedJson, type Aggregator, type MuseEntityRecord } from '@muse/cache';
import { detectRedirect, episodeOrderings, isTmdbNotFoundError, Tvdb, type Tmdb, type TvdbEpisodeLike } from '@muse/metadata';
import type pg from 'pg';
import {
  clearTvdbCooldown,
  enqueue,
  getSetting,
  isTvdbRateLimitError,
  logActivity,
  metadataCooldownRemainingMs,
  publish,
  setMetadataCooldown,
  setSetting,
  setTvdbCooldown,
  transientRateLimitDelaySec,
  tvdbCooldownRemainingMs,
} from './jobs.ts';
import type { MetadataKeys } from './routes-acquire.ts';
import { unsealRecord } from './secrets.ts';

/** A title's details as an admin set them, in place of the catalogue's (work.metadata.custom). */
export type CustomDetails = { title?: string; year?: number; overview?: string; poster_path?: string; backdrop_path?: string };

export type TmdbType = 'movie' | 'tv';
type Db = pg.Pool | pg.ClientBase;
export type Alias = { provider: string; namespace: string; value: string; status?: 'current' | 'redirected'; redirectTo?: string };
export type LibraryScores = { imdb?: number; rottenTomatoes?: number; metacritic?: number };

export type LibraryEntry = {
  id: string;
  museId?: string | null;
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
  /** What an admin typed for this title in place of the catalogue's: each key present is kept through a refresh. */
  custom?: CustomDetails | null;
  rating?: number | null;
  contentRating?: string | null;
  scores?: LibraryScores | null;
  path: string | null;
  rootFolderId?: string | null;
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
  select w.id, w.muse_id, w.kind, w.title, w.year, w.monitored, w.added_at, w.path, w.root_folder_id, w.target_id, coalesce(w.metadata->>'ordering', 'aired') as ordering, coalesce(w.metadata->'versions', '[]') as versions, coalesce(w.tags, '{}') as tags,
         e.value as tmdb_id,
         mb.value as mbid,
         w.metadata->>'artistName' as artist_name,
         w.metadata->>'albumTitle' as album_title,
         w.metadata->>'albumMbid' as album_mbid,
         case when coalesce(w.metadata->>'lengthMs', '') ~ '^\\d+$' then (w.metadata->>'lengthMs')::int end as length_ms,
         w.metadata->>'parentWorkId' as parent_work_id,
         w.metadata->'custom' as custom,
         coalesce(w.metadata->'custom'->>'overview', s.payload->>'overview', w.metadata->>'overview') as overview,
         coalesce(
           w.metadata->'custom'->>'poster_path',
           s.payload->>'poster_path',
           w.metadata->>'poster_path',
           aa.fallback_cover,
           case when w.kind = 'album' and mb.value is not null then 'https://coverartarchive.org/release-group/' || mb.value || '/front-500' end
         ) as poster_path,
         coalesce(s.payload->>'backdrop_path', w.metadata->>'backdrop_path') as backdrop_path,
         coalesce(nullif(s.payload->>'vote_average', '')::float8, nullif(w.metadata->>'vote_average', '')::float8) as rating,
         coalesce(tmdb_certification(s.payload), nullif(w.metadata->>'certification', '')) as content_rating,
         coalesce(s.payload->'muse'->'scores', w.metadata->'scores') as scores,
         (coalesce(fs.size_on_disk, 0) + coalesce(aa.size, 0))::float8 as size,
         (coalesce(fs.file_count, 0) + coalesce(aa.files, 0))::int as files,
         ep.total, ep.have,
         tr.total as track_total, tr.have as track_have,
         aa.total as album_total, aa.have as album_have,
         (select f.facts->>'resolution' from file f where f.work_id = w.id and f.extra is null and f.facts ? 'resolution'
          group by 1 order by count(*) desc, array_position(array['2160p','1080p','720p','576p','480p'], f.facts->>'resolution') limit 1) as resolution,
         case when w.kind in ('album', 'track') then ${AUDIO_FORMAT_SQL} end as audio_format
  from work w
  left join work_file_stats fs on fs.work_id = w.id
  left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
  left join external_id mb on mb.work_id = w.id and mb.provider = 'musicbrainz' and mb.namespace in ('artist', 'release_group', 'recording') and mb.status = 'current'
  left join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
  left join lateral (${EPISODES}) ep on true
  left join lateral (${TRACKS}) tr on true
  left join lateral (${ARTIST_ALBUMS}) aa on true
  where w.added_at is not null and w.status = 'active'`;

type Row = {
  id: string; muse_id: string | null; kind: string; title: string; year: number | null; monitored: boolean; added_at: Date; path: string | null; root_folder_id: string | null; target_id: string | null; ordering: string; versions: string[]; tags: string[]; tmdb_id: string | null; mbid: string | null;
  artist_name: string | null; album_title: string | null; album_mbid: string | null; length_ms: number | null; parent_work_id: string | null;
  custom?: CustomDetails | null; overview: string | null; poster_path: string | null; backdrop_path: string | null; rating: number | null; content_rating: string | null; scores: LibraryScores | null; size: number; files: number; total: number | null; have: number | null;
  track_total: number | null; track_have: number | null; album_total: number | null; album_have: number | null;
  resolution: string | null; audio_format: string | null;
};

const normalizeScores = (raw: unknown): LibraryScores | null => {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const out: LibraryScores = {};
  if (typeof o.imdb === 'number' && Number.isFinite(o.imdb) && o.imdb > 0) out.imdb = Math.round(o.imdb * 10) / 10;
  if (typeof o.rottenTomatoes === 'number' && Number.isFinite(o.rottenTomatoes)) out.rottenTomatoes = Math.round(o.rottenTomatoes);
  if (typeof o.metacritic === 'number' && Number.isFinite(o.metacritic)) out.metacritic = Math.round(o.metacritic);
  return Object.keys(out).length ? out : null;
};

const toEntry = (r: Row): LibraryEntry => {
  const rating = r.rating != null && Number.isFinite(r.rating) && r.rating > 0 ? Math.round(r.rating * 10) / 10 : null;
  const contentRating = r.content_rating?.trim() || null;
  const scores = normalizeScores(r.scores);
  return {
    id: r.id,
    ...(r.muse_id ? { museId: r.muse_id } : {}),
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
    ...(r.custom && Object.keys(r.custom).length ? { custom: r.custom } : {}),
    posterPath: r.poster_path,
    backdropPath: r.backdrop_path,
    ...(rating != null ? { rating } : {}),
    ...(contentRating ? { contentRating } : {}),
    ...(scores ? { scores } : {}),
    path: r.path,
    ...(r.root_folder_id ? { rootFolderId: r.root_folder_id } : {}),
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
      tracks: r.kind === 'album'
        ? {
            have: (r.track_have ?? 0) > 0 ? (r.track_have ?? 0) : (r.track_total ?? 0) > 0 ? Math.min(r.files, r.track_total!) : r.files,
            total: (r.track_total ?? 0) > 0 ? (r.track_total ?? 0) : r.files,
          }
        : null,
      albums: r.kind === 'artist' ? { have: r.album_have ?? 0, total: r.album_total ?? 0 } : null,
      audioFormat: r.audio_format ? (FORMAT_LABELS[r.audio_format.toLowerCase()] ?? r.audio_format.toUpperCase()) : null,
    } : {}),
  };
};

/** What someone may see (ratings and libraries), or null for everything: see access.ts, the one place this is decided. */
export type Allowed = Scope;
export const withinAllowed = withinScope;
export { visibleWorks };

export async function listLibrary(db: Db, allowed: Allowed = null): Promise<LibraryEntry[]> {
  return (await db.query<Row>(`${SELECT} and ${withinAllowed('$1')} order by w.added_at desc`, [allowed])).rows.map(toEntry);
}

export type LibraryQuery = {
  type: 'movie' | 'tv' | 'music'; kind?: 'artist' | 'album' | 'track'; q?: string; status?: 'available' | 'wanted' | 'skipped'; decade?: number; genre?: string; tag?: string; monitored?: boolean;
  targetId?: string; rootFolderId?: string;
  sort?: 'added' | 'title' | 'year' | 'size'; dir?: 'asc' | 'desc'; offset?: number; limit?: number;
  /** Leaves out libraries an admin keeps off Home, or out of search. */
  shown?: 'home' | 'search';
};

const SORTS = { added: 'added_at', title: 'lower(title)', year: 'year', size: 'size' } as const;
const AVAILABLE = `(files > 0 and coalesce(total, 0) = coalesce(have, 0))`;
const likePattern = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;

function buildLibraryFilter(q: LibraryQuery, allowed: Allowed) {
  const kinds = q.type === 'music' ? [q.kind === 'album' ? 'album' : q.kind === 'track' ? 'track' : 'artist'] : [q.type === 'movie' ? 'movie' : 'series'];
  const args: unknown[] = [kinds];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const where = ['w.added_at is not null', `w.status = 'active'`, 'w.kind = any ($1)'];
  const text = q.q?.trim();
  if (text) {
    const p = arg(likePattern(text));
    where.push(q.type === 'music' && (q.kind === 'album' || q.kind === 'track')
      ? `(w.title ilike ${p} escape '\\' or coalesce(w.metadata->>'artistName', '') ilike ${p} escape '\\' or coalesce(w.metadata->>'albumTitle', '') ilike ${p} escape '\\')`
      : `w.title ilike ${p} escape '\\'`);
  }
  if (q.decade) where.push(`w.year between ${arg(q.decade)} and ${arg(q.decade + 9)}`);
  if (q.genre) where.push(`w.genres @> array[${arg(q.genre)}::text]`); // @>, not = any: only @> uses the GIN index
  if (q.tag) where.push(`w.tags @> array[${arg(q.tag.trim().toLowerCase())}::text]`);
  if (q.monitored !== undefined) where.push(`w.monitored = ${arg(q.monitored)}`);
  if (q.targetId) {
    if (q.targetId === 'default') where.push(`w.target_id is null`);
    else if (UUID.test(q.targetId)) where.push(`w.target_id = ${arg(q.targetId)}::uuid`);
    else where.push('false');
  }
  if (q.rootFolderId) {
    if (q.rootFolderId === 'none') where.push(`w.root_folder_id is null`);
    else if (UUID.test(q.rootFolderId)) where.push(`w.root_folder_id = ${arg(q.rootFolderId)}::uuid`);
    else where.push('false');
  }
  if (allowed) where.push(withinAllowed(arg(allowed)));
  if (q.shown) where.push(shownOn(q.shown));
  const isArtist = q.type === 'music' && q.kind !== 'album' && q.kind !== 'track';
  const statusClause = q.status ? `where ${q.status === 'available' ? AVAILABLE : `not ${AVAILABLE} and ${q.status === 'wanted' ? '' : 'not '}monitored`}` : '';
  return { kinds, args, where, isArtist, statusClause };
}

/** One page of a library tab, filtered and sorted in Postgres, with the total and the decades and genres present. */
export async function libraryPage(db: Db, q: LibraryQuery, allowed: Allowed = null) {
  const { kinds, args, where, isArtist, statusClause } = buildLibraryFilter(q, allowed);
  const sort = q.sort ?? 'added';
  const dir = (q.dir ?? (sort === 'title' ? 'asc' : 'desc')) === 'asc' ? 'asc' : 'desc';
  const limit = Math.min(q.limit ?? 60, 200);
  const offset = Math.max(0, q.offset ?? 0);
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
     ) x ${statusClause}
     order by ${SORTS[sort]} ${dir} nulls last, id limit ${limit} offset ${offset}`,
    args,
  );
  const byId = new Map((await db.query<Row>(`${SELECT} and w.id = any ($1) and ${withinAllowed('$2')}`, [ids.map((r) => r.id), allowed])).rows.map((r) => [r.id, r]));
  const rows = ids.flatMap((r) => byId.get(r.id) ?? []);
  const shown = q.shown ? ` and ${shownOn(q.shown)}` : '';
  const { rows: d } = await db.query<{ decade: number }>(
    `select distinct (year / 10 * 10)::int as decade from work w where added_at is not null and status = 'active' and kind = any ($1) and year is not null and ${withinAllowed('$2')}${shown} order by 1 desc`, [kinds, allowed],
  );
  const { rows: g } = await db.query<{ genre: string }>(
    `select distinct unnest(genres) as genre from work w where added_at is not null and status = 'active' and kind = any ($1) and ${withinAllowed('$2')}${shown} order by 1`, [kinds, allowed],
  );
  const { rows: tg } = await db.query<{ tag: string }>(
    `select distinct unnest(tags) as tag from work w where added_at is not null and status = 'active' and kind = any ($1) and ${withinAllowed('$2')}${shown} order by 1`, [kinds, allowed],
  );
  // ponytail: an offset past the end reports total 0; clients only page forward from 0.
  return { total: ids[0]?.n ?? 0, items: rows.map(toEntry), decades: d.map((r) => r.decade), genres: g.map((r) => r.genre), tags: tg.map((r) => r.tag) };
}

/** Returns all matching work IDs for the active library filter (for Mass Editor "Select all matching"). */
export async function libraryMatchingIds(db: Db, q: LibraryQuery, allowed: Allowed = null, maxLimit = 5000) {
  const { args, where, isArtist, statusClause } = buildLibraryFilter(q, allowed);
  const sort = q.sort ?? 'added';
  const dir = (q.dir ?? (sort === 'title' ? 'asc' : 'desc')) === 'asc' ? 'asc' : 'desc';
  const limit = Math.min(Math.max(1, q.limit ?? maxLimit), 5000);
  const { rows } = await db.query<{ id: string; n: number }>(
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
     ) x ${statusClause}
     order by ${SORTS[sort]} ${dir} nulls last, id limit ${limit}`,
    args,
  );
  const total = rows[0]?.n ?? 0;
  return { total, ids: rows.map((r) => r.id), truncated: total > rows.length };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MUSE_ID_RE = /^(ms_(?:m|s|ar|al|tr|se|e|d|tk)_)([0-9A-HJKMNP-TV-Z]{26})$/i;
const normalizeMuseIdKey = (raw: string) => {
  const m = MUSE_ID_RE.exec(raw.trim());
  return m ? `${m[1]!.toLowerCase()}${m[2]!.toUpperCase()}` : raw.trim();
};
const entriesFor = async (db: Db, ids: string[], allowed: Allowed = null) =>
  new Map((await db.query<Row>(`${SELECT} and w.id = any ($1::uuid[]) and ${withinAllowed('$2')}`, [ids, allowed])).rows.map((r) => [r.id, toEntry(r)]));

/**
 * Library entries for the titles a screen shows, by the keys the web app uses: "movie-<tmdb id>", "tv-<tmdb id>",
 * "artist-<mbid>", "album-<mbid>", "ms_<type>_<ulid>", "muse-<museId>", or a work id. Keys not in the library are
 * left out. Older IDs of merged titles still find the surviving title.
 */
export async function libraryLookup(db: Db, keys: string[], allowed: Allowed = null): Promise<Record<string, LibraryEntry>> {
  const tmdb = keys.map((k) => /^(movie|tv)-(\d+)$/.exec(k)).filter((m): m is RegExpExecArray => Boolean(m));
  const mb = keys.map((k) => /^(artist|album|track)-([0-9a-f-]{36})$/i.exec(k)).filter((m): m is RegExpExecArray => Boolean(m));
  const muse = keys
    .map((k) => {
      const prefixed = /^muse-(ms_(?:m|s|ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26})$/i.exec(k);
      if (prefixed) return { k, v: normalizeMuseIdKey(prefixed[1]!) };
      if (/^ms_(?:m|s|ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26}$/i.test(k)) return { k, v: normalizeMuseIdKey(k) };
      return null;
    })
    .filter((m): m is { k: string; v: string } => Boolean(m));
  const byKey = new Map<string, string>(keys.filter((k) => UUID.test(k)).map((k) => [k, k]));
  if (tmdb.length) {
    const { rows } = await db.query<{ k: string; work_id: string }>(
      `select x.k, e.work_id from unnest($1::text[], $2::text[], $3::text[]) as x(k, ns, v)
       join external_id e on e.provider = 'tmdb' and (e.namespace = x.ns or (x.ns = 'tv' and e.namespace = 'series')) and e.value = x.v and e.work_id is not null`,
      [tmdb.map((m) => m[0]), tmdb.map((m) => m[1]), tmdb.map((m) => m[2])],
    );
    for (const r of rows) byKey.set(r.k, r.work_id);
  }
  if (mb.length) {
    const { rows } = await db.query<{ k: string; work_id: string }>(
      `select x.k, e.work_id from unnest($1::text[], $2::text[], $3::text[]) as x(k, ns, v)
       join external_id e on e.provider = 'musicbrainz' and e.namespace = x.ns and e.status = 'current' and lower(e.value) = lower(x.v) and e.work_id is not null`,
      [mb.map((m) => m[0]), mb.map((m) => (m[1] === 'album' ? 'release_group' : m[1] === 'track' ? 'recording' : 'artist')), mb.map((m) => m[2])],
    );
    for (const r of rows) byKey.set(r.k, r.work_id);
  }
  if (muse.length) {
    const { rows } = await db.query<{ k: string; work_id: string }>(
      `select x.k, coalesce(w.id, e.work_id) as work_id
       from unnest($1::text[], $2::text[]) as x(k, v)
       left join work w on lower(w.muse_id) = lower(x.v) and w.status = 'active'
       left join external_id e on e.provider = 'muse' and lower(e.value) = lower(x.v) and e.work_id is not null
       where coalesce(w.id, e.work_id) is not null`,
      [muse.map((m) => m.k), muse.map((m) => m.v)],
    );
    for (const r of rows) byKey.set(r.k, r.work_id);
  }
  const entries = await entriesFor(db, [...new Set(byKey.values())], allowed);
  const out: Record<string, LibraryEntry> = {};
  for (const [k, id] of byKey) { const e = entries.get(id); if (e) out[k] = e; }
  return out;
}

/** Quick search over the whole library (exact MuseID, exact title, then starts-with, then contains); without a query, the latest added. */
export async function librarySearch(db: Db, q: string | undefined, limit: number, allowed: Allowed = null, shown?: LibraryQuery['shown']) {
  const text = q?.trim().toLowerCase();
  const only = shown ? ` and ${shownOn(shown)}` : '';
  const { rows } = text
    ? await db.query<{ id: string }>(
        `select id from work w
         where added_at is not null and status = 'active'
           and (
             title ilike $4 escape '\\'
             or lower(coalesce(w.muse_id, '')) = $1
             or exists (select 1 from external_id me where me.work_id = w.id and me.provider = 'muse' and lower(me.value) = $1)
           )
           and ${withinAllowed('$3')}${only}
         order by case
           when lower(coalesce(w.muse_id, '')) = $1 then 0
           when lower(title) = $1 then 1
           when starts_with(lower(title), $1) then 2
           else 3
         end, added_at desc limit $2`,
        [text, limit, allowed, likePattern(text)],
      )
    : await db.query<{ id: string }>(`select id from work w where added_at is not null and status = 'active' and kind <> 'album' and ${withinAllowed('$2')}${only} order by added_at desc limit $1`, [limit, allowed]);
  const entries = await entriesFor(db, rows.map((r) => r.id), allowed);
  return rows.flatMap((r) => entries.get(r.id) ?? []);
}

/** Slim list of everything in the library, for status badges and quick search: no overviews, sizes or episodes. */
export async function libraryIndex(db: Db, allowed: Allowed = null) {
  const { rows } = await db.query<{ id: string; muse_id: string | null; kind: string; title: string; year: number | null; monitored: boolean; added_at: Date; tmdb_id: string | null; poster_path: string | null; available: boolean; custom: CustomDetails | null }>(
    `select w.id, w.muse_id, w.kind, w.title, w.year, w.monitored, w.added_at, e.value as tmdb_id, nullif(w.metadata->'custom', '{}'::jsonb) as custom,
            coalesce(
              w.metadata->'custom'->>'poster_path',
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
     left join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
     where w.added_at is not null and w.status = 'active' and ${withinAllowed('$1')} order by w.added_at desc`, [allowed],
  );
  return rows.map((r) => ({
    id: r.id,
    ...(r.muse_id ? { museId: r.muse_id } : {}),
    type: TYPE[r.kind] ?? 'movie',
    kind: r.kind,
    tmdbId: r.tmdb_id ? Number(r.tmdb_id) : null,
    title: r.title,
    year: r.year,
    monitored: r.monitored,
    addedAt: r.added_at.toISOString(),
    posterPath: r.poster_path,
    ...(r.custom ? { custom: r.custom } : {}),
    status: r.available ? ('available' as const) : r.monitored ? ('wanted' as const) : ('skipped' as const),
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

/**
 * A film the scanner kept under its folder name (no catalogue match) takes the match someone picked for that folder,
 * so the pick lands on the title that already holds the files. Refused when another title already has that match,
 * as `POST /api/works/:id/match` refuses it: the two are merged by hand under Library health.
 */
export async function claimFolder(db: Db, dir: string, aliases: Alias[]) {
  const { rows: [held] } = await db.query<{ id: string }>(
    `select w.id from work w where w.path = $1 and w.status = 'active'
        and not exists (select 1 from external_id e where e.work_id = w.id and e.provider in ('tmdb', 'tvdb', 'imdb', 'muse'))`, [dir]);
  if (!held) return;
  const owner = await workForAliases(db, aliases);
  if (owner && owner !== held.id) {
    throw Object.assign(new Error('Another title in your library already has that match. Merge the two under Needs attention, Library health.'), { statusCode: 409 });
  }
  await attachAliases(db, held.id, aliases);
}

/** Finds or creates a work from what an importer or the scanner knows, without calling TMDB. Metadata is filled in by a job. */
export async function upsertWork(db: Db, w: { kind: string; title: string; year?: number | null; aliases: Alias[]; path?: string | null; rootFolderId?: string | null; monitored?: boolean; addedAt?: string | null; inLibrary?: boolean }): Promise<{ id: string; created: boolean }> {
  const inLib = w.inLibrary ?? true;
  const museAlias = w.aliases.find((a) => a.provider === 'muse')?.value ?? null;
  const known = await workForAliases(db, w.aliases);
  let id = known;
  if (!id) {
    const ins = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, root_folder_id, added_at, monitored, muse_id) values ($1, $2, $3, $4, $5, case when $8 then coalesce($6::timestamptz, now()) end, $7, $9) returning id`,
      [w.kind, w.title, w.year ?? null, w.path ?? null, w.rootFolderId ?? null, w.addedAt ?? null, w.monitored ?? inLib, inLib, museAlias],
    );
    id = ins.rows[0]!.id;
  } else {
    await db.query(
      `update work set added_at = case when $6 then coalesce(added_at, coalesce($2::timestamptz, now())) else added_at end, path = coalesce(path, $3), root_folder_id = coalesce(root_folder_id, $4), monitored = case when $6 then coalesce($5, monitored) else monitored end, muse_id = coalesce($7, muse_id), updated_at = now() where id = $1`,
      [id, w.addedAt ?? null, w.path ?? null, w.rootFolderId ?? null, w.monitored ?? null, inLib, museAlias],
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
  vote_average?: number | null;
  vote_count?: number | null;
  release_dates?: { results?: { iso_3166_1?: string; release_dates?: { certification?: string }[] }[] };
  content_ratings?: { results?: { iso_3166_1?: string; rating?: string }[] };
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
  museId?: string | null;
  muse?: { museId?: string | null; ids?: { muse?: string | null; imdb?: string | null; tvdb?: number | null }; scores?: LibraryScores; credits?: unknown; production?: unknown };
};

const extractCertification = (d: TmdbDetails): string | null => {
  const movie = d.release_dates?.results?.find((r) => r.iso_3166_1 === 'US')?.release_dates?.find((x) => x.certification)?.certification;
  const tv = d.content_ratings?.results?.find((r) => r.iso_3166_1 === 'US' && r.rating)?.rating;
  return (movie || tv || '').trim() || null;
};

const tmdbAliases = (type: TmdbType, d: TmdbDetails): Alias[] => {
  const ns = type === 'movie' ? 'movie' : 'series';
  const out: Alias[] = [{ provider: 'tmdb', namespace: type, value: String(d.id) }];
  const imdb = d.external_ids?.imdb_id ?? d.muse?.ids?.imdb;
  const tvdb = d.external_ids?.tvdb_id ?? d.muse?.ids?.tvdb;
  if (imdb) out.push({ provider: 'imdb', namespace: ns, value: imdb });
  if (tvdb) out.push({ provider: 'tvdb', namespace: ns, value: String(tvdb) });
  return out;
};

export async function saveTmdbRecord(db: Db, type: TmdbType, details: TmdbDetails) {
  // Strip null/undefined keys and merge into any existing payload so lightweight batch summaries
  // never clobber richer fields (genres, certifications, external_ids, muse.scores) already cached.
  const cleanPayload = Object.fromEntries(Object.entries(details).filter(([, v]) => v !== null && v !== undefined));
  await db.query(
    `insert into source_record (provider, namespace, value, payload) values ('tmdb', $1, $2, $3)
     on conflict (provider, namespace, value) do update
       set payload = source_record.payload || excluded.payload,
           fetched_at = now()`,
    [type, String(details.id), cleanPayload],
  );
}

/** Persists a fetched/assembled TMDB title record onto a work (source_record, aliases, MuseID, poster, ratings, certification, genres). */
export async function applyTitleDetails(
  db: Db,
  workId: string,
  type: TmdbType,
  details: TmdbDetails,
  opts: { enqueueEpisodes?: boolean; requestedTmdbId?: number } = {},
) {
  const aliases = tmdbAliases(type, details);
  const museId = details.museId ?? details.muse?.museId ?? details.muse?.ids?.muse ?? null;
  if (museId) {
    aliases.push({ provider: 'muse', namespace: type === 'movie' ? 'movie' : 'series', value: museId });
  }
  await attachAliases(db, workId, aliases);
  // If TMDB silently redirected/merged `requestedTmdbId` into `details.id`, mark the old alias redirected so backfill never loops.
  if (opts.requestedTmdbId && details.id && opts.requestedTmdbId !== details.id) {
    await db.query(
      `update external_id set status = 'redirected', redirect_to = $4, last_seen = now()
       where work_id = $1 and provider = 'tmdb' and namespace in ($2, 'series') and value = $3 and status = 'current'`,
      [workId, type, String(opts.requestedTmdbId), String(details.id)],
    ).catch(() => undefined);
  }
  await saveTmdbRecord(db, type, details);
  const date = details.release_date || details.first_air_date;
  const metaPatch: Record<string, unknown> = {};
  if (details.poster_path) metaPatch.poster_path = details.poster_path;
  if (details.backdrop_path) metaPatch.backdrop_path = details.backdrop_path;
  if (details.overview) metaPatch.overview = details.overview;
  if (typeof details.vote_average === 'number' && Number.isFinite(details.vote_average) && details.vote_average > 0) {
    metaPatch.vote_average = Math.round(details.vote_average * 10) / 10;
  }
  const cert = extractCertification(details);
  if (cert) metaPatch.certification = cert;
  const sc = normalizeScores(details.muse?.scores);
  if (sc) metaPatch.scores = sc;
  const nextTitle = details.title ?? details.name;
  await db.query(
    `update work set muse_id = coalesce($5, muse_id), title = coalesce($2, title), year = coalesce($3, year), metadata = metadata || $4::jsonb, updated_at = now() where id = $1`,
    [workId, nextTitle ?? null, date && /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null, metaPatch, museId],
  );
  // Once valid TMDB metadata is saved for this work, clear any stale "TMDB removed ..." alert on it.
  await db.query(
    `update attention set resolved_at = now() where work_id = $1 and kind = 'metadata-deleted' and resolved_at is null`,
    [workId],
  ).catch(() => undefined);
  if (type === 'tv' && opts.enqueueEpisodes !== false) {
    // Only eagerly sync all seasons/episodes in the background for monitored shows or shows with local files
    // needing episode mapping; unmonitored catalog shows hydrate seasons on demand when opened.
    const { rows: [shouldSync] } = await db.query<{ ok: boolean }>(
      `select (w.monitored or exists (select 1 from file f where f.work_id = w.id)) as ok from work w where w.id = $1`,
      [workId],
    );
    if (shouldSync?.ok) {
      await enqueue(db, 'sync-episodes', { workId }, { dedupeKey: `sync-episodes:${workId}` });
    }
  }
}

/** Persists a canonical MuseID entity from the aggregator directly onto a local work (crosswalk IDs, MuseID, artwork, scores, certification). */
export async function applyMuseEntity(
  db: Db,
  workId: string,
  entity: MuseEntityRecord,
  opts: { enqueueEpisodes?: boolean; requestedTmdbId?: number } = {},
) {
  const c = entity.canonical;
  const isMusic = entity.kind === 'artist' || entity.kind === 'album' || entity.kind === 'track';
  const isMovie = entity.kind === 'movie';
  const type: TmdbType = isMovie ? 'movie' : 'tv';
  const ns = isMusic ? entity.kind : isMovie ? 'movie' : 'series';
  const aliases: Alias[] = [{ provider: 'muse', namespace: ns, value: entity.museId }];
  if (!isMusic) {
    if (c.ids.tmdb) aliases.push({ provider: 'tmdb', namespace: type, value: String(c.ids.tmdb) });
    if (c.ids.tvdb) aliases.push({ provider: 'tvdb', namespace: ns, value: String(c.ids.tvdb) });
    if (c.ids.imdb) aliases.push({ provider: 'imdb', namespace: ns, value: c.ids.imdb.toLowerCase() });
    if (c.ids.tvmaze && !isMovie) aliases.push({ provider: 'tvmaze', namespace: 'series', value: String(c.ids.tvmaze) });
    if (c.ids.wikidata) aliases.push({ provider: 'wikidata', namespace: 'item', value: c.ids.wikidata.toUpperCase() });
  } else if (c.ids.musicbrainz) {
    const mbNs = entity.kind === 'artist' ? 'artist' : entity.kind === 'album' ? 'release_group' : 'recording';
    aliases.push({ provider: 'musicbrainz', namespace: mbNs, value: c.ids.musicbrainz.toLowerCase() });
  }
  await attachAliases(db, workId, aliases);

  if (!isMusic && opts.requestedTmdbId && c.ids.tmdb && opts.requestedTmdbId !== c.ids.tmdb) {
    await db.query(
      `update external_id set status = 'redirected', redirect_to = $4, last_seen = now()
       where work_id = $1 and provider = 'tmdb' and namespace in ($2, 'series') and value = $3 and status = 'current'`,
      [workId, type, String(opts.requestedTmdbId), String(c.ids.tmdb)],
    ).catch(() => undefined);
  }

  // Save canonical payload under muse AND (when a TMDB ID is present for video) under tmdb so legacy queries stay populated.
  await db.query(
    `insert into source_record (provider, namespace, value, payload) values ('muse', $1, $2, $3::jsonb)
     on conflict (provider, namespace, value) do update set payload = excluded.payload, fetched_at = now()`,
    [entity.kind, entity.museId, JSON.stringify(c)],
  );
  if (!isMusic && c.ids.tmdb) {
    const tmdbCompat: TmdbDetails & {
      runtime?: number;
      original_language?: string;
      belongs_to_collection?: { id?: number; name: string; poster_path?: string | null; backdrop_path?: string | null };
    } = {
      id: c.ids.tmdb,
      museId: entity.museId,
      ...(isMovie ? { title: c.title } : { name: c.title }),
      ...(c.releaseDate ? { release_date: c.releaseDate } : {}),
      ...(c.firstAirDate ? { first_air_date: c.firstAirDate } : {}),
      ...(c.posterPath ? { poster_path: c.posterPath } : {}),
      ...(c.backdropPath ? { backdrop_path: c.backdropPath } : {}),
      ...(c.overview ? { overview: c.overview } : {}),
      ...(typeof c.runtime === 'number' && c.runtime > 0 ? { runtime: c.runtime } : {}),
      ...(typeof c.voteAverage === 'number' ? { vote_average: c.voteAverage } : {}),
      ...(c.status ? { status: c.status } : {}),
      ...(typeof c.inProduction === 'boolean' ? { in_production: c.inProduction } : {}),
      ...(c.originalLanguage ? { original_language: c.originalLanguage } : {}),
      ...(c.collection ? {
        belongs_to_collection: {
          ...(typeof c.collection.id === 'number' ? { id: c.collection.id } : {}),
          name: c.collection.name,
          poster_path: c.collection.posterPath ?? null,
          backdrop_path: c.collection.backdropPath ?? null,
        },
      } : {}),
      ...(isMovie && c.certification ? { release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: c.certification }] }] } } : {}),
      ...(!isMovie && c.certification ? { content_ratings: { results: [{ iso_3166_1: 'US', rating: c.certification }] } } : {}),
      ...(c.genres?.length ? { genres: c.genres.map((name) => ({ name })) } : {}),
      ...(c.seasons ? { seasons: c.seasons } : {}),
      external_ids: { imdb_id: c.ids.imdb ?? null, tvdb_id: c.ids.tvdb ?? null },
      muse: {
        museId: entity.museId,
        ids: c.ids,
        scores: normalizeScores(c.scores) ?? undefined,
        // MuseID's own shape, kept apart from TMDB's `credits` (whose cast the title page links by TMDB person ID).
        ...((c.compiler ?? 1) >= 2 ? { credits: c.credits, production: c.production } : {}),
      },
    };
    await saveTmdbRecord(db, type, tmdbCompat);
  }

  const metaPatch: Record<string, unknown> = {};
  const poster = c.posterPath ?? c.coverUrl;
  if (poster) metaPatch.poster_path = poster;
  if (c.backdropPath) metaPatch.backdrop_path = c.backdropPath;
  if (c.overview) metaPatch.overview = c.overview;
  if (typeof c.runtime === 'number' && Number.isFinite(c.runtime) && c.runtime > 0) metaPatch.runtime = c.runtime;
  if (typeof c.voteAverage === 'number' && Number.isFinite(c.voteAverage) && c.voteAverage > 0) {
    metaPatch.vote_average = Math.round(c.voteAverage * 10) / 10;
  }
  if (c.certification) metaPatch.certification = c.certification;
  const sc = normalizeScores(c.scores);
  if (sc) metaPatch.scores = sc;
  if (c.status) metaPatch.status = c.status;
  await db.query(
    `update work
     set muse_id = $2,
         title = coalesce($3, title),
         year = coalesce($4, year),
         genres = case when array_length($5::text[], 1) > 0 then $5::text[] else genres end,
         metadata = metadata || $6::jsonb,
         updated_at = now()
     where id = $1`,
    [workId, entity.museId, c.title || null, c.year ?? null, c.genres ?? [], metaPatch],
  );
  await db.query(
    `update attention set resolved_at = now() where work_id = $1 and kind = 'metadata-deleted' and resolved_at is null`,
    [workId],
  ).catch(() => undefined);

  if (entity.kind === 'series' && opts.enqueueEpisodes !== false) {
    const { rows: [shouldSync] } = await db.query<{ ok: boolean }>(
      `select (w.monitored or exists (select 1 from file f where f.work_id = w.id)) as ok from work w where w.id = $1`,
      [workId],
    );
    if (shouldSync?.ok) {
      await enqueue(db, 'sync-episodes', { workId }, { dedupeKey: `sync-episodes:${workId}` });
    }
  }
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
    agg?: Aggregator;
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

  // Check permanently saved local source_record and zero-quota aggregator cache (MuseID first, then titlesBatch) before calling TMDB live.
  let museHit: MuseEntityRecord | undefined;
  let details: TmdbDetails | undefined = (await db.query<{ payload: TmdbDetails }>(
    `select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2`,
    [type, String(tmdbId)],
  ).catch(() => ({ rows: [] as { payload: TmdbDetails }[] }))).rows[0]?.payload;
  if (opts.agg && typeof opts.agg.museResolve === 'function') {
    const hasMuseOnDetails = Boolean(details?.museId ?? details?.muse?.museId ?? details?.muse?.ids?.muse);
    if (!details || typeof details.id !== 'number' || !hasMuseOnDetails) {
      const mres = await opts.agg.museResolve(
        [{ provider: 'tmdb', namespace: type, value: String(tmdbId), kind: KIND[type] }],
        { cacheOnly: true },
      ).catch(() => undefined);
      const hit = mres?.items?.[`tmdb:${type}:${tmdbId}`];
      if (hit?.museId) museHit = hit;
    }
  }
  if ((!details || typeof details.id !== 'number') && opts.agg) {
    const cached = await opts.agg.titlesBatch<TmdbDetails>([{ kind: type, id: tmdbId }], { cacheOnly: true }).catch(() => undefined);
    const hit = cached?.items?.[`${type}:${tmdbId}`];
    if (hit && typeof hit.id === 'number') details = hit;
  }
  if ((!details || typeof details.id !== 'number') && museHit) {
    const c = museHit.canonical;
    details = {
      id: c.ids.tmdb ?? tmdbId,
      museId: museHit.museId,
      ...(type === 'movie' ? { title: c.title } : { name: c.title }),
      ...(c.releaseDate ? { release_date: c.releaseDate } : {}),
      ...(c.firstAirDate ? { first_air_date: c.firstAirDate } : {}),
      ...(c.posterPath ? { poster_path: c.posterPath } : {}),
      ...(c.backdropPath ? { backdrop_path: c.backdropPath } : {}),
      ...(c.overview ? { overview: c.overview } : {}),
      ...(typeof c.voteAverage === 'number' ? { vote_average: c.voteAverage } : {}),
      ...(type === 'movie' && c.certification ? { release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: c.certification }] }] } } : {}),
      ...(type === 'tv' && c.certification ? { content_ratings: { results: [{ iso_3166_1: 'US', rating: c.certification }] } } : {}),
      external_ids: { imdb_id: c.ids.imdb ?? null, tvdb_id: c.ids.tvdb ?? null },
      muse: { museId: museHit.museId, ids: c.ids, scores: normalizeScores(c.scores) ?? undefined },
    };
  }
  if (!details || typeof details.id !== 'number') {
    details = (type === 'movie' ? await tmdb.movie(tmdbId) : await tmdb.tv(tmdbId)) as TmdbDetails;
  }
  const resolvedMuseId = museHit?.museId ?? details.museId ?? details.muse?.museId ?? details.muse?.ids?.muse ?? null;
  const aliases = tmdbAliases(type, details);
  if (resolvedMuseId) {
    aliases.push({ provider: 'muse', namespace: KIND[type], value: resolvedMuseId });
  }
  const redirectedTo = detectRedirect(tmdbId, details);
  const client = await db.connect();
  let workId: string;
  try {
    await client.query('begin');
    // Serialize concurrent additions of the same TMDB ID from alias lookup through commit so duplicates can't race.
    const lockKey = `tmdb:${type}:${redirectedTo ?? tmdbId}`;
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [lockKey]);
    // TMDB merged this ID into one we may already hold; otherwise any cross-ID (MuseID, IMDb, TVDB) may already be ours.
    workId = (await workForAliases(client, aliases)) ?? '';
    if (!workId) {
      const date = details.release_date || details.first_air_date;
      const ins = await client.query<{ id: string }>(
        `insert into work (kind, title, year, target_id, root_folder_id, added_at, monitored, muse_id)
         values ($1, $2, $3, $4, $5, now(), $6, $7) returning id`,
        [KIND[type], details.title ?? details.name ?? 'Untitled', date ? Number(date.slice(0, 4)) : null, opts.targetId ?? null, opts.rootFolderId ?? null, monitored, resolvedMuseId],
      );
      workId = ins.rows[0]!.id;
    } else {
      await client.query(
        `update work
         set added_at = coalesce(added_at, now()),
             monitored = $2,
             target_id = coalesce($3, target_id),
             root_folder_id = coalesce($4, root_folder_id),
             muse_id = coalesce($5, muse_id),
             updated_at = now()
         where id = $1`,
        [workId, monitored, opts.targetId ?? null, opts.rootFolderId ?? null, resolvedMuseId],
      );
    }
    await attachAliases(client, workId, aliases);
    if (redirectedTo) await attachAliases(client, workId, [{ provider: 'tmdb', namespace: type, value: String(tmdbId), status: 'redirected', redirectTo: String(redirectedTo) }]);
    if (museHit) {
      await client.query(
        `insert into source_record (provider, namespace, value, payload) values ('muse', $1, $2, $3::jsonb)
         on conflict (provider, namespace, value) do update set payload = excluded.payload, fetched_at = now()`,
        [museHit.kind, museHit.museId, JSON.stringify(museHit.canonical)],
      );
    }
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

type DeletionGuardState = {
  consecutiveNotFound: number;
  canaryCheckedAt: Record<TmdbType, number>;
  canaryOk: Record<TmdbType, boolean>;
  stormTrippedUntil: number;
};

const deletionGuards = new WeakMap<pg.Pool, DeletionGuardState>();
const CANARY_IDS: Record<TmdbType, number> = { movie: 550, tv: 1399 };
const CANARY_CACHE_MS = 5 * 60_000;
const DELETION_STORM_CANARY_THRESHOLD = 3;
const DELETION_STORM_CONSECUTIVE_CAP = 25;
const DELETION_STORM_PAUSE_MS = 15 * 60_000;

function deletionGuardFor(db: pg.Pool): DeletionGuardState {
  let g = deletionGuards.get(db);
  if (!g) {
    g = {
      consecutiveNotFound: 0,
      canaryCheckedAt: { movie: 0, tv: 0 },
      canaryOk: { movie: true, tv: true },
      stormTrippedUntil: 0,
    };
    deletionGuards.set(db, g);
  }
  return g;
}

/** Resets consecutive 404 tracking once any TMDB title fetch succeeds. */
export function recordMetadataFetchSuccess(db: pg.Pool) {
  const g = deletionGuards.get(db);
  if (g) {
    g.consecutiveNotFound = 0;
    g.stormTrippedUntil = 0;
  }
}

/** Clears per-database deletion-storm guard state (intended for tests). */
export function resetDeletionGuard(db: pg.Pool) {
  deletionGuards.delete(db);
}

/**
 * Guards against mass false-positive "TMDB removed ..." storms.
 * Isolated genuine 404s pass immediately; after 3+ consecutive 404s without a single 200 in between,
 * verifies a known-good canary TMDB ID (movie/550 or tv/1399) and caps consecutive deletions at 25
 * so a misbehaving upstream, proxy, or broken endpoint can never wipe out a library.
 */
export async function verifyTmdbDeletionSafe(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  agg: Aggregator | undefined,
  type: TmdbType,
): Promise<{ safe: boolean; reason?: string }> {
  const g = deletionGuardFor(db);
  const now = Date.now();
  if (now < g.stormTrippedUntil) {
    return { safe: false, reason: 'deletion-storm-breaker-active' };
  }
  g.consecutiveNotFound++;
  if (g.consecutiveNotFound < DELETION_STORM_CANARY_THRESHOLD) {
    return { safe: true };
  }
  if (g.consecutiveNotFound > DELETION_STORM_CONSECUTIVE_CAP) {
    g.stormTrippedUntil = now + DELETION_STORM_PAUSE_MS;
    setMetadataCooldown(db, 120_000);
    return { safe: false, reason: 'consecutive-404-cap' };
  }
  if (now - g.canaryCheckedAt[type] < CANARY_CACHE_MS) {
    if (!g.canaryOk[type]) {
      g.stormTrippedUntil = now + DELETION_STORM_PAUSE_MS;
      setMetadataCooldown(db, 120_000);
      return { safe: false, reason: 'canary-failed' };
    }
    return { safe: true };
  }

  const canaryId = CANARY_IDS[type];
  let alive = false;
  try {
    if (agg) {
      const batch = await agg.titlesBatch<TmdbDetails>([{ kind: type, id: canaryId }], { throwOnRateLimit: true });
      const hit = batch?.items?.[`${type}:${canaryId}`];
      if (hit && typeof hit.id === 'number' && hit.id === canaryId) alive = true;
    }
    if (!alive && tmdb) {
      const d = (type === 'movie' ? await tmdb.movie(canaryId) : await tmdb.tv(canaryId)) as Partial<TmdbDetails>;
      if (d && typeof d.id === 'number' && d.id === canaryId) alive = true;
    }
  } catch {
    alive = false;
  }

  g.canaryCheckedAt[type] = Date.now();
  g.canaryOk[type] = alive;
  if (!alive) {
    g.stormTrippedUntil = Date.now() + DELETION_STORM_PAUSE_MS;
    setMetadataCooldown(db, 120_000);
    return { safe: false, reason: 'canary-failed' };
  }
  return { safe: true };
}

export type TvdbMetadataClient = Pick<Tvdb, 'episodes'> & Partial<Pick<Tvdb, 'series'>>;

const normalizeTvdbImage = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `https://artworks.thetvdb.com${trimmed}`;
  return null;
};

/** Resolves a TVDB client from Settings → Media (`metadataKeys.tvdb`), `TVDB_API_KEY`, or zero-config aggregator TVDB episodes. */
export async function resolveTvdbClient(
  db: pg.Pool,
  agg?: Aggregator,
  f?: typeof fetch,
): Promise<TvdbMetadataClient | undefined> {
  const own = unsealRecord(await getSetting<MetadataKeys>(db, 'metadataKeys').catch(() => undefined));
  const apiKey = own.tvdb || process.env.TVDB_API_KEY;
  if (apiKey) return new Tvdb({ apiKey, fetch: f });
  if (!agg) return undefined;
  return {
    series: async (id) => {
      const res = await agg.tvdbSeries(id);
      if (!res) throw new Error(`TVDB series lookup unavailable from aggregator (series ${id})`);
      return res;
    },
    episodes: async (id, order = 'default', page = 0) => {
      const res = await agg.tvdbEpisodes(id, order, page);
      if (!res) throw new Error(`TVDB episode ordering unavailable from aggregator (series ${id}, page ${page})`);
      return res;
    },
  };
}

type TvdbSeriesPayload = {
  id?: number;
  name?: string | null;
  overview?: string | null;
  firstAired?: string | null;
  image?: string | null;
  status?: { name?: string | null } | null;
  remoteIds?: { id?: string; sourceName?: string }[];
};

/** Hydrates a TV series from TheTVDB (cover art, overview, year, and TMDB/IMDb remote IDs) when a TVDB key is configured. */
async function hydrateSeriesFromTvdb(
  db: pg.Pool,
  workId: string,
  tvdbId: number,
  tvdb: TvdbMetadataClient,
): Promise<{ hydrated: boolean; tmdbId?: number }> {
  if (!tvdb.series) return { hydrated: false };
  const rec = await cachedJson<TvdbSeriesPayload>(
    db,
    `/series/${tvdbId}`,
    {},
    async () => (await tvdb.series!(tvdbId)) as TvdbSeriesPayload,
    'tvdb',
  ).catch(() => undefined);
  if (!rec || typeof rec !== 'object') return { hydrated: false };

  const aliases: Alias[] = [{ provider: 'tvdb', namespace: 'series', value: String(tvdbId) }];
  let foundTmdbId: number | undefined;
  for (const r of rec.remoteIds ?? []) {
    if (!r?.id || !r.sourceName) continue;
    const src = r.sourceName.toLowerCase();
    if (src.includes('themoviedb') && /^\d+$/.test(r.id)) {
      foundTmdbId = Number(r.id);
      aliases.push({ provider: 'tmdb', namespace: 'tv', value: r.id });
    } else if (src === 'imdb' && /^tt\d+$/i.test(r.id)) {
      aliases.push({ provider: 'imdb', namespace: 'series', value: r.id.toLowerCase() });
    }
  }
  await attachAliases(db, workId, aliases);
  await db.query(
    `insert into source_record (provider, namespace, value, payload) values ('tvdb', 'series', $1, $2)
     on conflict (provider, namespace, value) do update set payload = source_record.payload || excluded.payload, fetched_at = now()`,
    [String(tvdbId), rec],
  );
  const poster = normalizeTvdbImage(rec.image);
  const year = rec.firstAired && /^\d{4}/.test(rec.firstAired) ? Number(rec.firstAired.slice(0, 4)) : null;
  const metaPatch: Record<string, unknown> = {};
  if (poster) metaPatch.poster_path = poster;
  if (rec.overview) metaPatch.overview = rec.overview;
  if (rec.status?.name) metaPatch.status = rec.status.name;
  await db.query(
    `update work set title = coalesce($2, title), year = coalesce($3, year), metadata = metadata || $4::jsonb, updated_at = now() where id = $1`,
    [workId, rec.name || null, year, metaPatch],
  );
  return { hydrated: Boolean(poster || rec.overview || rec.name), tmdbId: foundTmdbId };
}

/** Fills in TMDB + TVDB + assembled aggregator metadata for works created from imports or folders (preferring zero-quota cache & TVDB for TV). */
export async function refreshMetadata(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  workId: string,
  agg?: Aggregator,
  opts: { hasDirectTmdbKey?: boolean; fetch?: typeof fetch; tvdb?: TvdbMetadataClient; force?: boolean; skipMuseResolve?: boolean } = {},
) {
  const { rows } = await db.query<{ kind: string; muse_id: string | null; provider: string | null; namespace: string | null; value: string | null }>(
    `select w.kind, w.muse_id, e.provider, e.namespace, e.value
     from work w
     left join external_id e on e.work_id = w.id and e.status = 'current'
     where w.id = $1`,
    [workId],
  );
  const kind = rows[0]?.kind;
  if (kind !== 'movie' && kind !== 'series') return;
  const type: TmdbType = kind === 'movie' ? 'movie' : 'tv';
  const museIdVal = rows[0]?.muse_id ?? rows.find((r) => r.provider === 'muse' && r.value)?.value ?? undefined;
  const tmdbRow = rows.find((r) => r.provider === 'tmdb' && r.namespace === type)
    ?? (type === 'tv' ? rows.find((r) => r.provider === 'tmdb' && r.namespace === 'series') : undefined);
  const tvdbRow = type === 'tv' ? rows.find((r) => r.provider === 'tvdb' && r.value && /^\d+$/.test(r.value)) : undefined;
  const imdbRow = rows.find((r) => r.provider === 'imdb' && r.value);
  const tvdbId = tvdbRow?.value ? Number(tvdbRow.value) || undefined : undefined;
  let tmdbId = tmdbRow?.value && /^\d+$/.test(tmdbRow.value) ? Number(tmdbRow.value) || undefined : undefined;

  // Canonical MuseID resolution FIRST (handles MuseID-only, TVDB-only, IMDb-only, and TMDB works, including curated overrides on force refresh).
  if (agg && !opts.skipMuseResolve && typeof agg.museResolve === 'function') {
    const museRef = museIdVal
      ? { provider: 'muse', namespace: kind, value: museIdVal, kind: kind as 'movie' | 'series' }
      : type === 'tv' && tvdbId
        ? { provider: 'tvdb', namespace: 'series', value: String(tvdbId), kind: 'series' as const }
        : tmdbId
          ? { provider: 'tmdb', namespace: type, value: String(tmdbId), kind: kind as 'movie' | 'series' }
          : imdbRow?.value
            ? { provider: 'imdb', namespace: kind, value: imdbRow.value, kind: kind as 'movie' | 'series' }
            : undefined;
    if (museRef) {
      const museRes = await agg.museResolve([museRef], { cacheOnly: false, throwOnRateLimit: true }).catch((err) => {
        if (transientRateLimitDelaySec(err, 'refresh-metadata') !== null) throw err;
        return undefined;
      });
      const key = museRef.provider === 'muse' ? `muse:${museRef.value}` : `${museRef.provider}:${museRef.namespace}:${museRef.value}`;
      const hit = museRes?.items?.[key] ?? (museIdVal && typeof agg.museEntity === 'function' ? await agg.museEntity(museIdVal).catch(() => undefined) : undefined);
      if (hit) {
        recordMetadataFetchSuccess(db);
        await applyMuseEntity(db, workId, hit, { enqueueEpisodes: type === 'tv', requestedTmdbId: tmdbId });
        return;
      }
    }
  }

  // For TV series with a TVDB ID and no TMDB ID yet (e.g. Sonarr imports), try TVDB first to get artwork, overview,
  // and TMDB/IMDb remote IDs without burning a TMDB /find call.
  const tvdbClient = type === 'tv' && tvdbId ? (opts.tvdb ?? (await resolveTvdbClient(db, agg, opts.fetch))) : undefined;
  if (!tmdbId && type === 'tv' && tvdbId && tvdbClient?.series) {
    const res = await hydrateSeriesFromTvdb(db, workId, tvdbId, tvdbClient);
    if (res.tmdbId) tmdbId = res.tmdbId;
  }

  if (!tmdbId && tmdb && (opts.hasDirectTmdbKey || metadataCooldownRemainingMs(db) === 0)) {
    for (const [provider, source] of [['imdb', 'imdb_id'], ['tvdb', 'tvdb_id']] as const) {
      const v = rows.find((r) => r.provider === provider)?.value;
      if (!v) continue;
      const found = await cachedJson(
        db,
        `/find/${encodeURIComponent(v)}`,
        { external_source: source },
        () => tmdb.find(v, source),
        'tmdb',
      );
      tmdbId = (type === 'movie' ? found.movie_results : found.tv_results)[0]?.id;
      if (tmdbId) break;
    }
  }
  if (!tmdbId) return;

  let details: TmdbDetails | undefined;
  // For ordinary hydration, check zero-quota aggregator cache first, then unified /v1/title/:kind/:id (never raw /v1/tmdb/* if unified is available).
  if (agg && !opts.force) {
    const cached = await agg.titlesBatch<TmdbDetails>([{ kind: type, id: tmdbId }], { cacheOnly: true }).catch(() => undefined);
    const hit = cached?.items?.[`${type}:${tmdbId}`];
    if (hit && typeof hit.id === 'number') details = hit;
  }

  if (!details && agg && !opts.hasDirectTmdbKey) {
    try {
      const unified = await agg.json<TmdbDetails>(`/v1/title/${type}/${tmdbId}`);
      if (unified && typeof unified.id === 'number') details = unified;
    } catch (err) {
      if (transientRateLimitDelaySec(err, 'refresh-metadata') !== null) {
        if (type === 'tv' && tvdbId && tvdbClient?.series && tvdbCooldownRemainingMs(db) === 0) {
          const tvdbFallback = await hydrateSeriesFromTvdb(db, workId, tvdbId, tvdbClient);
          if (tvdbFallback.hydrated) return;
        }
        throw err;
      }
      // 404 or non-rate-limit error falls through to tmdb client / error handling below.
    }
  }

  if (!details && tmdb) {
    try {
      details = (type === 'movie' ? await tmdb.movie(tmdbId) : await tmdb.tv(tmdbId)) as TmdbDetails;
    } catch (err) {
      // If TMDB upstream is rate-limited / cooling down, fall back to cacheOnly aggregator or TVDB (for TV series)
      // before propagating the error.
      if (transientRateLimitDelaySec(err, 'refresh-metadata') !== null) {
        if (agg && opts.force) {
          const cached = await agg.titlesBatch<TmdbDetails>([{ kind: type, id: tmdbId }], { cacheOnly: true }).catch(() => undefined);
          const hit = cached?.items?.[`${type}:${tmdbId}`];
          if (hit && typeof hit.id === 'number') {
            details = hit;
          }
        }
        if (!details && type === 'tv' && tvdbId && tvdbClient?.series && tvdbCooldownRemainingMs(db) === 0) {
          const tvdbFallback = await hydrateSeriesFromTvdb(db, workId, tvdbId, tvdbClient);
          if (tvdbFallback.hydrated) return;
        }
        if (!details) throw err;
      } else {
        throw err;
      }
    }
  } else if (!details && agg) {
    const batch = await agg.titlesBatch<TmdbDetails>([{ kind: type, id: tmdbId }], { throwOnRateLimit: true });
    const hit = batch?.items?.[`${type}:${tmdbId}`];
    if (hit && typeof hit.id === 'number') details = hit;
  }
  if (!details) return;
  recordMetadataFetchSuccess(db);
  await applyTitleDetails(db, workId, type, details, { enqueueEpisodes: type === 'tv', requestedTmdbId: tmdbId });
}

type HydrationTracker = {
  inFlight: Set<string>;
  failedAt: Map<string, number>;
  rateLimitedUntil: number;
  cacheMissAt: Map<string, number>;
  reverifyMissAt: Map<string, number>;
};
const hydrationTrackers = new WeakMap<pg.Pool, HydrationTracker>();
const HYDRATE_COOLDOWN_MS = 10 * 60_000;
const CACHE_MISS_TTL_MS = 60 * 60_000;

/** Remembers in Postgres that live backfill couldn't match these works; each further failure waits longer (1h, 6h, 1d, 7d). */
async function noteHydrateFailures(db: pg.Pool, workIds: string[]) {
  if (!workIds.length) return;
  await db.query(
    `insert into work_hydrate_backoff (work_id, fail_count, retry_after)
     select id, 1, now() + interval '1 hour' from unnest($1::uuid[]) id
     on conflict (work_id) do update set
       fail_count = work_hydrate_backoff.fail_count + 1,
       retry_after = now() + (array['1 hour', '6 hours', '1 day', '7 days']::interval[])[least(work_hydrate_backoff.fail_count + 1, 4)]`,
    [workIds],
  ).catch(() => undefined); // before the migration: the in-memory cooldown still applies
}

async function clearHydrateFailures(db: pg.Pool, workIds: string[]) {
  if (!workIds.length) return;
  await db.query(`delete from work_hydrate_backoff where work_id = any ($1::uuid[])`, [workIds]).catch(() => undefined);
}

function trackerFor(db: pg.Pool): HydrationTracker {
  let t = hydrationTrackers.get(db);
  if (!t) {
    t = { inFlight: new Set(), failedAt: new Map(), rateLimitedUntil: 0, cacheMissAt: new Map(), reverifyMissAt: new Map() };
    hydrationTrackers.set(db, t);
  }
  return t;
}

async function markRefreshJobsDone(db: pg.Pool, workIds: string[]) {
  if (!workIds.length) return;
  const keys = workIds.map((id) => `refresh-metadata:${id}`);
  await db.query(
    `update job set status = 'done', finished_at = now(), error = null where dedupe_key = any ($1::text[]) and status in ('queued', 'failed')`,
    [keys],
  ).catch(() => undefined);
}

async function hasMetadataRecord(db: pg.Pool, workId: string): Promise<boolean> {
  const { rows: [r] } = await db.query<{ ok: boolean }>(
    `select exists (
       select 1 from work w
       where w.id = $1 and (
         exists (
           select 1 from source_record ms
           where ms.provider = 'muse' and ms.value = w.muse_id
         )
         or exists (
           select 1 from external_id e
           join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
           where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
         )
       )
     ) as ok`,
    [workId],
  );
  return Boolean(r?.ok);
}

type BatchCandidate = {
  workId: string;
  type: TmdbType;
  provider: 'muse' | 'tmdb' | 'tvdb' | 'imdb';
  namespace: string;
  value: string;
  tmdbId?: number;
};

const batchCandidateKey = (it: BatchCandidate) =>
  it.provider === 'muse' ? `muse:${it.value}` : `${it.provider}:${it.namespace}:${it.value}`;

async function hydrateBatchViaAggregator(
  db: pg.Pool,
  agg: Aggregator,
  items: BatchCandidate[],
  opts: { cacheOnly: boolean; headers?: Record<string, string> },
): Promise<{ supported: boolean; hydrated: string[]; misses: BatchCandidate[] }> {
  if (!items.length) return { supported: true, hydrated: [], misses: [] };
  // Prefer canonical MuseID batch resolution (/v1/muse/resolve) first; supports MuseID, TMDB, TVDB, and IMDb in 1 call!
  const museRes = typeof agg.museResolve === 'function'
    ? await agg.museResolve(
        items.map((it) => ({
          provider: it.provider,
          namespace: it.namespace,
          value: it.value,
          kind: it.type === 'movie' ? 'movie' : 'series',
        })),
        { cacheOnly: opts.cacheOnly, throwOnRateLimit: true, headers: opts.headers },
      )
    : undefined;
  if (museRes && museRes.items && typeof museRes.items === 'object') {
    const hydrated: string[] = [];
    const misses: BatchCandidate[] = [];
    for (const it of items) {
      const entity = museRes.items[batchCandidateKey(it)];
      if (entity && typeof entity === 'object' && entity.museId) {
        await applyMuseEntity(db, it.workId, entity, { enqueueEpisodes: it.type === 'tv', requestedTmdbId: it.tmdbId });
        hydrated.push(it.workId);
      } else {
        misses.push(it);
      }
    }
    if (hydrated.length) {
      recordMetadataFetchSuccess(db);
      await markRefreshJobsDone(db, hydrated);
    }
    return { supported: true, hydrated, misses };
  }

  // Fallback to legacy /v1/titles/batch for TMDB-backed candidates; non-TMDB candidates remain in misses.
  const tmdbItems = items.filter((it): it is BatchCandidate & { tmdbId: number } => typeof it.tmdbId === 'number' && it.tmdbId > 0);
  const nonTmdbItems = items.filter((it) => !(typeof it.tmdbId === 'number' && it.tmdbId > 0));
  if (!tmdbItems.length) return { supported: false, hydrated: [], misses: items };

  const res = await agg.titlesBatch<TmdbDetails>(
    tmdbItems.map((it) => ({ kind: it.type, id: it.tmdbId })),
    { cacheOnly: opts.cacheOnly, throwOnRateLimit: true, headers: opts.headers },
  );
  if (!res || !res.items || typeof res.items !== 'object') {
    return { supported: false, hydrated: [], misses: items };
  }
  const hydrated: string[] = [];
  const misses: BatchCandidate[] = [...nonTmdbItems];
  for (const it of tmdbItems) {
    const details = res.items[`${it.type}:${it.tmdbId}`];
    if (details && typeof details === 'object' && typeof details.id === 'number') {
      await applyTitleDetails(db, it.workId, it.type, details, { enqueueEpisodes: it.type === 'tv', requestedTmdbId: it.tmdbId });
      hydrated.push(it.workId);
    } else {
      misses.push(it);
    }
  }
  if (hydrated.length) {
    recordMetadataFetchSuccess(db);
    await markRefreshJobsDone(db, hydrated);
  }
  return { supported: true, hydrated, misses };
}

async function hydrateOneWork(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  workId: string,
  agg?: Aggregator,
  opts: { hasDirectTmdbKey?: boolean; fetch?: typeof fetch; skipMuseResolve?: boolean } = {},
): Promise<'ok' | 'miss' | 'rate-limited'> {
  if (!tmdb && !agg) return 'miss';
  const refreshOpts = { hasDirectTmdbKey: opts.hasDirectTmdbKey, fetch: opts.fetch, skipMuseResolve: opts.skipMuseResolve };
  try {
    await refreshMetadata(db, tmdb, workId, agg, refreshOpts);
    if (await hasMetadataRecord(db, workId)) {
      await markRefreshJobsDone(db, [workId]);
      return 'ok';
    }
    if (!tmdb) return 'miss';
    // No TMDB/IMDb/TVDB hit yet (e.g. missing/unlinked IDs): try high-confidence rematch.
    const { rematchWork } = await import('./changes.ts');
    const rec = await rematchWork(db, workId, tmdb, undefined, { enqueueRefresh: false, throwOnRateLimit: true, agg }).catch((e) => {
      if (transientRateLimitDelaySec(e, 'refresh-metadata') !== null) throw e;
      return { status: 'unmatched' as const };
    });
    if (rec.status === 'matched') {
      await refreshMetadata(db, tmdb, workId, agg, refreshOpts);
      await markRefreshJobsDone(db, [workId]);
      return (await hasMetadataRecord(db, workId)) ? 'ok' : 'miss';
    }
    return 'miss';
  } catch (err) {
    const rateDelay = transientRateLimitDelaySec(err, 'refresh-metadata');
    if (rateDelay !== null) {
      const tracker = trackerFor(db);
      tracker.rateLimitedUntil = Math.max(tracker.rateLimitedUntil, Date.now() + Math.min(rateDelay, 60) * 1000);
      setMetadataCooldown(db, rateDelay * 1000);
      return 'rate-limited';
    }
    if (isTmdbNotFoundError(err, /^(?:\/3|\/v1\/tmdb)\/(?:movie|tv)\/\d+$/) && tmdb) {
      // Stale TMDB ID (confirmed TMDB 404 on /movie/:id or /tv/:id): verify no deletion storm before recovering,
      // and never mark the existing ID deleted until rematch succeeds without transient errors.
      const { rows } = await db.query<{ kind: string; namespace: string; value: string }>(
        `select w.kind, e.namespace, e.value from work w join external_id e on e.work_id = w.id
         where w.id = $1 and e.provider = 'tmdb' and e.status = 'current'`,
        [workId],
      );
      const type: TmdbType = rows[0]?.kind === 'series' ? 'tv' : 'movie';
      const guard = await verifyTmdbDeletionSafe(db, tmdb, agg, type);
      if (!guard.safe) {
        const tracker = trackerFor(db);
        tracker.rateLimitedUntil = Math.max(tracker.rateLimitedUntil, Date.now() + 60_000);
        return 'rate-limited';
      }
      const { rematchWork } = await import('./changes.ts');
      let rec: Awaited<ReturnType<typeof rematchWork>>;
      try {
        rec = await rematchWork(db, workId, tmdb, undefined, {
          enqueueRefresh: false,
          excludeTmdbIds: rows.map((r) => r.value),
          verifyDeleted: false,
          throwOnRateLimit: true,
          agg,
        });
      } catch (inner) {
        const innerDelay = transientRateLimitDelaySec(inner, 'refresh-metadata');
        if (innerDelay !== null) {
          const tracker = trackerFor(db);
          tracker.rateLimitedUntil = Math.max(tracker.rateLimitedUntil, Date.now() + Math.min(innerDelay, 60) * 1000);
          setMetadataCooldown(db, innerDelay * 1000);
          return 'rate-limited';
        }
        return 'miss';
      }
      if (rec.status === 'matched') {
        try {
          await refreshMetadata(db, tmdb, workId, agg, refreshOpts);
          await markRefreshJobsDone(db, [workId]);
          return (await hasMetadataRecord(db, workId)) ? 'ok' : 'miss';
        } catch (inner) {
          const innerDelay = transientRateLimitDelaySec(inner, 'refresh-metadata');
          if (innerDelay !== null) {
            const tracker = trackerFor(db);
            tracker.rateLimitedUntil = Math.max(tracker.rateLimitedUntil, Date.now() + Math.min(innerDelay, 60) * 1000);
            setMetadataCooldown(db, innerDelay * 1000);
            return 'rate-limited';
          }
        }
      }
    }
    return 'miss';
  }
}

/**
 * On-demand cover art + ratings hydration for visible library pages:
 * 1. Uses aggregator `POST /v1/titles/batch` (`cacheOnly: true` first, up to 50 titles in 1 call) so an entire
 *    visible page gets posters, TMDB ratings, IMDb/RT/Metacritic scores, age ratings, and genres in ~100ms.
 * 2. Hydrates cold cache misses in bounded batches of 20 (or per-item for TVDB/IMDb-only works & 404 recovery).
 * 3. Bails out cleanly on transient 429/403/503 without burning rate limits or locking items into 10-minute cooldowns.
 */
export async function hydratePageArtwork(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  entries: LibraryEntry[],
  opts: { agg?: Aggregator; hasDirectTmdbKey?: boolean; inlineBudgetMs?: number; inlineMax?: number; concurrency?: number } = {},
): Promise<LibraryEntry[]> {
  const agg = opts.agg;
  if ((!tmdb && !agg) || !entries.length) return entries;
  const tracker = trackerFor(db);
  const now = Date.now();
  // Live TMDB calls pause during cooldown (unless this install has its own direct TMDB key),
  // but Phase 1 zero-quota cacheOnly lookups against the aggregator ALWAYS run so cached artwork still loads.
  const liveCoolingDown = now < tracker.rateLimitedUntil || (!opts.hasDirectTmdbKey && metadataCooldownRemainingMs(db) > 0);
  if (liveCoolingDown && !agg) return entries;

  const eligible = entries.filter((e) => {
    if (e.kind !== 'movie' && e.kind !== 'series') return false;
    if (tracker.inFlight.has(e.id)) return false;
    const failed = tracker.failedAt.get(e.id);
    if (failed && now - failed < HYDRATE_COOLDOWN_MS) return false;
    return true;
  });
  if (!eligible.length) return entries;

  // Hydrate anything missing both TMDB and Muse source_record (no ratings/certification/genres) OR missing cover art.
  const { rows: needRows } = await db.query<{ id: string; muse_id: string | null; tvdb_id: string | null; imdb_id: string | null }>(
    `select w.id, w.muse_id,
            (select e2.value from external_id e2 where e2.work_id = w.id and e2.provider = 'tvdb' and e2.status = 'current' and e2.value ~ '^[0-9]+$' limit 1) as tvdb_id,
            (select e3.value from external_id e3 where e3.work_id = w.id and e3.provider = 'imdb' and e3.status = 'current' limit 1) as imdb_id
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
     where w.id = any ($1::uuid[])
       and (
         (s.value is null and not exists (select 1 from source_record ms where ms.provider = 'muse' and ms.value = w.muse_id))
         or coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') is null
       )`,
    [eligible.map((e) => e.id)],
  );
  const needById = new Map(needRows.map((r) => [r.id, r]));
  const missingEntries = eligible.filter((e) => needById.has(e.id));
  if (!missingEntries.length) return entries;

  for (const e of missingEntries) tracker.inFlight.add(e.id);

  const inlineBudgetMs = opts.inlineBudgetMs ?? 1500;
  const inlineMax = Math.max(1, opts.inlineMax ?? 18);
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 6, 8));
  const hydratedInlineSet = new Set<string>();
  const batchCandidates: BatchCandidate[] = [];
  const fallbackIds: string[] = [];

  for (const e of missingEntries) {
    const info = needById.get(e.id);
    const type: TmdbType = e.kind === 'movie' ? 'movie' : 'tv';
    if (agg) {
      if (info?.muse_id) {
        batchCandidates.push({
          workId: e.id,
          type,
          provider: 'muse',
          namespace: e.kind,
          value: info.muse_id,
          ...(e.tmdbId && e.tmdbId > 0 ? { tmdbId: e.tmdbId } : {}),
        });
      } else if (e.tmdbId && e.tmdbId > 0) {
        batchCandidates.push({ workId: e.id, type, provider: 'tmdb', namespace: type, value: String(e.tmdbId), tmdbId: e.tmdbId });
      } else if (e.kind === 'series' && info?.tvdb_id) {
        batchCandidates.push({ workId: e.id, type, provider: 'tvdb', namespace: 'series', value: info.tvdb_id });
      } else if (info?.imdb_id) {
        batchCandidates.push({ workId: e.id, type, provider: 'imdb', namespace: e.kind, value: info.imdb_id.toLowerCase() });
      } else {
        fallbackIds.push(e.id);
      }
    } else {
      fallbackIds.push(e.id);
    }
  }

  let rateLimited = liveCoolingDown;
  const liveMisses: BatchCandidate[] = [];

  // Phase 1 (inline): 1-call cacheOnly batch lookup for up to 50 titles on the page (~50-150ms, zero upstream cost).
  if (agg && batchCandidates.length) {
    const firstChunk = batchCandidates.slice(0, 50);
    const overflow = batchCandidates.slice(50);
    try {
      const cacheReq = hydrateBatchViaAggregator(db, agg, firstChunk, { cacheOnly: true, headers: { 'x-muse-purpose': 'interactive' } });
      cacheReq.catch(() => undefined); // avoid unhandled rejection if inline race times out before settling
      const cacheRes = await Promise.race([
        cacheReq,
        new Promise<null>((r) => setTimeout(() => r(null), Math.max(400, inlineBudgetMs)).unref()),
      ]);
      if (cacheRes === null) {
        // Timed out inline; defer all to background live batch.
        liveMisses.push(...batchCandidates);
      } else if (!cacheRes.supported) {
        fallbackIds.push(...batchCandidates.map((c) => c.workId));
      } else {
        for (const id of cacheRes.hydrated) {
          hydratedInlineSet.add(id);
          tracker.inFlight.delete(id);
          tracker.failedAt.delete(id);
        }
        liveMisses.push(...cacheRes.misses, ...overflow);
      }
    } catch (err) {
      const rateDelay = transientRateLimitDelaySec(err, 'refresh-metadata');
      if (rateDelay !== null) {
        rateLimited = true;
        tracker.rateLimitedUntil = Math.max(tracker.rateLimitedUntil, Date.now() + Math.min(rateDelay, 60) * 1000);
        setMetadataCooldown(db, rateDelay * 1000);
        for (const c of batchCandidates) tracker.inFlight.delete(c.workId);
      } else {
        fallbackIds.push(...batchCandidates.map((c) => c.workId));
      }
    }
  }

  // Phase 2 (inline bounded + background): live batch hydration for cold misses, plus per-item pool for TVDB/IMDb-only works.
  let inlineFinished = false;
  let lateHydrated = 0;

  const runLiveBatches = async (items: BatchCandidate[]): Promise<string[]> => {
    const stillUnresolved: string[] = [];
    for (let i = 0; i < items.length; i += 20) {
      const slice = items.slice(i, i + 20);
      if (rateLimited || Date.now() < tracker.rateLimitedUntil) {
        for (const c of slice) tracker.inFlight.delete(c.workId);
        continue;
      }
      try {
        const res = await hydrateBatchViaAggregator(db, agg!, slice, { cacheOnly: false, headers: { 'x-muse-purpose': 'interactive' } });
        if (!res.supported) {
          stillUnresolved.push(...slice.map((c) => c.workId));
          continue;
        }
        for (const id of res.hydrated) {
          tracker.inFlight.delete(id);
          tracker.failedAt.delete(id);
          if (!inlineFinished) hydratedInlineSet.add(id);
          else lateHydrated++;
        }
        // Items that came back null even on live batch may have stale 404 TMDB IDs: hand to 404 recovery.
        for (const miss of res.misses) stillUnresolved.push(miss.workId);
      } catch (err) {
        const rateDelay = transientRateLimitDelaySec(err, 'refresh-metadata');
        if (rateDelay !== null) {
          rateLimited = true;
          tracker.rateLimitedUntil = Math.max(tracker.rateLimitedUntil, Date.now() + Math.min(rateDelay, 60) * 1000);
          setMetadataCooldown(db, rateDelay * 1000);
          for (const c of slice) tracker.inFlight.delete(c.workId);
        } else {
          stillUnresolved.push(...slice.map((c) => c.workId));
        }
      }
    }
    return stillUnresolved;
  };

  const runPool = async (ids: string[], onDone: (id: string, ok: boolean) => void) => {
    let idx = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
        while (idx < ids.length) {
          const id = ids[idx++]!;
          if (rateLimited || Date.now() < tracker.rateLimitedUntil) {
            tracker.inFlight.delete(id);
            continue;
          }
          let res: 'ok' | 'miss' | 'rate-limited' = 'miss';
          try {
            res = await hydrateOneWork(db, tmdb, id, agg, { hasDirectTmdbKey: opts.hasDirectTmdbKey });
            if (res === 'rate-limited') rateLimited = true;
          } finally {
            tracker.inFlight.delete(id);
            if (res === 'miss') tracker.failedAt.set(id, Date.now());
            else if (res === 'ok') tracker.failedAt.delete(id);
            onDone(id, res === 'ok');
          }
        }
      }),
    );
  };

  const inlineLiveBatch = liveMisses.slice(0, 20);
  const bgLiveBatch = liveMisses.slice(20);
  const inlineFallback = fallbackIds.slice(0, inlineMax);
  const bgFallback = fallbackIds.slice(inlineMax);

  const inlineWorkPromise = (async () => {
    if (rateLimited) {
      for (const c of inlineLiveBatch) tracker.inFlight.delete(c.workId);
      for (const id of inlineFallback) tracker.inFlight.delete(id);
      return;
    }
    const unresolvedFromBatch = (agg && inlineLiveBatch.length) ? await runLiveBatches(inlineLiveBatch) : [];
    const poolIds = [...inlineFallback, ...unresolvedFromBatch];
    if (poolIds.length && !rateLimited) {
      await runPool(poolIds, (id, ok) => {
        if (ok) {
          if (!inlineFinished) hydratedInlineSet.add(id);
          else lateHydrated++;
        }
      });
    } else if (poolIds.length) {
      for (const id of poolIds) tracker.inFlight.delete(id);
    }
  })();

  if (inlineBudgetMs > 0 && !rateLimited && (inlineLiveBatch.length || inlineFallback.length)) {
    await Promise.race([
      inlineWorkPromise,
      new Promise<void>((r) => setTimeout(r, inlineBudgetMs).unref()),
    ]);
  }
  inlineFinished = true;

  // Continue any remaining visible page items in the background, then notify open library views via SSE.
  void (async () => {
    await inlineWorkPromise;
    let bgHydrated = lateHydrated;
    const unresolvedBg = (!rateLimited && agg && bgLiveBatch.length) ? await runLiveBatches(bgLiveBatch) : [];
    if (rateLimited) {
      for (const c of bgLiveBatch) tracker.inFlight.delete(c.workId);
      for (const id of bgFallback) tracker.inFlight.delete(id);
    } else {
      const rest = [...bgFallback, ...unresolvedBg];
      if (rest.length) {
        await runPool(rest, (_id, ok) => { if (ok) bgHydrated++; });
      }
    }
    if (bgHydrated > 0) publish('activity', { kind: 'artwork-hydrated', count: bgHydrated });
  })().catch(() => undefined);

  const hydratedInline = [...hydratedInlineSet];
  if (!hydratedInline.length) return entries;

  const refreshed = (await db.query<{
    id: string; muse_id: string | null; poster_path: string | null; backdrop_path: string | null; overview: string | null; tmdb_id: string | null;
    rating: number | null; content_rating: string | null; scores: LibraryScores | null;
  }>(
    `select w.id, w.muse_id,
            coalesce(w.metadata->'custom'->>'poster_path', s.payload->>'poster_path', w.metadata->>'poster_path') as poster_path,
            coalesce(w.metadata->'custom'->>'backdrop_path', s.payload->>'backdrop_path', w.metadata->>'backdrop_path') as backdrop_path,
            coalesce(w.metadata->'custom'->>'overview', s.payload->>'overview', w.metadata->>'overview') as overview,
            e.value as tmdb_id,
            coalesce(nullif(s.payload->>'vote_average', '')::float8, nullif(w.metadata->>'vote_average', '')::float8) as rating,
            coalesce(tmdb_certification(s.payload), nullif(w.metadata->>'certification', '')) as content_rating,
            coalesce(s.payload->'muse'->'scores', w.metadata->'scores') as scores
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
     where w.id = any ($1::uuid[])`,
    [hydratedInline],
  )).rows;
  const patchById = new Map(refreshed.map((r) => [r.id, r]));
  return entries.map((e) => {
    const p = patchById.get(e.id);
    if (!p) return e;
    const rating = p.rating != null && Number.isFinite(p.rating) && p.rating > 0 ? Math.round(p.rating * 10) / 10 : e.rating;
    const contentRating = p.content_rating?.trim() || e.contentRating;
    const scores = normalizeScores(p.scores) ?? e.scores;
    return {
      ...e,
      ...(p.muse_id ? { museId: p.muse_id } : {}),
      posterPath: p.poster_path ?? e.posterPath,
      backdropPath: p.backdrop_path ?? e.backdropPath,
      overview: p.overview ?? e.overview,
      tmdbId: p.tmdb_id ? Number(p.tmdb_id) : e.tmdbId,
      ...(rating != null ? { rating } : {}),
      ...(contentRating ? { contentRating } : {}),
      ...(scores ? { scores } : {}),
    };
  });
}

export type ReverifyResult = {
  checked: number;
  restored: number;
  restoredWorkIds: string[];
  rateLimited: boolean;
};

/**
 * Self-healing recovery for installs affected by false-positive "TMDB removed ..." alerts:
 * batch-verifies works whose TMDB alias was marked `status = 'deleted'` (with no current TMDB alias),
 * restores any ID that still exists on TMDB back to `status = 'current'`, persists cover art + ratings,
 * and resolves open `metadata-deleted` Needs Attention rows automatically.
 */
export async function reverifyDeletedWorks(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  agg?: Aggregator,
  opts: { workIds?: string[]; maxBatches?: number; pauseMs?: number; cacheOnly?: boolean; isCancelled?: () => boolean } = {},
): Promise<ReverifyResult> {
  if (!tmdb && !agg) return { checked: 0, restored: 0, restoredWorkIds: [], rateLimited: false };
  const tracker = trackerFor(db);
  const now = Date.now();
  for (const [id, at] of tracker.reverifyMissAt) {
    if (now - at > CACHE_MISS_TTL_MS) tracker.reverifyMissAt.delete(id);
  }

  const maxBatches = opts.maxBatches ?? 10; // up to 500 works per automatic backfill cycle
  const pauseMs = opts.pauseMs ?? 150;
  const cacheOnlyMode = opts.cacheOnly === true;
  const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms).unref()) : Promise.resolve());
  const excludeIds = opts.workIds ? [] : [...tracker.reverifyMissAt.keys()];

  let checked = 0;
  const restoredWorkIds: string[] = [];
  let rateLimited = false;
  let batchSupported = Boolean(agg);
  const targetIds = opts.workIds ?? null;

  for (let b = 0; b < maxBatches; b++) {
    if (opts.isCancelled?.()) break;
    const { rows } = await db.query<{ work_id: string; kind: string; namespace: string; tmdb_id: string }>(
      `select distinct on (w.id)
              w.id as work_id, w.kind, e.namespace, e.value as tmdb_id
       from work w
       join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'deleted'
       left join attention a on a.work_id = w.id and a.kind = 'metadata-deleted' and a.resolved_at is null
       where w.status = 'active' and w.kind in ('movie', 'series')
         and e.value ~ '^[0-9]+$'
         and e.namespace = (case when w.kind = 'movie' then 'movie' else 'tv' end)
         and not exists (
           select 1 from external_id cur
           where cur.work_id = w.id and cur.provider = 'tmdb' and cur.status = 'current'
         )
         and ($1::uuid[] is null or w.id = any ($1::uuid[]))
         and not (w.id = any ($2::uuid[]))
       order by w.id, (a.id is not null) desc, e.last_seen desc nulls last
       limit $3`,
      [targetIds, excludeIds, batchSupported ? 50 : 20],
    );
    if (!rows.length) break;

    const candidates = rows.map((r) => ({
      workId: r.work_id,
      type: (r.kind === 'movie' ? 'movie' : 'tv') as TmdbType,
      namespace: r.namespace,
      tmdbId: Number(r.tmdb_id),
    }));
    checked += candidates.length;

    const restoredInBatch: { workId: string; type: TmdbType; namespace: string; tmdbId: number; details?: TmdbDetails; museEntity?: MuseEntityRecord }[] = [];
    const missedInBatch: typeof candidates = [];

    if (agg && batchSupported) {
      try {
        // Always check the aggregator cache first (zero upstream TMDB quota cost), preferring canonical MuseID resolve
        // before falling back to legacy /v1/titles/batch.
        let usedMuseResolve = false;
        if (typeof agg.museResolve === 'function') {
          const cachedMuse = await agg.museResolve(
            candidates.map((c) => ({
              provider: 'tmdb',
              namespace: c.type,
              value: String(c.tmdbId),
              kind: c.type === 'movie' ? 'movie' : 'series',
            })),
            { cacheOnly: true, throwOnRateLimit: true },
          );
          if (cachedMuse && cachedMuse.items && typeof cachedMuse.items === 'object') {
            usedMuseResolve = true;
            const cacheMisses: typeof candidates = [];
            for (const c of candidates) {
              const entity = cachedMuse.items[`tmdb:${c.type}:${c.tmdbId}`];
              if (entity && typeof entity === 'object' && entity.museId) {
                restoredInBatch.push({ ...c, museEntity: entity });
              } else {
                cacheMisses.push(c);
              }
            }
            if (cacheMisses.length > 0 && !cacheOnlyMode && metadataCooldownRemainingMs(db) === 0) {
              const liveMuse = await agg.museResolve(
                cacheMisses.map((c) => ({
                  provider: 'tmdb',
                  namespace: c.type,
                  value: String(c.tmdbId),
                  kind: c.type === 'movie' ? 'movie' : 'series',
                })),
                { cacheOnly: false, throwOnRateLimit: true },
              );
              for (const c of cacheMisses) {
                const entity = liveMuse?.items?.[`tmdb:${c.type}:${c.tmdbId}`];
                if (entity && typeof entity === 'object' && entity.museId) {
                  restoredInBatch.push({ ...c, museEntity: entity });
                } else {
                  missedInBatch.push(c);
                }
              }
            } else {
              missedInBatch.push(...cacheMisses);
            }
          }
        }
        if (!usedMuseResolve) {
          const cachedRes = await agg.titlesBatch<TmdbDetails>(
            candidates.map((c) => ({ kind: c.type, id: c.tmdbId })),
            { cacheOnly: true, throwOnRateLimit: true },
          );
          if (!cachedRes || !cachedRes.items || typeof cachedRes.items !== 'object') {
            batchSupported = false;
          } else {
            const cacheMisses: typeof candidates = [];
            for (const c of candidates) {
              const details = cachedRes.items[`${c.type}:${c.tmdbId}`];
              if (details && typeof details === 'object' && typeof details.id === 'number' && details.id > 0) {
                restoredInBatch.push({ ...c, details });
              } else {
                cacheMisses.push(c);
              }
            }
            if (cacheMisses.length > 0 && !cacheOnlyMode && metadataCooldownRemainingMs(db) === 0) {
              const liveRes = await agg.titlesBatch<TmdbDetails>(
                cacheMisses.map((c) => ({ kind: c.type, id: c.tmdbId })),
                { cacheOnly: false, throwOnRateLimit: true },
              );
              for (const c of cacheMisses) {
                const details = liveRes?.items?.[`${c.type}:${c.tmdbId}`];
                if (details && typeof details === 'object' && typeof details.id === 'number' && details.id > 0) {
                  restoredInBatch.push({ ...c, details });
                } else {
                  missedInBatch.push(c);
                }
              }
            } else {
              missedInBatch.push(...cacheMisses);
            }
          }
        }
      } catch (err) {
        const delay = transientRateLimitDelaySec(err, 'backfill-metadata');
        if (delay !== null) {
          rateLimited = true;
          setMetadataCooldown(db, delay * 1000);
          break;
        }
        batchSupported = false;
      }
    }

    if (!batchSupported && tmdb && !cacheOnlyMode) {
      for (const c of candidates) {
        if (opts.isCancelled?.()) break;
        try {
          const details = (c.type === 'movie' ? await tmdb.movie(c.tmdbId) : await tmdb.tv(c.tmdbId)) as Partial<TmdbDetails>;
          if (details && typeof details.id === 'number' && details.id > 0) {
            restoredInBatch.push({ ...c, details: details as TmdbDetails });
          } else {
            missedInBatch.push(c);
          }
        } catch (err) {
          const delay = transientRateLimitDelaySec(err, 'backfill-metadata');
          if (delay !== null) {
            rateLimited = true;
            setMetadataCooldown(db, delay * 1000);
            break;
          }
          missedInBatch.push(c);
        }
      }
    } else if (!batchSupported && !tmdb) {
      break;
    }

    if (restoredInBatch.length) {
      recordMetadataFetchSuccess(db);
      for (const hit of restoredInBatch) {
        await db.query(
          `update external_id set status = 'current', last_seen = now()
           where work_id = $1 and provider = 'tmdb' and namespace = $2 and value = $3`,
          [hit.workId, hit.namespace, String(hit.tmdbId)],
        );
        if (hit.museEntity) {
          await applyMuseEntity(db, hit.workId, hit.museEntity, { enqueueEpisodes: hit.type === 'tv', requestedTmdbId: hit.tmdbId });
        } else if (hit.details) {
          await applyTitleDetails(db, hit.workId, hit.type, hit.details, { enqueueEpisodes: hit.type === 'tv', requestedTmdbId: hit.tmdbId });
        }
        restoredWorkIds.push(hit.workId);
        tracker.reverifyMissAt.delete(hit.workId);
        excludeIds.push(hit.workId);
      }
      await markRefreshJobsDone(db, restoredInBatch.map((h) => h.workId));
    }

    const missAt = Date.now();
    for (const m of missedInBatch) {
      tracker.reverifyMissAt.set(m.workId, missAt);
      excludeIds.push(m.workId);
    }

    if (rateLimited) break;
    if (pauseMs > 0) await sleep(pauseMs);
  }

  if (restoredWorkIds.length) {
    publish('attention', { bulk: true });
  }
  return { checked, restored: restoredWorkIds.length, restoredWorkIds, rateLimited };
}

export type MuseIdCoverageBucket = { total: number; linked: number; percent: number };
export type MuseIdCoverageStats = {
  movies: MuseIdCoverageBucket;
  series: MuseIdCoverageBucket;
  episodes: MuseIdCoverageBucket;
  artists: MuseIdCoverageBucket;
  albums: MuseIdCoverageBucket;
  overall: MuseIdCoverageBucket;
};

const toBucket = (total: number, linked: number): MuseIdCoverageBucket => ({
  total,
  linked,
  percent: total > 0 ? Math.round((linked / total) * 1000) / 10 : 0,
});

/** Computes canonical MuseID coverage counts & percentages across the active library. */
export async function museIdCoverageStats(db: Db): Promise<MuseIdCoverageStats> {
  const [{ rows: workRows }, { rows: [epRow] }] = await Promise.all([
    db.query<{ kind: string; total: number; linked: number }>(
      `select w.kind, count(*)::int as total, count(*) filter (where w.muse_id is not null)::int as linked
       from work w
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series', 'artist', 'album')
       group by w.kind`,
    ),
    db.query<{ total: number; linked: number }>(
      `select count(*)::int as total, count(*) filter (where u.muse_id is not null)::int as linked
       from unit u
       join work w on w.id = u.work_id
       where w.added_at is not null and w.status = 'active' and w.kind = 'series'
         and u.kind = 'episode' and u.status = 'active'`,
    ),
  ]);
  const byKind = new Map(workRows.map((r) => [r.kind, r]));
  const movies = toBucket(byKind.get('movie')?.total ?? 0, byKind.get('movie')?.linked ?? 0);
  const series = toBucket(byKind.get('series')?.total ?? 0, byKind.get('series')?.linked ?? 0);
  const episodes = toBucket(epRow?.total ?? 0, epRow?.linked ?? 0);
  const artists = toBucket(byKind.get('artist')?.total ?? 0, byKind.get('artist')?.linked ?? 0);
  const albums = toBucket(byKind.get('album')?.total ?? 0, byKind.get('album')?.linked ?? 0);
  const totalAll = movies.total + series.total + episodes.total + artists.total + albums.total;
  const linkedAll = movies.linked + series.linked + episodes.linked + artists.linked + albums.linked;
  return {
    movies,
    series,
    episodes,
    artists,
    albums,
    overall: toBucket(totalAll, linkedAll),
  };
}

export type MuseIdLinkState = {
  sweepId: string;
  running: boolean;
  status: 'running' | 'done' | 'interrupted' | 'unconfigured';
  phase: 'works' | 'episodes' | 'done';
  kindIndex: number;
  afterId: string | null;
  retryCount: number;
  error: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  worksChecked: number;
  worksLinked: number;
  seriesChecked: number;
  episodesLinked: number;
  byKind: Record<string, number>;
};

export const MUSE_ID_LINK_STATE_KEY = 'muse-id.link.state';
const MUSE_LINK_KINDS = ['movie', 'series', 'artist', 'album'] as const;
const MUSE_ID_LINK_MAX_RETRIES = 4;

export async function getMuseIdLinkState(db: Db): Promise<MuseIdLinkState | null> {
  const s = await getSetting<MuseIdLinkState>(db, MUSE_ID_LINK_STATE_KEY);
  return s && typeof s === 'object' ? s : null;
}

/** Atomically reads and updates `muse-id.link.state` under a Postgres transaction advisory lock so concurrent sweeps never clobber each other. */
async function withMuseIdLinkStateLock<T>(
  db: pg.Pool,
  fn: (tx: pg.PoolClient, current: MuseIdLinkState | null) => Promise<{ next?: MuseIdLinkState; result: T }>,
): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('begin');
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [MUSE_ID_LINK_STATE_KEY]);
    const current = await getMuseIdLinkState(tx);
    const { next, result } = await fn(tx, current);
    if (next !== undefined) {
      await setSetting(tx, MUSE_ID_LINK_STATE_KEY, next);
    }
    await tx.query('commit');
    return result;
  } catch (err) {
    await tx.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    tx.release();
  }
}

export type LinkMuseIdsResult = {
  checked: number;
  linked: number;
  remaining: number;
  byKind: Record<string, number>;
  done: boolean;
  aborted?: boolean;
  nextCursor: { kindIndex: number; afterId: string | null } | null;
};

/**
 * Zero-quota canonical MuseID backfill for existing libraries (movies, series, artists, albums):
 * keyset-paginates deterministically by `(kind, work.id)` so huge libraries (135k+ works) never restart
 * on the same top uncached rows, sends primary + fallback external IDs per work in batches up to 200
 * via `agg.museResolve(..., { cacheOnly: true })`, and commits MuseID + alias writes atomically per page
 * after revalidating each candidate under a row lock.
 */
export async function linkLibraryMuseIds(
  db: pg.Pool,
  agg: Aggregator | undefined,
  opts: {
    maxBatches?: number;
    pauseMs?: number;
    kinds?: ('movie' | 'series' | 'artist' | 'album')[];
    startKindIndex?: number;
    afterId?: string | null;
    pageSize?: number;
  } = {},
): Promise<LinkMuseIdsResult> {
  const kinds = opts.kinds?.length ? opts.kinds : MUSE_LINK_KINDS;
  const countRemaining = async () => {
    const { rows: [r] } = await db.query<{ n: number }>(
      `select count(*)::int as n from work w
       where w.added_at is not null and w.status = 'active' and w.muse_id is null and w.kind = any ($1::text[])`,
      [kinds],
    );
    return r?.n ?? 0;
  };
  if (!agg || typeof agg.museResolve !== 'function') {
    return { checked: 0, linked: 0, remaining: await countRemaining(), byKind: {}, done: false, aborted: true, nextCursor: null };
  }

  const maxBatches = Math.max(1, opts.maxBatches ?? 40);
  const pageSize = Math.max(1, Math.min(opts.pageSize ?? 100, 150));
  const pauseMs = opts.pauseMs ?? 50;
  const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms).unref()) : Promise.resolve());

  let kindIndex = Math.max(0, opts.startKindIndex ?? 0);
  let afterId: string | null = opts.afterId ?? null;
  let checked = 0;
  let linked = 0;
  const byKind: Record<string, number> = {};
  let batchesUsed = 0;
  let aborted = false;

  while (kindIndex < kinds.length && batchesUsed < maxBatches) {
    const kind = kinds[kindIndex]!;
    const { rows: works } = await db.query<{ id: string }>(
      `select w.id
       from work w
       where w.added_at is not null and w.status = 'active' and w.muse_id is null and w.kind = $1
         and ($2::uuid is null or w.id > $2)
         and exists (
           select 1 from external_id e
           where e.work_id = w.id and e.status = 'current'
             and (
               ($1 = 'movie' and ((e.provider = 'tmdb' and e.value ~ '^[0-9]+$') or (e.provider = 'imdb' and e.value ~* '^tt[0-9]+$')))
               or ($1 = 'series' and ((e.provider = 'tmdb' and e.value ~ '^[0-9]+$') or (e.provider = 'tvdb' and e.value ~ '^[0-9]+$') or (e.provider = 'imdb' and e.value ~* '^tt[0-9]+$')))
               or ($1 = 'artist' and e.provider = 'musicbrainz' and e.namespace = 'artist')
               or ($1 = 'album' and e.provider = 'musicbrainz' and e.namespace = 'release_group')
             )
         )
       order by w.id asc
       limit $3`,
      [kind, afterId, pageSize],
    );
    if (!works.length) {
      kindIndex++;
      afterId = null;
      continue;
    }

    batchesUsed++;
    const workIds = works.map((w) => w.id);
    const { rows: extRows } = await db.query<{
      work_id: string;
      provider: string;
      raw_namespace: string;
      namespace: string;
      raw_value: string;
      value: string;
    }>(
      `select e.work_id, e.provider, e.namespace as raw_namespace,
              case
                when e.provider = 'tmdb' and $2 = 'series' then 'tv'
                when e.provider = 'tmdb' then 'movie'
                when e.provider = 'tvdb' then 'series'
                when e.provider = 'imdb' then $2
                else e.namespace
              end as namespace,
              e.value as raw_value,
              case when e.provider in ('imdb', 'musicbrainz') then lower(e.value) else e.value end as value
       from external_id e
       where e.work_id = any ($1::uuid[]) and e.status = 'current'
         and (
           ($2 = 'movie' and ((e.provider = 'tmdb' and e.value ~ '^[0-9]+$') or (e.provider = 'imdb' and e.value ~* '^tt[0-9]+$')))
           or ($2 = 'series' and ((e.provider = 'tmdb' and e.value ~ '^[0-9]+$') or (e.provider = 'tvdb' and e.value ~ '^[0-9]+$') or (e.provider = 'imdb' and e.value ~* '^tt[0-9]+$')))
           or ($2 = 'artist' and e.provider = 'musicbrainz' and e.namespace = 'artist')
           or ($2 = 'album' and e.provider = 'musicbrainz' and e.namespace = 'release_group')
         )
       order by e.work_id, case e.provider when 'tmdb' then 0 when 'musicbrainz' then 0 when 'tvdb' then 1 when 'imdb' then 2 else 3 end`,
      [workIds, kind],
    );

    const refsByWork = new Map<string, { key: string; provider: string; rawNamespace: string; namespace: string; rawValue: string; value: string }[]>();
    const uniqueRefs: { provider: string; namespace: string; value: string; kind: typeof kind }[] = [];
    const seenRefKeys = new Set<string>();
    for (const r of extRows) {
      const key = `${r.provider}:${r.namespace}:${r.value}`;
      let list = refsByWork.get(r.work_id);
      if (!list) {
        list = [];
        refsByWork.set(r.work_id, list);
      }
      if (list.length < 3 && !list.some((x) => x.key === key)) {
        list.push({ key, provider: r.provider, rawNamespace: r.raw_namespace, namespace: r.namespace, rawValue: r.raw_value, value: r.value });
        if (!seenRefKeys.has(key)) {
          seenRefKeys.add(key);
          uniqueRefs.push({ provider: r.provider, namespace: r.namespace, value: r.value, kind });
        }
      }
    }

    const resolvedItems: Record<string, MuseEntityRecord | null> = {};
    for (let i = 0; i < uniqueRefs.length; i += 200) {
      const resolveRes = await agg.museResolve(uniqueRefs.slice(i, i + 200), { cacheOnly: true }).catch(() => undefined);
      if (!resolveRes || !resolveRes.items || typeof resolveRes.items !== 'object') {
        aborted = true;
        break;
      }
      Object.assign(resolvedItems, resolveRes.items);
    }
    if (aborted) break;

    checked += works.length;

    const candidates: {
      workId: string;
      entity: MuseEntityRecord;
      refProvider: string;
      refNamespace: string;
      refValue: string;
    }[] = [];
    for (const wid of workIds) {
      const workRefs = refsByWork.get(wid) ?? [];
      for (const c of workRefs) {
        const hit = resolvedItems[c.key];
        if (hit?.museId) {
          candidates.push({
            workId: wid,
            entity: hit,
            refProvider: c.provider,
            refNamespace: c.rawNamespace,
            refValue: c.rawValue,
          });
          break;
        }
      }
    }

    if (candidates.length) {
      const tx = await db.connect();
      try {
        await tx.query('begin');
        // Revalidate each matched work under a row lock so a concurrent admin rematch cannot be polluted with stale aliases.
        const { rows: validRows } = await tx.query<{ work_id: string }>(
          `select w.id as work_id
           from unnest($1::uuid[], $2::text[], $3::text[], $4::text[]) as c(work_id, provider, namespace, value)
           join work w on w.id = c.work_id
           where w.status = 'active' and w.muse_id is null and w.kind = $5
             and exists (
               select 1 from external_id e
               where e.work_id = w.id and e.provider = c.provider
                 and e.namespace = c.namespace and e.value = c.value and e.status = 'current'
             )
           for update of w`,
          [
            candidates.map((c) => c.workId),
            candidates.map((c) => c.refProvider),
            candidates.map((c) => c.refNamespace),
            candidates.map((c) => c.refValue),
            kind,
          ],
        );
        const validSet = new Set(validRows.map((r) => r.work_id));

        const matchedWorkIds: string[] = [];
        const matchedMuseIds: string[] = [];
        const srKinds: string[] = [];
        const srMuseIds: string[] = [];
        const srPayloads: string[] = [];
        const seenSr = new Set<string>();
        const aliasProviders: string[] = [];
        const aliasNamespaces: string[] = [];
        const aliasValues: string[] = [];
        const aliasWorkIds: string[] = [];

        const pushAlias = (workId: string, provider: string, namespace: string, value: string) => {
          aliasProviders.push(provider);
          aliasNamespaces.push(namespace);
          aliasValues.push(value);
          aliasWorkIds.push(workId);
        };

        for (const cand of candidates) {
          if (!validSet.has(cand.workId)) continue;
          const { workId: wid, entity } = cand;
          const c = entity.canonical;
          const isMusic = kind === 'artist' || kind === 'album';
          matchedWorkIds.push(wid);
          matchedMuseIds.push(entity.museId);

          const srKey = `${entity.kind}:${entity.museId}`;
          if (!seenSr.has(srKey)) {
            seenSr.add(srKey);
            srKinds.push(entity.kind);
            srMuseIds.push(entity.museId);
            srPayloads.push(JSON.stringify(c));
          }

          pushAlias(wid, 'muse', kind, entity.museId);
          if (!isMusic) {
            if (c.ids.tmdb) pushAlias(wid, 'tmdb', kind === 'movie' ? 'movie' : 'tv', String(c.ids.tmdb));
            if (c.ids.tvdb) pushAlias(wid, 'tvdb', kind, String(c.ids.tvdb));
            if (c.ids.imdb) pushAlias(wid, 'imdb', kind, c.ids.imdb.toLowerCase());
            if (c.ids.tvmaze && kind === 'series') pushAlias(wid, 'tvmaze', 'series', String(c.ids.tvmaze));
            if (c.ids.wikidata) pushAlias(wid, 'wikidata', 'item', c.ids.wikidata.toUpperCase());
          } else if (c.ids.musicbrainz) {
            pushAlias(wid, 'musicbrainz', kind === 'artist' ? 'artist' : 'release_group', c.ids.musicbrainz.toLowerCase());
          }
        }

        if (srMuseIds.length) {
          await tx.query(
            `insert into source_record (provider, namespace, value, payload)
             select 'muse', t.ns, t.val, t.payload::jsonb
             from unnest($1::text[], $2::text[], $3::text[]) as t(ns, val, payload)
             on conflict (provider, namespace, value) do update set payload = excluded.payload, fetched_at = now()`,
            [srKinds, srMuseIds, srPayloads],
          );
        }
        if (matchedWorkIds.length) {
          await tx.query(
            `update work w
             set muse_id = t.muse_id, updated_at = now()
             from unnest($1::uuid[], $2::text[]) as t(work_id, muse_id)
             where w.id = t.work_id and w.status = 'active' and w.muse_id is null`,
            [matchedWorkIds, matchedMuseIds],
          );
        }
        if (aliasWorkIds.length) {
          await tx.query(
            `insert into external_id (provider, namespace, value, work_id, status)
             select t.provider, t.namespace, t.value, t.work_id, 'current'
             from unnest($1::text[], $2::text[], $3::text[], $4::uuid[]) as t(provider, namespace, value, work_id)
             on conflict do nothing`,
            [aliasProviders, aliasNamespaces, aliasValues, aliasWorkIds],
          );
        }
        await tx.query('commit');
        linked += matchedWorkIds.length;
        if (matchedWorkIds.length > 0) byKind[kind] = (byKind[kind] ?? 0) + matchedWorkIds.length;
      } catch (err) {
        await tx.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        tx.release();
      }
    }

    if (works.length < pageSize) {
      kindIndex++;
      afterId = null;
    } else {
      afterId = works.at(-1)!.id;
    }
    if (pauseMs > 0) await sleep(pauseMs);
  }

  const done = !aborted && kindIndex >= kinds.length;
  return {
    checked,
    linked,
    remaining: await countRemaining(),
    byKind,
    done,
    aborted,
    nextCursor: done ? null : { kindIndex, afterId },
  };
}

export type LinkEpisodeMuseIdsResult = {
  seriesChecked: number;
  episodesLinked: number;
  done: boolean;
  aborted?: boolean;
  nextAfterSeriesId: string | null;
};

/**
 * Zero-quota canonical MuseID linking for existing episode `unit` rows:
 * keyset-paginates over linked `series` works that still have unlinked episodes, fetches compact episode
 * MuseIDs in 50-series batches via `agg.museUnitsBatch` (falling back to cache-only single-series GET when
 * an older aggregator does not serve the batch POST), and commits updates + aliases atomically per page.
 */
export async function linkEpisodeMuseIds(
  db: pg.Pool,
  agg: Aggregator | undefined,
  opts: { maxBatches?: number; pauseMs?: number; afterSeriesId?: string | null } = {},
): Promise<LinkEpisodeMuseIdsResult> {
  if (!agg || (typeof agg.museUnitsBatch !== 'function' && typeof agg.museUnits !== 'function')) {
    return { seriesChecked: 0, episodesLinked: 0, done: false, aborted: true, nextAfterSeriesId: opts.afterSeriesId ?? null };
  }
  const maxBatches = Math.max(1, opts.maxBatches ?? 25);
  const pauseMs = opts.pauseMs ?? 50;
  const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms).unref()) : Promise.resolve());
  let useBatch = typeof agg.museUnitsBatch === 'function';

  let afterSeriesId: string | null = opts.afterSeriesId ?? null;
  let seriesChecked = 0;
  let episodesLinked = 0;
  let done = false;
  let aborted = false;

  const fetchSingleSeriesUnits = async (rows: { id: string; muse_id: string }[]) => {
    const out = new Map<string, { museId: string; season: number | null; episode: number | null; tvdbId: number | null }[]>();
    if (typeof agg.museUnits !== 'function') return { aborted: true, map: out };
    for (const s of rows) {
      const res = await agg.museUnits(s.muse_id, { hydrate: false, cacheOnly: true }).catch(() => undefined);
      if (!res) return { aborted: true, map: out };
      const eps = (res.units ?? []).filter((u) => u.kind === 'episode');
      if (eps.length) {
        out.set(s.muse_id, eps.map((u) => {
          const aired = (u.numbering?.aired ?? {}) as { season?: number; episode?: number };
          const ids = ((u.canonical as { ids?: { tvdb?: number | null } } | undefined)?.ids ?? {});
          return {
            museId: u.museId,
            season: typeof aired.season === 'number' ? aired.season : null,
            episode: typeof aired.episode === 'number' ? aired.episode : null,
            tvdbId: typeof ids.tvdb === 'number' ? ids.tvdb : null,
          };
        }));
      }
    }
    return { aborted: false, map: out };
  };

  for (let b = 0; b < maxBatches; b++) {
    const batchSize = useBatch ? 50 : 10;
    const { rows: seriesRows } = await db.query<{ id: string; muse_id: string }>(
      `select w.id, w.muse_id
       from work w
       where w.added_at is not null and w.status = 'active' and w.kind = 'series' and w.muse_id is not null
         and ($1::uuid is null or w.id > $1)
         and exists (
           select 1 from unit u
           where u.work_id = w.id and u.kind = 'episode' and u.status = 'active' and u.muse_id is null
         )
       order by w.id asc
       limit $2`,
      [afterSeriesId, batchSize],
    );
    if (!seriesRows.length) {
      done = true;
      afterSeriesId = null;
      break;
    }

    let unitsByMuseId = new Map<string, { museId: string; season: number | null; episode: number | null; tvdbId: number | null }[]>();
    if (useBatch) {
      const res = await agg.museUnitsBatch!(seriesRows.map((s) => s.muse_id), { kind: 'episode' }).catch(() => undefined);
      if (res?.unsupported) {
        useBatch = false;
        const single = await fetchSingleSeriesUnits(seriesRows);
        if (single.aborted) {
          aborted = true;
          break;
        }
        unitsByMuseId = single.map;
      } else if (!res?.items) {
        aborted = true;
        break;
      } else {
        for (const [mid, list] of Object.entries(res.items)) {
          if (Array.isArray(list) && list.length) {
            unitsByMuseId.set(mid, list.map((u) => ({ museId: u.museId, season: u.season, episode: u.episode, tvdbId: u.tvdbId })));
          }
        }
      }
    } else {
      const single = await fetchSingleSeriesUnits(seriesRows);
      if (single.aborted) {
        aborted = true;
        break;
      }
      unitsByMuseId = single.map;
    }

    seriesChecked += seriesRows.length;

    const tvdbWorkIds: string[] = [];
    const tvdbEpIds: string[] = [];
    const tvdbMuseIds: string[] = [];
    const seCandidates: { workId: string; season: number; episode: number; museId: string; hasTvdbId: boolean }[] = [];
    const seenSeKey = new Set<string>();

    for (const s of seriesRows) {
      const eps = unitsByMuseId.get(s.muse_id);
      if (!eps?.length) continue;
      for (const ep of eps) {
        if (!ep.museId) continue;
        const hasTvdb = Boolean(ep.tvdbId && Number.isInteger(ep.tvdbId) && ep.tvdbId > 0);
        if (hasTvdb) {
          tvdbWorkIds.push(s.id);
          tvdbEpIds.push(String(ep.tvdbId));
          tvdbMuseIds.push(ep.museId);
        }
        if (typeof ep.season === 'number' && Number.isInteger(ep.season) && typeof ep.episode === 'number' && Number.isInteger(ep.episode)) {
          const seKey = `${s.id}:${ep.season}:${ep.episode}`;
          if (!seenSeKey.has(seKey)) {
            seenSeKey.add(seKey);
            seCandidates.push({ workId: s.id, season: ep.season, episode: ep.episode, museId: ep.museId, hasTvdbId: hasTvdb });
          }
        }
      }
    }

    if (tvdbWorkIds.length || seCandidates.length) {
      const tx = await db.connect();
      try {
        await tx.query('begin');
        const updatedUnits: { id: string; muse_id: string }[] = [];
        const matchedMuseIds = new Set<string>();

        if (tvdbWorkIds.length) {
          const { rows: u1 } = await tx.query<{ id: string; muse_id: string }>(
            `update unit u
             set muse_id = m.muse_id, updated_at = now()
             from unnest($1::uuid[], $2::text[], $3::text[]) as m(work_id, tvdb_id, muse_id)
             join external_id e
               on e.provider = 'tvdb' and e.namespace = 'episode' and e.value = m.tvdb_id
              and e.unit_id is not null and e.status = 'current'
             where u.id = e.unit_id and u.work_id = m.work_id
               and u.kind = 'episode' and u.status = 'active' and u.muse_id is null
               and not exists (select 1 from unit u2 where u2.work_id = m.work_id and u2.muse_id = m.muse_id)
             returning u.id, u.muse_id`,
            [tvdbWorkIds, tvdbEpIds, tvdbMuseIds],
          );
          for (const row of u1) {
            updatedUnits.push(row);
            matchedMuseIds.add(row.muse_id);
          }
        }

        // Only run aired-number fallback for canonical episodes not already assigned via TVDB ID,
        // and never overwrite a local unit whose current TVDB episode ID conflicts with a canonical TVDB ID.
        const remainingSe = seCandidates.filter((c) => !matchedMuseIds.has(c.museId));
        if (remainingSe.length) {
          const { rows: u2 } = await tx.query<{ id: string; muse_id: string }>(
            `with candidates as (
               select distinct on (u.id) u.id as unit_id, m.muse_id
               from unnest($1::uuid[], $2::int[], $3::int[], $4::text[], $5::boolean[]) as m(work_id, season, episode, muse_id, has_tvdb)
               join unit u
                 on u.work_id = m.work_id and u.kind = 'episode' and u.status = 'active' and u.muse_id is null
                and (u.numbering->'aired'->>'season') ~ '^[0-9]+$'
                and (u.numbering->'aired'->>'episode') ~ '^[0-9]+$'
                and (u.numbering->'aired'->>'season')::int = m.season
                and (u.numbering->'aired'->>'episode')::int = m.episode
               where not exists (select 1 from unit u2 where u2.work_id = m.work_id and u2.muse_id = m.muse_id)
                 and (
                   not m.has_tvdb
                   or not exists (
                     select 1 from external_id e2
                     where e2.unit_id = u.id and e2.provider = 'tvdb' and e2.namespace = 'episode' and e2.status = 'current'
                   )
                 )
               order by u.id, m.muse_id
             ),
             dedup_muse as (
               select distinct on (muse_id) unit_id, muse_id from candidates order by muse_id, unit_id
             )
             update unit u
             set muse_id = d.muse_id, updated_at = now()
             from dedup_muse d
             where u.id = d.unit_id and u.muse_id is null
             returning u.id, u.muse_id`,
            [
              remainingSe.map((c) => c.workId),
              remainingSe.map((c) => c.season),
              remainingSe.map((c) => c.episode),
              remainingSe.map((c) => c.museId),
              remainingSe.map((c) => c.hasTvdbId),
            ],
          );
          updatedUnits.push(...u2);
        }

        if (updatedUnits.length) {
          await tx.query(
            `insert into external_id (provider, namespace, value, unit_id, status)
             select 'muse', 'episode', t.muse_id, t.unit_id, 'current'
             from unnest($1::uuid[], $2::text[]) as t(unit_id, muse_id)
             on conflict do nothing`,
            [updatedUnits.map((u) => u.id), updatedUnits.map((u) => u.muse_id)],
          );
        }
        await tx.query('commit');
        episodesLinked += updatedUnits.length;
      } catch (err) {
        await tx.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        tx.release();
      }
    }

    if (seriesRows.length < batchSize) {
      done = true;
      afterSeriesId = null;
      break;
    }
    afterSeriesId = seriesRows.at(-1)!.id;
    if (pauseMs > 0) await sleep(pauseMs);
  }

  return { seriesChecked, episodesLinked, done, aborted, nextAfterSeriesId: done ? null : afterSeriesId };
}

/**
 * Advances one bounded chunk of the persisted full-library zero-quota MuseID sweep (`works` -> `episodes`),
 * guarding state transitions with `sweepId` ownership under a Postgres advisory lock so concurrent callers
 * never clobber a newer sweep and transient aggregator failures preserve the last completed cursor for retry.
 */
export async function runMuseIdLinkTick(
  db: pg.Pool,
  agg: Aggregator | undefined,
  opts: {
    reset?: boolean;
    resumeOnly?: boolean;
    expectedSweepId?: string;
    workBatches?: number;
    episodeBatches?: number;
    pageSize?: number;
    pauseMs?: number;
  } = {},
): Promise<{
  state: MuseIdLinkState | null;
  skipped?: boolean;
  transientAborted?: boolean;
  tickWorksChecked: number;
  tickWorksLinked: number;
  tickEpisodesLinked: number;
  tickByKind: Record<string, number>;
}> {
  const nowIso = new Date().toISOString();

  // 1. Atomically claim or resume the sweep state under the advisory lock.
  const claimed = await withMuseIdLinkStateLock<MuseIdLinkState | null>(db, async (_tx, current) => {
    if (opts.resumeOnly) {
      if (!current || !current.running) return { result: null };
      if (opts.expectedSweepId && current.sweepId !== opts.expectedSweepId) return { result: null };
      return { result: { ...current, byKind: { ...(current.byKind ?? {}) } } };
    }
    if (!opts.reset && current && current.running) {
      return { result: { ...current, byKind: { ...(current.byKind ?? {}) } } };
    }
    const fresh: MuseIdLinkState = {
      sweepId: randomUUID(),
      running: true,
      status: 'running',
      phase: 'works',
      kindIndex: 0,
      afterId: null,
      retryCount: 0,
      error: null,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      worksChecked: 0,
      worksLinked: 0,
      seriesChecked: 0,
      episodesLinked: 0,
      byKind: {},
    };
    return { next: fresh, result: { ...fresh, byKind: {} } };
  });

  if (!claimed) {
    return {
      state: await getMuseIdLinkState(db),
      skipped: true,
      tickWorksChecked: 0,
      tickWorksLinked: 0,
      tickEpisodesLinked: 0,
      tickByKind: {},
    };
  }

  const state: MuseIdLinkState = claimed;
  const mySweepId = state.sweepId;
  let tickWorksChecked = 0;
  let tickWorksLinked = 0;
  let tickEpisodesLinked = 0;
  const tickByKind: Record<string, number> = {};
  let transientAborted = false;

  if (!agg || typeof agg.museResolve !== 'function') {
    state.running = false;
    state.status = 'unconfigured';
    state.error = 'Cloud metadata aggregator is not configured';
    state.updatedAt = new Date().toISOString();
    const saved = await withMuseIdLinkStateLock(db, async (_tx, current) => {
      if (current && current.sweepId !== mySweepId) return { result: current };
      return { next: state, result: state };
    });
    return { state: saved, tickWorksChecked, tickWorksLinked, tickEpisodesLinked, tickByKind };
  }

  if (state.phase === 'works') {
    const res = await linkLibraryMuseIds(db, agg, {
      maxBatches: opts.workBatches ?? 25,
      pageSize: opts.pageSize,
      pauseMs: opts.pauseMs ?? 25,
      startKindIndex: state.kindIndex,
      afterId: state.afterId,
    });
    tickWorksChecked = res.checked;
    tickWorksLinked = res.linked;
    state.worksChecked += res.checked;
    state.worksLinked += res.linked;
    for (const [k, n] of Object.entries(res.byKind)) {
      tickByKind[k] = (tickByKind[k] ?? 0) + n;
      state.byKind[k] = (state.byKind[k] ?? 0) + n;
    }
    if (res.aborted) {
      // Preserve the exact last completed cursor and retry with backoff up to MUSE_ID_LINK_MAX_RETRIES.
      if (res.nextCursor) {
        state.kindIndex = res.nextCursor.kindIndex;
        state.afterId = res.nextCursor.afterId;
      }
      state.retryCount = (state.retryCount ?? 0) + 1;
      state.error = 'Metadata aggregator was temporarily unavailable during work linking';
      if (state.retryCount > MUSE_ID_LINK_MAX_RETRIES) {
        state.running = false;
        state.status = 'interrupted';
      } else {
        transientAborted = true;
      }
    } else if (res.done) {
      state.retryCount = 0;
      state.error = null;
      state.phase = 'episodes';
      state.kindIndex = MUSE_LINK_KINDS.length;
      state.afterId = null;
    } else if (res.nextCursor) {
      state.retryCount = 0;
      state.error = null;
      state.kindIndex = res.nextCursor.kindIndex;
      state.afterId = res.nextCursor.afterId;
    }
  }

  if (state.running && !transientAborted && state.phase === 'episodes' && tickWorksChecked < 500) {
    const epRes = await linkEpisodeMuseIds(db, agg, {
      maxBatches: opts.episodeBatches ?? 30,
      pauseMs: opts.pauseMs ?? 25,
      afterSeriesId: state.afterId,
    });
    tickEpisodesLinked = epRes.episodesLinked;
    state.seriesChecked += epRes.seriesChecked;
    state.episodesLinked += epRes.episodesLinked;
    if (epRes.aborted) {
      state.afterId = epRes.nextAfterSeriesId;
      state.retryCount = (state.retryCount ?? 0) + 1;
      state.error = 'Metadata aggregator was temporarily unavailable during episode linking';
      if (state.retryCount > MUSE_ID_LINK_MAX_RETRIES) {
        state.running = false;
        state.status = 'interrupted';
      } else {
        transientAborted = true;
      }
    } else if (epRes.done) {
      state.retryCount = 0;
      state.error = null;
      state.phase = 'done';
      state.running = false;
      state.status = 'done';
      state.afterId = null;
      state.finishedAt = new Date().toISOString();
    } else {
      state.retryCount = 0;
      state.error = null;
      state.afterId = epRes.nextAfterSeriesId;
    }
  }

  state.updatedAt = new Date().toISOString();
  const committed = await withMuseIdLinkStateLock<{ saved: MuseIdLinkState; owned: boolean }>(db, async (_tx, current) => {
    if (current && current.sweepId !== mySweepId) {
      return { result: { saved: current, owned: false } };
    }
    return { next: state, result: { saved: state, owned: true } };
  });

  if (!committed.owned) {
    return {
      state: committed.saved,
      skipped: true,
      tickWorksChecked,
      tickWorksLinked,
      tickEpisodesLinked,
      tickByKind,
    };
  }

  publish('activity', { kind: 'muse-id', running: state.running, status: state.status, phase: state.phase });

  if (!state.running && state.status === 'done' && (state.worksLinked > 0 || state.episodesLinked > 0)) {
    const parts: string[] = [];
    if (state.worksLinked > 0) parts.push(`${state.worksLinked.toLocaleString()} titles`);
    if (state.episodesLinked > 0) parts.push(`${state.episodesLinked.toLocaleString()} episodes`);
    await logActivity(db, { kind: 'muse-id', message: `Linked ${parts.join(' and ')} to canonical MuseIDs (zero upstream quota)` });
  }

  return { state, transientAborted, tickWorksChecked, tickWorksLinked, tickEpisodesLinked, tickByKind };
}

export type BackfillResult = {
  reverified: number;
  cacheHydrated: number;
  museLinked: number;
  liveHydrated: number;
  directHydrated: number;
  remaining: number;
  rateLimited: boolean;
  needsContinue: boolean;
};

/**
 * High-throughput, rate-limit-safe batch metadata backfill for large libraries (30k+ movies / 30k+ episodes):
 * - Pass 0: Self-heals works falsely marked `status = 'deleted'` / `"TMDB removed ..."` via 50-title batch re-verification.
 * - Pass 1: Fast `cacheOnly` sweep via `agg.museResolve` / `agg.titlesBatch` (50 titles per call, zero upstream cost)
 *   covering MuseID, TMDB, TVDB, and IMDb works, plus zero-quota MuseID linkage for already-hydrated libraries.
 * - Pass 2: Paced live batch hydration via `agg.museResolve` / `agg.titlesBatch` (20 titles per call) for cold misses.
 * - Pass 3: Resolves remaining works without external IDs or direct TMDB mode & stale 404 TMDB IDs.
 * - Automatically re-enqueues itself with a short breather until the library is 100% hydrated, and yields
 *   gracefully to rate limits without failing jobs.
 */
export async function backfillMetadata(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  agg?: Aggregator,
  opts: {
    hasDirectTmdbKey?: boolean;
    fetch?: typeof fetch;
    fromWorker?: boolean;
    maxReverifyBatches?: number;
    maxCacheBatches?: number;
    maxLiveBatches?: number;
    maxDirect?: number;
    cachePauseMs?: number;
    livePauseMs?: number;
    reschedule?: boolean;
  } = {},
): Promise<BackfillResult> {
  if (!tmdb && !agg) return { reverified: 0, cacheHydrated: 0, museLinked: 0, liveHydrated: 0, directHydrated: 0, remaining: 0, rateLimited: false, needsContinue: false };
  const hasDirectTmdbKey = Boolean(opts.hasDirectTmdbKey);
  const initialCooldownMs = hasDirectTmdbKey ? 0 : metadataCooldownRemainingMs(db);
  if (initialCooldownMs > 0 && !agg) {
    return { reverified: 0, cacheHydrated: 0, museLinked: 0, liveHydrated: 0, directHydrated: 0, remaining: 0, rateLimited: true, needsContinue: false };
  }

  const tracker = trackerFor(db);
  const now = Date.now();
  for (const [id, at] of tracker.cacheMissAt) {
    if (now - at > CACHE_MISS_TTL_MS) tracker.cacheMissAt.delete(id);
  }

  const maxReverifyBatches = opts.maxReverifyBatches ?? 10; // up to 500 falsely-deleted works restored per cycle
  const maxCacheBatches = opts.maxCacheBatches ?? 40; // up to 2,000 cache hits per cycle
  const maxLiveBatches = opts.maxLiveBatches ?? 10;   // up to 200 live misses per cycle
  const maxDirect = opts.maxDirect ?? (agg ? 40 : 200);
  const cachePauseMs = opts.cachePauseMs ?? 150;
  const livePauseMs = opts.livePauseMs ?? 600;
  const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms).unref()) : Promise.resolve());

  let reverified = 0;
  let cacheHydrated = 0;
  let museLinked = 0;
  let liveHydrated = 0;
  let directHydrated = 0;
  let rateLimited = initialCooldownMs > 0;
  let aggTmdbExhausted = false;
  let batchSupported = Boolean(agg);

  const selectHydrationBatch = async (exclude: string[], limit: number, live = false): Promise<BatchCandidate[]> => {
    const { rows } = await db.query<{
      work_id: string;
      kind: 'movie' | 'series';
      muse_id: string | null;
      tmdb_id: string | null;
      tvdb_id: string | null;
      imdb_id: string | null;
    }>(
      `select w.id as work_id, w.kind, w.muse_id,
              (select e1.value from external_id e1 where e1.work_id = w.id and e1.provider = 'tmdb' and e1.status = 'current' and e1.value ~ '^[0-9]+$' limit 1) as tmdb_id,
              (select e2.value from external_id e2 where e2.work_id = w.id and e2.provider = 'tvdb' and e2.status = 'current' and e2.value ~ '^[0-9]+$' limit 1) as tvdb_id,
              (select e3.value from external_id e3 where e3.work_id = w.id and e3.provider = 'imdb' and e3.status = 'current' and e3.value ~* '^tt[0-9]+$' limit 1) as imdb_id
       from work w
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
         and not exists (select 1 from source_record ms where ms.provider = 'muse' and ms.value = w.muse_id)
         and not exists (
           select 1 from external_id te
           join source_record ts on ts.provider = 'tmdb' and ts.namespace = (case when te.namespace = 'series' then 'tv' else te.namespace end) and ts.value = te.value
           where te.work_id = w.id and te.provider = 'tmdb' and te.status = 'current'
         )
         and (
           w.muse_id is not null
           or exists (select 1 from external_id ex where ex.work_id = w.id and ex.status = 'current' and ex.provider in ('tmdb', 'tvdb', 'imdb'))
         )
         and not (w.id = any ($1::uuid[]))
         ${live ? 'and not exists (select 1 from work_hydrate_backoff b where b.work_id = w.id and b.retry_after > now())' : ''}
       order by w.added_at desc, w.id
       limit $2`,
      [exclude, limit],
    );
    const out: BatchCandidate[] = [];
    for (const r of rows) {
      const type: TmdbType = r.kind === 'movie' ? 'movie' : 'tv';
      const tmdbNum = r.tmdb_id ? Number(r.tmdb_id) : undefined;
      if (r.muse_id) {
        out.push({ workId: r.work_id, type, provider: 'muse', namespace: r.kind, value: r.muse_id, ...(tmdbNum ? { tmdbId: tmdbNum } : {}) });
      } else if (tmdbNum) {
        out.push({ workId: r.work_id, type, provider: 'tmdb', namespace: type, value: String(tmdbNum), tmdbId: tmdbNum });
      } else if (r.kind === 'series' && r.tvdb_id) {
        out.push({ workId: r.work_id, type, provider: 'tvdb', namespace: 'series', value: r.tvdb_id });
      } else if (r.imdb_id) {
        out.push({ workId: r.work_id, type, provider: 'imdb', namespace: r.kind, value: r.imdb_id.toLowerCase() });
      }
    }
    return out;
  };

  // Pass 0a: Zero-quota cacheOnly re-verification for falsely deleted works (never burns upstream TMDB quota).
  if (agg && maxReverifyBatches > 0) {
    const rev = await reverifyDeletedWorks(db, tmdb, agg, {
      maxBatches: maxReverifyBatches,
      pauseMs: cachePauseMs,
      cacheOnly: true,
    });
    reverified += rev.restored;
    if (rev.rateLimited) rateLimited = true;
  }

  // Pass 1a: Fast cacheOnly batch sweep over works missing metadata (MuseID, TMDB, TVDB, or IMDb).
  // Runs even while TMDB upstream is cooling down because aggregator cacheOnly reads cost zero TMDB quota!
  if (agg && batchSupported) {
    const excludeIds = [...tracker.cacheMissAt.keys()];
    for (let b = 0; b < maxCacheBatches; b++) {
      const candidates = await selectHydrationBatch(excludeIds, 50);
      if (!candidates.length) break;
      try {
        const res = await hydrateBatchViaAggregator(db, agg, candidates, { cacheOnly: true });
        if (!res.supported) {
          batchSupported = false;
          break;
        }
        cacheHydrated += res.hydrated.length;
        const missAt = Date.now();
        for (const m of res.misses) {
          tracker.cacheMissAt.set(m.workId, missAt);
          excludeIds.push(m.workId);
        }
      } catch (err) {
        const delay = transientRateLimitDelaySec(err, 'backfill-metadata');
        if (delay !== null) {
          rateLimited = true;
          setMetadataCooldown(db, delay * 1000);
          throw err;
        }
        batchSupported = false;
        break;
      }
      if (cachePauseMs > 0) await sleep(cachePauseMs);
    }
  }

  // Pass 1b: Zero-quota cursor-paginated MuseID linkage for already-hydrated libraries (works + episodes).
  // Uses the persisted cursor so repeated backfill ticks sweep the entire library instead of re-scanning the top rows,
  // while immediately running again if new unlinked works were added since the last sweep started.
  if (agg && maxCacheBatches > 0 && typeof agg.museResolve === 'function') {
    const prevLink = await getMuseIdLinkState(db).catch(() => null);
    let recentlyFinished = Boolean(
      prevLink && !prevLink.running && prevLink.finishedAt
      && (Date.now() - Date.parse(prevLink.finishedAt)) < 6 * 3600_000,
    );
    if (recentlyFinished && prevLink?.startedAt) {
      const { rows: [newer] } = await db.query<{ has_newer: boolean }>(
        `select exists (
           select 1 from work w
           where w.added_at is not null and w.status = 'active' and w.muse_id is null
             and w.kind in ('movie', 'series', 'artist', 'album')
             and greatest(w.added_at, w.updated_at) > $1::timestamptz
         ) as has_newer`,
        [prevLink.startedAt],
      );
      if (newer?.has_newer) recentlyFinished = false;
    }
    if (!recentlyFinished) {
      const tick = await runMuseIdLinkTick(db, agg, {
        reset: !prevLink?.running,
        workBatches: Math.max(MUSE_LINK_KINDS.length, Math.min(maxCacheBatches, 15)),
        episodeBatches: 15,
        pauseMs: cachePauseMs,
      }).catch(() => undefined);
      if (tick?.state) {
        museLinked += tick.tickWorksLinked;
        if (tick.state.running && tick.state.sweepId) {
          await enqueue(
            db,
            'link-muse-ids',
            { sweepId: tick.state.sweepId },
            { dedupeKey: `link-muse-ids:${tick.state.sweepId}`, priority: 2 },
          ).catch(() => undefined);
        }
      }
    }
  }

  // Before touching live upstream TMDB quota (Pass 0b / Pass 2 / Pass 3), check aggregator quota telemetry so we
  // honor an active daily TMDB cooldown immediately instead of firing doomed live requests.
  // When the install has its own direct TMDB API key, skip live aggregator Pass 2 but allow Pass 3 direct fallback.
  if (agg && !rateLimited && (maxLiveBatches > 0 || maxDirect > 0)) {
    const q = await agg.quotas<{ buckets?: { bucket?: string; exhausted?: boolean; cooldownUntil?: string | null }[] }>().catch(() => undefined);
    const tmdbBucket = q?.buckets?.find((b) => b.bucket === 'tmdb');
    if (tmdbBucket?.exhausted || tmdbBucket?.cooldownUntil) {
      aggTmdbExhausted = true;
      if (!hasDirectTmdbKey) {
        const until = tmdbBucket.cooldownUntil ? Date.parse(tmdbBucket.cooldownUntil) : NaN;
        const waitMs = Number.isFinite(until) && until > Date.now() ? until - Date.now() : 15 * 60_000;
        setMetadataCooldown(db, waitMs);
        rateLimited = true;
      }
    }
  }

  // Pass 0b: Live re-verification for remaining falsely deleted works when TMDB upstream is healthy (direct mode or cache misses).
  if (!agg && tmdb && !rateLimited && maxReverifyBatches > 0) {
    const rev = await reverifyDeletedWorks(db, tmdb, undefined, {
      maxBatches: maxReverifyBatches,
      pauseMs: livePauseMs,
    });
    reverified += rev.restored;
    if (rev.rateLimited) rateLimited = true;
  }

  // Works matched since they failed (cache pass, MuseID linking, a manual refresh) no longer need a backoff.
  await db.query(
    `delete from work_hydrate_backoff b using work w
     where w.id = b.work_id
       and (exists (select 1 from source_record ms where ms.provider = 'muse' and ms.value = w.muse_id)
         or exists (select 1 from external_id te
                    join source_record ts on ts.provider = 'tmdb' and ts.namespace = (case when te.namespace = 'series' then 'tv' else te.namespace end) and ts.value = te.value
                    where te.work_id = w.id and te.provider = 'tmdb' and te.status = 'current'))`,
  ).catch(() => undefined);

  // Pass 2: Paced live batch hydration for works still missing source_record (cold misses not yet on aggregator).
  if (agg && batchSupported && !rateLimited && !aggTmdbExhausted) {
    const failedLiveIds = [...tracker.failedAt.entries()]
      .filter(([, at]) => Date.now() - at < HYDRATE_COOLDOWN_MS)
      .map(([id]) => id);
    for (let b = 0; b < maxLiveBatches; b++) {
      const candidates = await selectHydrationBatch(failedLiveIds, 20, true);
      if (!candidates.length) break;
      try {
        const res = await hydrateBatchViaAggregator(db, agg, candidates, { cacheOnly: false });
        if (!res.supported) {
          batchSupported = false;
          break;
        }
        liveHydrated += res.hydrated.length;
        for (const id of res.hydrated) tracker.cacheMissAt.delete(id);
        await clearHydrateFailures(db, res.hydrated);
        for (const m of res.misses) {
          if (rateLimited || (!hasDirectTmdbKey && metadataCooldownRemainingMs(db) > 0)) {
            rateLimited = true;
            break;
          }
          // Stale 404 TMDB ID or unresolvable: attempt one recovery via hydrateOneWork (skip redundant museResolve).
          const r = await hydrateOneWork(db, tmdb, m.workId, agg, { hasDirectTmdbKey, fetch: opts.fetch, skipMuseResolve: true });
          if (r === 'ok') {
            directHydrated++;
            tracker.cacheMissAt.delete(m.workId);
            await clearHydrateFailures(db, [m.workId]);
          } else if (r === 'rate-limited') {
            rateLimited = true;
            break;
          } else {
            tracker.failedAt.set(m.workId, Date.now());
            failedLiveIds.push(m.workId);
            await noteHydrateFailures(db, [m.workId]);
          }
        }
        if (rateLimited) break;
      } catch (err) {
        const delay = transientRateLimitDelaySec(err, 'backfill-metadata');
        if (delay !== null) {
          rateLimited = true;
          setMetadataCooldown(db, delay * 1000);
          throw err;
        }
        batchSupported = false;
        break;
      }
      if (livePauseMs > 0) await sleep(livePauseMs);
    }
  }

  // Pass 3: Works without any batchable ID yet, or direct/aggregator fallback when batching didn't handle them.
  if ((tmdb || agg) && !rateLimited && maxDirect > 0) {
    const skipFailed = [...tracker.failedAt.entries()]
      .filter(([, at]) => Date.now() - at < HYDRATE_COOLDOWN_MS)
      .map(([id]) => id);
    const { rows } = await db.query<{ id: string }>(
      `select w.id from work w
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
         and not exists (select 1 from source_record ms where ms.provider = 'muse' and ms.value = w.muse_id)
         and not exists (
           select 1 from external_id e
           join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
           where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
         )
         ${batchSupported && !aggTmdbExhausted ? `and w.muse_id is null and not exists (select 1 from external_id ex where ex.work_id = w.id and ex.status = 'current' and ex.provider in ('tmdb', 'tvdb', 'imdb'))` : ''}
         and not (w.id = any ($1::uuid[]))
         and not exists (select 1 from work_hydrate_backoff b where b.work_id = w.id and b.retry_after > now())
       order by w.added_at desc, w.id
       limit $2`,
      [skipFailed, maxDirect],
    );
    for (const r of rows) {
      const outcome = await hydrateOneWork(db, tmdb, r.id, agg, { hasDirectTmdbKey, fetch: opts.fetch });
      if (outcome === 'ok') {
        directHydrated++;
        await clearHydrateFailures(db, [r.id]);
      } else if (outcome === 'rate-limited') {
        rateLimited = true;
        break;
      } else {
        tracker.failedAt.set(r.id, Date.now());
        await noteHydrateFailures(db, [r.id]);
      }
    }
  }

  const totalHydrated = reverified + cacheHydrated + liveHydrated + directHydrated;
  if (totalHydrated > 0) {
    publish('activity', { kind: 'artwork-hydrated', count: totalHydrated });
  }

  // Also queue sync-episodes for monitored (or on-disk) TV series that already have a MuseID, TVDB, or TMDB ID but zero units yet.
  // Unmonitored catalog shows hydrate seasons/episodes on demand when opened instead of burning thousands of season calls.
  await db.query(
    `insert into job (kind, payload, dedupe_key, priority)
     select distinct on (w.id) 'sync-episodes', jsonb_build_object('workId', w.id), 'sync-episodes:' || w.id, -11
     from work w
     where w.added_at is not null and w.status = 'active' and w.kind = 'series'
       and (
         w.muse_id is not null
         or exists (
           select 1 from external_id e
           where e.work_id = w.id and e.status = 'current'
             and ((e.provider = 'tvdb' and e.namespace = 'series') or (e.provider = 'tmdb' and e.namespace in ('tv', 'series')))
         )
       )
       and (w.monitored or exists (select 1 from file f where f.work_id = w.id))
       and not exists (select 1 from unit u where u.work_id = w.id and u.status = 'active')
       and not exists (select 1 from job j where j.dedupe_key = 'sync-episodes:' || w.id and j.status in ('queued', 'running'))
     order by w.id, w.added_at desc
     limit 50
     on conflict do nothing`,
  ).catch(() => undefined);

  const { rows: [rem] } = await db.query<{ n: number }>(
    `select count(*)::int as n from work w
     where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
       and not exists (select 1 from source_record ms where ms.provider = 'muse' and ms.value = w.muse_id)
       and not exists (
         select 1 from external_id e
         join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
         where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
       )`,
  );
  const remaining = rem?.n ?? 0;

  // Keep sweeping zero-quota cacheOnly hits even while live TMDB is cooling down so a 30k library
  // pulls every already-cached title immediately without stopping after the first 2,000-title pass.
  const madeCacheProgress = reverified + cacheHydrated + museLinked > 0;
  const needsContinue = opts.reschedule !== false && remaining > 0 && (madeCacheProgress || (!rateLimited && totalHydrated > 0));
  if (needsContinue && !opts.fromWorker) {
    await enqueue(db, 'backfill-metadata', {}, {
      dedupeKey: 'schedule:backfill-metadata',
      runAfter: new Date(Date.now() + 3000),
    });
  }

  return { reverified, cacheHydrated, museLinked, liveHydrated, directHydrated, remaining, rateLimited, needsContinue };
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

type TvdbEpisodeFull = TvdbEpisodeLike & {
  name?: string | null;
  aired?: string | null;
  overview?: string | null;
  runtime?: number | null;
  image?: string | null;
};

const syncEpisodesQueues = new Map<string, Promise<'tvdb' | 'tmdb' | 'none'>>();

/**
 * Creates/updates season and episode units for a TV series. Episodes gone upstream are marked orphaned, never deleted.
 * - Serialized per `workId` across worker and inline page hydration so concurrent syncs never race into duplicates.
 * - Runs unit writes atomically in a Postgres transaction so partial failures never leave incomplete seasons behind.
 * - Prefers TVDB (official aired order, falling back to default) when the series has a TVDB ID and a TVDB client
 *   (local TVDB key or aggregator) is available: up to 500 episodes + aired/DVD/absolute orderings in 1–2 calls (0 TMDB calls!).
 * - Falls back to TMDB reusing `source_record.payload.seasons` for ended/historical shows (re-checking active series
 *   or feed-triggered `force: true` syncs) and caching season payloads permanently for historical seasons.
 */
export function syncEpisodes(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  workId: string,
  opts: { tvdb?: TvdbMetadataClient; agg?: Aggregator; fetch?: typeof fetch; force?: boolean } = {},
): Promise<'tvdb' | 'tmdb' | 'none'> {
  const prev = syncEpisodesQueues.get(workId);
  const run = async () => syncEpisodesUnlocked(db, tmdb, workId, opts);
  const next = prev ? prev.catch(() => 'none' as const).then(run) : run();
  syncEpisodesQueues.set(workId, next);
  return next.finally(() => {
    if (syncEpisodesQueues.get(workId) === next) syncEpisodesQueues.delete(workId);
  });
}

async function syncEpisodesUnlocked(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  workId: string,
  opts: { tvdb?: TvdbMetadataClient; agg?: Aggregator; fetch?: typeof fetch; force?: boolean } = {},
): Promise<'tvdb' | 'tmdb' | 'none'> {
  const [{ rows: extRows }, { rows: [w] }] = await Promise.all([
    db.query<{ provider: string; namespace: string; value: string }>(
      `select provider, namespace, value from external_id where work_id = $1 and status = 'current' and provider in ('tmdb', 'tvdb')`,
      [workId],
    ),
    db.query<{ m: Record<string, boolean> | null; preset: MonitorPreset | null; ordering: string | null; muse_id: string | null }>(
      `select metadata->'importedMonitoring' as m, metadata->>'importedMonitorPreset' as preset, metadata->>'ordering' as ordering, muse_id from work where id = $1`,
      [workId],
    ),
  ]);

  const tmdbRow = extRows.find((r) => r.provider === 'tmdb' && (r.namespace === 'tv' || r.namespace === 'series'));
  let tvdbId = extRows.find((r) => r.provider === 'tvdb' && /^\d+$/.test(r.value))?.value;
  let savedTmdbPayload: {
    status?: string;
    in_production?: boolean;
    seasons?: TmdbSeason[];
    external_ids?: { tvdb_id?: number | null };
    muse?: { ids?: { tvdb?: number | null } };
  } | undefined;
  if (tmdbRow && /^\d+$/.test(tmdbRow.value)) {
    savedTmdbPayload = (await db.query<{ payload: typeof savedTmdbPayload }>(
      `select payload from source_record where provider = 'tmdb' and namespace in ('tv', 'series') and value = $1 limit 1`,
      [tmdbRow.value],
    ).catch(() => ({ rows: [] as { payload: typeof savedTmdbPayload }[] }))).rows[0]?.payload;
    if (!tvdbId) {
      const fromPayload = savedTmdbPayload?.external_ids?.tvdb_id ?? savedTmdbPayload?.muse?.ids?.tvdb;
      if (typeof fromPayload === 'number' && Number.isInteger(fromPayload) && fromPayload > 0) {
        tvdbId = String(fromPayload);
        await attachAliases(db, workId, [{ provider: 'tvdb', namespace: 'series', value: tvdbId }]).catch(() => undefined);
      }
    }
  }

  const monitoredSeason = (n: number) => w?.m?.[n] ?? n > 0;
  const runAtomicUnitSync = async (writeUnits: (tx: pg.ClientBase, seen: Set<string>) => Promise<void>) => {
    const tx = await db.connect();
    try {
      await tx.query('begin');
      const seen = new Set<string>();
      await writeUnits(tx, seen);
      await tx.query(`update unit set status = 'orphaned' where work_id = $1 and status = 'active' and not (id = any ($2::uuid[]))`, [workId, [...seen]]);
      await computeAbsolute(tx, workId);
      await tx.query('commit');
    } catch (err) {
      await tx.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      tx.release();
    }
    if (w?.preset) {
      if (w.preset === 'missing') {
        const { mapFileUnits } = await import('./scanner.ts');
        await mapFileUnits(db, workId);
      }
      await applyMonitorPreset(db, workId, w.preset);
      await db.query(`update work set metadata = metadata - 'importedMonitorPreset' where id = $1`, [workId]);
    }
  };

  // Path 0: Canonical MuseID units (/v1/muse/:museId/units) when the series carries a MuseID and uses aired/absolute ordering.
  // DVD-ordered shows fall through to Path 1 so TVDB's dedicated DVD order is fetched.
  if (w?.muse_id && w.ordering !== 'dvd' && opts.agg && typeof opts.agg.museUnits === 'function' && tvdbCooldownRemainingMs(db) === 0) {
    try {
      const museUnitsRes = await opts.agg.museUnits(w.muse_id, { hydrate: true, force: Boolean(opts.force) });
      const epUnits = (museUnitsRes?.units ?? []).filter((u) => u.kind === 'episode');
      if (epUnits.length > 0) {
        clearTvdbCooldown(db);
        const bySeason = new Map<number, typeof epUnits>();
        for (const u of epUnits) {
          const aired = (u.numbering?.aired ?? {}) as { season?: number; episode?: number };
          if (typeof aired.season !== 'number' || typeof aired.episode !== 'number') continue;
          const list = bySeason.get(aired.season) ?? [];
          list.push(u);
          bySeason.set(aired.season, list);
        }
        const seasonByNum = new Map(
          (museUnitsRes?.units ?? [])
            .filter((u) => u.kind === 'season')
            .map((u) => [((u.numbering?.aired as { season?: number } | undefined)?.season ?? -1), u]),
        );
        if (bySeason.size > 0) {
          await runAtomicUnitSync(async (tx, seen) => {
            for (const sNum of [...bySeason.keys()].sort((a, b) => a - b)) {
              const seasonMeta = seasonByNum.get(sNum);
              const seasonCanonical = (seasonMeta?.canonical ?? {}) as { posterPath?: string | null; poster?: string | null; overview?: string | null };
              const eps = bySeason.get(sNum)!.sort((a, b) =>
                (((a.numbering?.aired as { episode?: number } | undefined)?.episode ?? 0)
                  - ((b.numbering?.aired as { episode?: number } | undefined)?.episode ?? 0)));
              const firstAir = seasonMeta?.airDate ?? eps.map((x) => x.airDate).filter(Boolean).sort()[0] ?? null;
              const seasonUnit = await upsertUnit(
                tx,
                workId,
                null,
                'season',
                seasonMeta?.museId ?? `muse-season:${w.muse_id}:${sNum}`,
                {
                  title: seasonMeta?.title ?? (sNum === 0 ? 'Specials' : `Season ${sNum}`),
                  airDate: firstAir,
                  numbering: { aired: { season: sNum } },
                  monitored: monitoredSeason(sNum),
                  metadata: {
                    poster: seasonCanonical.posterPath ?? seasonCanonical.poster ?? null,
                    overview: seasonCanonical.overview ?? null,
                  },
                },
                'muse',
                seasonMeta?.museId,
              );
              seen.add(seasonUnit);
              for (const ep of eps) {
                const c = ep.canonical as { overview?: string; runtime?: number | null; stillPath?: string | null; ids?: { tvdb?: number | string | null } };
                const aired = ep.numbering.aired as { season: number; episode: number };
                const tvdbEpId = typeof c.ids?.tvdb === 'number' && Number.isInteger(c.ids.tvdb) && c.ids.tvdb > 0
                  ? String(c.ids.tvdb)
                  : typeof c.ids?.tvdb === 'string' && /^\d+$/.test(c.ids.tvdb)
                    ? c.ids.tvdb
                    : null;
                seen.add(await upsertUnit(
                  tx,
                  workId,
                  seasonUnit,
                  'episode',
                  tvdbEpId ?? ep.museId,
                  {
                    title: ep.title?.trim() || `Episode ${aired.episode}`,
                    airDate: ep.airDate,
                    numbering: ep.numbering,
                    monitored: monitoredSeason(aired.season),
                    metadata: {
                      overview: c.overview ?? '',
                      runtime: typeof c.runtime === 'number' ? c.runtime : null,
                      still: c.stillPath ?? null,
                    },
                  },
                  tvdbEpId ? 'tvdb' : 'muse',
                  ep.museId,
                ));
              }
            }
          });
          return 'tvdb';
        }
      }
    } catch (err) {
      const delay = transientRateLimitDelaySec(err, 'sync-episodes');
      if (delay !== null) {
        setTvdbCooldown(db, delay * 1000);
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { provider: 'tvdb' }); // Defer rather than stampeding TMDB!
      }
    }
  }

  // Path 1: TVDB-first (1 call per 500 episodes using `default` order; DVD fetched ONLY if show ordering is 'dvd').
  // Never fall back to TMDB on TVDB 429 rate-limit: record independent TVDB cooldown and defer cleanly!
  const tvdbClient = tvdbId ? (opts.tvdb ?? (await resolveTvdbClient(db, opts.agg, opts.fetch))) : undefined;
  if (tvdbId && tvdbClient) {
    const tvdbWait = tvdbCooldownRemainingMs(db);
    if (tvdbWait > 0) {
      throw Object.assign(
        new Error('TVDB metadata is cooling down; deferring TV episode sync'),
        { statusCode: 429, provider: 'tvdb', cooldownUntilMs: Date.now() + tvdbWait },
      );
    }
    try {
      const fetchTvdbPages = async (order: string): Promise<TvdbEpisodeFull[]> => {
        const out: TvdbEpisodeFull[] = [];
        for (let page = 0; ; page++) {
          const r = await tvdbClient.episodes(Number(tvdbId), order, page);
          out.push(...(r.episodes as TvdbEpisodeFull[]));
          if (!r.hasMore) return out;
          if (page >= 50) throw new Error(`TVDB ${order} episodes for series ${tvdbId} exceed 51 pages`);
        }
      };
      const filterValid = (eps: TvdbEpisodeFull[]) =>
        eps.filter((e) => typeof e.seasonNumber === 'number' && Number.isFinite(e.seasonNumber) && typeof e.number === 'number' && Number.isFinite(e.number));
      // Use TVDB's `default` aired order (1 call per 500 episodes) to avoid 2x official+default calls per show.
      const airedRaw = filterValid(await fetchTvdbPages('default'));
      if (airedRaw.length > 0) {
        clearTvdbCooldown(db);
        const wantDvd = w?.ordering === 'dvd';
        const dvdRaw = wantDvd ? await fetchTvdbPages('dvd').catch(() => []) : [];
        const orderings = episodeOrderings(airedRaw, dvdRaw);
        const bySeason = new Map<number, { ep: TvdbEpisodeFull; numbering: ReturnType<typeof episodeOrderings>[number]['numbering'] }[]>();
        for (let i = 0; i < airedRaw.length; i++) {
          const ep = airedRaw[i]!;
          const num = orderings[i]!.numbering;
          const list = bySeason.get(ep.seasonNumber) ?? [];
          list.push({ ep, numbering: num });
          bySeason.set(ep.seasonNumber, list);
        }
        const sortedSeasons = [...bySeason.keys()].sort((a, b) => a - b);
        await runAtomicUnitSync(async (tx, seen) => {
          for (const sNum of sortedSeasons) {
            const eps = bySeason.get(sNum)!.sort((a, b) => a.ep.number - b.ep.number);
            const firstAir = eps.map((x) => x.ep.aired).filter((d): d is string => Boolean(d)).sort()[0] ?? null;
            const seasonName = sNum === 0 ? 'Specials' : `Season ${sNum}`;
            const seasonUnit = await upsertUnit(
              tx,
              workId,
              null,
              'season',
              `tvdb-season:${tvdbId}:${sNum}`,
              {
                title: seasonName,
                airDate: firstAir,
                numbering: { aired: { season: sNum } },
                monitored: monitoredSeason(sNum),
                metadata: { poster: null, overview: null },
              },
              'tvdb',
            );
            seen.add(seasonUnit);
            for (const { ep, numbering } of eps) {
              const fullNumbering = {
                ...numbering,
                ...(numbering.absolute ? { absoluteFromTvdb: true } : {}),
              };
              const epKey = ep.id !== undefined ? String(ep.id) : `tvdb-ep:${tvdbId}:${ep.seasonNumber}:${ep.number}`;
              seen.add(await upsertUnit(
                tx,
                workId,
                seasonUnit,
                'episode',
                epKey,
                {
                  title: ep.name?.trim() || `Episode ${ep.number}`,
                  airDate: ep.aired || null,
                  numbering: fullNumbering,
                  monitored: monitoredSeason(ep.seasonNumber),
                  metadata: {
                    overview: ep.overview ?? '',
                    runtime: typeof ep.runtime === 'number' && Number.isFinite(ep.runtime) ? ep.runtime : null,
                    still: normalizeTvdbImage(ep.image),
                  },
                },
                'tvdb',
              ));
            }
          }
        });
        return 'tvdb';
      }
    } catch (err) {
      const tvdbRateDelay = transientRateLimitDelaySec(err, 'sync-episodes');
      if (tvdbRateDelay !== null) {
        setTvdbCooldown(db, tvdbRateDelay * 1000);
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { provider: 'tvdb' }); // Never stampede TMDB with 10+ season calls when TVDB is cooling down!
      }
      // Only fall back to TMDB when TVDB genuinely doesn't have this show (e.g., 404).
      if (!tmdb || !tmdbRow) throw err;
    }
  }

  // Path 2: TMDB fallback — reuse saved source_record.seasons for ended/historical shows (re-checking active series
  // or feed-triggered force syncs, falling back to saved seasons on error) & cache historical seasons forever in api_cache.
  if (!tmdb || !tmdbRow || !/^\d+$/.test(tmdbRow.value)) return 'none';
  const savedSeasons = Array.isArray(savedTmdbPayload?.seasons) && savedTmdbPayload.seasons.length > 0 ? savedTmdbPayload.seasons : null;
  const isHistoricalShow = Boolean(
    savedTmdbPayload && (
      savedTmdbPayload.status === 'Ended'
      || savedTmdbPayload.status === 'Canceled'
      || savedTmdbPayload.in_production === false
    ),
  );
  let show: { seasons: TmdbSeason[] };
  if (!opts.force && savedSeasons && isHistoricalShow) {
    show = { seasons: savedSeasons };
  } else {
    try {
      show = await cachedJson<{ seasons: TmdbSeason[] }>(
        db,
        `/tv/${tmdbRow.value}`,
        {},
        () => tmdb.get<{ seasons: TmdbSeason[] }>(`/tv/${tmdbRow.value}`),
        'tmdb',
        { forceRefresh: Boolean(opts.force) },
      );
    } catch (err) {
      if (savedSeasons) show = { seasons: savedSeasons };
      else throw err;
    }
  }
  const seasons = show.seasons ?? [];
  // Fetch up to 4 seasons in parallel so opening a multi-season show hydrates quickly; each season is cached in api_cache.
  const fetched: ({ s: TmdbSeason; season: TmdbSeason } | null)[] = new Array(seasons.length).fill(null);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, seasons.length) }, async () => {
      while (nextIdx < seasons.length) {
        const i = nextIdx++;
        const s = seasons[i]!;
        const season = await cachedJson<TmdbSeason>(
          db,
          `/tv/${tmdbRow.value}/season/${s.season_number}`,
          {},
          () => tmdb.get<TmdbSeason>(`/tv/${tmdbRow.value}/season/${s.season_number}`),
          'tmdb',
          { forceRefresh: Boolean(opts.force) },
        );
        fetched[i] = { s, season };
      }
    }),
  );
  await runAtomicUnitSync(async (tx, seen) => {
    for (const item of fetched) {
      if (!item) continue;
      const { s, season } = item;
      const seasonUnit = await upsertUnit(tx, workId, null, 'season', `tmdb-season:${tmdbRow.value}:${s.season_number}`, { title: s.name, airDate: s.air_date, numbering: { aired: { season: s.season_number } }, monitored: monitoredSeason(s.season_number), metadata: { poster: season.poster_path ?? s.poster_path ?? null, overview: season.overview || null } }, 'tmdb');
      seen.add(seasonUnit);
      for (const e of season.episodes ?? []) {
        seen.add(await upsertUnit(tx, workId, seasonUnit, 'episode', String(e.id), {
          title: e.name, airDate: e.air_date, numbering: { aired: { season: e.season_number, episode: e.episode_number } },
          monitored: monitoredSeason(e.season_number), metadata: { overview: e.overview, runtime: e.runtime ?? null, still: e.still_path ?? null },
        }, 'tmdb'));
      }
    }
  });
  return 'tmdb';
}

const episodeHydrateInFlight = new WeakMap<pg.Pool, Map<string, Promise<boolean>>>();
const episodeHydrateFailedAt = new WeakMap<pg.Pool, Map<string, number>>();

/**
 * On-demand season/episode hydration for a TV show page (`GET /api/works/:id`): when a series has 0 units
 * because `sync-episodes` is queued behind tens of thousands of jobs, syncs seasons/episodes (TVDB-first!)
 * and maps files immediately within a bounded inline budget (continuing in the background + notifying via SSE if longer).
 */
export async function hydrateSeriesEpisodes(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  workId: string,
  opts: { inlineBudgetMs?: number; agg?: Aggregator; fetch?: typeof fetch; tvdb?: TvdbMetadataClient; hasDirectTmdbKey?: boolean } = {},
): Promise<boolean> {
  const tvdbClient = opts.tvdb ?? (await resolveTvdbClient(db, opts.agg, opts.fetch));
  if (!tmdb && !tvdbClient) return false;
  const tracker = trackerFor(db);
  // If TMDB is cooling down and we have no TVDB client, bail out cleanly; with TVDB available we can still hydrate TV!
  const tmdbCoolingDown = Date.now() < tracker.rateLimitedUntil || (!opts.hasDirectTmdbKey && metadataCooldownRemainingMs(db) > 0);
  if (tmdbCoolingDown && !tvdbClient) return false;

  const { rows: [hasUnits] } = await db.query<{ ok: boolean }>(
    `select exists (select 1 from unit where work_id = $1 and status = 'active') as ok`,
    [workId],
  );
  if (hasUnits?.ok) return false;

  let failedMap = episodeHydrateFailedAt.get(db);
  if (!failedMap) { failedMap = new Map(); episodeHydrateFailedAt.set(db, failedMap); }
  const prevFail = failedMap.get(workId);
  if (prevFail && Date.now() - prevFail < 2 * 60_000) return false;

  let inflightMap = episodeHydrateInFlight.get(db);
  if (!inflightMap) { inflightMap = new Map(); episodeHydrateInFlight.set(db, inflightMap); }

  let inlineDone = false;
  let req = inflightMap.get(workId);
  if (!req) {
    req = (async () => {
      try {
        const source = await syncEpisodes(db, tmdbCoolingDown ? undefined : tmdb, workId, { tvdb: tvdbClient, agg: opts.agg, fetch: opts.fetch });
        if (source === 'none') return false;
        const { mapFileUnits } = await import('./scanner.ts');
        await mapFileUnits(db, workId);
        await db.query(
          `update job set status = 'done', finished_at = now(), error = null where dedupe_key = $1 and status in ('queued', 'failed')`,
          [`sync-episodes:${workId}`],
        ).catch(() => undefined);
        failedMap.delete(workId);
        if (inlineDone) publish('activity', { kind: 'episodes-hydrated', workId });
        return true;
      } catch (err) {
        const delay = transientRateLimitDelaySec(err, 'sync-episodes');
        if (delay !== null) {
          if (isTvdbRateLimitError(err)) {
            setTvdbCooldown(db, delay * 1000);
          } else {
            tracker.rateLimitedUntil = Math.max(tracker.rateLimitedUntil, Date.now() + Math.min(delay, 60) * 1000);
            setMetadataCooldown(db, delay * 1000);
          }
        } else {
          failedMap.set(workId, Date.now());
        }
        return false;
      } finally {
        inflightMap.delete(workId);
      }
    })();
    inflightMap.set(workId, req);
  }

  const budget = opts.inlineBudgetMs ?? 2500;
  const res = budget > 0
    ? await Promise.race([
        req,
        new Promise<null>((r) => setTimeout(() => r(null), budget).unref()),
      ])
    : null;
  inlineDone = true;
  return res === true;
}

/** Absolute numbers (anime) from aired order: specials excluded, counting across seasons. TVDB's own numbers replace these when available. */
async function computeAbsolute(db: Db, workId: string) {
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

const normEpisodeTitle = (s: string | null | undefined) =>
  (s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const airDatesClose = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (!a || !b) return false;
  const ta = Date.parse(a.slice(0, 10));
  const tb = Date.parse(b.slice(0, 10));
  return Number.isFinite(ta) && Number.isFinite(tb) && Math.abs(ta - tb) <= 86_400_000;
};

async function upsertUnit(
  db: Db,
  workId: string,
  parentId: string | null,
  kind: 'season' | 'episode',
  providerKey: string,
  u: { title: string; airDate: string | null; numbering: Record<string, unknown>; monitored: boolean; metadata?: Record<string, unknown> },
  provider: 'muse' | 'tmdb' | 'tvdb' = 'tmdb',
  unitMuseId?: string | null,
): Promise<string> {
  const ns = kind === 'season' ? 'season' : 'episode';
  const airDate = typeof u.airDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(u.airDate.trim()) ? u.airDate.trim() : null;
  let id: string | undefined;
  if (unitMuseId) {
    const byMuse = await db.query<{ id: string }>(
      `select id from unit where work_id = $1 and muse_id = $2 limit 1`,
      [workId, unitMuseId],
    );
    id = byMuse.rows[0]?.id;
    if (!id) {
      const byMuseExt = await db.query<{ unit_id: string }>(
        `select unit_id from external_id where provider = 'muse' and namespace = $1 and value = $2 and unit_id is not null limit 1`,
        [ns, unitMuseId],
      );
      id = byMuseExt.rows[0]?.unit_id;
    }
  }
  const canWriteProviderKey = provider !== 'tvdb' || /^\d+$/.test(providerKey) || providerKey.startsWith('tvdb-');
  if (!id && canWriteProviderKey) {
    const existing = await db.query<{ unit_id: string }>(
      `select unit_id from external_id where provider = $1 and namespace = $2 and value = $3`,
      [provider, ns, providerKey],
    );
    id = existing.rows[0]?.unit_id;
  }
  if (!id) {
    const aired = u.numbering?.aired as { season?: number; episode?: number } | undefined;
    if (kind === 'season' && typeof aired?.season === 'number') {
      const byNum = await db.query<{ id: string }>(
        `select id from unit where work_id = $1 and kind = 'season' and (numbering->'aired'->>'season')::int = $2 limit 1`,
        [workId, aired.season],
      );
      id = byNum.rows[0]?.id;
    } else if (kind === 'episode' && typeof aired?.season === 'number' && typeof aired?.episode === 'number') {
      // For cross-provider matching, require corroboration (matching normalized title or air date within 1 day)
      // when an existing episode unit belongs to a different provider so mismatched orderings don't hijack file links.
      const byNum = await db.query<{ id: string; title: string | null; air_date: string | null; has_other_provider: boolean }>(
        `select u.id, u.title, u.air_date,
                exists (select 1 from external_id e where e.unit_id = u.id and e.provider <> $4) as has_other_provider
         from unit u
         where u.work_id = $1 and u.kind = 'episode'
           and (u.numbering->'aired'->>'season')::int = $2
           and (u.numbering->'aired'->>'episode')::int = $3
         limit 1`,
        [workId, aired.season, aired.episode, provider],
      );
      const cand = byNum.rows[0];
      if (cand) {
        const corroborated = !cand.has_other_provider
          || (Boolean(normEpisodeTitle(cand.title)) && normEpisodeTitle(cand.title) === normEpisodeTitle(u.title))
          || airDatesClose(cand.air_date, airDate);
        if (corroborated) id = cand.id;
      }
    }
  }
  const writeExtIds = async (unitId: string) => {
    if (canWriteProviderKey && (provider !== 'muse' || providerKey !== unitMuseId)) {
      await db.query(
        `insert into external_id (provider, namespace, value, unit_id) values ($1, $2, $3, $4) on conflict do nothing`,
        [provider, ns, providerKey, unitId],
      );
    }
    if (unitMuseId) {
      await db.query(
        `insert into external_id (provider, namespace, value, unit_id) values ('muse', $1, $2, $3) on conflict do nothing`,
        [ns, unitMuseId, unitId],
      );
    }
  };
  if (id) {
    // Merge non-null metadata fields so a TVDB refresh never clobbers a previously saved TMDB poster/still (and vice versa),
    // and update parent_id when an episode moves to a different season.
    const cleanMeta = Object.fromEntries(Object.entries(u.metadata ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ''));
    await db.query(
      `update unit set parent_id = coalesce($6, parent_id), muse_id = coalesce($7, muse_id), title = $2, air_date = coalesce($3, air_date),
              numbering = numbering || $4::jsonb, metadata = coalesce(metadata, '{}'::jsonb) || $5::jsonb,
              status = 'active', updated_at = now()
       where id = $1`,
      [id, u.title, airDate, u.numbering, cleanMeta, parentId, unitMuseId ?? null],
    );
    await writeExtIds(id);
    return id;
  }
  const ins = await db.query<{ id: string }>(
    `insert into unit (work_id, parent_id, muse_id, kind, title, air_date, numbering, monitored, metadata) values ($1, $2, $9, $3, $4, $5, $6, $7, $8) returning id`,
    [workId, parentId, kind, u.title, airDate, u.numbering, u.monitored, u.metadata ?? {}, unitMuseId ?? null],
  );
  await writeExtIds(ins.rows[0]!.id);
  return ins.rows[0]!.id;
}
