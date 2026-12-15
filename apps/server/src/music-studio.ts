// Milestone 1 — Muse Music Studio backend:
// Liked Songs / Favorites, Focus Library Track Browser, Studio Home Quick-Access summary,
// Playlist Pinning / Folders / Smart Rules, One-Click Acquire Missing Tracks, and M3U8 Export.
import type { Fetch } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can, type User } from './auth.ts';
import { publish } from './jobs.ts';
import { addAlbum, addTrack, COVER, musicBrainz, streamableAudioSql } from './music.ts';
import { spotifyOpenUrl } from './music-spotify.ts';
import { visibleTo } from './plays.ts';
import { createMusicRequest } from './routes-people.ts';

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const UUID_TEST = new RegExp(UUID_RE, 'i');

export type LikeKind = 'track' | 'album' | 'artist' | 'playlist';

export type StudioTrack = {
  fileId: string;
  workId: string;
  unitId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  artistMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  year: number | null;
  coverUrl: string | null;
  durationMs: number | null;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
  lossless: boolean;
  hiRes: boolean;
  genres: string[];
  plays: number;
  liked: boolean;
  addedAt: string | null;
};

export type MusicLikeItem = {
  kind: LikeKind;
  targetId: string;
  rating: number | null;
  title: string;
  artistName: string | null;
  albumTitle: string | null;
  coverUrl: string | null;
  fileId: string | null;
  workId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  durationMs: number | null;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  lossless: boolean;
  spotifyId: string | null;
  spotifyUrl: string | null;
  explicit: boolean;
  createdAt: string;
};

const ownerKeyOf = (user: User | undefined) => user?.id ?? 'local';
const isAdminUser = (user: User | undefined) => !user || can(user, 'admin');

const LOSSLESS_SQL = `(lower(f.path) like '%.flac' or lower(f.path) like '%.alac' or lower(f.path) like '%.wav' or lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) in ('flac', 'flac-24bit', 'alac', 'wav') or coalesce((f.facts->>'lossless')::boolean, false))`;
const BIT_DEPTH_SQL = `coalesce(case when (f.facts->'mediaInfo'->>'audioBitDepth') ~ '^\\d+$' then (f.facts->'mediaInfo'->>'audioBitDepth')::int end, case when (f.facts->>'bitDepth') ~ '^\\d+$' then (f.facts->>'bitDepth')::int end)`;
const SAMPLE_RATE_SQL = `case when (f.facts->'mediaInfo'->>'audioSampleRateKhz') ~ '^\\d+(\\.\\d+)?$' then (f.facts->'mediaInfo'->>'audioSampleRateKhz')::float8 end`;
const BITRATE_SQL = `case when (f.facts->'mediaInfo'->>'bitrateKbps') ~ '^\\d+$' then (f.facts->'mediaInfo'->>'bitrateKbps')::int end`;
const HIRES_SQL = `(${LOSSLESS_SQL} and (coalesce(${BIT_DEPTH_SQL}, 0) >= 24 or coalesce(${SAMPLE_RATE_SQL}, 0) > 48))`;

function sanitizeM3uFilename(title: string): string {
  const clean = title.replace(/[^a-zA-Z0-9._ -]+/g, '').trim().replace(/\s+/g, '_').slice(0, 80);
  return `${clean || 'playlist'}.m3u8`;
}

export function formatM3u8(
  title: string,
  tracks: { title: string; artistName: string; durationMs: number | null; filePath: string | null }[],
): string {
  const lines = ['#EXTM3U', `#PLAYLIST:${title.replace(/[\r\n]+/g, ' ').trim()}`];
  for (const t of tracks) {
    const sec = t.durationMs && t.durationMs > 0 ? Math.round(t.durationMs / 1000) : -1;
    const artist = t.artistName.replace(/[\r\n]+/g, ' ').trim();
    const song = t.title.replace(/[\r\n]+/g, ' ').trim();
    lines.push(`#EXTINF:${sec},${artist} - ${song}`);
    lines.push(t.filePath ? t.filePath : `${artist} - ${song}`);
  }
  return `${lines.join('\n')}\n`;
}

async function canAccessPlaylist(
  db: pg.Pool,
  playlistId: string,
  user: User | undefined,
): Promise<{ exists: boolean; canView: boolean; canEdit: boolean; canManage: boolean; title: string }> {
  const { rows: [p] } = await db.query<{ id: string; owner_id: string | null; title: string; collaborative: boolean; is_shared: boolean }>(
    `select id, owner_id, title, collaborative, is_shared from music_playlist where id = $1`,
    [playlistId],
  );
  if (!p) return { exists: false, canView: false, canEdit: false, canManage: false, title: '' };
  const admin = isAdminUser(user);
  const isOwner = Boolean(user && p.owner_id === user.id);
  if (admin || isOwner) return { exists: true, canView: true, canEdit: true, canManage: true, title: p.title };
  if (!user) return { exists: true, canView: p.is_shared, canEdit: false, canManage: false, title: p.title };
  const { rows: [m] } = await db.query<{ role: 'editor' | 'viewer' }>(
    `select role from music_playlist_member where playlist_id = $1 and user_id = $2`,
    [playlistId, user.id],
  );
  const canView = p.is_shared || Boolean(m);
  const canEdit = (p.collaborative && p.is_shared) || m?.role === 'editor';
  return { exists: true, canView, canEdit, canManage: false, title: p.title };
}

/**
 * Set-based CTE resolving unlinked `music_like` track rows for `$1` (`owner_key`) to their best
 * local streamable audio file in a single pass, prioritizing exact recording MBID matches,
 * rejecting contradictory recording MBIDs on fallback, and inspecting all units for cue-backed FLACs.
 */
