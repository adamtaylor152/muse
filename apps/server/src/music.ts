import { execFile } from 'node:child_process';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { AcoustId, MusicBrainz, type AcoustIdMatch, type Fetch } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { enqueue, logActivity } from './jobs.ts';
import { upsertWork } from './library.ts';

const COVER = (rg: string) => `https://coverartarchive.org/release-group/${rg}/front-500`;
const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

export const musicBrainz = (f?: Fetch) => new MusicBrainz({ userAgent: 'MUSE/0.1 ( https://github.com/muse-media )', fetch: f, minIntervalMs: f ? 0 : 1000 });

export type MonitorAlbums = 'all' | 'future' | 'none';

/** Adds an artist from MusicBrainz with its studio albums and EPs as album works. */
export async function addArtist(db: pg.Pool, mb: MusicBrainz, mbid: string, monitor: MonitorAlbums = 'all', rootFolderId?: string | null) {
  const artist = await mb.artist(mbid);
  const { id: artistId } = await upsertWork(db, { kind: 'artist', title: artist.name, aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: artist.mbid }], rootFolderId: rootFolderId ?? null });
  await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [artistId, { sortName: artist.sortName, disambiguation: artist.disambiguation, country: artist.country, monitorAlbums: monitor }]);
  await syncAlbums(db, mb, artistId);
  await logActivity(db, { kind: 'added', workId: artistId, message: `Added ${artist.name} to the library` });
  return artistId;
}

/** Creates or updates album works for an artist's discography (official albums and EPs; no live/compilation by default). */
export async function syncAlbums(db: pg.Pool, mb: MusicBrainz, artistId: string) {
  const { rows: [a] } = await db.query<{ title: string; mbid: string; monitor: MonitorAlbums | null }>(
    `select w.title, e.value as mbid, w.metadata->>'monitorAlbums' as monitor from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current' where w.id = $1`, [artistId],
  );
  if (!a) return 0;
  const today = new Date().toISOString().slice(0, 10);
  let n = 0;
  for (const rg of await mb.releaseGroups(a.mbid, { types: ['album', 'ep'] })) {
    if (rg.secondaryTypes.some((t) => ['Live', 'Compilation', 'Remix', 'DJ-mix', 'Demo', 'Soundtrack'].includes(t))) continue;
    const year = rg.firstReleaseDate ? Number(rg.firstReleaseDate.slice(0, 4)) : null;
    const monitored = a.monitor === 'none' ? false : a.monitor === 'future' ? !rg.firstReleaseDate || rg.firstReleaseDate > today : true;
    const { id, created } = await upsertWork(db, { kind: 'album', title: rg.title, year, aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: rg.mbid }], monitored });
    await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [id, { parentWorkId: artistId, artistName: a.title, poster_path: COVER(rg.mbid), releaseDate: rg.firstReleaseDate, primaryType: rg.primaryType }]);
    if (created && monitored) await enqueue(db, 'sync-album-tracks', { workId: id }, { dedupeKey: `sync-album-tracks:${id}` });
    n++;
  }
  return n;
}

/** Track list from the most common edition (official, most tracks win ties). Tracks are units; files map to them by track number. */
export async function syncAlbumTracks(db: pg.Pool, mb: MusicBrainz, albumId: string) {
  const { rows: [rg] } = await db.query<{ value: string }>(`select value from external_id where work_id = $1 and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current'`, [albumId]);
  if (!rg) return;
  const editions = (await mb.releases(rg.value)).filter((e) => e.status === 'Official' || !e.status);
  const pick = editions.sort((x, y) => (x.date ?? '9999').localeCompare(y.date ?? '9999'))[0];
  if (!pick) return;
  await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [albumId, { edition: { mbid: pick.mbid, title: pick.title, date: pick.date, country: pick.country } }]);
  for (const medium of pick.media) {
    for (const t of medium.tracks) {
      const known = await db.query<{ unit_id: string }>(`select unit_id from external_id where provider = 'musicbrainz' and namespace = 'track' and value = $1`, [t.mbid]);
      if (known.rows[0]) continue;
      const { rows: [u] } = await db.query<{ id: string }>(
        `insert into unit (work_id, kind, title, numbering, metadata) values ($1, 'track', $2, $3, $4) returning id`,
        [albumId, t.title, { disc: medium.position, track: t.position }, { lengthMs: t.lengthMs, recordingMbid: t.recordingMbid }],
      );
      await db.query(`insert into external_id (provider, namespace, value, unit_id) values ('musicbrainz', 'track', $1, $2) on conflict do nothing`, [t.mbid, u!.id]);
    }
  }
  await mapMusicFiles(db, albumId);
}

/** Audio fingerprint lookup for one file: chromaprint's fpcalc, then AcoustID. */
export type Fingerprinter = (path: string) => Promise<AcoustIdMatch[]>;

/** Needs ACOUSTID_KEY and fpcalc (on PATH or at FPCALC). Without either, music matching uses track numbers only. */
export function envFingerprinter(f?: Fetch): Fingerprinter | null {
  const key = process.env.ACOUSTID_KEY;
  if (!key) return null;
  const acoustid = new AcoustId({ clientKey: key, fetch: f });
  return async (path) => {
    const { stdout } = await promisify(execFile)(process.env.FPCALC || 'fpcalc', ['-json', path], { timeout: 60_000 });
    const { fingerprint, duration } = JSON.parse(stdout) as { fingerprint: string; duration: number };
    const wait = last + 350 - Date.now(); // ponytail: per-process throttle for AcoustID's 3 req/s limit
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    return acoustid.lookup(fingerprint, duration);
  };
}

let last = 0;

