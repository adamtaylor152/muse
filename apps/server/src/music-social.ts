// Collaborative / shared music playlists and live household "Listening now" presence.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can, type User } from './auth.ts';
import { publish } from './jobs.ts';
import { streamableAudioSql } from './music.ts';
import { spotifyOpenUrl } from './music-spotify.ts';

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const PLAYLIST_COLS = `p.id, p.owner_id, u.username as owner_name, p.title, p.description,
              p.collaborative, p.is_shared, p.share_token, p.cover_url, p.pinned, p.folder_name, p.smart_rules,
              p.external_source, p.external_id, p.created_at, p.updated_at`;
const newShareToken = () => randomBytes(12).toString('base64url');

export type PlaylistTrackInput = {
  workId?: string | null;
  fileId?: string | null;
  mbid?: string | null;
  albumMbid?: string | null;
  title: string;
  artistName: string;
  albumTitle?: string | null;
  coverUrl?: string | null;
  durationMs?: number | null;
};

type PlaylistRow = {
  id: string;
  owner_id: string | null;
  owner_name: string | null;
  title: string;
  description: string | null;
  collaborative: boolean;
  is_shared: boolean;
  share_token: string | null;
  cover_url: string | null;
  pinned?: boolean;
  folder_name?: string | null;
  smart_rules?: Record<string, unknown> | null;
  external_source?: string | null;
  external_id?: string | null;
  created_at: string;
  updated_at: string;
};

type MemberRow = {
  user_id: string;
  username: string;
  avatar: string | null;
  role: 'editor' | 'viewer';
  added_at: string;
};

type TrackRow = {
  id: string;
  position: number;
  work_id: string | null;
  file_id: string | null;
  mbid: string | null;
  album_mbid: string | null;
  title: string;
  artist_name: string;
  album_title: string | null;
  cover_url: string | null;
  duration_ms: number | null;
  spotify_id: string | null;
  explicit: boolean;
  added_by: string | null;
  added_by_name: string | null;
  added_at: string;
};

const isAdminUser = (user: User | undefined) => !user || can(user, 'admin');

async function resolveAccess(
  db: pg.Pool,
  playlist: PlaylistRow,
  user: User | undefined,
): Promise<{ canView: boolean; canEdit: boolean; canManage: boolean }> {
  const admin = isAdminUser(user);
  const isOwner = Boolean(user && playlist.owner_id === user.id);
  if (admin || isOwner) return { canView: true, canEdit: true, canManage: true };
  if (!user) return { canView: playlist.is_shared, canEdit: false, canManage: false };
  const { rows: [m] } = await db.query<{ role: 'editor' | 'viewer' }>(
    `select role from music_playlist_member where playlist_id = $1 and user_id = $2`,
    [playlist.id, user.id],
  );
  const canView = playlist.is_shared || Boolean(m);
  const canEdit = (playlist.collaborative && playlist.is_shared) || m?.role === 'editor';
  return { canView, canEdit, canManage: false };
}

