// Optional Kodi / Jellyfin / Emby .nfo sidecar XML generator and safe atomic writer.
// Emits canonical MuseID (<uniqueid type="muse" default="true"> + <museid>) alongside TMDB/TVDB/IMDb/MusicBrainz IDs.
import { rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type pg from 'pg';

const esc = (raw: string): string =>
  raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const tag = (name: string, value: string | number | null | undefined): string => {
  if (value === null || value === undefined) return '';
  const s = String(value).trim();
  if (!s) return '';
  return `  <${name}>${esc(s)}</${name}>`;
};

const uniqueIdsBlock = (ids: { type: string; value?: string | number | null }[]): string[] => {
  const present = ids.filter((x): x is { type: string; value: string | number } => x.value !== null && x.value !== undefined && String(x.value).trim() !== '');
  return present.map((x, idx) =>
    `  <uniqueid type="${esc(x.type)}"${idx === 0 ? ' default="true"' : ''}>${esc(String(x.value).trim())}</uniqueid>`,
  );
};

export type MovieNfoInput = {
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  premiered?: string | null;
  overview?: string | null;
  runtime?: number | null;
  certification?: string | null;
  rating?: number | null;
  genres?: string[];
  museId?: string | null;
  tmdbId?: string | number | null;
  imdbId?: string | null;
};

export function buildMovieNfo(d: MovieNfoInput): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<movie>',
    tag('title', d.title),
    tag('originaltitle', d.originalTitle),
    tag('year', d.year),
    tag('premiered', d.premiered),
    tag('plot', d.overview),
    tag('runtime', d.runtime),
    tag('mpaa', d.certification),
    tag('rating', d.rating),
    ...(d.genres ?? []).map((g) => tag('genre', g)),
    ...uniqueIdsBlock([
      { type: 'muse', value: d.museId },
      { type: 'tmdb', value: d.tmdbId },
      { type: 'imdb', value: d.imdbId },
    ]),
    tag('museid', d.museId),
    tag('tmdbid', d.tmdbId),
    tag('imdbid', d.imdbId),
    tag('id', d.imdbId ?? d.tmdbId),
    '</movie>',
  ].filter(Boolean);
  return `${lines.join('\n')}\n`;
}

export type ShowNfoInput = {
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  premiered?: string | null;
  overview?: string | null;
  status?: string | null;
  certification?: string | null;
  rating?: number | null;
  genres?: string[];
  museId?: string | null;
  tvdbId?: string | number | null;
  tmdbId?: string | number | null;
  imdbId?: string | null;
};

export function buildShowNfo(d: ShowNfoInput): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<tvshow>',
    tag('title', d.title),
    tag('originaltitle', d.originalTitle),
    tag('year', d.year),
    tag('premiered', d.premiered),
    tag('plot', d.overview),
    tag('status', d.status),
    tag('mpaa', d.certification),
    tag('rating', d.rating),
    ...(d.genres ?? []).map((g) => tag('genre', g)),
    ...uniqueIdsBlock([
      { type: 'muse', value: d.museId },
      { type: 'tvdb', value: d.tvdbId },
      { type: 'tmdb', value: d.tmdbId },
      { type: 'imdb', value: d.imdbId },
    ]),
    tag('museid', d.museId),
    tag('tvdbid', d.tvdbId),
    tag('tmdbid', d.tmdbId),
    tag('imdbid', d.imdbId),
    tag('id', d.tvdbId ?? d.tmdbId),
    '</tvshow>',
  ].filter(Boolean);
  return `${lines.join('\n')}\n`;
}

export type EpisodeNfoInput = {
  title: string;
  season: number;
  episode: number;
  aired?: string | null;
  overview?: string | null;
  runtime?: number | null;
  museId?: string | null;
  tvdbId?: string | number | null;
  tmdbId?: string | number | null;
};

export function buildEpisodeNfo(d: EpisodeNfoInput): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<episodedetails>',
    tag('title', d.title),
    tag('season', d.season),
    tag('episode', d.episode),
    tag('aired', d.aired),
    tag('plot', d.overview),
    tag('runtime', d.runtime),
    ...uniqueIdsBlock([
      { type: 'muse', value: d.museId },
      { type: 'tvdb', value: d.tvdbId },
      { type: 'tmdb', value: d.tmdbId },
    ]),
    tag('museid', d.museId),
    tag('tvdbid', d.tvdbId),
    tag('tmdbid', d.tmdbId),
    '</episodedetails>',
  ].filter(Boolean);
  return `${lines.join('\n')}\n`;
}