const TRACK_NO = /^(?:(\d)[-. ])?(\d{1,3})[\s._-]/;

/**
 * Music folders are Artist/Album (Year)/NN Title.ext. Files the scanner put on the artist move to the album
 * whose title matches their folder, then map to tracks by number.
 */
export async function mapMusicFiles(db: pg.Pool, workId: string, fingerprint: Fingerprinter | null = envFingerprinter()) {
  const { rows: [w] } = await db.query<{ kind: string; parent: string | null }>(`select kind, metadata->>'parentWorkId' as parent from work where id = $1`, [workId]);
  if (!w) return;
  const artistId = w.kind === 'artist' ? workId : w.parent;
  if (artistId) {
    const { rows: albums } = await db.query<{ id: string; title: string }>(`select id, title from work where kind = 'album' and metadata->>'parentWorkId' = $1`, [artistId]);
    const { rows: files } = await db.query<{ id: string; path: string }>(`select id, path from file where work_id = $1`, [artistId]);
    for (const f of files) {
      const folder = norm(basename(dirname(f.path)).replace(/\(?\b(19|20)\d{2}\b\)?/g, '').replace(/\[[^\]]*\]/g, ''));
      const album = albums.find((a) => norm(a.title) === folder) ?? albums.find((a) => folder.includes(norm(a.title)));
      if (album) await db.query(`update file set work_id = $2 where id = $1`, [f.id, album.id]);
    }
  }
  const albumIds = w.kind === 'album' ? [workId] : (await db.query<{ id: string }>(`select id from work where kind = 'album' and metadata->>'parentWorkId' = $1`, [workId])).rows.map((r) => r.id);
  for (const albumId of albumIds) {
    const { rows: files } = await db.query<{ id: string; path: string }>(`select id, path from file where work_id = $1 and not (facts ? 'manual')`, [albumId]);
    for (const f of files) {
      const m = basename(f.path).match(TRACK_NO);
      if (!m) continue;
      const disc = m[1] ? Number(m[1]) : null;
      await db.query(
        `update file set unit_ids = coalesce((select array_agg(id) from unit where work_id = $2 and kind = 'track' and (numbering->>'track')::int = $3 and ($4::int is null or (numbering->>'disc')::int = $4)), '{}') where id = $1`,
        [f.id, albumId, Number(m[2]), disc],
      );
    }
    if (fingerprint) await fingerprintFiles(db, albumId, fingerprint);
  }
}

/** Files that track numbers couldn't place are fingerprinted once and matched to the track with that recording. */
async function fingerprintFiles(db: pg.Pool, albumId: string, fingerprint: Fingerprinter) {
  const { rows } = await db.query<{ id: string; path: string }>(
    `select id, path from file where work_id = $1 and unit_ids = '{}' and not (facts ? 'manual') and not (facts ? 'acoustid')`, [albumId],
  );
  for (const f of rows) {
    const matches = await fingerprint(f.path).catch(() => null);
    if (!matches) continue; // fpcalc missing or lookup failed: try again on the next scan
    const best = matches.find((m) => m.score >= 0.8);
    const mbids = best?.recordings.map((r) => r.mbid) ?? [];
    await db.query(
      `update file set facts = facts || jsonb_build_object('acoustid', $3::text),
         unit_ids = coalesce((select array_agg(id) from unit where work_id = $2 and kind = 'track' and metadata->>'recordingMbid' = any ($4::text[])), '{}')
       where id = $1`,
      [f.id, albumId, best?.acoustId ?? 'none', mbids],
    );
  }
}

export function musicRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  const mb = musicBrainz(f);
  app.get<{ Querystring: { q: string } }>('/api/music/search', { schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', minLength: 1 } } } } }, async (req) => {
    const artists = await mb.searchArtists(req.query.q, { limit: 10 });
    const owned = new Set((await db.query<{ value: string }>(`select value from external_id where provider = 'musicbrainz' and namespace = 'artist' and value = any ($1)`, [artists.map((a) => a.mbid)])).rows.map((r) => r.value));
    return artists.map((a) => ({ mbid: a.mbid, name: a.name, disambiguation: a.disambiguation, country: a.country, type: a.type, inLibrary: owned.has(a.mbid) }));
  });

  app.post<{ Body: { mbid: string; monitor?: MonitorAlbums } }>('/api/music/artists', {
    schema: { body: { type: 'object', required: ['mbid'], additionalProperties: false, properties: { mbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, monitor: { enum: ['all', 'future', 'none'] } } } },
  }, async (req, reply) => {
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const id = await addArtist(db, mb, req.body.mbid, req.body.monitor ?? 'all', root?.id);
    return reply.code(201).send({ id });
  });

  /** Artist page: albums with have/total tracks. */
  app.get<{ Params: { id: string } }>('/api/music/artists/:id', async (req, reply) => {
    const { rows: [artist] } = await db.query(`select id, title, metadata from work where id = $1 and kind = 'artist'`, [req.params.id]);
    if (!artist) return reply.code(404).send({ error: 'Artist not found' });
    const { rows: albums } = await db.query(
      `select w.id, w.title, w.year, w.monitored, w.metadata->>'poster_path' as cover, w.metadata->>'primaryType' as type,
              (select count(*) from unit u where u.work_id = w.id and u.kind = 'track')::int as tracks,
              (select count(distinct u.id) from unit u join file f on f.work_id = w.id and u.id = any (f.unit_ids) where u.work_id = w.id)::int as have,
              (select count(*) from file f where f.work_id = w.id)::int as files
       from work w where w.kind = 'album' and w.metadata->>'parentWorkId' = $1 order by w.year desc nulls last, w.title`, [req.params.id],
    );
    return { artist, albums };
  });
}
