// Music discovery, personalized suggestions, genre browsing, and rich artist/album detail endpoints
// backed by MusicBrainz, ListenBrainz, Cover Art Archive, and Wikipedia (all keyless & clean-room).
import { cachedJson, type Aggregator, type AggregatorArtwork, type ArtistEvents } from '@muse/cache';
import { HttpError, LrcLib, lookupTrackPreview, type Fetch, type MbAlbum, type MbArtist } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { getSetting } from './jobs.ts';
import { entryById } from './library.ts';
import { CAA_RELEASE_COVER, cleanGenres, cleanMusicTrackTitle, COVER, extractMusicLinks, fetchWikiInfo, listenBrainz, musicBrainz, normalizeMusicTitle, parseMusicTrackFilename, pickPrimaryRelease, streamableAudioSql } from './music.ts';
import { classifyAudioQuality, readLocalLrcForFile, type AudioQualitySummary } from './music-power.ts';
import { playUrlFor } from './routes-mediaserver.ts';

const MBID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

const isNotFound = (err: unknown) =>
  (err instanceof HttpError && err.status === 404)
  || (typeof err === 'object' && err !== null && 'status' in err && (err as { status?: unknown }).status === 404)
  || (typeof err === 'object' && err !== null && 'statusCode' in err && (err as { statusCode?: unknown }).statusCode === 404);

/** Wraps fetch so helpers that swallow HTTP/network errors can still distinguish a transient failure from a genuine miss. */
function trackingFetch(base: Fetch): { fetch: Fetch; lastFailure: () => Error | null } {
  let failure: Error | null = null;
  const wrapped: Fetch = async (input, init) => {
    try {
      const res = await base(input, init);
      if (res.ok || res.status === 404) failure = null;
      else failure = Object.assign(new Error(`Upstream provider answered ${res.status}`), { statusCode: 502 });
      return res;
    } catch (err) {
      failure = Object.assign(err instanceof Error ? err : new Error(String(err)), { statusCode: 502 });
      throw err;
    }
  };
  return { fetch: wrapped, lastFailure: () => failure };
}

export const POPULAR_MUSIC_GENRES = [
  'Rock', 'Indie Rock', 'Electronic', 'Hip Hop', 'Jazz', 'Pop', 'Alternative Rock',
  'Ambient', 'Metal', 'Folk', 'Soul', 'Classical', 'Post-Rock', 'Shoegaze', 'Synth-Pop', 'Soundtrack',
];

export type MusicCard = {
  kind: 'artist' | 'album' | 'track';
  mbid: string;
  title: string;
  artistName?: string | null;
  artistMbid?: string | null;
  albumTitle?: string | null;
  albumMbid?: string | null;
  year?: number | null;
  releaseDate?: string | null;
  lengthMs?: number | null;
  primaryType?: string | null;
  coverUrl?: string | null;
  fallbackCoverUrl?: string | null;
  listenCount?: number;
  reason?: string;
  inLibrary: boolean;
  workId: string | null;
  status: 'none' | 'available' | 'wanted' | 'skipped';
};

type OwnedInfo = { workId: string; status: 'available' | 'wanted' | 'skipped'; posterPath: string | null };

/** Batch-looks up local library status & covers for a list of MusicBrainz artist, release_group, and recording MBIDs. */
export async function lookupMusicOwnership(db: pg.Pool, items: { kind: 'artist' | 'album' | 'track'; mbid: string }[]) {
  const artistMbids = [...new Set(items.filter((i) => i.kind === 'artist').map((i) => i.mbid.toLowerCase()))];
  const albumMbids = [...new Set(items.filter((i) => i.kind === 'album').map((i) => i.mbid.toLowerCase()))];
  const trackMbids = [...new Set(items.filter((i) => i.kind === 'track').map((i) => i.mbid.toLowerCase()))];
  const owned = new Map<string, OwnedInfo>();

  if (artistMbids.length) {
    const { rows } = await db.query<{ mbid: string; id: string; monitored: boolean; has_files: boolean; poster: string | null }>(
      `select lower(e.value) as mbid, w.id, w.monitored,
              (exists (select 1 from file f where f.work_id = w.id)
               or exists (select 1 from work a join file f on f.work_id = a.id where a.kind in ('album', 'track') and a.metadata->>'parentWorkId' = w.id::text)) as has_files,
              coalesce(w.metadata->>'poster_path', (select a.metadata->>'poster_path' from work a where a.kind = 'album' and a.metadata->>'parentWorkId' = w.id::text and a.metadata->>'poster_path' is not null limit 1)) as poster
       from external_id e join work w on w.id = e.work_id
       where e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current' and w.added_at is not null and w.status = 'active' and lower(e.value) = any ($1::text[])`,
      [artistMbids],
    );
    for (const r of rows) {
      owned.set(`artist:${r.mbid}`, {
        workId: r.id,
        status: r.has_files ? 'available' : r.monitored ? 'wanted' : 'skipped',
        posterPath: r.poster,
      });
    }
  }
  if (albumMbids.length) {
    const { rows } = await db.query<{ mbid: string; id: string; monitored: boolean; has_files: boolean; poster: string | null }>(
      `select lower(e.value) as mbid, w.id, w.monitored,
              exists (select 1 from file f where f.work_id = w.id) as has_files,
              w.metadata->>'poster_path' as poster
       from external_id e join work w on w.id = e.work_id
       where e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' and w.added_at is not null and w.status = 'active' and lower(e.value) = any ($1::text[])`,
      [albumMbids],
    );
    for (const r of rows) {
      owned.set(`album:${r.mbid}`, {
        workId: r.id,
        status: r.has_files ? 'available' : r.monitored ? 'wanted' : 'skipped',
        posterPath: r.poster,
      });
    }
  }
  if (trackMbids.length) {
    const [standalone, onAlbums] = await Promise.all([
      db.query<{ mbid: string; id: string; monitored: boolean; has_files: boolean; poster: string | null }>(
        `select lower(e.value) as mbid, w.id, w.monitored,
                exists (select 1 from file f where f.work_id = w.id) as has_files,
                w.metadata->>'poster_path' as poster
         from external_id e join work w on w.id = e.work_id
         where e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current' and w.added_at is not null and w.status = 'active' and lower(e.value) = any ($1::text[])`,
        [trackMbids],
      ),
      db.query<{ mbid: string; album_id: string; poster: string | null }>(
        `select lower(u.metadata->>'recordingMbid') as mbid, u.work_id as album_id, w.metadata->>'poster_path' as poster
         from unit u join work w on w.id = u.work_id
         where u.kind = 'track' and w.added_at is not null and w.status = 'active'
           and lower(u.metadata->>'recordingMbid') = any ($1::text[])
           and exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids))`,
        [trackMbids],
      ),
    ]);
    for (const r of onAlbums.rows) {
      owned.set(`track:${r.mbid}`, { workId: r.album_id, status: 'available', posterPath: r.poster });
    }
    for (const r of standalone.rows) {
      const prev = owned.get(`track:${r.mbid}`);
      owned.set(`track:${r.mbid}`, {
        workId: r.id,
        status: r.has_files || prev?.status === 'available' ? 'available' : r.monitored ? 'wanted' : 'skipped',
        posterPath: r.poster ?? prev?.posterPath ?? null,
      });
    }
  }
  return owned;
}

export async function annotateMusicCards<T extends { kind: 'artist' | 'album' | 'track'; mbid: string; coverUrl?: string | null }>(
  db: pg.Pool,
  items: T[],
): Promise<(T & { inLibrary: boolean; workId: string | null; status: 'none' | 'available' | 'wanted' | 'skipped' })[]> {
  const owned = await lookupMusicOwnership(db, items);
  return items.map((it) => {
    const hit = owned.get(`${it.kind}:${it.mbid.toLowerCase()}`);
    return {
      ...it,
      coverUrl: it.coverUrl || hit?.posterPath || (it.kind === 'album' ? COVER(it.mbid) : null),
      inLibrary: Boolean(hit),
      workId: hit?.workId ?? null,
      status: hit?.status ?? 'none',
    };
  });
}

async function playLinksForWork(db: pg.Pool, workId: string) {
  const { rows } = await db.query<{ kind: 'plex' | 'jellyfin' | 'emby'; name: string; settings: { url: string; machineId?: string }; key: string }>(
    `select m.kind, m.name, m.settings, e.value as key from external_id e join media_server m on m.id::text = e.namespace
     where e.work_id = $1 and e.provider = m.kind order by m.name`,
    [workId],
  );
  return rows.flatMap((r) => {
    const url = playUrlFor(r, r.key);
    return url ? [{ server: r.name, kind: r.kind, url }] : [];
  });
}

const SECONDARY_SKIP = new Set(['Live', 'Compilation', 'Remix', 'DJ-mix', 'Demo', 'Soundtrack', 'Spokenword', 'Interview', 'Audiobook']);

function categorizeDiscography(rgs: MbAlbum[]) {
  const albums: MbAlbum[] = [];
  const eps: MbAlbum[] = [];
  const singles: MbAlbum[] = [];
  const other: MbAlbum[] = [];
  const sortDesc = (a: MbAlbum, b: MbAlbum) => (b.firstReleaseDate ?? '').localeCompare(a.firstReleaseDate ?? '') || a.title.localeCompare(b.title);
  for (const rg of rgs) {
    const isSecondary = rg.secondaryTypes.some((t) => SECONDARY_SKIP.has(t));
    if (isSecondary) other.push(rg);
    else if (rg.primaryType === 'Album') albums.push(rg);
    else if (rg.primaryType === 'EP') eps.push(rg);
    else if (rg.primaryType === 'Single') singles.push(rg);
    else other.push(rg);
  }
  albums.sort(sortDesc);
  eps.sort(sortDesc);
  singles.sort(sortDesc);
  other.sort(sortDesc);
  return { albums, eps, singles, other };
}

