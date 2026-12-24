// Who may see what. Every decision about a person's access to library content is made here:
//   - scopeFor(user): what a person may see (rating limit and libraries), or null for everything
//   - withinScope(p): the one SQL predicate that applies a scope to a `work w`
//   - canAccessWork / canAccessFile: the check for a single title or file (the stream endpoint calls canAccessFile)
//   - restrictedMayCall: the routes a library-restricted person may call at all (everything else is refused)
// The auth guard (auth.ts) runs restrictedMayCall and the id checks on every request, so a route that forgets to
// filter cannot leak: it is simply not reachable by a restricted person until it is listed here.
import type pg from 'pg';
import type { User } from './auth.ts';

type Db = pg.Pool | pg.PoolClient;

// ---------- Ratings ----------
const RATINGS = ['G', 'PG', 'PG-13', 'R', 'NC-17'];
const TV_RATINGS = ['TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA'];

/** Every rating a limit can be set to. */
export const RATING_LIMITS = [...RATINGS, ...TV_RATINGS] as const;

export function overCap(cert: string | undefined, cap: string | null): boolean {
  if (!cap || !cert) return false;
  const scale = RATINGS.includes(cap) ? RATINGS : TV_RATINGS;
  const capIdx = scale.indexOf(cap);
  const i = scale.indexOf(cert);
  // A TV cap against a movie rating (or the reverse) maps by position: PG-13 ≈ TV-14.
  const other = scale === RATINGS ? TV_RATINGS : RATINGS;
  const j = i >= 0 ? i : other.indexOf(cert) - (other === TV_RATINGS ? 1 : -1);
  return capIdx >= 0 && j > capIdx;
}

/** The highest film and TV ratings within a cap (for asking TMDB for titles rated up to it). */
export const capTop = (cap: string) => ({ movie: RATINGS.filter((r) => !overCap(r, cap)).at(-1), tv: TV_RATINGS.filter((r) => !overCap(r, cap)).at(-1) });

/** Every rating someone with this cap may see (null without a cap: everything). */
export const allowedRatings = (cap: string | null | undefined) => (cap ? [...RATINGS, ...TV_RATINGS].filter((r) => !overCap(r, cap)) : null);

/** For browsing under a cap: only a real US rating within it counts (no rating, or "NR", is left out). */
export const withinCap = (cert: string | undefined, cap: string) => !!cert && (RATINGS.includes(cert) || TV_RATINGS.includes(cert)) && !overCap(cert, cap);

// ---------- Scope ----------
/**
 * What a person may see, or null for everything.
 * `ratings`: the US ratings they may see (films and shows without one of them are hidden; music has no ratings), or null for any.
 * `libraries`: the ids of the libraries they may see (a title in no library is hidden), or null for all.
 */
export type Scope = { ratings: string[] | null; libraries: string[] | null } | null;

export type Viewer = Pick<User, 'roles' | 'ratingCap' | 'libraryIds'>;

/** No user means setup mode (no accounts yet) or an internal caller: everything. Admins always see everything. */
export function scopeFor(user: Viewer | undefined | null): Scope {
  if (!user || user.roles.includes('admin')) return null;
  const ratings = allowedRatings(user.ratingCap);
  const libraries = user.libraryIds ?? null;
  return ratings || libraries ? { ratings, libraries } : null;
}

/** A scope that only limits ratings (newsletters and other callers with a cap but no person). */
export const ratingScope = (cap: string | null | undefined): Scope => {
  const ratings = allowedRatings(cap);
  return ratings ? { ratings, libraries: null } : null;
};

/** True when the person is limited to chosen libraries: the guard then refuses every route not listed in RESTRICTED_ROUTES. */
export const isLibraryRestricted = (user: Viewer | undefined | null) => !!scopeFor(user)?.libraries;

/**
 * SQL predicate over `work w`: true when the scope in parameter `p` (a Scope, sent as JSON; null = everything) lets
 * the person see the title. Anything that is not a well-formed list is treated as "no limit" only for a null scope;
 * a scope object always applies both of its parts. Music is all or nothing (see canUseMusic): an artist's totals span
 * its albums wherever they are stored, so music shows only to someone who may see every music library.
 */
export const withinScope = (p: string) => `(${p}::jsonb is null or (
  (coalesce(jsonb_typeof(${p}::jsonb->'ratings'), 'null') = 'null' or w.kind not in ('movie', 'series') or coalesce(
    (select tmdb_certification(s.payload) from external_id e join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
      where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1),
    nullif(w.metadata->>'certification', '')) in (select jsonb_array_elements_text(${p}::jsonb->'ratings')))
  and (coalesce(jsonb_typeof(${p}::jsonb->'libraries'), 'null') = 'null' or (exists (
    select 1 from root_folder rf where rf.id = w.root_folder_id and rf.library_id::text in (select jsonb_array_elements_text(${p}::jsonb->'libraries')))
    and (w.kind in ('movie', 'series') or not exists (
      select 1 from library ml where ml.kind = 'music' and ml.id::text not in (select jsonb_array_elements_text(${p}::jsonb->'libraries'))))))))`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Which of these titles the scope allows. */
