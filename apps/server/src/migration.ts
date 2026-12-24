// Moving in from Plex, Jellyfin or Emby: one guided pass over a server that is already connected, bringing its
// libraries and folders, its people, what they watched, its collections and (Jellyfin, Emby) their playlists into Muse.
//
// Three promises hold for every part:
//   - It is a dry run first. `plan` and `run` are the same code; `run` is the only one that writes.
//   - It is safe to run twice. Each thing is found again by what it is (a folder's path, a person's account on the
//     server, the server's own id for a collection or playlist), and a second run only adds what is still missing.
//   - It only reads the other server. Every call below is one Muse's integrations already made: nothing is created,
//     changed or removed there.
import type { JellyfinServer } from '@muse/mediaserver';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { can, importJellyfinPeople, importPlexPeople } from './auth.ts';
import { enqueue, getSetting, logActivity } from './jobs.ts';
import { normalizeRootPath } from './paths.ts';
import { getRetentionConfig } from './retention.ts';
import { connect, fromServerPath, withPlex, type ServerRow } from './routes-mediaserver.ts';
import { probeLocalDirectory } from './storage-audit.ts';

type Fetch = typeof fetch;
type Deps = { db: pg.Pool; fetch?: Fetch; watchRoots?: () => void };

export const PARTS = ['libraries', 'people', 'watched', 'collections', 'playlists'] as const;
export type PartKey = typeof PARTS[number];
/** One thing the migration looked at: `add` and `update` change Muse, `keep` is already as it should be, `skip` is left out and says why, `note` explains. */
export type Line = { action: 'add' | 'update' | 'keep' | 'skip' | 'note'; text: string };
export type Part = { key: PartKey; title: string; lines: Line[]; /** How many lines change Muse. */ changes: number; error?: string };
export type Report = { server: { id: string; kind: string; name: string }; ran: boolean; parts: Part[] };

