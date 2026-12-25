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
 * board's own guidance. Where a board has an advisory rating and a restricted one for the same age (Australia's M
 * and MA 15+), the advisory one is ranked just below, so a limit of M does not let MA 15+ through.
 */
export const RATING_SYSTEMS: Record<string, { name: string; ratings: [string, number][] }> = {
  AU: { name: 'Australia', ratings: [['G', 0], ['PG', 8], ['M', 14.5], ['MA 15+', 15], ['MA15+', 15], ['R 18+', 18], ['R18+', 18], ['X 18+', 19], ['X18+', 19]] },
  BR: { name: 'Brazil', ratings: [['L', 0], ['10', 10], ['12', 12], ['14', 14], ['16', 16], ['18', 18]] },
  CA: { name: 'Canada', ratings: [['G', 0], ['C', 0], ['C8', 8], ['PG', 8], ['14A', 14], ['14+', 14], ['18A', 17.5], ['18+', 18], ['R', 18], ['A', 19]] },
  DE: { name: 'Germany', ratings: [['0', 0], ['6', 6], ['12', 12], ['16', 16], ['18', 18]] },
  ES: { name: 'Spain', ratings: [['A', 0], ['APTA', 0], ['TP', 0], ['7', 7], ['12', 12], ['16', 16], ['18', 18], ['X', 19]] },
  FR: { name: 'France', ratings: [['U', 0], ['TP', 0], ['10', 10], ['12', 12], ['16', 16], ['18', 18]] },
  GB: { name: 'United Kingdom', ratings: [['U', 0], ['PG', 8], ['12A', 12], ['12', 12], ['15', 15], ['18', 18], ['R18', 19]] },
  IE: { name: 'Ireland', ratings: [['G', 0], ['PG', 8], ['12A', 12], ['12', 12], ['15A', 15], ['15', 15], ['16', 16], ['18', 18]] },
  IT: { name: 'Italy', ratings: [['T', 0], ['6+', 6], ['VM14', 14], ['14+', 14], ['VM18', 18], ['18+', 18]] },
  NL: { name: 'Netherlands', ratings: [['AL', 0], ['6', 6], ['9', 9], ['12', 12], ['14', 14], ['16', 16], ['18', 18]] },
  NZ: { name: 'New Zealand', ratings: [['G', 0], ['PG', 8], ['13', 13], ['R13', 13], ['15', 15], ['R15', 15], ['M', 15.5], ['16', 16], ['R16', 16], ['18', 18], ['R18', 18]] },
  SE: { name: 'Sweden', ratings: [['Btl', 0], ['7', 7], ['11', 11], ['15', 15]] },
};

