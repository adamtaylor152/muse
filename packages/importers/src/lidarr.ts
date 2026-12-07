import { alias, arrClient, labels, mapFile, mapLimit, readCommon, yearOf, type ArrFile, type ArrOptions } from './arr.ts';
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

/** Reads a Lidarr instance through API v1: artists, albums (with track files) and metadata profiles. */
export async function readLidarr(opts: ArrOptions): Promise<ImportPlan> {
  const api = arrClient(opts, 'v1');
  const { plan, tagLabels } = await readCommon(api, 'lidarr', opts.url, { metadata: true });
  const [artists, albums, exclusions] = await Promise.all([
    api.get<LidarrArtist[]>('artist'),
    api.get<LidarrAlbum[]>('album'),
    api.get<LidarrExclusion[]>('importlistexclusion'),
  ]);

  const filesByAlbum = new Map<number, PlanFile[]>();
  const trackFiles = await mapLimit(artists, 4, (a) => api.get<LidarrTrackFile[]>(`trackfile?artistId=${a.id}`));
  artists.forEach((artist, i) => {
    for (const f of trackFiles[i] ?? []) {
      if (f.albumId === undefined) continue;
      const list = filesByAlbum.get(f.albumId) ?? [];
      list.push(mapFile(f, artist.path));
      filesByAlbum.set(f.albumId, list);
    }
  });

  const artistById = new Map(artists.map((a) => [a.id, a]));
  const artistWorks = artists.map(
    (a): PlanWork => ({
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
    }),
  );
  const albumWorks: PlanWork[] = [];
  for (const al of albums) {
    const artist = artistById.get(al.artistId);
    if (!artist) {
      plan.warnings.push(`Album "${al.title}" belongs to an artist that is no longer in Lidarr, so it was skipped.`);
      continue;
    }
    albumWorks.push({
      kind: 'album',
      title: al.title,
      year: yearOf(al.releaseDate),
      monitored: al.monitored,
      parent: { provider: 'musicbrainz', namespace: 'artist', value: artist.foreignArtistId },
      aliases: mbids('release_group', al.foreignAlbumId, al.oldForeignAlbumIds),
      files: filesByAlbum.get(al.id) ?? [],
      addedAt: al.added,
    });
  }
  plan.works = [...artistWorks, ...albumWorks];
  plan.exclusions = exclusions.map((x) => alias('musicbrainz', 'artist', x.foreignId)).filter((a) => a.length);
  return plan;
}