export type ArtistNfoInput = {
  name: string;
  sortName?: string | null;
  overview?: string | null;
  genres?: string[];
  museId?: string | null;
  musicbrainzArtistId?: string | null;
};

export function buildArtistNfo(d: ArtistNfoInput): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<artist>',
    tag('name', d.name),
    tag('sortname', d.sortName),
    tag('biography', d.overview),
    ...(d.genres ?? []).map((g) => tag('genre', g)),
    ...uniqueIdsBlock([
      { type: 'muse', value: d.museId },
      { type: 'musicbrainzartist', value: d.musicbrainzArtistId },
    ]),
    tag('museid', d.museId),
    tag('musicbrainzartistid', d.musicbrainzArtistId),
    '</artist>',
  ].filter(Boolean);
  return `${lines.join('\n')}\n`;
}

export type AlbumNfoInput = {
  title: string;
  artist?: string | null;
  year?: number | null;
  releaseDate?: string | null;
  overview?: string | null;
  genres?: string[];
  museId?: string | null;
  musicbrainzReleaseGroupId?: string | null;
  musicbrainzArtistId?: string | null;
};

export function buildAlbumNfo(d: AlbumNfoInput): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<album>',
    tag('title', d.title),
    tag('artist', d.artist),
    tag('year', d.year),
    tag('releasedate', d.releaseDate),
    tag('review', d.overview),
    ...(d.genres ?? []).map((g) => tag('genre', g)),
    ...uniqueIdsBlock([
      { type: 'muse', value: d.museId },
      { type: 'musicbrainzreleasegroup', value: d.musicbrainzReleaseGroupId },
    ]),
    tag('museid', d.museId),
    tag('musicbrainzreleasegroupid', d.musicbrainzReleaseGroupId),
    tag('musicbrainzalbumartistid', d.musicbrainzArtistId),
    '</album>',
  ].filter(Boolean);
  return `${lines.join('\n')}\n`;
}

async function isExistingDir(dir: string): Promise<boolean> {
  const st = await stat(dir).catch(() => undefined);
  return Boolean(st?.isDirectory());
}

/** Writes an `.nfo` file atomically into an existing directory; refuses non-`.nfo` targets or missing directories. */
export async function writeNfoAtomic(filePath: string, xml: string): Promise<boolean> {
  if (extname(filePath).toLowerCase() !== '.nfo') {
    throw new Error(`Refusing to write non-NFO path: ${filePath}`);
  }
  const dir = dirname(filePath);
  if (!(await isExistingDir(dir))) return false;
  const existing = await stat(filePath).catch(() => undefined);
  if (existing && !existing.isFile()) return false;
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, xml, 'utf8');
    await rename(tmp, filePath);
    return true;
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export type WriteNfoResult = {
  workId: string;
  kind: string;
  written: string[];
  skipped: string[];
};

