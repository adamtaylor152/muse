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
// A limit is a US rating ("PG-13", "TV-14"), or a rating in another country's system written "GB:12".
const RATINGS = ['G', 'PG', 'PG-13', 'R', 'NC-17'];
const TV_RATINGS = ['TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA'];

/** Every US rating a limit can be set to. */
export const RATING_LIMITS = [...RATINGS, ...TV_RATINGS] as const;

// The youngest age each rating is meant for. US ratings need one only to be compared with another country's limit.
const US_AGE: Record<string, number> = { G: 0, PG: 8, 'PG-13': 13, R: 17, 'NC-17': 18, 'TV-Y': 0, 'TV-Y7': 7, 'TV-G': 0, 'TV-PG': 8, 'TV-14': 14, 'TV-MA': 17 };
/**
 * Other countries' systems, as TMDB writes their ratings, film and TV together, youngest first. Ages follow each
 * board's own guidance; advisory ratings (PG, M) take the age the board suggests.
 */
export const RATING_SYSTEMS: Record<string, { name: string; ratings: [string, number][] }> = {
  AU: { name: 'Australia', ratings: [['G', 0], ['PG', 8], ['M', 15], ['MA 15+', 15], ['MA15+', 15], ['R 18+', 18], ['R18+', 18]] },
  BR: { name: 'Brazil', ratings: [['L', 0], ['10', 10], ['12', 12], ['14', 14], ['16', 16], ['18', 18]] },
  CA: { name: 'Canada', ratings: [['G', 0], ['C', 0], ['C8', 8], ['PG', 8], ['14A', 14], ['14+', 14], ['18A', 18], ['18+', 18], ['R', 18], ['A', 18]] },
  DE: { name: 'Germany', ratings: [['0', 0], ['6', 6], ['12', 12], ['16', 16], ['18', 18]] },
  ES: { name: 'Spain', ratings: [['A', 0], ['APTA', 0], ['TP', 0], ['7', 7], ['12', 12], ['16', 16], ['18', 18]] },
  FR: { name: 'France', ratings: [['U', 0], ['TP', 0], ['10', 10], ['12', 12], ['16', 16], ['18', 18]] },
  GB: { name: 'United Kingdom', ratings: [['U', 0], ['PG', 8], ['12A', 12], ['12', 12], ['15', 15], ['18', 18], ['R18', 18]] },
  IE: { name: 'Ireland', ratings: [['G', 0], ['PG', 8], ['12A', 12], ['12', 12], ['15A', 15], ['15', 15], ['16', 16], ['18', 18]] },
  IT: { name: 'Italy', ratings: [['T', 0], ['6+', 6], ['VM14', 14], ['14+', 14], ['VM18', 18], ['18+', 18]] },
  NL: { name: 'Netherlands', ratings: [['AL', 0], ['6', 6], ['9', 9], ['12', 12], ['14', 14], ['16', 16], ['18', 18]] },
  NZ: { name: 'New Zealand', ratings: [['G', 0], ['PG', 8], ['M', 16], ['13', 13], ['R13', 13], ['15', 15], ['R15', 15], ['16', 16], ['R16', 16], ['18', 18], ['R18', 18]] },
  SE: { name: 'Sweden', ratings: [['Btl', 0], ['7', 7], ['11', 11], ['15', 15]] },
};

/** A limit in another country's system: its country and the age it stands for. Undefined for a US limit or one that is not known. */
function foreign(cap: string | null | undefined): { country: string; age: number } | undefined {
  const m = /^([A-Z]{2}):(.+)$/.exec(cap ?? '');
  const age = m && RATING_SYSTEMS[m[1]!]?.ratings.find(([r]) => r === m[2])?.[1];
  return m && age !== undefined && age !== null ? { country: m[1]!, age } : undefined;
}
/** The age a rating or limit stands for, in either form. */
const ageOf = (rating: string | undefined) => (rating === undefined ? undefined : foreign(rating)?.age ?? US_AGE[rating]);

/** Can a rating limit be set to this? */
export const isRatingLimit = (cap: string) => (RATING_LIMITS as readonly string[]).includes(cap) || !!foreign(cap);

