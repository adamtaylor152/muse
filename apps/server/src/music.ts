import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { AcoustId, MusicBrainz, type AcoustIdMatch, type Fetch } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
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

/** Adds a single album (release group) from MusicBrainz, monitors it, and queues its track list and download search. */
export async function addAlbum(db: pg.Pool, mb: MusicBrainz, mbid: string, rootFolderId?: string | null) {
  const rg = await mb.releaseGroup(mbid);
  let artistId: string | undefined;
  if (rg.artistMbid) {
    const { id } = await upsertWork(db, {
      kind: 'artist',
      title: rg.artistCredit ?? 'Unknown artist',
      aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: rg.artistMbid }],
      rootFolderId: rootFolderId ?? null,
      monitored: false,
    });
    artistId = id;
  }
  const year = rg.firstReleaseDate ? Number(rg.firstReleaseDate.slice(0, 4)) : null;
  const { id } = await upsertWork(db, {
    kind: 'album',
    title: rg.title,
    year,
    aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: rg.mbid }],
    rootFolderId: rootFolderId ?? null,
    monitored: true,
  });
  await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [
    id,
    {
      ...(artistId ? { parentWorkId: artistId } : {}),
      artistName: rg.artistCredit ?? 'Unknown artist',
      poster_path: COVER(rg.mbid),
      releaseDate: rg.firstReleaseDate,
      primaryType: rg.primaryType,
    },
  ]);
  await enqueue(db, 'sync-album-tracks', { workId: id }, { dedupeKey: `sync-album-tracks:${id}` });
  await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });
  await logActivity(db, { kind: 'added', workId: id, message: `Added ${rg.title}${rg.artistCredit ? ` by ${rg.artistCredit}` : ''} to the library` });
  return id;
}

/** Creates or updates album works for an artist's discography (official albums and EPs; no live/compilation by default). */
export async function syncAlbums(db: pg.Pool, mb: MusicBrainz, artistId: string): Promise<number> {
  const { rows: [a] } = await db.query<{ title: string; mbid: string; monitor: MonitorAlbums | null }>(
    `select w.title, e.value as mbid, w.metadata->>'monitorAlbums' as monitor from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current' where w.id = $1`, [artistId],
  );
  if (!a) return 0;
  // MusicBrainz answers a merged MBID with the surviving one: re-point (or merge) and sync that artist instead.
  const current = await mb.artist(a.mbid).catch(() => undefined);
  if (current && current.mbid !== a.mbid) {
    const into = await followRedirect(db, 'artist', a.mbid, current.mbid);
    return into ? syncAlbums(db, mb, into) : 0;
  }
  const today = new Date().toISOString().slice(0, 10);
  let n = 0;
  const seen = new Set<string>();
  for (const rg of await mb.releaseGroups(a.mbid, { types: ['album', 'ep'] })) {
    seen.add(rg.mbid);
    if (rg.secondaryTypes.some((t) => ['Live', 'Compilation', 'Remix', 'DJ-mix', 'Demo', 'Soundtrack'].includes(t))) continue;
    const year = rg.firstReleaseDate ? Number(rg.firstReleaseDate.slice(0, 4)) : null;
    const monitored = a.monitor === 'none' ? false : a.monitor === 'future' ? !rg.firstReleaseDate || rg.firstReleaseDate > today : true;
    const { id, created } = await upsertWork(db, { kind: 'album', title: rg.title, year, aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: rg.mbid }], monitored });
    await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [id, { parentWorkId: artistId, artistName: a.title, poster_path: COVER(rg.mbid), releaseDate: rg.firstReleaseDate, primaryType: rg.primaryType }]);
    if (created && monitored) await enqueue(db, 'sync-album-tracks', { workId: id }, { dedupeKey: `sync-album-tracks:${id}` });
    n++;
  }
  // Albums no longer in the discography under their MBID may have been merged into one that is.
  const { rows: missing } = await db.query<{ value: string }>(
    `select e.value from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
     where w.kind = 'album' and w.status = 'active' and w.metadata->>'parentWorkId' = $1 and not (e.value = any ($2::text[]))`, [artistId, [...seen]]);
  for (const { value } of missing) {
    const rg = await mb.releaseGroup(value).catch(() => undefined);
    if (rg && rg.mbid !== value) {
      const into = await followRedirect(db, 'release_group', value, rg.mbid);
      if (into) await enqueue(db, 'sync-album-tracks', { workId: into }, { dedupeKey: `sync-album-tracks:${into}` });
    }
  }
  return n;
}

