import { requestJson, query, trimSlash, type Fetch } from './http.ts';
import { providerIdsToAliases, type Alias } from './guids.ts';
import type { MediaServerEvent, PlexSession } from './plex.ts';

export type JellyfinFlavor = 'jellyfin' | 'emby';

export interface JellyfinOptions {
  url: string;
  /** API key, or a username/password exchanged for an access token on first use. */
  apiKey?: string;
  username?: string;
  password?: string;
  flavor?: JellyfinFlavor;
  client?: string;
  device?: string;
  deviceId?: string;
  version?: string;
  fetch?: Fetch;
}

export interface JellyfinItem {
  id: string;
  type: string;
  name: string;
  year?: number;
  path?: string;
  parentId?: string;
  seriesId?: string;
  indexNumber?: number;
  parentIndexNumber?: number;
  addedAt?: string;
  aliases: Alias[];
  /** Present when items are listed for a user. */
  played?: boolean;
  playCount?: number;
  lastPlayedAt?: string;
}

export interface JellyfinLibrary {
  id: string;
  name: string;
  collectionType?: string;
  locations: string[];
}

export interface JellyfinUser {
  id: string;
  name: string;
  isAdmin: boolean;
}

const q = (s: string) => s.replace(/"/g, '');

export function toJellyfinItem(i: Record<string, any>): JellyfinItem {
  const ud = i.UserData as Record<string, any> | undefined;
  return {
    id: i.Id,
    type: i.Type,
    name: i.Name,
    year: i.ProductionYear,
    path: i.Path,
    parentId: i.ParentId,
    seriesId: i.SeriesId,
    indexNumber: i.IndexNumber,
    parentIndexNumber: i.ParentIndexNumber,
    addedAt: i.DateCreated,
    aliases: providerIdsToAliases(i.ProviderIds, i.Type),
    played: ud ? Boolean(ud.Played) : undefined,
    playCount: ud ? Number(ud.PlayCount ?? 0) : undefined,
    lastPlayedAt: ud?.LastPlayedDate,
  };
}

/** Jellyfin or Emby server. They share the API; Emby takes the auth header as X-Emby-Authorization and the token as X-Emby-Token. */
export class JellyfinServer {
  readonly url: string;
  readonly flavor: JellyfinFlavor;
  readonly #o: JellyfinOptions;
  readonly #fetch: Fetch;
  #token?: string;
  userId?: string;

  constructor(o: JellyfinOptions) {
    this.url = trimSlash(o.url);
    this.flavor = o.flavor ?? 'jellyfin';
    this.#o = o;
    this.#fetch = o.fetch ?? fetch;
    this.#token = o.apiKey;
  }

  /** `MediaBrowser Client=..., Device=..., DeviceId=..., Version=...[, Token=...]` */
  authHeader(token?: string): string {
    const o = this.#o;
    const parts = [
      `Client="${q(o.client ?? 'MUSE')}"`,
      `Device="${q(o.device ?? 'MUSE')}"`,
      `DeviceId="${q(o.deviceId ?? 'muse')}"`,
      `Version="${q(o.version ?? '0.1.0')}"`,
    ];
    if (token) parts.push(`Token="${q(token)}"`);
    return `MediaBrowser ${parts.join(', ')}`;
  }

  #headers(token = this.#token): Record<string, string> {
    if (this.flavor === 'emby') {
      const h: Record<string, string> = { 'X-Emby-Authorization': this.authHeader() };
      if (token) h['X-Emby-Token'] = token;
      return h;
    }
    return { Authorization: this.authHeader(token) };
  }

  /** POST /Users/AuthenticateByName; stores the access token for later calls. */
  async authenticateByName(username: string, password: string): Promise<{ token: string; user: JellyfinUser }> {
    const res = await requestJson<Record<string, any>>(this.#fetch, `${this.url}/Users/AuthenticateByName`, {
      method: 'POST',
      headers: { ...this.#headers(undefined), 'content-type': 'application/json' },
      body: JSON.stringify({ Username: username, Pw: password }),
    });
    this.#token = res.AccessToken;
    const user = toUser(res.User ?? {});
    this.userId = user.id;
    return { token: res.AccessToken, user };
  }

  async #req<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.#token && this.#o.username !== undefined) await this.authenticateByName(this.#o.username, this.#o.password ?? '');
    const headers: Record<string, string> = { ...this.#headers(), ...(init.body ? { 'content-type': 'application/json' } : {}) };
    return requestJson<T>(this.#fetch, this.url + path, { ...init, headers });
  }

  /** What's playing now, in the same shape as Plex sessions (Jellyfin times are in 100 ns ticks). */
  async sessions(): Promise<PlexSession[]> {
    const list = await this.#req<Record<string, any>[]>('/Sessions?activeWithinSeconds=120');
    const method: Record<string, PlexSession['decision']> = { DirectPlay: 'direct play', DirectStream: 'direct stream', Transcode: 'transcode' };
    return list.filter((s) => s.NowPlayingItem && ['Movie', 'Episode'].includes(s.NowPlayingItem.Type)).map((s) => {
      const i = s.NowPlayingItem;
      return {
        sessionKey: String(s.Id), ratingKey: String(i.Id), type: i.Type === 'Movie' ? 'movie' : 'episode', title: i.Name,
        ...(i.SeriesName ? { showTitle: i.SeriesName, season: i.ParentIndexNumber, episode: i.IndexNumber } : {}),
        aliases: providerIdsToAliases(i.ProviderIds ?? {}, i.Type),
        user: { id: String(s.UserId), title: s.UserName },
        state: s.PlayState?.IsPaused ? 'paused' : 'playing',
        viewOffset: Math.round((s.PlayState?.PositionTicks ?? 0) / 10_000),
        ...(i.RunTimeTicks ? { duration: Math.round(i.RunTimeTicks / 10_000) } : {}),
        decision: method[s.PlayState?.PlayMethod] ?? 'direct play',
        player: { title: s.DeviceName, product: s.Client, address: s.RemoteEndPoint },
      };
    });
  }

  /** Where an item's end credits start (ms), from its Outro media segment (Jellyfin 10.10+), if it has one. */
  async creditsAt(itemId: string): Promise<number | undefined> {
    const r = await this.#req<{ Items?: { Type?: string; StartTicks?: number }[] }>(`/MediaSegments/${encodeURIComponent(itemId)}?includeSegmentTypes=Outro`);
    const outro = (r.Items ?? []).filter((s) => s.Type === 'Outro' && typeof s.StartTicks === 'number');
    return outro.length ? Math.round(Math.min(...outro.map((s) => s.StartTicks!)) / 10_000) : undefined;
  }

  async system(): Promise<{ id: string; name: string; version: string }> {
    const s = await this.#req<Record<string, any>>('/System/Info');
    return { id: s.Id, name: s.ServerName, version: s.Version };
  }

  async libraries(): Promise<JellyfinLibrary[]> {
    const list = await this.#req<Record<string, any>[]>('/Library/VirtualFolders');
    return list.map((l) => ({ id: l.ItemId, name: l.Name, collectionType: l.CollectionType, locations: l.Locations ?? [] }));
  }

  /** One page of items. Pass `userId` to get that user's played state. */
  async items(o: { parentId?: string; includeItemTypes?: string[]; startIndex?: number; limit?: number; userId?: string } = {}): Promise<{
    items: JellyfinItem[];
    total: number;
    startIndex: number;
  }> {
    const startIndex = o.startIndex ?? 0;
    const params = query({
      ParentId: o.parentId,
      IncludeItemTypes: o.includeItemTypes?.join(','),
      Recursive: true,
      Fields: 'ProviderIds,Path,DateCreated',
      StartIndex: startIndex,
      Limit: o.limit ?? 200,
    });
    const base = o.userId ? `/Users/${encodeURIComponent(o.userId)}/Items` : '/Items';
    const res = await this.#req<Record<string, any>>(base + params);
    return { items: ((res.Items ?? []) as Record<string, any>[]).map(toJellyfinItem), total: Number(res.TotalRecordCount ?? 0), startIndex };
  }

  async users(): Promise<JellyfinUser[]> {
    const list = await this.#req<Record<string, any>[]>('/Users');
    return list.map(toUser);
  }

  /** Full library scan. */
  async refreshLibrary(): Promise<void> {
    await this.#req('/Library/Refresh', { method: 'POST' });
  }

  /** Tell the server specific paths changed (partial scan). */
  async refreshPaths(paths: string[], updateType: 'Created' | 'Modified' | 'Deleted' = 'Modified'): Promise<void> {
    await this.#req('/Library/Media/Updated', {
      method: 'POST',
      body: JSON.stringify({ Updates: paths.map((Path) => ({ Path, UpdateType: updateType })) }),
    });
  }

  async markPlayed(userId: string, itemId: string, played = true): Promise<void> {
    await this.#req(`/Users/${encodeURIComponent(userId)}/PlayedItems/${encodeURIComponent(itemId)}`, { method: played ? 'POST' : 'DELETE' });
  }
}