async function fetchPlaylistDetail(db: pg.Pool, playlist: PlaylistRow, user: User | undefined) {
  const [access, membersRes, tracksRes] = await Promise.all([
    resolveAccess(db, playlist, user),
    db.query<MemberRow>(
      `select m.user_id, u.username, u.avatar, m.role, m.added_at
         from music_playlist_member m
         join app_user u on u.id = m.user_id
        where m.playlist_id = $1
        order by m.added_at asc`,
      [playlist.id],
    ),
    db.query<TrackRow>(
      `select t.id, t.position,
              coalesce(t.work_id, rf.work_id) as work_id,
              coalesce(t.file_id, rf.file_id) as file_id,
              t.mbid, t.album_mbid,
              t.title, t.artist_name, t.album_title, t.cover_url, t.duration_ms,
              t.spotify_id, t.explicit,
              t.added_by, u.username as added_by_name, t.added_at
         from music_playlist_track t
         left join app_user u on u.id = t.added_by
         left join lateral (
           select f.id as file_id, f.work_id
             from file f
             join work w on w.id = f.work_id and w.status = 'active' and w.added_at is not null and w.kind in ('album', 'track')
             left join unit un on un.id = f.unit_ids[1]
             left join external_id te on te.work_id = w.id and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
             left join external_id ae on ae.work_id = w.id and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
            where t.file_id is null
              and ${streamableAudioSql('f')}
              and (
                (t.mbid is not null and (lower(te.value) = lower(t.mbid) or lower(un.metadata->>'recordingMbid') = lower(t.mbid)))
                or (t.work_id is not null and w.id = t.work_id and (w.kind = 'track' or lower(coalesce(un.title, '')) = lower(t.title)))
                or (t.album_mbid is not null and lower(ae.value) = lower(t.album_mbid) and lower(coalesce(un.title, '')) = lower(t.title))
              )
            order by f.size desc
            limit 1
         ) rf on true
        where t.playlist_id = $1
        order by t.position asc, t.added_at asc, t.id asc`,
      [playlist.id],
    ),
  ]);
  const artwork: string[] = [];
  if (playlist.cover_url) artwork.push(playlist.cover_url);
  for (const t of tracksRes.rows) {
    if (t.cover_url && !artwork.includes(t.cover_url)) {
      artwork.push(t.cover_url);
      if (artwork.length >= 4) break;
    }
  }
  return {
    id: playlist.id,
    ownerId: playlist.owner_id,
    ownerName: playlist.owner_name ?? 'Household',
    title: playlist.title,
    description: playlist.description,
    collaborative: playlist.collaborative,
    isShared: playlist.is_shared,
    shareToken: playlist.share_token,
    coverUrl: playlist.cover_url,
    pinned: Boolean(playlist.pinned),
    folderName: playlist.folder_name ?? null,
    smartRules: playlist.smart_rules ?? null,
    externalSource: playlist.external_source ?? null,
    externalId: playlist.external_id ?? null,
    spotifyUrl: playlist.external_source === 'spotify' ? spotifyOpenUrl('playlist', playlist.external_id) : null,
    artwork,
    trackCount: tracksRes.rows.length,
    createdAt: playlist.created_at,
    updatedAt: playlist.updated_at,
    canEdit: access.canEdit,
    canManage: access.canManage,
    collaborators: membersRes.rows.map((m) => ({
      userId: m.user_id,
      username: m.username,
      avatar: m.avatar,
      role: m.role,
      addedAt: m.added_at,
    })),
    tracks: tracksRes.rows.map((t) => ({
      id: t.id,
      position: t.position,
      workId: t.work_id,
      fileId: t.file_id,
      mbid: t.mbid,
      albumMbid: t.album_mbid,
      title: t.title,
      artistName: t.artist_name,
      albumTitle: t.album_title,
      coverUrl: t.cover_url,
      durationMs: t.duration_ms,
      spotifyId: t.spotify_id,
      spotifyUrl: spotifyOpenUrl('track', t.spotify_id),
      explicit: Boolean(t.explicit),
      addedBy: t.added_by,
      addedByName: t.added_by_name,
      addedAt: t.added_at,
    })),
  };
}

const trackInputSchema = {
  type: 'object',
  required: ['title', 'artistName'],
  additionalProperties: false,
  properties: {
    workId: { type: ['string', 'null'], format: 'uuid' },
    fileId: { type: ['string', 'null'], format: 'uuid' },
    mbid: { type: ['string', 'null'], maxLength: 64 },
    albumMbid: { type: ['string', 'null'], maxLength: 64 },
    title: { type: 'string', minLength: 1, maxLength: 300 },
    artistName: { type: 'string', minLength: 1, maxLength: 300 },
    albumTitle: { type: ['string', 'null'], maxLength: 300 },
    coverUrl: { type: ['string', 'null'], maxLength: 500 },
    durationMs: { type: ['integer', 'null'], minimum: 0 },
  },
};

