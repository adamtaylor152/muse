import { alias } from './arr.ts';
import type { ImportPlan, PlanAlias, PlanIssue, PlanRequest, PlanUser, RequestStatus, Role } from './types.ts';
import { emptyPlan } from './types.ts';

/** A database row as returned by SQLite or Postgres (column names as in the Overseerr/Seerr schema). */
export type Row = Record<string, unknown>;

export type SeerrInput = {
  /** Parsed settings.json. */
  settings: Record<string, unknown>;
  rows: {
    user: Row[];
    media: Row[];
    media_request: Row[];
    season_request?: Row[];
    issue: Row[];
    issue_comment: Row[];
    watchlist?: Row[];
    /** Present only in Seerr/Jellyseerr; its presence is how Seerr is detected. */
    blacklist?: Row[];
    blocklist?: Row[];
  };
  /** Override detection when the caller already knows. */
  app?: 'overseerr' | 'seerr';
  version?: string;
};

/** Permission bits shared by Overseerr and Seerr (public API docs). */
const PERMISSIONS: [number, Role][] = [
  [2, 'admin'],
  [4, 'manage_settings'],
  [8, 'manage_users'],
  [16, 'manage_requests'],
  [32, 'request'],
  [128, 'auto_approve'],
  [256, 'auto_approve_movie'],
  [512, 'auto_approve_tv'],
  [1024, 'request_4k'],
  [2048, 'request_4k_movie'],
  [4096, 'request_4k_tv'],
  [8192, 'request_advanced'],
  [16384, 'request_view'],
  [32768, 'auto_approve_4k'],
  [65536, 'auto_approve_4k_movie'],
  [131072, 'auto_approve_4k_tv'],
  [262144, 'request_movie'],
  [524288, 'request_tv'],
  [1048576, 'manage_issues'],
  [2097152, 'view_issues'],
  [4194304, 'create_issues'],
  [268435456, 'manage_blocklist'],
  [1073741824, 'view_blocklist'],
];

export function rolesFromPermissions(bits: number): Role[] {
  // Bitwise ops are 32-bit signed; every known bit fits below 2^31.
  return PERMISSIONS.filter(([bit]) => (bits & bit) !== 0).map(([, role]) => role);
}

const MEDIA_AVAILABLE = 5;
const MEDIA_STATUS_6 = 6; // Overseerr: deleted. Seerr: blocklisted.
const REQUEST_STATUS: Record<number, RequestStatus> = { 1: 'pending', 2: 'approved', 3: 'declined', 4: 'failed', 5: 'available' };
const ISSUE_TYPE: Record<number, PlanIssue['type']> = { 1: 'video', 2: 'audio', 3: 'subtitles', 4: 'other' };

const num = (v: unknown): number | undefined => (v === null || v === undefined || v === '' ? undefined : Number(v));
const str = (v: unknown): string | undefined => (v === null || v === undefined || v === '' ? undefined : String(v));
const bool = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';
const date = (v: unknown): string | undefined => (v instanceof Date ? v.toISOString() : str(v));
const kindOf = (mediaType: unknown): 'movie' | 'series' => (mediaType === 'tv' ? 'series' : 'movie');

function mediaAliases(m: Row): PlanAlias[] {
  const tmdbNs = m.mediaType === 'tv' ? 'tv' : 'movie';
  const ns = m.mediaType === 'tv' ? 'series' : 'movie';
  return [...alias('tmdb', tmdbNs, num(m.tmdbId)), ...alias('tvdb', ns, num(m.tvdbId)), ...alias('imdb', ns, str(m.imdbId))];
}

export function detectSeerr(input: SeerrInput): 'overseerr' | 'seerr' {
  if (input.app) return input.app;
  if (input.rows.blocklist || input.rows.blacklist) return 'seerr';
  return 'jellyfin' in input.settings ? 'seerr' : 'overseerr';
}

