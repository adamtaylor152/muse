import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { cachedJson, type Aggregator } from '@muse/cache';
import { AcoustId, ListenBrainz, MusicBrainz, type AcoustIdMatch, type Fetch, type MbRecordingRelease, type MbRelation } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { assertPlainMedia, resolveBin } from './bins.ts';
import { enqueue, logActivity } from './jobs.ts';
import { attachAliases, upsertWork } from './library.ts';

export const COVER = (rg: string) => `https://coverartarchive.org/release-group/${rg}/front-500`;
export const CAA_RELEASE_COVER = (releaseMbid: string, caaId?: number | null) =>
  caaId ? `https://coverartarchive.org/release/${releaseMbid}/${caaId}-500.jpg` : `https://coverartarchive.org/release/${releaseMbid}/front-500`;

export const AUDIO_MIME: Record<string, string> = {
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.alac': 'audio/mp4',
  '.webm': 'audio/webm',
};
const STREAMABLE_AUDIO_EXT_SQL = Object.keys(AUDIO_MIME).map((e) => `'${e}'`).join(', ');
/** SQL predicate matching files whose extension is accepted by `/api/music/stream/:fileId`. */
export const streamableAudioSql = (alias = 'f') =>
  `lower(coalesce(substring(${alias}.path from '(\\.[^./\\\\]+)$'), '')) in (${STREAMABLE_AUDIO_EXT_SQL})`;
export const normalizeMusicTitle = (s: string) => s.toLowerCase().normalize('NFKD').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
const norm = normalizeMusicTitle;

const UA = 'MUSE/0.1 ( https://github.com/muse-media )';
export const musicBrainz = (f?: Fetch) => new MusicBrainz({ userAgent: UA, fetch: f, minIntervalMs: f ? 0 : 1000 });
export const listenBrainz = (f?: Fetch) => new ListenBrainz({ userAgent: UA, fetch: f });

const SPECIAL_GENRES: Record<string, string> = {
  'r&b': 'R&B', edm: 'EDM', idm: 'IDM', ebm: 'EBM', dnb: 'DnB', 'k-pop': 'K-Pop', 'j-pop': 'J-Pop', 'j-rock': 'J-Rock',
  'lo-fi': 'Lo-Fi', 'hi-nrg': 'Hi-NRG', 'uk garage': 'UK Garage', 'uk drill': 'UK Drill',
};
export function formatGenre(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return '';
  if (SPECIAL_GENRES[clean]) return SPECIAL_GENRES[clean]!;
  return clean.replace(/(^|[\s-/&])([a-z])/g, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

export function cleanGenres(genres?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of genres ?? []) {
    const f = formatGenre(g);
    if (!f || f.length > 40 || seen.has(f.toLowerCase())) continue;
    seen.add(f.toLowerCase());
    out.push(f);
    if (out.length >= 6) break;
  }
  return out;
}

export function extractMusicLinks(relations: MbRelation[] | undefined, kind: 'artist' | 'release-group' | 'recording', mbid: string): { label: string; url: string }[] {
  const out: { label: string; url: string }[] = [{ label: 'MusicBrainz', url: `https://musicbrainz.org/${kind}/${mbid}` }];
  const seen = new Set<string>(['MusicBrainz']);
  const add = (label: string, url: string) => {
    if (seen.has(label) || !/^https?:\/\//i.test(url)) return;
    seen.add(label);
    out.push({ label, url });
  };
  for (const r of relations ?? []) {
    const u = r.url;
    if (r.type === 'official homepage') add('Official site', u);
    else if (u.includes('en.wikipedia.org/wiki/')) add('Wikipedia', u);
    else if (u.includes('bandcamp.com')) add('Bandcamp', u);
    else if (u.includes('discogs.com')) add('Discogs', u);
    else if (u.includes('open.spotify.com')) add('Spotify', u);
    else if (u.includes('music.apple.com')) add('Apple Music', u);
    else if (u.includes('allmusic.com')) add('AllMusic', u);
    else if (u.includes('last.fm')) add('Last.fm', u);
    else if (u.includes('soundcloud.com')) add('SoundCloud', u);
  }
  return out;
}

export type WikiInfo = { summary: string | null; image: string | null; url: string | null };

/** Best-effort Wikipedia summary & portrait (CC BY-SA) from MusicBrainz URL relations, cached in api_cache. */
export async function fetchWikiInfo(db: pg.Pool, relations: MbRelation[] | undefined, f?: Fetch): Promise<WikiInfo> {
  if (!relations?.length) return { summary: null, image: null, url: null };
  const fetcher = f ?? fetch;
  const wikiRel = relations.find((r) => /https?:\/\/en\.wikipedia\.org\/wiki\/(.+)/i.test(r.url));
  let pageTitle = wikiRel ? decodeURIComponent(wikiRel.url.replace(/^https?:\/\/en\.wikipedia\.org\/wiki\//i, '').split('#')[0]!) : null;
  if (!pageTitle) {
    const wdRel = relations.find((r) => /wikidata\.org\/wiki\/(Q\d+)/i.test(r.url));
    const qid = wdRel ? /(Q\d+)/i.exec(wdRel.url)?.[1] : null;
    if (qid) {
      try {
        const wd = await cachedJson<{ entities?: Record<string, { sitelinks?: { enwiki?: { title?: string } } }> }>(
          db, `/wikidata/${qid}`, {}, async () => {
            const res = await fetcher(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(4000) });
            if (!res.ok) throw new Error(`Wikidata ${res.status}`);
            return res.json() as Promise<{ entities?: Record<string, { sitelinks?: { enwiki?: { title?: string } } }> }>;
          }, 'music',
        );
        pageTitle = wd.entities?.[qid]?.sitelinks?.enwiki?.title ?? null;
      } catch { /* ignore */ }
    }
  }
  if (!pageTitle) return { summary: null, image: null, url: null };
  try {
    const data = await cachedJson<{ extract?: string; thumbnail?: { source?: string }; content_urls?: { desktop?: { page?: string } } }>(
      db, `/wiki/${pageTitle}`, {}, async () => {
        const res = await fetcher(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle!)}`, {
          headers: { 'user-agent': UA, accept: 'application/json' },
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) throw new Error(`Wikipedia ${res.status}`);
        return res.json() as Promise<{ extract?: string; thumbnail?: { source?: string }; content_urls?: { desktop?: { page?: string } } }>;
      }, 'music',
    );
    const thumb = data.thumbnail?.source && data.thumbnail.source.startsWith('https://upload.wikimedia.org/') ? data.thumbnail.source : null;
    return {
      summary: data.extract?.trim() || null,
      image: thumb,
      url: data.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(pageTitle)}`,
    };
  } catch {
    return { summary: null, image: null, url: null };
  }
}

export type MonitorAlbums = 'all' | 'future' | 'latest' | 'missing' | 'none';

/** Adds an artist from MusicBrainz with its studio albums and EPs as album works, plus bio, genres, and artwork. */
export async function addArtist(db: pg.Pool, mb: MusicBrainz, mbid: string, monitor: MonitorAlbums = 'all', rootFolderId?: string | null, f?: Fetch, agg?: Aggregator) {
  const artist = await mb.artist(mbid, { inc: ['genres', 'tags', 'ratings', 'url-rels'] });
  const { id: artistId } = await upsertWork(db, { kind: 'artist', title: artist.name, aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: artist.mbid }], rootFolderId: rootFolderId ?? null });
  const genres = cleanGenres(artist.genres);
  const links = extractMusicLinks(artist.relations, 'artist', artist.mbid);
  const wiki = await fetchWikiInfo(db, artist.relations, f);
  const year = artist.begin ? Number(artist.begin.slice(0, 4)) || null : null;
  if (year) await db.query(`update work set year = coalesce(year, $2) where id = $1`, [artistId, year]);
  await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [
    artistId,
    {
      sortName: artist.sortName,
      disambiguation: artist.disambiguation,
      country: artist.country,
      area: artist.area ?? null,
      artistType: artist.type,
      begin: artist.begin,
      end: artist.end,
      monitorAlbums: monitor,
      ...(genres.length ? { genres } : {}),
      ...(wiki.summary ? { overview: wiki.summary } : {}),
      ...(wiki.image ? { poster_path: wiki.image } : {}),
      ...(artist.rating?.value != null ? { rating: Number((artist.rating.value * 2).toFixed(1)) } : {}),
      links,
    },
  ]);
  await syncAlbums(db, mb, artistId, agg);
  await logActivity(db, { kind: 'added', workId: artistId, message: `Added ${artist.name} to the library` });
  return artistId;
}

