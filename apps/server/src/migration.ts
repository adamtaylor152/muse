// Moving in from Plex, Jellyfin or Emby: one guided pass over a server that is already connected, bringing its
// libraries and folders, its people and which libraries each may see, what they watched and rated, its collections and their playlists into Muse.
//
// Three promises hold for every part:
//   - It is a dry run first. `plan` and `run` are the same code; `run` is the only one that writes.
//   - It is safe to run twice. Each thing is found again by what it is (a folder's path, a person's account on the
//     server, the server's own id for a collection or playlist), and a second run only adds what is still missing.
//   - It only reads the other server. Every call below is a read: nothing is created,
//     changed or removed there. (A Jellyfin or Emby server connected with a username and password is signed in to
//     once per pass, as it is for every sync.)
import { HttpError, plexShares, type JellyfinServer, type PlexServer } from '@muse/mediaserver';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { authEvents, can, importJellyfinPeople, importPlexPeople, setLibraryAccess, SIGN_IN_DEFAULTS } from './auth.ts';
import { enqueue, getSetting, logActivity, type Db } from './jobs.ts';
import { normalizeRootPath } from './paths.ts';
import { getRetentionConfig } from './retention.ts';
import { connect, fromServerPath, withPlex, type ServerRow } from './routes-mediaserver.ts';
import { accountToken, userPlexToken } from './identity.ts';
import { probeLocalDirectory } from './storage-audit.ts';
import { invalidateServerToken, serverToken } from './watched.ts';

type Fetch = typeof fetch;
type Deps = { db: pg.Pool; fetch?: Fetch; watchRoots?: () => void };

export const PARTS = ['libraries', 'people', 'access', 'watched', 'ratings', 'collections', 'playlists'] as const;
export type PartKey = typeof PARTS[number];
/** One thing the migration looked at: `add` and `update` change Muse, `keep` is already as it should be, `skip` is left out and says why, `note` explains. */
export type Line = { action: 'add' | 'update' | 'keep' | 'skip' | 'note'; text: string };
export type Part = { key: PartKey; title: string; lines: Line[]; /** How many lines change Muse. */ changes: number; error?: string };
export type Report = { server: { id: string; kind: string; name: string }; ran: boolean; parts: Part[] };