export function musicDiscoverRoutes(app: FastifyInstance, { db, fetch: f, agg }: { db: pg.Pool; fetch?: Fetch; agg?: Aggregator }) {
  const mb = musicBrainz(f);
  const lb = listenBrainz(f);

  const ARTIST_ART_BATCH_SIZE = 50;

  async function fetchArtistArtMap(mbids: string[]): Promise<Record<string, string | null>> {
    if (!agg || !mbids.length) return {};
    const unique = [...new Set(mbids.filter((id) => /^[0-9a-f-]{36}$/i.test(id)).map((id) => id.toLowerCase()))];
    if (!unique.length) return {};
    const merged: Record<string, string | null> = {};
    for (let i = 0; i < unique.length; i += ARTIST_ART_BATCH_SIZE) {
      const batch = unique.slice(i, i + ARTIST_ART_BATCH_SIZE);
      const res = await agg.musicPost<{ art?: Record<string, string | null> }>('/v1/music/artist-art', { mbids: batch }).catch(() => undefined);
      if (res?.art) Object.assign(merged, res.art);
    }
    return merged;
  }

  function applyArtistArt<T extends { kind: 'artist' | 'album' | 'track'; mbid: string; coverUrl?: string | null }>(cards: T[], art: Record<string, string | null>): T[] {
    if (!Object.keys(art).length) return cards;
    return cards.map((c) => {
      if (c.kind !== 'artist' || c.coverUrl) return c;
      const hit = art[c.mbid.toLowerCase()];
      return hit ? { ...c, coverUrl: hit } : c;
    });
  }

  /** Batch-fills missing artist portraits from the aggregator's shared artist_art cache. */
  async function fillArtistArt<T extends { kind: 'artist' | 'album' | 'track'; mbid: string; coverUrl?: string | null }>(cards: T[]): Promise<T[]> {
    const missing = cards.filter((c) => c.kind === 'artist' && !c.coverUrl).map((c) => c.mbid);
    if (!missing.length) return cards;
    return applyArtistArt(cards, await fetchArtistArtMap(missing));
  }

  /** Cross-install popular albums, artists, or tracks on Muse 360 this week (from the shared aggregator). */
  app.get<{ Querystring: { kind?: 'album' | 'artist' | 'track'; days?: number; limit?: number } }>('/api/popular/music', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { enum: ['album', 'artist', 'track'] },
          days: { type: 'integer', minimum: 1, maximum: 90 },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
  }, async (req) => {
    const kind = req.query.kind ?? 'album';
    const days = req.query.days ?? 7;
    const limit = req.query.limit ?? 20;
    if (!agg) return { kind, days, items: [] as MusicCard[] };
    type PopRow = { kind: 'album' | 'artist' | 'track'; mbid: string; installs: number; title?: string | null; artistName?: string | null; coverUrl?: string | null };
    const data = await agg.json<{ items?: PopRow[] }>(`/v1/popular?kind=${kind}&days=${days}&limit=${limit}`).catch(() => ({ items: [] as PopRow[] }));
    const popItems = data.items ?? [];
    // Hydrate any popular album/artist entries missing title or cover in 1 batch call.
    const needsBatch = popItems.filter((i) => (i.kind === 'album' || i.kind === 'artist') && i.mbid && (!i.title || !i.coverUrl));
    let batchMap: Record<string, { title?: string; name?: string; artistName?: string | null; coverUrl?: string | null; image?: string | null } | null> = {};
    if (needsBatch.length) {
      const batch = await agg.musicBatch<{ title?: string; name?: string; artistName?: string | null; coverUrl?: string | null; image?: string | null }>(
        needsBatch.map((i) => ({ kind: i.kind as 'album' | 'artist', mbid: i.mbid })),
      ).catch(() => undefined);
      batchMap = batch?.items ?? {};
    }
    const raw = popItems
      .map((i) => {
        const hydrated = batchMap[`${i.kind}:${i.mbid.toLowerCase()}`] ?? batchMap[`${i.kind}:${i.mbid}`];
        const title = i.title ?? hydrated?.title ?? hydrated?.name ?? null;
        if (!i.mbid || !title) return null;
        return {
          kind: i.kind,
          mbid: i.mbid,
          title,
          artistName: i.artistName ?? hydrated?.artistName ?? null,
          coverUrl: i.coverUrl ?? hydrated?.coverUrl ?? hydrated?.image ?? (i.kind === 'album' ? COVER(i.mbid) : null),
          listenCount: i.installs,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const annotated = await annotateMusicCards(db, raw);
    return { kind, days, items: await fillArtistArt(annotated) };
  });

  /** Music Discover hub: trending albums, trending artists, fresh/upcoming releases, and genres. */
  app.get('/api/music/discover', async () => {
    type AggDiscover = {
      trendingAlbums?: { mbid: string; title: string; artistName?: string | null; artistMbid?: string | null; coverUrl?: string | null; fallbackCoverUrl?: string | null; listenCount?: number }[];
      trendingArtists?: { mbid: string; title: string; coverUrl?: string | null; listenCount?: number }[];
      freshReleases?: { mbid: string; title: string; artistName?: string | null; artistMbid?: string | null; releaseDate?: string | null; year?: number | null; primaryType?: string | null; coverUrl?: string | null; fallbackCoverUrl?: string | null }[];
    };
    const [fromAgg, libGenres] = await Promise.all([
      agg ? agg.musicJson<AggDiscover>('/v1/music/discover').catch(() => undefined) : Promise.resolve(undefined),
      db.query<{ genre: string }>(
        `select distinct unnest(genres) as genre from work where added_at is not null and status = 'active' and kind in ('artist', 'album') order by 1 limit 30`,
      ).then((r) => r.rows.map((x) => x.genre)),
    ]);

    let albumCards: { kind: 'album'; mbid: string; title: string; artistName: string | null; artistMbid: string | null; coverUrl: string; fallbackCoverUrl: string | null; listenCount?: number }[];
    let artistCards: { kind: 'artist'; mbid: string; title: string; coverUrl: string | null; listenCount?: number }[];
    let freshList: { kind: 'album'; mbid: string; title: string; artistName: string | null; artistMbid: string | null; releaseDate: string | null; year: number | null; primaryType: string | null; coverUrl: string; fallbackCoverUrl: string | null }[];

    if (fromAgg?.trendingAlbums?.length) {
      albumCards = fromAgg.trendingAlbums.map((a) => ({
        kind: 'album' as const,
        mbid: a.mbid,
        title: a.title,
        artistName: a.artistName ?? null,
        artistMbid: a.artistMbid ?? null,
        coverUrl: a.coverUrl || COVER(a.mbid),
        fallbackCoverUrl: a.fallbackCoverUrl ?? (a.coverUrl && a.coverUrl !== COVER(a.mbid) ? COVER(a.mbid) : null),
        listenCount: a.listenCount,
      }));
      artistCards = (fromAgg.trendingArtists ?? []).map((a) => ({
        kind: 'artist' as const,
        mbid: a.mbid,
        title: a.title,
        coverUrl: a.coverUrl ?? null,
        listenCount: a.listenCount,
      }));
      freshList = (fromAgg.freshReleases ?? []).map((r) => ({
        kind: 'album' as const,
        mbid: r.mbid,
        title: r.title,
        artistName: r.artistName ?? null,
        artistMbid: r.artistMbid ?? null,
        releaseDate: r.releaseDate ?? null,
        year: r.year ?? (r.releaseDate ? Number(r.releaseDate.slice(0, 4)) || null : null),
        primaryType: r.primaryType ?? null,
        coverUrl: r.coverUrl || COVER(r.mbid),
        fallbackCoverUrl: r.fallbackCoverUrl ?? (r.coverUrl && r.coverUrl !== COVER(r.mbid) ? COVER(r.mbid) : null),
      }));
    } else {
      const [rawAlbums, rawArtists, rawFresh] = await Promise.all([
        cachedJson(db, '/discover/albums', { range: 'week' }, () => lb.sitewideReleaseGroups('week', 30), 'listenbrainz').catch(() => []),
        cachedJson(db, '/discover/artists', { range: 'week' }, () => lb.sitewideArtists('week', 20), 'listenbrainz').catch(() => []),
        cachedJson(db, '/discover/fresh-releases', { days: '30' }, () => lb.freshReleases({ days: 30, future: true }), 'listenbrainz').catch(() => []),
      ]);

      // Deduplicate by release group MBID (ListenBrainz can return multiple editions of the same album).
      const seenAlb = new Set<string>();
      albumCards = [];
      for (const a of rawAlbums) {
        const key = a.releaseGroupMbid.toLowerCase();
        if (seenAlb.has(key)) continue;
        seenAlb.add(key);
        albumCards.push({
          kind: 'album' as const,
          mbid: a.releaseGroupMbid,
          title: a.title,
          artistName: a.artistName,
          artistMbid: a.artistMbid,
          coverUrl: a.caaReleaseMbid ? CAA_RELEASE_COVER(a.caaReleaseMbid, a.caaId) : COVER(a.releaseGroupMbid),
          fallbackCoverUrl: a.caaReleaseMbid ? COVER(a.releaseGroupMbid) : null,
          listenCount: a.listenCount,
        });
        if (albumCards.length >= 20) break;
      }

      // Pair trending artists with a cover from their trending album if present (or library cover via annotate).
      const coverByArtist = new Map<string, string>();
      for (const a of albumCards) if (a.artistMbid && !coverByArtist.has(a.artistMbid)) coverByArtist.set(a.artistMbid, a.coverUrl);

      artistCards = rawArtists.map((a) => ({
        kind: 'artist' as const,
        mbid: a.artistMbid,
        title: a.name,
        coverUrl: coverByArtist.get(a.artistMbid) ?? null,
        listenCount: a.listenCount,
      }));

      // Deduplicate fresh releases and prefer ones with verified Cover Art Archive artwork first.
      const studioFresh = rawFresh.filter((r) => (!r.primaryType || r.primaryType === 'Album' || r.primaryType === 'EP') && !r.secondaryTypes.some((t) => SECONDARY_SKIP.has(t)));
      const pool = studioFresh.length >= 6 ? studioFresh : rawFresh;
      const seenFresh = new Set<string>();
      const uniqueFresh = pool.filter((r) => {
        const k = r.releaseGroupMbid.toLowerCase();
        if (seenFresh.has(k)) return false;
        seenFresh.add(k);
        return true;
      });
      uniqueFresh.sort((a, b) => Number(Boolean(b.caaReleaseMbid)) - Number(Boolean(a.caaReleaseMbid)));
      freshList = uniqueFresh.slice(0, 20).map((r) => ({
        kind: 'album' as const,
        mbid: r.releaseGroupMbid,
        title: r.title,
        artistName: r.artistName,
        artistMbid: r.artistMbid,
        releaseDate: r.releaseDate,
        year: r.releaseDate ? Number(r.releaseDate.slice(0, 4)) || null : null,
        primaryType: r.primaryType,
        coverUrl: r.caaReleaseMbid ? CAA_RELEASE_COVER(r.caaReleaseMbid, r.caaId) : COVER(r.releaseGroupMbid),
        fallbackCoverUrl: r.caaReleaseMbid ? COVER(r.releaseGroupMbid) : null,
      }));
    }

    const [trendingAlbums, trendingArtistsRaw, freshReleases] = await Promise.all([
      annotateMusicCards(db, albumCards),
      annotateMusicCards(db, artistCards),
      annotateMusicCards(db, freshList),
    ]);
    const trendingArtists = await fillArtistArt(trendingArtistsRaw);

    const genres = [...new Set([...libGenres, ...POPULAR_MUSIC_GENRES])].slice(0, 20);
    return { trendingAlbums, trendingArtists, freshReleases, genres, libraryGenres: libGenres };
  });

  /** Personalized music suggestions from your library, ratings, track play history, and ListenBrainz. */
  app.get('/api/music/recommended', async (req) => {
    const uid = req.user?.id ?? null;
    const accts: string[] = [];
    if (uid) {
      const { rows: [u] } = await db.query<{ plex_id: string | null; jellyfin_id: string | null }>(`select plex_id, jellyfin_id from app_user where id = $1`, [uid]);
      if (u?.plex_id) accts.push(u.plex_id);
      if (u?.jellyfin_id) accts.push(u.jellyfin_id);
    }

    // 1. Seed artists from: most played tracks, highest-rated artists/albums, and library artists.
    const [playedArtists, ratedMusic, libraryArtists, libraryGenres, rediscoverRows] = await Promise.all([
      accts.length
        ? db.query<{ name: string; plays: number }>(
            `select show_title as name, count(*)::int as plays from play_history
             where account = any ($1::text[]) and media_type = 'track' and show_title is not null
             group by 1 order by plays desc limit 10`, [accts])
        : Promise.resolve({ rows: [] as { name: string; plays: number }[] }),
      uid
        ? db.query<{ id: string; kind: string; title: string; rating: number; mbid: string | null; genres: string[] }>(
            `select w.id, w.kind, w.title, r.rating, e.value as mbid, w.genres
             from user_rating r join work w on w.id = r.work_id
             left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current'
             where r.user_id = $1 and r.rating is not null and w.kind in ('artist', 'album') order by r.rating desc limit 15`, [uid])
        : Promise.resolve({ rows: [] as { id: string; kind: string; title: string; rating: number; mbid: string | null; genres: string[] }[] }),
      db.query<{ id: string; title: string; mbid: string; genres: string[] }>(
        `select w.id, w.title, e.value as mbid, w.genres
         from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current'
         where w.added_at is not null and w.status = 'active' and w.kind = 'artist'
         order by w.added_at desc limit 30`),
      db.query<{ genre: string; n: number }>(
        `select unnest(genres) as genre, count(*)::int as n from work
         where added_at is not null and status = 'active' and kind in ('artist', 'album')
         group by 1 order by 2 desc limit 10`),
      db.query<{ workId: string; mbid: string | null; title: string; artistName: string | null; year: number | null; coverUrl: string | null; genres: string[] }>(
        `select w.id as "workId", e.value as mbid, w.title, w.metadata->>'artistName' as "artistName", w.year,
                w.metadata->>'poster_path' as "coverUrl", w.genres
         from work w
         left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
         where w.added_at is not null and w.status = 'active' and w.kind = 'album'
           and exists (select 1 from file f where f.work_id = w.id)
           ${accts.length ? `and not exists (select 1 from play_history h where h.work_id = w.id and h.account = any ($1::text[]) and h.started_at > now() - interval '60 days')` : ''}
         order by w.added_at desc limit 16`,
        accts.length ? [accts] : [],
      ),
    ]);

    // Optional ListenBrainz seed artists if the user connected ListenBrainz.
    const lbConfig = uid ? await getSetting<{ username?: string }>(db, `listenbrainz:${uid}`) : null;
    const lbTop = lbConfig?.username
      ? await cachedJson(db, `/lb/user/${lbConfig.username}/artists`, { range: 'year' }, () => lb.userTopArtists(lbConfig.username!, 'year', 6), 'listenbrainz').catch(() => [])
      : [];

    // Collect top genre affinities.
    const genreWeight = new Map<string, number>();
    for (const g of libraryGenres.rows) genreWeight.set(g.genre, (genreWeight.get(g.genre) ?? 0) + g.n);
    for (const r of ratedMusic.rows) {
      const delta = r.rating >= 7 ? 4 : r.rating <= 4 ? -2 : 0.5;
      for (const g of r.genres) genreWeight.set(g, (genreWeight.get(g) ?? 0) + delta);
    }
    const topGenres = [...genreWeight.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([g]) => g);

    // Pick up to 3 seed artists with MBIDs (prioritizing played & rated artists, then ListenBrainz, then recent library artists).
    const libByName = new Map(libraryArtists.rows.map((a) => [a.title.toLowerCase(), a]));
    const seeds: { mbid: string; name: string; workId: string | null }[] = [];
    const seenSeed = new Set<string>();
    const pushSeed = (mbid: string, name: string, workId: string | null) => {
      const key = mbid.toLowerCase();
      if (seenSeed.has(key) || seeds.length >= 3) return;
      seenSeed.add(key);
      seeds.push({ mbid, name, workId });
    };
    for (const r of ratedMusic.rows) if (r.kind === 'artist' && r.rating >= 7 && r.mbid) pushSeed(r.mbid, r.title, r.id);
    for (const p of playedArtists.rows) {
      const hit = libByName.get(p.name.toLowerCase());
      if (hit) pushSeed(hit.mbid, hit.title, hit.id);
    }
    for (const a of lbTop) pushSeed(a.artistMbid, a.name, libByName.get(a.name.toLowerCase())?.id ?? null);
    for (const a of libraryArtists.rows) pushSeed(a.mbid, a.title, a.id);

    const ownedArtistMbids = new Set(libraryArtists.rows.map((a) => a.mbid.toLowerCase()));
    const similarGroups: { seed: { mbid: string; name: string; workId: string | null }; artists: MusicCard[] }[] = [];
    const forYouMap = new Map<string, MusicCard>();

    await Promise.all(seeds.map(async (seed) => {
      const sims = await cachedJson(db, `/similar/${seed.mbid}`, {}, () => lb.similarArtists(seed.mbid, 12), 'listenbrainz').catch(() => []);
      const unowned = sims.filter((s) => !ownedArtistMbids.has(s.artistMbid.toLowerCase())).slice(0, 10);
      if (!unowned.length) return;
      const cards = await annotateMusicCards(db, unowned.map((s) => ({
        kind: 'artist' as const,
        mbid: s.artistMbid,
        title: s.name,
        coverUrl: null as string | null,
        reason: `Similar to ${seed.name}`,
      })));
      similarGroups.push({ seed, artists: cards });
      for (const c of cards.slice(0, 5)) {
        const k = `artist:${c.mbid.toLowerCase()}`;
        if (!c.inLibrary && !forYouMap.has(k)) forYouMap.set(k, c);
      }
    }));

    // Add top genre-matched albums not yet in the library.
    if (topGenres.length) {
      const tag = topGenres[0]!;
      const tagAlbums = await cachedJson(db, `/genre/albums/${tag.toLowerCase()}`, {}, () => mb.searchAlbumsByTag(tag, { limit: 15 }), 'musicbrainz').catch(() => []);
      const annotated = await annotateMusicCards(db, tagAlbums.map((a) => ({
        kind: 'album' as const,
        mbid: a.mbid,
        title: a.title,
        artistName: a.artistCredit,
        artistMbid: a.artistMbid ?? null,
        year: a.firstReleaseDate ? Number(a.firstReleaseDate.slice(0, 4)) || null : null,
        primaryType: a.primaryType,
        coverUrl: COVER(a.mbid),
        reason: `Because you like ${topGenres.slice(0, 2).join(' & ')}`,
      })));
      for (const c of annotated) {
        const k = `album:${c.mbid.toLowerCase()}`;
        if (!c.inLibrary && !forYouMap.has(k)) forYouMap.set(k, c);
      }
    }

    const rediscover: MusicCard[] = rediscoverRows.rows.map((r) => ({
      kind: 'album',
      mbid: r.mbid ?? r.workId,
      title: r.title,
      artistName: r.artistName,
      year: r.year,
      coverUrl: r.coverUrl ?? (r.mbid ? COVER(r.mbid) : null),
      reason: r.genres.length ? `In your library · ${r.genres[0]}` : 'Rediscover in your library',
      inLibrary: true,
      workId: r.workId,
      status: 'available',
    }));

    const cappedForYou = [...forYouMap.values()].slice(0, 20);
    const missingArtistMbids = [
      ...cappedForYou,
      ...similarGroups.flatMap((g) => g.artists),
    ].filter((c) => c.kind === 'artist' && !c.coverUrl).map((c) => c.mbid);
    const artMap = await fetchArtistArtMap(missingArtistMbids);
    const allForYou = applyArtistArt(cappedForYou, artMap);
    const enrichedGroups = similarGroups.map((g) => ({ seed: g.seed, artists: applyArtistArt(g.artists, artMap) }));

    return {
      forYou: allForYou,
      similarGroups: enrichedGroups,
      rediscover,
      topGenres,
    };
  });

  /** Browse popularity-ranked artists and albums for any music genre (prefers aggregator popularity-ranked chart). */
  app.get<{ Params: { genre: string } }>('/api/music/genre/:genre', {
    schema: { params: { type: 'object', properties: { genre: { type: 'string', minLength: 1, maxLength: 80 } } } },
  }, async (req) => {
    const genre = req.params.genre.trim();
    const key = genre.toLowerCase();
    type AggGenre = {
      genre: string;
      artists?: { mbid: string; title: string; year?: number | null; coverUrl?: string | null }[];
      albums?: { mbid: string; title: string; artistName?: string | null; artistMbid?: string | null; year?: number | null; primaryType?: string | null; coverUrl?: string | null; fallbackCoverUrl?: string | null }[];
    };
    const fromAgg = agg ? await agg.musicJson<AggGenre>(`/v1/music/genre/${encodeURIComponent(genre)}`).catch(() => undefined) : undefined;
    if (fromAgg?.albums?.length || fromAgg?.artists?.length) {
      const [artistsRaw, albums] = await Promise.all([
        annotateMusicCards(db, (fromAgg.artists ?? []).map((a) => ({ kind: 'artist' as const, mbid: a.mbid, title: a.title, year: a.year ?? null, coverUrl: a.coverUrl ?? null }))),
        annotateMusicCards(db, (fromAgg.albums ?? []).map((a) => ({ kind: 'album' as const, mbid: a.mbid, title: a.title, artistName: a.artistName ?? null, artistMbid: a.artistMbid ?? null, year: a.year ?? null, primaryType: a.primaryType ?? 'Album', coverUrl: a.coverUrl ?? COVER(a.mbid), fallbackCoverUrl: a.fallbackCoverUrl ?? null }))),
      ]);
      return { genre, artists: await fillArtistArt(artistsRaw), albums };
    }
    const [rawArtists, rawAlbums] = await Promise.all([
      cachedJson(db, `/genre/artists/${key}`, {}, () => mb.searchArtistsByTag(genre, { limit: 18 }), 'musicbrainz').catch(() => [] as MbArtist[]),
      cachedJson(db, `/genre/albums/${key}`, {}, () => mb.searchAlbumsByTag(genre, { limit: 24 }), 'musicbrainz').catch(() => [] as MbAlbum[]),
    ]);
    const [artistsRaw, albums] = await Promise.all([
      annotateMusicCards(db, rawArtists.map((a) => ({
        kind: 'artist' as const,
        mbid: a.mbid,
        title: a.name,
        year: a.begin ? Number(a.begin.slice(0, 4)) || null : null,
        coverUrl: null as string | null,
      }))),
      annotateMusicCards(db, rawAlbums.map((a) => ({
        kind: 'album' as const,
        mbid: a.mbid,
        title: a.title,
        artistName: a.artistCredit,
        artistMbid: a.artistMbid ?? null,
        year: a.firstReleaseDate ? Number(a.firstReleaseDate.slice(0, 4)) || null : null,
        primaryType: a.primaryType,
        coverUrl: COVER(a.mbid),
      }))),
    ]);
    return { genre, artists: await fillArtistArt(artistsRaw), albums };
  });

  /** Browse popularity-ranked iconic studio albums by decade (1960s–2020s). */
  app.get<{ Params: { decade: string } }>('/api/music/decades/:decade', {
    schema: { params: { type: 'object', properties: { decade: { type: 'string', pattern: '^\\d{4}s?$' } } } },
  }, async (req, reply) => {
    const m = /^(\d{4})s?$/i.exec(req.params.decade);
    const startYear = m ? Math.floor(Number(m[1]) / 10) * 10 : NaN;
    if (!Number.isFinite(startYear) || startYear < 1950 || startYear > 2030) return reply.code(400).send({ error: 'Unsupported decade' });
    const decade = `${startYear}s`;
    type AggDecade = { decade: string; startYear: number; endYear: number; albums: { mbid: string; title: string; artistName?: string | null; artistMbid?: string | null; year?: number | null; primaryType?: string | null; coverUrl?: string | null; fallbackCoverUrl?: string | null }[] };
    const fromAgg = agg ? await agg.musicJson<AggDecade>(`/v1/music/decades/${decade}`).catch(() => undefined) : undefined;
    if (fromAgg?.albums?.length) {
      const albums = await annotateMusicCards(db, fromAgg.albums.map((a) => ({
        kind: 'album' as const,
        mbid: a.mbid,
        title: a.title,
        artistName: a.artistName ?? null,
        artistMbid: a.artistMbid ?? null,
        year: a.year ?? null,
        primaryType: a.primaryType ?? 'Album',
        coverUrl: a.coverUrl ?? COVER(a.mbid),
        fallbackCoverUrl: a.fallbackCoverUrl ?? null,
      })));
      return { decade, startYear, endYear: startYear + 9, albums };
    }
    return { decade, startYear, endYear: startYear + 9, albums: [] as MusicCard[] };
  });

  /** Full artist page by MusicBrainz ID — prefers 1-call assembled aggregator record, falls back to direct providers. */
  app.get<{ Params: { mbid: string } }>('/api/music/artist/:mbid', {
    schema: { params: { type: 'object', properties: { mbid: { type: 'string', pattern: MBID_RE } } } },
  }, async (req, reply) => {
    const mbid = req.params.mbid.toLowerCase();
    type AggArtist = {
      mbid: string; name: string; sortName?: string; type?: string | null; country?: string | null; area?: string | null;
      disambiguation?: string; begin?: string | null; end?: string | null; genres?: string[]; rating?: number | null;
      ratingVotes?: number; overview?: string | null; image?: string | null; backdrop?: string | null;
      relations?: { type: string; url: string }[];
      releaseGroups?: { mbid: string; title: string; primaryType?: string | null; secondaryTypes?: string[]; firstReleaseDate?: string | null }[];
      topTracks?: { mbid: string; title: string; artistName?: string | null; artistMbid?: string | null; albumTitle?: string | null; albumMbid?: string | null; lengthMs?: number | null; listenCount?: number; coverUrl?: string | null; fallbackCoverUrl?: string | null }[];
      similar?: { mbid: string; title: string; coverUrl?: string | null }[];
    };

    const artistArtPromise: Promise<AggregatorArtwork | null> = agg
      ? cachedJson<AggregatorArtwork | null>(
          db,
          `/artwork/artist/${mbid}`,
          {},
          async () => (await agg.artwork('artist', mbid).catch(() => undefined)) ?? null,
          'artwork',
        ).catch(() => null)
      : Promise.resolve(null);

    let aggArtist: AggArtist | undefined;
    if (agg) {
      try {
        aggArtist = await agg.musicJson<AggArtist>(`/v1/music/artist/${mbid}`);
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) return reply.code(404).send({ error: 'Artist not found on MusicBrainz' });
      }
    }

    let artist: MbArtist;
    let rgs: MbAlbum[];
    let wiki: { summary: string | null; image: string | null; url: string | null };
    let rawSimilar: { artistMbid: string; name: string; coverUrl?: string | null }[];
    let topRgs: { releaseGroupMbid: string }[];
    let rawTopTracks: { recordingMbid: string; title: string; artistName?: string | null; releaseName?: string | null; releaseGroupMbid?: string | null; lengthMs?: number | null; listenCount?: number; caaReleaseMbid?: string | null; caaId?: number | null; coverUrl?: string | null; fallbackCoverUrl?: string | null }[];
    let localArtist: { id: string; metadata: Record<string, unknown> } | null;

    const findLocalArtist = (id: string) => db.query<{ id: string; metadata: Record<string, unknown> }>(
      `select w.id, w.metadata from external_id e join work w on w.id = e.work_id
       where e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current' and lower(e.value) = lower($1) and w.added_at is not null and w.status = 'active' limit 1`,
      [id],
    ).then((r) => r.rows[0] ?? null);

    if (aggArtist?.mbid) {
      artist = {
        mbid: aggArtist.mbid,
        name: aggArtist.name,
        sortName: aggArtist.sortName ?? aggArtist.name,
        type: aggArtist.type ?? null,
        country: aggArtist.country ?? null,
        area: aggArtist.area ?? null,
        disambiguation: aggArtist.disambiguation ?? '',
        begin: aggArtist.begin ?? null,
        end: aggArtist.end ?? null,
        genres: aggArtist.genres ?? [],
        rating: aggArtist.rating != null ? { value: aggArtist.rating / 2, votesCount: aggArtist.ratingVotes ?? 0 } : undefined,
        relations: aggArtist.relations ?? [],
      };
      rgs = (aggArtist.releaseGroups ?? []).map((g) => ({
        mbid: g.mbid,
        title: g.title,
        primaryType: g.primaryType ?? null,
        secondaryTypes: g.secondaryTypes ?? [],
        firstReleaseDate: g.firstReleaseDate ?? null,
        disambiguation: '',
        artistCredit: aggArtist!.name,
        artistMbid: aggArtist!.mbid,
      }));
      wiki = { summary: aggArtist.overview ?? null, image: aggArtist.image ?? null, url: null };
      rawSimilar = (aggArtist.similar ?? []).map((s) => ({ artistMbid: s.mbid, name: s.title, coverUrl: s.coverUrl ?? null }));
      topRgs = [];
      rawTopTracks = (aggArtist.topTracks ?? []).map((t) => ({
        recordingMbid: t.mbid,
        title: t.title,
        artistName: t.artistName ?? aggArtist!.name,
        releaseName: t.albumTitle ?? null,
        releaseGroupMbid: t.albumMbid ?? null,
        lengthMs: t.lengthMs ?? null,
        listenCount: t.listenCount,
        coverUrl: t.coverUrl ?? null,
        fallbackCoverUrl: t.fallbackCoverUrl ?? null,
      }));
      localArtist = await findLocalArtist(artist.mbid);
    } else {
      try {
        artist = await cachedJson(db, `/artist/${mbid}`, {}, () => mb.artist(mbid, { inc: ['genres', 'tags', 'ratings', 'url-rels'] }), 'musicbrainz');
      } catch (err) {
        if (isNotFound(err)) return reply.code(404).send({ error: 'Artist not found on MusicBrainz' });
        throw err;
      }
      const [mbRgs, wikiInfo, lbSimilar, lbTopRgs, lbTopTracks, loc] = await Promise.all([
        cachedJson(db, `/artist/${artist.mbid}/release-groups`, { maxPages: '4' }, () => mb.releaseGroups(artist.mbid, { maxPages: 4 }), 'musicbrainz').catch(() => [] as MbAlbum[]),
        fetchWikiInfo(db, artist.relations, f),
        cachedJson(db, `/similar/${artist.mbid}`, {}, () => lb.similarArtists(artist.mbid, 16), 'listenbrainz').catch(() => []),
        cachedJson(db, `/artist/${artist.mbid}/top-rgs`, {}, () => lb.artistTopReleaseGroups(artist.mbid), 'listenbrainz').catch(() => []),
        cachedJson(db, `/artist/${artist.mbid}/top-recordings`, {}, () => lb.artistTopRecordings(artist.mbid, 10), 'listenbrainz').catch(() => []),
        findLocalArtist(artist.mbid),
      ]);
      rgs = mbRgs;
      wiki = wikiInfo;
      rawSimilar = lbSimilar;
      topRgs = lbTopRgs;
      rawTopTracks = lbTopTracks;
      localArtist = loc;
    }

    const libEntry = localArtist ? await entryById(db, localArtist.id) : null;
    const play = localArtist ? await playLinksForWork(db, localArtist.id) : [];

    // Look up library status + track counts for every release group in the discography.
    const rgMbids = rgs.map((rg) => rg.mbid.toLowerCase());
    const { rows: localAlbums } = rgMbids.length
      ? await db.query<{ mbid: string; id: string; monitored: boolean; tracks: number; have: number; files: number; audioFormat: string | null }>(
          `select lower(e.value) as mbid, w.id, w.monitored,
                  (select count(*) from unit u where u.work_id = w.id and u.kind = 'track')::int as tracks,
                  (select count(distinct u.id) from unit u join file f on f.work_id = w.id and u.id = any (f.unit_ids) where u.work_id = w.id)::int as have,
                  (select count(*) from file f where f.work_id = w.id)::int as files,
                  (select coalesce(nullif(f.facts->'mediaInfo'->>'musicFormat', ''), case when lower(f.path) like '%.flac' then 'flac' when lower(f.path) like '%.mp3' then 'mp3' end) from file f where f.work_id = w.id limit 1) as "audioFormat"
           from external_id e join work w on w.id = e.work_id
           where e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' and w.added_at is not null and w.status = 'active' and lower(e.value) = any ($1::text[])`,
          [rgMbids],
        )
      : { rows: [] };
    const albumByMbid = new Map(localAlbums.map((a) => [a.mbid, a]));

    const mapRg = (rg: MbAlbum) => {
      const local = albumByMbid.get(rg.mbid.toLowerCase());
      return {
        mbid: rg.mbid,
        title: rg.title,
        year: rg.firstReleaseDate ? Number(rg.firstReleaseDate.slice(0, 4)) || null : null,
        releaseDate: rg.firstReleaseDate,
        primaryType: rg.primaryType,
        secondaryTypes: rg.secondaryTypes,
        disambiguation: rg.disambiguation,
        coverUrl: COVER(rg.mbid),
        inLibrary: Boolean(local),
        workId: local?.id ?? null,
        monitored: local?.monitored ?? false,
        tracks: local?.tracks ?? 0,
        have: local?.have ?? 0,
        files: local?.files ?? 0,
        audioFormat: local?.audioFormat ?? null,
        status: local ? (local.files > 0 ? 'available' : local.monitored ? 'wanted' : 'skipped') : 'none',
      };
    };

    const cats = categorizeDiscography(rgs);
    const flagshipMbid = topRgs[0]?.releaseGroupMbid ?? cats.albums[0]?.mbid ?? cats.eps[0]?.mbid ?? rgs[0]?.mbid ?? null;
    const artistArt = await artistArtPromise;
    const image = wiki.image ?? artistArt?.thumb ?? (localArtist?.metadata?.poster_path as string | undefined) ?? (flagshipMbid ? COVER(flagshipMbid) : null);
    const [similarRaw, topTracks] = await Promise.all([
      annotateMusicCards(db, rawSimilar.map((s) => ({
        kind: 'artist' as const,
        mbid: s.artistMbid,
        title: s.name,
        coverUrl: s.coverUrl ?? null,
      }))),
      annotateMusicCards(db, rawTopTracks.map((t) => ({
        kind: 'track' as const,
        mbid: t.recordingMbid,
        title: t.title,
        artistName: t.artistName ?? artist.name,
        artistMbid: artist.mbid,
        albumTitle: t.releaseName ?? null,
        albumMbid: t.releaseGroupMbid ?? null,
        lengthMs: t.lengthMs ?? null,
        listenCount: t.listenCount,
        coverUrl: t.coverUrl ?? (t.caaReleaseMbid && t.caaId
          ? CAA_RELEASE_COVER(t.caaReleaseMbid, t.caaId)
          : t.releaseGroupMbid
            ? COVER(t.releaseGroupMbid)
            : null),
        fallbackCoverUrl: t.fallbackCoverUrl ?? (t.releaseGroupMbid ? COVER(t.releaseGroupMbid) : null),
      }))),
    ]);
    const similar = await fillArtistArt(similarRaw);

    return {
      mbid: artist.mbid,
      name: artist.name,
      sortName: artist.sortName,
      type: artist.type,
      country: artist.country,
      area: artist.area ?? null,
      disambiguation: artist.disambiguation,
      begin: artist.begin,
      end: artist.end,
      genres: cleanGenres(artist.genres),
      rating: artist.rating?.value != null ? Number((artist.rating.value * 2).toFixed(1)) : null,
      ratingVotes: artist.rating?.votesCount ?? 0,
      overview: wiki.summary ?? (localArtist?.metadata?.overview as string | undefined) ?? null,
      image,
      clearLogo: artistArt?.clearLogo ?? null,
      backdrop: artistArt?.backdrop ?? aggArtist?.backdrop ?? (flagshipMbid ? COVER(flagshipMbid) : image),
      links: extractMusicLinks(artist.relations, 'artist', artist.mbid),
      library: libEntry ? {
        workId: libEntry.id,
        status: libEntry.status,
        monitored: libEntry.monitored,
        monitorAlbums: (localArtist?.metadata?.monitorAlbums as string | undefined) ?? 'all',
        sizeOnDisk: libEntry.sizeOnDisk,
        albums: libEntry.albums,
        tags: libEntry.tags,
        play,
      } : null,
      topTracks,
      discography: {
        albums: cats.albums.map(mapRg),
        eps: cats.eps.map(mapRg),
        singles: cats.singles.map(mapRg),
        other: cats.other.map(mapRg),
      },
      similar,
    };
  });

  /** Full album (release group) page by MusicBrainz ID — prefers 1-call assembled aggregator record. */
  app.get<{ Params: { mbid: string } }>('/api/music/album/:mbid', {
    schema: { params: { type: 'object', properties: { mbid: { type: 'string', pattern: MBID_RE } } } },
  }, async (req, reply) => {
    const mbid = req.params.mbid.toLowerCase();
    type AggAlbum = {
      mbid: string; title: string; artistName?: string | null; artistMbid?: string | null;
      primaryType?: string | null; secondaryTypes?: string[]; firstReleaseDate?: string | null;
      disambiguation?: string; genres?: string[]; rating?: number | null; ratingVotes?: number;
      overview?: string | null; coverUrl?: string | null; relations?: { type: string; url: string }[];
      edition?: { mbid: string; title?: string; date?: string | null; country?: string | null; format?: string | null } | null;
      tracks?: { disc: number; number: string; position: number; title: string; lengthMs: number | null; recordingMbid: string | null }[];
      similar?: { mbid: string; title: string; coverUrl?: string | null }[];
    };
    const findLocalAlbum = (id: string) => db.query<{ id: string; title: string; year: number | null; genres: string[] | null; metadata: Record<string, unknown> }>(
      `select w.id, w.title, w.year, w.genres, w.metadata from external_id e join work w on w.id = e.work_id
       where e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' and lower(e.value) = lower($1) and w.added_at is not null and w.status = 'active' limit 1`,
      [id],
    ).then((r) => r.rows[0] ?? null);

    const buildLocalFallback = (la: NonNullable<Awaited<ReturnType<typeof findLocalAlbum>>>) => {
      const m = la.metadata ?? {};
      const fallbackRg: MbAlbum = {
        mbid,
        title: la.title,
        artistCredit: typeof m.artistName === 'string' ? m.artistName : null,
        artistMbid: typeof m.artistMbid === 'string' ? m.artistMbid : null,
        primaryType: typeof m.primaryType === 'string' ? m.primaryType : 'Album',
        secondaryTypes: Array.isArray(m.secondaryTypes) ? (m.secondaryTypes as string[]) : [],
        firstReleaseDate: typeof m.releaseDate === 'string' ? m.releaseDate : (la.year ? String(la.year) : null),
        disambiguation: '',
        genres: la.genres ?? [],
        relations: [],
      };
      return {
        rg: fallbackRg,
        wiki: { summary: typeof m.overview === 'string' ? m.overview : null, image: null, url: null },
        artistRgs: [] as MbAlbum[],
        rawSimilar: [] as { artistMbid: string; name: string; coverUrl?: string | null }[],
      };
    };

    let aggAlbum: AggAlbum | undefined;
    let localAlbum: Awaited<ReturnType<typeof findLocalAlbum>> = null;
    let aggReturned404 = false;
    if (agg) {
      try {
        aggAlbum = await agg.musicJson<AggAlbum>(`/v1/music/album/${mbid}`);
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) {
          localAlbum = await findLocalAlbum(mbid);
          if (!localAlbum) return reply.code(404).send({ error: 'Album not found on MusicBrainz' });
          aggReturned404 = true;
        }
      }
    }

    let rg: MbAlbum;
    let wiki: { summary: string | null; image: string | null; url: string | null };
    let artistRgs: MbAlbum[];
    let rawSimilar: { artistMbid: string; name: string; coverUrl?: string | null }[];

    if (aggAlbum?.mbid) {
      rg = {
        mbid: aggAlbum.mbid,
        title: aggAlbum.title,
        artistCredit: aggAlbum.artistName ?? null,
        artistMbid: aggAlbum.artistMbid ?? null,
        primaryType: aggAlbum.primaryType ?? null,
        secondaryTypes: aggAlbum.secondaryTypes ?? [],
        firstReleaseDate: aggAlbum.firstReleaseDate ?? null,
        disambiguation: aggAlbum.disambiguation ?? '',
        genres: aggAlbum.genres ?? [],
        rating: aggAlbum.rating != null ? { value: aggAlbum.rating / 2, votesCount: aggAlbum.ratingVotes ?? 0 } : undefined,
        relations: aggAlbum.relations ?? [],
      };
      wiki = { summary: aggAlbum.overview ?? null, image: null, url: null };
      rawSimilar = (aggAlbum.similar ?? []).map((s) => ({ artistMbid: s.mbid, name: s.title, coverUrl: s.coverUrl ?? null }));
      [localAlbum, artistRgs] = await Promise.all([
        localAlbum ? Promise.resolve(localAlbum) : findLocalAlbum(rg.mbid),
        rg.artistMbid
          ? cachedJson(db, `/artist/${rg.artistMbid}/release-groups`, { types: 'album,ep', maxPages: '2' }, () => mb.releaseGroups(rg.artistMbid!, { types: ['album', 'ep'], maxPages: 2 }), 'musicbrainz').catch(() => [] as MbAlbum[])
          : Promise.resolve([] as MbAlbum[]),
      ]);
    } else if (aggReturned404 && localAlbum) {
      ({ rg, wiki, artistRgs, rawSimilar } = buildLocalFallback(localAlbum));
    } else {
      try {
        rg = await cachedJson(db, `/release-group/${mbid}`, {}, () => mb.releaseGroup(mbid, { inc: ['artist-credits', 'genres', 'tags', 'ratings', 'url-rels'] }), 'musicbrainz');
        [wiki, localAlbum, artistRgs, rawSimilar] = await Promise.all([
          fetchWikiInfo(db, rg.relations, f),
          localAlbum ? Promise.resolve(localAlbum) : findLocalAlbum(rg.mbid),
          rg.artistMbid
            ? cachedJson(db, `/artist/${rg.artistMbid}/release-groups`, { types: 'album,ep', maxPages: '2' }, () => mb.releaseGroups(rg.artistMbid!, { types: ['album', 'ep'], maxPages: 2 }), 'musicbrainz').catch(() => [] as MbAlbum[])
            : Promise.resolve([] as MbAlbum[]),
          rg.artistMbid
            ? cachedJson(db, `/similar/${rg.artistMbid}`, {}, () => lb.similarArtists(rg.artistMbid!, 12), 'listenbrainz').catch(() => [])
            : Promise.resolve([]),
        ]);
      } catch (err) {
        localAlbum ??= await findLocalAlbum(mbid);
        if (!localAlbum) {
          if (isNotFound(err)) return reply.code(404).send({ error: 'Album not found on MusicBrainz' });
          throw err;
        }
        ({ rg, wiki, artistRgs, rawSimilar } = buildLocalFallback(localAlbum));
      }
    }

    const libEntry = localAlbum ? await entryById(db, localAlbum.id) : null;
    const play = localAlbum ? await playLinksForWork(db, localAlbum.id) : [];

    // Load tracks from DB if already synced in library; otherwise preview from MusicBrainz's earliest official pressing.
    let tracks: { id?: string; mbid?: string; disc: number; track: number; title: string; lengthMs: number | null; monitored: boolean; hasFile: boolean; fileId?: string | null; recordingMbid: string | null }[] = [];
    let edition: { mbid: string; title: string; date: string | null; country: string | null; format?: string | null; pinned?: boolean } | null = null;

    if (localAlbum) {
      const { rows } = await db.query<{ id: string; title: string | null; numbering: { disc?: number; track?: number }; monitored: boolean; lengthMs: number | null; recordingMbid: string | null; hasFile: boolean; fileId: string | null }>(
        `select u.id, u.title, u.numbering, u.monitored, (u.metadata->>'lengthMs')::int as "lengthMs", u.metadata->>'recordingMbid' as "recordingMbid",
                exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids)) as "hasFile",
                (select f.id from file f where f.work_id = u.work_id and u.id = any (f.unit_ids) and ${streamableAudioSql('f')} order by f.size desc limit 1) as "fileId"
         from unit u where u.work_id = $1 and u.kind = 'track'
         order by (u.numbering->>'disc')::int nulls first, coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, (u.numbering->'track'->>'number')::int) nulls first`,
        [localAlbum.id],
      );
      if (rows.length) {
        tracks = rows.map((t) => ({
          id: t.id,
          disc: Number(t.numbering?.disc ?? 1),
          track: Number(t.numbering?.track ?? 0),
          title: t.title ?? `Track ${t.numbering?.track ?? ''}`,
          lengthMs: t.lengthMs ?? null,
          monitored: t.monitored,
          hasFile: t.hasFile,
          fileId: t.fileId ?? null,
          recordingMbid: t.recordingMbid ?? null,
        }));
      }
      const ed = localAlbum.metadata?.edition as { mbid?: string; title?: string; date?: string | null; country?: string | null; pinned?: boolean } | undefined;
      if (ed?.mbid) edition = { mbid: ed.mbid, title: ed.title ?? rg.title, date: ed.date ?? null, country: ed.country ?? null, pinned: ed.pinned };
    }

    const mapAggTracks = () => (aggAlbum?.tracks ?? []).map((t) => ({
      disc: t.disc,
      track: t.position,
      title: t.title,
      lengthMs: t.lengthMs,
      monitored: true,
      hasFile: false,
      recordingMbid: t.recordingMbid,
    }));

    // Prefer aggregator preview tracks directly when the assembled response identifies their edition (or library edition is already known).
    if (!tracks.length && aggAlbum?.tracks?.length && (edition || aggAlbum.edition?.mbid)) {
      if (!edition && aggAlbum.edition?.mbid) {
        edition = {
          mbid: aggAlbum.edition.mbid,
          title: aggAlbum.edition.title ?? rg.title,
          date: aggAlbum.edition.date ?? null,
          country: aggAlbum.edition.country ?? null,
          format: aggAlbum.edition.format ?? null,
        };
      }
      tracks = mapAggTracks();
    }

    if (!tracks.length) {
      const releases = await cachedJson(db, `/release-group/${rg.mbid}/releases`, {}, () => mb.releases(rg.mbid, { maxPages: 1 }), 'musicbrainz').catch(() => []);
      const official = releases.filter((e) => e.status === 'Official' || !e.status);
      const pick = (official.length ? official : releases).sort((x, y) => (x.date ?? '9999').localeCompare(y.date ?? '9999'))[0];
      if (pick) {
        edition ??= {
          mbid: pick.mbid,
          title: pick.title,
          date: pick.date,
          country: pick.country,
          format: pick.media[0]?.format ?? null,
        };
        tracks = pick.media.flatMap((m) =>
          m.tracks.map((t) => ({
            mbid: t.mbid,
            disc: m.position,
            track: t.position,
            title: t.title,
            lengthMs: t.lengthMs,
            monitored: true,
            hasFile: false,
            recordingMbid: t.recordingMbid,
          })),
        );
      } else if (aggAlbum?.tracks?.length) {
        tracks = mapAggTracks();
      }
    }

    // Resolve unmapped local audio files (e.g. Lidarr-imported albums before sync-album-tracks, or artist-attached album folders)
    // so tracks are immediately playable even before MusicBrainz units & unit_ids are populated.
    if (localAlbum) {
      type LocalAudioRow = { id: string; path: string; durationMs: number | null; fromAlbum: boolean };
      const { rows: albumFiles } = await db.query<{ id: string; path: string; duration_ms: number | null }>(
        `select f.id, f.path,
                case when (f.facts->'mediaInfo'->>'durationSec') ~ '^[0-9]+(\\.[0-9]+)?$'
                     then round((f.facts->'mediaInfo'->>'durationSec')::numeric * 1000)::int else null end as duration_ms
           from file f
          where f.work_id = $1 and ${streamableAudioSql('f')}
          order by f.path asc`,
        [localAlbum.id],
      );
      let candidateFiles: LocalAudioRow[] = albumFiles.map((row) => ({
        id: row.id,
        path: row.path,
        durationMs: row.duration_ms,
        fromAlbum: true,
      }));
      const parentWorkId = typeof localAlbum.metadata?.parentWorkId === 'string' && new RegExp(MBID_RE, 'i').test(localAlbum.metadata.parentWorkId)
        ? localAlbum.metadata.parentWorkId
        : null;
      if (!candidateFiles.length && parentWorkId) {
        const albumNorm = normalizeMusicTitle(rg.title || localAlbum.title);
        if (albumNorm) {
          const [{ rows: artistFiles }, { rows: siblingAlbums }] = await Promise.all([
            db.query<{ id: string; path: string; duration_ms: number | null }>(
              `select f.id, f.path,
                      case when (f.facts->'mediaInfo'->>'durationSec') ~ '^[0-9]+(\\.[0-9]+)?$'
                           then round((f.facts->'mediaInfo'->>'durationSec')::numeric * 1000)::int else null end as duration_ms
                 from file f
                 join work pw on pw.id = f.work_id
                where f.work_id = $1 and pw.added_at is not null and pw.status = 'active' and ${streamableAudioSql('f')}
                order by f.path asc`,
              [parentWorkId],
            ),
            db.query<{ id: string; title: string }>(
              `select id, title from work where kind = 'album' and status = 'active' and metadata->>'parentWorkId' = $1`,
              [parentWorkId],
            ),
          ]);
          const otherSiblings = siblingAlbums
            .filter((s) => s.id !== localAlbum!.id)
            .map((s) => normalizeMusicTitle(s.title))
            .filter((n) => n.length > 0);
          candidateFiles = artistFiles
            .filter((row) => {
              const { albumDirName } = parseMusicTrackFilename(row.path);
              const folderNorm = normalizeMusicTitle(albumDirName.replace(/\(?\b(19|20)\d{2}\b\)?/g, '').replace(/\[[^\]]*\]/g, ''));
              if (!folderNorm) return false;
              if (folderNorm === albumNorm) return true;
              if (albumNorm.length < 3 || !folderNorm.includes(albumNorm)) return false;
              // Reject containment match when the folder identifies another sibling album (exact or longer containment).
              if (otherSiblings.some((sib) => sib === folderNorm || (sib.length > albumNorm.length && folderNorm.includes(sib)))) {
                return false;
              }
              return true;
            })
            .map((row) => ({ id: row.id, path: row.path, durationMs: row.duration_ms, fromAlbum: false }));
        }
      }

      if (candidateFiles.length) {
        const usedFileIds = new Set(tracks.map((t) => t.fileId).filter((v): v is string => Boolean(v)));
        const parsedCandidates = candidateFiles
          .filter((cf) => !usedFileIds.has(cf.id))
          .map((cf) => {
            const parsed = parseMusicTrackFilename(cf.path);
            const cleanTitle = cleanMusicTrackTitle(cf.path);
            return {
              ...cf,
              disc: parsed.disc,
              track: parsed.track,
              cleanTitle,
              titleNorm: normalizeMusicTitle(cleanTitle),
            };
          });
        const discCount = new Set(tracks.map((t) => t.disc || 1)).size;
        const trackNumCounts = new Map<number, number>();
        for (const t of tracks) {
          if (t.track > 0) trackNumCounts.set(t.track, (trackNumCounts.get(t.track) ?? 0) + 1);
        }
        const takeFile = (pred: (c: typeof parsedCandidates[number]) => boolean) => {
          const idx = parsedCandidates.findIndex((c) => !usedFileIds.has(c.id) && pred(c));
          if (idx < 0) return undefined;
          const picked = parsedCandidates[idx]!;
          usedFileIds.add(picked.id);
          return picked;
        };

        if (tracks.length) {
          // Pass 1: exact disc + track match (when file specifies disc)
          for (const t of tracks) {
            if (t.fileId) continue;
            const hit = takeFile((c) => c.disc !== null && c.disc === (t.disc || 1) && c.track !== null && c.track === t.track);
            if (hit) { t.fileId = hit.id; t.hasFile = true; if (!t.lengthMs && hit.durationMs) t.lengthMs = hit.durationMs; }
          }
          // Pass 2: track number match when unambiguous (single-disc album or track number does not repeat across discs)
          for (const t of tracks) {
            if (t.fileId) continue;
            const uniqueAcrossDiscs = discCount <= 1 || (trackNumCounts.get(t.track) ?? 0) <= 1;
            if (!uniqueAcrossDiscs) continue;
            const hit = takeFile((c) => c.track !== null && c.track === t.track && (c.disc === null || discCount <= 1));
            if (hit) { t.fileId = hit.id; t.hasFile = true; if (!t.lengthMs && hit.durationMs) t.lengthMs = hit.durationMs; }
          }
          // Pass 3: normalized title match
          for (const t of tracks) {
            if (t.fileId) continue;
            const tn = normalizeMusicTitle(t.title);
            if (!tn) continue;
            const hit = takeFile((c) => c.titleNorm === tn);
            if (hit) { t.fileId = hit.id; t.hasFile = true; if (!t.lengthMs && hit.durationMs) t.lengthMs = hit.durationMs; }
          }
          // Append any remaining unmatched album files (e.g. bonus/unnumbered tracks) so every owned file is playable.
          const leftovers = parsedCandidates
            .filter((c) => !usedFileIds.has(c.id))
            .sort((a, b) => (a.disc ?? 1) - (b.disc ?? 1) || (a.track ?? 9999) - (b.track ?? 9999) || a.path.localeCompare(b.path));
          let nextNum = tracks.reduce((max, t) => Math.max(max, t.track || 0), 0);
          for (const lf of leftovers) {
            nextNum += 1;
            tracks.push({
              disc: lf.disc ?? 1,
              track: lf.track ?? nextNum,
              title: lf.cleanTitle,
              lengthMs: lf.durationMs,
              monitored: true,
              hasFile: true,
              fileId: lf.id,
              recordingMbid: null,
            });
          }
        } else {
          const sortedFiles = [...parsedCandidates].sort(
            (a, b) => (a.disc ?? 1) - (b.disc ?? 1) || (a.track ?? 9999) - (b.track ?? 9999) || a.path.localeCompare(b.path),
          );
          tracks = sortedFiles.map((lf, idx) => ({
            disc: lf.disc ?? 1,
            track: lf.track ?? idx + 1,
            title: lf.cleanTitle,
            lengthMs: lf.durationMs,
            monitored: true,
            hasFile: true,
            fileId: lf.id,
            recordingMbid: null,
          }));
        }
      }
    }

    const otherRgs = artistRgs
      .filter((a) => a.mbid.toLowerCase() !== rg.mbid.toLowerCase() && !a.secondaryTypes.some((t) => SECONDARY_SKIP.has(t)))
      .sort((a, b) => (b.firstReleaseDate ?? '').localeCompare(a.firstReleaseDate ?? ''))
      .slice(0, 14);
    const [moreByArtist, similarArtistsRaw] = await Promise.all([
      annotateMusicCards(db, otherRgs.map((a) => ({
        kind: 'album' as const,
        mbid: a.mbid,
        title: a.title,
        artistName: rg.artistCredit,
        artistMbid: rg.artistMbid ?? null,
        year: a.firstReleaseDate ? Number(a.firstReleaseDate.slice(0, 4)) || null : null,
        primaryType: a.primaryType,
        coverUrl: COVER(a.mbid),
      }))),
      annotateMusicCards(db, rawSimilar.map((s) => ({
        kind: 'artist' as const,
        mbid: s.artistMbid,
        title: s.name,
        coverUrl: s.coverUrl ?? null,
      }))),
    ]);
    const similarArtists = await fillArtistArt(similarArtistsRaw);

    // Annotate each track with standalone single ownership if the user added that individual song.
    const recMbids = [...new Set(tracks.map((t) => t.recordingMbid?.toLowerCase()).filter((v): v is string => Boolean(v)))];
    const standaloneTracks = recMbids.length
      ? new Map(
          (await db.query<{ mbid: string; id: string; monitored: boolean; has_file: boolean; file_id: string | null }>(
            `select lower(e.value) as mbid, w.id, w.monitored, exists (select 1 from file f where f.work_id = w.id) as has_file,
                    (select f.id from file f where f.work_id = w.id and ${streamableAudioSql('f')} order by f.size desc limit 1) as file_id
             from external_id e join work w on w.id = e.work_id
             where e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current' and w.added_at is not null and w.status = 'active' and lower(e.value) = any ($1::text[])`,
            [recMbids],
          )).rows.map((r) => [r.mbid, r]),
        )
      : new Map<string, { mbid: string; id: string; monitored: boolean; has_file: boolean; file_id: string | null }>();
    const enrichedTracks = tracks.map((t) => {
      const own = t.recordingMbid ? standaloneTracks.get(t.recordingMbid.toLowerCase()) : undefined;
      return {
        ...t,
        hasFile: t.hasFile || Boolean(own?.has_file),
        fileId: t.fileId ?? own?.file_id ?? null,
        trackWorkId: own?.id ?? null,
        trackStatus: (t.hasFile || own?.has_file ? 'available' : own ? (own.monitored ? 'wanted' : 'skipped') : 'none') as 'none' | 'available' | 'wanted' | 'skipped',
      };
    });

    let audioQuality: AudioQualitySummary | null = null;
    if (libEntry) {
      const { rows: [bestFile] } = await db.query<{
        path: string;
        musicFormat: string | null;
        bitDepth: number | null;
        sampleRateKhz: number | null;
        bitrateKbps: number | null;
      }>(
        `select f.path,
                nullif(f.facts->'mediaInfo'->>'musicFormat', '') as "musicFormat",
                case when (f.facts->'mediaInfo'->>'audioBitDepth') ~ '^[0-9]+$' then (f.facts->'mediaInfo'->>'audioBitDepth')::int else null end as "bitDepth",
                case when (f.facts->'mediaInfo'->>'audioSampleRateKhz') ~ '^[0-9]+(\\.[0-9]+)?$' then (f.facts->'mediaInfo'->>'audioSampleRateKhz')::float8 else null end as "sampleRateKhz",
                case when (f.facts->'mediaInfo'->>'bitrateKbps') ~ '^[0-9]+$' then (f.facts->'mediaInfo'->>'bitrateKbps')::int else null end as "bitrateKbps"
           from file f
          where f.work_id = $1
          order by
            case when lower(f.path) ~ '\\.(flac|alac|wav|aiff|dsf|dff)$' then 0 else 1 end,
            coalesce(case when (f.facts->'mediaInfo'->>'audioBitDepth') ~ '^[0-9]+$' then (f.facts->'mediaInfo'->>'audioBitDepth')::int else 0 end, 0) desc,
            f.size desc
          limit 1`,
        [libEntry.id],
      );
      if (bestFile) audioQuality = classifyAudioQuality(bestFile);
    }

    const computedHave = enrichedTracks.filter((t) => t.hasFile).length;
    const effectiveLibTracks = libEntry
      ? (enrichedTracks.length > 0 && (!libEntry.tracks || libEntry.tracks.total === 0 || computedHave > libEntry.tracks.have || enrichedTracks.length > libEntry.tracks.total)
        ? { have: computedHave, total: enrichedTracks.length }
        : libEntry.tracks)
      : null;

    const chosenCover = (localAlbum?.metadata?.poster_path as string | undefined) || aggAlbum?.coverUrl || COVER(rg.mbid);
    return {
      mbid: rg.mbid,
      title: rg.title,
      artistName: rg.artistCredit ?? (localAlbum?.metadata?.artistName as string | undefined) ?? 'Unknown artist',
      artistMbid: rg.artistMbid ?? null,
      year: rg.firstReleaseDate ? Number(rg.firstReleaseDate.slice(0, 4)) || null : null,
      releaseDate: rg.firstReleaseDate,
      primaryType: rg.primaryType,
      secondaryTypes: rg.secondaryTypes,
      disambiguation: rg.disambiguation,
      genres: cleanGenres(rg.genres),
      rating: rg.rating?.value != null ? Number((rg.rating.value * 2).toFixed(1)) : null,
      ratingVotes: rg.rating?.votesCount ?? 0,
      coverUrl: chosenCover,
      customCover: Boolean(localAlbum?.metadata?.customCover),
      overview: wiki.summary,
      links: extractMusicLinks(rg.relations, 'release-group', rg.mbid),
      edition,
      tracks: enrichedTracks,
      library: libEntry ? {
        workId: libEntry.id,
        artistWorkId: libEntry.parentWorkId,
        status: computedHave > 0 ? 'available' : libEntry.status,
        monitored: libEntry.monitored,
        sizeOnDisk: libEntry.sizeOnDisk,
        audioFormat: libEntry.audioFormat,
        audioQuality,
        tracks: effectiveLibTracks,
        tags: libEntry.tags,
        play,
      } : null,
      moreByArtist,
      similarArtists,
    };
  });

  /** Rich Song (MusicBrainz recording) detail page: prefers 1-call assembled aggregator record. */
  app.get<{ Params: { mbid: string } }>('/api/music/track/:mbid', {
    schema: { params: { type: 'object', properties: { mbid: { type: 'string', pattern: MBID_RE } } } },
  }, async (req, reply) => {
    const mbid = req.params.mbid.toLowerCase();
    type AggTrack = {
      mbid: string; title: string; artistName?: string | null; artistMbid?: string | null;
      albumTitle?: string | null; albumMbid?: string | null; lengthMs?: number | null;
      firstReleaseDate?: string | null; disambiguation?: string; coverUrl?: string | null;
      genres?: string[]; rating?: number | null; ratingVotes?: number;
      credits?: { role: string; artistMbid: string; artistName: string }[];
      releases?: { mbid: string; title: string; date: string | null; status: string | null; releaseGroupMbid: string | null; primaryType: string | null; secondaryTypes: string[] }[];
      lyrics?: { synced: string | null; plain: string | null; instrumental: boolean } | null;
      previewUrl?: string | null;
    };
    let aggTrack: AggTrack | undefined;
    if (agg) {
      try {
        aggTrack = await agg.musicJson<AggTrack>(`/v1/music/track/${mbid}`);
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) return reply.code(404).send({ error: 'Song not found on MusicBrainz' });
      }
    }

    let rec;
    if (aggTrack?.mbid) {
      let releases = aggTrack.releases ?? [];
      if (!releases.length) {
        const mbRec = await cachedJson(
          db,
          `/recording/${mbid}`,
          {},
          () => mb.recording(mbid, { inc: ['artist-credits', 'releases', 'release-groups', 'genres', 'tags', 'ratings', 'url-rels', 'artist-rels'] }),
          'musicbrainz',
        ).catch(() => null);
        if (mbRec?.releases?.length) releases = mbRec.releases;
      }
      rec = {
        mbid: aggTrack.mbid,
        title: aggTrack.title,
        lengthMs: aggTrack.lengthMs ?? null,
        artistCredit: aggTrack.artistName ?? null,
        artistMbid: aggTrack.artistMbid ?? null,
        disambiguation: aggTrack.disambiguation ?? '',
        firstReleaseDate: aggTrack.firstReleaseDate ?? null,
        genres: aggTrack.genres ?? [],
        rating: aggTrack.rating != null ? { value: aggTrack.rating / 2, votesCount: aggTrack.ratingVotes ?? 0 } : undefined,
        relations: [],
        credits: (aggTrack.credits ?? []).map((c) => ({ role: c.role, artistName: c.artistName, artistMbid: c.artistMbid })),
        releases,
      };
    } else {
      try {
        rec = await cachedJson(
          db,
          `/recording/${mbid}`,
          {},
          () => mb.recording(mbid, { inc: ['artist-credits', 'releases', 'release-groups', 'genres', 'tags', 'ratings', 'url-rels', 'artist-rels'] }),
          'musicbrainz',
        );
      } catch (err) {
        if (isNotFound(err)) return reply.code(404).send({ error: 'Song not found on MusicBrainz' });
        throw err;
      }
    }

    const primary = pickPrimaryRelease(rec.releases);
    const albumMbid = primary?.releaseGroupMbid ?? aggTrack?.albumMbid ?? null;
    const primaryAlbumTitle = primary?.title ?? aggTrack?.albumTitle ?? null;
    const releaseDate = rec.firstReleaseDate ?? primary?.date ?? null;

    const [localTrack, albumTrackRow, artistRgs] = await Promise.all([
      db.query<{ id: string; metadata: Record<string, unknown>; file_id: string | null }>(
        `select w.id, w.metadata, (select f.id from file f where f.work_id = w.id and ${streamableAudioSql('f')} order by f.size desc limit 1) as file_id
         from external_id e join work w on w.id = e.work_id
         where e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current' and lower(e.value) = lower($1) and w.added_at is not null and w.status = 'active' limit 1`,
        [rec.mbid],
      ).then((r) => r.rows[0] ?? null),
      db.query<{ album_id: string; album_title: string; has_file: boolean; file_id: string | null }>(
        `select u.work_id as album_id, w.title as album_title,
                exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids)) as has_file,
                (select f.id from file f where f.work_id = u.work_id and u.id = any (f.unit_ids) and ${streamableAudioSql('f')} order by f.size desc limit 1) as file_id
         from unit u join work w on w.id = u.work_id
         where u.kind = 'track' and w.added_at is not null and w.status = 'active' and lower(u.metadata->>'recordingMbid') = lower($1)
         order by has_file desc, file_id nulls last limit 1`,
        [rec.mbid],
      ).then((r) => r.rows[0] ?? null),
      rec.artistMbid
        ? cachedJson(db, `/artist/${rec.artistMbid}/release-groups`, { types: 'album,ep', maxPages: '1' }, () => mb.releaseGroups(rec.artistMbid!, { types: ['album', 'ep'], maxPages: 1 }), 'musicbrainz').catch(() => [] as MbAlbum[])
        : Promise.resolve([] as MbAlbum[]),
    ]);

    const libEntry = localTrack ? await entryById(db, localTrack.id) : null;
    let play = localTrack ? await playLinksForWork(db, localTrack.id) : [];
    if (!play.length && albumTrackRow) play = await playLinksForWork(db, albumTrackRow.album_id);

    // Deduplicate release groups this song appears on.
    const seenRg = new Set<string>();
    const appearsOn: { mbid: string; title: string; date: string | null; primaryType: string | null; coverUrl: string }[] = [];
    for (const rel of rec.releases ?? []) {
      if (!rel.releaseGroupMbid || seenRg.has(rel.releaseGroupMbid)) continue;
      seenRg.add(rel.releaseGroupMbid);
      appearsOn.push({
        mbid: rel.releaseGroupMbid,
        title: rel.title,
        date: rel.date,
        primaryType: rel.primaryType,
        coverUrl: COVER(rel.releaseGroupMbid),
      });
      if (appearsOn.length >= 8) break;
    }

    const moreByArtist = await annotateMusicCards(
      db,
      artistRgs
        .filter((a) => !a.secondaryTypes.some((t) => SECONDARY_SKIP.has(t)))
        .sort((a, b) => (b.firstReleaseDate ?? '').localeCompare(a.firstReleaseDate ?? ''))
        .slice(0, 10)
        .map((a) => ({
          kind: 'album' as const,
          mbid: a.mbid,
          title: a.title,
          artistName: rec.artistCredit,
          artistMbid: rec.artistMbid ?? null,
          year: a.firstReleaseDate ? Number(a.firstReleaseDate.slice(0, 4)) || null : null,
          primaryType: a.primaryType,
          coverUrl: COVER(a.mbid),
        })),
    );

    const streamFileId = localTrack?.file_id ?? albumTrackRow?.file_id ?? null;
    return {
      mbid: rec.mbid,
      title: rec.title,
      artistName: rec.artistCredit ?? (localTrack?.metadata?.artistName as string | undefined) ?? 'Unknown artist',
      artistMbid: rec.artistMbid ?? (localTrack?.metadata?.artistMbid as string | undefined) ?? null,
      albumTitle: primaryAlbumTitle ?? (localTrack?.metadata?.albumTitle as string | undefined) ?? albumTrackRow?.album_title ?? null,
      albumMbid: albumMbid ?? (localTrack?.metadata?.albumMbid as string | undefined) ?? null,
      year: releaseDate ? Number(releaseDate.slice(0, 4)) || null : null,
      releaseDate,
      lengthMs: rec.lengthMs,
      disambiguation: rec.disambiguation,
      genres: cleanGenres(rec.genres),
      rating: rec.rating?.value != null ? Number((rec.rating.value * 2).toFixed(1)) : null,
      ratingVotes: rec.rating?.votesCount ?? 0,
      coverUrl: (albumMbid ? COVER(albumMbid) : null) ?? (localTrack?.metadata?.poster_path as string | undefined) ?? null,
      streamFileId,
      links: extractMusicLinks(rec.relations, 'recording', rec.mbid),
      credits: rec.credits ?? [],
      appearsOn,
      library: libEntry ? {
        workId: libEntry.id,
        albumWorkId: albumTrackRow?.album_id ?? null,
        fileId: streamFileId,
        status: albumTrackRow?.has_file ? ('available' as const) : libEntry.status,
        monitored: libEntry.monitored,
        sizeOnDisk: libEntry.sizeOnDisk,
        audioFormat: libEntry.audioFormat,
        tags: libEntry.tags,
        play,
      } : albumTrackRow?.has_file ? {
        workId: null,
        albumWorkId: albumTrackRow.album_id,
        albumTitle: albumTrackRow.album_title,
        fileId: streamFileId,
        status: 'available' as const,
        monitored: true,
        sizeOnDisk: 0,
        audioFormat: null,
        tags: [],
        play,
      } : null,
      moreByArtist,
    };
  });

  /** Keyless song lyrics (synced LRC + plain text): prefers local `.lrc` sidecar when fileId is provided, else LRCLIB cached in api_cache. */
  app.get<{ Querystring: { artist: string; title: string; album?: string; duration?: number; fileId?: string } }>('/api/music/lyrics', {
    schema: {
      querystring: {
        type: 'object',
        required: ['artist', 'title'],
        properties: {
          artist: { type: 'string', minLength: 1, maxLength: 200 },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          album: { type: 'string', maxLength: 200 },
          duration: { type: 'number', minimum: 0 },
          fileId: { type: 'string', format: 'uuid' },
        },
      },
    },
  }, async (req) => {
    const ELRC_WORD_RE = /<\d{1,3}:\d{2}(?:\.\d{1,3})?>[^\r\n<]*\S/;
    let offsetMs: number | null = null;
    let offsetUnavailable = false;
    if (req.query.fileId) {
      try {
        const { rows: [offRow] } = await db.query<{ offset_ms: number }>(
          `select offset_ms from music_lyric_offset where file_id = $1`,
          [req.query.fileId],
        );
        if (offRow && Number.isFinite(offRow.offset_ms)) offsetMs = offRow.offset_ms;
      } catch {
        offsetUnavailable = true;
      }
      const local = await readLocalLrcForFile(db, req.query.fileId);
      if (local) {
        const hasWordSync = Boolean(local.syncedLyrics && ELRC_WORD_RE.test(local.syncedLyrics));
        return { ...local, offsetMs, offsetUnavailable, hasWordSync };
      }
    }
    const rawDuration = req.query.duration;
    const durationSec = rawDuration && rawDuration > 0
      ? Math.round(rawDuration > 10000 ? rawDuration / 1000 : rawDuration)
      : null;
    const data = await cachedJson(
      db,
      '/lyrics',
      {
        artist: req.query.artist.trim().toLowerCase(),
        title: req.query.title.trim().toLowerCase(),
        ...(req.query.album ? { album: req.query.album.trim().toLowerCase() } : {}),
        ...(durationSec ? { duration: String(durationSec) } : {}),
      },
      async () => {
        if (agg) {
          const cloud = await agg.musicLyrics({
            artist: req.query.artist,
            title: req.query.title,
            album: req.query.album,
            duration: durationSec ?? undefined,
          }).catch(() => undefined);
          if (cloud) {
            if (cloud.found === false || (!cloud.syncedLyrics && !cloud.plainLyrics && !cloud.instrumental)) {
              return { found: false as const };
            }
            return {
              syncedLyrics: cloud.syncedLyrics ?? null,
              plainLyrics: cloud.plainLyrics ?? null,
              instrumental: Boolean(cloud.instrumental),
              source: 'aggregator' as const,
            };
          }
        }
        const tracked = trackingFetch(f ?? fetch);
        const lrc = new LrcLib({ userAgent: 'MUSE/0.1 ( https://github.com/muse-media )', fetch: tracked.fetch });
        const result = await lrc.get({
          artistName: req.query.artist,
          trackName: req.query.title,
          albumName: req.query.album ?? null,
          durationSec,
        });
        if (result) return result;
        const err = tracked.lastFailure();
        if (err) throw err;
        return { found: false as const };
      },
      'lrclib',
    );
    if ('found' in data && data.found === false) return { found: false, plainLyrics: null, syncedLyrics: null, instrumental: false, offsetMs, offsetUnavailable, hasWordSync: false };
    const synced = 'syncedLyrics' in data && typeof data.syncedLyrics === 'string' ? data.syncedLyrics : null;
    const hasWordSync = Boolean(synced && ELRC_WORD_RE.test(synced));
    return { found: true, ...data, offsetMs, offsetUnavailable, hasWordSync };
  });

  /** Cloud-cached audio features (BPM, musical key, loudness, ReplayGain) via the shared aggregator. */
  app.get<{ Params: { mbid: string } }>('/api/music/features/:mbid', {
    schema: { params: { type: 'object', properties: { mbid: { type: 'string', pattern: MBID_RE } } } },
  }, async (req) => {
    const mbid = req.params.mbid.toLowerCase();
    return cachedJson(
      db,
      `/features/${mbid}`,
      {},
      async () => {
        if (agg) {
          const cloud = await agg.musicFeatures(mbid).catch(() => undefined);
          if (cloud) return cloud;
        }
        return { mbid, found: false, bpm: null, key: null, scale: null, replayGainDb: null, loudnessDb: null };
      },
      'music-features',
    );
  });

  /** Cloud-cached HD artist banners, backgrounds, logos & thumbs (R2 edge resolved) via the shared aggregator. */
  app.get<{ Params: { mbid: string } }>('/api/music/banners/:mbid', {
    schema: { params: { type: 'object', properties: { mbid: { type: 'string', pattern: MBID_RE } } } },
  }, async (req) => {
    const mbid = req.params.mbid.toLowerCase();
    return cachedJson(
      db,
      `/banners/${mbid}`,
      {},
      async () => {
        if (agg) {
          const cloud = await agg.musicBanners(mbid).catch(() => undefined);
          if (cloud) return cloud;
        }
        return { mbid, banner: null, background: null, logo: null, thumb: null, backgrounds: [] as string[] };
      },
      'music-banners',
    );
  });

  /** Keyless 30-second audio preview URL for any track via iTunes Search API, cached in api_cache. */
  app.get<{ Querystring: { artist?: string; title: string } }>('/api/music/preview', {
    schema: {
      querystring: {
        type: 'object',
        required: ['title'],
        properties: {
          artist: { type: 'string', maxLength: 200 },
          title: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (req) => {
    const artist = (req.query.artist ?? '').trim();
    const title = req.query.title.trim();
    const hit = await cachedJson(
      db,
      '/preview',
      { artist: artist.toLowerCase(), title: title.toLowerCase() },
      async () => {
        const tracked = trackingFetch(f ?? fetch);
        const result = await lookupTrackPreview(artist, title, tracked.fetch);
        if (result) return result;
        const err = tracked.lastFailure();
        if (err) throw err;
        return { previewUrl: null };
      },
      'preview',
    );
    return hit;
  });

  /** Upcoming and recent concerts & tours for an artist (from the shared aggregator). */
  app.get<{ Params: { mbid: string } }>('/api/music/artist/:mbid/events', {
    schema: { params: { type: 'object', properties: { mbid: { type: 'string', pattern: MBID_RE } } } },
  }, async (req) => {
    const mbid = req.params.mbid.toLowerCase();
    const empty: ArtistEvents = { artistMbid: mbid, upcomingCount: 0, upcoming: [], past: [] };
    if (!agg) return empty;
    const hit = await cachedJson<ArtistEvents | null>(
      db,
      `/music/artist/${mbid}/events`,
      {},
      async () => (await agg.artistEvents(mbid).catch(() => undefined)) ?? null,
      'events',
    ).catch(() => null);
    return hit ?? empty;
  });

  /** Live shows from artists in the local music library, sorted soonest first. */
  app.get<{ Querystring: { limit?: number } }>('/api/music/concerts', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { limit: { type: 'integer', minimum: 1, maximum: 40 } },
      },
    },
  }, async (req) => {
    const limit = req.query.limit ?? 20;
    if (!agg) return { shows: [], artistsChecked: 0 };
    const { rows: artists } = await db.query<{ mbid: string; name: string; work_id: string; image: string | null }>(
      `select lower(e.value) as mbid, w.title as name, w.id as work_id,
              coalesce(w.metadata->>'poster_path', (select a.metadata->>'poster_path' from work a where a.kind = 'album' and a.metadata->>'parentWorkId' = w.id::text and a.metadata->>'poster_path' is not null limit 1)) as image
       from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current'
       where w.kind = 'artist' and w.added_at is not null and w.status = 'active'
       order by w.added_at desc
       limit 15`,
    );
    if (!artists.length) return { shows: [], artistsChecked: 0 };
    const results = await Promise.all(
      artists.map(async (a) => {
        const ev = await cachedJson<ArtistEvents | null>(
          db,
          `/music/artist/${a.mbid}/events`,
          {},
          async () => (await agg.artistEvents(a.mbid).catch(() => undefined)) ?? null,
          'events',
        ).catch(() => null);
        return (ev?.upcoming ?? []).map((s) => ({
          artistMbid: a.mbid,
          artistName: a.name,
          artistWorkId: a.work_id,
          artistImage: a.image,
          ...s,
        }));
      }),
    );
    const shows = results
      .flat()
      .filter((s) => !s.cancelled)
      .sort((a, b) => (a.date ?? '9999-99-99').localeCompare(b.date ?? '9999-99-99'))
      .slice(0, limit);
    return { shows, artistsChecked: artists.length };
  });
}
