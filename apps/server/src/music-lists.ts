// Music lists & charts (ListenBrainz sitewide charts, fresh releases, MusicBrainz Series/Collections, and personal
// ListenBrainz playlists/recommendations), plus music list subscriptions, exclusions, and the personal music wantlist.
import { createHash } from 'node:crypto';
import { cachedJson, type Aggregator } from '@muse/cache';
import type { Fetch } from '@muse/metadata';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { can, USER_COLS, type User } from './auth.ts';
import { enqueue, getSetting, setSetting } from './jobs.ts';
import { addAlbum, addArtist, addTrack, CAA_RELEASE_COVER, COVER, listenBrainz, musicBrainz } from './music.ts';
import { annotateMusicCards, lookupMusicOwnership } from './music-discover.ts';
import { deleteMusicListPlaylists, syncMusicListPlaylists } from './music-power.ts';
import { createMusicRequest } from './routes-people.ts';
import { openFields, sealFields } from './secrets.ts';

export type MusicListItem = {
  rank: number;
  kind: 'artist' | 'album' | 'track';
  mbid: string;
  title: string;
  artistName?: string | null;
  artistMbid?: string | null;
  albumTitle?: string | null;
  albumMbid?: string | null;
  recordingMbid?: string | null;
  trackTitle?: string | null;
  year?: number | null;
  releaseDate?: string | null;
  primaryType?: string | null;
  coverUrl?: string | null;
  fallbackCoverUrl?: string | null;
  listenCount?: number;
  inLibrary?: boolean;
  workId?: string | null;
  status?: 'none' | 'available' | 'wanted' | 'skipped';
};

export type MusicList = {
  id: string;
  source: 'listenbrainz' | 'musicbrainz';
  title: string;
  description: string;
  url?: string | null;
  owner?: string | null;
  count: number;
  builtAt: string;
  items: MusicListItem[];
};

export type MusicListMode = 'shelf' | 'watchlist' | 'add';
export type MusicListOptions = {
  kinds?: ('artist' | 'album' | 'track')[];
  yearFrom?: number;
  yearTo?: number;
  perSync?: number;
  onLeave?: 'keep' | 'unmonitor';
  /** For track-backed playlists (ListenBrainz Weekly Exploration/Jams/playlists): add individual songs instead of whole albums. */
  addAsSongs?: boolean;
  /** Sync owned items in this list as a playable audio playlist on connected Plex / Jellyfin / Navidrome servers (admin). */
  syncPlaylist?: boolean;
};

type Sub = { id: string; user_id: string; list_id: string; title: string; mode: MusicListMode; options: MusicListOptions };
export type MusicListSyncResult = { added: number; requested: number; watchlisted: number; owned: number; excluded: number; filtered: number; waiting: number; refused: number; left: number; playlistServers?: string[]; playlistError?: string; error?: string };

const UUID_PART = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MUSIC_LIST_ID = `^(music-(trending-albums|trending-artists|fresh-releases|top-albums-month|top-albums-all)|mb-(series|collection)-${UUID_PART}|lb-playlist-${UUID_PART}|lb-me-(exploration|jams|top-albums|top-artists))$`;
const PER_SYNC = 25;

type CuratedDef = { id: string; source: 'listenbrainz' | 'musicbrainz'; title: string; description: string; url?: string };

const CURATED_CHARTS: CuratedDef[] = [
  { id: 'music-trending-albums', source: 'listenbrainz', title: 'Trending albums this week', description: 'Most listened albums across ListenBrainz over the past 7 days.', url: 'https://listenbrainz.org/explore/' },
  { id: 'music-fresh-releases', source: 'listenbrainz', title: 'Fresh & upcoming albums', description: 'New and upcoming studio albums and EPs tracked by ListenBrainz & MusicBrainz.', url: 'https://listenbrainz.org/explore/fresh-releases/' },
  { id: 'music-trending-artists', source: 'listenbrainz', title: 'Trending artists this week', description: 'Most played artists across ListenBrainz this week.', url: 'https://listenbrainz.org/explore/' },
  { id: 'music-top-albums-month', source: 'listenbrainz', title: 'Top albums this month', description: 'Top albums listened to across ListenBrainz this month.', url: 'https://listenbrainz.org/explore/' },
  { id: 'music-top-albums-all', source: 'listenbrainz', title: 'All-time most listened albums', description: 'All-time most played albums on ListenBrainz.', url: 'https://listenbrainz.org/explore/' },
  { id: 'mb-series-bb3d9d84-75b8-4e67-8ad7-dcc38f764bf3', source: 'musicbrainz', title: 'Rolling Stone’s 500 Greatest Albums', description: 'Classic albums from Rolling Stone’s 500 Greatest Albums of All Time (MusicBrainz Series).', url: 'https://musicbrainz.org/series/bb3d9d84-75b8-4e67-8ad7-dcc38f764bf3' },
  { id: 'mb-series-42f5fde0-4112-4a23-ba8f-58fa03f564b4', source: 'musicbrainz', title: 'Mercury Prize Winners', description: 'Annual prize awarded for the best album released in the UK and Ireland.', url: 'https://musicbrainz.org/series/42f5fde0-4112-4a23-ba8f-58fa03f564b4' },
  { id: 'mb-series-64249380-b076-4a9d-aa41-e617d81fa1c9', source: 'musicbrainz', title: 'Grammy Album of the Year', description: 'Nominees & winners of the Grammy Award for Album of the Year.', url: 'https://musicbrainz.org/series/64249380-b076-4a9d-aa41-e617d81fa1c9' },
];

class MusicListError extends Error {
  statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

type LbAccount = { username: string; token?: string; scrobble?: boolean };

async function getLbAccount(db: pg.Pool, userId: string): Promise<LbAccount | null> {
  const raw = await getSetting<Record<string, unknown>>(db, `listenbrainz:${userId}`);
  if (!raw || typeof raw.username !== 'string' || !raw.username.trim()) return null;
  const opened = openFields(raw) as { username: string; token?: string; scrobble?: boolean };
  return { username: opened.username.trim(), token: opened.token, scrobble: Boolean(opened.scrobble) };
}

/** Partitions ListenBrainz cache entries by authorization context so private/token-bearing responses never leak across users. */
function lbAuthScope(userId: string | undefined, token: string | undefined): { pathPrefix: string; query: Record<string, string> } {
  if (!userId || !token) return { pathPrefix: '/lists/public', query: {} };
  const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 16);
  return { pathPrefix: `/lists/auth/${userId}`, query: { auth: tokenHash } };
}

