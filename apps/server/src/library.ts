import { detectRedirect, type Tmdb } from '@muse/metadata';
import type pg from 'pg';

export type TmdbType = 'movie' | 'tv';

export type LibraryEntry = {
  id: string;
  type: TmdbType;
  tmdbId: number;
  title: string;
  year: number | null;
  monitored: boolean;
  addedAt: string;
  // ponytail: 'available' arrives with the file scanner / Plex sync; until then everything added is wanted.
  status: 'wanted' | 'available';
  overview: string | null;
  posterPath: string | null;
  backdropPath: string | null;
};

const KIND = { movie: 'movie', tv: 'series' } as const;

const SELECT = `
  select w.id, w.kind, w.title, w.year, w.monitored, w.added_at, e.namespace, e.value,
         s.payload->>'overview' as overview, s.payload->>'poster_path' as poster_path, s.payload->>'backdrop_path' as backdrop_path
  from work w
  join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
  left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
  where w.added_at is not null`;

type Row = {
  id: string; kind: string; title: string; year: number | null; monitored: boolean; added_at: Date; namespace: TmdbType; value: string;
  overview: string | null; poster_path: string | null; backdrop_path: string | null;
};

const toEntry = (r: Row): LibraryEntry => ({
  id: r.id,
  type: r.namespace,
  tmdbId: Number(r.value),
  title: r.title,
  year: r.year,
  monitored: r.monitored,
  addedAt: r.added_at.toISOString(),
  status: 'wanted',
  overview: r.overview,
  posterPath: r.poster_path,
  backdropPath: r.backdrop_path,
});

export async function listLibrary(db: pg.Pool): Promise<LibraryEntry[]> {
  return (await db.query<Row>(`${SELECT} order by w.added_at desc`)).rows.map(toEntry);
}

async function entryById(db: pg.ClientBase | pg.Pool, id: string): Promise<LibraryEntry | undefined> {
  const r = (await db.query<Row>(`${SELECT} and w.id = $1`, [id])).rows[0];
  return r && toEntry(r);
}

async function workForAlias(db: pg.ClientBase | pg.Pool, type: TmdbType, tmdbId: number): Promise<string | undefined> {
  const r = await db.query<{ work_id: string }>(
    `select work_id from external_id where provider = 'tmdb' and namespace = $1 and value = $2 and work_id is not null`,
    [type, String(tmdbId)],
  );
  return r.rows[0]?.work_id;
}

async function markAdded(db: pg.ClientBase | pg.Pool, workId: string) {
  await db.query(`update work set added_at = coalesce(added_at, now()), monitored = true, updated_at = now() where id = $1`, [workId]);
}

type TmdbDetails = {
  id: number;
  title?: string;
  name?: string;
  release_date?: string;
  first_air_date?: string;
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
};

/** Adds a TMDB title to the library. Idempotent: an existing alias (current or redirected) resolves to the same work. */
export async function addToLibrary(db: pg.Pool, tmdb: Tmdb, type: TmdbType, tmdbId: number): Promise<LibraryEntry> {
  const known = await workForAlias(db, type, tmdbId);
  if (known) {
    await markAdded(db, known);
    return (await entryById(db, known))!;
  }

  const details = (type === 'movie' ? await tmdb.movie(tmdbId) : await tmdb.tv(tmdbId)) as TmdbDetails;
  const redirectedTo = detectRedirect(tmdbId, details);
  const client = await db.connect();
  try {
    await client.query('begin');
    // TMDB merged this ID into one we may already hold.
    let workId = redirectedTo ? await workForAlias(client, type, redirectedTo) : undefined;
    if (!workId) {
      const date = details.release_date || details.first_air_date;
      const ins = await client.query<{ id: string }>(
        `insert into work (kind, title, year) values ($1, $2, $3) returning id`,
        [KIND[type], details.title ?? details.name ?? 'Untitled', date ? Number(date.slice(0, 4)) : null],
      );
      workId = ins.rows[0]!.id;
      const aliases: [string, string, string][] = [['tmdb', type, String(details.id)]];
      if (details.external_ids?.imdb_id) aliases.push(['imdb', type === 'movie' ? 'movie' : 'series', details.external_ids.imdb_id]);
      if (details.external_ids?.tvdb_id) aliases.push(['tvdb', type === 'movie' ? 'movie' : 'series', String(details.external_ids.tvdb_id)]);
      for (const [provider, namespace, value] of aliases) {
        // ponytail: an alias already owned by another work is a duplicate signal; flagging it comes with the Needs-attention backend.
        await client.query(
          `insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4) on conflict do nothing`,
          [provider, namespace, value, workId],
        );
      }
    }
    if (redirectedTo) {
      await client.query(
        `insert into external_id (provider, namespace, value, work_id, status, redirect_to) values ('tmdb', $1, $2, $3, 'redirected', $4) on conflict do nothing`,
        [type, String(tmdbId), workId, String(redirectedTo)],
      );
    }
    await client.query(
      `insert into source_record (provider, namespace, value, payload) values ('tmdb', $1, $2, $3)
       on conflict (provider, namespace, value) do update set payload = excluded.payload, fetched_at = now()`,
      [type, String(details.id), details],
    );
    await markAdded(client, workId);
    await client.query('commit');
    return (await entryById(db, workId))!;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

/** Removes from the library but keeps the work and its aliases, so re-adding is instant and history survives. Files are never touched. */
export async function removeFromLibrary(db: pg.Pool, id: string): Promise<boolean> {
  const r = await db.query(`update work set added_at = null, monitored = false, updated_at = now() where id = $1 and added_at is not null`, [id]);
  return r.rowCount === 1;
}
