import { createHash, createPublicKey, randomBytes, scrypt as scryptCb, timingSafeEqual, verify as verifySig, type JsonWebKey } from 'node:crypto';
import { promisify } from 'node:util';
import { checkPin, createPin, JellyfinServer, plexFriends, plexUser } from '@muse/mediaserver';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { getSetting, setSetting } from './jobs.ts';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
type Fetch = typeof fetch;

export type User = { id: string; username: string; email: string | null; roles: string[]; avatar: string | null; ratingCap: string | null; quota: Record<string, { limit: number; days: number }> };

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
  }
}

export const can = (u: User | undefined, role: string) => !u || u.roles.includes('admin') || u.roles.includes(role);

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(pw, salt, 32)).toString('base64')}`;
}
export async function checkPassword(pw: string, stored: string | null) {
  const [, salt, hash] = stored?.split('$') ?? [];
  if (!salt || !hash) return false;
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), 32);
  return timingSafeEqual(got, Buffer.from(hash, 'base64'));
}

const SESSION_DAYS = 30;
const COOKIE = 'muse_session';
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

async function startSession(db: pg.Pool, reply: FastifyReply, userId: string) {
  const token = randomBytes(32).toString('base64url');
  await db.query(`insert into session (token, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))`, [hashToken(token), userId, SESSION_DAYS]);
  reply.header('set-cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${process.env.COOKIE_SECURE === 'true' ? '; Secure' : ''}`);
}

const userCount = async (db: pg.Pool) => (await db.query<{ n: number }>(`select count(*)::int as n from app_user`)).rows[0]!.n;

export const USER_COLS = `id, username, email, roles, avatar, rating_cap as "ratingCap", quota`;

async function userFor(db: pg.Pool, req: FastifyRequest): Promise<User | undefined> {
  // Calendar apps can't send headers, so the read-only ICS feed also takes the key in the URL.
  const apiKey = req.headers['x-api-key'] ?? (req.method === 'GET' && req.url.startsWith('/api/calendar.ics?') ? new URLSearchParams(req.url.split('?')[1]).get('key') ?? undefined : undefined);
  if (typeof apiKey === 'string' && apiKey) return (await db.query<User>(`select ${USER_COLS} from app_user where api_key = $1`, [hashToken(apiKey)])).rows[0];
  const cookie = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!cookie) return undefined;
  return (await db.query<User>(`select u.id, u.username, u.email, u.roles, u.avatar, u.rating_cap as "ratingCap", u.quota from session s join app_user u on u.id = s.user_id where s.token = $1 and s.expires_at > now()`, [hashToken(cookie)])).rows[0];
}

/** Paths reachable without signing in. */
const PUBLIC = [/^\/api\/auth\//, /^\/api\/health$/, /^\/api\/webhooks\/media/];
/** Paths a non-admin may write to (requests, issues, their own profile). The rest of the write API is admin-only. */
const MEMBER_WRITES = [/^\/api\/requests/, /^\/api\/issues/, /^\/api\/me/, /^\/api\/push\//];

/** Until the first account exists MUSE runs open (setup mode); after that every API call needs a session or API key. */
export function authGuard(app: FastifyInstance, db: pg.Pool) {
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    req.user = await userFor(db, req);
    const path = req.url.split('?')[0]!;
    if (PUBLIC.some((p) => p.test(path))) return;
    if (!req.user) {
      const n = await userCount(db);
      if (n === 0) return;
      return reply.code(401).send({ error: 'Sign in to continue' });
    }
    if (req.method !== 'GET' && !req.user.roles.includes('admin') && !MEMBER_WRITES.some((p) => p.test(path))) {
      return reply.code(403).send({ error: 'Only an admin can change this' });
    }
  });
}

// ---------- OIDC (authorization code + PKCE) ----------
type OidcConfig = { issuer: string; clientId: string; clientSecret?: string; autoCreate?: boolean; defaultRoles?: string[] };
type Discovery = { authorization_endpoint: string; token_endpoint: string; jwks_uri: string; issuer: string };

const b64url = (b: Buffer) => b.toString('base64url');

