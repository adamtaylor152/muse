import {
  alias,
  arrClient,
  buildArrProbe,
  extractArrArtwork,
  labels,
  mapFile,
  mapLimit,
  readCommon,
  yearOf,
  type ArrFile,
  type ArrImage,
  type ArrOptions,
  type ArrProbeResult,
  type StreamCallbacks,
  type StreamResult,
} from './arr.ts';
import type { ImportPlan, PlanAlias, PlanFile, PlanWork } from './types.ts';

type LidarrArtist = {
  id: number;
  artistName: string;
  foreignArtistId: string;
  oldForeignArtistIds?: string[];
  monitored: boolean;
  path?: string;
  rootFolderPath?: string;
  qualityProfileId?: number;
  metadataProfileId?: number;
  added?: string;
  tags?: number[];
  statistics?: { albumCount?: number; trackFileCount?: number; trackCount?: number; totalTrackCount?: number; sizeOnDisk?: number };
  overview?: string;
  images?: ArrImage[];
};
type LidarrAlbum = {
  id: number;
  title: string;
  artistId: number;
  foreignAlbumId: string;
  oldForeignAlbumIds?: string[];
  monitored: boolean;
  releaseDate?: string;
  added?: string;
  overview?: string;
  images?: ArrImage[];
};
type LidarrTrackFile = ArrFile & { albumId?: number };
type LidarrExclusion = { foreignId: string; artistName?: string };

/** MBID aliases: the current one plus each old ID as a redirect to it. */
function mbids(namespace: string, current: string, old: string[] = []): PlanAlias[] {
  return [
    ...alias('musicbrainz', namespace, current),
    ...old.filter((id) => id && id !== current).map((id) => ({ provider: 'musicbrainz', namespace, value: id, status: 'redirected' as const, redirectTo: current })),
  ];
}

function mapArtistWork(a: LidarrArtist, tagLabels: Map<number, string>): PlanWork {
  const art = extractArrArtwork(a.images);
  return {
    kind: 'artist',
    title: a.artistName,
    monitored: a.monitored,
    path: a.path,
    rootFolder: a.rootFolderPath,
    qualityProfileSourceId: a.qualityProfileId,
    metadataProfileSourceId: a.metadataProfileId,
    aliases: mbids('artist', a.foreignArtistId, a.oldForeignArtistIds),
    tags: labels(a.tags, tagLabels),
    addedAt: a.added,
    ...art,
    ...(a.overview ? { overview: a.overview } : {}),
  };
}

function mapAlbumWork(al: LidarrAlbum, artist: LidarrArtist, files: PlanFile[]): PlanWork {
  const art = extractArrArtwork(al.images);
  const caaPoster = al.foreignAlbumId ? `https://coverartarchive.org/release-group/${al.foreignAlbumId}/front-500` : undefined;
  return {
    kind: 'album',
    title: al.title,
    year: yearOf(al.releaseDate),
    monitored: al.monitored,
    parent: { provider: 'musicbrainz', namespace: 'artist', value: artist.foreignArtistId },
    aliases: mbids('release_group', al.foreignAlbumId, al.oldForeignAlbumIds),
    files,
    addedAt: al.added,
    ...(art.posterPath || caaPoster ? { posterPath: art.posterPath ?? caaPoster } : {}),
    ...(art.backdropPath ? { backdropPath: art.backdropPath } : {}),
    ...(al.overview ? { overview: al.overview } : {}),
  };
}

function hasKnownZeroTrackFiles(a: LidarrArtist): boolean {
  return typeof a.statistics?.trackFileCount === 'number' && a.statistics.trackFileCount === 0;
}

/** Fast connection check & lightweight library summary for Lidarr (no per-artist trackfile queries). */
export async function probeLidarr(opts: ArrOptions): Promise<ArrProbeResult> {
  const api = arrClient(opts, 'v1');
  const [{ plan, status }, artists] = await Promise.all([
    readCommon(api, 'lidarr', opts.url, { metadata: true }),
    api.get<LidarrArtist[]>('artist', { timeoutMs: 90_000 }),
  ]);
  let albums = 0;
  let files = 0;
  for (const a of artists) {
    albums += a.statistics?.albumCount ?? 0;
    files += a.statistics?.trackFileCount ?? 0;
  }
  return buildArrProbe('lidarr', plan, status, {
    artists: artists.length,
    albums,
    files,
  });
}