const TITLES: Record<PartKey, string> = {
  libraries: 'Libraries and folders', people: 'People', access: 'Library access', watched: 'Watched and resume points', ratings: 'Ratings and favourites', collections: 'Collections', playlists: 'Playlists',
};
const KIND_NAME: Record<string, string> = { plex: 'Plex', jellyfin: 'Jellyfin', emby: 'Emby' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const LIB_KIND: Record<string, 'movie' | 'series' | 'music'> = { movie: 'movie', show: 'series', artist: 'music', movies: 'movie', tvshows: 'series', music: 'music' };
const KIND_WORD = { movie: 'films', series: 'shows', music: 'music' } as const;

type Ctx = Deps & { row: ServerRow; apply: boolean; userId: string | null; /** One client for the whole pass (Jellyfin, Emby). */ jf: JellyfinServer; /** Library access is part of this pass too. */ withAccess: boolean };

/**
 * A call to the Plex server. A run follows the server to a new address and saves it, as every sync does (withPlex);
 * a dry run does not, because saving the address is a write.
 */
const plex = <T>({ db, fetch: f, row, apply }: Ctx, fn: (p: PlexServer) => Promise<T>) => (apply ? withPlex(db, row, f, fn) : fn(connect(row, f) as PlexServer));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The server's libraries, each as a Muse library of the same name holding the same folders (as Muse sees them). */
async function libraries(ctx: Ctx): Promise<Line[]> {
  const { db, row, apply, watchRoots } = ctx;
  const found = row.kind === 'plex'
    ? (await plex(ctx, (p) => p.sections())).map((s) => ({ name: s.title, type: s.type, locations: s.locations }))
    : (await ctx.jf.libraries()).map((l) => ({ name: l.name, type: (l.collectionType ?? '').toLowerCase(), locations: l.locations }));
  const lines: Line[] = [];
  // What this pass has already decided to add, so a dry run says the same as the run when the server lists a name or a folder twice.
  const planned = new Map<string, string>();
  const seen = new Set<string>();
  for (const lib of found) {
    const kind = LIB_KIND[lib.type];
    if (!kind) { lines.push({ action: 'skip', text: `${lib.name}: Muse 360 has no library of this kind, so it is left out.` }); continue; }
    // A library's name is its own, whatever it holds: one of the same name is the same library only if it is the same kind.
    const { rows: [have] } = await db.query<{ id: string; kind: string }>(`select id, kind from library where lower(name) = lower($1)`, [lib.name]);
    const taken = have?.kind ?? planned.get(lib.name.toLowerCase());
    if (taken && taken !== kind) {
      lines.push({ action: 'skip', text: `${lib.name}: Muse 360 already has a library with this name that holds ${KIND_WORD[taken as keyof typeof KIND_WORD] ?? taken}. Rename one of the two, then check again.` });
      continue;
    }
    const toAdd: string[] = [];
    for (const location of lib.locations) {
      const path = normalizeRootPath(fromServerPath(location, row.settings.folders));
      if (seen.has(path)) continue;
      seen.add(path);
      const { rows: [root] } = await db.query<{ library: string }>(`select l.name as library from root_folder r join library l on l.id = r.library_id where r.path = $1`, [path]);
      // The top of the disk is never a library folder: scanning it would read everything on the machine.
      if (path === '/' || /^[A-Za-z]:[\\/]?$/.test(path)) lines.push({ action: 'skip', text: `${lib.name}: its folder is the whole disk (${path}), which Muse 360 does not add as a library folder.` });
      else if (root) lines.push({ action: 'keep', text: `${lib.name}: ${path} is already a Muse 360 folder, in the library ${root.library}.` });
      else if ((await probeLocalDirectory(path)).readable) { toAdd.push(path); lines.push({ action: 'add', text: `${lib.name}: the folder ${path} is added${taken ? '' : `, in a new library for ${KIND_WORD[kind]} named ${lib.name}`}.` }); }
      else lines.push({ action: 'skip', text: `${lib.name}: Muse 360 cannot read ${path}. If the server sees this folder under another path, add a folder mapping for it under Plex and Jellyfin, then check again.` });
    }
    if (!lib.locations.length) lines.push({ action: 'skip', text: `${lib.name}: the server lists no folders for it.` });
    if (toAdd.length) planned.set(lib.name.toLowerCase(), kind);
    if (!apply || !toAdd.length) continue;
    const libraryId = have?.id ?? (await db.query<{ id: string }>(`insert into library (name, kind) values ($1, $2) returning id`, [lib.name, kind])).rows[0]!.id;
    for (const path of toAdd) {
      const { rows: [r] } = await db.query<{ id: string }>(
        `insert into root_folder (path, kind, library_id) values ($1, $2, $3) on conflict (path) do nothing returning id`, [path, kind, libraryId]);
      if (r) await enqueue(db, 'scan-root', { rootId: r.id }, { dedupeKey: `scan-root:${r.id}` });
    }
    watchRoots?.();
  }
  return lines;
}

/** Everyone with an account on the server, as a Muse person linked to it (the importers in auth.ts). */
async function people({ db, fetch: f, row, apply, jf, withAccess }: Ctx): Promise<Line[]> {
  // Someone new starts with no library when theirs are set next, so a failure in between leaves them with too few, never
  // too many. Where an admin chose what new accounts start with, that choice stands.
  const free = ((await getSetting<{ libraryIds?: unknown }>(db, SIGN_IN_DEFAULTS))?.libraryIds ?? null) === null;
  const match = withAccess && free;
  const done = row.kind === 'plex' ? await importPlexPeople(db, f ?? fetch, !apply, match) : await importJellyfinPeople(db, f ?? fetch, { dryRun: !apply, serverId: row.id, client: jf });
  if (!done) return [{ action: 'skip', text: 'Sign in to Plex under Plex and Jellyfin first: Muse 360 reads who the server is shared with from the owner’s Plex account.' }];
  if (apply && free) await markAccess(db, Object.fromEntries(done.people.filter((p) => p.id && (row.kind === 'plex' ? match : p.limited)).map((p) => [p.id!, WAITING])));
  const on = KIND_NAME[row.kind];
  return done.people.map((p): Line => p.action === 'add' ? { action: 'add', text: `${p.name}: a new person in Muse 360, linked to their ${on} account. ${p.limited
    ? `${on} limited which libraries they saw, so they start with none here${match ? ' until library access, below, sets the same ones' : ': choose theirs under People'}.`
    : `They may request titles and report problems. ${match ? 'Library access, below, says which libraries they see.' : 'They start with the libraries set for new accounts, or every one if none are: change that under People.'}`}${p.limits
    ? ` ${on}’s limits by tag, or its hiding of unrated titles under a rating limit, come with them.` : ''}` }
    : p.action === 'clash' ? { action: 'skip', text: `${p.name}: Muse 360 already has an account with this name that is not linked to ${on}. Nothing was changed, because a name alone does not show it is the same person: link it under People, then run this again to bring their watched titles and playlists.` }
    : p.action === 'link' ? { action: 'update', text: `${p.name}: already in Muse 360, now linked to their ${on} account.` }
      : { action: 'keep', text: `${p.name}: already in Muse 360 and linked.` });
}

// Who has had their library access set by moving in (the server it was set from), and who a run has just added with no
// library and is to set next. Everyone else who is limited was limited by an admin.
const ACCESS = 'migration.access', WAITING = 'waiting';
const markAccess = async (db: Db, marks: Record<string, string>) => {
  if (Object.keys(marks).length) await db.query(`insert into setting (key, value) values ($1, $2) on conflict (key) do update set value = setting.value || excluded.value`, [ACCESS, JSON.stringify(marks)]);
};

/**
 * Which libraries each linked person may see, as on the other server. It is only ever set for someone a run has just
 * added, or who still sees every library, and only once: whatever an admin chose stays, "no libraries" included. A Muse
 * library is theirs only when every folder in it belongs to a library of the same kind that is shared with them, and to
 * none that is not. When that cannot be worked out, nothing is changed and the report says so.
 */
async function access(ctx: Ctx): Promise<Line[]> {
  const { db, fetch: f, row, apply, jf } = ctx;
  const on = KIND_NAME[row.kind];
  type Lib = { name: string; kind?: string; folders: string[] };
  const here = (name: string, type: string | undefined, locations: string[]): Lib =>
    ({ name, kind: LIB_KIND[(type ?? '').toLowerCase()], folders: locations.map((l) => normalizeRootPath(fromServerPath(l, row.settings.folders))) });
  // For each account on the server: its libraries, all of them, or why that is not known.
  const shares = new Map<string, Set<Lib> | 'all' | { unknown: string }>();
  let libs: Lib[];
  if (row.kind === 'plex') {
    const token = await accountToken(db);
    if (!token || !row.settings.machineId) return [{ action: 'skip', text: 'Sign in to Plex under Plex and Jellyfin first: Muse 360 reads who the server is shared with from the owner’s Plex account.' }];
    const sections = (await plex(ctx, (p) => p.sections())).map((s) => ({ key: s.key, lib: here(s.title, s.type, s.locations) }));
    libs = sections.map((s) => s.lib);
    // An invitation that was not accepted shares nothing yet.
    for (const s of (await plexShares(token, row.settings.machineId, { fetch: f })).filter((x) => !x.pending)) {
      const before = shares.get(String(s.userId));
      shares.set(String(s.userId), new Set([...(before instanceof Set ? before : []), ...sections.filter((x) => s.libraryKeys.includes(x.key)).map((x) => x.lib)]));
    }
    for (const [id, s] of shares) if (s instanceof Set && s.size === libs.length) shares.set(id, 'all');
  } else {
    const same = (id: string) => id.replaceAll('-', '').toLowerCase(); // ids come with and without dashes
    const listed = (await jf.libraries()).map((l) => ({ ids: [l.id, l.guid].filter((x): x is string => !!x).map(same), lib: here(l.name, l.collectionType, l.locations) }));
    libs = listed.map((l) => l.lib);
    for (const u of await jf.users()) {
      const may = new Set((u.enabledFolders ?? []).map(same));
      const open = listed.filter((l) => l.ids.some((x) => may.has(x))).map((l) => l.lib);
      shares.set(u.id, u.excludesFolders ? { unknown: `${on} keeps some folders inside its libraries from them, which Muse 360 cannot copy` }
        : u.isAdmin || u.enableAllFolders !== false ? 'all'
          : may.size && !open.length ? { unknown: `${on} limits them to libraries it does not list` } : new Set(open));
    }
  }
  // While it starts up a server can answer with no libraries at all, and then nothing it says about them means anything.
  if (!libs.length) return [{ action: 'skip', text: `${row.name} lists no libraries right now, so nobody’s access is changed.` }];
  const { rows: libraries } = await db.query<{ id: string; name: string; kind: string; paths: string[] }>(
    `select l.id, l.name, l.kind, array_agg(r.path) as paths from library l left join root_folder r on r.library_id = l.id group by l.id order by l.name`); // one with no folder yet matches nothing
  const column = row.kind === 'plex' ? 'plex_id' : 'jellyfin_id';
  const { rows: people } = await db.query<{ id: string; username: string; account: string; mode: string; n: number }>(
    `select id, username, ${column} as account, library_access as mode, (select count(*) from user_library l where l.user_id = app_user.id)::int as n
       from app_user where ${column} is not null and not 'admin' = any (roles) order by username`);
  const lines: Line[] = [];
  if (!apply) lines.push({ action: 'note', text: 'People and libraries this run adds are not counted here yet.' });
  if (row.kind === 'plex' && people.length) lines.push({ action: 'note', text: 'If a Plex share is also narrowed by label, that does not come over: set it by tag under People.' });
  const marks = (await getSetting<Record<string, string>>(db, ACCESS)) ?? {};
  for (const u of people) {
    const mark = marks[u.id];
    const waiting = mark === WAITING;
    const now = u.mode === 'all' ? 'They see every library here' : waiting ? 'They see none here yet: choose theirs under People' : 'They see the libraries chosen for them here';
    const share = shares.get(u.account);
    if (mark && !waiting) { lines.push({ action: 'keep', text: `${u.username}: set by moving in before. It is left as it is.` }); continue; }
    if (u.mode !== 'all' && !waiting) { lines.push({ action: 'keep', text: u.n ? `${u.username}: what they see was chosen in Muse 360. It is left as it is.` : `${u.username}: sees no library in Muse 360, and that is left as it is, as it may have been chosen. Set theirs under People.` }); continue; }
    if (!share) { lines.push({ action: 'skip', text: `${u.username}: ${row.name} lists nothing shared with them, so nothing is changed. ${now}.` }); continue; }
    if (typeof share === 'object' && 'unknown' in share) { lines.push({ action: 'skip', text: `${u.username}: ${share.unknown}. ${now}.` }); continue; }
    if (share === 'all' && u.mode === 'all') { lines.push({ action: 'keep', text: `${u.username}: sees every library, as on ${row.name}.` }); continue; }
    const theirs = share === 'all' ? libs : [...share];
    const others = libs.filter((l) => !theirs.includes(l));
    const may = libraries.filter((l) => l.paths.every((p) => theirs.some((x) => x.kind === l.kind && x.folders.includes(p)) && !others.some((x) => x.folders.includes(p))));
    const part = libraries.filter((l) => !may.includes(l) && l.paths.some((p) => theirs.some((x) => x.folders.includes(p))));
    const names = theirs.map((l) => l.name).join(', ');
    const missing = theirs.filter((x) => !x.folders.some((p) => may.some((l) => l.paths.includes(p))));
    const left = part.length ? ` ${part.map((l) => l.name).join(', ')} ${part.length === 1 ? 'is' : 'are'} left out, as ${part.length === 1 ? 'it also holds' : 'they also hold'} what is not shared with them.` : '';
    // Nothing of theirs is here, most likely for want of a folder mapping: that can be put right, so it is not settled now.
    if (theirs.length && !may.length) { lines.push({ action: 'skip', text: `${u.username}: ${row.name} shares ${names} with them, but no library here matches.${left} ${now}${apply ? '' : ', until this run adds one that does: then they see only that'}.` }); continue; }
    // Every library there is every library here only when Muse has none from anywhere else.
    const every = share === 'all' && may.length === libraries.length;
    lines.push({ action: 'update', text: every ? `${u.username}: sees every library, as on ${row.name}.`
      : theirs.length ? `${u.username}: ${row.name} shares ${names} with them. Here they see only ${may.map((l) => l.name).join(', ')}${waiting ? '' : ', instead of every library'}.${left}${
        missing.length ? ` Nothing here matches ${missing.map((l) => l.name).join(', ')}: add ${missing.length === 1 ? 'it' : 'them'} for this person under People.` : ''}`
        : `${u.username}: ${row.name} shares no library with them, so they see none here${waiting ? '' : ', instead of every one'}.` });
    if (!apply) continue;
    const c = await db.connect();
    try {
      await c.query('begin');
      // An admin may have changed it while the server was being read.
      await c.query(`select 1 from app_user where id = $1 for update`, [u.id]);
      const { rows: [still] } = await c.query<{ mode: string; n: number; mark: string | null }>(
        `select library_access as mode, (select count(*) from user_library l where l.user_id = u.id)::int as n, (select value->>$1 from setting where key = $2) as mark from app_user u where id = $1::uuid`, [u.id, ACCESS]);
      if (still?.mode !== u.mode || (waiting && (still.n || still.mark !== WAITING))) throw new Error('it was just changed in Muse 360');
      const saved = await setLibraryAccess(c, u.id, every ? 'all' : 'selected', may.map((l) => l.id));
      if (saved !== 'ok') throw new Error(saved);
      await markAccess(c, { [u.id]: row.id });
      await c.query('commit');
      authEvents.emit('user-revoked', u.id); // pages they have open ask again
    } catch (e) {
      await c.query('rollback');
      lines[lines.length - 1] = { action: 'skip', text: `${u.username}: their library access could not be set (${message(e)}). ${now}.` };
    } finally {
      c.release();
    }
  }
  if (!people.length) lines.push({ action: 'note', text: `Nobody in Muse 360 is linked to a ${on} account yet, apart from admins, who see every library.` });
  return lines;
}

/**
 * What everyone watched and where they stopped. Muse already reads this two ways (plays.ts, watched.ts): the server's
 * play history, for every account, and each person's own watched marks. Both are background jobs that pick up from
 * where they are, so running them again adds only what is missing.
 */
async function watched({ db, row, apply }: Ctx): Promise<Line[]> {
  const on = KIND_NAME[row.kind];
  const { rows: [h] } = await db.query<{ plays: number; accounts: number }>(`select count(*)::int as plays, count(distinct account)::int as accounts from play_history where server_id = $1`, [row.id]);
  const { rows: [l] } = await db.query<{ n: number }>(`select count(*)::int as n from app_user where ${row.kind === 'plex' ? 'plex_id' : 'jellyfin_id'} is not null`);
  if (apply) {
    await enqueue(db, 'import-plex-history', { serverId: row.id }, { dedupeKey: `import-plex-history:${row.id}` });
    await enqueue(db, 'sync-plex-watched', row.kind === 'plex' ? {} : { jellyfinOnly: true }, { dedupeKey: 'sync-plex-watched' });
  }
  return [
    { action: 'update', text: `${apply ? 'Reading' : 'Reads'} the whole play history from ${row.name} and ${apply ? 'adding' : 'adds'} the plays Muse 360 does not have. ${h!.plays ? `${plural(h!.plays, 'play')} from ${plural(h!.accounts, 'account')} are here already.` : 'None are here yet.'}${apply ? ' It runs in the background; see Tasks.' : ''}` },
    { action: 'update', text: `Each finished play marks the film or episode watched for the person linked to that ${on} account, and their latest unfinished one sets where they resume. ${plural(l!.n, 'person is', 'people are')} linked now${apply ? '' : ', before the people this run adds'}.` },
    ...(row.kind === 'plex' ? [{ action: 'note' as const, text: 'Titles someone marked watched on Plex without playing them come in once that person signs in to Muse 360 with Plex: Plex gives those marks only to the person themselves.' }] : []),
  ];
}

/** Names of the collections Muse itself keeps on the servers (rules, lists, "leaving soon"): those already show in Muse. */
async function ownCollectionNames(db: pg.Pool) {
  const { rows } = await db.query<{ name: string }>(
    `select name from smart_collection union all select title from list_subscription where coalesce((options->>'plexCollection')::boolean, false)`);
  return new Set([...rows.map((r) => r.name), (await getRetentionConfig(db)).collectionName].map((n) => n.toLowerCase()));
}

/** A collection or playlist holds up to this many (native-collections.ts); a longer one on the server is cut there. */
const MAX_ITEMS = 2000;

/**
 * The server's collections, each as a Muse collection of the same name holding the titles Muse has matched. One that
 * was brought in from this server before is left exactly as it is, so what was added, removed or reordered in Muse
 * since stays. One of the same name that was not (made by hand, or brought in from another server) gets the titles it
 * is missing, once.
 */
async function collections(ctx: Ctx): Promise<Line[]> {
  const { db, row, apply, userId, jf } = ctx;
  const list = row.kind === 'plex'
    ? await plex(ctx, async (p) => {
      const out: { key: string; title: string }[] = [];
      for (const s of (await p.sections()).filter((x) => x.type === 'movie' || x.type === 'show')) for (const c of await p.collections(s.key)) out.push({ key: c.ratingKey, title: c.title });
      return out;
    })
    : (await jf.collections()).map((c) => ({ key: c.ratingKey, title: c.title }));
  const own = await ownCollectionNames(db);
  const lines: Line[] = list.length ? [] : [{ action: 'note', text: `${row.name} has no collections.` }];
  for (const c of list) {
    const name = c.title.trim().slice(0, 120);
    if (!name) continue;
    if (own.has(name.toLowerCase())) { lines.push({ action: 'keep', text: `${name}: Muse 360 keeps this one on ${row.name} itself, so it is in Muse 360 already.` }); continue; }
    // One collection failing (the server will not list it, say) leaves the others their lines.
    try {
      const source = `${row.id}:${c.key}`;
      const { rows: [have] } = await db.query<{ id: string; mine: boolean; items: string[] }>(
        `select c.id, $1 = any (c.sources) as mine, coalesce(array_agg(i.work_id) filter (where i.work_id is not null), '{}') as items
           from collection c left join collection_item i on i.collection_id = c.id
          where $1 = any (c.sources) or lower(c.name) = lower($2) group by c.id order by ($1 = any (c.sources)) desc limit 1`, [source, name]);
      if (have?.mine) { lines.push({ action: 'keep', text: `${name}: brought in before (${plural(have.items.length, 'title')} now). It is left as it is.` }); continue; }
      const keys = (await (row.kind === 'plex' ? plex(ctx, (p) => p.collectionItems(c.key)) : jf.collectionItems(c.key))) ?? [];
      // In the server's order; a title Muse has not matched to its library is left out.
      const { rows: works } = await db.query<{ id: string }>(
        `select work_id as id from media_item where server_id = $1 and key = any ($2) and work_id is not null and type in ('movie', 'show')
          group by work_id order by min(array_position($2, key))`, [row.id, keys]);
      const missing = works.map((w) => w.id).filter((id) => !have?.items.includes(id)).slice(0, Math.max(0, MAX_ITEMS - (have?.items.length ?? 0)));
      const of = `${works.length} of its ${plural(keys.length, 'title')}`;
      if (!works.length) { lines.push({ action: 'skip', text: `${name}: none of its ${plural(keys.length, 'title is', 'titles are')} in Muse 360’s library yet.` }); continue; }
      lines.push(!have ? { action: 'add', text: `${name}: a new collection with ${of}.` }
        : missing.length ? { action: 'update', text: `${name}: already in Muse 360; ${plural(missing.length, 'title is', 'titles are')} added to it.` }
          : { action: 'keep', text: `${name}: already in Muse 360 with ${of}.` });
      if (!apply) continue;
      const c2 = await db.connect();
      try {
        await c2.query('begin');
        const id = have?.id ?? (await c2.query<{ id: string }>(`insert into collection (name, sources, created_by) values ($1, array[$2], $3) returning id`, [name, source, userId])).rows[0]!.id;
        if (have) await c2.query(`update collection set sources = array_append(sources, $2), updated_at = now() where id = $1 and not $2 = any (sources)`, [id, source]);
        // After what is there, in the server's order.
        await c2.query(
          `insert into collection_item (collection_id, work_id, position)
           select $1, t.id, coalesce((select max(position) from collection_item where collection_id = $1), 0) + t.n
             from unnest($2::uuid[]) with ordinality as t (id, n) on conflict do nothing`, [id, missing]);
        await c2.query('commit');
      } catch (e) {
        await c2.query('rollback');
        throw e;
      } finally {
        c2.release();
      }
    } catch (e) {
      lines.push({ action: 'skip', text: `${name}: could not be brought in (${message(e)}).` });
    }
  }
  return lines;
}

type Person = {
  id: string; username: string;
  /** Their video playlists on the server, and what one holds. */
  playlists: () => Promise<{ id: string; name: string }[]>;
  playlistKeys: (id: string) => Promise<string[]>;
  /** The films and shows they rated, as the server has it. Jellyfin and Emby have favourites instead, which count as 9, as in every sync. */
  rated: () => Promise<Map<string, number>>;
};

/**
 * Everyone linked to an account on this server, each read as that person sees it. Plex shows a person's playlists and
 * ratings only to themselves, so only those who have signed in to Muse with Plex can be read; `lines` says who was not.
 */
async function linked(ctx: Ctx, what: string): Promise<{ people: Person[]; lines: Line[] }> {
  const { db, fetch: f, row, apply, jf } = ctx;
  const on = KIND_NAME[row.kind];
  const lines: Line[] = apply ? [] : [{ action: 'note', text: `People this run adds are not listed here yet${row.kind === 'plex' ? '' : `; their ${what} come in when it runs`}.` }];
  if (row.kind !== 'plex') {
    const { rows } = await db.query<{ id: string; username: string; jellyfinId: string }>(`select id, username, jellyfin_id as "jellyfinId" from app_user where jellyfin_id is not null order by username`);
    return { lines, people: rows.map((u) => ({
      ...u,
      // ponytail: a person's first 200 playlists; page through when someone has more.
      playlists: async () => (await jf.items({ includeItemTypes: ['Playlist'], userId: u.jellyfinId })).items,
      playlistKeys: async (id) => ((await jf.playlistItems(id, u.jellyfinId)) ?? []).map((i) => i.itemId),
      rated: async () => {
        const out = new Map<string, number>();
        for (let start = 0; ;) {
          const page = await jf.items({ userId: u.jellyfinId, includeItemTypes: ['Movie', 'Series'], isFavorite: true, startIndex: start, limit: 500 });
          for (const i of page.items) if (i.isFavorite !== false) out.set(i.id, 9);
          start += page.items.length;
          if (!page.items.length || (page.total > 0 && start >= page.total)) return out;
        }
      },
    })) };
  }
  const { rows } = await db.query<{ id: string; username: string }>(`select id, username from app_user where plex_id is not null order by username`);
  const people: Person[] = [];
  const later: string[] = [];
  if (rows.length && !row.settings.machineId) return { people, lines: [...lines, { action: 'skip', text: `${row.name} was added by its address, so Plex cannot say who it is shared with. Connect it by signing in to Plex to bring in ${what}.` }] };
  // One read as the owner first: a server that moved is found again once, not once for each person.
  if (rows.length) await plex(ctx, (p) => p.sections());
  for (const u of rows) {
    // One person's sign-in failing leaves the others theirs.
    let own: string | undefined; let token: string | undefined;
    try {
      own = await userPlexToken(db, u.id);
      if (!own) { later.push(u.username); continue; }
      token = await serverToken(own, row.settings.machineId, f);
    } catch (e) {
      lines.push({ action: 'skip', text: `${u.username}: their Plex sign-in could not be used (${message(e)}). If it goes on, ask them to sign in to Muse 360 with Plex again.` });
      continue;
    }
    if (!token) { lines.push({ action: 'skip', text: `${u.username}: Plex does not say that ${row.name} is shared with them, so their ${what} are not read.` }); continue; }
    const theirs = async <T>(fn: (p: PlexServer) => Promise<T>) => {
      try {
        return await plex({ ...ctx, row: { ...row, settings: { ...row.settings, token } } }, fn);
      } catch (e) {
        if (e instanceof HttpError && e.status === 401) invalidateServerToken(own!, f); // checking again asks for a new one
        throw e;
      }
    };
    people.push({
      ...u,
      playlists: () => theirs(async (p) => (await p.videoPlaylists()).map((x) => ({ id: x.ratingKey, name: x.title }))),
      playlistKeys: (id) => theirs((p) => p.playlistItems(id)),
      rated: () => theirs(async (p) => {
        const out = new Map<string, number>();
        for (const sec of (await p.sections()).filter((x) => x.type === 'movie' || x.type === 'show')) {
          for await (const it of p.allItems(sec.key, { type: sec.type === 'movie' ? 'movie' : 'show', size: 1000 })) if (it.userRating) out.set(it.ratingKey, it.userRating);
        }
        return out;
      }),
    });
  }
  if (later.length) lines.push({ action: 'skip', text: `${later.join(', ')}: ${on} shows ${what} only to the person themselves. Ask them to sign in to Muse 360 with Plex once, then run this again.` });
  if (!rows.length) lines.push({ action: 'note', text: `Nobody in Muse 360 is linked to a ${on} account yet.` });
  else if (row.kind === 'plex') lines.push({ action: 'note', text: `Only people whose Muse 360 account is linked to Plex are here. If you own ${row.name} and are not, link Plex to your own account first.` });
  return { people, lines };
}

/** Jellyfin and Emby accounts look alike whichever server they are on; a Plex share was checked before anything was read. */
const elsewhere = (row: ServerRow) => (row.kind === 'plex' ? '' : ' They may be linked to an account on another server.');

/** What each person rated or marked as a favourite, for the films and shows they have not rated in Muse. */
async function ratings(ctx: Ctx): Promise<Line[]> {
  const { db, row, apply } = ctx;
  const what = row.kind === 'plex' ? 'ratings' : 'favourites';
  const { people, lines } = await linked(ctx, what);
  for (const u of people) {
    try {
      const all = await u.rated();
      // Stars are whole numbers. A decimal is a score a tool wrote into Plex, not what this person thinks (see applyPlexRatings).
      const rated = new Map([...all].filter(([, r]) => Number.isInteger(r) && r >= 1 && r <= 10));
      const scores = all.size - rated.size;
      if (scores) lines.push({ action: 'skip', text: `${u.username}: ${plural(scores, 'score')} with a decimal ${scores === 1 ? 'is' : 'are'} left out. A tool wrote ${scores === 1 ? 'it' : 'them'}, as stars only give whole numbers.` });
      if (!rated.size) { lines.push({ action: 'note', text: `${u.username}: no ${what} on ${row.name}.` }); continue; }
      // A rating given or cleared in Muse is a row already, and stays as it is. A title the server holds twice keeps its higher one.
      const { rows: works } = await db.query<{ id: string; keys: number; rating: number; here: boolean }>(
        `select m.work_id as id, count(*)::int as keys, max(k.rating)::int as rating, bool_or(r.user_id is not null) as here
           from unnest($2::text[], $3::int[]) as k (key, rating)
           join media_item m on m.server_id = $1 and m.key = k.key and m.work_id is not null and m.type in ('movie', 'show')
           left join user_rating r on r.user_id = $4 and r.work_id = m.work_id group by m.work_id`, [row.id, [...rated.keys()], [...rated.values()], u.id]);
      const add = works.filter((w) => !w.here);
      const kept = works.length - add.length;
      const absent = rated.size - works.reduce((n, w) => n + w.keys, 0); // counted per copy: one title can be there twice
      const rest = [kept ? `${plural(kept, 'title')} they rated or cleared in Muse 360 ${kept === 1 ? 'stays as it is' : 'stay as they are'}` : '',
        absent ? `${plural(absent, 'title')} not in Muse 360’s library ${absent === 1 ? 'is' : 'are'} left out` : ''].filter(Boolean).join('; ');
      const count = plural(add.length, what.slice(0, -1));
      lines.push(add.length
        ? { action: 'add', text: `${u.username}: ${count}${row.kind === 'plex' ? '' : `, each as a rating of 9 out of 10`}.${rest ? ` ${rest[0]!.toUpperCase()}${rest.slice(1)}.` : ''}` }
        : { action: 'keep', text: `${u.username}: nothing new. ${rest[0]!.toUpperCase()}${rest.slice(1)}.` });
      if (apply && add.length) {
        await db.query(`insert into user_rating (user_id, work_id, rating) select $1, t.id, t.rating from unnest($2::uuid[], $3::int[]) as t (id, rating) on conflict do nothing`,
          [u.id, add.map((w) => w.id), add.map((w) => w.rating)]);
      }
    } catch (e) {
      lines.push({ action: 'skip', text: `${u.username}: ${row.name} would not list their ${what} (${message(e)}).${elsewhere(row)}` });
    }
  }
  return lines;
}

/** Each linked person's video playlists, as their own playlist in Muse. */
async function playlists(ctx: Ctx): Promise<Line[]> {
  const { db, row, apply } = ctx;
  const { people, lines } = await linked(ctx, 'playlists');
  for (const u of people) {
    // A person linked to another server of the same kind is not on this one: the server refuses, and they are left out.
    const theirs = await u.playlists().catch((e: unknown) => message(e));
    if (typeof theirs === 'string') { lines.push({ action: 'skip', text: `${u.username}: ${row.name} would not list their playlists (${theirs}).${elsewhere(row)}` }); continue; }
    // Plex keeps a person's playlists from the server's owner, so the report gives an admin their number, not their names.
    if (!theirs.length) lines.push({ action: 'note', text: `${u.username}: no playlists on ${row.name}.` });
    const hidden = row.kind === 'plex';
    const n = { add: 0, keep: 0, skip: 0 };
    const say = (action: keyof typeof n, text: string) => { n[action]++; if (!hidden) lines.push({ action, text }); };
    for (const pl of theirs) {
      const name = pl.name.trim().slice(0, 120);
      if (!name) continue;
      // One playlist failing leaves the others their lines.
      try {
        const source = `${row.id}:${pl.id}`;
        const { rows: [have] } = await db.query<{ id: string; n: number }>(
          `select p.id, (select count(*) from video_playlist_item i where i.playlist_id = p.id)::int as n from video_playlist p where p.owner_id = $1 and p.source = $2`, [u.id, source]);
        // One that is here already is left as it is: what its owner changed in Muse since stays.
        if (have) { say('keep', `${u.username}: ${name} is already in Muse 360 (${plural(have.n, 'item')}). It is left as it is.`); continue; }
        const keys = await u.playlistKeys(pl.id);
        // Films, shows and episodes Muse has matched, in the playlist's order (a title twice stays twice); music is left out.
        const { rows: items } = await db.query<{ workId: string; unitId: string | null }>(
          `select m.work_id as "workId", m.unit_id as "unitId" from unnest($2::text[]) with ordinality as k (key, n)
             join media_item m on m.server_id = $1 and m.key = k.key and m.work_id is not null and m.type in ('movie', 'show', 'episode')
            where m.type <> 'episode' or m.unit_id is not null order by k.n limit ${MAX_ITEMS}`, [row.id, keys]);
        if (!items.length) { if (keys.length) say('skip', `${u.username}: ${name} has no film, show or episode that is in Muse 360’s library.`); continue; }
        const added = `${u.username}: ${name}, a new playlist with ${items.length} of its ${plural(keys.length, 'item')}.`;
        if (!apply) { say('add', added); continue; }
        const c = await db.connect();
        try {
          await c.query('begin');
          const { rows: [made] } = await c.query<{ id: string }>(`insert into video_playlist (owner_id, name, source) values ($1, $2, $3) on conflict do nothing returning id`, [u.id, name, source]);
          if (made) {
            await c.query(
              `insert into video_playlist_item (playlist_id, work_id, unit_id, position) select $1, t.work_id, t.unit_id, t.n from unnest($2::uuid[], $3::uuid[]) with ordinality as t (work_id, unit_id, n)`,
              [made.id, items.map((i) => i.workId), items.map((i) => i.unitId)]);
          }
          await c.query('commit');
        } catch (e) {
          await c.query('rollback');
          throw e;
        } finally {
          c.release();
        }
        say('add', added);
      } catch (e) {
        say('skip', `${u.username}: ${name} could not be brought in (${message(e)}).`);
      }
    }
    if (!hidden) continue;
    if (n.add) lines.push({ action: 'add', text: `${u.username}: ${plural(n.add, 'new playlist')}.` });
    if (n.keep) lines.push({ action: 'keep', text: `${u.username}: ${plural(n.keep, 'playlist')} brought in before. ${n.keep === 1 ? 'It is left as it is' : 'They are left as they are'}.` });
    if (n.skip) lines.push({ action: 'skip', text: `${u.username}: ${plural(n.skip, 'playlist')} left out, as nothing in ${n.skip === 1 ? 'it' : 'them'} is in Muse 360’s library or ${n.skip === 1 ? 'it' : 'they'} could not be read.` });
  }
  return lines;
}

const STEPS: Record<PartKey, (c: Ctx) => Promise<Line[]>> = { libraries, people, access, watched, ratings, collections, playlists };

/** The whole migration from one server: what it would do (`apply` false), or doing it. One part failing does not stop the rest. */
export async function migrate(d: Deps, row: ServerRow, o: { apply: boolean; parts?: readonly PartKey[]; userId?: string | null }): Promise<Report> {
  const parts: Part[] = [];
  // One client for the whole pass: a server connected with a username and password is signed in to once, not once a part.
  const jf = (row.kind === 'plex' ? undefined : connect(row, d.fetch)) as JellyfinServer;
  for (const key of PARTS.filter((p) => !o.parts || o.parts.includes(p))) {
    try {
      const lines = await STEPS[key]({ ...d, row, apply: o.apply, userId: o.userId ?? null, jf, withAccess: !o.parts || o.parts.includes('access') });
      parts.push({ key, title: TITLES[key], lines, changes: lines.filter((l) => l.action === 'add' || l.action === 'update').length });
    } catch (e) {
      parts.push({ key, title: TITLES[key], lines: [], changes: 0, error: message(e) });
    }
  }
  return { server: { id: row.id, kind: row.kind, name: row.name }, ran: o.apply, parts };
}

export function migrationRoutes(app: FastifyInstance, d: Deps) {
  const { db } = d;
  const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
  const adminOnly = (req: { user?: Parameters<typeof can>[0] }, reply: FastifyReply) => (can(req.user, 'admin') ? undefined : reply.code(403).send({ error: 'Only an admin can move things in from another server' }));
  const server = async (id: string) => (await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('plex', 'jellyfin', 'emby')`, [id])).rows[0];

  /** The connected servers Muse can move things in from, and when each was last brought in. */
  app.get('/api/migration/sources', async (req, reply) => {
    if (adminOnly(req, reply)) return reply;
    const { rows } = await db.query<{ id: string; kind: string; name: string }>(`select id, kind, name from media_server where kind in ('plex', 'jellyfin', 'emby') order by created_at`);
    const last = (await getSetting<Record<string, string>>(db, 'migration.lastRun')) ?? {};
    return rows.map((r) => ({ ...r, lastRun: last[r.id] ?? null }));
  });

  /** The dry run: everything a run would do, and what it would leave out and why. Writes nothing, here or there. */
  app.get<{ Params: { id: string } }>('/api/migration/:id/plan', { schema: { params } }, async (req, reply) => {
    if (adminOnly(req, reply)) return reply;
    const row = await server(req.params.id);
    return row ? migrate(d, row, { apply: false }) : reply.code(404).send({ error: 'Media server not found' });
  });

  /** Brings it in: the same pass, writing to Muse only. `parts` limits it to some; the answer is the report of what was done. */
  app.post<{ Params: { id: string }; Body: { parts?: PartKey[] } }>('/api/migration/:id/run', {
    schema: { params, body: { type: 'object', additionalProperties: false, properties: { parts: { type: 'array', uniqueItems: true, items: { enum: [...PARTS] } } } } },
  }, async (req, reply) => {
    if (adminOnly(req, reply)) return reply;
    const row = await server(req.params.id);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    // One run per server at a time: a second one started meanwhile (a retry after a slow answer) would add things twice.
    const lock = await db.connect();
    try {
      const key = `migration:${row.id}`;
      if (!(await lock.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext($1)) as ok`, [key])).rows[0]!.ok) {
        return reply.code(409).send({ error: `${row.name} is being brought in already. Wait for that to finish, then check again.` });
      }
      try {
        const report = await migrate({ ...d, watchRoots: app.watchRoots }, row, { apply: true, parts: req.body?.parts, userId: req.user?.id ?? null });
        // A run where every part failed did not bring anything in, and does not count as one.
        if (report.parts.some((p) => !p.error)) {
          await db.query(
            `insert into setting (key, value) values ('migration.lastRun', jsonb_build_object($1::text, $2::text))
             on conflict (key) do update set value = setting.value || excluded.value`, [row.id, new Date().toISOString()]);
        }
        const changed = report.parts.reduce((n, p) => n + p.changes, 0);
        const failed = report.parts.filter((p) => p.error).length;
        await logActivity(db, { kind: 'migration', message: `Brought in ${plural(changed, 'thing')} from ${row.name}${failed ? `; ${plural(failed, 'part')} could not be read` : ''}`, data: { serverId: row.id, parts: report.parts.map((p) => ({ key: p.key, changes: p.changes, error: p.error })) } });
        return report;
      } finally {
        await lock.query(`select pg_advisory_unlock(hashtext($1))`, [key]);
      }
    } finally {
      lock.release();
    }
  });
}
