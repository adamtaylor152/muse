// Plex tokens: kept encrypted in `identity`, kept alive (a daily ping), and moved to Plex's 7-day JWTs where plex.tv allows it.
import { HttpError, setPlexClientId, plexDeviceKey, plexJwtToken, plexPing, plexRegisterJwk, type Fetch } from '@muse/mediaserver';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { enqueue, getSetting, setSetting } from './jobs.ts';
import { isSealed, seal, sealFields, sealRecord, unseal } from './secrets.ts';

const DAY = 86_400_000;

/** The installation's Plex client ID (one per MUSE; JWT keys are tied to it). Also made the default for plex.tv calls, so they always send the stored one. */
export async function plexClientId(db: pg.Pool) {
  let id = await getSetting<string>(db, 'plex.clientId');
  if (!id) await setSetting(db, 'plex.clientId', (id = randomUUID()));
  setPlexClientId(id);
  return id;
}

/** The Plex account MUSE uses for servers and sharing (the owner's). */
export async function accountToken(db: pg.Pool) {
  const t = await getSetting<string>(db, 'plex.token');
  return t ? unseal(t) : undefined;
}
export const setAccountToken = (db: pg.Pool, token: string) => setSetting(db, 'plex.token', seal(token));

/** A person's Plex token, for their watchlist. */
export async function userPlexToken(db: pg.Pool, userId: string) {
  const t = (await db.query<{ token: string | null }>(`select token from identity where user_id = $1 and provider = 'plex'`, [userId])).rows[0]?.token;
  return t ? unseal(t) : undefined;
}

/** A person's Jellyfin/Emby access token, stored sealed in `identity`. */
export async function userJellyfinToken(db: pg.Pool, userId: string) {
  const t = (await db.query<{ token: string | null }>(`select token from identity where user_id = $1 and provider = 'jellyfin'`, [userId])).rows[0]?.token;
  return t ? unseal(t) : undefined;
}

/** Keep a person's Jellyfin/Emby access token (after sign-in or account link). */
export async function saveJellyfinToken(db: pg.Pool, userId: string, token: string, account?: { username?: string }) {
  await db.query(
    `update identity set token = $2, token_kind = 'legacy', checked_at = now(), username = coalesce($3, username)
     where user_id = $1 and provider = 'jellyfin'`,
    [userId, seal(token), account?.username ?? null],
  );
}

/** Keep a person's Plex token (after a Plex sign-in or link). Their identity row exists already (plex_id is set first). */
export async function savePlexToken(db: pg.Pool, userId: string, token: string, account?: { uuid?: string; username?: string; email?: string; thumb?: string }) {
  await db.query(
    `update identity set token = $2, token_kind = 'legacy', legacy_token = null, device_key = null, key_id = null, expires_at = null, jwt_failed = false,
       checked_at = now(), uuid = coalesce($3, uuid), username = coalesce($4, username), email = coalesce($5, email), thumb = coalesce($6, thumb)
     where user_id = $1 and provider = 'plex'`,
    [userId, seal(token), account?.uuid ?? null, account?.username ?? null, account?.email ?? null, account?.thumb ?? null],
  );
  await db.query(`delete from setting where key = $1`, [`watchlist.etag:${userId}`]);
  await enqueue(db, 'plex-tokens', {}, { dedupeKey: 'plex-tokens' }); // try the JWT upgrade soon, off the sign-in path
  await enqueue(db, 'sync-watchlists', {}, { dedupeKey: 'sync-watchlists' }); // bring their Plex watchlist in
  await enqueue(db, 'sync-plex-watched', {}, { dedupeKey: 'sync-plex-watched' }); // and what they've watched there
}