/** A limit in another country's system: its country and the age it stands for. Undefined for a US limit or one that is not known. */
function foreign(cap: string | null | undefined): { country: string; age: number } | undefined {
  // Without regard to case: some callers upper-case a limit before comparing ("SE:BTL").
  const m = /^([A-Za-z]{2}):(.+)$/.exec(cap ?? '');
  const country = m?.[1]!.toUpperCase();
  const age = m && RATING_SYSTEMS[country!]?.ratings.find(([r]) => r.toLowerCase() === m[2]!.toLowerCase())?.[1];
  return m && age !== undefined && age !== null ? { country: country!, age } : undefined;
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
/** The rating part of a scope. For a limit in another country's system `ratings` are that country's, `country` names it, `known` is every rating that country has, and `fallback` holds the US ratings of the same ages, used for a title that country has not rated. With `unrated`, films and shows with no rating show (otherwise they are hidden). */
type RatingScope = { ratings: string[]; country?: string; known?: string[]; fallback?: string[]; unrated?: boolean };
/**
 * What a person may see, or null for everything.
 * `ratings` and the fields beside it: their rating limit (music has no ratings), or `ratings: null` for none.
 * `account`: for a managed profile, its account's rating limit; a title must pass both.
 * `libraries`: the ids of the libraries they may see (a title in no library is hidden), or null for all.
 * `blockedTags` / `allowedTags`: a title with a blocked tag is hidden; with allowed tags, only titles carrying one show.
 */
export type Scope = (Omit<RatingScope, 'ratings'> & {
  ratings: string[] | null; libraries: string[] | null;
  account?: RatingScope; blockedTags?: string[]; allowedTags?: string[];
}) | null;

export type Viewer = Pick<User, 'roles' | 'ratingCap' | 'libraryIds' | 'parental' | 'accountParental'>;

/** Matches no title: tags are stored and compared in lower case, so no title carries it. */
const NO_TAG = 'NOTHING-IS-ALLOWED';

/** A managed profile carries its account's settings too: blocked tags add up, allowed tags and unrated titles need both. */
function parentalOf(user: Viewer): Parental {
  const [own, acct] = [user.parental ?? {}, user.accountParental];
  if (!acct) return own;
  const both = !!own.allowedTags?.length && !!acct.allowedTags?.length;
  const allowed = both ? own.allowedTags!.filter((t) => acct.allowedTags!.includes(t)) : own.allowedTags?.length ? own.allowedTags : acct.allowedTags;
  return {
    // Unrated titles show only if the account lets them through too, when the account has a rating limit of its own.
    allowUnrated: !!own.allowUnrated && (!acct.cap || !!acct.allowUnrated),
    blockedTags: [...new Set([...(own.blockedTags ?? []), ...(acct.blockedTags ?? [])])],
    // Both lists set and nothing in common: nothing is allowed, which an empty list would not say.
    allowedTags: both && !allowed!.length ? [NO_TAG] : allowed,
  };
}

function ratingScopeOf(cap: string | null | undefined, unrated: boolean): RatingScope | null {
  const f = foreign(cap);
  const system = f && RATING_SYSTEMS[f.country]!.ratings;
  const ratings = system ? system.filter(([, age]) => age <= f.age).map(([r]) => r) : allowedRatings(cap);
  if (!ratings) return null;
  return { ratings, ...(system ? { country: f.country, known: system.map(([r]) => r), fallback: allowedRatings(cap)! } : {}), ...(unrated ? { unrated: true } : {}) };
}

/** No user means setup mode (no accounts yet) or an internal caller: everything. Admins always see everything. */
export function scopeFor(user: Viewer | undefined | null): Scope {
  if (!user || user.roles.includes('admin')) return null;
  const libraries = user.libraryIds ?? null;
  const p = parentalOf(user);
  const own = ratingScopeOf(user.ratingCap, !!p.allowUnrated);
  // A profile's limit may be in another system than its account's ("GB:12" under "PG-13"): the title must pass both.
  const account = ratingScopeOf(user.accountParental?.cap, !!p.allowUnrated);
  const blockedTags = p.blockedTags?.length ? p.blockedTags : undefined;
  const allowedTags = p.allowedTags?.length ? p.allowedTags : undefined;
  if (!own && !account && !libraries && !blockedTags && !allowedTags) return null;
  return {
    ...(own ?? { ratings: null }), libraries,
    ...(account ? { account } : {}), ...(blockedTags ? { blockedTags } : {}), ...(allowedTags ? { allowedTags } : {}),
  };
}

/** A scope that only limits ratings (newsletters and other callers with a cap but no person). */
export const ratingScope = (cap: string | null | undefined): Scope => {
  const ratings = allowedRatings(cap);
  return ratings ? { ratings, libraries: null } : null;
};

/** True when the person is limited to chosen libraries or by tags: the guard then refuses every route not listed in RESTRICTED_ROUTES. */
// Tags count too: only the listed routes are known to apply them (the rest filter by rating limit alone, or not at all).
export const isLibraryRestricted = (user: Viewer | undefined | null) => { const s = scopeFor(user); return !!(s?.libraries || s?.blockedTags || s?.allowedTags); };

/**
 * SQL predicate over `work w`: true when the scope in parameter `p` (a Scope, sent as JSON; null = everything) lets
 * the person see the title. Anything that is not a well-formed list is treated as "no limit" only for a null scope;
 * a scope object always applies both of its parts. Music is all or nothing (see canUseMusic): an artist's totals span
 * its albums wherever they are stored, so music shows only to someone who may see every music library.
 */
/** The rating part of the predicate, over the rating scope in the jsonb expression `q` (SQL null or no `ratings` = no limit). */
const ratedWithin = (q: string) => `(coalesce(jsonb_typeof(${q}->'ratings'), 'null') = 'null' or w.kind not in ('movie', 'series') or (
    select case
        -- Rated in the person's own country, with a rating that country's system has: that rating decides.
        when c.own is not null then c.own in (select jsonb_array_elements_text(${q}->'ratings'))
        -- Otherwise its US rating, against the US ratings of the same ages (the limit itself when it is a US one).
        when c.us is not null and c.us <> 'NR' then c.us in (select jsonb_array_elements_text(coalesce(${q}->'fallback', ${q}->'ratings')))
        -- No rating at all: hidden, unless the person's settings let unrated titles through.
        else coalesce((${q}->>'unrated')::boolean, false) end
      from (select (select o.cert from (select tmdb_certification(t.payload, ${q}->>'country') as cert) o
                     where ${q}->>'country' is not null and o.cert in (select jsonb_array_elements_text(${q}->'known'))) as own,
                   coalesce(tmdb_certification(t.payload), nullif(w.metadata->>'certification', '')) as us
              from (select (select s.payload from external_id e join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
                             where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1) as payload) t) c))`;

export const withinScope = (p: string) => `(${p}::jsonb is null or (
  ${ratedWithin(`${p}::jsonb`)}
  and ${ratedWithin(`(${p}::jsonb->'account')`)}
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
  const scope = scopeFor(user);
  // "Only titles tagged…" cannot be checked on the music routes, so it closes them. A blocked tag does not reach music.
  if (scope?.allowedTags) return false;
  const libraries = scope?.libraries;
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
    '/api/health', '/api/me', '/api/profiles', '/api/ratings', '/api/devices', '/api/me/logins', '/api/me/views', '/api/me/home', '/api/push/key', '/api/img', '/api/libraries', '/api/libraries/:id', '/api/settings/home',
    '/api/library', '/api/library/index', '/api/library/search', '/api/library/page', '/api/library/ids',
    '/api/works/:id', '/api/works/:id/streams', '/api/works/:id/watch-state', '/api/works/:id/rating',
    '/api/files/:id/streams', '/api/files/:id/keyframes',
    '/api/playback/sessions', '/api/playback/sessions/:id', '/api/video/files/:id/stream',
    // Muse's own player: what to play and its subtitles apply the scope themselves (playTarget, playableFile); the play
    // links are checked by work id in the guard; the play target is the caller's own setting.
    '/api/video/play/:id', '/api/video/files/:id/subtitles', '/api/video/files/:id/subtitles/:track', '/api/works/:id/play', '/api/me/play-target', '/api/me/playback-preferences',
    // Scrub previews and markers of a file: both go through playableFile (trickplay.ts, markers.ts).
    '/api/video/files/:id/trickplay', '/api/video/files/:id/trickplay/:n.jpg', '/api/video/files/:id/markers',
    '/api/video/transcodes/:id/:name', // a converted stream: the caller's own, and its file is checked on every request (transcode.ts)
    // The Playback API for TV and mobile apps (client-api.ts): every title in every answer goes through withinScope.
    '/api/playback/home', '/api/playback/continue', '/api/playback/next-up', '/api/playback/libraries', '/api/playback/libraries/:id/titles', '/api/playback/search',
    '/api/playback/titles/:id', '/api/playback/titles/:id/seasons/:season', '/api/playback/episodes/:id',
    // Downloads kept on a device (downloads.ts): the caller's own, each read through playableFile on every request.
    // The event stream (client-events.ts) names a title only after the same check, made as each event is sent.
    '/api/playback/downloads', '/api/playback/downloads/:id', '/api/playback/downloads/:id/file', '/api/playback/downloads/:id/conversion/:transcodeId/:name', '/api/playback/events',
    // Collections and playlists read every title through `members` (native-collections.ts), which applies the scope.
    '/api/collections', '/api/collections/:id', '/api/works/:id/collections', '/api/playlists', '/api/playlists/:id',
  ],
  POST: [
    '/api/me/password', '/api/me/api-key', '/api/profiles', '/api/profiles/:id/switch', '/api/devices/sign-in/check', '/api/devices/sign-in/approve', '/api/devices/sign-in/refuse', '/api/library/lookup', '/api/playback/decision', '/api/playback/plan', '/api/video/files/:id/stream-url', '/api/video/cast', '/api/video/transcodes',
    '/api/playback/sessions', '/api/playback/sessions/:id/progress', '/api/playback/sessions/:id/pause',
    '/api/playback/sessions/:id/stop', '/api/playback/sessions/:id/heartbeat',
    '/api/playlists', '/api/playlists/:id/items', // their own playlists; a title they may not see cannot be added
    '/api/playback/downloads', '/api/playback/downloads/:id/renew', '/api/playback/downloads/:id/conversion', // a title they may not see answers 404 (playTarget, playableFile)
  ],
  PUT: ['/api/playlists/:id/items', '/api/me/views', '/api/me/home', '/api/me/play-target', '/api/works/:id/watched', '/api/works/:id/rating', '/api/works/:id/playback-choice'],
  PATCH: ['/api/playlists/:id', '/api/profiles/:id', '/api/devices/:id', '/api/me/playback-preferences'],
  DELETE: ['/api/me/api-key', '/api/me/home', '/api/playlists/:id', '/api/profiles/:id', '/api/devices/:id', '/api/library/:id', '/api/video/transcodes/:id', '/api/playback/downloads/:id'], // removing a title needs the `delete` role (guard) and the title in scope (handler)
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

// ---------- Routes closed to anyone with any limit ----------
// A rating limit alone does not put a person on the list above (they still request, vote and browse discovery), so
// each route they reach must apply the limit itself. These do not: they answer from the whole library. Closed to
// everyone with a limit until they do. `/api/issues`, `/api/history` and movie night apply the limits in their handlers.
const UNSCOPED_ROUTES: Record<string, readonly string[]> = {
  GET: [
    '/api/franchises', '/api/household/dropping-today', '/api/tv/season-pack-candidates', '/api/tags',
    '/api/now-playing', '/api/stats', '/api/stats/wrapped', '/api/stats/music', // other people's plays, and whole-library counts
    '/api/quality/targets', // counts titles per target over the whole library
    '/api/smart-collections', '/api/smart-collections/:id/items', // the rules name titles; /api/collections is the scoped way in
  ],
  POST: ['/api/franchises/:collectionId/request-missing'],
};
/** False for a route that takes no account of a person's limits: nobody with a limit may call it. */
export const limitedMayCall = (method: string, route: string): boolean => !UNSCOPED_ROUTES[method === 'HEAD' ? 'GET' : method]?.includes(route);

/**
 * Whether a person's limits close this route to them (`route` is the Fastify template). The guard refuses by it, and
 * the menus leave out by it, so the two cannot disagree.
 */
export async function closedByLimits(db: Db, user: Viewer | undefined | null, method: string, route: string): Promise<boolean> {
  if (isLibraryRestricted(user)) {
    const verdict = restrictedMayCall(method, route);
    if (verdict === 'deny' || (verdict === 'music' && !(await canUseMusic(db, user)))) return true;
  }
  // Anyone with any limit (a rating limit alone included) is kept off the routes that apply none.
  return !!scopeFor(user) && !limitedMayCall(method, route);
}

/** The web app's pages that a limit can close, each with the route it cannot do without. */
export const PAGE_ROUTES: Record<string, string> = {
  '/music': '/api/music/lists', '/watchlist': '/api/watchlist', '/movie-night': '/api/movie-night/sessions', '/lists': '/api/lists', '/requests': '/api/requests',
  '/calendar': '/api/calendar', '/stats': '/api/stats', '/history': '/api/history', '/downloads': '/api/downloads/overview',
};
export async function closedPages(db: Db, user: Viewer | undefined | null): Promise<string[]> {
  const closed: string[] = [];
  if (user) for (const [page, route] of Object.entries(PAGE_ROUTES)) if (await closedByLimits(db, user, 'GET', route)) closed.push(page);
  return closed;
}

/** Routes the guard checks by id before the handler runs, whoever wrote the handler. */
export const idCheckFor = (route: string): 'work' | 'file' | null =>
  /^\/api\/works\/:id(\/|$)/.test(route) ? 'work' : /^\/api\/files\/:id(\/|$)/.test(route) ? 'file' : null;

/**
 * SQL: work `w` is in a library that is shown on Home, or in search (Settings → Libraries, the options of each library).
 * This is a preference, not a permission: the title is still in its library and opens as usual. `withinScope` decides who may see it.
 * An album or track with no folder of its own goes by its artist's.
 */
export const shownOn = (place: 'home' | 'search') => `not exists (select 1 from root_folder srf join library sl on sl.id = srf.library_id
  where sl.options->>'${place === 'home' ? 'showOnHome' : 'showInSearch'}' = 'false' and srf.id = coalesce(w.root_folder_id,
    (select sp.root_folder_id from work sp where sp.id = case when w.metadata->>'parentWorkId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then (w.metadata->>'parentWorkId')::uuid end)))`;