/** Refreshes an existing library artist's MusicBrainz metadata, bio, genres, artwork, and discography. */
export async function refreshArtist(db: pg.Pool, mb: MusicBrainz, artistId: string, f?: Fetch, agg?: Aggregator): Promise<number> {
  const { rows: [a] } = await db.query<{ mbid: string }>(`select value as mbid from external_id where work_id = $1 and provider = 'musicbrainz' and namespace = 'artist' and status = 'current'`, [artistId]);
  if (!a) return 0;
  const artist = await mb.artist(a.mbid, { inc: ['genres', 'tags', 'ratings', 'url-rels'] });
  const genres = cleanGenres(artist.genres);
  const links = extractMusicLinks(artist.relations, 'artist', artist.mbid);
  const wiki = await fetchWikiInfo(db, artist.relations, f);
  const year = artist.begin ? Number(artist.begin.slice(0, 4)) || null : null;
  await db.query(
    `update work set title = $2, year = coalesce($3, year), metadata = metadata || $4::jsonb, updated_at = now() where id = $1`,
    [
      artistId,
      artist.name,
      year,
      {
        sortName: artist.sortName,
        disambiguation: artist.disambiguation,
        country: artist.country,
        area: artist.area ?? null,
        artistType: artist.type,
        begin: artist.begin,
        end: artist.end,
        ...(genres.length ? { genres } : {}),
        ...(wiki.summary ? { overview: wiki.summary } : {}),
        ...(wiki.image ? { poster_path: wiki.image } : {}),
        ...(artist.rating?.value != null ? { rating: Number((artist.rating.value * 2).toFixed(1)) } : {}),
        links,
      },
    ],
  );
  return syncAlbums(db, mb, artistId, agg);
}

/** Adds a single album (release group) from MusicBrainz, monitors it, and queues its track list and download search. */
export async function addAlbum(db: pg.Pool, mb: MusicBrainz, mbid: string, rootFolderId?: string | null, opts: { foldSingles?: boolean; search?: boolean } = {}) {
  const rg = await mb.releaseGroup(mbid, { inc: ['artist-credits', 'genres', 'tags', 'ratings', 'url-rels'] });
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
  const genres = cleanGenres(rg.genres);
  const links = extractMusicLinks(rg.relations, 'release-group', rg.mbid);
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
      secondaryTypes: rg.secondaryTypes,
      ...(genres.length ? { genres } : {}),
      ...(rg.rating?.value != null ? { rating: Number((rg.rating.value * 2).toFixed(1)) } : {}),
      links,
    },
  ]);
  await enqueue(db, 'sync-album-tracks', { workId: id }, { dedupeKey: `sync-album-tracks:${id}` });
  if (opts.search !== false) await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });
  await logActivity(db, { kind: 'added', workId: id, message: `Added ${rg.title}${rg.artistCredit ? ` by ${rg.artistCredit}` : ''} to the library` });
  // If the user previously added individual songs from this album, fold their files into the full album cleanly.
  if (opts.foldSingles !== false) {
    const { foldStandaloneSongsIntoAlbum } = await import('./music-power.ts');
    await foldStandaloneSongsIntoAlbum(db, id, rg.mbid).catch(() => undefined);
  }
  return id;
}

const SECONDARY_AVOID = new Set(['Compilation', 'Live', 'Remix', 'DJ-mix', 'Demo', 'Bootleg']);

/** Picks the best studio album/single release for a recording so cover art and album metadata stay clean. */
export function pickPrimaryRelease(releases?: MbRecordingRelease[], preferredRgMbid?: string | null): MbRecordingRelease | undefined {
  if (!releases?.length) return undefined;
  if (preferredRgMbid) {
    const exact = releases.find((r) => r.releaseGroupMbid?.toLowerCase() === preferredRgMbid.toLowerCase());
    if (exact) return exact;
  }
  const score = (r: MbRecordingRelease) => {
    let s = 0;
    if (r.status === 'Official' || !r.status) s += 40;
    if (r.releaseGroupMbid) s += 20;
    if (r.primaryType === 'Album') s += 30;
    else if (r.primaryType === 'Single') s += 22;
    else if (r.primaryType === 'EP') s += 18;
    if (r.secondaryTypes.some((t) => SECONDARY_AVOID.has(t))) s -= 35;
    return s;
  };
  return [...releases].sort((a, b) => score(b) - score(a) || (a.date ?? '9999').localeCompare(b.date ?? '9999'))[0];
}

export type AddTrackHint = {
  title?: string;
  artistName?: string | null;
  artistMbid?: string | null;
  albumTitle?: string | null;
  albumMbid?: string | null;
  year?: number | null;
  lengthMs?: number | null;
  search?: boolean;
};

/** Adds an individual song (MusicBrainz recording) as a standalone monitored track work and queues a download search. */
export async function addTrack(db: pg.Pool, mb: MusicBrainz, mbid: string, rootFolderId?: string | null, hint: AddTrackHint = {}) {
  const rec = await mb.recording(mbid, { inc: ['artist-credits', 'releases', 'release-groups', 'genres', 'tags', 'ratings', 'url-rels'] }).catch(() => undefined);
  const title = rec?.title ?? hint.title?.trim();
  if (!title) throw new Error('Song not found on MusicBrainz');
  const primary = pickPrimaryRelease(rec?.releases, hint.albumMbid);
  const artistName = rec?.artistCredit ?? hint.artistName ?? 'Unknown artist';
  const artistMbid = rec?.artistMbid ?? hint.artistMbid ?? null;
  const albumMbid = hint.albumMbid ?? primary?.releaseGroupMbid ?? null;
  const albumTitle = hint.albumTitle ?? primary?.title ?? null;
  const releaseDate = rec?.firstReleaseDate ?? primary?.date ?? null;
  const year = hint.year ?? (releaseDate ? Number(releaseDate.slice(0, 4)) || null : null);
  const lengthMs = rec?.lengthMs ?? hint.lengthMs ?? null;
  const genres = cleanGenres(rec?.genres);
  const links = extractMusicLinks(rec?.relations, 'recording', rec?.mbid ?? mbid);

  // Link to an existing library artist if already present (without polluting the Artists library with unfollowed artists).
  let parentWorkId: string | null = null;
  if (artistMbid) {
    const { rows: [a] } = await db.query<{ work_id: string }>(
      `select e.work_id from external_id e join work w on w.id = e.work_id
       where e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current' and lower(e.value) = lower($1) and w.status = 'active' limit 1`,
      [artistMbid],
    );
    parentWorkId = a?.work_id ?? null;
  }

  const canonicalMbid = rec?.mbid ?? mbid;
  const { id } = await upsertWork(db, {
    kind: 'track',
    title,
    year,
    aliases: [{ provider: 'musicbrainz', namespace: 'recording', value: canonicalMbid }],
    rootFolderId: rootFolderId ?? null,
    monitored: true,
  });
  await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [
    id,
    {
      ...(parentWorkId ? { parentWorkId } : {}),
      artistName,
      ...(artistMbid ? { artistMbid } : {}),
      ...(albumTitle ? { albumTitle } : {}),
      ...(albumMbid ? { albumMbid, poster_path: COVER(albumMbid) } : {}),
      ...(releaseDate ? { releaseDate } : {}),
      ...(lengthMs ? { lengthMs } : {}),
      ...(genres.length ? { genres } : {}),
      ...(rec?.rating?.value != null ? { rating: Number((rec.rating.value * 2).toFixed(1)) } : {}),
      links,
    },
  ]);
  if (hint.search !== false) await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });
  await logActivity(db, { kind: 'added', workId: id, message: `Added song ${title}${artistName ? ` by ${artistName}` : ''} to the library` });
  return id;
}