export function resolvedLikedTrackFilesCte(ownerParam = '$1'): string {
  return `
    unlinked_likes as (
      select target_id, work_id, mbid, album_mbid, title
        from music_like
       where owner_key = ${ownerParam}
         and kind = 'track'
         and file_id is null
    ),
    candidate_matches as (
      -- Branch 1: Exact recording MBID via external_id (standalone track works)
      select ul.target_id, f2.id as file_id, f2.work_id, u2.id as unit_id, 1 as match_rank, f2.size
        from unlinked_likes ul
        join external_id te on ul.mbid is not null
         and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
         and lower(te.value) = lower(ul.mbid)
        join work w2 on w2.id = te.work_id and w2.status = 'active' and w2.added_at is not null and w2.kind in ('album', 'track')
        join file f2 on f2.work_id = w2.id and ${streamableAudioSql('f2')}
        left join unit u2 on u2.id = f2.unit_ids[1]
      union all
      -- Branch 1b: Exact recording MBID via any attached track unit (including multi-track cue FLACs)
      select ul.target_id, f2.id as file_id, f2.work_id, u2.id as unit_id, 1 as match_rank, f2.size
        from unlinked_likes ul
        join unit u2 on ul.mbid is not null and lower(u2.metadata->>'recordingMbid') = lower(ul.mbid)
        join work w2 on w2.id = u2.work_id and w2.status = 'active' and w2.added_at is not null and w2.kind in ('album', 'track')
        join file f2 on f2.work_id = w2.id and u2.id = any(f2.unit_ids) and ${streamableAudioSql('f2')}
      union all
      -- Branch 2: Matching work_id (rejecting contradictory recording MBIDs)
      select ul.target_id, f2.id as file_id, f2.work_id, u2.id as unit_id, 2 as match_rank, f2.size
        from unlinked_likes ul
        join work w2 on ul.work_id is not null and w2.id = ul.work_id and w2.status = 'active' and w2.added_at is not null and w2.kind in ('album', 'track')
        join file f2 on f2.work_id = w2.id and ${streamableAudioSql('f2')}
        left join unit u2 on u2.id = any(f2.unit_ids)
        left join external_id te on te.work_id = w2.id and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
       where (w2.kind = 'track' or lower(coalesce(u2.title, '')) = lower(ul.title))
         and (ul.mbid is null or coalesce(u2.metadata->>'recordingMbid', te.value) is null or lower(coalesce(u2.metadata->>'recordingMbid', te.value)) = lower(ul.mbid))
      union all
      -- Branch 3: Album release-group MBID + track title fallback (only when file has no contradictory recording MBID)
      select ul.target_id, f2.id as file_id, f2.work_id, u2.id as unit_id, 3 as match_rank, f2.size
        from unlinked_likes ul
        join external_id ae on ul.album_mbid is not null
         and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
         and lower(ae.value) = lower(ul.album_mbid)
        join work w2 on w2.id = ae.work_id and w2.status = 'active' and w2.added_at is not null and w2.kind in ('album', 'track')
        join file f2 on f2.work_id = w2.id and ${streamableAudioSql('f2')}
        join unit u2 on u2.id = any(f2.unit_ids) and lower(coalesce(u2.title, '')) = lower(ul.title)
        left join external_id te on te.work_id = w2.id and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
       where (ul.mbid is null or coalesce(u2.metadata->>'recordingMbid', te.value) is null or lower(coalesce(u2.metadata->>'recordingMbid', te.value)) = lower(ul.mbid))
    ),
    resolved_likes as (
      select distinct on (target_id) target_id, file_id, work_id, unit_id
        from candidate_matches
       order by target_id, match_rank asc, size desc
    )`;
}