async function clearLbAuthCache(db: pg.Pool, userId: string): Promise<void> {
  await db.query(`delete from api_cache where key like $1`, [`listenbrainz:/lists/auth/${userId}/%`]);
}

const SECONDARY_SKIP = new Set(['Live', 'Compilation', 'Remix', 'DJ-mix', 'Demo', 'Soundtrack']);

/** Loads a full music list by ID (prefers the shared aggregator for public charts/series, cached 6 hours in api_cache). */
export async function getMusicList(db: pg.Pool, f: Fetch | undefined, userId: string | undefined, id: string, agg?: Aggregator): Promise<MusicList> {
  const mb = musicBrainz(f);
  const lb = listenBrainz(f);
  const builtAt = new Date().toISOString();

  // Public charts & MusicBrainz series/collections: ask the shared aggregator first when available.
  if (agg && !id.startsWith('lb-me-') && !id.startsWith('lb-playlist-')) {
    try {
      const fromAgg = await agg.musicJson<MusicList>(`/v1/music/lists/${id}`);
      if (fromAgg?.items) {
        const items = await annotateMusicCards(db, fromAgg.items);
        return { ...fromAgg, count: items.length, items };
      }
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 404) throw new MusicListError('No such music list', 404);
    }
  }

  if (id === 'music-trending-albums' || id === 'music-top-albums-month' || id === 'music-top-albums-all') {
    const range = id === 'music-trending-albums' ? 'week' : id === 'music-top-albums-month' ? 'month' : 'all_time';
    const meta = CURATED_CHARTS.find((c) => c.id === id)!;
    const rows = await cachedJson(db, `/lists/${id}`, {}, () => lb.sitewideReleaseGroups(range, 60), 'listenbrainz');
    const seen = new Set<string>();
    const deduped = rows.filter((r) => {
      const k = r.releaseGroupMbid.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, 50);
    const items = await annotateMusicCards(db, deduped.map((r, i) => ({
      rank: i + 1,
      kind: 'album' as const,
      mbid: r.releaseGroupMbid,
      title: r.title,
      artistName: r.artistName,
      artistMbid: r.artistMbid,
      coverUrl: r.caaReleaseMbid ? CAA_RELEASE_COVER(r.caaReleaseMbid, r.caaId) : COVER(r.releaseGroupMbid),
      fallbackCoverUrl: r.caaReleaseMbid ? COVER(r.releaseGroupMbid) : null,
      listenCount: r.listenCount,
    })));
    return { id, source: 'listenbrainz', title: meta.title, description: meta.description, url: meta.url, count: items.length, builtAt, items };
  }

  if (id === 'music-trending-artists') {
    const meta = CURATED_CHARTS.find((c) => c.id === id)!;
    const [rows, albums] = await Promise.all([
      cachedJson(db, `/lists/${id}`, {}, () => lb.sitewideArtists('week', 50), 'listenbrainz'),
      cachedJson(db, '/lists/music-trending-albums', {}, () => lb.sitewideReleaseGroups('week', 60), 'listenbrainz').catch(() => []),
    ]);
    const coverByArtist = new Map<string, string>();
    for (const a of albums) {
      if (a.artistMbid && !coverByArtist.has(a.artistMbid)) {
        coverByArtist.set(a.artistMbid, a.caaReleaseMbid ? CAA_RELEASE_COVER(a.caaReleaseMbid, a.caaId) : COVER(a.releaseGroupMbid));
      }
    }
    const items = await annotateMusicCards(db, rows.map((r, i) => ({
      rank: i + 1,
      kind: 'artist' as const,
      mbid: r.artistMbid,
      title: r.name,
      coverUrl: coverByArtist.get(r.artistMbid) ?? null,
      listenCount: r.listenCount,
    })));
    return { id, source: 'listenbrainz', title: meta.title, description: meta.description, url: meta.url, count: items.length, builtAt, items };
  }

  if (id === 'music-fresh-releases') {
    const meta = CURATED_CHARTS.find((c) => c.id === id)!;
    const rows = await cachedJson(db, `/lists/${id}`, {}, () => lb.freshReleases({ days: 45, future: true }), 'listenbrainz');
    const filtered = rows.filter((r) => (!r.primaryType || r.primaryType === 'Album' || r.primaryType === 'EP') && !r.secondaryTypes.some((t) => SECONDARY_SKIP.has(t)));
    const pool = filtered.length >= 8 ? filtered : rows;
    const seen = new Set<string>();
    const unique = pool.filter((r) => {
      const k = r.releaseGroupMbid.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    unique.sort((a, b) => Number(Boolean(b.caaReleaseMbid)) - Number(Boolean(a.caaReleaseMbid)));
    const sourceRows = unique.slice(0, 60);
    const items = await annotateMusicCards(db, sourceRows.map((r, i) => ({
      rank: i + 1,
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
    })));
    return { id, source: 'listenbrainz', title: meta.title, description: meta.description, url: meta.url, count: items.length, builtAt, items };
  }

  if (id.startsWith('mb-series-')) {
    const mbid = id.slice('mb-series-'.length);
    const s = await cachedJson(db, `/lists/mb-series/${mbid}`, {}, () => mb.series(mbid), 'musicbrainz').catch(() => {
      throw new MusicListError('MusicBrainz series not found', 404);
    });
    const curated = CURATED_CHARTS.find((c) => c.id === id);
    const items = await annotateMusicCards(db, (s.items ?? []).map((it, i) => ({
      rank: it.position || i + 1,
      kind: it.kind,
      mbid: it.mbid,
      title: it.title,
      artistName: it.artistCredit ?? null,
      artistMbid: it.artistMbid ?? null,
      releaseDate: it.firstReleaseDate ?? null,
      year: it.firstReleaseDate ? Number(it.firstReleaseDate.slice(0, 4)) || null : null,
      primaryType: it.primaryType ?? null,
      coverUrl: it.kind === 'album' ? COVER(it.mbid) : null,
    })));
    return {
      id,
      source: 'musicbrainz',
      title: curated?.title ?? s.name,
      description: curated?.description ?? (s.disambiguation || `MusicBrainz ${s.type ?? 'series'}.`),
      url: `https://musicbrainz.org/series/${mbid}`,
      count: items.length,
      builtAt,
      items,
    };
  }

  if (id.startsWith('mb-collection-')) {
    const mbid = id.slice('mb-collection-'.length);
    const c = await cachedJson(db, `/lists/mb-collection/${mbid}`, {}, () => mb.collection(mbid), 'musicbrainz').catch(() => {
      throw new MusicListError('MusicBrainz collection not found', 404);
    });
    const items = await annotateMusicCards(db, c.items.map((it, i) => ({
      rank: i + 1,
      kind: it.kind,
      mbid: it.mbid,
      title: it.title,
      artistName: it.artistCredit ?? null,
      artistMbid: it.artistMbid ?? null,
      releaseDate: it.firstReleaseDate ?? null,
      year: it.firstReleaseDate ? Number(it.firstReleaseDate.slice(0, 4)) || null : null,
      primaryType: it.primaryType ?? null,
      coverUrl: it.kind === 'album' ? COVER(it.mbid) : null,
    })));
    return {
      id,
      source: 'musicbrainz',
      title: c.name,
      description: c.owner ? `Public MusicBrainz collection by ${c.owner}.` : 'Public MusicBrainz collection.',
      owner: c.owner,
      url: `https://musicbrainz.org/collection/${mbid}`,
      count: items.length,
      builtAt,
      items,
    };
  }

  if (id.startsWith('lb-playlist-')) {
    const mbid = id.slice('lb-playlist-'.length);
    const acc = userId ? await getLbAccount(db, userId) : null;
    const scope = lbAuthScope(userId, acc?.token);
    const pl = await cachedJson(db, `${scope.pathPrefix}/lb-playlist/${mbid}`, scope.query, () => lb.playlist(mbid, { token: acc?.token }), 'listenbrainz').catch(() => {
      throw new MusicListError('ListenBrainz playlist not found', 404);
    });
    // Deduplicate playlist tracks into unique albums (when releaseGroupMbid exists) or artists.
    const seen = new Set<string>();
    const raw: Omit<MusicListItem, 'inLibrary' | 'workId' | 'status'>[] = [];
    for (const t of pl.tracks) {
      if (t.releaseGroupMbid) {
        const k = `album:${t.releaseGroupMbid}:${t.recordingMbid ?? ''}`;
        if (seen.has(k)) continue;
        seen.add(k);
        raw.push({
          rank: raw.length + 1,
          kind: 'album',
          mbid: t.releaseGroupMbid,
          title: t.albumTitle || t.title,
          artistName: t.artistName,
          artistMbid: t.artistMbid,
          albumTitle: t.albumTitle || null,
          albumMbid: t.releaseGroupMbid,
          recordingMbid: t.recordingMbid,
          trackTitle: t.title,
          coverUrl: t.caaReleaseMbid ? CAA_RELEASE_COVER(t.caaReleaseMbid, t.caaId) : COVER(t.releaseGroupMbid),
        });
      } else if (t.recordingMbid) {
        const k = `track:${t.recordingMbid}`;
        if (seen.has(k)) continue;
        seen.add(k);
        raw.push({
          rank: raw.length + 1,
          kind: 'track',
          mbid: t.recordingMbid,
          title: t.title,
          artistName: t.artistName,
          artistMbid: t.artistMbid,
          albumTitle: t.albumTitle || null,
          recordingMbid: t.recordingMbid,
          trackTitle: t.title,
          coverUrl: t.caaReleaseMbid ? CAA_RELEASE_COVER(t.caaReleaseMbid, t.caaId) : null,
        });
      } else if (t.artistMbid) {
        const k = `artist:${t.artistMbid}`;
        if (seen.has(k)) continue;
        seen.add(k);
        raw.push({
          rank: raw.length + 1,
          kind: 'artist',
          mbid: t.artistMbid,
          title: t.artistName,
          coverUrl: t.caaReleaseMbid ? CAA_RELEASE_COVER(t.caaReleaseMbid, t.caaId) : null,
        });
      }
    }
    const items = await annotateMusicCards(db, raw);
    return {
      id,
      source: 'listenbrainz',
      title: pl.title,
      description: pl.description || `ListenBrainz playlist by ${pl.creator}.`,
      owner: pl.creator,
      url: `https://listenbrainz.org/playlist/${mbid}`,
      count: items.length,
      builtAt: pl.date ?? builtAt,
      items,
    };
  }

  if (id.startsWith('lb-me-')) {
    if (!userId) throw new MusicListError('Sign in first', 401);
    const acc = await getLbAccount(db, userId);
    if (!acc) throw new MusicListError('Connect your ListenBrainz username in Settings first', 400);

    if (id === 'lb-me-top-albums') {
      const rows = await cachedJson(db, `/lists/lb-user-albums/${acc.username}`, {}, () => lb.userTopReleaseGroups(acc.username, 'all_time', 40), 'listenbrainz');
      const items = await annotateMusicCards(db, rows.map((r, i) => ({
        rank: i + 1,
        kind: 'album' as const,
        mbid: r.releaseGroupMbid,
        title: r.title,
        artistName: r.artistName,
        artistMbid: r.artistMbid,
        coverUrl: r.caaReleaseMbid ? CAA_RELEASE_COVER(r.caaReleaseMbid, r.caaId) : COVER(r.releaseGroupMbid),
        listenCount: r.listenCount,
      })));
      return { id, source: 'listenbrainz', title: `${acc.username}’s top albums`, description: 'Your all-time most listened albums on ListenBrainz.', owner: acc.username, url: `https://listenbrainz.org/user/${encodeURIComponent(acc.username)}/charts/`, count: items.length, builtAt, items };
    }

    if (id === 'lb-me-top-artists') {
      const rows = await cachedJson(db, `/lists/lb-user-artists/${acc.username}`, {}, () => lb.userTopArtists(acc.username, 'all_time', 40), 'listenbrainz');
      const items = await annotateMusicCards(db, rows.map((r, i) => ({
        rank: i + 1,
        kind: 'artist' as const,
        mbid: r.artistMbid,
        title: r.name,
        coverUrl: null as string | null,
        listenCount: r.listenCount,
      })));
      return { id, source: 'listenbrainz', title: `${acc.username}’s top artists`, description: 'Your all-time most listened artists on ListenBrainz.', owner: acc.username, url: `https://listenbrainz.org/user/${encodeURIComponent(acc.username)}/charts/`, count: items.length, builtAt, items };
    }

    // Weekly Exploration / Weekly Jams from createdfor playlists.
    const scope = lbAuthScope(userId, acc.token);
    const createdFor = await cachedJson(db, `${scope.pathPrefix}/lb-createdfor/${acc.username}`, { ...scope.query, count: '10' }, () => lb.userPlaylists(acc.username, { token: acc.token, createdFor: true, count: 10 }), 'listenbrainz');
    const want = id === 'lb-me-exploration' ? 'weekly-exploration' : 'weekly-jams';
    const match = createdFor.find((p) => p.sourcePatch === want || p.title.toLowerCase().includes(want.replace('-', ' ')));
    if (!match) throw new MusicListError(`No ${want === 'weekly-exploration' ? 'Weekly Exploration' : 'Weekly Jams'} playlist found for ${acc.username} yet`, 404);
    const full = await getMusicList(db, f, userId, `lb-playlist-${match.mbid}`);
    return { ...full, id };
  }

  throw new MusicListError('No such music list', 404);
}

/** When `addAsSongs` is enabled on a track-backed playlist, convert each album entry that carries a recordingMbid into an individual track item. */
function effectiveItems(items: MusicListItem[], o: MusicListOptions): MusicListItem[] {
  if (!o.addAsSongs) {
    // Deduplicate album entries when a playlist had multiple tracks from the same album.
    const seen = new Set<string>();
    return items.filter((i) => {
      const key = `${i.kind}:${i.mbid.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const seen = new Set<string>();
  const out: MusicListItem[] = [];
  for (const i of items) {
    const mapped: MusicListItem = i.recordingMbid
      ? {
          ...i,
          kind: 'track',
          mbid: i.recordingMbid,
          title: i.trackTitle || i.title,
          albumTitle: i.albumTitle ?? (i.kind === 'album' ? i.title : null),
          albumMbid: i.albumMbid ?? (i.kind === 'album' ? i.mbid : null),
        }
      : i;
    const key = `${mapped.kind}:${mapped.mbid.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mapped);
  }
  return out;
}

export function matchesMusicList(item: MusicListItem, o: MusicListOptions): boolean {
  return (!o.kinds?.length || o.kinds.includes(item.kind))
    && (o.yearFrom === undefined || item.year == null || item.year >= o.yearFrom)
    && (o.yearTo === undefined || item.year == null || item.year <= o.yearTo);
}

function isDoneForMode(acted: string | undefined, mode: MusicListMode): boolean {
  if (!acted) return false;
  if (mode === 'add') return acted === 'added' || acted === 'requested' || acted === 'excluded' || acted === 'refused';
  if (mode === 'watchlist') return acted === 'watchlisted' || acted === 'added' || acted === 'requested' || acted === 'excluded';
  return false;
}

async function standing(db: pg.Pool, userId: string, items: MusicListItem[]) {
  const keys = items.map((i) => `${i.kind}:${i.mbid.toLowerCase()}`);
  const q = async (sql: string) => new Set((await db.query<{ k: string }>(sql, [keys, userId])).rows.map((r) => r.k));
  const [owned, excluded, watchlisted] = await Promise.all([
    lookupMusicOwnership(db, items).then((m) => new Set(m.keys())),
    q(`select kind || ':' || lower(mbid) as k from music_list_exclusion where kind || ':' || lower(mbid) = any ($1) and $2::uuid is not null`),
    q(`select kind || ':' || lower(mbid) as k from music_watchlist_item where user_id = $2 and kind || ':' || lower(mbid) = any ($1)`),
  ]);
  return { owned, excluded, watchlisted };
}

export async function previewMusicSubscription(
  db: pg.Pool,
  userId: string,
  list: MusicList,
  mode: MusicListMode,
  o: MusicListOptions,
  subscriptionId?: string,
) {
  const items = effectiveItems(list.items, o);
  const [s, done] = await Promise.all([
    standing(db, userId, items),
    subscriptionId
      ? db.query<{ k: string; acted: string }>(
          `select i.kind || ':' || lower(i.mbid) as k, i.acted
           from music_list_subscription_item i
           join music_list_subscription sub on sub.id = i.subscription_id
           where i.subscription_id = $1 and sub.user_id = $2`,
          [subscriptionId, userId],
        ).then((res) => new Map(res.rows.map((x) => [x.k, x.acted])))
      : Promise.resolve(new Map<string, string>()),
  ]);
  const k = (i: MusicListItem) => `${i.kind}:${i.mbid.toLowerCase()}`;
  const matching = items.filter((i) => matchesMusicList(i, o));
  const todo = mode === 'shelf'
    ? []
    : matching.filter((i) =>
        !s.excluded.has(k(i))
        && !isDoneForMode(done.get(k(i)), mode)
        && (mode === 'add' ? !s.owned.has(k(i)) : !s.watchlisted.has(k(i))),
      );
  const perSync = o.perSync ?? PER_SYNC;
  return {
    total: items.length,
    matching: matching.length,
    owned: matching.filter((i) => s.owned.has(k(i))).length,
    excluded: matching.filter((i) => s.excluded.has(k(i))).length,
    onWatchlist: matching.filter((i) => s.watchlisted.has(k(i))).length,
    toAct: todo.length,
    firstSync: Math.min(todo.length, perSync),
    perSync,
    sample: todo.slice(0, 12),
  };
}

export async function syncMusicSubscription(db: pg.Pool, f: Fetch | undefined, subId: string, agg?: Aggregator): Promise<MusicListSyncResult | undefined> {
  const sub = (await db.query<Sub>(`select id, user_id, list_id, title, mode, options from music_list_subscription where id = $1`, [subId])).rows[0];
  if (!sub) return undefined;
  const r: MusicListSyncResult = { added: 0, requested: 0, watchlisted: 0, owned: 0, excluded: 0, filtered: 0, waiting: 0, refused: 0, left: 0 };
  try {
    const list = await getMusicList(db, f, sub.user_id, sub.list_id, agg);
    const items = effectiveItems(list.items, sub.options);
    const user = (await db.query<User>(`select ${USER_COLS} from app_user where id = $1`, [sub.user_id])).rows[0];
    const done = new Map((await db.query<{ k: string; acted: string; left_at: Date | null }>(
      `select kind || ':' || lower(mbid) as k, acted, left_at from music_list_subscription_item where subscription_id = $1`,
      [sub.id],
    )).rows.map((x) => [x.k, x]));
    const k = (i: { kind: string; mbid: string }) => `${i.kind}:${i.mbid.toLowerCase()}`;
    const onList = new Set(items.map(k));

    const gone = [...done].filter(([key, row]) => !row.left_at && !onList.has(key)).map(([key]) => key);
    const back = [...done].filter(([key, row]) => row.left_at && onList.has(key)).map(([key]) => key);
    if (gone.length) {
      const client = await db.connect();
      try {
        await client.query('begin');
        await client.query(`update music_list_subscription_item set left_at = now() where subscription_id = $1 and kind || ':' || lower(mbid) = any ($2)`, [sub.id, gone]);
        if (sub.options.onLeave === 'unmonitor') {
          const { rows: unmonitored } = await client.query<{ id: string; kind: string }>(
            `update work w
             set monitored = false,
                 metadata = case when w.kind = 'artist' then w.metadata || '{"monitorAlbums":"none"}'::jsonb else w.metadata end
             from external_id e
             where e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace in ('artist', 'release_group', 'recording') and e.status = 'current'
               and (case when e.namespace = 'release_group' then 'album' when e.namespace = 'recording' then 'track' else 'artist' end) || ':' || lower(e.value) = any ($1)
               and exists (select 1 from music_list_subscription_item i where i.subscription_id = $2 and i.kind = case when e.namespace = 'release_group' then 'album' when e.namespace = 'recording' then 'track' else 'artist' end and lower(i.mbid) = lower(e.value) and i.acted in ('added', 'requested'))
               and not exists (select 1 from music_list_subscription_item i where i.subscription_id <> $2 and i.kind = case when e.namespace = 'release_group' then 'album' when e.namespace = 'recording' then 'track' else 'artist' end and lower(i.mbid) = lower(e.value) and i.left_at is null and i.acted in ('added', 'requested'))
             returning w.id, w.kind`,
            [gone, sub.id],
          );
          const artistIds = unmonitored.filter((u) => u.kind === 'artist').map((u) => u.id);
          if (artistIds.length) {
            await client.query(
              `update work w set monitored = false
               where w.kind = 'album' and w.metadata->>'parentWorkId' = any ($1::text[])
                 and not exists (
                   select 1 from external_id ae
                   join music_list_subscription_item ai on ai.kind = 'album' and lower(ai.mbid) = lower(ae.value)
                   where ae.work_id = w.id and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
                     and ai.left_at is null and ai.acted in ('added', 'requested')
                 )`,
              [artistIds],
            );
          }
        }
        await client.query('commit');
        r.left = gone.length;
      } catch (e) {
        await client.query('rollback');
        throw e;
      } finally {
        client.release();
      }
    }
    if (back.length) await db.query(`update music_list_subscription_item set left_at = null where subscription_id = $1 and kind || ':' || lower(mbid) = any ($2)`, [sub.id, back]);

    if (sub.mode !== 'shelf' && user) {
      const s = await standing(db, sub.user_id, items);
      const record = (i: MusicListItem, acted: string) => db.query(
        `insert into music_list_subscription_item (subscription_id, kind, mbid, acted) values ($1, $2, $3, $4)
         on conflict (subscription_id, kind, mbid) do update set acted = $4, left_at = null`,
        [sub.id, i.kind, i.mbid.toLowerCase(), acted],
      );
      const mb = musicBrainz(f);
      const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
      let budget = sub.options.perSync ?? PER_SYNC;
      for (const i of items) {
        if (isDoneForMode(done.get(k(i))?.acted, sub.mode)) continue;
        if (!matchesMusicList(i, sub.options)) { r.filtered++; continue; }
        if (s.excluded.has(k(i))) { r.excluded++; continue; }
        if (sub.mode === 'watchlist') {
          if (s.watchlisted.has(k(i))) { await record(i, 'watchlisted'); continue; }
          if (budget-- <= 0) { r.waiting++; continue; }
          await db.query(
            `insert into music_watchlist_item (user_id, kind, mbid, title, artist_name, year, cover_url, source) values ($1, $2, $3, $4, $5, $6, $7, 'list') on conflict do nothing`,
            [sub.user_id, i.kind, i.mbid.toLowerCase(), i.title, i.artistName ?? null, i.year ?? null, i.coverUrl ?? null],
          );
          await record(i, 'watchlisted');
          r.watchlisted++;
          continue;
        }
        if (s.owned.has(k(i))) { await record(i, 'owned'); r.owned++; continue; }
        if (budget <= 0) { r.waiting++; continue; }
        budget--;
        if (can(user, 'admin')) {
          try {
            if (i.kind === 'artist') await addArtist(db, mb, i.mbid, 'all', root?.id, f);
            else if (i.kind === 'track') await addTrack(db, mb, i.mbid, root?.id, { title: i.title, artistName: i.artistName, artistMbid: i.artistMbid, albumTitle: i.albumTitle, albumMbid: i.albumMbid, year: i.year });
            else await addAlbum(db, mb, i.mbid, root?.id);
            await record(i, 'added');
            r.added++;
          } catch { r.waiting++; }
        } else {
          const res = await createMusicRequest(db, f, user, {
            type: i.kind, mbid: i.mbid, title: i.title, artistName: i.artistName ?? undefined, albumTitle: i.albumTitle ?? undefined, albumMbid: i.albumMbid ?? undefined, year: i.year ?? null, note: `From the list “${list.title}”`,
          }).catch(() => ({ code: 500, body: undefined }));
          if (res.code === 201) {
            const approved = (res.body as { status?: string } | undefined)?.status === 'approved';
            await record(i, approved ? 'added' : 'requested');
            if (approved) r.added++; else r.requested++;
          } else if (res.code === 409) {
            await record(i, 'requested');
            r.requested++;
          } else if (res.code === 403) {
            await record(i, 'refused');
            r.refused++;
          } else r.waiting++;
        }
      }
    }
    if (sub.options.syncPlaylist && user && can(user, 'admin')) {
      const plRes = await syncMusicListPlaylists(db, sub, items, f);
      if (plRes.servers.length) r.playlistServers = plRes.servers;
      if (plRes.error) r.playlistError = plRes.error;
    }
  } catch (err) {
    r.error = (err as Error).message;
  }
  await db.query(`update music_list_subscription set synced_at = now(), result = $2 where id = $1`, [sub.id, JSON.stringify(r)]);
  return r;
}

export async function syncMusicLists(db: pg.Pool, f?: Fetch, agg?: Aggregator) {
  const { rows } = await db.query<{ id: string }>(`select id from music_list_subscription where mode <> 'shelf' or coalesce((options->>'syncPlaylist')::boolean, false) order by synced_at nulls first`);
  for (const { id } of rows) await syncMusicSubscription(db, f, id, agg);
}

const OPTIONS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kinds: { type: 'array', items: { enum: ['artist', 'album', 'track'] }, maxItems: 3 },
    yearFrom: { type: 'integer', minimum: 1870, maximum: 2200 },
    yearTo: { type: 'integer', minimum: 1870, maximum: 2200 },
    perSync: { type: 'integer', minimum: 1, maximum: 200 },
    onLeave: { enum: ['keep', 'unmonitor'] },
    addAsSongs: { type: 'boolean' },
    syncPlaylist: { type: 'boolean' },
  },
} as const;
const MODE_SCHEMA = { enum: ['shelf', 'watchlist', 'add'] } as const;
const SUB_SELECT = `select id, list_id as "listId", title, mode, options, synced_at as "syncedAt", result, created_at as "createdAt",
  (select count(*)::int from music_list_subscription_item i where i.subscription_id = s.id and i.acted in ('added', 'requested', 'watchlisted') and i.left_at is null) as acted
  from music_list_subscription s`;

export function musicListRoutes(app: FastifyInstance, { db, fetch: f, agg }: { db: pg.Pool; fetch?: Fetch; agg?: Aggregator }) {
  const mb = musicBrainz(f);
  const lb = listenBrainz(f);
  const failed = (reply: FastifyReply, err: unknown) => {
    if (err instanceof MusicListError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  const idParam = { type: 'object', properties: { id: { type: 'string', pattern: MUSIC_LIST_ID } } } as const;

  // —— Featured music charts & curated MusicBrainz series ——
  app.get('/api/music/lists', async () => {
    const fromAgg = agg ? await agg.musicJson<{ lists?: MusicList[] }>('/v1/music/lists').catch(() => undefined) : undefined;
    if (fromAgg?.lists?.length) {
      const lists = await Promise.all(fromAgg.lists.map(async (l) => ({
        ...l,
        items: await annotateMusicCards(db, (l.items ?? []).slice(0, 12)),
      })));
      return { lists };
    }
    const lists = await Promise.all(CURATED_CHARTS.map(async (c) => {
      try {
        const full = await getMusicList(db, f, undefined, c.id, agg);
        return { ...full, items: full.items.slice(0, 12) };
      } catch {
        return { id: c.id, source: c.source, title: c.title, description: c.description, url: c.url, count: 0, builtAt: new Date().toISOString(), items: [] as MusicListItem[] };
      }
    }));
    return { lists };
  });

  app.get<{ Querystring: { q: string } }>('/api/music/lists/search', {
    schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', minLength: 2, maxLength: 100 } } } },
  }, async (req) => {
    const q = req.query.q.trim().toLowerCase();
    const local = CURATED_CHARTS
      .filter((c) => c.title.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .map((c) => ({ id: c.id, source: c.source, title: c.title, description: c.description, url: c.url, items: [] as MusicListItem[] }));
    const remote = await mb.searchSeries(req.query.q.trim(), { limit: 12 }).catch(() => []);
    const seen = new Set(local.map((l) => l.id));
    const seriesLists = remote
      .filter((s) => !s.type || /release|album|artist|award/i.test(s.type))
      .map((s) => ({
        id: `mb-series-${s.mbid}`,
        source: 'musicbrainz' as const,
        title: s.name,
        description: s.disambiguation || `MusicBrainz ${s.type ?? 'series'}.`,
        url: `https://musicbrainz.org/series/${s.mbid}`,
        items: [] as MusicListItem[],
      }))
      .filter((l) => !seen.has(l.id));
    return { lists: [...local, ...seriesLists] };
  });

  /** Resolve a pasted MusicBrainz Series/Collection or ListenBrainz Playlist/User URL into a music list ID. */
  app.get<{ Querystring: { url: string } }>('/api/music/lists/resolve', {
    schema: { querystring: { type: 'object', required: ['url'], properties: { url: { type: 'string', maxLength: 500 } } } },
  }, async (req, reply) => {
    const u = req.query.url.trim();
    const series = new RegExp(`musicbrainz\\.org/series/(${UUID_PART})`, 'i').exec(u);
    if (series) return { id: `mb-series-${series[1]!.toLowerCase()}` };
    const col = new RegExp(`musicbrainz\\.org/collection/(${UUID_PART})`, 'i').exec(u);
    if (col) return { id: `mb-collection-${col[1]!.toLowerCase()}` };
    const pl = new RegExp(`listenbrainz\\.org/playlist/(${UUID_PART})`, 'i').exec(u);
    if (pl) return { id: `lb-playlist-${pl[1]!.toLowerCase()}` };
    return reply.code(404).send({ error: 'Paste a MusicBrainz series, MusicBrainz collection, or ListenBrainz playlist link.' });
  });

  // —— Subscriptions ——
  app.get<{ Querystring: { items?: string } }>('/api/music/lists/subscriptions', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const subs = (await db.query<{ listId: string }>(`${SUB_SELECT} where user_id = $1 order by created_at`, [req.user.id])).rows;
    if (req.query.items !== '1') return subs;
    const uid = req.user.id;
    return Promise.all(subs.map(async (s) => ({
      ...s,
      items: ((await getMusicList(db, f, uid, s.listId, agg).catch(() => undefined))?.items ?? []).slice(0, 20),
    })));
  });

  app.post<{ Body: { listId: string; mode: MusicListMode; options?: MusicListOptions; subscriptionId?: string } }>('/api/music/lists/subscriptions/preview', {
    schema: { body: { type: 'object', required: ['listId', 'mode'], additionalProperties: false, properties: { listId: { type: 'string', pattern: MUSIC_LIST_ID }, mode: MODE_SCHEMA, options: OPTIONS_SCHEMA, subscriptionId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    try {
      const list = await getMusicList(db, f, req.user.id, req.body.listId, agg);
      return await previewMusicSubscription(db, req.user.id, list, req.body.mode, req.body.options ?? {}, req.body.subscriptionId);
    } catch (e) { return failed(reply, e); }
  });

  app.post<{ Body: { listId: string; mode: MusicListMode; options?: MusicListOptions } }>('/api/music/lists/subscriptions', {
    schema: { body: { type: 'object', required: ['listId', 'mode'], additionalProperties: false, properties: { listId: { type: 'string', pattern: MUSIC_LIST_ID }, mode: MODE_SCHEMA, options: OPTIONS_SCHEMA } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    let list: MusicList;
    try { list = await getMusicList(db, f, req.user.id, req.body.listId, agg); } catch (e) { return failed(reply, e); }
    const { rows: [s] } = await db.query<{ id: string }>(
      `insert into music_list_subscription (user_id, list_id, title, mode, options) values ($1, $2, $3, $4, $5)
       on conflict (user_id, list_id) do update set title = $3, mode = $4, options = $5 returning id`,
      [req.user.id, list.id, list.title, req.body.mode, JSON.stringify(req.body.options ?? {})],
    );
    if (req.body.mode !== 'shelf' || req.body.options?.syncPlaylist) await enqueue(db, 'sync-music-list', { id: s!.id }, { dedupeKey: `sync-music-list:${s!.id}` });
    return reply.code(201).send((await db.query(`${SUB_SELECT} where id = $1`, [s!.id])).rows[0]);
  });

  app.patch<{ Params: { id: string }; Body: { mode?: MusicListMode; options?: MusicListOptions } }>('/api/music/lists/subscriptions/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, body: { type: 'object', additionalProperties: false, properties: { mode: MODE_SCHEMA, options: OPTIONS_SCHEMA } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rowCount } = await db.query(
      `update music_list_subscription set mode = coalesce($3, mode), options = coalesce($4, options) where id = $1 and user_id = $2`,
      [req.params.id, req.user.id, req.body.mode ?? null, req.body.options ? JSON.stringify(req.body.options) : null],
    );
    if (!rowCount) return reply.code(404).send({ error: 'No such subscription' });
    await enqueue(db, 'sync-music-list', { id: req.params.id }, { dedupeKey: `sync-music-list:${req.params.id}` });
    return (await db.query(`${SUB_SELECT} where id = $1`, [req.params.id])).rows[0];
  });

  app.delete<{ Params: { id: string } }>('/api/music/lists/subscriptions/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rowCount: owns } = await db.query(`select 1 from music_list_subscription where id = $1 and user_id = $2`, [req.params.id, req.user.id]);
    if (!owns) return reply.code(404).send({ error: 'No such subscription' });
    await deleteMusicListPlaylists(db, req.params.id, f);
    await db.query(`delete from music_list_subscription where id = $1 and user_id = $2`, [req.params.id, req.user.id]);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/music/lists/subscriptions/:id/sync', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rowCount } = await db.query(`select 1 from music_list_subscription where id = $1 and user_id = $2`, [req.params.id, req.user.id]);
    if (!rowCount) return reply.code(404).send({ error: 'No such subscription' });
    return syncMusicSubscription(db, f, req.params.id, agg);
  });

  // —— Exclusions ——
  app.get('/api/music/lists/exclusions', async () => (await db.query(
    `select kind, mbid, title, artist_name as "artistName", reason, created_at as "createdAt" from music_list_exclusion order by created_at desc`,
  )).rows);

  app.put<{ Params: { kind: 'artist' | 'album' | 'track'; mbid: string }; Body: { title: string; artistName?: string } }>('/api/music/lists/exclusions/:kind/:mbid', {
    schema: {
      params: { type: 'object', properties: { kind: { enum: ['artist', 'album', 'track'] }, mbid: { type: 'string', pattern: `^${UUID_PART}$` } } },
      body: { type: 'object', required: ['title'], additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 300 }, artistName: { type: 'string', maxLength: 300 } } },
    },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await db.query(
      `insert into music_list_exclusion (kind, mbid, title, artist_name, reason) values ($1, $2, $3, $4, $5) on conflict do nothing`,
      [req.params.kind, req.params.mbid.toLowerCase(), req.body.title, req.body.artistName ?? null, `Excluded by ${req.user.username}`],
    );
    return reply.code(204).send();
  });

  app.delete<{ Params: { kind: 'artist' | 'album' | 'track'; mbid: string } }>('/api/music/lists/exclusions/:kind/:mbid', {
    schema: { params: { type: 'object', properties: { kind: { enum: ['artist', 'album', 'track'] }, mbid: { type: 'string', pattern: `^${UUID_PART}$` } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can lift an exclusion' });
    const { rowCount } = await db.query(`delete from music_list_exclusion where kind = $1 and lower(mbid) = lower($2)`, [req.params.kind, req.params.mbid]);
    return rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'It isn’t excluded' });
  });

  // —— Personal ListenBrainz account ——
  app.get('/api/me/listenbrainz', async (req) => {
    if (!req.user) return { connected: false, username: null, hasToken: false, scrobble: false };
    const acc = await getLbAccount(db, req.user.id);
    return { connected: Boolean(acc), username: acc?.username ?? null, hasToken: Boolean(acc?.token), scrobble: Boolean(acc?.scrobble) };
  });

  app.put<{ Body: { username?: string; token?: string | null; scrobble?: boolean } }>('/api/me/listenbrainz', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          username: { type: 'string', minLength: 1, maxLength: 100 },
          token: { type: ['string', 'null'], maxLength: 200 },
          scrobble: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const existing = await getLbAccount(db, req.user.id);
    const username = req.body.username?.trim() || existing?.username;
    if (!username) return reply.code(400).send({ error: 'Enter a ListenBrainz username' });
    if (req.body.username && req.body.username.trim() !== existing?.username) {
      try {
        await lb.userListenCount(username);
      } catch {
        return reply.code(400).send({ error: `Couldn’t find ListenBrainz user “${username}”. Check the username and try again.` });
      }
    }
    const token = req.body.token === null ? undefined : (req.body.token?.trim() || existing?.token);
    const scrobble = req.body.scrobble ?? existing?.scrobble ?? false;
    if (scrobble && !token) return reply.code(400).send({ error: 'Add your ListenBrainz user token to enable scrobbling' });
    const payload: Record<string, unknown> = { username, scrobble };
    if (token) payload.token = token;
    await setSetting(db, `listenbrainz:${req.user.id}`, sealFields(payload));
    await clearLbAuthCache(db, req.user.id);
    return { connected: true, username, hasToken: Boolean(token), scrobble };
  });

  app.delete('/api/me/listenbrainz', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await db.query(`delete from setting where key = $1`, [`listenbrainz:${req.user.id}`]);
    await clearLbAuthCache(db, req.user.id);
    return reply.code(204).send();
  });

  app.get('/api/me/listenbrainz/lists', async (req) => {
    if (!req.user) return { lists: [] };
    const acc = await getLbAccount(db, req.user.id);
    if (!acc) return { lists: [] };
    const scope = lbAuthScope(req.user.id, acc.token);
    const [own, createdFor] = await Promise.all([
      cachedJson(db, `${scope.pathPrefix}/lb-own/${acc.username}`, { ...scope.query, count: '15' }, () => lb.userPlaylists(acc.username, { token: acc.token, count: 15 }), 'listenbrainz').catch(() => []),
      cachedJson(db, `${scope.pathPrefix}/lb-createdfor/${acc.username}`, { ...scope.query, count: '8' }, () => lb.userPlaylists(acc.username, { token: acc.token, createdFor: true, count: 8 }), 'listenbrainz').catch(() => []),
    ]);
    const lists: { id: string; source: 'listenbrainz'; title: string; description: string; owner: string; url: string; items: MusicListItem[] }[] = [
      { id: 'lb-me-top-albums', source: 'listenbrainz', title: `${acc.username}’s top albums`, description: 'Your all-time most listened albums on ListenBrainz.', owner: acc.username, url: `https://listenbrainz.org/user/${encodeURIComponent(acc.username)}/charts/`, items: [] },
      { id: 'lb-me-top-artists', source: 'listenbrainz', title: `${acc.username}’s top artists`, description: 'Your all-time most listened artists on ListenBrainz.', owner: acc.username, url: `https://listenbrainz.org/user/${encodeURIComponent(acc.username)}/charts/`, items: [] },
    ];
    if (createdFor.some((p) => p.sourcePatch === 'weekly-exploration' || p.title.toLowerCase().includes('weekly exploration'))) {
      lists.unshift({ id: 'lb-me-exploration', source: 'listenbrainz', title: 'Weekly Exploration', description: 'Fresh music picked for you every week by ListenBrainz.', owner: acc.username, url: `https://listenbrainz.org/user/${encodeURIComponent(acc.username)}/recommendations/`, items: [] });
    }
    if (createdFor.some((p) => p.sourcePatch === 'weekly-jams' || p.title.toLowerCase().includes('weekly jams'))) {
      lists.unshift({ id: 'lb-me-jams', source: 'listenbrainz', title: 'Weekly Jams', description: 'Favourite tracks picked for you every week by ListenBrainz.', owner: acc.username, url: `https://listenbrainz.org/user/${encodeURIComponent(acc.username)}/recommendations/`, items: [] });
    }
    for (const p of own) {
      lists.push({ id: `lb-playlist-${p.mbid}`, source: 'listenbrainz', title: p.title, description: p.description || `ListenBrainz playlist by ${p.creator}.`, owner: p.creator, url: `https://listenbrainz.org/playlist/${p.mbid}`, items: [] });
    }
    return { lists };
  });

  // —— Personal Music Wantlist (Saved Music) ——
  app.get('/api/music/watchlist', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rows } = await db.query<{ kind: 'artist' | 'album' | 'track'; mbid: string; title: string; artistName: string | null; year: number | null; coverUrl: string | null; source: string; addedAt: string }>(
      `select kind, mbid, title, artist_name as "artistName", year, cover_url as "coverUrl", source, added_at as "addedAt"
       from music_watchlist_item where user_id = $1 order by added_at desc`,
      [req.user.id],
    );
    return annotateMusicCards(db, rows);
  });

  app.put<{ Params: { kind: 'artist' | 'album' | 'track'; mbid: string }; Body: { title: string; artistName?: string | null; year?: number | null; coverUrl?: string | null } }>('/api/music/watchlist/:kind/:mbid', {
    schema: {
      params: { type: 'object', properties: { kind: { enum: ['artist', 'album', 'track'] }, mbid: { type: 'string', pattern: `^${UUID_PART}$` } } },
      body: { type: 'object', required: ['title'], additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 300 }, artistName: { type: ['string', 'null'], maxLength: 300 }, year: { type: ['integer', 'null'] }, coverUrl: { type: ['string', 'null'], maxLength: 500 } } },
    },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const mbid = req.params.mbid.toLowerCase();
    const cover = req.body.coverUrl ?? (req.params.kind === 'album' ? COVER(mbid) : null);
    await db.query(
      `insert into music_watchlist_item (user_id, kind, mbid, title, artist_name, year, cover_url) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (user_id, kind, mbid) do update set title = excluded.title, artist_name = coalesce(excluded.artist_name, music_watchlist_item.artist_name), year = coalesce(excluded.year, music_watchlist_item.year), cover_url = coalesce(excluded.cover_url, music_watchlist_item.cover_url), added_at = now()`,
      [req.user.id, req.params.kind, mbid, req.body.title.trim(), req.body.artistName ?? null, req.body.year ?? null, cover],
    );
    return { kind: req.params.kind, mbid, title: req.body.title.trim() };
  });

  app.delete<{ Params: { kind: 'artist' | 'album' | 'track'; mbid: string } }>('/api/music/watchlist/:kind/:mbid', {
    schema: { params: { type: 'object', properties: { kind: { enum: ['artist', 'album', 'track'] }, mbid: { type: 'string', pattern: `^${UUID_PART}$` } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rowCount } = await db.query(`delete from music_watchlist_item where user_id = $1 and kind = $2 and lower(mbid) = lower($3)`, [req.user.id, req.params.kind, req.params.mbid]);
    return rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Not on your saved music list' });
  });

  // —— Single music list (must be after fixed paths!) ——
  app.get<{ Params: { id: string } }>('/api/music/lists/:id', { schema: { params: idParam } }, async (req, reply) => {
    try {
      return await getMusicList(db, f, req.user?.id, req.params.id, agg);
    } catch (e) { return failed(reply, e); }
  });
}