/** Turns Overseerr/Seerr database rows plus settings.json into a plan of users, requests, issues, watchlists and blocklist. */
export function readSeerr(input: SeerrInput): ImportPlan {
  const { rows, settings } = input;
  const app = detectSeerr(input);
  const main = (settings.main ?? {}) as Record<string, unknown>;
  const plan = emptyPlan({ app, version: input.version ?? 'unknown', url: str(main.applicationUrl) });
  plan.warnings.push('Passwords and Plex or Jellyfin sign-in tokens are not imported. Users sign in again after the move.');

  const media = new Map(rows.media.map((m) => [num(m.id), m]));
  const mediaFor = (id: unknown, what: string): Row | undefined => {
    const m = media.get(num(id));
    if (!m) plan.warnings.push(`${what} points at media that no longer exists, so it was skipped.`);
    return m;
  };

  plan.users = rows.user.map((u): PlanUser => {
    const permissions = num(u.permissions) ?? 0;
    return {
      sourceId: Number(u.id),
      displayName: str(u.username) ?? str(u.plexUsername) ?? str(u.jellyfinUsername) ?? str(u.email) ?? `User ${u.id}`,
      email: str(u.email),
      username: str(u.username),
      plexId: num(u.plexId),
      plexUsername: str(u.plexUsername),
      jellyfinUserId: str(u.jellyfinUserId),
      roles: rolesFromPermissions(permissions),
      permissions,
      createdAt: date(u.createdAt),
    };
  });

  const seasons = new Map<number, number[]>();
  for (const s of rows.season_request ?? []) {
    const id = Number(s.requestId);
    seasons.set(id, [...(seasons.get(id) ?? []), Number(s.seasonNumber)]);
  }

  for (const r of rows.media_request) {
    const m = mediaFor(r.mediaId, `Request ${r.id}`);
    if (!m) continue;
    const is4k = bool(r.is4k);
    let status = REQUEST_STATUS[Number(r.status)] ?? 'pending';
    if (status === 'approved' && Number(is4k ? m.status4k : m.status) === MEDIA_AVAILABLE) status = 'available';
    const req: PlanRequest = {
      sourceId: Number(r.id),
      kind: kindOf(r.type ?? m.mediaType),
      aliases: mediaAliases(m),
      status,
      is4k,
      requestedBy: num(r.requestedById),
      createdAt: date(r.createdAt),
    };
    const s = seasons.get(req.sourceId);
    if (s) req.seasons = s.sort((a, b) => a - b);
    plan.requests.push(req);
  }

  const comments = new Map<number, PlanIssue['comments']>();
  for (const c of rows.issue_comment) {
    const id = Number(c.issueId);
    comments.set(id, [...(comments.get(id) ?? []), { user: num(c.userId), message: String(c.message ?? ''), createdAt: date(c.createdAt) }]);
  }
  for (const i of rows.issue) {
    const m = mediaFor(i.mediaId, `Issue ${i.id}`);
    if (!m) continue;
    const season = num(i.problemSeason);
    const episode = num(i.problemEpisode);
    plan.issues.push({
      sourceId: Number(i.id),
      kind: kindOf(m.mediaType),
      aliases: mediaAliases(m),
      type: ISSUE_TYPE[Number(i.issueType)] ?? 'other',
      status: Number(i.status) === 2 ? 'resolved' : 'open',
      season: season || undefined, // 0 means "whole show"
      episode: episode || undefined,
      createdBy: num(i.createdById),
      createdAt: date(i.createdAt),
      comments: comments.get(Number(i.id)) ?? [],
    });
  }

  if (rows.watchlist) {
    plan.watchlist = rows.watchlist.map((w) => ({
      user: Number(w.requestedById),
      kind: kindOf(w.mediaType),
      title: str(w.title),
      aliases: alias('tmdb', w.mediaType === 'tv' ? 'tv' : 'movie', num(w.tmdbId)),
    }));
  }

  // Blocklist → exclusions. In Seerr a media status of 6 also means blocklisted; in Overseerr it only means deleted.
  const seen = new Set<string>();
  const exclude = (aliases: PlanAlias[]) => {
    const key = aliases.map((a) => `${a.provider}:${a.namespace}:${a.value}`).join('|');
    if (aliases.length && !seen.has(key)) {
      seen.add(key);
      plan.exclusions.push(aliases);
    }
  };
  for (const b of rows.blocklist ?? rows.blacklist ?? []) {
    const m = media.get(num(b.mediaId));
    exclude(m ? mediaAliases(m) : alias('tmdb', b.mediaType === 'tv' ? 'tv' : 'movie', num(b.tmdbId)));
  }
  if (app === 'seerr') {
    for (const m of rows.media) if (Number(m.status) === MEDIA_STATUS_6 || Number(m.status4k) === MEDIA_STATUS_6) exclude(mediaAliases(m));
  }
  return plan;
}