/** Applies a MusicBrainz merge like a feed redirect (re-point, or merge two library titles, undoable). Returns the work now holding the new MBID. */
async function followRedirect(db: pg.Pool, namespace: string, from: string, to: string) {
  const { applyChanges } = await import('./changes.ts'); // changes.ts → routes-core.ts → scanner.ts → this module
  await applyChanges(db, [{ kind: 'redirected', provider: 'musicbrainz', namespace, value: from, redirectTo: to, at: Date.now() / 1000 }]);
  const { rows: [w] } = await db.query<{ work_id: string | null }>(`select work_id from external_id where provider = 'musicbrainz' and namespace = $1 and value = $2`, [namespace, to]);
  return w?.work_id ?? undefined;
}

/** Track list from the most common edition (official, most tracks win ties). Tracks are units; files map to them by track number. */
export async function syncAlbumTracks(db: pg.Pool, mb: MusicBrainz, albumId: string) {
  const { rows: [rg] } = await db.query<{ value: string }>(`select value from external_id where work_id = $1 and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current'`, [albumId]);
  if (!rg) return;
  const { rows: [{ pinned } = { pinned: null }] } = await db.query<{ pinned: string | null }>(`select metadata->'edition'->>'mbid' as pinned from work where id = $1 and (metadata->'edition'->>'pinned')::boolean`, [albumId]);
  const all = await mb.releases(rg.value);
  const editions = all.filter((e) => e.status === 'Official' || !e.status);
  // A chosen edition wins; otherwise the earliest official one.
  const pick = all.find((e) => e.mbid === pinned) ?? editions.sort((x, y) => (x.date ?? '9999').localeCompare(y.date ?? '9999'))[0];
  if (!pick) return;
  await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [albumId, { edition: { mbid: pick.mbid, title: pick.title, date: pick.date, country: pick.country, pinned: pick.mbid === pinned } }]);
  // Tracks from another edition go; files map onto the new track list below.
  await db.query(
    `delete from unit u where u.work_id = $1 and u.kind = 'track' and not exists (select 1 from external_id e where e.unit_id = u.id and e.provider = 'musicbrainz' and e.namespace = 'track' and e.value = any ($2::text[]))`,
    [albumId, pick.media.flatMap((m) => m.tracks.map((t) => t.mbid))],
  );
  await db.query(`update file set unit_ids = '{}', facts = facts - 'acoustid' where work_id = $1 and not (facts ? 'manual') and not (unit_ids <@ array(select id from unit where work_id = $1))`, [albumId]);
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

export type CueTrack = { track: number; title: string | null; startSec: number };

/** Tracks for one audio file from a cue sheet: TRACK numbers, TITLEs and INDEX 01 start times (mm:ss:ff, 75 frames a second). */
export function parseCue(text: string, audioName: string): CueTrack[] {
  const out: CueTrack[] = [];
  let inFile = false;
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    const file = line.match(/^FILE\s+"?(.+?)"?\s+\w+$/i);
    if (file) { inFile = basename(file[1]!).toLowerCase() === audioName.toLowerCase(); continue; }
    if (!inFile) continue;
    const track = line.match(/^TRACK\s+(\d+)\s+AUDIO/i);
    if (track) { out.push({ track: Number(track[1]), title: null, startSec: 0 }); continue; }
    const cur = out.at(-1);
    if (!cur) continue;
    const title = line.match(/^TITLE\s+"(.*)"$/i);
    if (title) cur.title = title[1]!;
    const index = line.match(/^INDEX\s+01\s+(\d+):(\d{2}):(\d{2})$/i);
    if (index) cur.startSec = Number(index[1]) * 60 + Number(index[2]) + Number(index[3]) / 75;
  }
  return out;
}