/** Seal anything stored before encryption (tokens moved over by the migration, an old plex.token). */
export async function sealStoredTokens(db: pg.Pool) {
  const acct = await getSetting<string>(db, 'plex.token');
  if (acct && !isSealed(acct)) await setAccountToken(db, acct);
  for (const r of (await db.query<{ user_id: string; provider: string; token: string }>(`select user_id, provider, token from identity where token is not null and token not like 'v1:%'`)).rows) {
    await db.query(`update identity set token = $3 where user_id = $1 and provider = $2`, [r.user_id, r.provider, seal(r.token)]);
  }
  // Keys and passwords in integration settings. Read as text: the jsonb reader would hand back plain values.
  for (const [table, col] of [['media_server', 'settings'], ['indexer', 'settings'], ['download_client', 'settings'], ['notification_channel', 'config']]) {
    for (const r of (await db.query<{ id: string; raw: string }>(`select id, ${col}::text as raw from ${table}`)).rows) {
      const cur = JSON.parse(r.raw) as Record<string, unknown>;
      // Strip legacy embedded global VAPID keys from per-user webpush notification channels (injected server-side on dispatch).
      if (table === 'notification_channel' && cur && typeof cur === 'object' && cur.type === 'webpush' && 'vapid' in cur) {
        delete cur.vapid;
      }
      const next = sealFields(cur);
      if (JSON.stringify(next) !== r.raw && JSON.stringify(next) !== JSON.stringify(JSON.parse(r.raw))) {
        await db.query(`update ${table} set ${col} = $2 where id = $1`, [r.id, next]);
      }
    }
  }
  // Seal sensitive setting rows that may have been persisted in plaintext prior to hardening.
  const secretSettingRows = (await db.query<{ key: string; raw: string }>(
    `select key, value::text as raw from setting
      where key in ('oidc', 'vapid', 'smarthome.presets', 'household.notifications', 'import.sync', 'webhook.secret', 'metadataKeys')
         or key like 'import:%' or key like 'import-src:%'`,
  )).rows;
  for (const r of secretSettingRows) {
    const cur = JSON.parse(r.raw);
    let next: unknown = cur;
    if (r.key === 'webhook.secret') {
      if (typeof cur === 'string' && cur && !isSealed(cur)) next = seal(cur);
    } else if (r.key === 'metadataKeys' && cur && typeof cur === 'object' && !Array.isArray(cur)) {
      next = sealRecord(cur as Record<string, string | undefined>);
    } else {
      next = sealFields(cur);
    }
    if (JSON.stringify(next) !== JSON.stringify(cur)) {
      await db.query(`update setting set value = $2::jsonb where key = $1`, [r.key, JSON.stringify(next)]);
    }
  }
}

type Row = { user_id: string; token: string; token_kind: string; legacy_token: string | null; device_key: string | null; key_id: string | null; expires_at: Date | null; checked_at: Date | null; jwt_failed: boolean };

/**
 * Daily, and after each new token: legacy tokens get a JWT key registered (once; if plex.tv says no, they stay legacy and
 * are pinged daily). JWTs are renewed two days before they run out; if renewing fails, the legacy token takes over again.
 */
export async function refreshPlexTokens(db: pg.Pool, f?: Fetch) {
  const clientId = await plexClientId(db);
  const rows = (await db.query<Row>(`select user_id, token, token_kind, legacy_token, device_key, key_id, expires_at, checked_at, jwt_failed from identity where provider = 'plex' and token is not null`)).rows;
  let changed = 0;
  for (const r of rows) {
    const set = (cols: Record<string, unknown>) => {
      const keys = Object.keys(cols);
      changed++;
      return db.query(`update identity set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where user_id = $1 and provider = 'plex'`, [r.user_id, ...Object.values(cols)]);
    };
    try {
      if (r.token_kind === 'jwt' && r.device_key && r.key_id) {
        if (r.expires_at && r.expires_at.getTime() - Date.now() > 2 * DAY) continue;
        const { token, expiresAt } = await plexJwtToken({ clientId, privateKeyPem: unseal(r.device_key), kid: r.key_id, fetch: f });
        await set({ token: seal(token), expires_at: expiresAt, checked_at: new Date() });
      } else if (!r.jwt_failed) {
        const legacy = unseal(r.token);
        const kid = randomUUID();
        const key = await plexDeviceKey(kid);
        try {
          await plexRegisterJwk(legacy, key.jwk, { clientId, fetch: f });
          const { token, expiresAt } = await plexJwtToken({ clientId, privateKeyPem: key.privateKeyPem, kid, fetch: f });
          await set({ token: seal(token), token_kind: 'jwt', legacy_token: r.token, device_key: seal(key.privateKeyPem), key_id: kid, expires_at: expiresAt, checked_at: new Date() });
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          await set({ jwt_failed: true }); // plex.tv didn't take the key: stay on the legacy token
          await plexPing(legacy, { clientId, fetch: f });
          await set({ checked_at: new Date() });
        }
      } else if (!r.checked_at || Date.now() - r.checked_at.getTime() > DAY - 3_600_000) {
        await plexPing(unseal(r.token), { clientId, fetch: f });
        await set({ checked_at: new Date() });
      }
    } catch (e) {
      // A JWT that can't be renewed: fall back to the legacy token, which the next run pings.
      if (r.token_kind === 'jwt' && r.legacy_token && e instanceof HttpError) {
        await set({ token: r.legacy_token, token_kind: 'legacy', legacy_token: null, device_key: null, key_id: null, expires_at: null, jwt_failed: true });
      }
    }
  }
  return changed;
}