/** Streams a Lidarr instance artist-by-artist in bounded batches (emitting each artist followed by its albums + track files). */
export async function streamLidarr(opts: ArrOptions, cb: StreamCallbacks): Promise<StreamResult> {
  const api = arrClient(opts, 'v1');
  const { plan, tagLabels } = await readCommon(api, 'lidarr', opts.url, { metadata: true });
  const [artists, albums, exclusions] = await Promise.all([
    api.get<LidarrArtist[]>('artist', { timeoutMs: 90_000 }),
    api.get<LidarrAlbum[]>('album', { timeoutMs: 90_000 }),
    api.get<LidarrExclusion[]>('importlistexclusion'),
  ]);
  plan.exclusions = exclusions.map((x) => alias('musicbrainz', 'artist', x.foreignId)).filter((a) => a.length);

  const sorted = [...artists].sort((a, b) => a.id - b.id);
  const artistIdSet = new Set(sorted.map((a) => a.id));
  const albumsByArtist = new Map<number, LidarrAlbum[]>();
  for (const al of albums) {
    if (!artistIdSet.has(al.artistId)) {
      plan.warnings.push(`Album "${al.title}" belongs to an artist that is no longer in Lidarr, so it was skipped.`);
      continue;
    }
    const list = albumsByArtist.get(al.artistId) ?? [];
    list.push(al);
    albumsByArtist.set(al.artistId, list);
  }

  const totalFilesEstimate = sorted.reduce((sum, a) => sum + (a.statistics?.trackFileCount ?? 0), 0);
  const batchSize = Math.max(1, cb.batchSize ?? 20);
  const startIndex =
    cb.afterSourceId !== undefined
      ? sorted.findIndex((a) => a.id > cb.afterSourceId!)
      : Math.max(0, Math.min(cb.startIndex ?? 0, sorted.length));
  const effectiveStart = startIndex < 0 ? sorted.length : startIndex;
  let lastSourceId = cb.afterSourceId;

  await cb.onSettings?.({
    plan,
    totalItems: sorted.length,
    totalFilesEstimate,
    exclusions: plan.exclusions,
  });

  for (let i = effectiveStart; i < sorted.length; i += batchSize) {
    const stop = (await cb.shouldStop?.()) ?? false;
    if (stop) return { stopped: stop, processedItems: i, totalItems: sorted.length, lastSourceId, plan };

    const slice = sorted.slice(i, i + batchSize);
    const batchWarnings: string[] = [];
    const trackFiles = await mapLimit(slice, 4, async (a, signal) => {
      if (hasKnownZeroTrackFiles(a)) return [] as LidarrTrackFile[];
      const res = await api.getOrNull<LidarrTrackFile[]>(`trackfile?artistId=${a.id}`, { timeoutMs: 60_000, signal });
      if (res === null) {
        batchWarnings.push(`Skipped track files for "${a.artistName}" (Lidarr ID ${a.id}): Lidarr returned HTTP 404 (the artist may have been removed during import).`);
        return [] as LidarrTrackFile[];
      }
      return res;
    });
    if (batchWarnings.length) plan.warnings.push(...batchWarnings);
    const works: PlanWork[] = [];
    slice.forEach((artist, idx) => {
      works.push(mapArtistWork(artist, tagLabels));
      const filesByAlbum = new Map<number, PlanFile[]>();
      for (const f of trackFiles[idx] ?? []) {
        if (f.albumId === undefined) continue;
        const list = filesByAlbum.get(f.albumId) ?? [];
        list.push(mapFile(f, artist.path));
        filesByAlbum.set(f.albumId, list);
      }
      for (const al of albumsByArtist.get(artist.id) ?? []) {
        works.push(mapAlbumWork(al, artist, filesByAlbum.get(al.id) ?? []));
      }
    });

    const processedItems = i + slice.length;
    lastSourceId = slice[slice.length - 1]?.id ?? lastSourceId;
    await cb.onBatch({
      works,
      processedItems,
      totalItems: sorted.length,
      lastSourceId,
      lastTitle: slice[slice.length - 1]?.artistName,
      ...(batchWarnings.length ? { warnings: batchWarnings } : {}),
    });
  }

  return { stopped: false, processedItems: sorted.length, totalItems: sorted.length, lastSourceId, plan };
}

/** Reads a Lidarr instance through API v1: artists, albums (with track files) and metadata profiles. */
export async function readLidarr(opts: ArrOptions): Promise<ImportPlan> {
  const api = arrClient(opts, 'v1');
  const { plan, tagLabels } = await readCommon(api, 'lidarr', opts.url, { metadata: true });
  const [artists, albums, exclusions] = await Promise.all([
    api.get<LidarrArtist[]>('artist', { timeoutMs: 90_000 }),
    api.get<LidarrAlbum[]>('album', { timeoutMs: 90_000 }),
    api.get<LidarrExclusion[]>('importlistexclusion'),
  ]);

  const filesByAlbum = new Map<number, PlanFile[]>();
  const trackFiles = await mapLimit(artists, 4, async (a, signal) => {
    if (hasKnownZeroTrackFiles(a)) return [] as LidarrTrackFile[];
    const res = await api.getOrNull<LidarrTrackFile[]>(`trackfile?artistId=${a.id}`, { timeoutMs: 60_000, signal });
    if (res === null) {
      plan.warnings.push(`Skipped track files for "${a.artistName}" (Lidarr ID ${a.id}): Lidarr returned HTTP 404 (the artist may have been removed during import).`);
      return [] as LidarrTrackFile[];
    }
    return res;
  });
  artists.forEach((artist, i) => {
    for (const f of trackFiles[i] ?? []) {
      if (f.albumId === undefined) continue;
      const list = filesByAlbum.get(f.albumId) ?? [];
      list.push(mapFile(f, artist.path));
      filesByAlbum.set(f.albumId, list);
    }
  });

  const artistById = new Map(artists.map((a) => [a.id, a]));
  const artistWorks = artists.map((a) => mapArtistWork(a, tagLabels));
  const albumWorks: PlanWork[] = [];
  for (const al of albums) {
    const artist = artistById.get(al.artistId);
    if (!artist) {
      plan.warnings.push(`Album "${al.title}" belongs to an artist that is no longer in Lidarr, so it was skipped.`);
      continue;
    }
    albumWorks.push(mapAlbumWork(al, artist, filesByAlbum.get(al.id) ?? []));
  }
  plan.works = [...artistWorks, ...albumWorks];
  plan.exclusions = exclusions.map((x) => alias('musicbrainz', 'artist', x.foreignId)).filter((a) => a.length);
  return plan;
}
