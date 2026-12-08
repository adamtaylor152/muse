// Trakt for each person: signing in (Trakt's device code, through the MUSE aggregator, which holds our app's secret), their
// own lists, watchlist and recommendations read straight from Trakt with their token, and their watchlist kept in step.
import type { Aggregator } from '@muse/cache';
import { cachedJson } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { getSetting, raise, resolve, setSetting } from './jobs.ts';
import { seal, unseal } from './secrets.ts';

type Fetch = typeof fetch;
const API = 'https://api.trakt.tv';
type Tokens = { access_token: string; refresh_token: string; expires_in: number; created_at: number };
type Ids = { trakt: number; slug: string; tmdb?: number | null };
type Entry = { type?: string; movie?: { title: string; year?: number; ids: Ids }; show?: { title: string; year?: number; ids: Ids } };
type TraktList = { name: string; description?: string | null; item_count: number; privacy?: string; ids: Ids; user?: { username: string; ids?: { slug: string } } };
/** A title on a list, in the shape the aggregator's lists use (what a poster card needs). */
export type ListTitle = { media_type: 'movie' | 'tv'; id: number; rank: number } & Record<string, unknown>;
export type Kind = 'movie' | 'tv';

export class TraktError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function trakt(db: pg.Pool, agg: Aggregator | undefined, f: Fetch = fetch) {
  let clientId: Promise<string> | undefined;
  const client = () => {
    if (!agg) throw new TraktError('Trakt sign-in goes through the MUSE aggregator, and this install doesn’t use it', 503);
    clientId ??= agg.json<{ clientId: string }>('/v1/trakt/client').then((r) => r.clientId, (e) => { clientId = undefined; throw new TraktError('Trakt isn’t available right now', (e as { statusCode?: number }).statusCode === 404 ? 503 : 502); });
    return clientId;
  };

  const save = async (userId: string, t: Tokens, account?: { slug: string; username: string }) => {
    const expires = new Date((t.created_at + t.expires_in) * 1000);
    if (account) {
      await db.query(
        `insert into identity (user_id, provider, external_id, username, token, refresh_token, expires_at, checked_at) values ($1, 'trakt', $2, $3, $4, $5, $6, now())
         on conflict (user_id, provider) do update set external_id = $2, username = $3, token = $4, refresh_token = $5, expires_at = $6, checked_at = now()`,
        [userId, account.slug, account.username, seal(t.access_token), seal(t.refresh_token), expires],
      );
    } else {
      await db.query(`update identity set token = $2, refresh_token = $3, expires_at = $4, checked_at = now() where user_id = $1 and provider = 'trakt'`,
        [userId, seal(t.access_token), seal(t.refresh_token), expires]);
    }
  };

  // One refresh at a time per person: Trakt hands out a new refresh token each time, so two at once would lose one.
  const refreshing = new Map<string, Promise<string | undefined>>();
  const refresh = (userId: string) => {
    let p = refreshing.get(userId);
    if (!p) {
      p = (async () => {
        const row = (await db.query<{ refresh_token: string | null }>(`select refresh_token from identity where user_id = $1 and provider = 'trakt'`, [userId])).rows[0];
        if (!row?.refresh_token) return undefined;
        const r = await agg!.json<Tokens & { state: string }>('/v1/trakt/token', { refresh_token: unseal(row.refresh_token) });
        if (r.state !== 'ok') {
          // The refresh token is no good any more: they need to sign in again. Their lists and watchlist stay.
          await db.query(`update identity set token = null, refresh_token = null where user_id = $1 and provider = 'trakt'`, [userId]);
          const { rows: [u] } = await db.query<{ username: string }>(`select username from app_user where id = $1`, [userId]);
          await raise(db, { kind: 'trakt', title: `${u?.username ?? 'Someone'}’s Trakt sign-in has run out`, detail: 'Connect Trakt again in Settings → Your account.', actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `trakt:${userId}` });
          return undefined;
        }
        await save(userId, r);
        return r.access_token;
      })().finally(() => refreshing.delete(userId));
      refreshing.set(userId, p);
    }
    return p;
  };