/** Is this US rating (or, comparing two limits, this limit) above the limit? Something with no known rating is not "over": see withinCap. */
export function overCap(cert: string | undefined, cap: string | null): boolean {
  if (!cap || !cert) return false;
  // Another country's limit, on either side: by age. Titles are compared here by their US rating; inside the library
  // the person's own country's rating is used first (scopeFor).
  if (foreign(cap) || foreign(cert)) {
    const [a, limit] = [ageOf(cert), ageOf(cap)];
    return a !== undefined && limit !== undefined && a > limit;
  }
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

/** Every US rating someone with this cap may see (null without a cap: everything). */
export const allowedRatings = (cap: string | null | undefined) => (cap ? [...RATINGS, ...TV_RATINGS].filter((r) => !overCap(r, cap)) : null);

/** For browsing under a cap: only a real US rating within it counts (no rating, or "NR", is left out). */
export const withinCap = (cert: string | undefined, cap: string) => !!cert && (RATINGS.includes(cert) || TV_RATINGS.includes(cert)) && !overCap(cert, cap);

/** How a limit reads to a person: "PG-13", or "12 (United Kingdom)". */
export const capLabel = (cap: string) => { const f = foreign(cap); return f ? `${cap.slice(3)} (${RATING_SYSTEMS[f.country]!.name})` : cap; };

/** What else limits a person's library, as stored on them (`app_user.parental`). */
export type Parental = { allowUnrated?: boolean; blockedTags?: string[]; allowedTags?: string[] };

/** Checks parental settings sent by an admin or account holder: the clean value (null removes a setting), or why they were refused. */
export function cleanParental(input: unknown): Record<string, boolean | string[] | null> | string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'parental must be an object';
  const out: Record<string, boolean | string[] | null> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'allowUnrated') {
      if (v !== null && typeof v !== 'boolean') return 'parental.allowUnrated must be true or false';
      out[k] = v || null;
    } else if (k === 'blockedTags' || k === 'allowedTags') {
      if (v !== null && !(Array.isArray(v) && v.length <= 100 && v.every((t) => typeof t === 'string' && t.trim() && t.length <= 60))) return `parental.${k} must be a list of up to 100 tags`;
      const tags = v && [...new Set((v as string[]).map((t) => t.trim().toLowerCase()))];
      out[k] = tags?.length ? tags : null;
    } else return `Unknown parental setting: ${k}`;
  }
  return out;
}

// ---------- Scope ----------
/**
 * What a person may see, or null for everything.
 * `ratings`: the ratings they may see (music has no ratings), or null for any. For a limit in another country's
 *   system these are that country's ratings, `country` names it, and `fallback` holds the US ratings of the same
 *   ages, used for a title that country has not rated.
 * `unrated`: with a rating limit, whether films and shows with no rating show (they are hidden unless this is true).
 * `libraries`: the ids of the libraries they may see (a title in no library is hidden), or null for all.
 * `blockedTags` / `allowedTags`: a title with a blocked tag is hidden; with allowed tags, only titles carrying one show.
 */
export type Scope = {
  ratings: string[] | null; libraries: string[] | null;
  country?: string; fallback?: string[]; unrated?: boolean; blockedTags?: string[]; allowedTags?: string[];
} | null;

export type Viewer = Pick<User, 'roles' | 'ratingCap' | 'libraryIds' | 'parental' | 'accountParental'>;

/** A managed profile carries its account's settings too: blocked tags add up, allowed tags and unrated titles need both. */
function parentalOf(user: Viewer): Parental {
  const [own, acct] = [user.parental ?? {}, user.accountParental];
  if (!acct) return own;
  const allowed = own.allowedTags?.length && acct.allowedTags?.length ? own.allowedTags.filter((t) => acct.allowedTags!.includes(t)) : own.allowedTags?.length ? own.allowedTags : acct.allowedTags;
  return {
    // Unrated titles show only if the account lets them through too, when the account has a rating limit of its own.
    allowUnrated: !!own.allowUnrated && (!acct.capped || !!acct.allowUnrated),
    blockedTags: [...new Set([...(own.blockedTags ?? []), ...(acct.blockedTags ?? [])])],
    // Both lists set and nothing in common: nothing is allowed, which an empty list would not say.
    allowedTags: own.allowedTags?.length && acct.allowedTags?.length && !allowed!.length ? ['\u0000nothing'] : allowed,
  };
}

