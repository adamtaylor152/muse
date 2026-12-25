import { requestJson, query, trimSlash, HttpError, type Fetch } from './http.ts';
import { parseGuids, type Alias } from './guids.ts';

const PLEX_TV = 'https://plex.tv';
const DISCOVER = 'https://discover.provider.plex.tv';

export interface PlexClientOptions {
  clientId: string;
  product?: string;
  fetch?: Fetch;
}

/** Plex type numbers for /library/sections/{key}/all?type= */
export const PLEX_TYPE = { movie: 1, show: 2, season: 3, episode: 4, artist: 8, album: 9, track: 10 } as const;
export type PlexType = keyof typeof PLEX_TYPE;

let defaultClientId: string | undefined;
/** The installation's client ID, sent on every call that doesn't name one: plex.tv refuses some (resources) without it. */
export const setPlexClientId = (id: string) => { defaultClientId = id; };

function plexHeaders(o: { clientId?: string; product?: string; token?: string }): Record<string, string> {
  const h: Record<string, string> = { accept: 'application/json' };
  const clientId = o.clientId ?? defaultClientId;
  if (clientId) h['X-Plex-Client-Identifier'] = clientId;
  if (o.product) h['X-Plex-Product'] = o.product;
  if (o.token) h['X-Plex-Token'] = o.token;
  return h;
}

// --- PIN login -------------------------------------------------------------

export interface PlexPin {
  id: number;
  code: string;
  authUrl: string;
}

/** Start the PIN login flow. Send the user to `authUrl`, then poll `checkPin(id)`. */
export async function createPin(o: PlexClientOptions & { forwardUrl?: string }): Promise<PlexPin> {
  const product = o.product ?? 'MUSE';
  const pin = await requestJson<{ id: number; code: string }>(o.fetch ?? fetch, `${PLEX_TV}/api/v2/pins?strong=true`, {
    method: 'POST',
    headers: plexHeaders({ clientId: o.clientId, product }),
  });
  const params = new URLSearchParams({ clientID: o.clientId, code: pin.code, 'context[device][product]': product });
  if (o.forwardUrl) params.set('forwardUrl', o.forwardUrl);
  return { id: pin.id, code: pin.code, authUrl: `https://app.plex.tv/auth#?${params}` };
}

/** Returns the auth token once the user has approved the PIN, otherwise null. */
export async function checkPin(id: number, o: PlexClientOptions): Promise<string | null> {
  const pin = await requestJson<{ authToken?: string | null }>(o.fetch ?? fetch, `${PLEX_TV}/api/v2/pins/${id}`, {
    headers: plexHeaders({ clientId: o.clientId, product: o.product ?? 'MUSE' }),
  });
  return pin.authToken || null;
}

// --- plex.tv account -------------------------------------------------------

export interface PlexAccount {
  id: number;
  uuid: string;
  username: string;
  email?: string;
  thumb?: string;
}

interface TokenOpts {
  clientId?: string;
  product?: string;
  fetch?: Fetch;
}

const toAccount = (u: Record<string, any>): PlexAccount => ({
  id: u.id,
  uuid: u.uuid,
  username: u.username || u.title,
  email: u.email || undefined,
  thumb: u.thumb || undefined,
});

export async function plexUser(token: string, o: TokenOpts = {}): Promise<PlexAccount> {
  const u = await requestJson<Record<string, any>>(o.fetch ?? fetch, `${PLEX_TV}/api/v2/user`, {
    headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }),
  });
  return toAccount(u);
}

/** Tell plex.tv a legacy token is still in use (Plex may drop device tokens that go quiet). */
export async function plexPing(token: string, o: TokenOpts = {}): Promise<void> {
  await requestJson(o.fetch ?? fetch, `${PLEX_TV}/api/v2/ping`, { headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }) });
}

// --- JWT device sign-in ------------------------------------------------------
// A per-person Ed25519 key is registered with plex.tv once (using a legacy token); after that MUSE signs a short device
// JWT whenever it needs a fresh 7-day Plex token. Plex: developer.plex.tv, "JWT authentication".
const PLEX_CLIENTS = 'https://clients.plex.tv';
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** A new Ed25519 key: the private key as PEM, and the public JWK to register. */
export async function plexDeviceKey(kid: string): Promise<{ privateKeyPem: string; jwk: Record<string, string> }> {
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  return { privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), jwk: { ...pub, kid, alg: 'EdDSA', use: 'sig' } };
}

export async function plexRegisterJwk(token: string, jwk: Record<string, string>, o: TokenOpts & { clientId: string }): Promise<void> {
  await requestJson(o.fetch ?? fetch, `${PLEX_CLIENTS}/api/v2/auth/jwk`, {
    method: 'POST', headers: { ...plexHeaders({ ...o, product: o.product ?? 'MUSE', token }), 'content-type': 'application/json' }, body: JSON.stringify({ jwk }),
  });
}

/** A fresh Plex token (a JWT, good for 7 days) from a device JWT signed with the registered key. */
export async function plexJwtToken(o: TokenOpts & { clientId: string; privateKeyPem: string; kid: string }): Promise<{ token: string; expiresAt: Date }> {
  const f = o.fetch ?? fetch;
  const headers = plexHeaders({ ...o, product: o.product ?? 'MUSE' });
  const { nonce } = await requestJson<{ nonce: string }>(f, `${PLEX_CLIENTS}/api/v2/auth/nonce`, { headers });
  const { sign } = await import('node:crypto');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: o.kid }));
  const body = b64url(JSON.stringify({ nonce, scope: 'username,email,friendly_name,restricted,anonymous,joinedAt', aud: 'plex.tv', iss: o.clientId, iat: now, exp: now + 300 }));
  const jwt = `${head}.${body}.${b64url(sign(null, Buffer.from(`${head}.${body}`), o.privateKeyPem))}`;
  const r = await requestJson<{ auth_token?: string; authToken?: string }>(f, `${PLEX_CLIENTS}/api/v2/auth/token`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ jwt }),
  });
  const token = r.auth_token ?? r.authToken;
  if (!token) throw new Error('Plex gave no token');
  return { token, expiresAt: new Date(Date.now() + 7 * 86_400_000) };
}

/** Users the token's owner shares with (plex.tv friends). */
export async function plexFriends(token: string, o: TokenOpts = {}): Promise<PlexAccount[]> {
  const list = await requestJson<Record<string, any>[]>(o.fetch ?? fetch, `${PLEX_TV}/api/v2/friends`, {
    headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }),
  });
  return list.map(toAccount);
}

/** Members of the owner's Plex Home, including managed users (who have no email or password of their own). The endpoint only speaks XML. */
export async function plexHomeUsers(token: string, o: TokenOpts = {}): Promise<PlexHomeUser[]> {
  const url = `${PLEX_TV}/api/home/users`;
  const res = await (o.fetch ?? fetch)(url, { headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }), signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new HttpError(res.status, url, await res.text());
  return [...(await res.text()).matchAll(/<User\b([^>]*)>/g)].map(([, attrs]) => {
    const a = xmlAttrs(attrs!);
    return {
      ...toAccount({ ...a, id: Number(a.id) }), managed: a.restricted === '1' || !a.email,
      admin: a.admin === '1', pin: a.protected === '1', restrictionProfile: a.restrictionProfile || undefined,
    };
  });
}
export type PlexHomeUser = PlexAccount & { managed: boolean; admin: boolean; pin: boolean; restrictionProfile?: string };

/** Switch to another profile in the token's Plex Home (with its PIN if it has one): that profile's own token. plex.tv checks the PIN (401 when wrong). */
export async function plexHomeSwitch(token: string, userId: number, pin?: string, o: TokenOpts = {}): Promise<string> {
  const xml = await plexTvXml(token, `/api/home/users/${userId}/switch${pin ? `?${new URLSearchParams({ pin })}` : ''}`, o, 'POST');
  const a = xmlAttrs(/<user\b([^>]*)>/i.exec(xml)?.[1] ?? '');
  const t = a.authenticationToken || a.authToken;
  if (!t) throw new Error('Plex gave no token for that profile');
  return t;
}