/** Writes Kodi/Jellyfin `.nfo` sidecar(s) for a work (movie.nfo, tvshow.nfo + episode .nfos, artist.nfo, or album.nfo). */
export async function writeWorkNfoSidecars(db: pg.Pool, workId: string): Promise<WriteNfoResult> {
  const { rows: [w] } = await db.query<{
    id: string;
    muse_id: string | null;
    kind: string;
    title: string;
    year: number | null;
    path: string | null;
    genres: string[] | null;
    metadata: Record<string, unknown> | null;
  }>(`select id, muse_id, kind, title, year, path, genres, metadata from work where id = $1`, [workId]);
  if (!w) throw Object.assign(new Error('Work not found'), { statusCode: 404 });

  const [{ rows: extRows }, { rows: files }] = await Promise.all([
    db.query<{ provider: string; namespace: string; value: string }>(
      `select provider, namespace, value from external_id where work_id = $1 and status = 'current'`,
      [workId],
    ),
    db.query<{ path: string; unit_ids: string[] | null }>(
      `select path, unit_ids from file where work_id = $1 order by path`,
      [workId],
    ),
  ]);

  const idOf = (provider: string, namespace?: string) =>
    extRows.find((r) => r.provider === provider && (!namespace || r.namespace === namespace))?.value ?? null;

  const museId = w.muse_id ?? idOf('muse');
  const tmdbId = idOf('tmdb');
  const tvdbId = idOf('tvdb');
  const imdbId = idOf('imdb');
  const meta = w.metadata ?? {};

  const { rows: [sr] } = await db.query<{ payload: Record<string, unknown> }>(
    `select payload from source_record
     where (provider = 'tmdb' and value = $1) or (provider = 'muse' and value = $2)
     order by case when provider = 'tmdb' then 0 else 1 end
     limit 1`,
    [tmdbId ?? '', museId ?? ''],
  ).catch(() => ({ rows: [] as { payload: Record<string, unknown> }[] }));
  const payload = sr?.payload ?? {};

  const written: string[] = [];
  const skipped: string[] = [];
  const targetDir = w.path || (files[0]?.path ? dirname(files[0].path) : null);

  if (w.kind === 'movie') {
    if (!targetDir) return { workId, kind: w.kind, written, skipped: ['no-path'] };
    const xml = buildMovieNfo({
      title: w.title,
      originalTitle: (payload.original_title as string | undefined) ?? (payload.originalTitle as string | undefined) ?? null,
      year: w.year,
      premiered: (payload.release_date as string | undefined) ?? (payload.releaseDate as string | undefined) ?? null,
      overview: (payload.overview as string | undefined) ?? (meta.overview as string | undefined) ?? null,
      runtime: typeof payload.runtime === 'number' ? payload.runtime : typeof meta.runtime === 'number' ? meta.runtime : null,
      certification: (meta.certification as string | undefined) ?? null,
      rating: typeof payload.vote_average === 'number' ? payload.vote_average : typeof meta.vote_average === 'number' ? meta.vote_average : null,
      genres: w.genres ?? [],
      museId,
      tmdbId,
      imdbId,
    });
    const outPath = join(targetDir, 'movie.nfo');
    if (await writeNfoAtomic(outPath, xml)) written.push(outPath);
    else skipped.push(outPath);
    return { workId, kind: w.kind, written, skipped };
  }

  if (w.kind === 'series') {
    if (targetDir) {
      const xml = buildShowNfo({
        title: w.title,
        originalTitle: (payload.original_name as string | undefined) ?? (payload.originalTitle as string | undefined) ?? null,
        year: w.year,
        premiered: (payload.first_air_date as string | undefined) ?? (payload.firstAirDate as string | undefined) ?? null,
        overview: (payload.overview as string | undefined) ?? (meta.overview as string | undefined) ?? null,
        status: (payload.status as string | undefined) ?? (meta.status as string | undefined) ?? null,
        certification: (meta.certification as string | undefined) ?? null,
        rating: typeof payload.vote_average === 'number' ? payload.vote_average : typeof meta.vote_average === 'number' ? meta.vote_average : null,
        genres: w.genres ?? [],
        museId,
        tvdbId,
        tmdbId,
        imdbId,
      });
      const showNfo = join(targetDir, 'tvshow.nfo');
      if (await writeNfoAtomic(showNfo, xml)) written.push(showNfo);
      else skipped.push(showNfo);
    }

    const { rows: epUnits } = await db.query<{
      id: string;
      muse_id: string | null;
      title: string | null;
      air_date: string | null;
      numbering: { aired?: { season?: number; episode?: number } } | null;
      metadata: { overview?: string; runtime?: number | null } | null;
      tvdb_id: string | null;
      tmdb_id: string | null;
    }>(
      `select u.id, u.muse_id, u.title, u.air_date::text as air_date, u.numbering, u.metadata,
              (select e.value from external_id e where e.unit_id = u.id and e.provider = 'tvdb' and e.value ~ '^[0-9]+$' limit 1) as tvdb_id,
              (select e.value from external_id e where e.unit_id = u.id and e.provider = 'tmdb' and e.value ~ '^[0-9]+$' limit 1) as tmdb_id
       from unit u
       where u.work_id = $1 and u.kind = 'episode' and u.status = 'active'`,
      [workId],
    );
    const epById = new Map(epUnits.map((u) => [u.id, u]));

    for (const f of files) {
      const epId = (f.unit_ids ?? []).find((uid) => epById.has(uid));
      const ep = epId ? epById.get(epId) : undefined;
      if (!ep) continue;
      const aired = ep.numbering?.aired;
      if (typeof aired?.season !== 'number' || typeof aired?.episode !== 'number') continue;
      const fileStat = await stat(f.path).catch(() => undefined);
      if (!fileStat?.isFile()) {
        skipped.push(f.path);
        continue;
      }
      const stem = basename(f.path, extname(f.path));
      const epNfo = join(dirname(f.path), `${stem}.nfo`);
      const xml = buildEpisodeNfo({
        title: ep.title ?? `Episode ${aired.episode}`,
        season: aired.season,
        episode: aired.episode,
        aired: ep.air_date?.slice(0, 10) ?? null,
        overview: ep.metadata?.overview ?? null,
        runtime: typeof ep.metadata?.runtime === 'number' ? ep.metadata.runtime : null,
        museId: ep.muse_id,
        tvdbId: ep.tvdb_id,
        tmdbId: ep.tmdb_id,
      });
      if (await writeNfoAtomic(epNfo, xml)) written.push(epNfo);
      else skipped.push(epNfo);
    }
    return { workId, kind: w.kind, written, skipped };
  }

  if (w.kind === 'artist') {
    if (!targetDir) return { workId, kind: w.kind, written, skipped: ['no-path'] };
    const xml = buildArtistNfo({
      name: w.title,
      sortName: (meta.sortName as string | undefined) ?? null,
      overview: (meta.overview as string | undefined) ?? null,
      genres: w.genres?.length ? w.genres : ((meta.genres as string[] | undefined) ?? []),
      museId,
      musicbrainzArtistId: idOf('musicbrainz', 'artist'),
    });
    const outPath = join(targetDir, 'artist.nfo');
    if (await writeNfoAtomic(outPath, xml)) written.push(outPath);
    else skipped.push(outPath);
    return { workId, kind: w.kind, written, skipped };
  }

  if (w.kind === 'album') {
    if (!targetDir) return { workId, kind: w.kind, written, skipped: ['no-path'] };
    const parentArtistId = typeof meta.parentWorkId === 'string' ? meta.parentWorkId : null;
    const artistMbid = parentArtistId
      ? (await db.query<{ value: string }>(
          `select value from external_id where work_id = $1 and provider = 'musicbrainz' and namespace = 'artist' and status = 'current' limit 1`,
          [parentArtistId],
        ).catch(() => ({ rows: [] as { value: string }[] }))).rows[0]?.value ?? null
      : null;
    const xml = buildAlbumNfo({
      title: w.title,
      artist: (meta.artistName as string | undefined) ?? null,
      year: w.year,
      releaseDate: (meta.releaseDate as string | undefined) ?? null,
      overview: (meta.overview as string | undefined) ?? null,
      genres: w.genres?.length ? w.genres : ((meta.genres as string[] | undefined) ?? []),
      museId,
      musicbrainzReleaseGroupId: idOf('musicbrainz', 'release_group'),
      musicbrainzArtistId: artistMbid,
    });
    const outPath = join(targetDir, 'album.nfo');
    if (await writeNfoAtomic(outPath, xml)) written.push(outPath);
    else skipped.push(outPath);
    return { workId, kind: w.kind, written, skipped };
  }

  return { workId, kind: w.kind, written, skipped: ['unsupported-kind'] };
}

/** Exports `.nfo` sidecars across active library works that have an existing path or files on disk. */
export async function exportLibraryNfoSidecars(
  db: pg.Pool,
  opts: { kind?: 'movie' | 'series' | 'artist' | 'album'; limit?: number } = {},
): Promise<{ works: number; filesWritten: number; skipped: number }> {
  const limit = Math.max(1, Math.min(opts.limit ?? 5000, 25_000));
  const { rows } = await db.query<{ id: string }>(
    `select w.id from work w
     where w.added_at is not null and w.status = 'active'
       and w.kind in ('movie', 'series', 'artist', 'album')
       and ($1::text is null or w.kind = $1)
       and (w.path is not null or exists (select 1 from file f where f.work_id = w.id))
     order by w.added_at desc
     limit $2`,
    [opts.kind ?? null, limit],
  );
  let filesWritten = 0;
  let skipped = 0;
  for (const r of rows) {
    const res = await writeWorkNfoSidecars(db, r.id).catch(() => ({ written: [] as string[], skipped: ['error'] }));
    filesWritten += res.written.length;
    skipped += res.skipped.length;
  }
  return { works: rows.length, filesWritten, skipped };
}