const TITLES: Record<PartKey, string> = {
  libraries: 'Libraries and folders', people: 'People', watched: 'Watched and resume points', collections: 'Collections', playlists: 'Playlists',
};
const KIND_NAME: Record<string, string> = { plex: 'Plex', jellyfin: 'Jellyfin', emby: 'Emby' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const LIB_KIND: Record<string, 'movie' | 'series' | 'music'> = { movie: 'movie', show: 'series', artist: 'music', movies: 'movie', tvshows: 'series', music: 'music' };
const KIND_WORD = { movie: 'films', series: 'shows', music: 'music' } as const;

type Ctx = Deps & { row: ServerRow; apply: boolean; userId: string | null };

/** The server's libraries, each as a Muse library of the same name holding the same folders (as Muse sees them). */
async function libraries({ db, fetch: f, row, apply, watchRoots }: Ctx): Promise<Line[]> {
  const found = row.kind === 'plex'
    ? (await withPlex(db, row, f, (p) => p.sections())).map((s) => ({ name: s.title, type: s.type, locations: s.locations }))
    : (await (connect(row, f) as JellyfinServer).libraries()).map((l) => ({ name: l.name, type: (l.collectionType ?? '').toLowerCase(), locations: l.locations }));
  const lines: Line[] = [];
  for (const lib of found) {
    const kind = LIB_KIND[lib.type];
    if (!kind) { lines.push({ action: 'skip', text: `${lib.name}: Muse 360 has no library of this kind, so it is left out.` }); continue; }
    const { rows: [have] } = await db.query<{ id: string }>(`select id from library where lower(name) = lower($1) and kind = $2 order by created_at limit 1`, [lib.name, kind]);
    const toAdd: string[] = [];
    for (const location of lib.locations) {
      const path = normalizeRootPath(fromServerPath(location, row.settings.folders));
      const { rows: [root] } = await db.query<{ library: string }>(`select l.name as library from root_folder r join library l on l.id = r.library_id where r.path = $1`, [path]);
      // The top of the disk is never a library folder: scanning it would read everything on the machine.
      if (path === '/' || /^[A-Za-z]:[\\/]?$/.test(path)) lines.push({ action: 'skip', text: `${lib.name}: its folder is the whole disk (${path}), which Muse 360 does not add as a library folder.` });
      else if (root) lines.push({ action: 'keep', text: `${lib.name}: ${path} is already a Muse 360 folder, in the library ${root.library}.` });
      else if ((await probeLocalDirectory(path)).readable) { toAdd.push(path); lines.push({ action: 'add', text: `${lib.name}: the folder ${path} is added${have ? '' : `, in a new library for ${KIND_WORD[kind]} named ${lib.name}`}.` }); }
      else lines.push({ action: 'skip', text: `${lib.name}: Muse 360 cannot read ${path}. If the server sees this folder under another path, add a folder mapping for it under Plex and Jellyfin, then check again.` });
    }
    if (!lib.locations.length) lines.push({ action: 'skip', text: `${lib.name}: the server lists no folders for it.` });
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
async function people({ db, fetch: f, row, apply }: Ctx): Promise<Line[]> {
  const done = row.kind === 'plex' ? await importPlexPeople(db, f ?? fetch, !apply) : await importJellyfinPeople(db, f ?? fetch, { dryRun: !apply, serverId: row.id });
  if (!done) return [{ action: 'skip', text: 'Sign in to Plex under Plex and Jellyfin first: Muse 360 reads who the server is shared with from the owner’s Plex account.' }];
  const on = KIND_NAME[row.kind];
  return done.people.map((p): Line => p.action === 'add' ? { action: 'add', text: `${p.name}: a new person in Muse 360, linked to their ${on} account. They may request titles and report problems; change that under People.` }
    : p.action === 'link' ? { action: 'update', text: `${p.name}: already in Muse 360, now linked to their ${on} account.` }
      : { action: 'keep', text: `${p.name}: already in Muse 360 and linked.` });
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

/** The server's collections, each as a Muse collection of the same name holding the titles Muse has matched. */
async function collections({ db, fetch: f, row, apply, userId }: Ctx): Promise<Line[]> {
  const found = row.kind === 'plex'
    ? await withPlex(db, row, f, async (p) => {
      const out: { key: string; title: string; items: string[] }[] = [];
      for (const s of (await p.sections()).filter((x) => x.type === 'movie' || x.type === 'show')) {
        for (const c of await p.collections(s.key)) out.push({ key: c.ratingKey, title: c.title, items: (await p.collectionItems(c.ratingKey)) ?? [] });
      }
      return out;
    })
    : await (async () => {
      const jf = connect(row, f) as JellyfinServer;
      const out: { key: string; title: string; items: string[] }[] = [];
      for (const c of await jf.collections()) out.push({ key: c.ratingKey, title: c.title, items: (await jf.collectionItems(c.ratingKey)) ?? [] });
      return out;
    })();
  const own = await ownCollectionNames(db);
  const lines: Line[] = found.length ? [] : [{ action: 'note', text: `${row.name} has no collections.` }];
  for (const c of found) {
    if (own.has(c.title.toLowerCase())) { lines.push({ action: 'keep', text: `${c.title}: Muse 360 keeps this one on ${row.name} itself, so it is in Muse 360 already.` }); continue; }
    // In the server's order; a title Muse has not matched to its library is left out.
    const { rows: works } = await db.query<{ id: string }>(
      `select work_id as id from media_item where server_id = $1 and key = any ($2) and work_id is not null and type in ('movie', 'show')
        group by work_id order by min(array_position($2, key))`, [row.id, c.items]);
    const source = `${row.id}:${c.key}`;
    // Found again by where it came from; failing that, a collection in Muse with the same name is the same collection
    // (made by hand, or brought in from another server that has it too).
    const { rows: [have] } = await db.query<{ id: string; items: string[] }>(
      `select c.id, coalesce(array_agg(i.work_id) filter (where i.work_id is not null), '{}') as items from collection c left join collection_item i on i.collection_id = c.id
        where c.source = $1 or lower(c.name) = lower($2) group by c.id order by (c.source = $1) desc nulls last limit 1`, [source, c.title]);
    // A collection holds up to 2000 titles (native-collections.ts); a longer one on the server is cut there.
    const missing = works.map((w) => w.id).filter((id) => !have?.items.includes(id)).slice(0, Math.max(0, 2000 - (have?.items.length ?? 0)));
    const of = `${works.length} of its ${plural(c.items.length, 'title')}`;
    if (!works.length) { lines.push({ action: 'skip', text: `${c.title}: none of its ${plural(c.items.length, 'title is', 'titles are')} in Muse 360’s library yet.` }); continue; }
    if (have && !missing.length) { lines.push({ action: 'keep', text: `${c.title}: already in Muse 360 with ${of}.` }); continue; }
    lines.push(have ? { action: 'update', text: `${c.title}: already in Muse 360; ${plural(missing.length, 'title is', 'titles are')} added to it.` }
      : { action: 'add', text: `${c.title}: a new collection with ${of}.` });
    if (!apply) continue;
    const id = have?.id ?? (await db.query<{ id: string }>(`insert into collection (name, source, created_by) values ($1, $2, $3) returning id`, [c.title, source, userId])).rows[0]!.id;
    if (have) await db.query(`update collection set source = coalesce(source, $2), updated_at = now() where id = $1`, [id, source]);
    // After what is there, in the server's order. Nothing is taken out or moved: what was changed in Muse since stays.
    await db.query(
      `insert into collection_item (collection_id, work_id, position)
       select $1, t.id, coalesce((select max(position) from collection_item where collection_id = $1), 0) + t.n
         from unnest($2::uuid[]) with ordinality as t (id, n) on conflict do nothing`, [id, missing]);
  }
  return lines;
}

/** Each linked person's video playlists on Jellyfin or Emby, as their own playlist in Muse. */
async function playlists({ db, fetch: f, row, apply }: Ctx): Promise<Line[]> {
  if (row.kind === 'plex') return [{ action: 'skip', text: 'Muse 360 does not read playlists from Plex yet, so Plex playlists are not brought in.' }];
  const jf = connect(row, f) as JellyfinServer;
  const { rows: users } = await db.query<{ id: string; username: string; jellyfinId: string }>(`select id, username, jellyfin_id as "jellyfinId" from app_user where jellyfin_id is not null order by username`);
  const lines: Line[] = [];
  if (!apply) lines.push({ action: 'note', text: 'People this run adds get their playlists when it runs; they are not listed here yet.' });
  for (const u of users) {
    // ponytail: a person's first 200 playlists; page through when someone has more.
    // A person linked to another Jellyfin or Emby server is not on this one: the server refuses, and they are left out.
    const theirs = await jf.items({ includeItemTypes: ['Playlist'], userId: u.jellyfinId }).catch(() => undefined);
    if (!theirs) { lines.push({ action: 'skip', text: `${u.username}: ${row.name} would not list their playlists. They may be linked to an account on another server.` }); continue; }
    for (const pl of theirs.items) {
      const keys = ((await jf.playlistItems(pl.id, u.jellyfinId)) ?? []).map((i) => i.itemId);
      // Films, shows and episodes Muse has matched, in the playlist's order (a title twice stays twice); music is left out.
      const { rows: items } = await db.query<{ workId: string; unitId: string | null }>(
        `select m.work_id as "workId", m.unit_id as "unitId" from unnest($2::text[]) with ordinality as k (key, n)
           join media_item m on m.server_id = $1 and m.key = k.key and m.work_id is not null and m.type in ('movie', 'show', 'episode')
          where m.type <> 'episode' or m.unit_id is not null order by k.n`, [row.id, keys]);
      if (!items.length) { if (keys.length) lines.push({ action: 'skip', text: `${u.username}: ${pl.name} has no film, show or episode that is in Muse 360’s library.` }); continue; }
      const source = `${row.id}:${pl.id}`;
      const { rows: [have] } = await db.query<{ id: string; n: number }>(
        `select p.id, (select count(*) from video_playlist_item i where i.playlist_id = p.id)::int as n from video_playlist p where p.owner_id = $1 and p.source = $2`, [u.id, source]);
      // ponytail: a playlist that is here already is left as it is; adding only what is new needs items matched one by one.
      if (have) { lines.push({ action: 'keep', text: `${u.username}: ${pl.name} is already in Muse 360 (${plural(have.n, 'item')}).` }); continue; }
      lines.push({ action: 'add', text: `${u.username}: ${pl.name}, a new playlist with ${items.length} of its ${plural(keys.length, 'item')}.` });
      if (!apply) continue;
      const c = await db.connect();
      try {
        await c.query('begin');
        const { rows: [made] } = await c.query<{ id: string }>(`insert into video_playlist (owner_id, name, source) values ($1, $2, $3) on conflict do nothing returning id`, [u.id, pl.name, source]);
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
    }
  }
  return lines;
}

const STEPS: Record<PartKey, (c: Ctx) => Promise<Line[]>> = { libraries, people, watched, collections, playlists };

/** The whole migration from one server: what it would do (`apply` false), or doing it. One part failing does not stop the rest. */
export async function migrate(d: Deps, row: ServerRow, o: { apply: boolean; parts?: readonly PartKey[]; userId?: string | null }): Promise<Report> {
  const parts: Part[] = [];
  for (const key of PARTS.filter((p) => !o.parts || o.parts.includes(p))) {
    try {
      const lines = await STEPS[key]({ ...d, row, apply: o.apply, userId: o.userId ?? null });
      parts.push({ key, title: TITLES[key], lines, changes: lines.filter((l) => l.action === 'add' || l.action === 'update').length });
    } catch (e) {
      parts.push({ key, title: TITLES[key], lines: [], changes: 0, error: (e as Error).message });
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
    return row ? migrate({ ...d, watchRoots: app.watchRoots }, row, { apply: false }) : reply.code(404).send({ error: 'Media server not found' });
  });

  /** Brings it in: the same pass, writing to Muse only. `parts` limits it to some; the answer is the report of what was done. */
  app.post<{ Params: { id: string }; Body: { parts?: PartKey[] } }>('/api/migration/:id/run', {
    schema: { params, body: { type: 'object', additionalProperties: false, properties: { parts: { type: 'array', uniqueItems: true, items: { enum: [...PARTS] } } } } },
  }, async (req, reply) => {
    if (adminOnly(req, reply)) return reply;
    const row = await server(req.params.id);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    const report = await migrate({ ...d, watchRoots: app.watchRoots }, row, { apply: true, parts: req.body?.parts, userId: req.user?.id ?? null });
    const changed = report.parts.reduce((n, p) => n + p.changes, 0);
    await db.query(
      `insert into setting (key, value) values ('migration.lastRun', jsonb_build_object($1::text, $2::text))
       on conflict (key) do update set value = setting.value || excluded.value`, [row.id, new Date().toISOString()]);
    await logActivity(db, { kind: 'migration', message: `Brought in ${plural(changed, 'thing')} from ${row.name}`, data: { serverId: row.id, parts: report.parts.map((p) => ({ key: p.key, changes: p.changes, error: p.error })) } });
    return report;
  });
}