const toUser = (u: Record<string, any>): JellyfinUser => ({ id: u.Id, name: u.Name, isAdmin: Boolean(u.Policy?.IsAdministrator) });

const JELLYFIN_EVENTS: Record<string, string> = {
  ItemAdded: 'library.new',
  PlaybackStart: 'media.play',
  PlaybackStop: 'media.stop',
  PlaybackProgress: 'media.progress',
};

/** Parse the jellyfin-plugin-webhook "Generic" JSON (default template field names). */
export function parseJellyfinWebhook(payload: string | Record<string, any>): MediaServerEvent {
  const p: Record<string, any> = typeof payload === 'string' ? JSON.parse(payload) : payload;
  const type = String(p.NotificationType ?? '');
  let event = JELLYFIN_EVENTS[type] ?? type;
  if (type === 'PlaybackStop' && (p.PlayedToCompletion === true || p.PlayedToCompletion === 'True')) event = 'media.scrobble';
  if (type === 'UserDataSaved' && (p.Played === true || p.Played === 'True') && p.SaveReason === 'TogglePlayed') event = 'media.scrobble';
  const providerIds: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) {
    const m = /^Provider_(.+)$/i.exec(k);
    if (m && v) providerIds[m[1]!] = String(v);
  }
  return {
    event,
    ratingKey: p.ItemId,
    type: p.ItemType,
    title: p.Name,
    guids: providerIdsToAliases(providerIds, p.ItemType),
    user: p.UserId || p.NotificationUsername ? { id: p.UserId, title: p.NotificationUsername } : undefined,
    serverId: p.ServerId,
  };
}