/** Creates or updates album works for an artist's discography (official albums and EPs; no live/compilation by default). */
export async function syncAlbums(db: pg.Pool, mb: MusicBrainz, artistId: string, agg?: Aggregator): Promise<number> {
  const { rows: [a] } = await db.query<{ title: string; mbid: string; monitor: MonitorAlbums | null; genres: string[] }>(
    `select w.title, e.value as mbid, w.metadata->>'monitorAlbums' as monitor, w.genres from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current' where w.id = $1`, [artistId],
  );
  if (!a) return 0;

  type AggArtist = {
    mbid?: string;
    name?: string;
    sortName?: string;
    type?: string | null;
    country?: string | null;
    area?: string | null;
    disambiguation?: string;
    begin?: string | null;
    end?: string | null;
    genres?: string[];
    rating?: number | null;
    overview?: string | null;
    image?: string | null;
    relations?: MbRelation[];
    releaseGroups?: { mbid: string; title: string; primaryType?: string | null; secondaryTypes?: string[]; firstReleaseDate?: string | null }[];
  };

  // Prefer 1-call assembled artist+discography record from the shared aggregator cache before separate MB lookups.
  let aggArtist: AggArtist | undefined;
  if (agg) {
    aggArtist = await agg.musicJson<AggArtist>(`/v1/music/artist/${encodeURIComponent(a.mbid.toLowerCase())}`, { throwOnRateLimit: true }).catch((err) => {
      const s = (err as { statusCode?: number; status?: number }).statusCode ?? (err as { status?: number }).status;
      if (s === 429) throw err;
      return undefined;
    });
    // Best-effort canonical MuseID linkage for the artist work (awaited cleanly — no detached promises).
    if (typeof agg.museResolve === 'function') {
      const r = await agg.museResolve([{ provider: 'musicbrainz', namespace: 'artist', value: a.mbid.toLowerCase(), kind: 'artist' }], { cacheOnly: true }).catch(() => undefined);
      const hit = r?.items?.[`musicbrainz:artist:${a.mbid.toLowerCase()}`];
      if (hit?.museId) {
        await db.query(`update work set muse_id = coalesce(muse_id, $2) where id = $1`, [artistId, hit.museId]);
        await attachAliases(db, artistId, [{ provider: 'muse', namespace: 'artist', value: hit.museId }]);
      }
    }
  }

  let current: {
    mbid: string;
    name: string;
    sortName: string;
    disambiguation: string;
    country: string | null;
    area: string | null;
    type: string | null;
    begin: string | null;
    end: string | null;
    genres: string[];
    rating?: { value: number | null; votesCount: number };
    relations: MbRelation[];
    overview: string | null;
    image: string | null;
  } | undefined = aggArtist?.mbid
    ? {
        mbid: aggArtist.mbid,
        name: aggArtist.name ?? a.title,
        sortName: aggArtist.sortName ?? aggArtist.name ?? a.title,
        disambiguation: aggArtist.disambiguation ?? '',
        country: aggArtist.country ?? null,
        area: aggArtist.area ?? null,
        type: aggArtist.type ?? null,
        begin: aggArtist.begin ?? null,
        end: aggArtist.end ?? null,
        genres: aggArtist.genres ?? [],
        rating: aggArtist.rating != null ? { value: aggArtist.rating / 2, votesCount: 0 } : undefined,
        relations: aggArtist.relations ?? [],
        overview: aggArtist.overview ?? null,
        image: aggArtist.image ?? null,
      }
    : undefined;

  if (!current) {
    // MusicBrainz answers a merged MBID with the surviving one: re-point (or merge) and sync that artist instead.
    const fetched = await mb.artist(a.mbid, { inc: ['genres', 'tags', 'ratings', 'url-rels'] }).catch(() => undefined);
    if (fetched) {
      current = {
        ...fetched,
        area: fetched.area ?? null,
        genres: fetched.genres ?? [],
        relations: fetched.relations ?? [],
        overview: null,
        image: null,
      };
    }
  }
  if (current && current.mbid.toLowerCase() !== a.mbid.toLowerCase()) {
    const into = await followRedirect(db, 'artist', a.mbid, current.mbid);
    return into ? syncAlbums(db, mb, into, agg) : 0;
  }
  let artistTitle = a.title;
  let artistGenres = a.genres;
  if (current) {
    artistTitle = current.name || a.title;
    const genres = cleanGenres(current.genres);
    if (genres.length) artistGenres = genres;
    const links = extractMusicLinks(current.relations, 'artist', current.mbid);
    const year = current.begin ? Number(current.begin.slice(0, 4)) || null : null;
    await db.query(
      `update work set title = $2, year = coalesce($3, year), metadata = metadata || $4::jsonb, updated_at = now() where id = $1`,
      [
        artistId,
        artistTitle,
        year,
        {
          sortName: current.sortName,
          disambiguation: current.disambiguation,
          country: current.country,
          area: current.area ?? null,
          artistType: current.type,
          begin: current.begin,
          end: current.end,
          ...(genres.length ? { genres } : {}),
          ...(current.overview ? { overview: current.overview } : {}),
          ...(current.image ? { poster_path: current.image } : {}),
          ...(current.rating?.value != null ? { rating: Number((current.rating.value * 2).toFixed(1)) } : {}),
          links,
        },
      ],
    );
  }
  const today = new Date().toISOString().slice(0, 10);
  const allGroups = aggArtist && Array.isArray(aggArtist.releaseGroups)
    ? aggArtist.releaseGroups
        .filter((rg) => !rg.primaryType || rg.primaryType === 'Album' || rg.primaryType === 'EP')
        .map((rg) => ({
          mbid: rg.mbid,
          title: rg.title,
          primaryType: rg.primaryType ?? null,
          secondaryTypes: rg.secondaryTypes ?? [],
          firstReleaseDate: rg.firstReleaseDate ?? null,
        }))
    : await mb.releaseGroups(a.mbid, { types: ['album', 'ep'] });
  const studio = allGroups.filter((rg) => !rg.secondaryTypes.some((t) => ['Live', 'Compilation', 'Remix', 'DJ-mix', 'Demo', 'Soundtrack'].includes(t)));
  const latestMbid = [...studio].sort((x, y) => {
    const dx = x.firstReleaseDate ?? '';
    const dy = y.firstReleaseDate ?? '';
    if (dx !== dy) {
      if (!dx) return 1;
      if (!dy) return -1;
      return dy > dx ? 1 : -1;
    }
    const yx = x.firstReleaseDate ? Number(x.firstReleaseDate.slice(0, 4)) || null : null;
    const yy = y.firstReleaseDate ? Number(y.firstReleaseDate.slice(0, 4)) || null : null;
    if (yx !== yy) {
      if (yx === null) return 1;
      if (yy === null) return -1;
      return yy - yx;
    }
    const tx = x.title.toLowerCase();
    const ty = y.title.toLowerCase();
    if (tx !== ty) return tx < ty ? -1 : 1;
    const mx = x.mbid.toLowerCase();
    const my = y.mbid.toLowerCase();
    return mx < my ? -1 : mx > my ? 1 : 0;
  })[0]?.mbid ?? null;
  const haveFiles = a.monitor === 'missing' && studio.length
    ? new Set((await db.query<{ mbid: string }>(
        `select lower(e.value) as mbid
         from external_id e join work w on w.id = e.work_id
         where e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
           and lower(e.value) = any ($1::text[])
           and exists (select 1 from file f where f.work_id = w.id)`,
        [studio.map((rg) => rg.mbid.toLowerCase())],
      )).rows.map((r) => r.mbid))
    : null;
  let n = 0;
  const seen = new Set<string>(allGroups.map((rg) => rg.mbid));
  const syncedAlbums: { id: string; mbid: string }[] = [];
  for (const rg of studio) {
    const year = rg.firstReleaseDate ? Number(rg.firstReleaseDate.slice(0, 4)) : null;
    const monitored = a.monitor === 'none' ? false
      : a.monitor === 'future' ? !rg.firstReleaseDate || rg.firstReleaseDate > today
      : a.monitor === 'latest' ? rg.mbid === latestMbid
      : a.monitor === 'missing' ? !haveFiles?.has(rg.mbid.toLowerCase())
      : true;
    const { id, created } = await upsertWork(db, { kind: 'album', title: rg.title, year, aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: rg.mbid }], monitored });
    await db.query(
      `update work set metadata = metadata || $2::jsonb || case when coalesce((metadata->>'customCover')::boolean, false) then '{}'::jsonb else jsonb_build_object('poster_path', $3::text) end where id = $1`,
      [
        id,
        {
          parentWorkId: artistId,
          artistName: artistTitle,
          releaseDate: rg.firstReleaseDate,
          primaryType: rg.primaryType,
          ...(artistGenres?.length ? { genres: artistGenres } : {}),
        },
        COVER(rg.mbid),
      ],
    );
    syncedAlbums.push({ id, mbid: rg.mbid.toLowerCase() });
    if (created && monitored) await enqueue(db, 'sync-album-tracks', { workId: id }, { dedupeKey: `sync-album-tracks:${id}` });
    n++;
  }
  // Batch-link newly created / synced studio albums to canonical MuseIDs at zero upstream quota cost.
  if (agg && syncedAlbums.length && typeof agg.museResolve === 'function') {
    for (let i = 0; i < syncedAlbums.length; i += 50) {
      const slice = syncedAlbums.slice(i, i + 50);
      const r = await agg.museResolve(
        slice.map((s) => ({ provider: 'musicbrainz', namespace: 'release_group', value: s.mbid, kind: 'album' as const })),
        { cacheOnly: true },
      ).catch(() => undefined);
      if (!r?.items) break;
      for (const s of slice) {
        const hit = r.items[`musicbrainz:release_group:${s.mbid}`];
        if (hit?.museId) {
          await db.query(`update work set muse_id = coalesce(muse_id, $2) where id = $1`, [s.id, hit.museId]);
          await attachAliases(db, s.id, [{ provider: 'muse', namespace: 'album', value: hit.museId }]);
        }
      }
    }
  }
  // Albums no longer in the discography under their MBID may have been merged into one that is.
  // Skip non-studio/non-Album secondary types and cap/cache checks so large discographies never trigger N+1 MB calls.
  const { rows: missing } = await db.query<{ value: string }>(
    `select e.value from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
     where w.kind = 'album' and w.status = 'active' and w.metadata->>'parentWorkId' = $1
       and not (e.value = any ($2::text[]))
       and (w.metadata->>'primaryType' is null or w.metadata->>'primaryType' in ('Album', 'EP'))
       and not (coalesce(w.metadata->'secondaryTypes', '[]'::jsonb) ?| array['Live', 'Compilation', 'Remix', 'DJ-mix', 'Demo', 'Soundtrack'])
     limit 10`,
    [artistId, [...seen]],
  );
  for (const { value } of missing) {
    const rg = await cachedJson(db, `/release-group/${value}`, {}, () => mb.releaseGroup(value), 'musicbrainz').catch(() => undefined);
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

/** Track list from the most common edition (official, most tracks win ties). Prefers 1-call assembled aggregator album before raw MusicBrainz lookups. */
export async function syncAlbumTracks(db: pg.Pool, mb: MusicBrainz, albumId: string, agg?: Aggregator) {
  const { rows: [rg] } = await db.query<{ value: string }>(`select value from external_id where work_id = $1 and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current'`, [albumId]);
  if (!rg) return;

  const { rows: [{ pinned } = { pinned: null }] } = await db.query<{ pinned: string | null }>(`select metadata->'edition'->>'mbid' as pinned from work where id = $1 and (metadata->'edition'->>'pinned')::boolean`, [albumId]);

  type AggAlbum = {
    mbid?: string;
    title?: string;
    artistName?: string | null;
    firstReleaseDate?: string | null;
    primaryType?: string | null;
    secondaryTypes?: string[];
    genres?: string[];
    rating?: number | null;
    relations?: MbRelation[];
    tracks?: { disc?: number; position?: number; title?: string; lengthMs?: number | null; recordingMbid?: string | null }[];
  };
  // Skip aggregator shortcut if the user pinned a specific MusicBrainz release edition.
  // Propagate aggregator 429 cleanly so we never fall through to 2 raw MusicBrainz calls while rate-limited.
  const aggAlbum = agg && !pinned
    ? await agg.musicJson<AggAlbum>(`/v1/music/album/${encodeURIComponent(rg.value.toLowerCase())}`, { throwOnRateLimit: true }).catch((err) => {
        const s = (err as { statusCode?: number; status?: number }).statusCode ?? (err as { status?: number }).status;
        if (s === 429) throw err;
        return undefined;
      })
    : undefined;

  if (agg && typeof agg.museResolve === 'function') {
    const r = await agg.museResolve([{ provider: 'musicbrainz', namespace: 'release_group', value: rg.value.toLowerCase(), kind: 'album' }], { cacheOnly: true }).catch(() => undefined);
    const hit = r?.items?.[`musicbrainz:release_group:${rg.value.toLowerCase()}`];
    if (hit?.museId) {
      await db.query(`update work set muse_id = coalesce(muse_id, $2) where id = $1`, [albumId, hit.museId]);
      await attachAliases(db, albumId, [{ provider: 'muse', namespace: 'album', value: hit.museId }]);
    }
  }

  if (aggAlbum && aggAlbum.title && Array.isArray(aggAlbum.tracks) && aggAlbum.tracks.length > 0) {
    const year = aggAlbum.firstReleaseDate ? Number(aggAlbum.firstReleaseDate.slice(0, 4)) || null : null;
    const genres = cleanGenres(aggAlbum.genres);
    const links = extractMusicLinks(aggAlbum.relations, 'release-group', aggAlbum.mbid ?? rg.value);
    await db.query(
      `update work set title = $2, year = coalesce($3, year),
         metadata = metadata || $4::jsonb || case when coalesce((metadata->>'customCover')::boolean, false) then '{}'::jsonb else jsonb_build_object('poster_path', $5::text) end,
         updated_at = now()
       where id = $1`,
      [
        albumId,
        aggAlbum.title,
        year,
        {
          ...(aggAlbum.artistName ? { artistName: aggAlbum.artistName } : {}),
          ...(aggAlbum.firstReleaseDate ? { releaseDate: aggAlbum.firstReleaseDate } : {}),
          ...(aggAlbum.primaryType ? { primaryType: aggAlbum.primaryType } : {}),
          ...(aggAlbum.secondaryTypes?.length ? { secondaryTypes: aggAlbum.secondaryTypes } : {}),
          ...(genres.length ? { genres } : {}),
          ...(aggAlbum.rating != null ? { rating: Number(aggAlbum.rating.toFixed(1)) } : {}),
          links,
        },
        COVER(aggAlbum.mbid ?? rg.value),
      ],
    );
    for (const t of aggAlbum.tracks) {
      if (!t.title) continue;
      const disc = typeof t.disc === 'number' && t.disc > 0 ? t.disc : 1;
      const pos = typeof t.position === 'number' && t.position > 0 ? t.position : 1;
      // Scope aggregated track keys per album (release_group + disc + track) so compilations/deluxe editions
      // sharing the same MusicBrainz recording MBID never collide or skip tracks.
      const trackKey = `agg:${rg.value.toLowerCase()}:${disc}:${pos}`;
      const known = await db.query<{ unit_id: string }>(
        `select unit_id from external_id where provider = 'musicbrainz' and namespace = 'track' and value = $1`,
        [trackKey],
      );
      if (known.rows[0]) continue;
      const byPos = await db.query<{ id: string }>(
        `select id from unit where work_id = $1 and kind = 'track' and (numbering->>'disc')::int = $2 and (numbering->>'track')::int = $3 limit 1`,
        [albumId, disc, pos],
      );
      if (byPos.rows[0]) {
        await db.query(`insert into external_id (provider, namespace, value, unit_id) values ('musicbrainz', 'track', $1, $2) on conflict do nothing`, [trackKey, byPos.rows[0].id]);
        continue;
      }
      const { rows: [u] } = await db.query<{ id: string }>(
        `insert into unit (work_id, kind, title, numbering, metadata) values ($1, 'track', $2, $3, $4) returning id`,
        [albumId, t.title, { disc, track: pos }, { lengthMs: t.lengthMs ?? null, recordingMbid: t.recordingMbid ?? null }],
      );
      await db.query(`insert into external_id (provider, namespace, value, unit_id) values ('musicbrainz', 'track', $1, $2) on conflict do nothing`, [trackKey, u!.id]);
    }
    await mapMusicFiles(db, albumId);
    return;
  }

  const rgInfo = await mb.releaseGroup(rg.value, { inc: ['artist-credits', 'genres', 'tags', 'ratings', 'url-rels'] }).catch(() => undefined);
  if (rgInfo) {
    const year = rgInfo.firstReleaseDate ? Number(rgInfo.firstReleaseDate.slice(0, 4)) || null : null;
    const genres = cleanGenres(rgInfo.genres);
    const links = extractMusicLinks(rgInfo.relations, 'release-group', rgInfo.mbid);
    await db.query(
      `update work set title = $2, year = coalesce($3, year),
         metadata = metadata || $4::jsonb || case when coalesce((metadata->>'customCover')::boolean, false) then '{}'::jsonb else jsonb_build_object('poster_path', $5::text) end,
         updated_at = now()
       where id = $1`,
      [
        albumId,
        rgInfo.title,
        year,
        {
          ...(rgInfo.artistCredit ? { artistName: rgInfo.artistCredit } : {}),
          ...(rgInfo.firstReleaseDate ? { releaseDate: rgInfo.firstReleaseDate } : {}),
          ...(rgInfo.primaryType ? { primaryType: rgInfo.primaryType } : {}),
          ...(rgInfo.secondaryTypes?.length ? { secondaryTypes: rgInfo.secondaryTypes } : {}),
          ...(genres.length ? { genres } : {}),
          ...(rgInfo.rating?.value != null ? { rating: Number((rgInfo.rating.value * 2).toFixed(1)) } : {}),
          links,
        },
        COVER(rgInfo.mbid),
      ],
    );
  }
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

/** Needs fpcalc (on PATH or at FPCALC) plus either the MUSE aggregator or ACOUSTID_KEY. Without either, matching uses track numbers only. */
export function envFingerprinter(f?: Fetch, agg?: Aggregator): Fingerprinter | null {
  const key = process.env.ACOUSTID_KEY;
  if (!key && !agg) return null;
  const acoustid = key ? new AcoustId({ clientKey: key, fetch: f }) : null;
  return async (path) => {
    await assertPlainMedia(path);
    const { stdout } = await promisify(execFile)(resolveBin('fpcalc'), ['-json', path], { timeout: 60_000 });
    const { fingerprint, duration } = JSON.parse(stdout) as { fingerprint: string; duration: number };
    if (agg) {
      const fromAgg = await agg.musicPost<{ matches?: AcoustIdMatch[] }>('/v1/music/acoustid', { fingerprint, duration }).catch(() => undefined);
      if (Array.isArray(fromAgg?.matches)) return fromAgg.matches;
    }
    if (!acoustid) throw new Error('Audio fingerprint lookup unavailable (aggregator unreachable and ACOUSTID_KEY not set)');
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

const TRACK_NO = /^(?:(\d{1,2})[-. ])?(\d{1,3})[\s._-]/;
// Complete Lidarr track prefix: "Artist - Album - 01 - Track Title.flac" or "Artist - Album - 1-01 - Track Title.flac".
// Anchored and non-greedy so numeric artist names ("311 - Voyager - 01 - Track") parse cleanly while
// titles with numbers ("01 Song - 2 - Part" or "Artist - Album - 01 - Song - 2 - Part") stop at the first track marker.
const LIDARR_TRACK_NO = /^.+?\s+-\s+.+?\s+-\s+(?:(\d{1,2})-)?(\d{1,3})\s+-\s+/;
const MUSIC_DISC_DIR_RE = /^(?:cd|disc|disk|digital[\s._-]*media|(?:\d{1,2}["″]?\s*)?vinyl|cassette|tape|sacd|dvd|blu-?ray|bd|medium)[\s._-]*(\d+)$/i;

/** Parses disc number, track number, and album folder name from a music file path (including Lidarr `Artist - Album - 01 - Track` and multi-medium disc folders like `Digital Media 01`, `12 Vinyl 02`, `CD 01`). */
export function parseMusicTrackFilename(filePath: string): { disc: number | null; track: number | null; albumDirName: string } {
  const parentDir = basename(dirname(filePath));
  const discDirMatch = parentDir.match(MUSIC_DISC_DIR_RE);
  const folderDisc = discDirMatch ? Number(discDirMatch[1]) : null;
  const albumDirName = discDirMatch ? basename(dirname(dirname(filePath))) : parentDir;

  const file = basename(filePath);
  const stem = file.replace(/\.[^.]+$/, '');

  // 1. Lidarr "Artist - Album - 01 - Track Title" or "Artist - Album - 2-04 - Track Title"
  // Checked BEFORE leading TRACK_NO so numeric artist names ("311 - Voyager - 01 - Track", "50 Cent - ...", "21 Savage - ...") don't parse as track numbers.
  const lidarr = stem.match(LIDARR_TRACK_NO);
  if (lidarr) {
    const disc = lidarr[1] ? Number(lidarr[1]) : folderDisc;
    return { disc, track: Number(lidarr[2]), albumDirName };
  }

  // 2. Leading track/disc number: "1-07 Track", "02 Track", "05. Artist - Track"
  const lead = stem.match(TRACK_NO);
  if (lead) {
    const disc = lead[1] ? Number(lead[1]) : folderDisc;
    return { disc, track: Number(lead[2]), albumDirName };
  }

  return { disc: folderDisc, track: null, albumDirName };
}

/** Extracts a clean track title from a music filename (handles Lidarr `Artist - Album - 01 - Title.flac` and `01 - Title.mp3`). */
export function cleanMusicTrackTitle(filePath: string): string {
  const stem = basename(filePath).replace(/\.[^.]+$/, '').trim();
  if (!stem) return basename(filePath);
  const lidarr = stem.match(LIDARR_TRACK_NO);
  if (lidarr && lidarr.index !== undefined) {
    const after = stem.slice(lidarr.index + lidarr[0].length).trim();
    if (after) return after;
  }
  const stripped = stem
    .replace(/^(?:\d{1,2}[-.\s])?\d{1,3}(?:[\s._-]+|\s*-\s*)/, '')
    .trim();
  return stripped || stem;
}

/**
 * Music folders are Artist/Album (Year)/NN Title.ext (or multi-disc subdirs like Digital Media 01 / CD 01 / 12 Vinyl 01,
 * or Lidarr Artist - Album - NN - Title.ext). Files the scanner put on the artist move to the album whose title matches
 * their folder, then map to tracks by number and disc.
 */
export async function mapMusicFiles(db: pg.Pool, workId: string, fingerprint: Fingerprinter | null = envFingerprinter()) {
  const { rows: [w] } = await db.query<{ kind: string; parent: string | null }>(`select kind, metadata->>'parentWorkId' as parent from work where id = $1`, [workId]);
  if (!w) return;
  const artistId = w.kind === 'artist' ? workId : w.parent;
  if (artistId) {
    const { rows: albums } = await db.query<{ id: string; title: string }>(`select id, title from work where kind = 'album' and status = 'active' and metadata->>'parentWorkId' = $1`, [artistId]);
    const normalizedAlbums = albums
      .map((a) => ({ ...a, n: norm(a.title) }))
      .filter((a) => a.n.length > 0)
      .sort((a, b) => b.n.length - a.n.length);
    const { rows: files } = await db.query<{ id: string; path: string }>(`select id, path from file where work_id = $1`, [artistId]);
    for (const f of files) {
      const { albumDirName } = parseMusicTrackFilename(f.path);
      const folder = norm(albumDirName.replace(/\(?\b(19|20)\d{2}\b\)?/g, '').replace(/\[[^\]]*\]/g, ''));
      if (!folder) continue;
      const album = normalizedAlbums.find((a) => a.n === folder)
        ?? normalizedAlbums.find((a) => a.n.length >= 3 && folder.includes(a.n));
      if (album) await db.query(`update file set work_id = $2 where id = $1`, [f.id, album.id]);
    }
  }
  const albumIds = w.kind === 'album' ? [workId] : (await db.query<{ id: string }>(`select id from work where kind = 'album' and status = 'active' and metadata->>'parentWorkId' = $1`, [workId])).rows.map((r) => r.id);
  for (const albumId of albumIds) {
    const { rows: units } = await db.query<{ id: string; title: string | null }>(
      `select id, title from unit where work_id = $1 and kind = 'track'`,
      [albumId],
    );
    if (!units.length) continue;
    const { rows: files } = await db.query<{ id: string; path: string }>(`select id, path from file where work_id = $1 and not (facts ? 'manual')`, [albumId]);
    const unitsByTitle = new Map<string, string[]>();
    for (const u of units) {
      if (!u.title) continue;
      const key = norm(u.title);
      if (!key) continue;
      const list = unitsByTitle.get(key) ?? [];
      list.push(u.id);
      unitsByTitle.set(key, list);
    }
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
      const { disc, track } = parseMusicTrackFilename(f.path);
      if (track === null) continue;
      await db.query(
        `update file set unit_ids = coalesce((select array_agg(id) from unit where work_id = $2 and kind = 'track' and (numbering->>'track')::int = $3 and ($4::int is null or (numbering->>'disc')::int = $4)), '{}') where id = $1`,
        [f.id, albumId, track, disc],
      );
    }
    if (fingerprint) await fingerprintFiles(db, albumId, fingerprint);
    if (unitsByTitle.size) {
      const { rows: unmapped } = await db.query<{ id: string; path: string }>(
        `select id, path from file where work_id = $1 and unit_ids = '{}' and not (facts ? 'manual') and not (facts ? 'acoustid')`,
        [albumId],
      );
      for (const f of unmapped) {
        const titleKey = norm(cleanMusicTrackTitle(f.path));
        const matchedByTitle = titleKey ? unitsByTitle.get(titleKey) : undefined;
        if (matchedByTitle && matchedByTitle.length === 1) {
          await db.query(`update file set unit_ids = $2 where id = $1`, [f.id, matchedByTitle]);
        }
      }
    }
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

export function musicRoutes(app: FastifyInstance, { db, fetch: f, agg }: { db: pg.Pool; fetch?: Fetch; agg?: Aggregator }) {
  const mb = musicBrainz(f);
  app.get<{ Querystring: { q: string; type?: 'artist' | 'album' | 'track' } }>('/api/music/search', {
    schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', minLength: 1 }, type: { enum: ['artist', 'album', 'track'] } } } },
  }, async (req) => {
    const rawQ = req.query.q.trim();
    if (!rawQ) return [];
    const cacheQ = rawQ.toLowerCase();
    if (req.query.type === 'track') {
      const recs = await cachedJson(db, '/search/recording', { q: cacheQ, limit: '15' }, () => mb.searchRecordings(rawQ, { limit: 15 }), 'musicbrainz');
      const mbids = recs.map((r) => r.mbid.toLowerCase());
      const [standalone, albumTracks] = mbids.length
        ? await Promise.all([
            db.query<{ value: string; id: string; has_file: boolean }>(
              `select lower(e.value) as value, w.id, exists (select 1 from file f where f.work_id = w.id) as has_file
               from external_id e join work w on w.id = e.work_id
               where e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current' and w.added_at is not null and w.status = 'active' and lower(e.value) = any ($1)`,
              [mbids],
            ),
            db.query<{ rec_mbid: string; album_id: string; has_file: boolean }>(
              `select lower(u.metadata->>'recordingMbid') as rec_mbid, u.work_id as album_id, true as has_file
               from unit u join work w on w.id = u.work_id
               where u.kind = 'track' and w.added_at is not null and w.status = 'active' and lower(u.metadata->>'recordingMbid') = any ($1)
                 and exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids))`,
              [mbids],
            ),
          ])
        : [{ rows: [] }, { rows: [] }];
      const standaloneMap = new Map(standalone.rows.map((r) => [r.value, r]));
      const albumTrackMap = new Map(albumTracks.rows.map((r) => [r.rec_mbid, r]));
      return recs.map((r) => {
        const key = r.mbid.toLowerCase();
        const rel = pickPrimaryRelease(r.releases);
        const albumMbid = rel?.releaseGroupMbid ?? null;
        const releaseDate = r.firstReleaseDate ?? rel?.date ?? null;
        const own = standaloneMap.get(key);
        const onAlbum = albumTrackMap.get(key);
        const inLibrary = Boolean(own || onAlbum?.has_file);
        return {
          mbid: r.mbid,
          name: r.title,
          title: r.title,
          artistName: r.artistCredit,
          artistMbid: r.artistMbid ?? null,
          albumTitle: rel?.title ?? null,
          albumMbid,
          year: releaseDate ? Number(releaseDate.slice(0, 4)) || null : null,
          lengthMs: r.lengthMs,
          disambiguation: r.disambiguation,
          coverUrl: albumMbid ? COVER(albumMbid) : null,
          inLibrary,
          workId: own?.id ?? (onAlbum?.has_file ? onAlbum.album_id : null),
          status: own?.has_file || onAlbum?.has_file ? 'available' : own ? 'wanted' : 'none',
        };
      });
    }
    if (req.query.type === 'album') {
      const albums = await cachedJson(db, '/search/release-group', { q: cacheQ, limit: '15' }, () => mb.searchReleaseGroups(rawQ, { limit: 15 }), 'musicbrainz');
      const albumMbids = albums.map((a) => a.mbid);
      const owned = albumMbids.length
        ? new Map((await db.query<{ value: string; id: string }>(
            `select e.value, w.id from external_id e join work w on w.id = e.work_id
             where e.provider = 'musicbrainz' and e.namespace = 'release_group' and w.added_at is not null and e.value = any ($1)`,
            [albumMbids],
          )).rows.map((r) => [r.value, r.id]))
        : new Map<string, string>();
      return albums.map((a) => ({
        mbid: a.mbid,
        name: a.title,
        title: a.title,
        artistName: a.artistCredit,
        artistMbid: a.artistMbid ?? null,
        year: a.firstReleaseDate ? Number(a.firstReleaseDate.slice(0, 4)) || null : null,
        primaryType: a.primaryType,
        disambiguation: a.disambiguation,
        coverUrl: COVER(a.mbid),
        inLibrary: owned.has(a.mbid),
        workId: owned.get(a.mbid) ?? null,
      }));
    }
    const artists = await cachedJson(db, '/search/artist', { q: cacheQ, limit: '10' }, () => mb.searchArtists(rawQ, { limit: 10 }), 'musicbrainz');
    const artistMbids = artists.map((a) => a.mbid);
    const owned = artistMbids.length
      ? new Map((await db.query<{ value: string; id: string }>(
          `select e.value, w.id from external_id e join work w on w.id = e.work_id
           where e.provider = 'musicbrainz' and e.namespace = 'artist' and w.added_at is not null and e.value = any ($1)`,
          [artistMbids],
        )).rows.map((r) => [r.value, r.id]))
      : new Map<string, string>();
    return artists.map((a) => ({
      mbid: a.mbid, name: a.name, disambiguation: a.disambiguation, country: a.country, type: a.type,
      inLibrary: owned.has(a.mbid), workId: owned.get(a.mbid) ?? null,
    }));
  });

  app.post<{ Body: { mbid: string; monitor?: MonitorAlbums } }>('/api/music/artists', {
    schema: { body: { type: 'object', required: ['mbid'], additionalProperties: false, properties: { mbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, monitor: { enum: ['all', 'future', 'latest', 'missing', 'none'] } } } },
  }, async (req, reply) => {
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const id = await addArtist(db, mb, req.body.mbid, req.body.monitor ?? 'all', root?.id, f, agg);
    return reply.code(201).send({ id });
  });

  app.post<{ Body: { mbid: string; search?: boolean } }>('/api/music/albums', {
    schema: { body: { type: 'object', required: ['mbid'], additionalProperties: false, properties: { mbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, search: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const id = await addAlbum(db, mb, req.body.mbid, root?.id, { search: req.body.search });
    return reply.code(201).send({ id });
  });

  app.post<{ Body: { mbid: string } & AddTrackHint }>('/api/music/tracks', {
    schema: {
      body: {
        type: 'object',
        required: ['mbid'],
        additionalProperties: false,
        properties: {
          mbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
          title: { type: 'string', maxLength: 300 },
          artistName: { type: ['string', 'null'], maxLength: 300 },
          artistMbid: { type: ['string', 'null'], pattern: '^[0-9a-f-]{36}$' },
          albumTitle: { type: ['string', 'null'], maxLength: 300 },
          albumMbid: { type: ['string', 'null'], pattern: '^[0-9a-f-]{36}$' },
          year: { type: ['integer', 'null'], minimum: 1800, maximum: 2100 },
          lengthMs: { type: ['integer', 'null'], minimum: 0 },
          search: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const { mbid, ...hint } = req.body;
    const id = await addTrack(db, mb, mbid, root?.id, hint);
    return reply.code(201).send({ id });
  });

  /** Editions (pressings) of an album, to pick the track list and/or Cover Art Archive sleeve MUSE should use. */
  app.get<{ Params: { id: string } }>('/api/music/albums/:id/editions', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    const { rows: [a] } = await db.query<{ rg: string; current: string | null; currentCover: string | null }>(
      `select e.value as rg, w.metadata->'edition'->>'mbid' as current, w.metadata->>'poster_path' as "currentCover"
       from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
       where w.id = $1`, [req.params.id]);
    if (!a) return reply.code(404).send({ error: 'Album not found' });
    const fallbackCover = COVER(a.rg);
    return (await mb.releases(a.rg)).map((e) => {
      const coverUrl = CAA_RELEASE_COVER(e.mbid);
      return {
        mbid: e.mbid, title: e.title, date: e.date, country: e.country, status: e.status, disambiguation: e.disambiguation,
        formats: [...new Set(e.media.map((m) => m.format).filter(Boolean))],
        tracks: e.media.reduce((n, m) => n + m.tracks.length, 0),
        current: e.mbid === a.current,
        coverUrl,
        fallbackCoverUrl: fallbackCover,
        currentCover: a.currentCover === coverUrl,
      };
    }).sort((x, y) => (x.date ?? '9999').localeCompare(y.date ?? '9999'));
  });

  const isAllowedCoverUrl = (u: string) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'https:' && parsed.hostname === 'coverartarchive.org';
    } catch {
      return false;
    }
  };

  app.put<{ Params: { id: string }; Body: { mbid: string | null; coverUrl?: string | null } }>('/api/music/albums/:id/edition', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        required: ['mbid'],
        additionalProperties: false,
        properties: {
          mbid: { type: ['string', 'null'], pattern: '^[0-9a-f-]{36}$' },
          coverUrl: { type: ['string', 'null'], maxLength: 500 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change album editions' });
    if (req.body.coverUrl !== undefined && req.body.coverUrl !== null && !isAllowedCoverUrl(req.body.coverUrl)) {
      return reply.code(400).send({ error: 'Cover art URL must be from coverartarchive.org' });
    }
    const { rows: [a] } = await db.query<{ rg: string | null; path: string | null }>(
      `select e.value as rg, w.path from work w
       left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
       where w.id = $1 and w.kind = 'album'`,
      [req.params.id],
    );
    if (!a) return reply.code(404).send({ error: 'Album not found' });

    let coverBytes: Buffer | null = null;
    if (req.body.coverUrl !== undefined && req.body.coverUrl !== null) {
      const { downloadCoverImage } = await import('./music-power.ts');
      coverBytes = await downloadCoverImage(req.body.coverUrl, f ?? fetch);
      if (!coverBytes) {
        return reply.code(422).send({ error: 'No cover art image is available at that Cover Art Archive URL' });
      }
    }

    await db.query(
      `update work set metadata = metadata || jsonb_build_object('edition', coalesce(metadata->'edition', '{}') || jsonb_build_object('mbid', $2::text, 'pinned', $2::text is not null)) where id = $1 and kind = 'album'`,
      [req.params.id, req.body.mbid],
    );
    let coverResult: { coverUrl: string | null; customCover: boolean; writtenToDisk: boolean } | undefined;
    if (req.body.coverUrl !== undefined) {
      const nextCover = req.body.coverUrl ?? (a.rg ? COVER(a.rg) : null);
      const customCover = Boolean(req.body.coverUrl);
      await db.query(
        `update work set metadata = metadata || jsonb_build_object('poster_path', $2::text, 'customCover', $3::boolean), updated_at = now() where id = $1`,
        [req.params.id, nextCover, customCover],
      );
      let writtenToDisk = false;
      if (a.path && nextCover) {
        const { fetchCoverArtFile } = await import('./music-power.ts');
        writtenToDisk = await fetchCoverArtFile(a.path, a.rg ?? '', f ?? fetch, { url: nextCover, overwrite: true, bytes: coverBytes ?? undefined }).catch(() => false);
      }
      coverResult = { coverUrl: nextCover, customCover, writtenToDisk };
    }
    await syncAlbumTracks(db, mb, req.params.id, agg);
    if (coverResult) return coverResult;
    return reply.code(204).send();
  });

  /** Admin: switch an album's cover art to a specific pressing (or reset to the release-group default) and rewrite local cover.jpg. */
  app.put<{ Params: { id: string }; Body: { coverUrl: string | null } }>('/api/music/albums/:id/cover', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        required: ['coverUrl'],
        additionalProperties: false,
        properties: { coverUrl: { type: ['string', 'null'], maxLength: 500 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change album cover art' });
    if (req.body.coverUrl !== null && !isAllowedCoverUrl(req.body.coverUrl)) {
      return reply.code(400).send({ error: 'Cover art URL must be from coverartarchive.org' });
    }
    const { rows: [a] } = await db.query<{ rg: string; path: string | null }>(
      `select e.value as rg, w.path from work w
       join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
       where w.id = $1 and w.kind = 'album'`,
      [req.params.id],
    );
    if (!a) return reply.code(404).send({ error: 'Album not found' });
    const nextCover = req.body.coverUrl ?? COVER(a.rg);
    const customCover = Boolean(req.body.coverUrl);
    let coverBytes: Buffer | null = null;
    if (customCover) {
      const { downloadCoverImage } = await import('./music-power.ts');
      coverBytes = await downloadCoverImage(nextCover, f ?? fetch);
      if (!coverBytes) {
        return reply.code(422).send({ error: 'No cover art image is available at that Cover Art Archive URL' });
      }
    }
    await db.query(
      `update work set metadata = metadata || jsonb_build_object('poster_path', $2::text, 'customCover', $3::boolean), updated_at = now() where id = $1`,
      [req.params.id, nextCover, customCover],
    );
    let writtenToDisk = false;
    if (a.path) {
      const { fetchCoverArtFile } = await import('./music-power.ts');
      writtenToDisk = await fetchCoverArtFile(a.path, a.rg, f ?? fetch, { url: nextCover, overwrite: true, bytes: coverBytes ?? undefined }).catch(() => false);
    }
    return { coverUrl: nextCover, customCover, writtenToDisk };
  });

  /** Artist page: albums with have/total tracks. */
  app.get<{ Params: { id: string } }>('/api/music/artists/:id', async (req, reply) => {
    const { rows: [artist] } = await db.query(`select id, muse_id as "museId", title, metadata from work where id = $1 and kind = 'artist'`, [req.params.id]);
    if (!artist) return reply.code(404).send({ error: 'Artist not found' });
    const { rows: albums } = await db.query(
      `select w.id, w.muse_id as "museId", w.title, w.year, w.monitored, w.metadata->>'poster_path' as cover, w.metadata->>'primaryType' as type,
              (select count(*) from unit u where u.work_id = w.id and u.kind = 'track')::int as tracks,
              (select count(distinct u.id) from unit u join file f on f.work_id = w.id and u.id = any (f.unit_ids) where u.work_id = w.id)::int as have,
              (select count(*) from file f where f.work_id = w.id)::int as files
       from work w where w.kind = 'album' and w.metadata->>'parentWorkId' = $1 order by w.year desc nulls last, w.title`, [req.params.id],
    );
    return { artist, albums };
  });

  /** Admin: change an artist's album monitoring strategy and optionally apply to existing albums. */
  app.patch<{ Params: { id: string }; Body: { monitorAlbums: MonitorAlbums; applyToExisting?: boolean } }>('/api/music/artists/:id/monitor', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['monitorAlbums'], additionalProperties: false, properties: { monitorAlbums: { enum: ['all', 'future', 'latest', 'missing', 'none'] }, applyToExisting: { type: 'boolean' } } },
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
          : req.body.monitorAlbums === 'missing'
            ? await db.query(`update work set monitored = not exists (select 1 from file f where f.work_id = work.id) where kind = 'album' and metadata->>'parentWorkId' = $1`, [req.params.id])
            : req.body.monitorAlbums === 'latest'
              ? await db.query(
                  `with latest as (
                     select w.id from work w
                     left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
                     where w.kind = 'album' and w.metadata->>'parentWorkId' = $1
                     order by w.metadata->>'releaseDate' desc nulls last, w.year desc nulls last, lower(w.title) collate "C" asc, lower(coalesce(e.value, w.id::text)) collate "C" asc
                     limit 1
                   )
                   update work set monitored = (id in (select id from latest)) where kind = 'album' and metadata->>'parentWorkId' = $1`, [req.params.id])
              : await db.query(`update work set monitored = (metadata->>'releaseDate' is null or metadata->>'releaseDate' > $2) where kind = 'album' and metadata->>'parentWorkId' = $1`, [req.params.id, today]);
      albumsUpdated = u.rowCount ?? 0;
    }
    return { ok: true, monitorAlbums: req.body.monitorAlbums, albumsUpdated };
  });

  /** Admin: refresh artist metadata (bio, genres, portrait) and discography from MusicBrainz. */
  app.post<{ Params: { id: string } }>('/api/music/artists/:id/refresh', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can refresh artists' });
    const albums = await refreshArtist(db, mb, req.params.id, f, agg);
    return { ok: true, albums };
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
