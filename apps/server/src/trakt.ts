// Trakt for each person: signing in (OAuth 2.0 + PKCE via the MUSE aggregator's callback relay, with device-code
// fallback for older aggregators), their own lists, watchlist and recommendations read straight from Trakt with their
// token, and their watchlist kept in step.
import { explainFailure } from './explain.ts';
import { createHash, randomBytes } from 'node:crypto';
import type { Aggregator } from '@muse/cache';
import { cachedJson } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { enqueue, getSetting, raise, resolve, setSetting } from './jobs.ts';
import { seal, unseal } from './secrets.ts';

type Fetch = typeof fetch;
const API = 'https://api.trakt.tv';
const AUTH = 'https://auth.trakt.tv';
/** Trakt turns away Node's default User-Agent (`node`) with a 403, so every call names itself. */
const UA = 'MUSE/1.0 (+https://github.com/adamtaylor152/muse)';
type Tokens = { access_token: string; refresh_token: string; expires_in: number; created_at?: number };
type ClientInfo = { clientId: string; redirectUri?: string; pkce?: boolean };
type PkcePending = { state: string; verifier: string; redirectUri: string; until: number };
type DevicePending = { code: string; until: number };
type Ids = { trakt: number; slug: string; tmdb?: number | null };
type Entry = { type?: string; movie?: { title: string; year?: number; ids: Ids }; show?: { title: string; year?: number; ids: Ids } };
type TraktList = { name: string; description?: string | null; item_count: number; privacy?: string; ids: Ids; user?: { username: string; ids?: { slug: string } } };
/** A title on a list, in the shape the aggregator's lists use (what a poster card needs). */
export type ListTitle = { media_type: 'movie' | 'tv'; id: number; rank: number } & Record<string, unknown>;
export type Kind = 'movie' | 'tv';
export type TraktAuthStart =
  | { mode: 'pkce'; authUrl: string; expiresIn: number; interval: number }
  | { mode: 'device'; userCode: string; verificationUrl: string; expiresIn: number; interval: number };

