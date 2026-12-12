// Music Library Automation & Discovery Depth:
// 1. Automatic Concert Alerts for library artists (city/country matching, deduped notifications)
// 2. ListenBrainz Weekly Exploration & Weekly Jams auto-import into Muse 360 playlists
// 3. Smart Duplicate Track & Album Deduplicator (quality-ranked keep vs Recycle Bin cleanup)
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import type { Aggregator } from '@muse/cache';
import type { Fetch } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { recycle } from './acquire.ts';
import { can } from './auth.ts';
import { getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { listenBrainz } from './music.ts';
import { classifyAudioQuality, type AudioQualityTier } from './music-power.ts';
import { sendNotification } from './routes-people.ts';

const newShareToken = () => randomBytes(12).toString('base64url');

// ---------- 1. Automatic Concert Alerts ----------
export type ConcertAlertConfig = {
  enabled: boolean;
  city: string;
  country: string;
  lastCheckedAt: string | null;
  lastMatches: number;
};

const DEFAULT_CONCERT_CFG: ConcertAlertConfig = {
  enabled: false,
  city: '',
  country: '',
  lastCheckedAt: null,
  lastMatches: 0,
};

export async function getConcertAlertConfig(db: pg.Pool): Promise<ConcertAlertConfig> {
  const saved = await getSetting<Partial<ConcertAlertConfig>>(db, 'music.concertAlerts');
  return { ...DEFAULT_CONCERT_CFG, ...(saved ?? {}) };
}

export function matchesConcertLocation(
  ev: { city?: string | null; address?: string | null; venue?: string | null },
  cfg: Pick<ConcertAlertConfig, 'city' | 'country'>,
): boolean {
  const wantCity = cfg.city.trim().toLowerCase();
  const wantCountry = cfg.country.trim().toLowerCase();
  if (!wantCity && !wantCountry) return true;
  const hay = `${ev.city ?? ''} ${ev.address ?? ''} ${ev.venue ?? ''}`.toLowerCase();
  if (wantCity && !hay.includes(wantCity)) return false;
  if (wantCountry && !hay.includes(wantCountry)) return false;
  return true;
}

export async function runConcertAlertsCheck(
  db: pg.Pool,
  agg?: Aggregator,
  f?: Fetch,
  opts: { force?: boolean } = {},
): Promise<{ checkedArtists: number; newAlerts: number; skipped?: string }> {
  const cfg = await getConcertAlertConfig(db);
  if (!opts.force && !cfg.enabled) return { checkedArtists: 0, newAlerts: 0, skipped: 'disabled' };
  if (!agg) return { checkedArtists: 0, newAlerts: 0, skipped: 'no-aggregator' };

  const { rows: artists } = await db.query<{ mbid: string; title: string }>(
    `select distinct e.value as mbid, w.title
       from work w
       join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current'
      where w.kind = 'artist' and w.added_at is not null and w.status = 'active'
      order by w.title asc
      limit 40`,
  );

  let newAlerts = 0;
  for (const artist of artists) {
    const res = await agg.artistEvents(artist.mbid).catch(() => undefined);
    const events = (res?.upcoming ?? []).filter((ev) => !ev.cancelled);
    for (const ev of events) {
      if (!matchesConcertLocation(ev, cfg)) continue;
      const eventKey = `${artist.mbid}:${ev.date ?? 'tbd'}:${(ev.venue ?? ev.name).toLowerCase().slice(0, 80)}`;
      const ins = await db.query(
        `insert into music_concert_alert (event_key, artist_mbid, artist_name, event_name, event_date, venue, city, country, url)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (event_key) do nothing
         returning event_key`,
        [eventKey, artist.mbid, artist.title, ev.name, ev.date ?? null, ev.venue ?? null, ev.city ?? null, ev.address ?? null, `/#/music/artist/${artist.mbid}`],
      );
      if (!ins.rowCount) continue;
      newAlerts++;
      const where = [ev.venue, ev.city].filter(Boolean).join(', ');
      const msg = `${artist.title} announced a show${where ? ` at ${where}` : ''}${ev.date ? ` (${ev.date})` : ''}`;
      await logActivity(db, { kind: 'music.concert_alert', message: msg });
      await sendNotification(db, {
        type: 'media.available',
        title: `Concert alert: ${artist.title}`,
        message: msg,
        url: `/#/music/artist/${artist.mbid}`,
      }, f).catch(() => undefined);
    }
  }

  await setSetting(db, 'music.concertAlerts', {
    ...cfg,
    lastCheckedAt: new Date().toISOString(),
    lastMatches: newAlerts,
  });
  if (newAlerts > 0) publish('activity', { kind: 'music.concert_alert', count: newAlerts });
  return { checkedArtists: artists.length, newAlerts };
}

// ---------- 2. ListenBrainz Weekly Playlist Auto-Import ----------
export type ListenBrainzAutoConfig = {
  enabled: boolean;
  importExploration: boolean;
  importJams: boolean;
  everyHours: number;
  lastSyncAt: string | null;
  lastSummary: string | null;
};

const DEFAULT_LB_AUTO: ListenBrainzAutoConfig = {
  enabled: false,
  importExploration: true,
  importJams: true,
  everyHours: 24,
  lastSyncAt: null,
  lastSummary: null,
};

export async function getListenBrainzAutoConfig(db: pg.Pool): Promise<ListenBrainzAutoConfig> {
  const saved = await getSetting<Partial<ListenBrainzAutoConfig>>(db, 'music.lbAutoImport');
  return { ...DEFAULT_LB_AUTO, ...(saved ?? {}) };
}

export async function runListenBrainzPlaylistAutoSync(
  db: pg.Pool,
  f?: Fetch,
  opts: { force?: boolean; userId?: string } = {},
): Promise<{ playlistsSynced: number; tracksImported: number; summary: string }> {
  const cfg = await getListenBrainzAutoConfig(db);
  if (!opts.force && !cfg.enabled) {
    return { playlistsSynced: 0, tracksImported: 0, summary: 'Disabled' };
  }
  if (!opts.force && cfg.lastSyncAt) {
    const elapsedMs = Date.now() - Date.parse(cfg.lastSyncAt);
    if (elapsedMs < Math.max(1, cfg.everyHours) * 3_600_000) {
      return { playlistsSynced: 0, tracksImported: 0, summary: 'Not due yet' };
    }
  }

  const { rows: settings } = await db.query<{ key: string; value: { username?: string; token?: string } }>(
    `select key, value from setting where key like 'listenbrainz:%'`,
  );
  const lb = listenBrainz(f);
  let playlistsSynced = 0;
  let tracksImported = 0;

  for (const row of settings) {
    const userId = row.key.slice('listenbrainz:'.length);
    if (opts.userId && userId !== opts.userId) continue;
    const username = row.value?.username?.trim();
    if (!username) continue;
    const token = row.value?.token?.trim() || undefined;
    const summaries = await lb.userPlaylists(username, { token, createdFor: true, count: 12 }).catch(() => []);
    for (const s of summaries) {
      const lowerTitle = s.title.toLowerCase();
      const isExploration = lowerTitle.includes('weekly exploration');
      const isJams = lowerTitle.includes('weekly jams');
      if (isExploration && !cfg.importExploration) continue;
      if (isJams && !cfg.importJams) continue;
      if (!isExploration && !isJams) continue;

      const full = await lb.playlist(s.mbid, { token }).catch(() => null);
      if (!full?.tracks.length) continue;

      const kindSlug = isExploration ? 'weekly-exploration' : 'weekly-jams';
      const sourceKey = `lb:${userId}:${kindSlug}`;
      const playlistTitle = isExploration ? `ListenBrainz Weekly Exploration (${username})` : `ListenBrainz Weekly Jams (${username})`;

      // Match tracks against local library files by recording MBID when available
      const mbids = full.tracks.map((t) => t.recordingMbid).filter((m): m is string => Boolean(m));
      const localByMbid = new Map<string, { workId: string; fileId: string | null }>();
      if (mbids.length) {
        const { rows: matched } = await db.query<{ mbid: string; work_id: string; file_id: string | null }>(
          `select e.value as mbid, w.id as work_id,
                  (select f.id from file f where f.work_id = w.id limit 1) as file_id
             from external_id e
             join work w on w.id = e.work_id
            where e.provider = 'musicbrainz' and e.namespace = 'recording' and e.value = any ($1::text[])
              and w.status = 'active'`,
          [mbids],
        );
        for (const m of matched) localByMbid.set(m.mbid, { workId: m.work_id, fileId: m.file_id });
      }

      const client = await db.connect();
      try {
        await client.query('begin');
        const ownerUuid = /^[0-9a-f-]{36}$/i.test(userId) ? userId : null;
        const { rows: [pl] } = await client.query<{ id: string }>(
          `insert into music_playlist (owner_id, title, description, collaborative, is_shared, share_token, source_key)
           values ($1, $2, $3, false, true, $4, $5)
           on conflict (source_key) where source_key is not null do update set
             title = excluded.title,
             description = excluded.description,
             updated_at = now()
           returning id`,
          [ownerUuid, playlistTitle, `Auto-imported from ListenBrainz (${s.title})`, newShareToken(), sourceKey],
        );
        await client.query(`delete from music_playlist_track where playlist_id = $1`, [pl!.id]);
        for (let i = 0; i < full.tracks.length; i++) {
          const t = full.tracks[i]!;
          const local = t.recordingMbid ? localByMbid.get(t.recordingMbid) : undefined;
          await client.query(
            `insert into music_playlist_track
               (playlist_id, position, work_id, file_id, mbid, album_mbid, title, artist_name, album_title, duration_ms, added_by)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              pl!.id, i, local?.workId ?? null, local?.fileId ?? null, t.recordingMbid ?? null,
              t.releaseGroupMbid ?? null, t.title, t.artistName || 'Unknown artist', t.albumTitle ?? null, null, ownerUuid,
            ],
          );
          tracksImported++;
        }
        await client.query('commit');
        playlistsSynced++;
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
    }
  }

  const summary = playlistsSynced > 0
    ? `Synced ${playlistsSynced} ListenBrainz ${playlistsSynced === 1 ? 'playlist' : 'playlists'} (${tracksImported} tracks)`
    : 'No matching ListenBrainz weekly playlists found';
  await setSetting(db, 'music.lbAutoImport', {
    ...cfg,
    lastSyncAt: new Date().toISOString(),
    lastSummary: summary,
  });
  if (playlistsSynced > 0) {
    await logActivity(db, { kind: 'playlist-sync', message: summary });
    publish('activity', { kind: 'music-playlist', summary });
  }
  return { playlistsSynced, tracksImported, summary };
}

// ---------- 3. Smart Duplicate Track & Album Deduplicator ----------
export type AudioFileCandidate = {
  fileId: string;
  workId: string;
  workTitle: string;
  artistName: string;
  rootPath: string | null;
  path: string;
  size: number;
  musicFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
  unitIds: string[];
  unitTitle: string | null;
  createdAt: string;
};

export type RankedDuplicateItem = AudioFileCandidate & {
  qualityTier: AudioQualityTier;
  qualityLabel: string;
  isLossless: boolean;
  reason?: string;
};

export type DuplicateGroup = {
  groupKey: string;
  label: string;
  artistName: string;
  albumTitle: string;
  keep: RankedDuplicateItem;
  extras: RankedDuplicateItem[];
  reclaimableBytes: number;
};

const TIER_RANK: Record<AudioQualityTier, number> = {
  hires: 4,
  lossless: 3,
  high: 2,
  standard: 1,
  unknown: 0,
};

const normName = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Ranks duplicate audio files so the highest-fidelity copy always wins (Hi-Res > Lossless > High > Standard > size). */
export function rankDuplicateAudioFiles(files: AudioFileCandidate[]): RankedDuplicateItem[] {
  const enriched = files.map((f) => {
    const q = classifyAudioQuality({
      musicFormat: f.musicFormat,
      bitDepth: f.bitDepth,
      sampleRateKhz: f.sampleRateKhz,
      bitrateKbps: f.bitrateKbps,
      path: f.path,
    });
    return {
      ...f,
      qualityTier: q.tier,
      qualityLabel: q.label ?? 'Audio',
      isLossless: q.isLossless,
    };
  });
  return enriched.sort((a, b) =>
    (TIER_RANK[b.qualityTier] - TIER_RANK[a.qualityTier])
    || ((b.bitDepth ?? 0) - (a.bitDepth ?? 0))
    || ((b.sampleRateKhz ?? 0) - (a.sampleRateKhz ?? 0))
    || ((b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0))
    || (b.size - a.size)
    || a.createdAt.localeCompare(b.createdAt),
  );
}

export async function findMusicDuplicates(db: pg.Pool): Promise<{
  groups: DuplicateGroup[];
  totalDuplicateFiles: number;
  reclaimableBytes: number;
}> {
  const { rows } = await db.query<{
    file_id: string;
    work_id: string;
    work_title: string;
    artist_name: string | null;
    root_path: string | null;
    path: string;
    size: number;
    music_format: string | null;
    bit_depth: number | null;
    sample_rate_khz: number | null;
    bitrate_kbps: number | null;
    unit_ids: string[] | null;
    unit_title: string | null;
    created_at: string;
  }>(
    `select f.id as file_id, w.id as work_id, w.title as work_title,
            coalesce(w.metadata->>'artistName', 'Unknown artist') as artist_name,
            rf.path as root_path, f.path, f.size::float8 as size,
            nullif(f.facts->'mediaInfo'->>'musicFormat', '') as music_format,
            case when (f.facts->'mediaInfo'->>'audioBitDepth') ~ '^[0-9]+$' then (f.facts->'mediaInfo'->>'audioBitDepth')::int else null end as bit_depth,
            case when (f.facts->'mediaInfo'->>'audioSampleRateKhz') ~ '^[0-9]+(\\.[0-9]+)?$' then (f.facts->'mediaInfo'->>'audioSampleRateKhz')::float8 else null end as sample_rate_khz,
            case when (f.facts->'mediaInfo'->>'bitrateKbps') ~ '^[0-9]+$' then (f.facts->'mediaInfo'->>'bitrateKbps')::int else null end as bitrate_kbps,
            f.unit_ids,
            (select u.title from unit u where u.id = f.unit_ids[1]) as unit_title,
            f.imported_at::text as created_at
       from file f
       join work w on w.id = f.work_id
       left join root_folder rf on rf.id = w.root_folder_id
      where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'`,
  );

  const buckets = new Map<string, AudioFileCandidate[]>();
  for (const r of rows) {
    const cand: AudioFileCandidate = {
      fileId: r.file_id,
      workId: r.work_id,
      workTitle: r.work_title,
      artistName: r.artist_name ?? 'Unknown artist',
      rootPath: r.root_path,
      path: r.path,
      size: Number(r.size) || 0,
      musicFormat: r.music_format,
      bitDepth: r.bit_depth,
      sampleRateKhz: r.sample_rate_khz,
      bitrateKbps: r.bitrate_kbps,
      unitIds: r.unit_ids ?? [],
      unitTitle: r.unit_title,
      createdAt: r.created_at,
    };
    const trackStem = r.unit_title
      ? normName(r.unit_title)
      : normName(basename(r.path).replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]+/, ''));
    const key = r.unit_ids?.[0]
      ? `unit:${r.work_id}:${r.unit_ids[0]}`
      : `track:${normName(cand.artistName)}|${normName(cand.workTitle)}|${trackStem}`;
    if (!trackStem && !r.unit_ids?.[0]) continue;
    const arr = buckets.get(key) ?? [];
    arr.push(cand);
    buckets.set(key, arr);
  }

  const groups: DuplicateGroup[] = [];
  let totalDuplicateFiles = 0;
  let reclaimableBytes = 0;

  for (const [groupKey, list] of buckets) {
    if (list.length < 2) continue;
    const ranked = rankDuplicateAudioFiles(list);
    const keep = ranked[0]!;
    const extras = ranked.slice(1).map((ex) => ({
      ...ex,
      reason: ex.qualityTier !== keep.qualityTier
        ? `Lower quality than ${keep.qualityLabel}`
        : `Duplicate of ${keep.qualityLabel} copy`,
    }));
    const bytes = extras.reduce((s, e) => s + e.size, 0);
    totalDuplicateFiles += extras.length;
    reclaimableBytes += bytes;
    groups.push({
      groupKey,
      label: keep.unitTitle ?? basename(keep.path).replace(/\.[^.]+$/, ''),
      artistName: keep.artistName,
      albumTitle: keep.workTitle,
      keep,
      extras,
      reclaimableBytes: bytes,
    });
  }

  groups.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes);
  return { groups, totalDuplicateFiles, reclaimableBytes };
}

export function musicAutomationRoutes(
  app: FastifyInstance,
  { db, agg, fetch: f }: { db: pg.Pool; agg?: Aggregator; fetch?: Fetch },
) {
  // Concert alerts config, history & manual check
  app.get('/api/settings/music-concerts', async () => getConcertAlertConfig(db));

  app.put<{ Body: Partial<Pick<ConcertAlertConfig, 'enabled' | 'city' | 'country'>> }>('/api/settings/music-concerts', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          city: { type: 'string', maxLength: 100 },
          country: { type: 'string', maxLength: 100 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure concert alerts' });
    const cur = await getConcertAlertConfig(db);
    const next: ConcertAlertConfig = {
      ...cur,
      ...(req.body.enabled !== undefined ? { enabled: req.body.enabled } : {}),
      ...(req.body.city !== undefined ? { city: req.body.city.trim() } : {}),
      ...(req.body.country !== undefined ? { country: req.body.country.trim() } : {}),
    };
    await setSetting(db, 'music.concertAlerts', next);
    return next;
  });

  app.get('/api/music/concerts/alerts', async () => {
    const { rows } = await db.query<{
      event_key: string; artist_mbid: string; artist_name: string; event_name: string;
      event_date: string | null; venue: string | null; city: string | null; country: string | null; url: string | null; notified_at: string;
    }>(
      `select event_key, artist_mbid, artist_name, event_name, event_date, venue, city, country, url, notified_at
         from music_concert_alert order by notified_at desc limit 50`,
    );
    return {
      alerts: rows.map((r) => ({
        eventKey: r.event_key,
        artistMbid: r.artist_mbid,
        artistName: r.artist_name,
        eventName: r.event_name,
        eventDate: r.event_date,
        venue: r.venue,
        city: r.city,
        country: r.country,
        url: r.url,
        notifiedAt: r.notified_at,
      })),
    };
  });

  app.post('/api/music/concerts/check-now', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run concert checks' });
    return runConcertAlertsCheck(db, agg, f, { force: true });
  });

  // ListenBrainz Weekly Playlist Auto-Import config & manual trigger
  app.get('/api/settings/music-lb-auto', async () => getListenBrainzAutoConfig(db));

  app.put<{ Body: Partial<Pick<ListenBrainzAutoConfig, 'enabled' | 'importExploration' | 'importJams' | 'everyHours'>> }>('/api/settings/music-lb-auto', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          importExploration: { type: 'boolean' },
          importJams: { type: 'boolean' },
          everyHours: { type: 'integer', minimum: 6, maximum: 168 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure ListenBrainz auto-import' });
    const cur = await getListenBrainzAutoConfig(db);
    const next: ListenBrainzAutoConfig = {
      ...cur,
      ...(req.body.enabled !== undefined ? { enabled: req.body.enabled } : {}),
      ...(req.body.importExploration !== undefined ? { importExploration: req.body.importExploration } : {}),
      ...(req.body.importJams !== undefined ? { importJams: req.body.importJams } : {}),
      ...(req.body.everyHours !== undefined ? { everyHours: req.body.everyHours } : {}),
    };
    await setSetting(db, 'music.lbAutoImport', next);
    return next;
  });

  app.post('/api/music/listenbrainz/sync-playlists', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can sync ListenBrainz playlists' });
    return runListenBrainzPlaylistAutoSync(db, f, { force: true });
  });

  // Smart Duplicate Track & Album Deduplicator
  app.get('/api/music/health/duplicates', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view music duplicates' });
    return findMusicDuplicates(db);
  });

  app.post<{ Body?: { fileIds?: string[]; dryRun?: boolean } }>('/api/music/health/duplicates/clean', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fileIds: { type: 'array', maxItems: 500, items: { type: 'string', format: 'uuid' } },
          dryRun: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can clean duplicate files' });
    const report = await findMusicDuplicates(db);
    const allowedExtras = new Map<string, RankedDuplicateItem>();
    for (const g of report.groups) {
      for (const ex of g.extras) allowedExtras.set(ex.fileId, ex);
    }
    const requestedIds = req.body?.fileIds?.length ? req.body.fileIds : [...allowedExtras.keys()];
    const targets = requestedIds
      .map((id) => allowedExtras.get(id))
      .filter((x): x is RankedDuplicateItem => Boolean(x));

    if (req.body?.dryRun) {
      return {
        dryRun: true,
        cleaned: targets.length,
        freedBytes: targets.reduce((s, t) => s + t.size, 0),
        files: targets.map((t) => ({ fileId: t.fileId, path: t.path, qualityLabel: t.qualityLabel, size: t.size })),
      };
    }

    let cleaned = 0;
    let freedBytes = 0;
    for (const item of targets) {
      try {
        await recycle(db, item.path, item.rootPath);
      } catch {
        // File already missing on disk — still safe to prune stale DB row.
      }
      await db.query(`delete from file where id = $1`, [item.fileId]);
      cleaned++;
      freedBytes += item.size;
    }

    if (cleaned > 0) {
      await logActivity(db, { kind: 'music.dedupe', message: `Moved ${cleaned} duplicate audio ${cleaned === 1 ? 'file' : 'files'} to the Recycle Bin` });
      publish('activity', { kind: 'music.dedupe', cleaned });
    }
    return { dryRun: false, cleaned, freedBytes };
  });
}