export async function visibleWorks(db: Db, ids: string[], scope: Scope): Promise<Set<string>> {
  if (!scope) return new Set(ids);
  return new Set((await db.query<{ id: string }>(`select w.id from work w where w.id = any ($1::uuid[]) and ${withinScope('$2')}`, [ids, scope])).rows.map((r) => r.id));
}

/** May this person see this title? False for an id that does not exist or is not a UUID. */
export async function canAccessWork(db: Db, user: Viewer | undefined | null, workId: string): Promise<boolean> {
  if (!UUID.test(workId)) return false;
  const { rowCount } = await db.query(`select 1 from work w where w.id = $1 and ${withinScope('$2')}`, [workId, scopeFor(user)]);
  return !!rowCount;
}

/**
 * May this person play, download or inspect this file? The file's title must be within their libraries and rating
 * limit. The video stream endpoint calls this before sending a byte. False for an unknown id.
 */
export async function canAccessFile(db: Db, user: Viewer | undefined | null, fileId: string): Promise<boolean> {
  if (!UUID.test(fileId)) return false;
  const { rowCount } = await db.query(`select 1 from file f join work w on w.id = f.work_id where f.id = $1 and ${withinScope('$2')}`, [fileId, scopeFor(user)]);
  return !!rowCount;
}

/** Music has no per-title filter yet: a restricted person reaches the music routes only if there is a music library and they may see every one. */
export async function canUseMusic(db: Db, user: Viewer | undefined | null): Promise<boolean> {
  const libraries = scopeFor(user)?.libraries;
  if (!libraries) return true;
  // At least one music library, and every one of them granted.
  const { rows: [r] } = await db.query<{ ok: boolean }>(`select coalesce(bool_and(id::text = any ($1::text[])), false) as ok from library where kind = 'music'`, [libraries]);
  return r!.ok;
}

// ---------- Routes a library-restricted person may call ----------
// Route templates as registered with Fastify. Each one has been read and either applies the person's scope to
// everything it returns, only returns the caller's own account data, or returns nothing from the library.
// `/api/works/:id…` and `/api/files/:id…` routes are also checked by id in the guard before the handler runs.
// Adding a route here is a security decision: read its handler first, and extend test/access.test.ts.
const RESTRICTED_ROUTES: Record<string, readonly string[]> = {
  GET: [
    '/api/health', '/api/me', '/api/profiles', '/api/devices', '/api/me/logins', '/api/me/views', '/api/push/key', '/api/img', '/api/libraries', '/api/libraries/:id',
    '/api/library', '/api/library/index', '/api/library/search', '/api/library/page', '/api/library/ids',
    '/api/works/:id', '/api/works/:id/streams', '/api/works/:id/watch-state', '/api/works/:id/rating',
    '/api/files/:id/streams', '/api/files/:id/keyframes',
    '/api/playback/sessions', '/api/playback/sessions/:id', '/api/video/files/:id/stream',
    // Muse's own player: what to play and its subtitles apply the scope themselves (playTarget, playableFile); the play
    // links are checked by work id in the guard; the play target is the caller's own setting.
    '/api/video/play/:id', '/api/video/files/:id/subtitles', '/api/video/files/:id/subtitles/:track', '/api/works/:id/play', '/api/me/play-target', '/api/me/playback-preferences',
  ],
  POST: [
    '/api/me/password', '/api/me/api-key', '/api/profiles', '/api/profiles/:id/switch', '/api/library/lookup', '/api/playback/decision', '/api/video/files/:id/stream-url',
    '/api/playback/sessions', '/api/playback/sessions/:id/progress', '/api/playback/sessions/:id/pause',
    '/api/playback/sessions/:id/stop', '/api/playback/sessions/:id/heartbeat',
  ],
  PUT: ['/api/me/views', '/api/me/play-target', '/api/works/:id/watched', '/api/works/:id/rating'],
  PATCH: ['/api/profiles/:id', '/api/devices/:id', '/api/me/playback-preferences'],
  DELETE: ['/api/profiles/:id', '/api/devices/:id', '/api/library/:id'], // removing a title needs the `delete` role (guard) and the title in scope (handler)
};
const MUSIC_ROUTE = /^\/(api\/music|rest)(\/|$)/;
const OWN_ACCOUNT = /^\/api\/auth\//; // sign-in, sign-out and the caller's own password and sessions

export type RouteVerdict = 'allow' | 'music' | 'deny';

/** Whether a library-restricted person may call this route (`route` is the Fastify template, e.g. `/api/works/:id`). */
export function restrictedMayCall(method: string, route: string): RouteVerdict {
  if (OWN_ACCOUNT.test(route)) return 'allow';
  if (MUSIC_ROUTE.test(route)) return 'music';
  const m = method === 'HEAD' ? 'GET' : method;
  return RESTRICTED_ROUTES[m]?.includes(route) ? 'allow' : 'deny';
}

/** Routes the guard checks by id before the handler runs, whoever wrote the handler. */
export const idCheckFor = (route: string): 'work' | 'file' | null =>
  /^\/api\/works\/:id(\/|$)/.test(route) ? 'work' : /^\/api\/files\/:id(\/|$)/.test(route) ? 'file' : null;