const pkceVerifier = () => randomBytes(32).toString('base64url');
const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export class TraktError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function trakt(db: pg.Pool, agg: Aggregator | undefined, f: Fetch = fetch) {
  let cachedInfo: { value: ClientInfo; at: number } | undefined;
  let infoInflight: Promise<ClientInfo> | undefined;
  const clientInfo = async (): Promise<ClientInfo> => {
    if (!agg) throw new TraktError('Trakt sign-in goes through the MUSE aggregator, and this install doesn’t use it', 503);
    if (cachedInfo && Date.now() - cachedInfo.at < 600_000) return cachedInfo.value;
    if (!infoInflight) {
      infoInflight = agg.json<ClientInfo>('/v1/trakt/client').then(
        (r) => {
          cachedInfo = { value: r, at: Date.now() };
          return r;
        },
        (e) => {
          if (cachedInfo) return cachedInfo.value;
          throw new TraktError('Trakt isn’t available right now', (e as { statusCode?: number }).statusCode === 404 ? 503 : 502);
        },
      ).finally(() => { infoInflight = undefined; });
    }
    return infoInflight;
  };
  const client = () => clientInfo().then((c) => c.clientId);
  const pkceRedirect = (info: ClientInfo): string | undefined => {
    if (info.redirectUri) return info.redirectUri;
    if (info.pkce && agg?.url) return `${agg.url}/trakt/callback`;
    return undefined;
  };

  const save = async (userId: string, t: Tokens, account?: { slug: string; username: string }) => {
    const createdAt = typeof t.created_at === 'number' ? t.created_at : Math.floor(Date.now() / 1000);
    const expires = new Date((createdAt + t.expires_in) * 1000);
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

  const markExpired = async (userId: string) => {
    // The refresh token is no good any more: they need to sign in again. Their lists and watchlist stay.
    await db.query(`update identity set token = null, refresh_token = null where user_id = $1 and provider = 'trakt'`, [userId]);
    const { rows: [u] } = await db.query<{ username: string }>(`select username from app_user where id = $1`, [userId]);
    await raise(db, { kind: 'trakt', title: `${u?.username ?? 'Someone'}’s Trakt sign-in has run out`, detail: 'Connect Trakt again in Settings → Your account.', actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `trakt:${userId}` });
  };

  const completeConnect = async (userId: string, t: Tokens): Promise<{ state: string; username?: string }> => {
    const res = await f(`${API}/users/settings`, {
      headers: { 'user-agent': UA, 'trakt-api-version': '2', 'trakt-api-key': await client(), authorization: `Bearer ${t.access_token}` },
    });
    if (!res.ok) throw new TraktError(`Trakt answered ${res.status}`, 502);
    const settings = (await res.json()) as { user: { username: string; ids: { slug: string } } };
    await save(userId, t, { slug: settings.user.ids.slug, username: settings.user.username });
    await resolve(db, `trakt:${userId}`);
    return { state: 'connected', username: settings.user.username };
  };

  // One refresh at a time per person: Trakt hands out a new refresh token each time, so two at once would lose one.
  const refreshing = new Map<string, Promise<string | undefined>>();
  const refresh = (userId: string) => {
    let p = refreshing.get(userId);
    if (!p) {
      p = (async () => {
        const row = (await db.query<{ refresh_token: string | null }>(`select refresh_token from identity where user_id = $1 and provider = 'trakt'`, [userId])).rows[0];
        if (!row?.refresh_token) return undefined;
        const info = await clientInfo();
        const redirectUri = pkceRedirect(info);
        if (redirectUri) {
          // PKCE app (no client_secret): refresh directly with Trakt so user tokens never touch the aggregator.
          const res = await f(`${AUTH}/oauth/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'user-agent': UA },
            body: JSON.stringify({
              refresh_token: unseal(row.refresh_token),
              client_id: info.clientId,
              redirect_uri: redirectUri,
              grant_type: 'refresh_token',
            }),
          });
          if (res.status === 400 || res.status === 401) {
            await markExpired(userId);
            return undefined;
          }
          if (!res.ok) throw new TraktError(`Trakt token refresh answered ${res.status}`, 502);
          const tokens = (await res.json()) as Tokens;
          if (!tokens.access_token || !tokens.refresh_token) {
            await markExpired(userId);
            return undefined;
          }
          await save(userId, tokens);
          return tokens.access_token;
        }
        const r = await agg!.json<Tokens & { state: string }>('/v1/trakt/token', { refresh_token: unseal(row.refresh_token) });
        if (r.state !== 'ok') {
          await markExpired(userId);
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
      headers: { 'content-type': 'application/json', 'user-agent': UA, 'trakt-api-version': '2', 'trakt-api-key': await client(), authorization: `Bearer ${t}` },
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

  const clearPending = (userId: string) =>
    db.query(`delete from setting where key in ($1, $2)`, [`trakt.pkce:${userId}`, `trakt.device:${userId}`]);

  /** Starts a legacy device-code sign-in; kept as a fallback when the aggregator has not rolled out PKCE yet. */
  async function startDevice(userId: string): Promise<Extract<TraktAuthStart, { mode: 'device' }>> {
    await clientInfo();
    const r = await agg!.json<{ device_code: string; user_code: string; verification_url: string; expires_in: number; interval: number }>('/v1/trakt/device/code', {});
    await db.query(`delete from setting where key = $1`, [`trakt.pkce:${userId}`]);
    await setSetting(db, `trakt.device:${userId}`, { code: seal(r.device_code), until: Date.now() + r.expires_in * 1000 } satisfies DevicePending);
    return { mode: 'device', userCode: r.user_code, verificationUrl: r.verification_url, expiresIn: r.expires_in, interval: r.interval };
  }

  /**
   * Starts OAuth 2.0 + PKCE sign-in using the aggregator's callback relay (`redirectUri`, e.g.
   * `https://api.ajtaylor.net/trakt/callback`). The PKCE `code_verifier` stays sealed in this MUSE install; the
   * aggregator only relays the one-time authorization `code` by `state`. Falls back to device code if the aggregator
   * does not expose PKCE yet.
   */
  async function startAuth(userId: string): Promise<TraktAuthStart> {
    const info = await clientInfo();
    const defaultRedirect = pkceRedirect(info);
    if (!defaultRedirect) return startDevice(userId);
    let relay: { state: string; redirectUri?: string; expiresIn?: number; interval?: number };
    try {
      relay = await agg!.json<{ state: string; redirectUri?: string; expiresIn?: number; interval?: number }>('/v1/trakt/pkce/start', {});
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 404) return startDevice(userId);
      throw e;
    }
    const redirectUri = relay.redirectUri || defaultRedirect;
    const expiresIn = relay.expiresIn ?? 600;
    const interval = relay.interval ?? 2;
    const verifier = pkceVerifier();
    const qs = new URLSearchParams({
      response_type: 'code',
      client_id: info.clientId,
      redirect_uri: redirectUri,
      state: relay.state,
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: 'S256',
    });
    await db.query(`delete from setting where key = $1`, [`trakt.device:${userId}`]);
    await setSetting(db, `trakt.pkce:${userId}`, { state: relay.state, verifier: seal(verifier), redirectUri, until: Date.now() + expiresIn * 1000 } satisfies PkcePending);
    return { mode: 'pkce', authUrl: `${AUTH}/oauth/authorize?${qs}`, expiresIn, interval };
  }

  // One poll at a time per user so concurrent tab-focus + interval ticks don't race on a one-time PKCE code.
  const polling = new Map<string, Promise<{ state: string; username?: string }>>();
  function poll(userId: string): Promise<{ state: string; username?: string }> {
    let p = polling.get(userId);
    if (!p) {
      p = (async () => {
        const pkce = await getSetting<PkcePending>(db, `trakt.pkce:${userId}`);
        if (pkce) {
          if (Date.now() > pkce.until) {
            await db.query(`delete from setting where key = $1`, [`trakt.pkce:${userId}`]);
            return { state: 'expired' };
          }
          const r = await agg!.json<{ state: string; code?: string }>('/v1/trakt/pkce/poll', { state: pkce.state });
          if (r.state === 'pending' || r.state === 'slow_down') return { state: r.state };
          await db.query(`delete from setting where key = $1`, [`trakt.pkce:${userId}`]);
          if (r.state !== 'ok' || !r.code) return { state: r.state === 'ok' ? 'failed' : r.state };
          const info = await clientInfo();
          const res = await f(`${AUTH}/oauth/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'user-agent': UA },
            body: JSON.stringify({
              code: r.code,
              client_id: info.clientId,
              redirect_uri: pkce.redirectUri,
              code_verifier: unseal(pkce.verifier),
              grant_type: 'authorization_code',
            }),
          });
          if (!res.ok) return { state: 'failed' };
          const tokens = (await res.json()) as Tokens;
          if (!tokens.access_token || !tokens.refresh_token) return { state: 'failed' };
          return completeConnect(userId, tokens);
        }
        const d = await getSetting<DevicePending>(db, `trakt.device:${userId}`);
        if (!d || Date.now() > d.until) {
          if (d) await db.query(`delete from setting where key = $1`, [`trakt.device:${userId}`]);
          return { state: 'expired' };
        }
        const r = await agg!.json<Tokens & { state: string }>('/v1/trakt/device/token', { code: unseal(d.code) });
        if (r.state === 'pending' || r.state === 'slow_down') return { state: r.state };
        await db.query(`delete from setting where key = $1`, [`trakt.device:${userId}`]);
        if (r.state !== 'ok') return { state: r.state };
        return completeConnect(userId, r);
      })().finally(() => polling.delete(userId));
      polling.set(userId, p);
    }
    return p;
  }

  return {
    available: async () => Boolean(agg) && (await client().then(() => true, () => false)),
    token,
    call,
    startAuth,
    startDevice,
    /** Alias for `startDevice` kept for callers expecting the legacy device-code method. */
    start: startDevice,
    poll,
    cancel: clearPending,
    /** Signs out of Trakt: the token is revoked there and forgotten here. */
    async disconnect(userId: string) {
      const t = await token(userId).catch(() => undefined);
      if (t) {
        const info = await clientInfo().catch(() => undefined);
        if (info && pkceRedirect(info)) {
          await f(`${AUTH}/oauth/revoke`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'user-agent': UA },
            body: JSON.stringify({ token: t, client_id: info.clientId }),
          }).catch(() => undefined);
        } else if (agg) {
          await agg.json('/v1/trakt/revoke', { token: t }).catch(() => undefined);
        }
      }
      await clearPending(userId);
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

type Watched = { server_id: string; key: string; title: string; media_type: 'movie' | 'episode'; season: number | null; episode: number | null; watched_at: Date; tmdb: number };
type Nested = { ids?: { tmdb?: number }; seasons?: { number: number; episodes?: { number: number }[] }[] };
/** Trakt's `not_found`: what it was sent, as sent. A known show's unknown season or episode comes back nested under the show. */
type NotFound = { movies?: { ids?: { tmdb?: number } }[]; shows?: Nested[]; seasons?: Nested[]; episodes?: Nested[] };
const BATCH = 500;
const MUSE_SERVER = '00000000-0000-0000-0000-000000000000';

/**
 * Sends this person's finished plays (in Muse's own player, on Plex or on Jellyfin, matched to a TMDB title) to their Trakt history, oldest
 * first, once each. Only for people who turned it on, and only plays since then (or all, if they chose that).
 */
export async function sendTraktHistory(db: pg.Pool, t: TraktClient, userId: string) {
  let sent = 0;
  const missing: string[] = [];
  for (let round = 0; round < 10; round++) { // ponytail: 5,000 plays a run; a bigger backfill carries on next run
    const { rows } = await db.query<Watched>(
      // A play's key is who, what and when it started: its id (the smallest session) can change when a later session
      // merges into it, its start can't.
      // Plays in Muse's own player have no media server: they are kept under the all-zero id (trakt_history_sent.server_id is not null).
      `select coalesce(h.server_id, '${MUSE_SERVER}') as server_id, h.account || ':' || h.item_key || ':' || (extract(epoch from h.started_at) * 1000000)::bigint as key,
         coalesce(h.show_title, h.title, '') as title, h.media_type, h.season, h.episode, coalesce(h.stopped_at, h.started_at) as watched_at, tmdb.value::int as tmdb
       from play_history h
       join app_user u on u.id = $1 and h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
       join identity i on i.user_id = u.id and i.provider = 'trakt' and i.token is not null and i.history_from is not null
       cross join lateral (select e.value from external_id e where e.work_id = h.work_id and e.provider = 'tmdb' and e.status = 'current'
                           and e.namespace = case when h.media_type = 'movie' then 'movie' else 'tv' end limit 1) tmdb
       where h.complete and h.started_at >= i.history_from
         and (h.media_type = 'movie' or (h.media_type = 'episode' and h.season is not null and h.episode is not null))
         and not exists (select 1 from trakt_history_sent s where s.user_id = $1 and s.server_id = coalesce(h.server_id, '${MUSE_SERVER}') and s.play_id = h.account || ':' || h.item_key || ':' || (extract(epoch from h.started_at) * 1000000)::bigint)
       order by h.started_at, h.season, h.episode limit ${BATCH}`, [userId]);
    if (!rows.length) break;
    const at = (r: Watched) => new Date(r.watched_at).toISOString();
    const movies = rows.filter((r) => r.media_type === 'movie').map((r) => ({ ids: { tmdb: r.tmdb }, watched_at: at(r) }));
    const shows = [...Map.groupBy(rows.filter((r) => r.media_type === 'episode'), (r) => r.tmdb)].map(([tmdb, eps]) => ({
      ids: { tmdb },
      seasons: [...Map.groupBy(eps, (e) => e.season!)].map(([number, es]) => ({ number, episodes: es.map((e) => ({ number: e.episode!, watched_at: at(e) })) })),
    }));
    const res = await t.call<{ not_found?: NotFound } | undefined>(userId, '/sync/history', { method: 'POST', body: { movies, shows } });
    // Titles Trakt doesn't know are kept as not found (so they aren't sent again every run) and reported: films, whole
    // shows, and a known show's seasons or episodes.
    const nf = res?.not_found ?? {};
    const unknown = new Set<string>([
      ...(nf.movies ?? []).map((m) => `movie:${m.ids?.tmdb}`),
      ...(nf.shows ?? []).map((x) => `show:${x.ids?.tmdb}`),
      ...[...(nf.seasons ?? []), ...(nf.episodes ?? [])].flatMap((x) => (x.seasons ?? []).flatMap((se) =>
        se.episodes?.length ? se.episodes.map((e) => `ep:${x.ids?.tmdb}:${se.number}:${e.number}`) : [`season:${x.ids?.tmdb}:${se.number}`])),
    ]);
    const found = rows.map((r) => !(r.media_type === 'movie' ? unknown.has(`movie:${r.tmdb}`)
      : unknown.has(`show:${r.tmdb}`) || unknown.has(`season:${r.tmdb}:${r.season}`) || unknown.has(`ep:${r.tmdb}:${r.season}:${r.episode}`)));
    await db.query(`insert into trakt_history_sent (user_id, server_id, play_id, found) select $1, unnest($2::uuid[]), unnest($3::text[]), unnest($4::boolean[]) on conflict do nothing`,
      [userId, rows.map((r) => r.server_id), rows.map((r) => r.key), found]);
    rows.forEach((r, i) => { if (!found[i]) missing.push(r.title); });
    sent += found.filter(Boolean).length;
    if (rows.length < BATCH) break;
  }
  return { sent, missing };
}

/** The job: everyone who turned history on. A failure asks for attention and the plays wait for the next run. */
export async function sendAllTraktHistory(db: pg.Pool, t: TraktClient) {
  const { rows } = await db.query<{ user_id: string; username: string }>(`select i.user_id, u.username from identity i join app_user u on u.id = i.user_id where i.provider = 'trakt' and i.token is not null and i.history_from is not null`);
  for (const u of rows) {
    try {
      const { missing } = await sendTraktHistory(db, t, u.user_id);
      await resolve(db, `trakt-history:${u.user_id}`);
      if (missing.length) {
        const names = [...new Set(missing)];
        await raise(db, { kind: 'watchlist', title: `Trakt didn’t recognise ${missing.length} of ${u.username}’s plays`, detail: `Not added to their Trakt history: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}.`, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `trakt-history-missing:${u.user_id}` });
      }
    } catch (err) {
      await raise(db, { kind: 'watchlist', title: `Can’t send ${u.username}’s plays to Trakt`, cause: err, detail: explainFailure(err, 'trakt'), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `trakt-history:${u.user_id}` });
    }
  }
}

export function traktRoutes(app: FastifyInstance, { db, t }: { db: pg.Pool; t: TraktClient }) {
  const failed = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) => {
    if (err instanceof TraktError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };

  /** Whether Trakt sign-in is available here, and who they're signed in as. */
  app.get('/api/me/trakt', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const row = (await db.query<{ username: string; token: string | null; history_from: Date | null }>(`select username, token, history_from from identity where user_id = $1 and provider = 'trakt'`, [req.user.id])).rows[0];
    return { available: await t.available(), connected: Boolean(row?.token), username: row?.username ?? null, expired: Boolean(row && !row.token), history: Boolean(row?.history_from) };
  });
  /** Send what I watch to Trakt: on (from now, or `past` too) or off. */
  app.put<{ Body: { enabled: boolean; past?: boolean } }>('/api/me/trakt/history', {
    schema: { body: { type: 'object', required: ['enabled'], additionalProperties: false, properties: { enabled: { type: 'boolean' }, past: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    // Turning it on again keeps the cutoff it already has (a retried request doesn't skip plays); `past` widens it.
    const { rows: [row] } = await db.query<{ history_from: Date | null }>(
      `update identity set history_from = case when not $2 then null when $3 then '-infinity'::timestamptz else coalesce(history_from, now()) end
       where user_id = $1 and provider = 'trakt' and token is not null returning history_from`, [req.user.id, req.body.enabled, Boolean(req.body.past)]);
    if (!row) return reply.code(409).send({ error: 'Connect Trakt first' });
    if (row.history_from) await enqueue(db, 'trakt-history', {}, { dedupeKey: 'trakt-history' });
    return { history: Boolean(row.history_from) };
  });
  app.post('/api/me/trakt/auth', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    return t.startAuth(req.user.id).catch((e) => failed(reply, e));
  });
  app.post('/api/me/trakt/auth/poll', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const r = await t.poll(req.user.id).catch((e) => failed(reply, e));
    if ((r as { state?: string })?.state === 'connected') await syncTraktWatchlist(db, t, req.user.id).catch(() => undefined);
    return r;
  });
  app.delete('/api/me/trakt/auth', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await t.cancel(req.user.id);
    return reply.code(204).send();
  });
  app.post('/api/me/trakt/device', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    return t.startDevice(req.user.id).catch((e) => failed(reply, e));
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