  /** Their access token, refreshed when it's within an hour of running out. Undefined: not connected (or it ran out). */
  async function token(userId: string): Promise<string | undefined> {
    const row = (await db.query<{ token: string | null; expires_at: Date | null }>(`select token, expires_at from identity where user_id = $1 and provider = 'trakt'`, [userId])).rows[0];
    if (!row?.token) return undefined;
    if (row.expires_at && row.expires_at.getTime() - Date.now() < 3_600_000) return refresh(userId);
    return unseal(row.token);
  }

  /** A call to Trakt as this person. A refused token is refreshed once and the call made again. */
  async function call<T>(userId: string, path: string, init: { method?: string; body?: unknown } = {}, retried = false): Promise<T> {
    const t = await token(userId);
    if (!t) throw new TraktError('Connect Trakt first', 409);
    const res = await f(`${API}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'content-type': 'application/json', 'trakt-api-version': '2', 'trakt-api-key': await client(), authorization: `Bearer ${t}` },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
    if (res.status === 401 && !retried) {
      await db.query(`update identity set expires_at = now() where user_id = $1 and provider = 'trakt'`, [userId]);
      return call(userId, path, init, true);
    }
    if (res.status === 420) throw new TraktError('Your Trakt account is at its limit for this (Trakt VIP raises it)', 409);
    if (!res.ok) throw new TraktError(`Trakt answered ${res.status}`, res.status === 404 ? 404 : 502);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  return {
    available: async () => Boolean(agg) && (await client().then(() => true, () => false)),
    token,
    call,
    /** Starts a device sign-in; the code to show is kept for this person until they enter it or it runs out. */
    async start(userId: string) {
      await client();
      const r = await agg!.json<{ device_code: string; user_code: string; verification_url: string; expires_in: number; interval: number }>('/v1/trakt/device/code', {});
      await setSetting(db, `trakt.device:${userId}`, { code: seal(r.device_code), until: Date.now() + r.expires_in * 1000 });
      return { userCode: r.user_code, verificationUrl: r.verification_url, expiresIn: r.expires_in, interval: r.interval };
    },
    /** Whether they've entered the code; once they have, they're connected. */
    async poll(userId: string): Promise<{ state: string; username?: string }> {
      const d = await getSetting<{ code: string; until: number }>(db, `trakt.device:${userId}`);
      if (!d || Date.now() > d.until) return { state: 'expired' };
      const r = await agg!.json<Tokens & { state: string }>('/v1/trakt/device/token', { code: unseal(d.code) });
      if (r.state !== 'ok') return { state: r.state };
      await db.query(`delete from setting where key = $1`, [`trakt.device:${userId}`]);
      const settings = await (await f(`${API}/users/settings`, { headers: { 'trakt-api-version': '2', 'trakt-api-key': await client(), authorization: `Bearer ${r.access_token}` } })).json() as { user: { username: string; ids: { slug: string } } };
      await save(userId, r, { slug: settings.user.ids.slug, username: settings.user.username });
      await resolve(db, `trakt:${userId}`);
      return { state: 'connected', username: settings.user.username };
    },
    /** Signs out of Trakt: the token is revoked there and forgotten here. */
    async disconnect(userId: string) {
      const t = await token(userId).catch(() => undefined);
      if (t && agg) await agg.json('/v1/trakt/revoke', { token: t }).catch(() => undefined);
      await db.query(`delete from identity where user_id = $1 and provider = 'trakt'`, [userId]);
      await db.query(`update watchlist_item set on_trakt = false where user_id = $1`, [userId]);
    },
  };
}
export type TraktClient = ReturnType<typeof trakt>;

// —— Their lists ——
const kindOf = (e: Entry): Kind | undefined => (e.movie ? 'movie' : e.show ? 'tv' : undefined);

/** The lists of theirs MUSE can show: watchlist, recommendations, their own lists, and lists they liked. */
export async function traktLists(t: TraktClient, userId: string) {
  const [mine, liked] = await Promise.all([
    t.call<TraktList[]>(userId, '/users/me/lists'),
    t.call<{ list: TraktList }[]>(userId, '/users/likes/lists?limit=100').catch(() => []),
  ]);
  const own = (l: TraktList) => ({ id: `me-list-${l.ids.trakt}`, source: 'trakt' as const, title: l.name, description: l.description ?? '', count: l.item_count, url: l.user?.ids?.slug ? `https://trakt.tv/users/${l.user.ids.slug}/lists/${l.ids.slug}` : undefined, owner: l.user?.username });
  return [
    { id: 'me-watchlist', source: 'trakt' as const, title: 'Your Trakt watchlist', description: '', count: undefined, url: 'https://trakt.tv/users/me/watchlist' },
    { id: 'me-recs-movie', source: 'trakt' as const, title: 'Films Trakt recommends for you', description: 'From what you’ve watched and rated on Trakt.', count: undefined },
    { id: 'me-recs-tv', source: 'trakt' as const, title: 'Shows Trakt recommends for you', description: 'From what you’ve watched and rated on Trakt.', count: undefined },
    ...mine.map(own),
    // Liked lists are other people's: public ones are read through MUSE's copies, private ones (shared with them) here.
    ...liked.map(({ list: l }) => (l.privacy === 'public' ? { ...own(l), id: `trakt-${l.ids.trakt}` } : own(l))),
  ];
}

// ponytail: 10-minute memory cache per person and list, so Home and the list pages don't ask Trakt on every view.
const recent = new Map<string, { at: number; value: unknown }>();
const remembered = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
  const hit = recent.get(key);
  if (hit && Date.now() - hit.at < 600_000) return hit.value as T;
  const value = await run();
  recent.set(key, { at: Date.now(), value });
  return value;
};
export const forgetTrakt = (userId: string) => { for (const k of recent.keys()) if (k.startsWith(`${userId}|`)) recent.delete(k); };

/** One of their lists (an id from traktLists starting `me-`), titles filled in from TMDB like the aggregator's lists. */
export async function traktList(db: pg.Pool, t: TraktClient, tmdb: Tmdb | undefined, userId: string, id: string) {
  return remembered(`${userId}|${id}`, async () => {
    let entries: Entry[];
    let title: string;
    let description = '';
    let url: string | undefined;
    if (id === 'me-watchlist') {
      entries = await t.call<Entry[]>(userId, '/sync/watchlist/movies,shows/rank');
      title = 'Your Trakt watchlist';
      url = 'https://trakt.tv/users/me/watchlist';
    } else if (id === 'me-recs-movie' || id === 'me-recs-tv') {
      const kind = id === 'me-recs-movie' ? 'movies' : 'shows';
      const rows = await t.call<({ title: string; year?: number; ids: Ids })[]>(userId, `/recommendations/${kind}?limit=50&ignore_collected=true&ignore_watchlisted=true`);
      entries = rows.map((r) => (kind === 'movies' ? { movie: r } : { show: r }));
      title = id === 'me-recs-movie' ? 'Films Trakt recommends for you' : 'Shows Trakt recommends for you';
      description = 'From what you’ve watched and rated on Trakt.';
    } else {
      const traktId = /^me-list-(\d+)$/.exec(id)?.[1];
      if (!traktId) throw new TraktError('No such list', 404);
      const [l, items] = await Promise.all([t.call<TraktList>(userId, `/users/me/lists/${traktId}`).catch(() => t.call<TraktList>(userId, `/lists/${traktId}`)), t.call<Entry[]>(userId, `/users/me/lists/${traktId}/items/movie,show`).catch(() => t.call<Entry[]>(userId, `/lists/${traktId}/items/movie,show`))]);
      entries = items;
      title = l.name;
      description = l.description ?? '';
      url = l.user?.ids?.slug ? `https://trakt.tv/users/${l.user.ids.slug}/lists/${l.ids.slug}` : undefined;
    }
    const items = await fillTitles(db, tmdb, entries.slice(0, 1000).flatMap((e) => {
      const kind = kindOf(e);
      const it = e.movie ?? e.show;
      return kind && it?.ids.tmdb ? [{ kind, id: it.ids.tmdb, title: it.title, year: it.year }] : [];
    }));
    return { id, source: 'trakt' as const, title, description, url, count: items.length, builtAt: new Date().toISOString(), items };
  });
}

const FIELDS = ['title', 'name', 'overview', 'release_date', 'first_air_date', 'vote_average', 'poster_path', 'backdrop_path'];
/** Titles by TMDB ID with what a card needs: from MUSE's records, else TMDB (through the aggregator, cached), a few at a time. */
export async function fillTitles(db: pg.Pool, tmdb: Tmdb | undefined, ids: { kind: Kind; id: number; title?: string; year?: number }[]): Promise<ListTitle[]> {
  const out: ListTitle[] = new Array(ids.length);
  let next = 0;
  const work = async () => {
    for (let i = next++; i < ids.length; i = next++) {
      const t = ids[i]!;
      const known = (await db.query<{ payload: Record<string, unknown> }>(`select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2`, [t.kind, String(t.id)])).rows[0]?.payload
        ?? (tmdb ? await cachedJson(db, `/${t.kind}/${t.id}`, { language: 'en-US' }, () => tmdb.get<Record<string, unknown>>(`/${t.kind}/${t.id}`, { language: 'en-US' })).catch(() => undefined) : undefined);
      const fallback = { [t.kind === 'movie' ? 'title' : 'name']: t.title, ...(t.year ? { [t.kind === 'movie' ? 'release_date' : 'first_air_date']: String(t.year) } : {}) };
      out[i] = { media_type: t.kind, id: t.id, rank: i + 1, ...fallback, ...Object.fromEntries(FIELDS.filter((k) => known?.[k] !== undefined).map((k) => [k, known![k]])) };
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
  return out;
}

// —— Watchlist kept in step with Trakt ——
type WRow = { type: Kind; tmdb_id: number; title: string; plex_key: string | null; on_trakt: boolean; removed_at: Date | null };
const body = (items: { type: Kind; tmdbId: number }[]) => ({
  movies: items.filter((i) => i.type === 'movie').map((i) => ({ ids: { tmdb: i.tmdbId } })),
  shows: items.filter((i) => i.type === 'tv').map((i) => ({ ids: { tmdb: i.tmdbId } })),
});
export const traktWatchlistSet = (t: TraktClient, userId: string, items: { type: Kind; tmdbId: number }[], on: boolean) =>
  t.call(userId, on ? '/sync/watchlist' : '/sync/watchlist/remove', { method: 'POST', body: body(items) });

/**
 * One person's MUSE watchlist against their Trakt watchlist: each side's adds and removals reach the other. A title
 * removed in MUSE leaves the row (removed_at) until both Plex and Trakt have let it go; the last one deletes it.
 */
export async function syncTraktWatchlist(db: pg.Pool, t: TraktClient, userId: string) {
  const onTrakt = new Map<string, { type: Kind; tmdbId: number; title: string; year?: number }>();
  for (const e of await t.call<Entry[]>(userId, '/sync/watchlist/movies,shows')) {
    const kind = kindOf(e);
    const it = e.movie ?? e.show;
    if (kind && it?.ids.tmdb) onTrakt.set(`${kind}:${it.ids.tmdb}`, { type: kind, tmdbId: it.ids.tmdb, title: it.title, year: it.year });
  }
  const rows = (await db.query<WRow>(`select type, tmdb_id, title, plex_key, on_trakt, removed_at from watchlist_item where user_id = $1`, [userId])).rows;
  const where = `user_id = $1 and type = $2 and tmdb_id = $3`;
  const add: { type: Kind; tmdbId: number }[] = [];
  const remove: { type: Kind; tmdbId: number }[] = [];
  const settle: { type: Kind; tmdbId: number; gone: boolean }[] = [];
  for (const r of rows) {
    const k = `${r.type}:${r.tmdb_id}`;
    const there = onTrakt.has(k);
    onTrakt.delete(k);
    if (r.removed_at) {
      if (there) remove.push({ type: r.type, tmdbId: r.tmdb_id });
      settle.push({ type: r.type, tmdbId: r.tmdb_id, gone: !r.plex_key }); // Plex still to let go: it deletes the row
    } else if (there) {
      if (!r.on_trakt) await db.query(`update watchlist_item set on_trakt = true where ${where}`, [userId, r.type, r.tmdb_id]);
    } else if (r.on_trakt) {
      // It was on Trakt and isn't now: removed there. Off Plex too (its sync deletes it), else gone.
      if (r.plex_key) await db.query(`update watchlist_item set removed_at = now(), on_trakt = false where ${where}`, [userId, r.type, r.tmdb_id]);
      else await db.query(`delete from watchlist_item where ${where}`, [userId, r.type, r.tmdb_id]);
    } else add.push({ type: r.type, tmdbId: r.tmdb_id });
  }
  if (remove.length) await traktWatchlistSet(t, userId, remove, false);
  for (const s of settle) {
    if (s.gone) await db.query(`delete from watchlist_item where ${where}`, [userId, s.type, s.tmdbId]);
    else await db.query(`update watchlist_item set on_trakt = false where ${where}`, [userId, s.type, s.tmdbId]);
  }
  if (add.length) {
    await traktWatchlistSet(t, userId, add, true);
    for (const a of add) await db.query(`update watchlist_item set on_trakt = true where ${where}`, [userId, a.type, a.tmdbId]);
  }
  for (const it of onTrakt.values()) {
    await db.query(
      `insert into watchlist_item (user_id, type, tmdb_id, title, year, source, on_trakt) values ($1, $2, $3, $4, $5, 'trakt', true) on conflict do nothing`,
      [userId, it.type, it.tmdbId, it.title, it.year ?? null],
    );
  }
  forgetTrakt(userId);
}

export function traktRoutes(app: FastifyInstance, { db, t }: { db: pg.Pool; t: TraktClient }) {
  const failed = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) => {
    if (err instanceof TraktError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };

  /** Whether Trakt sign-in is available here, and who they're signed in as. */
  app.get('/api/me/trakt', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const row = (await db.query<{ username: string; token: string | null }>(`select username, token from identity where user_id = $1 and provider = 'trakt'`, [req.user.id])).rows[0];
    return { available: await t.available(), connected: Boolean(row?.token), username: row?.username ?? null, expired: Boolean(row && !row.token) };
  });
  app.post('/api/me/trakt/device', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    return t.start(req.user.id).catch((e) => failed(reply, e));
  });
  app.post('/api/me/trakt/device/poll', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const r = await t.poll(req.user.id).catch((e) => failed(reply, e));
    if ((r as { state?: string })?.state === 'connected') await syncTraktWatchlist(db, t, req.user.id).catch(() => undefined);
    return r;
  });
  app.delete('/api/me/trakt', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await t.disconnect(req.user.id);
    forgetTrakt(req.user.id);
    return reply.code(204).send();
  });
  /** Their Trakt lists (empty when not connected). */
  app.get('/api/me/trakt/lists', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    if (!(await t.token(req.user.id).catch(() => undefined))) return { lists: [] };
    const userId = req.user.id;
    return { lists: await remembered(`${userId}|lists`, () => traktLists(t, userId)) };
  });
}