/** The cue sheet next to an audio file that lists more than one track for it, if any. */
// ponytail: reads the folder once per audio file; cache per folder if music scans get slow.
async function cueFor(path: string): Promise<CueTrack[] | undefined> {
  const dir = dirname(path);
  for (const name of (await readdir(dir).catch(() => [])).filter((n) => n.toLowerCase().endsWith('.cue'))) {
    const tracks = parseCue(await readFile(join(dir, name), 'utf8').catch(() => ''), basename(path));
    if (tracks.length > 1) return tracks;
  }
  return undefined;
}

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
      // A whole album in one file: its cue sheet lists the tracks it holds.
      const cue = await cueFor(f.path);
      if (cue) {
        await db.query(
          `update file set facts = facts || jsonb_build_object('cue', $3::jsonb), unit_ids = coalesce((select array_agg(id) from unit where work_id = $2 and kind = 'track' and (numbering->>'track')::int = any ($4::int[])), '{}') where id = $1`,
          [f.id, albumId, JSON.stringify(cue), cue.map((t) => t.track)],
        );
        continue;
      }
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
  app.get<{ Querystring: { q: string; type?: 'artist' | 'album' } }>('/api/music/search', {
    schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', minLength: 1 }, type: { enum: ['artist', 'album'] } } } },
  }, async (req) => {
    if (req.query.type === 'album') {
      const albums = await mb.searchReleaseGroups(req.query.q, { limit: 15 });
      const owned = new Set((await db.query<{ value: string }>(
        `select e.value from external_id e join work w on w.id = e.work_id
         where e.provider = 'musicbrainz' and e.namespace = 'release_group' and w.added_at is not null and e.value = any ($1)`,
        [albums.map((a) => a.mbid)],
      )).rows.map((r) => r.value));
      return albums.map((a) => ({
        mbid: a.mbid,
        name: a.title,
        title: a.title,
        artistName: a.artistCredit,
        artistMbid: a.artistMbid ?? null,
        year: a.firstReleaseDate ? Number(a.firstReleaseDate.slice(0, 4)) : null,
        primaryType: a.primaryType,
        disambiguation: a.disambiguation,
        coverUrl: COVER(a.mbid),
        inLibrary: owned.has(a.mbid),
      }));
    }
    const artists = await mb.searchArtists(req.query.q, { limit: 10 });
    const owned = new Set((await db.query<{ value: string }>(
      `select e.value from external_id e join work w on w.id = e.work_id
       where e.provider = 'musicbrainz' and e.namespace = 'artist' and w.added_at is not null and e.value = any ($1)`,
      [artists.map((a) => a.mbid)],
    )).rows.map((r) => r.value));
    return artists.map((a) => ({ mbid: a.mbid, name: a.name, disambiguation: a.disambiguation, country: a.country, type: a.type, inLibrary: owned.has(a.mbid) }));
  });

  app.post<{ Body: { mbid: string; monitor?: MonitorAlbums } }>('/api/music/artists', {
    schema: { body: { type: 'object', required: ['mbid'], additionalProperties: false, properties: { mbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, monitor: { enum: ['all', 'future', 'none'] } } } },
  }, async (req, reply) => {
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const id = await addArtist(db, mb, req.body.mbid, req.body.monitor ?? 'all', root?.id);
    return reply.code(201).send({ id });
  });

  app.post<{ Body: { mbid: string } }>('/api/music/albums', {
    schema: { body: { type: 'object', required: ['mbid'], additionalProperties: false, properties: { mbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' } } } },
  }, async (req, reply) => {
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const id = await addAlbum(db, mb, req.body.mbid, root?.id);
    return reply.code(201).send({ id });
  });

  /** Editions (pressings) of an album, to pick the one whose track list MUSE should follow. */
  app.get<{ Params: { id: string } }>('/api/music/albums/:id/editions', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    const { rows: [a] } = await db.query<{ rg: string; current: string | null }>(
      `select e.value as rg, w.metadata->'edition'->>'mbid' as current from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' where w.id = $1`, [req.params.id]);
    if (!a) return reply.code(404).send({ error: 'Album not found' });
    return (await mb.releases(a.rg)).map((e) => ({
      mbid: e.mbid, title: e.title, date: e.date, country: e.country, status: e.status, disambiguation: e.disambiguation,
      formats: [...new Set(e.media.map((m) => m.format).filter(Boolean))], tracks: e.media.reduce((n, m) => n + m.tracks.length, 0), current: e.mbid === a.current,
    })).sort((x, y) => (x.date ?? '9999').localeCompare(y.date ?? '9999'));
  });

  app.put<{ Params: { id: string }; Body: { mbid: string | null } }>('/api/music/albums/:id/edition', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, body: { type: 'object', required: ['mbid'], additionalProperties: false, properties: { mbid: { type: ['string', 'null'], pattern: '^[0-9a-f-]{36}$' } } } },
  }, async (req, reply) => {
    const r = await db.query(
      `update work set metadata = metadata || jsonb_build_object('edition', coalesce(metadata->'edition', '{}') || jsonb_build_object('mbid', $2::text, 'pinned', $2::text is not null)) where id = $1 and kind = 'album'`,
      [req.params.id, req.body.mbid],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Album not found' });
    await syncAlbumTracks(db, mb, req.params.id);
    return reply.code(204).send();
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

  /** Admin: change an artist's album monitoring strategy ('all', 'future', 'none') and optionally apply to existing albums. */
  app.patch<{ Params: { id: string }; Body: { monitorAlbums: MonitorAlbums; applyToExisting?: boolean } }>('/api/music/artists/:id/monitor', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['monitorAlbums'], additionalProperties: false, properties: { monitorAlbums: { enum: ['all', 'future', 'none'] }, applyToExisting: { type: 'boolean' } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update artist monitoring' });
    const r = await db.query(`update work set metadata = metadata || jsonb_build_object('monitorAlbums', $2::text), updated_at = now() where id = $1 and kind = 'artist'`, [req.params.id, req.body.monitorAlbums]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Artist not found' });
    let albumsUpdated = 0;
    if (req.body.applyToExisting) {
      const today = new Date().toISOString().slice(0, 10);
      const u = req.body.monitorAlbums === 'all'
        ? await db.query(`update work set monitored = true where kind = 'album' and metadata->>'parentWorkId' = $1`, [req.params.id])
        : req.body.monitorAlbums === 'none'
          ? await db.query(`update work set monitored = false where kind = 'album' and metadata->>'parentWorkId' = $1`, [req.params.id])
          : await db.query(`update work set monitored = (metadata->>'releaseDate' is null or metadata->>'releaseDate' > $2) where kind = 'album' and metadata->>'parentWorkId' = $1`, [req.params.id, today]);
      albumsUpdated = u.rowCount ?? 0;
    }
    return { ok: true, monitorAlbums: req.body.monitorAlbums, albumsUpdated };
  });

  /** Admin: queue automatic release searches for every monitored album of an artist that is missing files. */
  app.post<{ Params: { id: string } }>('/api/music/artists/:id/search-missing', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search albums' });
    const { rows } = await db.query<{ id: string }>(
      `select w.id from work w where w.kind = 'album' and w.monitored and w.metadata->>'parentWorkId' = $1
         and not exists (select 1 from file f where f.work_id = w.id)`,
      [req.params.id],
    );
    for (const a of rows) await enqueue(db, 'search-work', { workId: a.id, manual: true }, { dedupeKey: `search-work:${a.id}` });
    return reply.code(202).send({ queued: rows.length });
  });
}