// ponytail: attribute regexes, not an XML parser; plex.tv's old /api endpoints answer in flat, predictable XML.
const xmlAttrs = (attrs: string): Record<string, string> =>
  Object.fromEntries([...attrs.matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k!, v!.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')]));

/** A call to one of plex.tv's old /api endpoints, which answer in XML: the reply's text. */
async function plexTvXml(token: string, path: string, o: TokenOpts, method = 'GET', body?: unknown) {
  const url = `${PLEX_TV}${path}`;
  const headers = { ...plexHeaders({ ...o, product: o.product ?? 'MUSE', token }), accept: 'application/xml', ...(body ? { 'content-type': 'application/json' } : {}) };
  const res = await (o.fetch ?? fetch)(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new HttpError(res.status, url, await res.text());
  return res.text();
}

// --- Sharing the owner's server ------------------------------------------------
// plex.tv's sharing API (undocumented; the shapes python-plexapi uses). Library IDs here are plex.tv's own, not the
// server's section keys: plexServerLibraries maps one to the other.

export interface PlexServerLibrary { id: string; key: string; title: string; type: string }
export interface PlexShare { id: string; userId: number; username: string; email?: string; pending: boolean; libraryKeys: string[] }
export interface PlexSharingSettings {
  allowSync?: boolean;
  allowChannels?: boolean;
  allowSubtitleAdmin?: boolean;
  allowCameraUpload?: boolean;
  filterMovies?: string;
  filterTelevision?: string;
  filterMusic?: string;
}

function toSharingSettingsPayload(s?: PlexSharingSettings): Record<string, string | number> {
  if (!s) return {};
  const out: Record<string, string | number> = {};
  if (s.allowSync !== undefined) out.allowSync = s.allowSync ? '1' : '0';
  if (s.allowChannels !== undefined) out.allowChannels = s.allowChannels ? '1' : '0';
  if (s.allowSubtitleAdmin !== undefined) out.allowSubtitleAdmin = s.allowSubtitleAdmin ? '1' : '0';
  if (s.allowCameraUpload !== undefined) out.allowCameraUpload = s.allowCameraUpload ? '1' : '0';
  if (s.filterMovies !== undefined) out.filterMovies = s.filterMovies;
  if (s.filterTelevision !== undefined) out.filterTelevision = s.filterTelevision;
  if (s.filterMusic !== undefined) out.filterMusic = s.filterMusic;
  return out;
}

/** The libraries on one of the owner's servers, with the plex.tv ID each is shared by. */
export async function plexServerLibraries(token: string, machineId: string, o: TokenOpts = {}): Promise<PlexServerLibrary[]> {
  const xml = await plexTvXml(token, `/api/servers/${encodeURIComponent(machineId)}`, o);
  return [...xml.matchAll(/<Section\b([^>]*?)\/?>/g)].map(([, attrs]) => {
    const a = xmlAttrs(attrs!);
    return { id: a.id!, key: a.key!, title: a.title ?? '', type: a.type ?? '' };
  });
}

/** Everyone the server is shared with (accepted or still invited), and which libraries (by section key) each can see. */
export async function plexShares(token: string, machineId: string, o: TokenOpts = {}): Promise<PlexShare[]> {
  const xml = await plexTvXml(token, `/api/servers/${encodeURIComponent(machineId)}/shared_servers`, o);
  return [...xml.matchAll(/<SharedServer\b([^>]*)>([\s\S]*?)<\/SharedServer>|<SharedServer\b([^>]*?)\/>/g)].map((m) => {
    const a = xmlAttrs(m[1] ?? m[3]!);
    const sections = [...(m[2] ?? '').matchAll(/<Section\b([^>]*?)\/?>/g)].map(([, s]) => xmlAttrs(s!));
    return {
      id: a.id!, userId: Number(a.userID), username: a.username || a.invitedEmail || a.email || '', email: a.email || a.invitedEmail || undefined,
      pending: !Number(a.acceptedAt), libraryKeys: sections.filter((s) => s.shared === '1').map((s) => s.key!),
    };
  });
}

/** Share the server: with a Plex account already known (its user ID) or by email (plex.tv emails them an invite). */
export async function plexShare(
  token: string,
  machineId: string,
  to: { userId: number } | { email: string },
  libraryIds: string[],
  o: TokenOpts & { sharingSettings?: PlexSharingSettings } = {},
): Promise<void> {
  await plexTvXml(token, `/api/servers/${encodeURIComponent(machineId)}/shared_servers`, o, 'POST', {
    server_id: machineId,
    shared_server: { library_section_ids: libraryIds.map(Number), ...('userId' in to ? { invited_id: to.userId } : { invited_email: to.email }) },
    sharing_settings: toSharingSettingsPayload(o.sharingSettings),
  });
}

/** Change which libraries a share includes (plex.tv PUT /shared_servers only updates libraries; use plexUpdateFriendSettings for sharing_settings). */
export async function plexUpdateShare(
  token: string,
  machineId: string,
  shareId: string,
  libraryIds: string[],
  o: TokenOpts = {},
): Promise<void> {
  await plexTvXml(token, `/api/servers/${encodeURIComponent(machineId)}/shared_servers/${encodeURIComponent(shareId)}`, o, 'PUT', {
    server_id: machineId,
    shared_server: { library_section_ids: libraryIds.map(Number) },
  });
}

/** Updates granular sharing settings (allowSync, content/label filters) for an existing accepted Plex friend (`PUT /api/friends/{userId}`). */
export async function plexUpdateFriendSettings(
  token: string,
  userId: number,
  sharingSettings: PlexSharingSettings,
  o: TokenOpts = {},
): Promise<void> {
  const params = toSharingSettingsPayload(sharingSettings);
  if (!Object.keys(params).length) return;
  await plexTvXml(token, `/api/friends/${encodeURIComponent(String(userId))}${query(params)}`, o, 'PUT');
}

/** Stop sharing the server with them (or withdraw the invite). Their Plex account and friendship are left alone. */
export async function plexUnshare(token: string, machineId: string, shareId: string, o: TokenOpts = {}): Promise<void> {
  await plexTvXml(token, `/api/servers/${encodeURIComponent(machineId)}/shared_servers/${encodeURIComponent(shareId)}`, o, 'DELETE');
}

/** Lists the webhook URLs currently registered on the Plex Pass user's plex.tv account. */
export async function plexWebhooks(token: string, o: TokenOpts = {}): Promise<string[]> {
  const list = await requestJson<{ url?: string }[]>(o.fetch ?? fetch, `${PLEX_TV}/api/v2/user/webhooks`, {
    headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }),
  });
  return (Array.isArray(list) ? list : []).map((w) => String(w?.url ?? '')).filter(Boolean);
}

/** Replaces the webhook URLs registered on the Plex Pass user's plex.tv account (preserves others by merging first). */
export async function plexSetWebhooks(token: string, urls: string[], o: TokenOpts = {}): Promise<string[]> {
  const form = new URLSearchParams();
  if (urls.length === 0) form.append('urls[]', '');
  else for (const u of urls) form.append('urls[]', u);
  const res = await requestJson<{ url?: string }[]>(o.fetch ?? fetch, `${PLEX_TV}/api/v2/user/webhooks`, {
    method: 'POST',
    headers: { ...plexHeaders({ ...o, product: o.product ?? 'MUSE', token }), 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  return (Array.isArray(res) ? res : []).map((w) => String(w?.url ?? '')).filter(Boolean);
}

export interface PlexConnection {
  uri: string;
  protocol: string;
  local: boolean;
  relay: boolean;
}

export interface PlexResource {
  name: string;
  clientIdentifier: string;
  owned: boolean;
  accessToken?: string;
  connections: PlexConnection[];
}

const connectionRank = (c: PlexConnection) => (c.relay ? 4 : 0) + (c.local ? 0 : 2) + (c.protocol === 'https' ? 0 : 1);

/** Servers on the account; each server's connections sorted best-first: local over remote, https over http, relay last. */
export async function plexResources(token: string, o: TokenOpts = {}): Promise<PlexResource[]> {
  const list = await requestJson<Record<string, any>[]>(o.fetch ?? fetch, `${PLEX_TV}/api/v2/resources?includeHttps=1&includeRelay=1`, {
    headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }),
  });
  return list
    .filter((r) => String(r.provides ?? '').split(',').includes('server'))
    .map((r) => ({
      name: r.name,
      clientIdentifier: r.clientIdentifier,
      owned: Boolean(r.owned),
      accessToken: r.accessToken || undefined,
      connections: ((r.connections ?? []) as Record<string, any>[])
        .map((c) => ({ uri: c.uri, protocol: c.protocol, local: Boolean(c.local), relay: Boolean(c.relay) }))
        .sort((a, b) => connectionRank(a) - connectionRank(b)),
    }));
}

/**
 * Tries every address at once and returns the first one, in the given order, that answers as this server
 * (`machineId`, when given). Undefined if none answer within `timeoutMs`.
 */
export async function findPlexConnection(uris: string[], token: string, o: TokenOpts & { machineId?: string; timeoutMs?: number } = {}): Promise<string | undefined> {
  const answers = await Promise.allSettled(uris.map(async (uri) => {
    const mc = (await requestJson<{ MediaContainer?: { machineIdentifier?: string } }>(o.fetch ?? fetch, `${trimSlash(uri)}/identity`, {
      headers: plexHeaders({ clientId: o.clientId, product: o.product ?? 'MUSE', token }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
    }))?.MediaContainer;
    if (o.machineId && mc?.machineIdentifier !== o.machineId) throw new Error('A different server answered');
  }));
  const i = answers.findIndex((a) => a.status === 'fulfilled');
  return i < 0 ? undefined : trimSlash(uris[i]!);
}

// --- Plex Media Server -----------------------------------------------------

export interface PlexItem {
  ratingKey: string;
  type: string;
  title: string;
  year?: number;
  guid?: string;
  aliases: Alias[];
  parentRatingKey?: string;
  grandparentRatingKey?: string;
  parentTitle?: string;
  grandparentTitle?: string;
  index?: number;
  parentIndex?: number;
  addedAt?: number;
  updatedAt?: number;
  /** Milliseconds. */
  duration?: number;
  /** Watch state of the token's user. */
  viewCount: number;
  lastViewedAt?: number;
  /** The token's user's rating, 1–10. */
  userRating?: number;
  /** Critic/audience rating from Plex metadata (0–10). */
  rating?: number;
  /** Content/age rating (e.g. "PG-13", "TV-MA"). */
  contentRating?: string;
  summary?: string;
  files: string[];
}

export interface PlexCollection {
  ratingKey: string;
  title: string;
  subtype?: string;
  childCount: number;
}

export interface PlexTrackStream {
  id: string;
  streamType: 'video' | 'audio' | 'subtitle';
  codec?: string;
  language?: string;
  languageCode?: string;
  title?: string;
  displayTitle?: string;
  default?: boolean;
  forced?: boolean;
  channels?: number;
  hdr?: string;
  /** True for image-based subtitle formats (PGS/VOBSUB/DVBSUB) or ASS that frequently trigger video burn-in transcodes. */
  burnRisk?: boolean;
}

export interface PlexMediaPart {
  id: string;
  file?: string;
  size?: number;
  container?: string;
  duration?: number;
  videoResolution?: string;
  videoCodec?: string;
  audioCodec?: string;
  audioChannels?: number;
  bitrate?: number;
  accessible: boolean;
  exists: boolean;
  streams: PlexTrackStream[];
}

export interface PlexMediaInfo {
  ratingKey: string;
  type: string;
  title: string;
  titleSort?: string;
  editionTitle?: string;
  summary?: string;
  thumb?: string;
  art?: string;
  librarySectionID?: string;
  unavailable: boolean;
  /** True when at least one part is missing or inaccessible (even if another version remains playable). */
  hasMissingParts?: boolean;
  analyzed: boolean;
  /** Intro/credits skip-marker presence when reported by the server. */
  markers?: { hasIntro: boolean; hasCredits: boolean; count: number };
  /** Custom Plex labels applied to this item. */
  labels?: string[];
  media: PlexMediaPart[];
}

export interface PlexActivity {
  uuid: string;
  type: string;
  title: string;
  subtitle?: string;
  progress: number;
  cancellable: boolean;
}

export interface PlexArtwork {
  key: string;
  ratingKey?: string;
  thumb: string;
  provider?: string;
  selected: boolean;
}

export interface PlexResourceSample {
  at: number;
  hostCpuUtilization: number;
  processCpuUtilization: number;
  hostMemoryUtilization: number;
  processMemoryUtilization: number;
}

export interface PlexBandwidthSample {
  at: number;
  accountId: string;
  lan: boolean;
  bytes: number;
}

export interface PlexUpdateStatus {
  updateAvailable: boolean;
  version?: string;
  releaseDate?: number;
  extraInfo?: string;
}

export interface PlexSection {
  key: string;
  title: string;
  type: string;
  agent?: string;
  locations: string[];
  /** Unix seconds; changes whenever Plex adds, removes or updates something in the section. */
  updatedAt?: number;
}

export interface PlexStreamInfo {
  /** Plex's Session.id (UUID) used by /status/sessions/terminate. */
  sessionId?: string;
  /** Bandwidth in kbps, as reported by Plex. */
  bandwidth?: number;
  location?: 'lan' | 'wan';
  relayed?: boolean;
  videoDecision?: string;
  audioDecision?: string;
  subtitleDecision?: string;
  videoCodec?: string;
  audioCodec?: string;
  videoResolution?: string;
  audioChannels?: number;
  transcodeVideoCodec?: string;
  transcodeAudioCodec?: string;
  transcodeResolution?: string;
  transcodeHw?: boolean;
  /** Realtime transcode speed multiplier (Plex TranscodeSession.speed; < 1.0 indicates buffering). */
  transcodeSpeed?: number;
  transcodeThrottled?: boolean;
  /** Transcode buffer/completion progress (0–100). */
  transcodeProgress?: number;
  transcodeHwDecoder?: string;
  transcodeHwEncoder?: string;
  /** Why Jellyfin/Emby is transcoding (e.g. ContainerNotSupported, SubtitleCodecNotSupported). */
  transcodeReasons?: string[];
  container?: string;
  ip?: string;
}

export interface PlexSession {
  /** Plex's key for this stream; reused after a restart, so pair it with the item and start time. */
  sessionKey: string;
  /** What /status/sessions/terminate takes. */
  sessionId?: string;
  ratingKey: string;
  type: string;
  title: string;
  showTitle?: string;
  albumTitle?: string;
  season?: number;
  episode?: number;
  aliases: Alias[];
  user?: { id: string; title: string; thumb?: string };
  state?: string;
  viewOffset?: number;
  duration?: number;
  /** How the stream reaches the player. */
  decision: 'direct play' | 'direct stream' | 'transcode';
  player: { title?: string; product?: string; platform?: string; address?: string; local?: boolean };
  stream?: PlexStreamInfo;
}

/** One finished view in Plex's own history (no length, pauses or player). */
export interface PlexHistoryEntry {
  historyKey: string;
  ratingKey: string;
  type: string;
  title: string;
  showTitle?: string;
  albumTitle?: string;
  season?: number;
  episode?: number;
  accountId: string;
  viewedAt: number;
}

/** Combined decision for a stream: transcode if video or audio is, direct stream if either is copied, else direct play. */
export function streamDecision(t?: { videoDecision?: string; audioDecision?: string }): PlexSession['decision'] {
  if (!t) return 'direct play';
  if (t.videoDecision === 'transcode' || t.audioDecision === 'transcode') return 'transcode';
  return 'direct stream';
}

export interface PlexPage<T> {
  items: T[];
  offset: number;
  total: number;
}

export interface PlexMatchCandidate {
  guid: string;
  name: string;
  year?: number;
  score?: number;
  thumb?: string;
  summary?: string;
}

export function toPlexItem(m: Record<string, any>): PlexItem {
  const files: string[] = [];
  for (const media of m.Media ?? []) for (const part of media.Part ?? []) if (part.file) files.push(part.file);
  return {
    ratingKey: String(m.ratingKey),
    type: m.type,
    title: m.title,
    year: m.year,
    guid: m.guid,
    aliases: parseGuids(m),
    parentRatingKey: m.parentRatingKey !== undefined ? String(m.parentRatingKey) : undefined,
    grandparentRatingKey: m.grandparentRatingKey !== undefined ? String(m.grandparentRatingKey) : undefined,
    parentTitle: m.parentTitle,
    grandparentTitle: m.grandparentTitle,
    index: m.index,
    parentIndex: m.parentIndex,
    addedAt: m.addedAt,
    updatedAt: m.updatedAt,
    duration: m.duration,
    viewCount: Number(m.viewCount ?? 0),
    lastViewedAt: m.lastViewedAt,
    userRating: m.userRating === undefined ? undefined : Number(m.userRating),
    ...(typeof (m.audienceRating ?? m.rating) === 'number' && Number.isFinite(Number(m.audienceRating ?? m.rating)) && Number(m.audienceRating ?? m.rating) > 0
      ? { rating: Math.round(Number(m.audienceRating ?? m.rating) * 10) / 10 }
      : {}),
    ...(typeof m.contentRating === 'string' && m.contentRating.trim() ? { contentRating: m.contentRating.trim() } : {}),
    ...(typeof m.summary === 'string' && m.summary.trim() ? { summary: m.summary.trim() } : {}),
    files,
  };
}

export class PlexServer {
  readonly url: string;
  readonly #token: string;
  readonly #fetch: Fetch;
  readonly #clientId?: string;
  readonly #product: string;

  constructor(o: { url: string; token: string; clientId?: string; product?: string; fetch?: Fetch }) {
    this.url = trimSlash(o.url);
    this.#token = o.token;
    this.#fetch = o.fetch ?? fetch;
    this.#clientId = o.clientId;
    this.#product = o.product ?? 'MUSE';
  }

  #headers(extra: Record<string, string> = {}) {
    return { ...plexHeaders({ clientId: this.#clientId, product: this.#product, token: this.#token }), ...extra };
  }

  async #get(path: string, extra?: Record<string, string>): Promise<Record<string, any>> {
    const body = await requestJson<{ MediaContainer?: Record<string, any> }>(this.#fetch, this.url + path, { headers: this.#headers(extra) });
    return body?.MediaContainer ?? {};
  }

  async identity(): Promise<{ machineIdentifier: string; version: string }> {
    const mc = await this.#get('/identity');
    return { machineIdentifier: mc.machineIdentifier, version: mc.version };
  }

  async sections(): Promise<PlexSection[]> {
    const mc = await this.#get('/library/sections');
    return ((mc.Directory ?? []) as Record<string, any>[]).map((d) => ({
      key: String(d.key),
      title: d.title,
      type: d.type,
      agent: d.agent,
      locations: ((d.Location ?? []) as { path: string }[]).map((l) => l.path),
      ...(d.updatedAt ? { updatedAt: d.updatedAt } : {}),
    }));
  }

  /** One page of a section, paged with X-Plex-Container-Start/Size. */
  /** `watched`: only what the token's user has watched (`unwatched=0`). `addedSince`/`updatedSince`: Unix seconds delta filter (`>>=`). */
  async items(
    sectionKey: string,
    o: { type?: PlexType; offset?: number; size?: number; watched?: boolean; addedSince?: number; updatedSince?: number; duplicate?: boolean } = {},
  ): Promise<PlexPage<PlexItem>> {
    const offset = o.offset ?? 0;
    const size = o.size ?? 200;
    let qs = query({
      type: o.type ? PLEX_TYPE[o.type] : undefined,
      includeGuids: 1,
      unwatched: o.watched ? 0 : undefined,
      duplicate: o.duplicate ? 1 : undefined,
    });
    if (o.addedSince !== undefined && Number.isFinite(o.addedSince)) {
      qs += `${qs ? '&' : '?'}addedAt>>=${Math.floor(o.addedSince)}`;
    }
    if (o.updatedSince !== undefined && Number.isFinite(o.updatedSince)) {
      qs += `${qs ? '&' : '?'}updatedAt>>=${Math.floor(o.updatedSince)}`;
    }
    const mc = await this.#get(`/library/sections/${encodeURIComponent(sectionKey)}/all${qs}`, {
      'X-Plex-Container-Start': String(offset),
      'X-Plex-Container-Size': String(size),
    });
    const items = ((mc.Metadata ?? []) as Record<string, any>[]).map(toPlexItem);
    return { items, offset, total: Number(mc.totalSize ?? offset + items.length) };
  }

  /** Every item in a section, page by page. */
  async *allItems(
    sectionKey: string,
    o: { type?: PlexType; size?: number; watched?: boolean; addedSince?: number; updatedSince?: number; duplicate?: boolean } = {},
  ): AsyncGenerator<PlexItem> {
    for (let offset = 0; ; ) {
      const page = await this.items(sectionKey, { ...o, offset });
      yield* page.items;
      offset += page.items.length;
      if (page.items.length === 0 || offset >= page.total) return;
    }
  }

  /** All episodes of a show (its grandchildren). */
  async allEpisodes(showRatingKey: string): Promise<PlexItem[]> {
    const mc = await this.#get(`/library/metadata/${encodeURIComponent(showRatingKey)}/allLeaves?includeGuids=1`);
    return ((mc.Metadata ?? []) as Record<string, any>[]).map(toPlexItem);
  }

  async item(ratingKey: string): Promise<PlexItem | null> {
    const mc = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}?includeGuids=1`);
    const m = (mc.Metadata ?? [])[0];
    return m ? toPlexItem(m) : null;
  }

  /** Partial scan of one folder. Without a path, scans the whole section. */
  async refreshPath(sectionKey: string, path?: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/sections/${encodeURIComponent(sectionKey)}/refresh${query({ path })}`, {
      headers: this.#headers(),
    });
  }

  async sessions(): Promise<PlexSession[]> {
    const mc = await this.#get('/status/sessions');
    return ((mc.Metadata ?? []) as Record<string, any>[]).map((m) => {
      const media = (m.Media ?? [])[0] as Record<string, any> | undefined;
      const part = (media?.Part ?? [])[0] as Record<string, any> | undefined;
      const streams = (part?.Stream ?? []) as Record<string, any>[];
      const vStream = streams.find((x) => x.streamType === 1);
      const aStream = streams.find((x) => x.streamType === 2 && x.selected) ?? streams.find((x) => x.streamType === 2);
      const sStream = streams.find((x) => x.streamType === 3 && x.selected);
      const t = m.TranscodeSession as Record<string, any> | undefined;
      const sessionId = m.Session?.id ? String(m.Session.id) : undefined;
      const loc = m.Session?.location === 'lan' || m.Session?.location === 'wan' ? m.Session.location : (m.Player?.local === true ? 'lan' : m.Player?.local === false ? 'wan' : undefined);
      const plexBool = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
      const plexNum = (v: unknown) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
      const tSpeed = plexNum(t?.speed);
      const tProgress = plexNum(t?.progress);
      const stream: PlexStreamInfo = {
        ...(sessionId ? { sessionId } : {}),
        ...(typeof m.Session?.bandwidth === 'number' ? { bandwidth: m.Session.bandwidth } : {}),
        ...(loc ? { location: loc } : {}),
        ...(m.Player?.relayed !== undefined ? { relayed: plexBool(m.Player.relayed) } : {}),
        ...(t?.videoDecision || vStream?.decision ? { videoDecision: t?.videoDecision ?? vStream?.decision } : {}),
        ...(t?.audioDecision || aStream?.decision ? { audioDecision: t?.audioDecision ?? aStream?.decision } : {}),
        ...(sStream?.decision ? { subtitleDecision: sStream.decision } : {}),
        ...(media?.videoCodec || vStream?.codec ? { videoCodec: String(media?.videoCodec ?? vStream?.codec) } : {}),
        ...(media?.audioCodec || aStream?.codec ? { audioCodec: String(media?.audioCodec ?? aStream?.codec) } : {}),
        ...(media?.videoResolution ? { videoResolution: String(media.videoResolution) } : {}),
        ...(media?.audioChannels ? { audioChannels: Number(media.audioChannels) } : {}),
        ...(t?.videoCodec ? { transcodeVideoCodec: String(t.videoCodec) } : {}),
        ...(t?.audioCodec ? { transcodeAudioCodec: String(t.audioCodec) } : {}),
        ...(t?.height ? { transcodeResolution: `${t.height}p` } : {}),
        ...(t ? { transcodeHw: Boolean(t.transcodeHwFullPipeline || t.transcodeHwDecoding || t.transcodeHwEncoding) } : {}),
        ...(tSpeed !== undefined ? { transcodeSpeed: tSpeed } : {}),
        ...(t?.throttled !== undefined ? { transcodeThrottled: plexBool(t.throttled) } : {}),
        ...(tProgress !== undefined ? { transcodeProgress: tProgress } : {}),
        ...(t?.transcodeHwDecodingTitle ? { transcodeHwDecoder: String(t.transcodeHwDecodingTitle) } : {}),
        ...(t?.transcodeHwEncodingTitle ? { transcodeHwEncoder: String(t.transcodeHwEncodingTitle) } : {}),
        ...(media?.container ? { container: String(media.container) } : {}),
        ...(m.Player?.address ? { ip: String(m.Player.address) } : {}),
      };
      return {
        sessionKey: String(m.sessionKey ?? m.Session?.id ?? m.ratingKey),
        ...(sessionId ? { sessionId } : {}),
        ratingKey: String(m.ratingKey),
        type: m.type,
        title: m.title,
        showTitle: m.grandparentTitle,
        ...(m.type === 'track' && m.parentTitle ? { albumTitle: m.parentTitle } : {}),
        season: m.parentIndex,
        episode: m.index,
        aliases: parseGuids(m),
        user: m.User ? { id: String(m.User.id), title: m.User.title, ...(m.User.thumb ? { thumb: m.User.thumb } : {}) } : undefined,
        state: m.Player?.state,
        viewOffset: m.viewOffset,
        duration: m.duration,
        decision: streamDecision(t),
        player: { title: m.Player?.title, product: m.Player?.product, platform: m.Player?.platform, address: m.Player?.address, local: m.Player?.local === undefined ? undefined : Boolean(m.Player.local) },
        stream,
      };
    });
  }

  // --- Collections (shapes as python-plexapi uses them) ---
  #uri = (machineId: string, keys: string[]) => `server://${machineId}/com.plexapp.plugins.library/library/metadata/${keys.join(',')}`;

  /** Collections in a library section. */
  async collections(sectionKey: string): Promise<PlexCollection[]> {
    const mc = await this.#get(`/library/sections/${encodeURIComponent(sectionKey)}/collections`);
    return ((mc.Metadata ?? []) as Record<string, any>[]).map((c) => ({
      ratingKey: String(c.ratingKey),
      title: String(c.title ?? ''),
      subtype: c.subtype,
      childCount: Number(c.childCount ?? 0),
    }));
  }

  /** A new (non-smart) collection in a library, with these items in it; returns its rating key. */
  async createCollection(o: { machineId: string; sectionKey: string; type: 'movie' | 'show' | 'album'; title: string; keys: string[] }): Promise<string> {
    const body = await requestJson<{ MediaContainer?: { Metadata?: { ratingKey: string | number }[] } }>(this.#fetch,
      `${this.url}/library/collections${query({ type: PLEX_TYPE[o.type], title: o.title, smart: 0, sectionId: o.sectionKey, uri: this.#uri(o.machineId, o.keys) })}`,
      { method: 'POST', headers: this.#headers() });
    const key = body?.MediaContainer?.Metadata?.[0]?.ratingKey;
    if (key === undefined) throw new Error('Plex didn’t say which collection it made');
    return String(key);
  }

  /** The rating keys in a collection, or null when it's gone (deleted in Plex). */
  async collectionItems(ratingKey: string): Promise<string[] | null> {
    try {
      const mc = await this.#get(`/library/collections/${encodeURIComponent(ratingKey)}/children`);
      return ((mc.Metadata ?? []) as { ratingKey: string | number }[]).map((m) => String(m.ratingKey));
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null;
      throw e;
    }
  }

  async addToCollection(ratingKey: string, machineId: string, keys: string[]): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/collections/${encodeURIComponent(ratingKey)}/items${query({ uri: this.#uri(machineId, keys) })}`, { method: 'PUT', headers: this.#headers() });
  }

  async removeFromCollection(ratingKey: string, itemKey: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/collections/${encodeURIComponent(ratingKey)}/items/${encodeURIComponent(itemKey)}`, { method: 'DELETE', headers: this.#headers() });
  }

  async deleteCollection(ratingKey: string): Promise<void> {
    try {
      await requestJson(this.#fetch, `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}`, { method: 'DELETE', headers: this.#headers() });
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e; // already gone
    }
  }

  /** The video playlists of the account whose token this is. */
  async videoPlaylists(): Promise<{ ratingKey: string; title: string }[]> {
    const mc = await this.#get('/playlists?playlistType=video');
    return ((mc.Metadata ?? []) as { ratingKey: string | number; title?: string }[]).map((p) => ({ ratingKey: String(p.ratingKey), title: String(p.title ?? '') }));
  }

  /** The rating keys in a playlist, in its order (one listed twice stays twice). A smart playlist answers what it holds now. */
  async playlistItems(ratingKey: string): Promise<string[]> {
    const mc = await this.#get(`/playlists/${encodeURIComponent(ratingKey)}/items`);
    return ((mc.Metadata ?? []) as { ratingKey: string | number }[]).map((m) => String(m.ratingKey));
  }

  /** Creates an audio playlist in Plex from rating keys (tracks or albums); returns its rating key. */
  async createAudioPlaylist(o: { machineId: string; title: string; keys: string[] }): Promise<string> {
    const body = await requestJson<{ MediaContainer?: { Metadata?: { ratingKey: string | number }[] } }>(
      this.#fetch,
      `${this.url}/playlists${query({ type: 'audio', title: o.title, smart: 0, uri: this.#uri(o.machineId, o.keys) })}`,
      { method: 'POST', headers: this.#headers() },
    );
    const key = body?.MediaContainer?.Metadata?.[0]?.ratingKey;
    if (key === undefined) throw new Error('Plex didn’t return a playlist ID');
    return String(key);
  }

  /**
   * Replaces items in an existing Plex audio playlist without clearing existing entries until Plex accepts the
   * replacement tracks. Returns the active playlist ratingKey; when `opts.title` is supplied and the stored playlist
   * returns 404 (deleted in Plex), recreates the playlist and returns its new ratingKey. Passing an empty `keys`
   * array deliberately clears the playlist.
   */
  async replaceAudioPlaylist(
    ratingKey: string,
    machineId: string,
    keys: string[],
    opts: { title?: string } = {},
  ): Promise<string> {
    const encoded = encodeURIComponent(ratingKey);
    if (!keys.length) {
      try {
        await requestJson(this.#fetch, `${this.url}/playlists/${encoded}/items`, { method: 'DELETE', headers: this.#headers() });
      } catch (e) {
        if (e instanceof HttpError && e.status === 404) return ratingKey;
        throw e;
      }
      return ratingKey;
    }

    let existing: { ratingKey?: string | number; playlistItemID?: string | number }[];
    try {
      const mc = await this.#get(`/playlists/${encoded}/items`);
      existing = (mc.Metadata ?? []) as { ratingKey?: string | number; playlistItemID?: string | number }[];
    } catch (e) {
      if (e instanceof HttpError && e.status === 404 && opts.title) {
        return this.createAudioPlaylist({ machineId, title: opts.title, keys });
      }
      throw e;
    }

    if (existing.length === keys.length && existing.every((m, i) => String(m.ratingKey) === keys[i])) {
      return ratingKey;
    }

    if (existing.some((m) => m.playlistItemID === undefined) && opts.title) {
      const nextKey = await this.createAudioPlaylist({ machineId, title: opts.title, keys });
      await this.deletePlaylist(ratingKey).catch(() => undefined);
      return nextKey;
    }

    try {
      await requestJson(this.#fetch, `${this.url}/playlists/${encoded}/items${query({ uri: this.#uri(machineId, keys) })}`, {
        method: 'PUT',
        headers: this.#headers(),
      });
    } catch (e) {
      if (e instanceof HttpError && e.status === 404 && opts.title) {
        return this.createAudioPlaylist({ machineId, title: opts.title, keys });
      }
      throw e;
    }

    for (const item of existing) {
      if (item.playlistItemID === undefined) continue;
      try {
        await requestJson(this.#fetch, `${this.url}/playlists/${encoded}/items/${encodeURIComponent(String(item.playlistItemID))}`, {
          method: 'DELETE',
          headers: this.#headers(),
        });
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
      }
    }
    return ratingKey;
  }

  async deletePlaylist(ratingKey: string): Promise<void> {
    try {
      await requestJson(this.#fetch, `${this.url}/playlists/${encodeURIComponent(ratingKey)}`, { method: 'DELETE', headers: this.#headers() });
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    }
  }

  /** Show a collection on the library's Recommended tab and on Home, for the owner and the people it's shared with. */
  async promoteCollection(sectionKey: string, ratingKey: string): Promise<void> {
    const base = `${this.url}/hubs/sections/${encodeURIComponent(sectionKey)}/manage`;
    await requestJson(this.#fetch, `${base}${query({ metadataItemId: ratingKey })}`, { method: 'POST', headers: this.#headers() });
    await requestJson(this.#fetch, `${base}/${encodeURIComponent(`custom.collection.${sectionKey}.${ratingKey}`)}${query({ promotedToRecommended: 1, promotedToOwnHome: 1, promotedToSharedHome: 1 })}`,
      { method: 'PUT', headers: this.#headers() });
  }

  /** End a stream; the player shows `reason`. Plex only allows this on servers with Plex Pass. */
  async terminate(sessionId: string, reason: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/status/sessions/terminate${query({ sessionId, reason })}`, { headers: this.#headers() });
  }

  /** Where an item's end credits start (ms), from Plex's credits marker, if it has one. */
  async creditsAt(ratingKey: string): Promise<number | undefined> {
    const mc = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}?includeMarkers=1`);
    const markers = ((mc.Metadata?.[0]?.Marker ?? []) as { type?: string; startTimeOffset?: number }[]).filter((m) => m.type === 'credits' && typeof m.startTimeOffset === 'number');
    return markers.length ? Math.min(...markers.map((m) => m.startTimeOffset!)) : undefined;
  }

  /** Plex's own history of finished views, every account, oldest first, from `since` (Unix seconds). */
  async *history(o: { since?: number; size?: number; maxPages?: number } = {}): AsyncGenerator<PlexHistoryEntry> {
    const size = Math.max(1, o.size ?? 200);
    const maxPages = o.maxPages ?? 500;
    for (let offset = 0, page = 0; page < maxPages; page++) {
      const mc = await this.#get(`/status/sessions/history/all?sort=viewedAt:asc${o.since ? `&viewedAt>=${o.since}` : ''}`, {
        'X-Plex-Container-Start': String(offset),
        'X-Plex-Container-Size': String(size),
      });
      const rows = (mc.Metadata ?? []) as Record<string, any>[];
      for (const m of rows) {
        yield {
          historyKey: String(m.historyKey ?? `${m.ratingKey}:${m.viewedAt}:${m.accountID}`), ratingKey: String(m.ratingKey), type: m.type, title: m.title,
          showTitle: m.grandparentTitle, ...(m.type === 'track' && m.parentTitle ? { albumTitle: m.parentTitle } : {}), season: m.parentIndex, episode: m.index, accountId: String(m.accountID), viewedAt: Number(m.viewedAt),
        };
      }
      if (rows.length === 0) return;
      offset += rows.length;
      const total = typeof mc.totalSize === 'number' && Number.isFinite(mc.totalSize) ? mc.totalSize : undefined;
      if (total !== undefined ? offset >= total : rows.length < size) return;
    }
  }

  /** Accounts the server knows, by its own account IDs (1 is the owner). */
  async accounts(): Promise<{ id: string; name: string; thumb?: string }[]> {
    const mc = await this.#get('/accounts');
    return ((mc.Account ?? []) as Record<string, any>[]).map((a) => ({ id: String(a.id), name: a.name, thumb: a.thumb || undefined }));
  }

  /** Watch state of the token's user for one item. */
  /** Mark an item watched or unwatched for the token's owner (a show or season marks every episode in it). */
  async setWatched(ratingKey: string, watched: boolean): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/:/${watched ? 'scrobble' : 'unscrobble'}${query({ identifier: 'com.plexapp.plugins.library', key: ratingKey })}`, {
      headers: this.#headers(),
    });
  }

  /** Rate an item 1–10 as the token's account (5 stars, halves allowed); null clears it. */
  async setRating(ratingKey: string, rating: number | null): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/:/rate${query({ key: ratingKey, identifier: 'com.plexapp.plugins.library', rating: rating ?? -1 })}`, { method: 'PUT', headers: this.#headers() });
  }

  async watchState(ratingKey: string): Promise<{ viewCount: number; lastViewedAt?: number } | null> {
    const it = await this.item(ratingKey);
    return it ? { viewCount: it.viewCount, lastViewedAt: it.lastViewedAt } : null;
  }

  /** Shared users of the server owner (via plex.tv). */
  users(): Promise<PlexAccount[]> {
    return plexFriends(this.#token, { clientId: this.#clientId, product: this.#product, fetch: this.#fetch });
  }

  // --- Media stream inspection & item actions ---

  /** Full analyzed media/part/stream breakdown for a single item (video HDR, audio, subtitles, markers, labels, accessibility). */
  async mediaInfo(ratingKey: string): Promise<PlexMediaInfo | null> {
    const mc = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}?includeGuids=1&checkFiles=1&includeMarkers=1`);
    const m = (mc.Metadata ?? [])[0] as Record<string, any> | undefined;
    if (!m) return null;
    const isPresent = (v: unknown) => v === true || v === 1 || v === '1';
    const rawMarkers = ((m.Marker ?? []) as { type?: string }[]).filter((mk) => mk.type === 'intro' || mk.type === 'credits');
    const hasIntro = rawMarkers.some((mk) => mk.type === 'intro');
    const hasCredits = rawMarkers.some((mk) => mk.type === 'credits');
    const isLeafMedia = m.type === 'movie' || m.type === 'episode';
    const labels = ((m.Label ?? []) as { tag?: string }[]).map((l) => String(l.tag ?? '')).filter(Boolean);
    let mediaSources = (m.Media ?? []) as Record<string, any>[];
    if (!mediaSources.length && (m.type === 'show' || m.type === 'season' || m.type === 'album')) {
      const leaves = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}/allLeaves?includeGuids=1&checkFiles=1`).catch((): Record<string, any> => ({}));
      mediaSources = ((leaves.Metadata ?? []) as Record<string, any>[]).flatMap((child) => (child.Media ?? []) as Record<string, any>[]);
    }
    const BURN_CODECS = new Set(['pgs', 'hdmv_pgs_subtitle', 'vobsub', 'dvd_subtitle', 'dvb_subtitle', 'ass', 'ssa']);
    const media: PlexMediaPart[] = [];
    for (const med of mediaSources) {
      for (const part of (med.Part ?? []) as Record<string, any>[]) {
        const streams: PlexTrackStream[] = ((part.Stream ?? []) as Record<string, any>[])
          .filter((st) => st.streamType === 1 || st.streamType === 2 || st.streamType === 3)
          .map((st) => {
            const kind: PlexTrackStream['streamType'] = st.streamType === 1 ? 'video' : st.streamType === 2 ? 'audio' : 'subtitle';
            const codec = st.codec ? String(st.codec).toLowerCase() : undefined;
            const hdr = kind === 'video'
              ? (st.DOVIPresent ? 'Dolby Vision' : st.colorTrc === 'smpte2084' ? 'HDR10' : st.colorTrc === 'arib-std-b67' ? 'HLG' : undefined)
              : undefined;
            return {
              id: String(st.id ?? ''),
              streamType: kind,
              codec,
              language: st.language ? String(st.language) : undefined,
              languageCode: st.languageCode ? String(st.languageCode) : undefined,
              title: st.title ? String(st.title) : undefined,
              displayTitle: st.displayTitle ? String(st.displayTitle) : undefined,
              default: st.default ? true : undefined,
              forced: st.forced ? true : undefined,
              channels: st.channels !== undefined ? Number(st.channels) : undefined,
              hdr,
              burnRisk: kind === 'subtitle' && codec ? BURN_CODECS.has(codec) : undefined,
            };
          });
        media.push({
          id: String(part.id ?? med.id ?? ''),
          file: part.file ? String(part.file) : undefined,
          size: part.size !== undefined ? Number(part.size) : undefined,
          container: part.container ? String(part.container) : (med.container ? String(med.container) : undefined),
          duration: part.duration !== undefined ? Number(part.duration) : (med.duration !== undefined ? Number(med.duration) : undefined),
          videoResolution: med.videoResolution ? String(med.videoResolution) : undefined,
          videoCodec: med.videoCodec ? String(med.videoCodec) : undefined,
          audioCodec: med.audioCodec ? String(med.audioCodec) : undefined,
          audioChannels: med.audioChannels !== undefined ? Number(med.audioChannels) : undefined,
          bitrate: med.bitrate !== undefined ? Number(med.bitrate) : undefined,
          accessible: isPresent(part.accessible),
          exists: isPresent(part.exists),
          streams,
        });
      }
    }
    const missingParts = media.filter((p) => !p.accessible || !p.exists);
    const unavailable = media.length > 0 && missingParts.length === media.length;
    const hasMissingParts = missingParts.length > 0;
    const analyzed = media.some((p) => p.streams.length > 0);
    return {
      ratingKey: String(m.ratingKey),
      type: String(m.type ?? ''),
      title: String(m.title ?? ''),
      titleSort: m.titleSort ? String(m.titleSort) : undefined,
      editionTitle: m.editionTitle ? String(m.editionTitle) : undefined,
      summary: m.summary ? String(m.summary) : undefined,
      thumb: m.thumb ? String(m.thumb) : undefined,
      art: m.art ? String(m.art) : undefined,
      librarySectionID: m.librarySectionID !== undefined ? String(m.librarySectionID) : undefined,
      unavailable,
      hasMissingParts,
      analyzed,
      ...(isLeafMedia || rawMarkers.length > 0 ? { markers: { hasIntro, hasCredits, count: rawMarkers.length } } : {}),
      ...(labels.length ? { labels } : {}),
      media,
    };
  }

  /** Ask Plex to analyze an item's media files (codecs, bitrates, chapters, markers). */
  async analyze(ratingKey: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/analyze`, { method: 'PUT', headers: this.#headers() });
  }

  /** Ask Plex to refresh metadata for an item. */
  async refreshMetadata(ratingKey: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/refresh`, { method: 'PUT', headers: this.#headers() });
  }

  /** Items in a library section whose files Plex reports as unavailable/missing on disk (paged to avoid OOM on large TV libraries). */
  async unavailableItems(sectionKey: string, sectionType?: string, opts: { limit?: number; pageSize?: number; maxPages?: number } = {}): Promise<PlexItem[]> {
    const limit = opts.limit ?? 100;
    if (limit <= 0) return [];
    const pageSize = Math.max(1, opts.pageSize ?? 200);
    const maxPages = Math.max(1, opts.maxPages ?? 25);
    const endpoint = sectionType === 'show' ? 'allLeaves' : 'all';
    const isPresent = (v: unknown) => v === true || v === 1 || v === '1';
    const out: PlexItem[] = [];
    for (let offset = 0, pages = 0; pages < maxPages; pages++) {
      const mc = await this.#get(`/library/sections/${encodeURIComponent(sectionKey)}/${endpoint}?checkFiles=1`, {
        'X-Plex-Container-Start': String(offset),
        'X-Plex-Container-Size': String(pageSize),
      });
      const rows = (mc.Metadata ?? []) as Record<string, any>[];
      for (const m of rows) {
        const missing = ((m.Media ?? []) as Record<string, any>[]).some((med) =>
          ((med.Part ?? []) as Record<string, any>[]).some((p) => !isPresent(p.accessible) || !isPresent(p.exists)));
        if (missing) {
          out.push(toPlexItem(m));
          if (out.length >= limit) return out;
        }
      }
      offset += rows.length;
      const total = mc.totalSize !== undefined ? Number(mc.totalSize) : undefined;
      const hasValidTotal = total !== undefined && Number.isFinite(total);
      if (
        rows.length === 0
        || (hasValidTotal && offset >= total!)
        || (!hasValidTotal && (rows.length < pageSize || rows.length > pageSize))
      ) {
        return out;
      }
    }
    return out;
  }

  // --- Artwork & metadata curation ---

  async posters(ratingKey: string): Promise<PlexArtwork[]> {
    const mc = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}/posters`);
    return ((mc.Metadata ?? []) as Record<string, any>[]).map((a) => ({
      key: String(a.key ?? ''),
      ratingKey: a.ratingKey ? String(a.ratingKey) : undefined,
      thumb: String(a.thumb ?? a.key ?? ''),
      provider: a.provider ? String(a.provider) : undefined,
      selected: Boolean(a.selected),
    }));
  }

  async arts(ratingKey: string): Promise<PlexArtwork[]> {
    const mc = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}/arts`);
    return ((mc.Metadata ?? []) as Record<string, any>[]).map((a) => ({
      key: String(a.key ?? ''),
      ratingKey: a.ratingKey ? String(a.ratingKey) : undefined,
      thumb: String(a.thumb ?? a.key ?? ''),
      provider: a.provider ? String(a.provider) : undefined,
      selected: Boolean(a.selected),
    }));
  }

  /** Upload/select a poster by URL and lock it on Plex. */
  async setPoster(ratingKey: string, url: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/posters${query({ url })}`, { method: 'POST', headers: this.#headers() });
  }

  /** Upload raw poster image bytes directly to Plex and select it as the active poster. */
  async uploadPoster(ratingKey: string, bytes: Uint8Array, contentType = 'image/jpeg'): Promise<void> {
    const url = `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/posters`;
    const res = await this.#fetch(url, {
      method: 'POST',
      headers: { ...this.#headers(), 'content-type': contentType },
      body: bytes as unknown as BodyInit,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new HttpError(res.status, url, await res.text());
  }

  /** Download raw artwork bytes from a Plex thumb path (e.g. /library/metadata/123/thumb/456). */
  async downloadThumb(thumbPath: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    const path = /^https?:\/\//i.test(thumbPath)
      ? thumbPath
      : `${this.url}${thumbPath.startsWith('/') ? '' : '/'}${thumbPath}`;
    let targetUrl: URL;
    let baseUrl: URL;
    try {
      targetUrl = new URL(path);
      baseUrl = new URL(this.url);
    } catch {
      throw new Error('Invalid thumbnail URL');
    }
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      throw new Error('Unsupported thumbnail URL protocol');
    }
    // Never leak X-Plex-Token to third-party origins.
    const sameOrigin = targetUrl.origin === baseUrl.origin;
    const res = await this.#fetch(targetUrl.toString(), {
      ...(sameOrigin ? { headers: this.#headers() } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new HttpError(res.status, path, await res.text());
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || 'image/jpeg',
    };
  }

  /** Upload/select background artwork by URL and lock it on Plex. */
  async setArt(ratingKey: string, url: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/arts${query({ url })}`, { method: 'POST', headers: this.#headers() });
  }

  /** Update and lock sort title, edition title, or summary on a Plex item. */
  async updateMetadata(sectionKey: string, ratingKey: string, type: PlexType, fields: { titleSort?: string; editionTitle?: string; summary?: string }): Promise<void> {
    const params: Record<string, string | number | undefined> = { type: PLEX_TYPE[type], id: ratingKey };
    if (fields.titleSort !== undefined) { params['titleSort.value'] = fields.titleSort; params['titleSort.locked'] = 1; }
    if (fields.editionTitle !== undefined) { params['editionTitle.value'] = fields.editionTitle; params['editionTitle.locked'] = 1; }
    if (fields.summary !== undefined) { params['summary.value'] = fields.summary; params['summary.locked'] = 1; }
    await requestJson(this.#fetch, `${this.url}/library/sections/${encodeURIComponent(sectionKey)}/all${query(params)}`, { method: 'PUT', headers: this.#headers() });
  }

  /**
   * Sets (or replaces) custom Plex labels on an item and locks the label field.
   * When `replace` is false (default), merges with existing labels so slot 0..N-1 labels are never clobbered.
   */
  async setLabels(
    sectionKey: string,
    ratingKey: string,
    type: PlexType,
    labels: string[],
    opts: { replace?: boolean; existingLabels?: string[] } = {},
  ): Promise<void> {
    // Deduplicate case-insensitively while preserving first-seen casing.
    const seenLower = new Set<string>();
    const clean: string[] = [];
    for (const raw of labels) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const low = trimmed.toLowerCase();
      if (seenLower.has(low)) continue;
      seenLower.add(low);
      clean.push(trimmed);
    }

    let existing: string[];
    if (opts.existingLabels !== undefined) {
      existing = opts.existingLabels.map((l) => l.trim()).filter(Boolean);
    } else {
      const mc = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}`);
      existing = ((mc.Metadata?.[0]?.Label ?? []) as { tag?: string }[])
        .map((l) => String(l.tag ?? '').trim())
        .filter(Boolean);
    }

    const qs = new URLSearchParams({ type: String(PLEX_TYPE[type]), id: ratingKey, 'label.locked': '1' });
    if (opts.replace) {
      clean.forEach((tag, i) => qs.set(`label[${i}].tag.tag`, tag));
      const keep = new Set(clean.map((l) => l.toLowerCase()));
      const removed = existing.filter((l) => !keep.has(l.toLowerCase()));
      // Pass each removal as its own parameter so labels containing commas are not split.
      for (const tag of removed) qs.append('label[].tag.tag-', tag);
    } else {
      const existingLower = new Set(existing.map((l) => l.toLowerCase()));
      const merged = [...existing, ...clean.filter((l) => !existingLower.has(l.toLowerCase()))];
      merged.forEach((tag, i) => qs.set(`label[${i}].tag.tag`, tag));
    }

    await requestJson(
      this.#fetch,
      `${this.url}/library/sections/${encodeURIComponent(sectionKey)}/all?${qs.toString()}`,
      { method: 'PUT', headers: this.#headers() },
    );
  }

  /** Currently running background tasks on Plex Media Server (library scans, intro/credit detection, sonic analysis). */
  async activities(): Promise<PlexActivity[]> {
    const mc = await this.#get('/activities');
    const isTrue = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
    return ((mc.Activity ?? []) as Record<string, any>[]).map((a) => ({
      uuid: String(a.uuid ?? ''),
      type: String(a.type ?? ''),
      title: String(a.title ?? ''),
      ...(a.subtitle ? { subtitle: String(a.subtitle) } : {}),
      progress: Number.isFinite(Number(a.progress)) ? Number(a.progress) : 0,
      cancellable: isTrue(a.cancellable),
    }));
  }

  // --- Server health, bandwidth & maintenance ---

  /** CPU & memory utilization samples from Plex (/statistics/resources; timespan 6 = last 6 hours). */
  async resources(timespan = 6): Promise<PlexResourceSample[]> {
    const mc = await this.#get(`/statistics/resources${query({ timespan })}`);
    return ((mc.StatisticsResources ?? []) as Record<string, any>[]).map((r) => ({
      at: Number(r.at ?? 0),
      hostCpuUtilization: Number(r.hostCpuUtilization ?? 0),
      processCpuUtilization: Number(r.processCpuUtilization ?? 0),
      hostMemoryUtilization: Number(r.hostMemoryUtilization ?? 0),
      processMemoryUtilization: Number(r.processMemoryUtilization ?? 0),
    }));
  }

  /** LAN vs WAN bandwidth samples from Plex (/statistics/bandwidth). `timespan` sets bucket width (4 = hours, 3 = days, 2 = weeks); optional `since` applies a Unix seconds cutoff. */
  async bandwidth(timespan = 4, opts: { since?: number } = {}): Promise<PlexBandwidthSample[]> {
    const qs = `${query({ timespan })}${opts.since !== undefined ? `&at>=${Math.floor(opts.since)}` : ''}`;
    const mc = await this.#get(`/statistics/bandwidth${qs}`);
    const samples = ((mc.StatisticsBandwidth ?? []) as Record<string, any>[]).map((b) => ({
      at: Number(b.at ?? 0),
      accountId: String(b.accountID ?? '0'),
      lan: Boolean(b.lan),
      bytes: Number(b.bytes ?? 0),
    }));
    return opts.since !== undefined ? samples.filter((s) => s.at >= opts.since!) : samples;
  }

  /** Whether Plex Media Server has an update available. */
  async checkUpdate(): Promise<PlexUpdateStatus> {
    const mc = await this.#get('/updater/status');
    const rel = ((mc.Release ?? []) as Record<string, any>[])[0];
    return {
      updateAvailable: Boolean(rel?.version),
      version: rel?.version ? String(rel.version) : undefined,
      releaseDate: rel?.added ? Number(rel.added) : undefined,
      extraInfo: rel?.extraInfo ? String(rel.extraInfo) : undefined,
    };
  }

  async emptyTrash(sectionKey: string): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/sections/${encodeURIComponent(sectionKey)}/emptyTrash`, { method: 'PUT', headers: this.#headers() });
  }

  async cleanBundles(): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/clean/bundles`, { method: 'PUT', headers: this.#headers() });
  }

  async optimizeDatabase(): Promise<void> {
    await requestJson(this.#fetch, `${this.url}/library/optimize?async=1`, { method: 'PUT', headers: this.#headers() });
  }

  // --- Fix Match, Duplicates, Merge/Split & Server Preferences ---

  /** Searches Plex's metadata agent for match candidates for an unmatched/mis-matched item. */
  async matches(
    ratingKey: string,
    o: { title?: string; year?: number; agent?: string; language?: string } = {},
  ): Promise<PlexMatchCandidate[]> {
    const qs = query({ manual: 1, title: o.title, year: o.year, agent: o.agent, language: o.language });
    const mc = await this.#get(`/library/metadata/${encodeURIComponent(ratingKey)}/matches${qs}`);
    return ((mc.SearchResult ?? []) as Record<string, any>[])
      .filter((r) => Boolean(r.guid))
      .map((r) => ({
        guid: String(r.guid),
        name: String(r.name ?? ''),
        ...(r.year !== undefined ? { year: Number(r.year) } : {}),
        ...(r.score !== undefined ? { score: Number(r.score) } : {}),
        ...(r.thumb ? { thumb: String(r.thumb) } : {}),
        ...(r.summary ? { summary: String(r.summary) } : {}),
      }));
  }

  /** Applies a chosen metadata match GUID to a Plex item (equivalent to Fix Match in Plex Web). */
  async fixMatch(ratingKey: string, guid: string, name?: string): Promise<void> {
    await requestJson(
      this.#fetch,
      `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/match${query({ guid, name })}`,
      { method: 'PUT', headers: this.#headers() },
    );
  }

  /** Lists items in a section that Plex has merged into multiple media files (`duplicate=1`). */
  async duplicates(sectionKey: string, type: PlexType = 'movie', opts: { limit?: number } = {}): Promise<PlexItem[]> {
    const limit = opts.limit ?? 200;
    if (limit <= 0) return [];
    const out: PlexItem[] = [];
    for await (const item of this.allItems(sectionKey, { type, duplicate: true, size: Math.min(200, limit) })) {
      out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Merges one or more secondary Plex items into `ratingKey`. */
  async mergeItems(ratingKey: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const encodedIds = ids.map((id) => encodeURIComponent(id)).join(',');
    await requestJson(
      this.#fetch,
      `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/merge?ids=${encodedIds}`,
      { method: 'PUT', headers: this.#headers() },
    );
  }

  /** Splits a multi-file merged Plex item back into separate library entries. */
  async splitItem(ratingKey: string): Promise<void> {
    await requestJson(
      this.#fetch,
      `${this.url}/library/metadata/${encodeURIComponent(ratingKey)}/split`,
      { method: 'PUT', headers: this.#headers() },
    );
  }

  /** Reads non-sensitive Plex Media Server preferences (`/:/prefs`) for proactive configuration auditing. */
  async prefs(): Promise<Record<string, string | number | boolean>> {
    const mc = await this.#get('/:/prefs');
    const out: Record<string, string | number | boolean> = {};
    const SENSITIVE = /token|password|secret|key|cert|passphrase|mail|username/i;
    const isHidden = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
    for (const s of (mc.Setting ?? []) as Record<string, any>[]) {
      const id = s.id ? String(s.id) : '';
      if (!id || SENSITIVE.test(id) || isHidden(s.hidden)) continue;
      if (s.type === 'bool') {
        out[id] = s.value === true || s.value === 'true' || s.value === 1 || s.value === '1';
      } else if (s.type === 'int' || s.type === 'double') {
        const n = Number(s.value);
        if (Number.isFinite(n)) out[id] = n;
      } else if (s.value !== undefined && s.value !== null) {
        out[id] = String(s.value);
      }
    }
    return out;
  }
}

// --- Watchlist -------------------------------------------------------------

export interface PlexWatchlistItem {
  ratingKey: string;
  type: string;
  title: string;
  year?: number;
  guid?: string;
  aliases: Alias[];
}

/**
 * Reads the token owner's Plex watchlist with optional conditional ETag (`If-None-Match`) support.
 * Returns `{ notModified: true, items: [], etag }` on HTTP 304 so callers can skip unchanged sync work.
 */
export async function plexWatchlistCheck(
  token: string,
  o: TokenOpts & { pageSize?: number; etag?: string; maxPages?: number } = {},
): Promise<{ items: PlexWatchlistItem[]; etag?: string; notModified: boolean }> {
  const size = Math.max(1, o.pageSize ?? 100);
  const maxPages = o.maxPages ?? 100;
  const f = o.fetch ?? fetch;
  const out: PlexWatchlistItem[] = [];
  let responseEtag: string | undefined;
  let pages = 0;
  for (let offset = 0; pages < maxPages; ) {
    pages++;
    const url = `${DISCOVER}/library/sections/watchlist/all?includeGuids=1`;
    const headers: Record<string, string> = {
      ...plexHeaders({ ...o, product: o.product ?? 'MUSE', token }),
      'X-Plex-Container-Start': String(offset),
      'X-Plex-Container-Size': String(size),
      ...(offset === 0 && o.etag ? { 'If-None-Match': o.etag } : {}),
    };
    const res = await f(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (offset === 0 && res.status === 304) {
      return { items: [], etag: res.headers.get('etag') ?? o.etag, notModified: true };
    }
    if (!res.ok) throw new HttpError(res.status, url, await res.text());
    if (offset === 0) responseEtag = res.headers.get('etag') ?? undefined;
    const text = await res.text();
    const body = (text ? JSON.parse(text) : undefined) as { MediaContainer?: Record<string, any> } | undefined;
    const mc = body?.MediaContainer ?? {};
    const meta = (mc.Metadata ?? []) as Record<string, any>[];
    for (const m of meta) {
      out.push({ ratingKey: String(m.ratingKey), type: m.type, title: m.title, year: m.year, guid: m.guid, aliases: parseGuids(m) });
    }
    offset += meta.length;
    const total = Number(mc.totalSize ?? 0);
    if (meta.length === 0 || offset >= total) {
      // Only expose page 0's ETag when the entire watchlist fit in a single page; multi-page lists cannot safely 304 on page 0 alone.
      const singlePage = pages === 1 && total <= size;
      return { items: out, etag: singlePage ? responseEtag : undefined, notModified: false };
    }
  }
  return { items: out, etag: undefined, notModified: false };
}

/** The token owner's watchlist from the Plex discover provider, all pages. */
export async function plexWatchlist(token: string, o: TokenOpts & { pageSize?: number } = {}): Promise<PlexWatchlistItem[]> {
  return (await plexWatchlistCheck(token, o)).items;
}

/** Plex's key for a title by its TMDB ID (Plex's discover provider), for adding it to a watchlist. Undefined when Plex doesn't know it. */
export async function plexMatch(token: string, type: 'movie' | 'tv', tmdbId: number, o: TokenOpts = {}): Promise<string | undefined> {
  const body = await requestJson<{ MediaContainer?: { Metadata?: { ratingKey?: string }[] } }>(
    o.fetch ?? fetch, `${DISCOVER}/library/metadata/matches?type=${type === 'movie' ? 1 : 2}&guid=tmdb://${tmdbId}`,
    { headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }) },
  );
  return body?.MediaContainer?.Metadata?.[0]?.ratingKey ?? undefined;
}

/** Add to / take off the token owner's Plex watchlist. */
export async function plexWatchlistSet(token: string, ratingKey: string, on: boolean, o: TokenOpts = {}): Promise<void> {
  await requestJson(o.fetch ?? fetch, `${DISCOVER}/actions/${on ? 'addToWatchlist' : 'removeFromWatchlist'}?ratingKey=${encodeURIComponent(ratingKey)}`, {
    method: 'PUT', headers: plexHeaders({ ...o, product: o.product ?? 'MUSE', token }),
  });
}

// --- Webhooks --------------------------------------------------------------

export interface MediaServerEvent {
  /** Plex event names (library.new, media.play, media.scrobble, ...); Jellyfin events are mapped onto them where they match. */
  event: string;
  ratingKey?: string;
  type?: string;
  title?: string;
  guids: Alias[];
  user?: { id?: string; title?: string };
  serverId?: string;
}

/** Extract the `payload` field of a multipart/form-data body (Plex also sends a `thumb` image part). */
function multipartPayload(body: string): string | null {
  const boundary = /^--([^\r\n]+)/.exec(body)?.[1];
  const parts = boundary ? body.split(`--${boundary}`) : [body];
  for (const part of parts) {
    if (!/name="payload"/i.test(part)) continue;
    const start = part.search(/\r?\n\r?\n/);
    if (start < 0) continue;
    return part.slice(start).trim();
  }
  return null;
}

/** Parse a Plex webhook: the raw multipart body (string/bytes), the payload JSON string, or the parsed payload object. */
export function parsePlexWebhook(input: string | Uint8Array | Record<string, any>): MediaServerEvent {
  let payload: Record<string, any>;
  if (typeof input === 'object' && !(input instanceof Uint8Array)) payload = input;
  else {
    const text = typeof input === 'string' ? input : new TextDecoder().decode(input);
    const trimmed = text.trim();
    const json = trimmed.startsWith('{') ? trimmed : multipartPayload(text);
    if (!json) throw new Error('Plex webhook has no payload field');
    payload = JSON.parse(json);
  }
  const m = (payload.Metadata ?? {}) as Record<string, any>;
  return {
    event: String(payload.event ?? ''),
    ratingKey: m.ratingKey !== undefined ? String(m.ratingKey) : undefined,
    type: m.type,
    title: m.title,
    guids: parseGuids(m),
    user: payload.Account ? { id: payload.Account.id !== undefined ? String(payload.Account.id) : undefined, title: payload.Account.title } : undefined,
    serverId: payload.Server?.uuid,
  };
}