async function discover(cfg: OidcConfig, f: Fetch): Promise<Discovery> {
  const r = await f(`${cfg.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
  if (!r.ok) throw new Error(`OIDC discovery failed (${r.status})`);
  return (await r.json()) as Discovery;
}

/** Verifies an ID token's signature (RS256/ES256 via JWKS), issuer, audience, expiry and nonce. */
export async function verifyIdToken(token: string, cfg: OidcConfig, d: Discovery, nonce: string, f: Fetch): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('Malformed ID token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg: string; kid?: string };
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
  const jwks = (await (await f(d.jwks_uri)).json()) as { keys: (JsonWebKey & { kid?: string })[] };
  const jwk = jwks.keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk) throw new Error('No matching signing key');
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, 'base64url');
  const ok = header.alg === 'RS256' ? verifySig('sha256', data, key, sig)
    : header.alg === 'ES256' ? verifySig('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig)
    : false;
  if (!ok) throw new Error('Bad ID token signature');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== d.issuer || !aud.includes(cfg.clientId)) throw new Error('ID token is for another app');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now() - 60_000) throw new Error('ID token expired');
  if (claims.nonce !== nonce) throw new Error('ID token nonce mismatch');
  return claims;
}

export function authRoutes(app: FastifyInstance, { db, fetch: fx }: { db: pg.Pool; fetch?: Fetch }) {
  const f = fx ?? fetch;
  authGuard(app, db);

  app.get('/api/auth/status', async (req) => {
    const n = await userCount(db);
    const oidc = await getSetting<OidcConfig>(db, 'oidc');
    const jellyfin = (await db.query(`select 1 from media_server where kind in ('jellyfin', 'emby') limit 1`)).rowCount;
    return { setup: n === 0, user: req.user ?? null, methods: { local: true, plex: true, jellyfin: Boolean(jellyfin), oidc: Boolean(oidc?.issuer) } };
  });

  /** First run: the first account is the admin. */
  app.post<{ Body: { username: string; password: string } }>('/api/auth/setup', {
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string', minLength: 1 }, password: { type: 'string', minLength: 8 } } } },
  }, async (req, reply) => {
    const n = await userCount(db);
    if (n > 0) return reply.code(409).send({ error: 'MUSE is already set up. Sign in instead.' });
    const { rows: [u] } = await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ($1, $2, '{admin}') returning id`, [req.body.username, await hashPassword(req.body.password)]);
    await startSession(db, reply, u!.id);
    return reply.code(201).send({ ok: true });
  });

  app.post<{ Body: { username: string; password: string } }>('/api/auth/login', {
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string' }, password: { type: 'string' } } } },
  }, async (req, reply) => {
    const { rows: [u] } = await db.query<{ id: string; password_hash: string | null }>(`select id, password_hash from app_user where lower(username) = lower($1) or lower(email) = lower($1)`, [req.body.username]);
    if (!u || !(await checkPassword(req.body.password, u.password_hash))) return reply.code(401).send({ error: 'Wrong username or password' });
    await startSession(db, reply, u.id);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const cookie = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (cookie) await db.query(`delete from session where token = $1`, [hashToken(cookie)]);
    reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  });

  // Plex sign-in: the owner becomes admin on first run; afterwards, people the owner shares their server with can sign in.
  const plexClientId = async () => (await getSetting<string>(db, 'plex.clientId')) ?? (await (async () => { const id = crypto.randomUUID(); await setSetting(db, 'plex.clientId', id); return id; })());
  app.post('/api/auth/plex', async () => {
    const pin = await createPin({ clientId: await plexClientId(), product: 'MUSE', fetch: f });
    return { id: pin.id, authUrl: pin.authUrl };
  });
  app.get<{ Params: { id: string } }>('/api/auth/plex/:id', async (req, reply) => {
    const token = await checkPin(Number(req.params.id), { clientId: await plexClientId(), fetch: f });
    if (!token) return { done: false };
    const pu = await plexUser(token, { fetch: f });
    let { rows: [u] } = await db.query<{ id: string }>(`select id from app_user where plex_id = $1`, [String(pu.id)]);
    if (!u) {
      const n = await userCount(db);
      const ownerToken = await getSetting<string>(db, 'plex.token');
      const shared = n > 0 && ownerToken ? (await plexFriends(ownerToken, { fetch: f })).some((fr) => String(fr.id) === String(pu.id)) : false;
      if (n > 0 && !shared) return reply.code(403).send({ error: 'This Plex account doesn’t have access to the server. Ask the owner to share it with you.' });
      ({ rows: [u] } = await db.query<{ id: string }>(
        `insert into app_user (username, email, plex_id, avatar, roles) values ($1, $2, $3, $4, $5) on conflict (username) do update set plex_id = excluded.plex_id returning id`,
        [pu.username, pu.email, String(pu.id), pu.thumb ?? null, n === 0 ? ['admin'] : ['request', 'create_issues']],
      ));
      if (n === 0) await setSetting(db, 'plex.token', token);
    }
    // Kept server-side for watchlist sync (never returned to the browser); refreshed on every Plex sign-in.
    await setSetting(db, `plex.userToken:${u!.id}`, token);
    await startSession(db, reply, u!.id);
    return { done: true };
  });

  app.post<{ Body: { username: string; password: string } }>('/api/auth/jellyfin', async (req, reply) => {
    const { rows: [srv] } = await db.query<{ kind: 'jellyfin' | 'emby'; settings: { url: string } }>(`select kind, settings from media_server where kind in ('jellyfin', 'emby') limit 1`);
    if (!srv) return reply.code(400).send({ error: 'No Jellyfin or Emby server is connected' });
    let auth;
    try {
      auth = await new JellyfinServer({ url: srv.settings.url, flavor: srv.kind, username: req.body.username, password: req.body.password, fetch: f }).authenticateByName(req.body.username, req.body.password);
    } catch {
      return reply.code(401).send({ error: 'Wrong username or password' });
    }
    const { rows: [u] } = await db.query<{ id: string }>(
      `insert into app_user (username, jellyfin_id, roles) values ($1, $2, '{request,create_issues}') on conflict (jellyfin_id) do update set username = app_user.username returning id`,
      [req.body.username, auth.user.id],
    );
    await startSession(db, reply, u!.id);
    return { ok: true };
  });

  app.get('/api/auth/oidc/start', async (_req, reply) => {
    const cfg = await getSetting<OidcConfig>(db, 'oidc');
    if (!cfg?.issuer) return reply.code(400).send({ error: 'Single sign-on isn’t set up' });
    const d = await discover(cfg, f);
    const state = b64url(randomBytes(16));
    const nonce = b64url(randomBytes(16));
    const verifier = b64url(randomBytes(32));
    await setSetting(db, `oidc:state:${state}`, { nonce, verifier, at: Date.now() });
    const redirect = `${(await getSetting<string>(db, 'publicUrl')) ?? ''}/api/auth/oidc/callback`;
    const q = new URLSearchParams({ response_type: 'code', client_id: cfg.clientId, redirect_uri: redirect, scope: 'openid profile email', state, nonce, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' });
    return reply.redirect(`${d.authorization_endpoint}?${q}`);
  });

  app.get<{ Querystring: { code?: string; state?: string } }>('/api/auth/oidc/callback', async (req, reply) => {
    const cfg = await getSetting<OidcConfig>(db, 'oidc');
    const st = req.query.state && (await getSetting<{ nonce: string; verifier: string; at: number }>(db, `oidc:state:${req.query.state}`));
    if (!cfg || !st || !req.query.code || Date.now() - st.at > 10 * 60_000) return reply.code(400).send({ error: 'Sign-in expired. Try again.' });
    await db.query(`delete from setting where key = $1`, [`oidc:state:${req.query.state}`]);
    const d = await discover(cfg, f);
    const redirect = `${(await getSetting<string>(db, 'publicUrl')) ?? ''}/api/auth/oidc/callback`;
    const res = await f(d.token_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: req.query.code, redirect_uri: redirect, client_id: cfg.clientId, code_verifier: st.verifier, ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}) }),
    });
    if (!res.ok) return reply.code(401).send({ error: 'The sign-in provider refused the login' });
    const { id_token } = (await res.json()) as { id_token: string };
    const claims = await verifyIdToken(id_token, cfg, d, st.nonce, f);
    let { rows: [u] } = await db.query<{ id: string }>(`select id from app_user where oidc_sub = $1`, [claims.sub]);
    if (!u) {
      if (!cfg.autoCreate) return reply.code(403).send({ error: 'No MUSE account is linked to this login. Ask an admin to invite you.' });
      ({ rows: [u] } = await db.query<{ id: string }>(
        `insert into app_user (username, email, oidc_sub, roles) values ($1, $2, $3, $4) returning id`,
        [String(claims.preferred_username ?? claims.email ?? claims.sub), claims.email ?? null, claims.sub, cfg.defaultRoles ?? ['request', 'create_issues']],
      ));
    }
    await startSession(db, reply, u!.id);
    return reply.redirect(`${(await getSetting<string>(db, 'publicUrl')) ?? ''}/`);
  });

  // ---------- Profile and users ----------
  app.get('/api/me', async (req) => req.user ?? null);
  /** A fresh personal API key, shown once. */
  app.post('/api/me/api-key', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    const key = randomBytes(24).toString('base64url');
    await db.query(`update app_user set api_key = $2 where id = $1`, [req.user.id, hashToken(key)]);
    return { apiKey: key };
  });

  /** Saved library views (filters + sort), per person. */
  app.get('/api/me/views', async (req) => (await getSetting(db, `views:${req.user?.id ?? 'setup'}`)) ?? []);
  app.put<{ Body: unknown[] }>('/api/me/views', { schema: { body: { type: 'array', maxItems: 50, items: { type: 'object', required: ['name', 'filters'], properties: { name: { type: 'string', minLength: 1, maxLength: 60 }, type: { type: 'string' }, filters: { type: 'object' } } } } } }, async (req) => {
    await setSetting(db, `views:${req.user?.id ?? 'setup'}`, req.body);
    return { ok: true };
  });

  app.get('/api/users', async () => (await db.query(
    `select ${USER_COLS}, plex_id is not null as plex, jellyfin_id is not null as jellyfin, oidc_sub is not null as sso, password_hash is not null as password, created_at as "createdAt",
            (select count(*) from request r where r.user_id = app_user.id)::int as requests from app_user order by created_at`,
  )).rows);

  const userBody = { type: 'object', additionalProperties: false, properties: { username: { type: 'string', minLength: 1 }, email: { type: ['string', 'null'] }, password: { type: 'string', minLength: 8 }, roles: { type: 'array', items: { type: 'string' } }, ratingCap: { type: ['string', 'null'] }, quota: { type: 'object' } } } as const;
  app.post<{ Body: { username: string; email?: string; password?: string; roles?: string[]; ratingCap?: string; quota?: object } }>('/api/users', { schema: { body: { ...userBody, required: ['username'] } } }, async (req, reply) => {
    const b = req.body;
    const { rows: [u] } = await db.query(`insert into app_user (username, email, password_hash, roles, rating_cap, quota) values ($1, $2, $3, $4, $5, $6) returning id`,
      [b.username, b.email ?? null, b.password ? await hashPassword(b.password) : null, b.roles ?? ['request', 'create_issues'], b.ratingCap ?? null, b.quota ?? {}]);
    return reply.code(201).send(u);
  });
  app.patch<{ Params: { id: string }; Body: { username?: string; email?: string | null; password?: string; roles?: string[]; ratingCap?: string | null; quota?: object } }>('/api/users/:id', { schema: { body: userBody } }, async (req, reply) => {
    const b = req.body;
    if (b.roles && !b.roles.includes('admin') && req.user?.id === req.params.id) return reply.code(400).send({ error: 'You can’t remove your own admin role' });
    const r = await db.query(
      `update app_user set username = coalesce($2, username), email = case when $3 then $4 else email end, password_hash = coalesce($5, password_hash),
         roles = coalesce($6, roles), rating_cap = case when $7 then $8 else rating_cap end, quota = coalesce($9, quota) where id = $1`,
      [req.params.id, b.username ?? null, b.email !== undefined, b.email ?? null, b.password ? await hashPassword(b.password) : null, b.roles ?? null, b.ratingCap !== undefined, b.ratingCap ?? null, b.quota ?? null],
    );
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'User not found' });
  });
  app.delete<{ Params: { id: string } }>('/api/users/:id', async (req, reply) => {
    if (req.user?.id === req.params.id) return reply.code(400).send({ error: 'You can’t delete your own account' });
    const r = await db.query(`delete from app_user where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'User not found' });
  });

  app.get('/api/settings/auth', async () => {
    const oidc = await getSetting<OidcConfig>(db, 'oidc');
    return { publicUrl: (await getSetting<string>(db, 'publicUrl')) ?? '', oidc: oidc ? { ...oidc, clientSecret: oidc.clientSecret ? { set: true } : undefined } : null };
  });
  app.put<{ Body: { publicUrl?: string; oidc?: OidcConfig | null } }>('/api/settings/auth', async (req) => {
    if (req.body.publicUrl !== undefined) await setSetting(db, 'publicUrl', req.body.publicUrl.replace(/\/+$/, ''));
    if (req.body.oidc !== undefined) {
      const prev = await getSetting<OidcConfig>(db, 'oidc');
      await setSetting(db, 'oidc', req.body.oidc && { ...req.body.oidc, clientSecret: typeof req.body.oidc.clientSecret === 'string' && req.body.oidc.clientSecret ? req.body.oidc.clientSecret : prev?.clientSecret });
    }
    return { ok: true };
  });
}