/** No user means setup mode (no accounts yet) or an internal caller: everything. Admins always see everything. */
export function scopeFor(user: Viewer | undefined | null): Scope {
  if (!user || user.roles.includes('admin')) return null;
  const libraries = user.libraryIds ?? null;
  const p = parentalOf(user);
  const f = foreign(user.ratingCap);
  const ratings = f ? RATING_SYSTEMS[f.country]!.ratings.filter(([, age]) => age <= f.age).map(([r]) => r) : allowedRatings(user.ratingCap);
  const blockedTags = p.blockedTags?.length ? p.blockedTags : undefined;
  const allowedTags = p.allowedTags?.length ? p.allowedTags : undefined;
  if (!ratings && !libraries && !blockedTags && !allowedTags) return null;
  return {
    ratings, libraries,
    ...(f ? { country: f.country, fallback: allowedRatings(user.ratingCap)! } : {}),
    ...(ratings && p.allowUnrated ? { unrated: true } : {}),
    ...(blockedTags ? { blockedTags } : {}), ...(allowedTags ? { allowedTags } : {}),
  };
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
  (coalesce(jsonb_typeof(${p}::jsonb->'ratings'), 'null') = 'null' or w.kind not in ('movie', 'series') or (
    select case
        -- Rated in the person's own country: that rating decides.
        when c.own is not null then c.own in (select jsonb_array_elements_text(${p}::jsonb->'ratings'))
        -- Otherwise its US rating, against the US ratings of the same ages (the limit itself when it is a US one).
        when c.us is not null and c.us <> 'NR' then c.us in (select jsonb_array_elements_text(coalesce(${p}::jsonb->'fallback', ${p}::jsonb->'ratings')))
        -- No rating at all: hidden, unless the person's settings let unrated titles through.
        else coalesce((${p}::jsonb->>'unrated')::boolean, false) end
      from (select case when ${p}::jsonb->>'country' is not null then tmdb_certification(t.payload, ${p}::jsonb->>'country') end as own,
                   coalesce(tmdb_certification(t.payload), nullif(w.metadata->>'certification', '')) as us
              from (select (select s.payload from external_id e join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
                             where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1) as payload) t) c))
  and (coalesce(jsonb_typeof(${p}::jsonb->'libraries'), 'null') = 'null' or (exists (
    select 1 from root_folder rf where rf.id = w.root_folder_id and rf.library_id::text in (select jsonb_array_elements_text(${p}::jsonb->'libraries')))
    and (w.kind in ('movie', 'series') or not exists (
      select 1 from library ml where ml.kind = 'music' and ml.id::text not in (select jsonb_array_elements_text(${p}::jsonb->'libraries'))))))
  and (coalesce(jsonb_typeof(${p}::jsonb->'blockedTags'), 'null') = 'null' or not exists (
    select 1 from unnest(w.tags) t where lower(t) in (select jsonb_array_elements_text(${p}::jsonb->'blockedTags'))))
  and (coalesce(jsonb_typeof(${p}::jsonb->'allowedTags'), 'null') = 'null' or exists (
    select 1 from unnest(w.tags) t where lower(t) in (select jsonb_array_elements_text(${p}::jsonb->'allowedTags'))))))`;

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
    '/api/health', '/api/me', '/api/profiles', '/api/ratings', '/api/devices', '/api/me/logins', '/api/me/views', '/api/push/key', '/api/img', '/api/libraries', '/api/libraries/:id',
    '/api/library', '/api/library/index', '/api/library/search', '/api/library/page', '/api/library/ids',
    '/api/works/:id', '/api/works/:id/streams', '/api/works/:id/watch-state', '/api/works/:id/rating',
    '/api/files/:id/streams', '/api/files/:id/keyframes',
    '/api/playback/sessions', '/api/playback/sessions/:id', '/api/video/files/:id/stream',
    // Muse's own player: what to play and its subtitles apply the scope themselves (playTarget, playableFile); the play
    // links are checked by work id in the guard; the play target is the caller's own setting.
    '/api/video/play/:id', '/api/video/files/:id/subtitles', '/api/video/files/:id/subtitles/:track', '/api/works/:id/play', '/api/me/play-target',
  ],
  POST: [
    '/api/me/password', '/api/me/api-key', '/api/profiles', '/api/profiles/:id/switch', '/api/library/lookup', '/api/playback/decision', '/api/video/files/:id/stream-url',
    '/api/playback/sessions', '/api/playback/sessions/:id/progress', '/api/playback/sessions/:id/pause',
    '/api/playback/sessions/:id/stop', '/api/playback/sessions/:id/heartbeat',
  ],
  PUT: ['/api/me/views', '/api/me/play-target', '/api/works/:id/watched', '/api/works/:id/rating'],
  PATCH: ['/api/profiles/:id', '/api/devices/:id'],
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