export function musicStudioRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  const mb = musicBrainz(f);

  // ---------- 1. Liked Songs & Favorites ----------
  app.get<{ Querystring: { kind?: LikeKind } }>('/api/music/likes', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { kind: { enum: ['track', 'album', 'artist', 'playlist'] } },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const kind = req.query.kind ?? null;
    const { rows } = await db.query<{
      kind: LikeKind;
      target_id: string;
      rating: number | null;
      title: string;
      artist_name: string | null;
      album_title: string | null;
      cover_url: string | null;
      file_id: string | null;
      work_id: string | null;
      mbid: string | null;
      album_mbid: string | null;
      duration_ms: number | null;
      audio_format: string | null;
      bit_depth: number | null;
      sample_rate_khz: number | null;
      lossless: boolean;
      spotify_id: string | null;
      explicit: boolean;
      created_at: string;
    }>(
      `with ${resolvedLikedTrackFilesCte('$1')}
       select ml.kind, ml.target_id, ml.rating, ml.title, ml.artist_name, ml.album_title,
              coalesce(ml.cover_url, w.metadata->>'poster_path', case when ml.album_mbid is not null then 'https://coverartarchive.org/release-group/' || ml.album_mbid || '/front-500' end) as cover_url,
              coalesce(f.id, rf.file_id) as file_id, coalesce(f.work_id, rf.work_id, ml.work_id) as work_id, ml.mbid, ml.album_mbid,
              coalesce(ml.duration_ms, (u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms,
              case when ef.id is not null then coalesce(nullif(ef.facts->'mediaInfo'->>'musicFormat', ''), substring(lower(ef.path) from '\\.([a-z0-9]+)$')) end as audio_format,
              case when ef.id is not null then ${BIT_DEPTH_SQL.replace(/\bf\./g, 'ef.')} end as bit_depth,
              case when ef.id is not null then ${SAMPLE_RATE_SQL.replace(/\bf\./g, 'ef.')} end as sample_rate_khz,
              case when ef.id is not null then ${LOSSLESS_SQL.replace(/\bf\./g, 'ef.')} else false end as lossless,
              ml.spotify_id, ml.explicit,
              ml.created_at
         from music_like ml
         left join file f on f.id = ml.file_id
         left join resolved_likes rf on ml.kind = 'track' and ml.file_id is null and rf.target_id = ml.target_id
         left join file ef on ef.id = coalesce(f.id, rf.file_id)
         left join work w on w.id = coalesce(f.work_id, rf.work_id, ml.work_id) and w.status = 'active'
         left join unit u on u.id = coalesce(rf.unit_id, case when ef.id is not null then ef.unit_ids[1] end)
        where ml.owner_key = $1
          and ($2::text is null or ml.kind = $2::text)
        order by ml.created_at desc`,
      [ownerKey, kind],
    );
    const items: MusicLikeItem[] = rows.map((r) => ({
      kind: r.kind,
      targetId: r.target_id,
      rating: r.rating,
      title: r.title,
      artistName: r.artist_name,
      albumTitle: r.album_title,
      coverUrl: r.cover_url,
      fileId: r.file_id,
      workId: r.work_id,
      mbid: r.mbid,
      albumMbid: r.album_mbid,
      durationMs: r.duration_ms,
      audioFormat: r.audio_format,
      bitDepth: r.bit_depth,
      sampleRateKhz: r.sample_rate_khz,
      lossless: r.lossless,
      spotifyId: r.spotify_id,
      spotifyUrl: spotifyOpenUrl(r.kind, r.spotify_id),
      explicit: Boolean(r.explicit),
      createdAt: r.created_at,
    }));
    return { items, total: items.length };
  });

  app.get('/api/music/likes/keys', async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const { rows } = await db.query<{ kind: LikeKind; target_id: string; file_id: string | null }>(
      `with ${resolvedLikedTrackFilesCte('$1')}
       select ml.kind, ml.target_id, coalesce(ml.file_id, rf.file_id) as file_id
         from music_like ml
         left join resolved_likes rf on ml.kind = 'track' and ml.file_id is null and rf.target_id = ml.target_id
        where ml.owner_key = $1`,
      [ownerKey],
    );
    const keys = new Set<string>();
    let trackCount = 0;
    for (const r of rows) {
      keys.add(`${r.kind}:${r.target_id}`);
      if (r.kind === 'track') {
        trackCount++;
        if (r.file_id) {
          keys.add(`track:file:${r.file_id}`);
          keys.add(`track:${r.file_id}`);
        }
      }
    }
    return { keys: [...keys], trackCount };
  });

  app.put<{
    Body: {
      kind: LikeKind;
      targetId: string;
      title: string;
      artistName?: string | null;
      albumTitle?: string | null;
      coverUrl?: string | null;
      fileId?: string | null;
      workId?: string | null;
      mbid?: string | null;
      albumMbid?: string | null;
      durationMs?: number | null;
      rating?: number | null;
    };
  }>('/api/music/likes', {
    schema: {
      body: {
        type: 'object',
        required: ['kind', 'targetId', 'title'],
        additionalProperties: false,
        properties: {
          kind: { enum: ['track', 'album', 'artist', 'playlist'] },
          targetId: { type: 'string', minLength: 1, maxLength: 200 },
          title: { type: 'string', minLength: 1, maxLength: 300 },
          artistName: { type: ['string', 'null'], maxLength: 300 },
          albumTitle: { type: ['string', 'null'], maxLength: 300 },
          coverUrl: { type: ['string', 'null'], maxLength: 500 },
          fileId: { type: ['string', 'null'], format: 'uuid' },
          workId: { type: ['string', 'null'], format: 'uuid' },
          mbid: { type: ['string', 'null'], maxLength: 64 },
          albumMbid: { type: ['string', 'null'], maxLength: 64 },
          durationMs: { type: ['integer', 'null'], minimum: 0 },
          rating: { type: ['integer', 'null'], minimum: 1, maximum: 5 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const userId = req.user?.id ?? null;
    const b = req.body;
    const targetId = b.targetId.trim();
    const cover = b.coverUrl ?? (b.albumMbid && UUID_TEST.test(b.albumMbid) ? COVER(b.albumMbid) : null);
    await db.query(
      `insert into music_like (
         owner_key, user_id, kind, target_id, rating, title, artist_name, album_title,
         cover_url, file_id, work_id, mbid, album_mbid, duration_ms
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       on conflict (owner_key, kind, target_id) do update set
         rating = coalesce(excluded.rating, music_like.rating),
         title = excluded.title,
         artist_name = coalesce(excluded.artist_name, music_like.artist_name),
         album_title = coalesce(excluded.album_title, music_like.album_title),
         cover_url = coalesce(excluded.cover_url, music_like.cover_url),
         file_id = coalesce(excluded.file_id, music_like.file_id),
         work_id = coalesce(excluded.work_id, music_like.work_id),
         mbid = coalesce(excluded.mbid, music_like.mbid),
         album_mbid = coalesce(excluded.album_mbid, music_like.album_mbid),
         duration_ms = coalesce(excluded.duration_ms, music_like.duration_ms),
         created_at = now()`,
      [
        ownerKey, userId, b.kind, targetId, b.rating ?? null, b.title.trim(),
        b.artistName?.trim() || null, b.albumTitle?.trim() || null, cover,
        b.fileId ?? null, b.workId ?? null, b.mbid ?? null, b.albumMbid ?? null, b.durationMs ?? null,
      ],
    );
    publish('activity', { kind: 'music-like', targetKind: b.kind, targetId });
    return { ok: true, kind: b.kind, targetId, liked: true };
  });

  app.delete<{ Params: { kind: LikeKind; targetId: string } }>('/api/music/likes/:kind/:targetId', {
    schema: {
      params: {
        type: 'object',
        properties: {
          kind: { enum: ['track', 'album', 'artist', 'playlist'] },
          targetId: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const targetId = req.params.targetId;
    const candidateUuid = targetId.startsWith('file:') ? targetId.slice(5) : targetId;
    const rawFileId = UUID_TEST.test(candidateUuid) ? candidateUuid : null;
    const res = rawFileId && req.params.kind === 'track'
      ? await db.query(
        `with ${resolvedLikedTrackFilesCte('$1')}
         delete from music_like ml
          where ml.owner_key = $1
            and ml.kind = $2
            and (
              ml.target_id = $3
              or ml.target_id = $4
              or ml.file_id = $5::uuid
              or exists (select 1 from resolved_likes rf where rf.target_id = ml.target_id and rf.file_id = $5::uuid)
            )`,
        [ownerKey, req.params.kind, targetId, `file:${rawFileId}`, rawFileId],
      )
      : await db.query(
        `delete from music_like where owner_key = $1 and kind = $2 and target_id = $3`,
        [ownerKey, req.params.kind, targetId],
      );
    if (res.rowCount) publish('activity', { kind: 'music-like', targetKind: req.params.kind, targetId });
    return { ok: true, removed: Boolean(res.rowCount) };
  });

  /** One-click Acquire Missing for unowned Liked Songs (for example, imported from Spotify). */
  app.post('/api/music/likes/acquire-missing', async (req, reply) => {
    if (req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'You do not have permission to acquire music' });
    }
    const ownerKey = ownerKeyOf(req.user);
    const adminDirect = isAdminUser(req.user);
    const { rows: missing } = await db.query<{
      target_id: string;
      mbid: string | null;
      album_mbid: string | null;
      title: string;
      artist_name: string | null;
      album_title: string | null;
      duration_ms: number | null;
    }>(
      `with ${resolvedLikedTrackFilesCte('$1')}
       select ml.target_id, ml.mbid, ml.album_mbid, ml.title, ml.artist_name, ml.album_title, ml.duration_ms
         from music_like ml
        where ml.owner_key = $1
          and ml.kind = 'track'
          and ml.file_id is null
          and (ml.mbid ~* $2 or ml.album_mbid ~* $2)
          and not exists (select 1 from resolved_likes rf where rf.target_id = ml.target_id)
          and ($3::boolean or not exists (
            select 1
              from request rq
              join external_id re on re.work_id = rq.work_id and re.provider = 'musicbrainz' and re.status = 'current'
             where rq.status in ('pending', 'approved')
               and (
                 (ml.mbid is not null and re.namespace = 'recording' and lower(re.value) = lower(ml.mbid))
                 or ((ml.mbid is null or not (ml.mbid ~* $2)) and ml.album_mbid is not null and re.namespace = 'release_group' and lower(re.value) = lower(ml.album_mbid))
               )
          ))
        order by ml.created_at desc
        limit 25`,
      [ownerKey, UUID_RE, adminDirect],
    );
    if (!missing.length) {
      return { totalMissing: 0, queued: 0, requested: 0, skipped: 0, errors: [] as string[] };
    }

    const { rows: [root] } = adminDirect
      ? await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`)
      : { rows: [] as { id: string }[] };
    let queued = 0;
    let requested = 0;
    let skipped = 0;
    const errors: string[] = [];
    const seenAlbums = new Set<string>();

    for (const t of missing) {
      try {
        const recMbid = t.mbid && UUID_TEST.test(t.mbid) ? t.mbid.toLowerCase() : null;
        const albMbid = t.album_mbid && UUID_TEST.test(t.album_mbid) ? t.album_mbid.toLowerCase() : null;
        if (!recMbid && albMbid) {
          if (seenAlbums.has(albMbid)) { skipped++; continue; }
          seenAlbums.add(albMbid);
        }
        const artistName = t.artist_name?.trim() || 'Unknown artist';
        if (adminDirect) {
          const workId = recMbid
            ? await addTrack(db, mb, recMbid, root?.id ?? null, {
              title: t.title,
              artistName,
              albumTitle: t.album_title,
              albumMbid: albMbid,
              lengthMs: t.duration_ms,
            })
            : await addAlbum(db, mb, albMbid!, root?.id ?? null);
          await db.query(
            `update music_like set work_id = coalesce(work_id, $3) where owner_key = $1 and kind = 'track' and target_id = $2`,
            [ownerKey, t.target_id, workId],
          );
          queued++;
        } else {
          const res = await createMusicRequest(db, f, req.user, recMbid
            ? {
              type: 'track',
              mbid: recMbid,
              title: t.title,
              artistName,
              albumTitle: t.album_title ?? undefined,
              albumMbid: albMbid ?? undefined,
              note: 'Requested from Liked Songs',
            }
            : {
              type: 'album',
              mbid: albMbid!,
              title: t.album_title?.trim() || undefined,
              artistName,
              note: 'Requested from Liked Songs',
            });
          if (res.code === 409) skipped++;
          else if (res.code >= 400) errors.push(`${t.title}: HTTP ${res.code}`);
          else {
            const body = res.body as { status?: string; workId?: string };
            if (body.workId) {
              await db.query(
                `update music_like set work_id = coalesce(work_id, $3) where owner_key = $1 and kind = 'track' and target_id = $2`,
                [ownerKey, t.target_id, body.workId],
              );
            }
            if (body.status === 'approved') queued++;
            else requested++;
          }
        }
      } catch (err) {
        errors.push(`${t.title}: ${(err as Error).message}`);
      }
    }
    return { totalMissing: missing.length, queued, requested, skipped, errors };
  });

  // ---------- 2. Focus Library Track Browser ----------
  app.get<{
    Querystring: {
      q?: string;
      workId?: string;
      genre?: string;
      decade?: number;
      quality?: 'all' | 'hires' | 'lossless' | 'lossy';
      liked?: boolean;
      unplayed?: boolean;
      sort?: 'recent' | 'title' | 'artist' | 'album' | 'year' | 'plays' | 'quality';
      dir?: 'asc' | 'desc';
      offset?: number;
      limit?: number;
    };
  }>('/api/music/tracks', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          q: { type: 'string', maxLength: 200 },
          workId: { type: 'string', pattern: UUID_RE },
          genre: { type: 'string', maxLength: 100 },
          decade: { type: 'integer', minimum: 1900, maximum: 2100 },
          quality: { enum: ['all', 'hires', 'lossless', 'lossy'] },
          liked: { type: 'boolean' },
          unplayed: { type: 'boolean' },
          sort: { enum: ['recent', 'title', 'artist', 'album', 'year', 'plays', 'quality'] },
          dir: { enum: ['asc', 'desc'] },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 250 },
        },
      },
    },
  }, async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const viewerId = req.user && !can(req.user, 'admin') ? req.user.id : null;
    const q = req.query.q?.trim() || null;
    const workIdFilter = req.query.workId?.trim() || null;
    const genre = req.query.genre?.trim() || null;
    const decade = req.query.decade ?? null;
    const quality = req.query.quality ?? 'all';
    const likedOnly = Boolean(req.query.liked);
    const unplayedOnly = Boolean(req.query.unplayed);
    const sort = req.query.sort ?? 'recent';
    const dir = req.query.dir ?? (sort === 'title' || sort === 'artist' || sort === 'album' ? 'asc' : 'desc');
    const offset = req.query.offset ?? 0;
    const limit = req.query.limit ?? 100;
    const streamable = streamableAudioSql('f');
    const rawStemSql = `regexp_replace(regexp_replace(f.path, '^.*[/\\\\]', ''), '\\.[^.]+$', '')`;
    const cleanFileTitleSql = `coalesce(
      nullif(trim(case
        when ${rawStemSql} ~ '^.+?\\s+-\\s+.+?\\s+-\\s+([0-9]{1,2}-)?[0-9]{1,3}\\s+-\\s+'
          then regexp_replace(${rawStemSql}, '^.+?\\s+-\\s+.+?\\s+-\\s+([0-9]{1,2}-)?[0-9]{1,3}\\s+-\\s+', '')
        else regexp_replace(${rawStemSql}, '^([0-9]{1,2}[-. ])?[0-9]{1,3}([[:space:]._-]+|[[:space:]]*-[[:space:]]*)', '')
      end), ''),
      ${rawStemSql}
    )`;
    const parentDirSql = `nullif(regexp_replace(f.path, '^.*[/\\\\]([^/\\\\]+)[/\\\\][^/\\\\]+$', '\\1'), f.path)`;
    const grandDirSql = `nullif(regexp_replace(f.path, '^.*[/\\\\]([^/\\\\]+)[/\\\\][^/\\\\]+[/\\\\][^/\\\\]+$', '\\1'), f.path)`;
    const artistFolderAlbumSql = `case
      when ${parentDirSql} ~* '^(cd|disc|disk|digital[ ._\\-]*media|([0-9]{1,2}["″]?[[:space:]]*)?vinyl|cassette|tape|sacd|dvd|blu-?ray|bd|medium)[ ._\\-]*[0-9]+$'
        then case when lower(coalesce(${grandDirSql}, '')) = lower(w.title) then null else ${grandDirSql} end
      when lower(coalesce(${parentDirSql}, '')) = lower(w.title) then null
      else ${parentDirSql}
    end`;

    const baseCte = `
      with ${resolvedLikedTrackFilesCte('$1')},
      play_counts as (
        select h.work_id, h.unit_id, case when h.unit_id is null then h.item_key end as item_key, count(*)::int as plays
          from play_history h
         where h.media_type = 'track' and h.work_id is not null and ${visibleTo(2)}
         group by h.work_id, h.unit_id, case when h.unit_id is null then h.item_key end
      ),
      all_tracks as (
        select
          f.id as "fileId",
          w.id as "workId",
          paw.id as "parentWorkId",
          f.path as file_path,
          u.id as "unitId",
          coalesce(u.metadata->>'recordingMbid', te.value) as mbid,
          case when w.kind = 'album' then ae.value else w.metadata->>'albumMbid' end as "albumMbid",
          coalesce(case when w.kind = 'artist' then aae.value end, pae.value, w.metadata->>'artistMbid') as "artistMbid",
          coalesce(nullif(u.title, ''), case when w.kind = 'track' then w.title end, ${cleanFileTitleSql}) as title,
          case when w.kind = 'artist' then w.title else coalesce(nullif(w.metadata->>'artistName', ''), paw.title, 'Unknown artist') end as "artistName",
          case when w.kind = 'album' then w.title when w.kind = 'track' then w.metadata->>'albumTitle' else ${artistFolderAlbumSql} end as "albumTitle",
          w.year,
          coalesce(
            nullif(w.metadata->>'poster_path', ''),
            case
              when w.kind = 'album' and ae.value is not null then 'https://coverartarchive.org/release-group/' || ae.value || '/front-500'
              when nullif(w.metadata->>'albumMbid', '') is not null then 'https://coverartarchive.org/release-group/' || (w.metadata->>'albumMbid') || '/front-500'
            end
          ) as "coverUrl",
          coalesce(
            case when (u.metadata->>'lengthMs') ~ '^\\d+$' then (u.metadata->>'lengthMs')::int end,
            case when (w.metadata->>'lengthMs') ~ '^\\d+$' then (w.metadata->>'lengthMs')::int end,
            case when (f.facts->'mediaInfo'->>'durationSec') ~ '^\\d+(\\.\\d+)?$' then round((f.facts->'mediaInfo'->>'durationSec')::numeric * 1000)::int end
          ) as "durationMs",
          coalesce(nullif(f.facts->'mediaInfo'->>'musicFormat', ''), substring(lower(f.path) from '\\.([a-z0-9]+)$')) as "audioFormat",
          ${BIT_DEPTH_SQL} as "bitDepth",
          ${SAMPLE_RATE_SQL} as "sampleRateKhz",
          ${BITRATE_SQL} as "bitrateKbps",
          ${LOSSLESS_SQL} as lossless,
          ${HIRES_SQL} as "hiRes",
          coalesce(w.genres, '{}'::text[]) as genres,
          coalesce(pc.plays, 0)::int as plays,
          (exists (
            select 1 from music_like ml
             where ml.owner_key = $1 and ml.kind = 'track'
               and (ml.file_id = f.id or ml.target_id = ('file:' || f.id::text) or ml.target_id = f.id::text)
          ) or exists (
            select 1 from resolved_likes rf where rf.file_id = f.id
          )) as liked,
          w.added_at as "addedAt",
          coalesce(case when (u.numbering->>'disc') ~ '^\\d+$' then (u.numbering->>'disc')::int end, 1) as disc_num,
          coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int when (u.numbering->>'track') ~ '^\\d+$' then (u.numbering->>'track')::int end, 999) as track_num
        from file f
        join work w on w.id = f.work_id
        left join unit u on u.id = f.unit_ids[1]
        left join work paw on paw.id = (case when (w.metadata->>'parentWorkId') ~* '${UUID_RE}' then (w.metadata->>'parentWorkId')::uuid end)
        left join external_id ae on ae.work_id = w.id and w.kind = 'album' and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
        left join external_id te on te.work_id = w.id and w.kind = 'track' and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
        left join external_id aae on aae.work_id = w.id and w.kind = 'artist' and aae.provider = 'musicbrainz' and aae.namespace = 'artist' and aae.status = 'current'
        left join external_id pae on pae.work_id = paw.id and pae.provider = 'musicbrainz' and pae.namespace = 'artist' and pae.status = 'current'
        left join play_counts pc on pc.work_id = w.id and (
          (u.id is not null and pc.unit_id = u.id)
          or (u.id is null and pc.unit_id is null and (pc.item_key = ('file:' || f.id::text) or (w.kind = 'track' and coalesce(pc.item_key, '') not like 'file:%')))
        )
        where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'
          and ${streamable}
      )
    `;

    const where: string[] = [];
    const params: unknown[] = [ownerKey, viewerId];
    if (workIdFilter) {
      params.push(workIdFilter);
      where.push(`("workId" = $${params.length}::uuid or "parentWorkId" = $${params.length}::uuid)`);
    }
    if (q) {
      params.push(`%${q}%`);
      const p = `$${params.length}`;
      where.push(`(title ilike ${p} or "artistName" ilike ${p} or coalesce("albumTitle", '') ilike ${p})`);
    }
    if (genre) {
      params.push(genre.toLowerCase());
      where.push(`exists (select 1 from unnest(genres) g where lower(g) = $${params.length})`);
    }
    if (decade !== null) {
      params.push(decade, decade + 9);
      where.push(`year between $${params.length - 1} and $${params.length}`);
    }
    if (quality === 'hires') where.push(`"hiRes" = true`);
    else if (quality === 'lossless') where.push(`lossless = true`);
    else if (quality === 'lossy') where.push(`lossless = false`);
    if (likedOnly) where.push(`liked = true`);
    if (unplayedOnly) where.push(`plays = 0`);

    const whereSql = where.length ? `where ${where.join(' and ')}` : '';
    const d = dir === 'asc' ? 'asc' : 'desc';
    const orderSql = workIdFilter && !req.query.sort
      ? `disc_num asc, track_num asc, lower(file_path) asc, "fileId" asc`
      : sort === 'title' ? `lower(title) ${d}, lower("artistName") asc`
        : sort === 'artist' ? `lower("artistName") ${d}, lower(coalesce("albumTitle", '')) asc, disc_num asc, track_num asc`
          : sort === 'album' ? `lower(coalesce("albumTitle", '')) ${d}, disc_num asc, track_num asc`
            : sort === 'year' ? `year ${d} nulls last, lower(title) asc`
              : sort === 'plays' ? `plays ${d}, lower(title) asc`
                : sort === 'quality' ? `"hiRes" ${d}, lossless ${d}, coalesce("bitDepth", 16) ${d}, coalesce("sampleRateKhz", 44.1) ${d}, lower(title) asc`
                  : `"addedAt" ${d} nulls last, disc_num asc, track_num asc`;

    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const [itemsRes, facetsRes, genresRes] = await Promise.all([
      db.query<StudioTrack>(
        `${baseCte}
         select "fileId", "workId", "unitId", mbid, "albumMbid", "artistMbid", title, "artistName", "albumTitle",
                year, "coverUrl", "durationMs", "audioFormat", "bitDepth", "sampleRateKhz", "bitrateKbps",
                lossless, "hiRes", genres, plays, liked, "addedAt"
           from all_tracks
          ${whereSql}
          order by ${orderSql}
          limit $${limitIdx} offset $${offsetIdx}`,
        [...params, limit, offset],
      ),
      db.query<{ total: number; filtered_total: number; lossless_count: number; hires_count: number; liked_count: number; unplayed_count: number }>(
        `${baseCte}
         select
           count(*)::int as total,
           (select count(*)::int from all_tracks ${whereSql}) as filtered_total,
           count(*) filter (where lossless)::int as lossless_count,
           count(*) filter (where "hiRes")::int as hires_count,
           count(*) filter (where liked)::int as liked_count,
           count(*) filter (where plays = 0)::int as unplayed_count
         from all_tracks`,
        params,
      ),
      db.query<{ genre: string; n: number }>(
        `select g as genre, count(*)::int as n
           from work w, unnest(w.genres) g
          where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
          group by 1 order by n desc, 1 asc limit 16`,
      ),
    ]);

    const fRow = facetsRes.rows[0] ?? { total: 0, filtered_total: 0, lossless_count: 0, hires_count: 0, liked_count: 0, unplayed_count: 0 };
    return {
      items: itemsRes.rows,
      total: fRow.total,
      filteredTotal: fRow.filtered_total,
      offset,
      limit,
      facets: {
        losslessCount: fRow.lossless_count,
        hiresCount: fRow.hires_count,
        likedCount: fRow.liked_count,
        unplayedCount: fRow.unplayed_count,
        genres: genresRes.rows.map((r) => r.genre),
      },
    };
  });

  // ---------- 3. Studio Home Summary (Quick-Access 6-Tile Grid + Library Stats) ----------
  app.get('/api/music/studio/home', async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const userId = req.user?.id ?? null;
    const admin = isAdminUser(req.user);
    const streamable = streamableAudioSql('f');

    const [statsRes, playlistsRes, recentAlbumsRes] = await Promise.all([
      db.query<{
        total_tracks: number;
        lossless_tracks: number;
        hires_tracks: number;
        total_albums: number;
        total_artists: number;
        liked_count: number;
        total_playlists: number;
      }>(
        `select
           (select count(*)::int from file f join work w on w.id = f.work_id where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable}) as total_tracks,
           (select count(*)::int from file f join work w on w.id = f.work_id where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable} and ${LOSSLESS_SQL}) as lossless_tracks,
           (select count(*)::int from file f join work w on w.id = f.work_id where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable} and ${HIRES_SQL}) as hires_tracks,
           (select count(*)::int from work where kind = 'album' and added_at is not null and status = 'active') as total_albums,
           (select count(*)::int from work where kind = 'artist' and added_at is not null and status = 'active') as total_artists,
           (select count(*)::int from music_like where owner_key = $1 and kind = 'track') as liked_count,
           (select count(*)::int from music_playlist p where $3::boolean or p.is_shared = true or p.owner_id = $2::uuid or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $2::uuid)) as total_playlists`,
        [ownerKey, userId, admin],
      ),
      db.query<{ id: string; title: string; pinned: boolean; folder_name: string | null; track_count: number; cover_url: string | null; first_cover: string | null }>(
        `select p.id, p.title, p.pinned, p.folder_name, p.cover_url,
                (select count(*)::int from music_playlist_track t where t.playlist_id = p.id) as track_count,
                (select t.cover_url from music_playlist_track t where t.playlist_id = p.id and t.cover_url is not null order by t.position asc limit 1) as first_cover
           from music_playlist p
          where $2::boolean or p.is_shared = true or p.owner_id = $1::uuid
             or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1::uuid)
          order by p.pinned desc, p.updated_at desc
          limit 4`,
        [userId, admin],
      ),
      db.query<{
        work_id: string;
        mbid: string | null;
        title: string;
        artist_name: string | null;
        cover_url: string | null;
        track_count: number;
      }>(
        `select w.id as work_id, e.value as mbid, w.title, w.metadata->>'artistName' as artist_name,
                coalesce(nullif(w.metadata->>'poster_path', ''), case when e.value is not null then 'https://coverartarchive.org/release-group/' || e.value || '/front-500' end) as cover_url,
                count(f.id)::int as track_count
           from work w
           join file f on f.work_id = w.id and ${streamable}
           left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
          where w.kind = 'album' and w.added_at is not null and w.status = 'active'
          group by w.id, e.value
          order by w.added_at desc
          limit 6`,
      ),
    ]);

    const s = statsRes.rows[0]!;
    const losslessPct = s.total_tracks > 0 ? Math.round((100 * s.lossless_tracks) / s.total_tracks) : 0;

    type QuickTile = {
      kind: 'liked' | 'playlist' | 'album';
      id: string;
      title: string;
      subtitle: string;
      coverUrl: string | null;
      mbid?: string | null;
      pinned?: boolean;
    };

    const quickAccess: QuickTile[] = [];
    quickAccess.push({
      kind: 'liked',
      id: 'liked',
      title: 'Liked Songs',
      subtitle: `${s.liked_count} ${s.liked_count === 1 ? 'track' : 'tracks'}`,
      coverUrl: null,
      pinned: true,
    });
    for (const p of playlistsRes.rows) {
      if (quickAccess.length >= 6) break;
      quickAccess.push({
        kind: 'playlist',
        id: p.id,
        title: p.title,
        subtitle: `${p.track_count} ${p.track_count === 1 ? 'track' : 'tracks'}${p.folder_name ? ` · ${p.folder_name}` : ''}`,
        coverUrl: p.cover_url ?? p.first_cover ?? null,
        pinned: p.pinned,
      });
    }
    for (const a of recentAlbumsRes.rows) {
      if (quickAccess.length >= 6) break;
      quickAccess.push({
        kind: 'album',
        id: a.work_id,
        mbid: a.mbid,
        title: a.title,
        subtitle: `${a.artist_name ?? 'Album'} · ${a.track_count} tracks`,
        coverUrl: a.cover_url,
      });
    }

    return {
      stats: {
        totalTracks: s.total_tracks,
        totalAlbums: s.total_albums,
        totalArtists: s.total_artists,
        totalPlaylists: s.total_playlists,
        likedCount: s.liked_count,
        losslessPct,
        hiresCount: s.hires_tracks,
      },
      quickAccess,
    };
  });

  // ---------- 4. Playlist Studio Upgrades (Pin, Folder, Smart Rules, Acquire Missing, M3U8 Export) ----------
  app.patch<{
    Params: { id: string };
    Body: { pinned?: boolean; folderName?: string | null; smartRules?: Record<string, unknown> | null };
  }>('/api/music/playlists/:id/studio', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pinned: { type: 'boolean' },
          folderName: { type: ['string', 'null'], maxLength: 80 },
          smartRules: { type: ['object', 'null'] },
        },
      },
    },
  }, async (req, reply) => {
    const access = await canAccessPlaylist(db, req.params.id, req.user);
    if (!access.exists) return reply.code(404).send({ error: 'Playlist not found' });
    if (!access.canEdit) return reply.code(403).send({ error: 'You cannot edit this playlist' });

    const sets: string[] = [];
    const vals: unknown[] = [req.params.id];
    if (req.body.pinned !== undefined) {
      vals.push(req.body.pinned);
      sets.push(`pinned = $${vals.length}`);
    }
    if (req.body.folderName !== undefined) {
      vals.push(req.body.folderName?.trim() || null);
      sets.push(`folder_name = $${vals.length}`);
    }
    if (req.body.smartRules !== undefined) {
      vals.push(req.body.smartRules ? JSON.stringify(req.body.smartRules) : null);
      sets.push(`smart_rules = $${vals.length}::jsonb`);
    }
    if (sets.length) {
      sets.push('updated_at = now()');
      await db.query(`update music_playlist set ${sets.join(', ')} where id = $1`, vals);
      publish('activity', { kind: 'music-playlist', playlistId: req.params.id });
    }
    const { rows: [row] } = await db.query<{ id: string; pinned: boolean; folder_name: string | null; smart_rules: Record<string, unknown> | null }>(
      `select id, pinned, folder_name, smart_rules from music_playlist where id = $1`,
      [req.params.id],
    );
    return {
      id: row!.id,
      pinned: row!.pinned,
      folderName: row!.folder_name,
      smartRules: row!.smart_rules,
    };
  });

  /** One-click Muse Superpower: queue downloads (or submit approval requests for non-admin requesters) for unowned tracks in a playlist. */
  app.post<{ Params: { id: string } }>('/api/music/playlists/:id/acquire-missing', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'You do not have permission to acquire music' });
    }
    const access = await canAccessPlaylist(db, req.params.id, req.user);
    if (!access.exists) return reply.code(404).send({ error: 'Playlist not found' });
    if (!access.canView) return reply.code(403).send({ error: 'You do not have access to this playlist' });

    // Filter to entries that have a valid MusicBrainz recording/album ID AND are not already resolved to an owned audio file BEFORE applying LIMIT 25.
    const { rows: missing } = await db.query<{
      id: string;
      mbid: string | null;
      album_mbid: string | null;
      title: string;
      artist_name: string;
      album_title: string | null;
      duration_ms: number | null;
    }>(
      `select t.id, t.mbid, t.album_mbid, t.title, t.artist_name, t.album_title, t.duration_ms
         from music_playlist_track t
        where t.playlist_id = $1
          and t.file_id is null
          and (t.mbid ~* $2 or t.album_mbid ~* $2)
          and not exists (
            select 1
              from file f
              join work w on w.id = f.work_id and w.status = 'active' and w.added_at is not null and w.kind in ('album', 'track')
              left join unit un on un.id = f.unit_ids[1]
              left join external_id te on te.work_id = w.id and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
              left join external_id ae on ae.work_id = w.id and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
             where ${streamableAudioSql('f')}
               and (
                 (t.mbid is not null and (lower(te.value) = lower(t.mbid) or lower(un.metadata->>'recordingMbid') = lower(t.mbid)))
                 or (t.work_id is not null and w.id = t.work_id and (w.kind = 'track' or lower(coalesce(un.title, '')) = lower(t.title)))
                 or (t.album_mbid is not null and lower(ae.value) = lower(t.album_mbid) and lower(coalesce(un.title, '')) = lower(t.title))
               )
          )
        order by t.position asc
        limit 25`,
      [req.params.id, UUID_RE],
    );
    if (!missing.length) {
      return { totalMissing: 0, queued: 0, requested: 0, skipped: 0, errors: [] as string[] };
    }

    const adminDirect = isAdminUser(req.user);
    const { rows: [root] } = adminDirect
      ? await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`)
      : { rows: [] as { id: string }[] };
    let queued = 0;
    let requested = 0;
    let skipped = 0;
    const errors: string[] = [];
    const seenAlbums = new Set<string>();

    for (const t of missing) {
      try {
        const hasRec = Boolean(t.mbid && UUID_TEST.test(t.mbid));
        const hasAlb = Boolean(t.album_mbid && UUID_TEST.test(t.album_mbid));
        if (!hasRec && hasAlb) {
          const key = t.album_mbid!.toLowerCase();
          if (seenAlbums.has(key)) {
            skipped++;
            continue;
          }
          seenAlbums.add(key);
        }

        if (adminDirect) {
          const workId = hasRec
            ? await addTrack(db, mb, t.mbid!, root?.id ?? null, {
              title: t.title,
              artistName: t.artist_name,
              albumTitle: t.album_title,
              albumMbid: hasAlb ? t.album_mbid : null,
              lengthMs: t.duration_ms,
            })
            : await addAlbum(db, mb, t.album_mbid!, root?.id ?? null);
          await db.query(`update music_playlist_track set work_id = coalesce(work_id, $2) where id = $1`, [t.id, workId]);
          queued++;
        } else {
          // Non-admin household members go through the standard music request & approval policy.
          const res = await createMusicRequest(db, f, req.user, {
            type: hasRec ? 'track' : 'album',
            mbid: hasRec ? t.mbid! : t.album_mbid!,
            title: t.title,
            artistName: t.artist_name,
            albumTitle: t.album_title ?? undefined,
            albumMbid: hasAlb ? t.album_mbid! : undefined,
            note: `Requested from playlist “${access.title}”`,
          });
          if (res.code === 409) {
            skipped++;
          } else if (res.code >= 400) {
            const msg = typeof (res.body as { error?: unknown })?.error === 'string'
              ? (res.body as { error: string }).error
              : `HTTP ${res.code}`;
            errors.push(`${t.title}: ${msg}`);
          } else {
            const body = res.body as { status?: string; workId?: string };
            if (body.workId) {
              await db.query(`update music_playlist_track set work_id = coalesce(work_id, $2) where id = $1`, [t.id, body.workId]);
            }
            if (body.status === 'approved') queued++;
            else requested++;
          }
        }
      } catch (err) {
        errors.push(`${t.title}: ${(err as Error).message}`);
      }
    }

    return { totalMissing: missing.length, queued, requested, skipped, errors };
  });

  /** Export any playlist as Extended M3U8. */
  app.get<{ Params: { id: string } }>('/api/music/playlists/:id/export.m3u8', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } } },
  }, async (req, reply) => {
    const access = await canAccessPlaylist(db, req.params.id, req.user);
    if (!access.exists) return reply.code(404).send({ error: 'Playlist not found' });
    if (!access.canView) return reply.code(403).send({ error: 'You do not have access to this playlist' });

    const { rows } = await db.query<{ title: string; artist_name: string; duration_ms: number | null; file_path: string | null }>(
      `select t.title, t.artist_name, t.duration_ms, coalesce(f.path, rf.path) as file_path
         from music_playlist_track t
         left join file f on f.id = t.file_id
         left join lateral (
           select f2.path
             from file f2
             join work w on w.id = f2.work_id and w.status = 'active' and w.added_at is not null and w.kind in ('album', 'track')
             left join unit un on un.id = f2.unit_ids[1]
             left join external_id te on te.work_id = w.id and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
             left join external_id ae on ae.work_id = w.id and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
            where t.file_id is null
              and ${streamableAudioSql('f2')}
              and (
                (t.mbid is not null and (lower(te.value) = lower(t.mbid) or lower(un.metadata->>'recordingMbid') = lower(t.mbid)))
                or (t.work_id is not null and w.id = t.work_id and (w.kind = 'track' or lower(coalesce(un.title, '')) = lower(t.title)))
                or (t.album_mbid is not null and lower(ae.value) = lower(t.album_mbid) and lower(coalesce(un.title, '')) = lower(t.title))
              )
            order by f2.size desc
            limit 1
         ) rf on true
        where t.playlist_id = $1
        order by t.position asc, t.added_at asc`,
      [req.params.id],
    );
    const body = formatM3u8(
      access.title,
      rows.map((r) => ({ title: r.title, artistName: r.artist_name, durationMs: r.duration_ms, filePath: r.file_path })),
    );
    reply.header('content-type', 'audio/x-mpegurl; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${sanitizeM3uFilename(access.title)}"`);
    return reply.send(body);
  });
}
