import { basename, dirname, extname, relative, sep } from 'node:path';

/** What kind of extra a file beside a film or show is. Null for the film or an episode itself. */
export type ExtraKind = 'trailer' | 'featurette' | 'behind-the-scenes' | 'deleted-scene' | 'interview' | 'scene' | 'short' | 'other';

// The folder names and file-name endings Plex, Jellyfin and Kodi all read, so a library kept for them works as it is.
const FOLDERS: [RegExp, ExtraKind][] = [
  [/^trailers?$/i, 'trailer'],
  [/^featurettes?$/i, 'featurette'],
  [/^behind[\s._-]*the[\s._-]*scenes?$/i, 'behind-the-scenes'],
  [/^deleted[\s._-]*scenes?$/i, 'deleted-scene'],
  [/^interviews?$/i, 'interview'],
  [/^scenes?$/i, 'scene'],
  [/^shorts?$/i, 'short'],
  [/^(extras?|others?|bonus)$/i, 'other'],
];
// Only a hyphen sets the ending off: a film called "The Big Short" is not a short.
const SUFFIX = /-(trailer|featurette|behindthescenes|deleted|interview|scene|short|other)$/i;
const BY_SUFFIX: Record<string, ExtraKind> = { trailer: 'trailer', featurette: 'featurette', behindthescenes: 'behind-the-scenes', deleted: 'deleted-scene', interview: 'interview', scene: 'scene', short: 'short', other: 'other' };

/**
 * The kind of extra `path` is, for a file somewhere under the title's folder `titleDir`: by a folder it sits in
 * (Trailers, Featurettes, Behind The Scenes, Deleted Scenes, Interviews, Scenes, Shorts, Extras, Other) or by how its
 * name ends (`-trailer`, `-featurette`, `-behindthescenes`, `-deleted`, `-interview`, `-scene`, `-short`, `-other`).
 * A file directly in the folder with only the bare word as its name (`trailer.mkv`) counts too.
 */
export function extraKind(titleDir: string, path: string): ExtraKind | null {
  for (const part of relative(titleDir, dirname(path)).split(sep)) {
    const hit = FOLDERS.find(([re]) => re.test(part));
    if (hit) return hit[1];
  }
  const stem = basename(path, extname(path));
  const ending = SUFFIX.exec(stem)?.[1] ?? (/^trailer$/i.test(stem) ? 'trailer' : undefined);
  return ending ? BY_SUFFIX[ending.toLowerCase()] ?? null : null;
}

/** The extra's own name, from its file name: `Making of-featurette.mkv` is "Making of". */
export function extraName(path: string): string {
  const stem = basename(path, extname(path)).replace(SUFFIX, '').replace(/[._]+/g, ' ').trim();
  return stem || basename(path, extname(path));
}