export function musicSocialRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  // List all playlists visible to the current user (owned, invited, or shared with household).
  app.get('/api/music/playlists', async (req) => {
    const userId = req.user?.id ?? null;
    const admin = isAdminUser(req.user);
    const { rows } = await db.query<
      PlaylistRow & { track_count: number; covers: string[] | null; member_role: string | null; collab_count: number }
    >(
      `select ${PLAYLIST_COLS},
              (select count(*)::int from music_playlist_track t where t.playlist_id = p.id) as track_count,
              (select array_agg(c) from (
                 select distinct t.cover_url as c
                   from music_playlist_track t
                  where t.playlist_id = p.id and t.cover_url is not null
                  limit 4
               ) sub) as covers,
              (select count(*)::int from music_playlist_member m where m.playlist_id = p.id) as collab_count,
              (select m.role from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1::uuid) as member_role
         from music_playlist p
         left join app_user u on u.id = p.owner_id
        where $2::boolean
           or p.is_shared = true
           or p.owner_id = $1::uuid
           or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1::uuid)
        order by p.pinned desc, p.updated_at desc, p.created_at desc`,
      [userId, admin],
    );
    return {
      playlists: rows.map((p) => {
        const isOwner = Boolean(userId && p.owner_id === userId);
        const canManage = admin || isOwner;
        const canEdit = canManage || (p.collaborative && p.is_shared) || p.member_role === 'editor';
        const artwork = [...new Set([p.cover_url, ...(p.covers ?? [])].filter((v): v is string => Boolean(v)))].slice(0, 4);
        return {
          id: p.id,
          ownerId: p.owner_id,
          ownerName: p.owner_name ?? 'Household',
          title: p.title,
          description: p.description,
          collaborative: p.collaborative,
          isShared: p.is_shared,
          shareToken: p.share_token,
          coverUrl: p.cover_url,
          pinned: Boolean(p.pinned),
          folderName: p.folder_name ?? null,
          smartRules: p.smart_rules ?? null,
          externalSource: p.external_source ?? null,
          externalId: p.external_id ?? null,
          spotifyUrl: p.external_source === 'spotify' ? spotifyOpenUrl('playlist', p.external_id) : null,
          artwork,
          trackCount: p.track_count,
          collaboratorCount: p.collab_count,
          createdAt: p.created_at,
          updatedAt: p.updated_at,
          canEdit,
          canManage,
        };
      }),
    };
  });

  // Create a new shared or collaborative playlist (optionally seeded with tracks, e.g. from the Play Queue).
  app.post<{
    Body: {
      title: string;
      description?: string | null;
      collaborative?: boolean;
      isShared?: boolean;
      coverUrl?: string | null;
      tracks?: PlaylistTrackInput[];
    };
  }>('/api/music/playlists', {
    schema: {
      body: {
        type: 'object',
        required: ['title'],
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 160 },
          description: { type: ['string', 'null'], maxLength: 1000 },
          collaborative: { type: 'boolean' },
          isShared: { type: 'boolean' },
          coverUrl: { type: ['string', 'null'], maxLength: 500 },
          tracks: { type: 'array', maxItems: 500, items: trackInputSchema },
        },
      },
    },
  }, async (req, reply) => {
    const ownerId = req.user?.id ?? null;
    const shareToken = newShareToken();
    const collaborative = req.body.collaborative ?? false;
    const isShared = req.body.isShared ?? true;
    const client = await db.connect();
    let created: PlaylistRow;
    try {
      await client.query('begin');
      const { rows: [p] } = await client.query<PlaylistRow>(
        `insert into music_playlist (owner_id, title, description, collaborative, is_shared, share_token, cover_url)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id, owner_id, null::text as owner_name, title, description, collaborative, is_shared, share_token, cover_url, pinned, folder_name, smart_rules, created_at, updated_at`,
        [ownerId, req.body.title.trim(), req.body.description?.trim() || null, collaborative, isShared, shareToken, req.body.coverUrl ?? null],
      );
      created = p!;
      const tracks = req.body.tracks ?? [];
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i]!;
        await client.query(
          `insert into music_playlist_track
             (playlist_id, position, work_id, file_id, mbid, album_mbid, title, artist_name, album_title, cover_url, duration_ms, added_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            created.id, i, t.workId ?? null, t.fileId ?? null, t.mbid ?? null, t.albumMbid ?? null,
            t.title.trim(), t.artistName.trim(), t.albumTitle ?? null, t.coverUrl ?? null, t.durationMs ?? null, ownerId,
          ],
        );
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    created.owner_name = req.user?.username ?? null;
    publish('activity', { kind: 'music-playlist', playlistId: created.id });
    return reply.code(201).send(await fetchPlaylistDetail(db, created, req.user));
  });

  // Open a shared playlist by its share token (must be registered before /:id).
  app.get<{ Params: { token: string } }>('/api/music/playlists/shared/:token', {
    schema: { params: { type: 'object', properties: { token: { type: 'string', minLength: 6, maxLength: 64 } } } },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p
         left join app_user u on u.id = p.owner_id
        where p.share_token = $1`,
      [req.params.token],
    );
    // The link dies when the owner stops sharing (members and the owner can still open it).
    if (!p || !(await resolveAccess(db, p, req.user)).canView) return reply.code(404).send({ error: 'Shared playlist not found' });
    return fetchPlaylistDetail(db, p, req.user);
  });

  // Copy/fork a shared playlist into the current user's own playlists.
  app.post<{ Params: { token: string }; Body?: { title?: string } }>('/api/music/playlists/shared/:token/copy', {
    schema: {
      params: { type: 'object', properties: { token: { type: 'string', minLength: 6, maxLength: 64 } } },
      body: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 160 } } },
    },
  }, async (req, reply) => {
    const { rows: [src] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p
         left join app_user u on u.id = p.owner_id
        where p.share_token = $1`,
      [req.params.token],
    );
    if (!src || !(await resolveAccess(db, src, req.user)).canView) return reply.code(404).send({ error: 'Shared playlist not found' });
    const ownerId = req.user?.id ?? null;
    const title = req.body?.title?.trim() || `${src.title} (Copy)`;
    const client = await db.connect();
    let created: PlaylistRow;
    try {
      await client.query('begin');
      const { rows: [p] } = await client.query<PlaylistRow>(
        `insert into music_playlist (owner_id, title, description, collaborative, is_shared, share_token, cover_url)
         values ($1, $2, $3, false, true, $4, $5)
         returning id, owner_id, null::text as owner_name, title, description, collaborative, is_shared, share_token, cover_url, pinned, folder_name, smart_rules, created_at, updated_at`,
        [ownerId, title, src.description, newShareToken(), src.cover_url],
      );
      created = p!;
      await client.query(
        `insert into music_playlist_track
           (playlist_id, position, work_id, file_id, mbid, album_mbid, title, artist_name, album_title, cover_url, duration_ms, added_by)
         select $1, position, work_id, file_id, mbid, album_mbid, title, artist_name, album_title, cover_url, duration_ms, $2
           from music_playlist_track
          where playlist_id = $3
          order by position asc`,
        [created.id, ownerId, src.id],
      );
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    created.owner_name = req.user?.username ?? null;
    publish('activity', { kind: 'music-playlist', playlistId: created.id });
    return reply.code(201).send(await fetchPlaylistDetail(db, created, req.user));
  });

  // Get playlist details, tracks, and collaborators.
  app.get<{ Params: { id: string } }>('/api/music/playlists/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } } },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p
         left join app_user u on u.id = p.owner_id
        where p.id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canView) return reply.code(403).send({ error: 'You do not have access to this playlist' });
    return fetchPlaylistDetail(db, p, req.user);
  });

  // Update playlist metadata or collaboration/share settings (owner or admin).
  app.patch<{
    Params: { id: string };
    Body: { title?: string; description?: string | null; collaborative?: boolean; isShared?: boolean; coverUrl?: string | null; rotateShareToken?: boolean };
  }>('/api/music/playlists/:id', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 160 },
          description: { type: ['string', 'null'], maxLength: 1000 },
          collaborative: { type: 'boolean' },
          isShared: { type: 'boolean' },
          coverUrl: { type: ['string', 'null'], maxLength: 500 },
          rotateShareToken: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p
         left join app_user u on u.id = p.owner_id
        where p.id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canManage) return reply.code(403).send({ error: 'Only the playlist owner or an admin can edit playlist settings' });

    const nextTitle = req.body.title !== undefined ? req.body.title.trim() : p.title;
    const nextDesc = req.body.description !== undefined ? (req.body.description?.trim() || null) : p.description;
    const nextCollab = req.body.collaborative !== undefined ? req.body.collaborative : p.collaborative;
    const nextShared = req.body.isShared !== undefined ? req.body.isShared : p.is_shared;
    const nextCover = req.body.coverUrl !== undefined ? req.body.coverUrl : p.cover_url;
    const nextToken = req.body.rotateShareToken ? newShareToken() : (p.share_token ?? newShareToken());

    const { rows: [updated] } = await db.query<PlaylistRow>(
      `update music_playlist
          set title = $2, description = $3, collaborative = $4, is_shared = $5, cover_url = $6, share_token = $7, updated_at = now()
        where id = $1
        returning id, owner_id, $8::text as owner_name, title, description, collaborative, is_shared, share_token, cover_url, pinned, folder_name, smart_rules, external_source, external_id, created_at, updated_at`,
      [p.id, nextTitle, nextDesc, nextCollab, nextShared, nextCover, nextToken, p.owner_name],
    );
    publish('activity', { kind: 'music-playlist', playlistId: p.id });
    return fetchPlaylistDetail(db, updated!, req.user);
  });

  // Delete a playlist (owner or admin).
  app.delete<{ Params: { id: string } }>('/api/music/playlists/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } } },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select id, owner_id, null::text as owner_name, title, description, collaborative, is_shared, share_token, cover_url, created_at, updated_at
         from music_playlist where id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canManage) return reply.code(403).send({ error: 'Only the playlist owner or an admin can delete this playlist' });
    await db.query(`delete from music_playlist where id = $1`, [p.id]);
    publish('activity', { kind: 'music-playlist', playlistId: p.id });
    return reply.code(204).send();
  });

  // Add one or more tracks to a playlist (owner, admin, explicit editor, or any household member if collaborative).
  app.post<{ Params: { id: string }; Body: PlaylistTrackInput | { tracks: PlaylistTrackInput[] } }>('/api/music/playlists/:id/tracks', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } },
      body: {
        oneOf: [
          trackInputSchema,
          { type: 'object', required: ['tracks'], additionalProperties: false, properties: { tracks: { type: 'array', minItems: 1, maxItems: 500, items: trackInputSchema } } },
        ],
      },
    },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p left join app_user u on u.id = p.owner_id where p.id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canEdit) return reply.code(403).send({ error: 'This playlist is not open for collaborative edits' });

    const items = 'tracks' in req.body ? req.body.tracks : [req.body];
    const addedBy = req.user?.id ?? null;
    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [posRow] } = await client.query<{ next_pos: number }>(
        `select coalesce(max(position), -1) + 1 as next_pos from music_playlist_track where playlist_id = $1`,
        [p.id],
      );
      let pos = posRow?.next_pos ?? 0;
      for (const t of items) {
        await client.query(
          `insert into music_playlist_track
             (playlist_id, position, work_id, file_id, mbid, album_mbid, title, artist_name, album_title, cover_url, duration_ms, added_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            p.id, pos++, t.workId ?? null, t.fileId ?? null, t.mbid ?? null, t.albumMbid ?? null,
            t.title.trim(), t.artistName.trim(), t.albumTitle ?? null, t.coverUrl ?? null, t.durationMs ?? null, addedBy,
          ],
        );
      }
      await client.query(`update music_playlist set updated_at = now() where id = $1`, [p.id]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    publish('activity', { kind: 'music-playlist', playlistId: p.id });
    return reply.code(201).send(await fetchPlaylistDetail(db, p, req.user));
  });

  // Remove a track from a playlist and compact positions.
  app.delete<{ Params: { id: string; trackId: string } }>('/api/music/playlists/:id/tracks/:trackId', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string', pattern: UUID_RE }, trackId: { type: 'string', pattern: UUID_RE } },
      },
    },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p left join app_user u on u.id = p.owner_id where p.id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canEdit) return reply.code(403).send({ error: 'You cannot edit tracks in this playlist' });

    const client = await db.connect();
    try {
      await client.query('begin');
      const del = await client.query(`delete from music_playlist_track where id = $1 and playlist_id = $2`, [req.params.trackId, p.id]);
      if (!del.rowCount) {
        await client.query('rollback');
        return reply.code(404).send({ error: 'Track not in playlist' });
      }
      await client.query(
        `with ordered as (
           select id, row_number() over (order by position asc, added_at asc) - 1 as new_pos
             from music_playlist_track where playlist_id = $1
         )
         update music_playlist_track t set position = o.new_pos from ordered o where t.id = o.id`,
        [p.id],
      );
      await client.query(`update music_playlist set updated_at = now() where id = $1`, [p.id]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    publish('activity', { kind: 'music-playlist', playlistId: p.id });
    return fetchPlaylistDetail(db, p, req.user);
  });

  // Reorder tracks inside a playlist.
  app.put<{ Params: { id: string }; Body: { trackIds: string[] } }>('/api/music/playlists/:id/reorder', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } },
      body: {
        type: 'object',
        required: ['trackIds'],
        additionalProperties: false,
        properties: { trackIds: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'string', pattern: UUID_RE } } },
      },
    },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p left join app_user u on u.id = p.owner_id where p.id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canEdit) return reply.code(403).send({ error: 'You cannot reorder tracks in this playlist' });

    const client = await db.connect();
    try {
      await client.query('begin');
      for (let i = 0; i < req.body.trackIds.length; i++) {
        await client.query(`update music_playlist_track set position = $3 where id = $1 and playlist_id = $2`, [req.body.trackIds[i], p.id, i]);
      }
      await client.query(`update music_playlist set updated_at = now() where id = $1`, [p.id]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    publish('activity', { kind: 'music-playlist', playlistId: p.id });
    return fetchPlaylistDetail(db, p, req.user);
  });

  // Manage explicit collaborators (owner or admin).
  app.post<{ Params: { id: string }; Body: { userId: string; role?: 'editor' | 'viewer' } }>('/api/music/playlists/:id/collaborators', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } },
      body: {
        type: 'object',
        required: ['userId'],
        additionalProperties: false,
        properties: { userId: { type: 'string', pattern: UUID_RE }, role: { enum: ['editor', 'viewer'] } },
      },
    },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p left join app_user u on u.id = p.owner_id where p.id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canManage) return reply.code(403).send({ error: 'Only the playlist owner or an admin can invite collaborators' });
    const { rows: [u] } = await db.query<{ id: string }>(`select id from app_user where id = $1`, [req.body.userId]);
    if (!u) return reply.code(404).send({ error: 'User not found' });
    await db.query(
      `insert into music_playlist_member (playlist_id, user_id, role) values ($1, $2, $3)
       on conflict (playlist_id, user_id) do update set role = excluded.role`,
      [p.id, req.body.userId, req.body.role ?? 'editor'],
    );
    await db.query(`update music_playlist set updated_at = now() where id = $1`, [p.id]);
    return fetchPlaylistDetail(db, p, req.user);
  });

  app.delete<{ Params: { id: string; userId: string } }>('/api/music/playlists/:id/collaborators/:userId', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string', pattern: UUID_RE }, userId: { type: 'string', pattern: UUID_RE } },
      },
    },
  }, async (req, reply) => {
    const { rows: [p] } = await db.query<PlaylistRow>(
      `select ${PLAYLIST_COLS}
         from music_playlist p left join app_user u on u.id = p.owner_id where p.id = $1`,
      [req.params.id],
    );
    if (!p) return reply.code(404).send({ error: 'Playlist not found' });
    const access = await resolveAccess(db, p, req.user);
    if (!access.canManage) return reply.code(403).send({ error: 'Only the playlist owner or an admin can remove collaborators' });
    await db.query(`delete from music_playlist_member where playlist_id = $1 and user_id = $2`, [p.id, req.params.userId]);
    await db.query(`update music_playlist set updated_at = now() where id = $1`, [p.id]);
    return fetchPlaylistDetail(db, p, req.user);
  });

  // Household member list for collaborator picker (non-secret usernames & avatars only).
  app.get('/api/music/household', async () => {
    const { rows } = await db.query<{ id: string; username: string; avatar: string | null }>(
      `select id, username, avatar from app_user order by username asc`,
    );
    return { users: rows };
  });

  // Live "Listening now" presence heartbeat from the in-app Music Player.
  app.post<{
    Body: {
      active?: boolean;
      title?: string;
      artistName?: string;
      albumTitle?: string | null;
      coverUrl?: string | null;
      fileId?: string | null;
      mbid?: string | null;
      progressSec?: number;
      durationSec?: number | null;
      isPlaying?: boolean;
    };
  }>('/api/music/listening', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          active: { type: 'boolean' },
          title: { type: 'string', minLength: 1, maxLength: 300 },
          artistName: { type: 'string', minLength: 1, maxLength: 300 },
          albumTitle: { type: ['string', 'null'], maxLength: 300 },
          coverUrl: { type: ['string', 'null'], maxLength: 500 },
          fileId: { type: ['string', 'null'], format: 'uuid' },
          mbid: { type: ['string', 'null'], maxLength: 64 },
          progressSec: { type: 'number', minimum: 0 },
          durationSec: { type: ['number', 'null'], minimum: 0 },
          isPlaying: { type: 'boolean' },
        },
      },
    },
  }, async (req) => {
    const userId = req.user?.id;
    if (!userId) return { ok: true, recorded: false };
    if (req.body.active === false || !req.body.title || !req.body.artistName) {
      await db.query(`delete from music_listening_state where user_id = $1`, [userId]);
      publish('activity', { kind: 'music-listening', userId, active: false });
      return { ok: true, active: false };
    }
    await db.query(
      `insert into music_listening_state
         (user_id, title, artist_name, album_title, cover_url, file_id, mbid, progress_sec, duration_sec, is_playing, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
       on conflict (user_id) do update set
         title = excluded.title,
         artist_name = excluded.artist_name,
         album_title = excluded.album_title,
         cover_url = excluded.cover_url,
         file_id = excluded.file_id,
         mbid = excluded.mbid,
         progress_sec = excluded.progress_sec,
         duration_sec = excluded.duration_sec,
         is_playing = excluded.is_playing,
         updated_at = now()`,
      [
        userId,
        req.body.title.trim(),
        req.body.artistName.trim(),
        req.body.albumTitle ?? null,
        req.body.coverUrl ?? null,
        req.body.fileId ?? null,
        req.body.mbid ?? null,
        req.body.progressSec ?? 0,
        req.body.durationSec ?? null,
        req.body.isPlaying ?? true,
      ],
    );
    publish('activity', { kind: 'music-listening', userId, active: true });
    return { ok: true, active: true };
  });

  // Live "Listening now" household activity feed (active in-app listeners from the last 120s).
  app.get('/api/music/listening', async () => {
    const { rows } = await db.query<{
      user_id: string;
      username: string;
      avatar: string | null;
      title: string;
      artist_name: string;
      album_title: string | null;
      cover_url: string | null;
      file_id: string | null;
      mbid: string | null;
      progress_sec: number;
      duration_sec: number | null;
      is_playing: boolean;
      updated_at: string;
    }>(
      `select s.user_id, u.username, u.avatar, s.title, s.artist_name, s.album_title, s.cover_url,
              s.file_id, s.mbid, s.progress_sec, s.duration_sec, s.is_playing, s.updated_at
         from music_listening_state s
         join app_user u on u.id = s.user_id
        where s.updated_at > now() - interval '2 minutes'
        order by s.is_playing desc, s.updated_at desc`,
    );
    return {
      listeners: rows.map((r) => ({
        userId: r.user_id,
        username: r.username,
        avatar: r.avatar,
        title: r.title,
        artistName: r.artist_name,
        albumTitle: r.album_title,
        coverUrl: r.cover_url,
        fileId: r.file_id,
        mbid: r.mbid,
        progressSec: r.progress_sec,
        durationSec: r.duration_sec,
        isPlaying: r.is_playing,
        updatedAt: r.updated_at,
      })),
    };
  });
}
