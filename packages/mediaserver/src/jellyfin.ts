import { HttpError, requestJson, query, trimSlash, type Fetch } from './http.ts';
import { providerIdsToAliases, type Alias } from './guids.ts';
import type { MediaServerEvent, PlexArtwork, PlexCollection, PlexMediaInfo, PlexMediaPart, PlexSession, PlexStreamInfo, PlexTrackStream } from './plex.ts';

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
  seriesName?: string;
  albumId?: string;
  album?: string;
  albumArtist?: string;
  albumArtistId?: string;
  indexNumber?: number;
  parentIndexNumber?: number;
  durationMs?: number;
  addedAt?: string;
  aliases: Alias[];
  /** Present when items are listed for a user. */
  played?: boolean;
  playCount?: number;
  lastPlayedAt?: string;
  isFavorite?: boolean;
  likes?: boolean;
  rating?: number;
  contentRating?: string;
  overview?: string;
}

export interface JellyfinLibrary {
  id: string;
  /** Emby names a library by this, not by `id`, in the list of what a user may open. */
  guid?: string;
  name: string;
  collectionType?: string;
  locations: string[];
}

export interface JellyfinUserPolicy {
  isAdministrator?: boolean;
  isDisabled?: boolean;
  enableAllFolders?: boolean;
  enabledFolders?: string[];
  maxParentalRating?: number | null;
  maxActiveSessions?: number;
  enableVideoPlaybackTranscoding?: boolean;
  remoteClientBitrateLimit?: number;
}

export interface JellyfinUser {
  id: string;
  name: string;
  isAdmin: boolean;
  isDisabled?: boolean;
  enableAllFolders?: boolean;
  enabledFolders?: string[];
  /** Folders inside those libraries are kept from this person (Emby). */
  excludesFolders?: boolean;
  maxParentalRating?: number;
  /** The policy's tag lists as the server wrote them, and whether it hides films or shows that have no rating. */
  blockedTags?: string[];
  allowedTags?: string[];
  blockUnrated?: boolean;
  maxActiveSessions?: number;
  enableVideoPlaybackTranscoding?: boolean;
  remoteClientBitrateLimit?: number;
  hasAvatar?: boolean;
}

export interface JellyfinQuickConnectResult {
  secret: string;
  code: string;
  authenticated: boolean;
}

export interface JellyfinEncodingConfig {
  hardwareAccelerationType?: string;
  /** Emby only: 0 = disabled, 1 = Auto, 2 = Advanced. */
  hardwareAccelerationMode?: number;
  enableTonemapping?: boolean;
  enableVppTonemapping?: boolean;
}

export interface JellyfinPlugin {
  id: string;
  name: string;
  version?: string;
  status?: string;
}

export interface JellyfinTask {
  id: string;
  name: string;
  key?: string;
  state: string;
  lastRun?: string;
  lastStatus?: string;
}

export interface JellyfinHealth {
  id: string;
  name: string;
  version: string;
  operatingSystem?: string;
  hasPendingRestart: boolean;
  hasUpdateAvailable: boolean;
  tasks: JellyfinTask[];
}

export interface JellyfinActivityEntry {
  id: number;
  name: string;
  type: string;
  itemId?: string;
  userId?: string;
  date: string;
  severity?: string;
}

export interface JellyfinPlaylistItem {
  itemId: string;
  playlistItemId: string;
}

const BURN_IN_SUBS = /^(pgs|hdmv_pgs_subtitle|pgssub|vobsub|dvd_subtitle|dvdsub|dvb_subtitle|dvbsub|ass|ssa)$/i;

function resolutionLabel(width?: number, height?: number): string | undefined {
  if (!width && !height) return undefined;
  const h = height ?? 0;
  const w = width ?? 0;
  if (h >= 2000 || w >= 3800) return '4k';
  if (h >= 1000 || w >= 1800) return '1080p';
  if (h >= 700 || w >= 1200) return '720p';
  return h ? `${h}p` : undefined;
}

function isLanAddress(ip?: string): boolean {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/, '');
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === 'localhost' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean) ||
    clean.startsWith('fc') ||
    clean.startsWith('fd') ||
    clean.startsWith('fe80:')
  );
}

const q = (s: string) => s.replace(/"/g, '');

const MAX_INT4 = 2_147_483_647;

export function toJellyfinItem(i: Record<string, any>): JellyfinItem {
  const ud = i.UserData as Record<string, any> | undefined;
  const rawMs = typeof i.RunTimeTicks === 'number' && Number.isFinite(i.RunTimeTicks) && i.RunTimeTicks > 0
    ? Math.round(i.RunTimeTicks / 10_000)
    : undefined;
  const durationMs = rawMs !== undefined && rawMs > 0 && rawMs <= MAX_INT4 ? rawMs : undefined;
  return {
    id: i.Id,
    type: i.Type,
    name: i.Name,
    year: i.ProductionYear,
    path: i.Path,
    parentId: i.ParentId,
    seriesId: i.SeriesId,
    seriesName: i.SeriesName,
    albumId: i.AlbumId,
    album: i.Album,
    albumArtist: i.AlbumArtist ?? i.Artists?.[0],
    albumArtistId: i.AlbumArtists?.[0]?.Id ? String(i.AlbumArtists[0].Id) : undefined,
    indexNumber: i.IndexNumber,
    parentIndexNumber: i.ParentIndexNumber,
    ...(durationMs !== undefined ? { durationMs } : {}),
    addedAt: i.DateCreated,
    aliases: providerIdsToAliases(i.ProviderIds, i.Type),
    played: ud ? Boolean(ud.Played) : undefined,
    playCount: ud ? Number(ud.PlayCount ?? 0) : undefined,
    lastPlayedAt: ud?.LastPlayedDate,
    ...(typeof ud?.IsFavorite === 'boolean' ? { isFavorite: ud.IsFavorite } : {}),
    ...(typeof ud?.Likes === 'boolean' ? { likes: ud.Likes } : {}),
    ...(typeof i.CommunityRating === 'number' && Number.isFinite(i.CommunityRating) && i.CommunityRating > 0
      ? { rating: Math.round(i.CommunityRating * 10) / 10 }
      : {}),
    ...(typeof i.OfficialRating === 'string' && i.OfficialRating.trim() ? { contentRating: i.OfficialRating.trim() } : {}),
    ...(typeof i.Overview === 'string' && i.Overview.trim() ? { overview: i.Overview.trim() } : {}),
  };
}

/** Jellyfin or Emby server. They share the API; Emby takes the auth header as X-Emby-Authorization and the token as X-Emby-Token. */
export class JellyfinServer {
  readonly url: string;
  readonly flavor: JellyfinFlavor;
  readonly #o: JellyfinOptions;
  readonly #fetch: Fetch;
  #token?: string;
  #adminUserId?: string;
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
    const merged = new Headers(this.#headers());
    if (init.headers) new Headers(init.headers).forEach((v, k) => merged.set(k, v));
    if (init.body && !merged.has('content-type')) merged.set('content-type', 'application/json');
    const headers: Record<string, string> = {};
    merged.forEach((v, k) => { headers[k] = v; });
    return requestJson<T>(this.#fetch, this.url + path, { ...init, headers });
  }

  /** Ensures we have a live access token (authenticating lazily when configured with username/password). */
  async ensureToken(): Promise<string> {
    if (!this.#token && this.#o.username !== undefined) {
      await this.authenticateByName(this.#o.username, this.#o.password ?? '');
    }
    return this.#token ?? '';
  }

  /** WebSocket endpoint URL for live Sessions, LibraryChanged, and UserDataChanged notifications. */
  async websocketUrl(): Promise<string> {
    const token = await this.ensureToken();
    const wsBase = this.url.replace(/^http/, 'ws');
    const path = this.flavor === 'emby' ? '/embywebsocket' : '/socket';
    const deviceId = this.#o.deviceId ?? 'muse';
    return `${wsBase}${path}?api_key=${encodeURIComponent(token)}&deviceId=${encodeURIComponent(deviceId)}`;
  }

  /** Resolves an admin user ID for endpoints that require a UserId when authenticated via API key. */
  async resolveUserId(explicit?: string): Promise<string | undefined> {
    if (explicit) return explicit;
    if (this.userId) return this.userId;
    if (this.#adminUserId) return this.#adminUserId;
    const list = await this.users().catch(() => []);
    const picked = list.find((u) => u.isAdmin) ?? list[0];
    if (picked) this.#adminUserId = picked.id;
    return this.#adminUserId;
  }

  /** What's playing now, in the same shape as Plex sessions (Jellyfin times are in 100 ns ticks). */
  async sessions(): Promise<PlexSession[]> {
    const list = await this.#req<Record<string, any>[]>('/Sessions?activeWithinSeconds=120');
    const method: Record<string, PlexSession['decision']> = { DirectPlay: 'direct play', DirectStream: 'direct stream', Transcode: 'transcode' };
    return list.filter((s) => s.NowPlayingItem && ['Movie', 'Episode', 'Audio'].includes(s.NowPlayingItem.Type)).map((s) => {
      const i = s.NowPlayingItem as Record<string, any>;
      const t = s.TranscodingInfo as Record<string, any> | undefined;
      const streams = (i.MediaStreams ?? []) as Record<string, any>[];
      const video = streams.find((m) => m.Type === 'Video');
      const audio = streams.find((m) => m.Type === 'Audio' && m.Index === s.PlayState?.AudioStreamIndex) ?? streams.find((m) => m.Type === 'Audio');
      const sub = s.PlayState?.SubtitleStreamIndex !== undefined && s.PlayState?.SubtitleStreamIndex !== null
        ? streams.find((m) => m.Type === 'Subtitle' && m.Index === s.PlayState.SubtitleStreamIndex)
        : undefined;
      const reasons = (t?.TranscodeReasons ?? []) as string[];
      const burnSub = reasons.some((r) => /subtitle/i.test(r)) || Boolean(sub && t && BURN_IN_SUBS.test(String(sub.Codec ?? '')));
      const bitrate = Number(t?.Bitrate ?? i.MediaSources?.[0]?.Bitrate ?? video?.BitRate ?? 0);
      const stream: PlexStreamInfo = {
        sessionId: String(s.Id),
        ...(bitrate > 0 ? { bandwidth: Math.round(bitrate / 1000) } : {}),
        location: isLanAddress(s.RemoteEndPoint) ? 'lan' : 'wan',
        ...(s.RemoteEndPoint ? { ip: String(s.RemoteEndPoint) } : {}),
        ...(i.Container ? { container: String(i.Container).split(',')[0] } : {}),
        ...(video ? {
          videoCodec: video.Codec ? String(video.Codec) : undefined,
          videoResolution: resolutionLabel(video.Width, video.Height),
          videoDecision: t ? (t.IsVideoDirect ? 'direct stream' : 'transcode') : 'direct play',
        } : {}),
        ...(audio ? {
          audioCodec: audio.Codec ? String(audio.Codec) : undefined,
          audioChannels: audio.Channels ? Number(audio.Channels) : undefined,
          audioDecision: t ? (t.IsAudioDirect ? 'direct stream' : 'transcode') : 'direct play',
        } : {}),
        ...(sub ? { subtitleDecision: burnSub ? 'burn' : 'direct play' } : {}),
        ...(t && !t.IsVideoDirect ? {
          transcodeVideoCodec: t.VideoCodec ? String(t.VideoCodec) : undefined,
          transcodeResolution: resolutionLabel(t.Width, t.Height),
          transcodeHw: Boolean(t.HardwareAccelerationType && String(t.HardwareAccelerationType).toLowerCase() !== 'none'),
        } : {}),
        ...(t && !t.IsAudioDirect && t.AudioCodec ? { transcodeAudioCodec: String(t.AudioCodec) } : {}),
        ...(t && typeof t.CompletionPercentage === 'number' && Number.isFinite(t.CompletionPercentage) ? { transcodeProgress: Number(t.CompletionPercentage) } : {}),
        ...(reasons.length > 0 ? { transcodeReasons: reasons.map(String) } : {}),
      };
      const type = i.Type === 'Movie' ? 'movie' : i.Type === 'Audio' ? 'track' : 'episode';
      return {
        sessionKey: String(s.Id),
        sessionId: String(s.Id),
        ratingKey: String(i.Id),
        type,
        title: i.Name,
        ...(type === 'episode' && i.SeriesName ? { showTitle: i.SeriesName, season: i.ParentIndexNumber, episode: i.IndexNumber } : {}),
        ...(type === 'track' ? { showTitle: i.AlbumArtist || i.Artists?.[0], albumTitle: i.Album } : {}),
        aliases: providerIdsToAliases(i.ProviderIds ?? {}, i.Type),
        user: { id: String(s.UserId), title: s.UserName },
        state: s.PlayState?.IsPaused ? 'paused' : 'playing',
        viewOffset: Math.round((s.PlayState?.PositionTicks ?? 0) / 10_000),
        ...(i.RunTimeTicks ? { duration: Math.round(i.RunTimeTicks / 10_000) } : {}),
        decision: method[s.PlayState?.PlayMethod] ?? 'direct play',
        player: { title: s.DeviceName, product: s.Client, address: s.RemoteEndPoint, local: isLanAddress(s.RemoteEndPoint) },
        stream,
      };
    });
  }

  /** Stops an active session, optionally showing a message dialog on the viewer's client first. */
  async terminate(sessionId: string, reason?: string): Promise<void> {
    const id = encodeURIComponent(sessionId);
    if (reason?.trim()) {
      await this.#req(`/Sessions/${id}/Message`, {
        method: 'POST',
        body: JSON.stringify({ Header: 'Muse 360', Text: reason.trim(), TimeoutMs: 10_000 }),
      }).catch(() => {});
    }
    await this.#req(`/Sessions/${id}/Playing/Stop`, { method: 'POST' });
  }

  /**
   * Where an item's end credits start (ms):
   * - Jellyfin 10.10+: `/MediaSegments/{itemId}?includeSegmentTypes=Outro` (falls back to `Chapters` on older builds).
   * - Emby: `GET /Items?Ids={itemId}&Fields=Chapters` with `MarkerType === 'CreditsStart'`.
   */
  async creditsAt(itemId: string): Promise<number | undefined> {
    const fromChapters = async (): Promise<number | undefined> => {
      const res = await this.#req<{ Items?: { Chapters?: { MarkerType?: string; StartPositionTicks?: number }[] }[] }>(
        `/Items${query({ Ids: itemId, Fields: 'Chapters' })}`,
      );
      const credits = (res.Items?.[0]?.Chapters ?? []).filter(
        (c) => c.MarkerType === 'CreditsStart' && typeof c.StartPositionTicks === 'number' && c.StartPositionTicks > 0,
      );
      return credits.length ? Math.round(Math.min(...credits.map((c) => c.StartPositionTicks!)) / 10_000) : undefined;
    };

    if (this.flavor === 'emby') return fromChapters();

    try {
      const r = await this.#req<{ Items?: { Type?: string; StartTicks?: number }[] }>(`/MediaSegments/${encodeURIComponent(itemId)}?includeSegmentTypes=Outro`);
      const outro = (r.Items ?? []).filter((s) => s.Type === 'Outro' && typeof s.StartTicks === 'number' && s.StartTicks > 0);
      return outro.length ? Math.round(Math.min(...outro.map((s) => s.StartTicks!)) / 10_000) : undefined;
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 405)) {
        return fromChapters().catch(() => undefined);
      }
      throw err;
    }
  }

  async system(): Promise<{ id: string; name: string; version: string }> {
    const s = await this.#req<Record<string, any>>('/System/Info');
    return { id: s.Id, name: s.ServerName, version: s.Version };
  }

  async libraries(): Promise<JellyfinLibrary[]> {
    const list = await this.#req<Record<string, any>[]>('/Library/VirtualFolders');
    return list.map((l) => ({ id: l.ItemId, ...(l.Guid ? { guid: String(l.Guid) } : {}), name: l.Name, collectionType: l.CollectionType, locations: l.Locations ?? [] }));
  }

  /** One page of items. Pass `userId` to get that user's played/favorite state; pass `isPlayed`/`isFavorite` to filter server-side. */
  async items(o: { parentId?: string; includeItemTypes?: string[]; startIndex?: number; limit?: number; userId?: string; isPlayed?: boolean; isFavorite?: boolean } = {}): Promise<{
    items: JellyfinItem[];
    total: number;
    startIndex: number;
  }> {
    const startIndex = o.startIndex ?? 0;
    const params = query({
      ParentId: o.parentId,
      IncludeItemTypes: o.includeItemTypes?.join(','),
      Recursive: true,
      IsPlayed: o.isPlayed,
      IsFavorite: o.isFavorite,
      Fields: 'ProviderIds,Path,DateCreated,ParentId,Overview',
      StartIndex: startIndex,
      Limit: o.limit ?? 200,
    });
    const base = o.userId ? `/Users/${encodeURIComponent(o.userId)}/Items` : '/Items';
    const res = await this.#req<Record<string, any>>(base + params);
    return { items: ((res.Items ?? []) as Record<string, any>[]).map(toJellyfinItem), total: Number(res.TotalRecordCount ?? 0), startIndex };
  }

  /** Recent server activity log entries (playback, sign-ins, library scans). */
  async activityLog(o: { minDate?: string; startIndex?: number; limit?: number; hasUserId?: boolean } = {}): Promise<JellyfinActivityEntry[]> {
    const res = await this.#req<{ Items?: Record<string, any>[] }>(
      `/ActivityLog/Entries${query({ MinDate: o.minDate, StartIndex: o.startIndex ?? 0, Limit: o.limit ?? 200, HasUserId: o.hasUserId })}`,
    );
    return (res.Items ?? []).map((e) => ({
      id: Number(e.Id ?? 0),
      name: String(e.Name ?? ''),
      type: String(e.Type ?? ''),
      itemId: e.ItemId ? String(e.ItemId) : undefined,
      userId: e.UserId ? String(e.UserId) : undefined,
      date: String(e.Date ?? ''),
      severity: e.Severity ? String(e.Severity) : undefined,
    }));
  }

  async users(): Promise<JellyfinUser[]> {
    const list = await this.#req<Record<string, any>[]>('/Users');
    return list.map(toUser);
  }

  /** Reads one Jellyfin/Emby user and their policy. Returns null if not found (404). */
  async getUser(userId: string): Promise<JellyfinUser | null> {
    try {
      const u = await this.#req<Record<string, any>>(`/Users/${encodeURIComponent(userId)}`);
      return toUser(u);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  /** Creates a new Jellyfin/Emby user (and sets initial password; rolls back remote Emby account if password setup fails). */
  async createUser(name: string, password?: string): Promise<JellyfinUser> {
    const body = this.flavor === 'jellyfin' && password !== undefined
      ? { Name: name, Password: password }
      : { Name: name };
    const created = await this.#req<Record<string, any>>('/Users/New', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const user = toUser(created);
    if (!user.id) throw new Error('Jellyfin/Emby did not return a user ID');
    if (this.flavor === 'emby' && password !== undefined && password !== '') {
      try {
        await this.#req(`/Users/${encodeURIComponent(user.id)}/Password`, {
          method: 'POST',
          body: JSON.stringify({ Id: user.id, CurrentPw: '', NewPw: password }),
        });
      } catch (err) {
        await this.deleteUser(user.id).catch(() => {});
        throw err;
      }
    }
    return user;
  }

  /**
   * Updates a Jellyfin/Emby user's policy safely by fetching the full existing Policy object first
   * (POST /Users/{id}/Policy replaces the entire Policy DTO, resetting omitted fields).
   */
  async updateUserPolicy(userId: string, patch: JellyfinUserPolicy): Promise<void> {
    const encoded = encodeURIComponent(userId);
    const raw = await this.#req<Record<string, any>>(`/Users/${encoded}`);
    const policy: Record<string, any> = { ...(raw.Policy ?? {}) };
    if (patch.isAdministrator !== undefined) policy.IsAdministrator = patch.isAdministrator;
    if (patch.isDisabled !== undefined) policy.IsDisabled = patch.isDisabled;
    if (patch.enableAllFolders !== undefined) policy.EnableAllFolders = patch.enableAllFolders;
    if (patch.enabledFolders !== undefined) policy.EnabledFolders = patch.enabledFolders;
    if (patch.maxParentalRating !== undefined) {
      policy.MaxParentalRating = patch.maxParentalRating;
      if (patch.maxParentalRating === null) {
        if ('MaxParentalRatingScore' in policy) policy.MaxParentalRatingScore = null;
        if ('MaxParentalSubRating' in policy) policy.MaxParentalSubRating = null;
        if ('MaxParentalRatingSubScore' in policy) policy.MaxParentalRatingSubScore = null;
      } else if (typeof policy.MaxParentalRatingScore === 'number') {
        policy.MaxParentalRatingScore = patch.maxParentalRating;
      } else if (policy.MaxParentalRatingScore && typeof policy.MaxParentalRatingScore === 'object' && 'Value' in policy.MaxParentalRatingScore) {
        policy.MaxParentalRatingScore = { ...policy.MaxParentalRatingScore, Value: patch.maxParentalRating };
      }
    }
    if (patch.maxActiveSessions !== undefined) policy.MaxActiveSessions = patch.maxActiveSessions;
    if (patch.enableVideoPlaybackTranscoding !== undefined) {
      policy.EnableVideoPlaybackTranscoding = patch.enableVideoPlaybackTranscoding;
    }
    if (patch.remoteClientBitrateLimit !== undefined) {
      policy.RemoteClientBitrateLimit = patch.remoteClientBitrateLimit;
    }
    await this.#req(`/Users/${encoded}/Policy`, {
      method: 'POST',
      body: JSON.stringify(policy),
    });
  }

  /** Deletes a Jellyfin/Emby user (ignores 404 if already removed). */
  async deleteUser(userId: string): Promise<void> {
    try {
      await this.#req(`/Users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  }

  /** Downloads a user's Primary avatar image (returns null on 404 or if payload exceeds maxBytes). */
  async downloadUserAvatar(userId: string, maxBytes = 150_000): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    await this.ensureToken();
    const url = `${this.url}/Users/${encodeURIComponent(userId)}/Images/Primary?maxWidth=160&quality=85`;
    const res = await this.#fetch(url, { headers: this.#headers(), signal: AbortSignal.timeout(30_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(res.status, url, await res.text());
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    let bytes: Uint8Array;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      bytes = Buffer.concat(chunks);
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > maxBytes) return null;
    }
    return {
      bytes,
      contentType: res.headers.get('content-type') || '',
    };
  }

  // ---------- Quick Connect (Jellyfin 10.8+) ----------

  /** Checks whether Quick Connect is enabled on a Jellyfin server (always false on Emby). */
  async quickConnectEnabled(): Promise<boolean> {
    if (this.flavor === 'emby') return false;
    try {
      const res = await requestJson<boolean>(this.#fetch, `${this.url}/QuickConnect/Enabled`, {
        headers: this.#headers(undefined),
      });
      return Boolean(res);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 404 || err.status === 405)) return false;
      throw err;
    }
  }

  /** Starts a Quick Connect sign-in session; display `code` to the user and poll `quickConnectCheck(secret)`. */
  async quickConnectInitiate(): Promise<JellyfinQuickConnectResult> {
    if (this.flavor === 'emby') throw new Error('Quick Connect is only supported on Jellyfin');
    const res = await requestJson<Record<string, any>>(this.#fetch, `${this.url}/QuickConnect/Initiate`, {
      method: 'POST',
      headers: this.#headers(undefined),
    });
    if (!res?.Secret || !res?.Code) throw new Error('Jellyfin did not return a Quick Connect code');
    return { secret: String(res.Secret), code: String(res.Code), authenticated: Boolean(res.Authenticated) };
  }

  /** Polls a pending Quick Connect secret to check if the user approved the code on an existing Jellyfin client. */
  async quickConnectCheck(secret: string): Promise<JellyfinQuickConnectResult> {
    const res = await requestJson<Record<string, any>>(
      this.#fetch,
      `${this.url}/QuickConnect/Connect${query({ secret })}`,
      { headers: this.#headers(undefined) },
    );
    return {
      secret: String(res?.Secret ?? secret),
      code: String(res?.Code ?? ''),
      authenticated: Boolean(res?.Authenticated),
    };
  }

  /** Exchanges an approved Quick Connect secret for an access token and user profile. */
  async authenticateWithQuickConnect(secret: string): Promise<{ token: string; user: JellyfinUser }> {
    const res = await requestJson<Record<string, any>>(this.#fetch, `${this.url}/Users/AuthenticateWithQuickConnect`, {
      method: 'POST',
      headers: { ...this.#headers(undefined), 'content-type': 'application/json' },
      body: JSON.stringify({ Secret: secret }),
    });
    this.#token = res.AccessToken;
    const user = toUser(res.User ?? {});
    this.userId = user.id;
    return { token: res.AccessToken, user };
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

  /** Marks or unmarks an item as Favorite for a Jellyfin/Emby user. */
  async setFavorite(userId: string, itemId: string, favorite: boolean): Promise<void> {
    await this.#req(`/Users/${encodeURIComponent(userId)}/FavoriteItems/${encodeURIComponent(itemId)}`, {
      method: favorite ? 'POST' : 'DELETE',
    });
  }

  /** Sets a user's thumbs-up/down rating on a Jellyfin/Emby item, or null to clear. */
  async setLike(userId: string, itemId: string, like: boolean | null): Promise<void> {
    const path = `/Users/${encodeURIComponent(userId)}/Items/${encodeURIComponent(itemId)}/Rating`;
    if (like === null) {
      await this.#req(path, { method: 'DELETE' });
      return;
    }
    await this.#req(`${path}${query({ likes: like })}`, { method: 'POST' });
  }

  // ---------- Collections (BoxSets) ----------

  async collections(): Promise<PlexCollection[]> {
    const res = await this.#req<{ Items?: Record<string, any>[] }>('/Items?IncludeItemTypes=BoxSet&Recursive=true&Fields=ChildCount');
    return (res.Items ?? []).map((i) => ({
      ratingKey: String(i.Id),
      title: String(i.Name ?? ''),
      childCount: Number(i.ChildCount ?? 0),
    }));
  }

  async collectionItems(collectionId: string): Promise<string[] | null> {
    const check = await this.#req<{ Items?: Record<string, any>[] }>(`/Items${query({ Ids: collectionId })}`);
    if (!(check.Items ?? []).length) return null;
    const res = await this.#req<{ Items?: Record<string, any>[] }>(`/Items${query({ ParentId: collectionId, Recursive: false })}`);
    return (res.Items ?? []).map((i) => String(i.Id));
  }

  async createCollection(name: string, itemIds: string[]): Promise<string> {
    const CHUNK = 50;
    const first = itemIds.slice(0, CHUNK);
    const res = await this.#req<{ Id?: string }>(`/Collections${query({ Name: name, Ids: first.join(',') })}`, { method: 'POST' });
    if (!res?.Id) throw new Error('Jellyfin/Emby did not return a collection ID');
    const id = String(res.Id);
    if (itemIds.length > CHUNK) await this.addToCollection(id, itemIds.slice(CHUNK));
    return id;
  }

  async addToCollection(collectionId: string, itemIds: string[]): Promise<void> {
    const CHUNK = 50;
    for (let i = 0; i < itemIds.length; i += CHUNK) {
      const slice = itemIds.slice(i, i + CHUNK);
      await this.#req(`/Collections/${encodeURIComponent(collectionId)}/Items${query({ Ids: slice.join(',') })}`, { method: 'POST' });
    }
  }

  async removeFromCollection(collectionId: string, itemIds: string[]): Promise<void> {
    const CHUNK = 50;
    for (let i = 0; i < itemIds.length; i += CHUNK) {
      const slice = itemIds.slice(i, i + CHUNK);
      await this.#req(`/Collections/${encodeURIComponent(collectionId)}/Items${query({ Ids: slice.join(',') })}`, { method: 'DELETE' });
    }
  }

  async deleteCollection(collectionId: string): Promise<void> {
    try {
      await this.#req(`/Items/${encodeURIComponent(collectionId)}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  }

  /** Creates an audio playlist in Jellyfin / Emby; returns its playlist ID. */
  async createAudioPlaylist(name: string, itemIds: string[], userId?: string): Promise<string> {
    const uid = await this.resolveUserId(userId);
    const res = await this.#req<{ Id?: string }>('/Playlists', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Name: name, Ids: itemIds, MediaType: 'Audio', IsPublic: true, ...(uid ? { UserId: uid } : {}) }),
    });
    if (!res?.Id) throw new Error('Jellyfin/Emby did not return a playlist ID');
    return String(res.Id);
  }

  /** Lists items in a Jellyfin/Emby playlist, returning null if the playlist was deleted (404). */
  async playlistItems(playlistId: string, userId?: string): Promise<JellyfinPlaylistItem[] | null> {
    const uid = await this.resolveUserId(userId);
    try {
      const res = await this.#req<{ Items?: Record<string, any>[] }>(
        `/Playlists/${encodeURIComponent(playlistId)}/Items${query({ UserId: uid })}`,
      );
      return (res.Items ?? []).map((i) => ({
        itemId: String(i.Id ?? ''),
        playlistItemId: i.PlaylistItemId ? String(i.PlaylistItemId) : '',
      }));
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  async addToPlaylist(playlistId: string, itemIds: string[], userId?: string): Promise<void> {
    if (!itemIds.length) return;
    const uid = await this.resolveUserId(userId);
    const CHUNK = 50;
    for (let i = 0; i < itemIds.length; i += CHUNK) {
      const slice = itemIds.slice(i, i + CHUNK);
      await this.#req(`/Playlists/${encodeURIComponent(playlistId)}/Items${query({ ids: slice.join(','), userId: uid })}`, { method: 'POST' });
    }
  }

  async removeFromPlaylist(playlistId: string, entryIds: string[]): Promise<void> {
    if (!entryIds.length) return;
    // Delete in reverse order so Jellyfin's positional PlaylistItem{N} re-indexing keeps earlier slice indices invariant.
    const CHUNK = 50;
    const slices: string[][] = [];
    for (let i = 0; i < entryIds.length; i += CHUNK) slices.push(entryIds.slice(i, i + CHUNK));
    for (let s = slices.length - 1; s >= 0; s--) {
      await this.#req(`/Playlists/${encodeURIComponent(playlistId)}/Items${query({ entryIds: slices[s]!.join(',') })}`, { method: 'DELETE' });
    }
  }

  /**
   * Updates a Jellyfin/Emby audio playlist in-place without changing its ID or losing existing tracks if the add fails.
   * Recreates the playlist if it returns 404 (or lacks PlaylistItemIds) and `opts.name` is provided.
   */
  async replaceAudioPlaylist(
    playlistId: string,
    itemIds: string[],
    opts: { name?: string; userId?: string } = {},
  ): Promise<string> {
    const uid = await this.resolveUserId(opts.userId);
    const existing = await this.playlistItems(playlistId, uid);
    if (existing === null) {
      if (!opts.name) throw new HttpError(404, `${this.url}/Playlists/${encodeURIComponent(playlistId)}/Items`, 'Playlist not found');
      if (!itemIds.length) return playlistId;
      return this.createAudioPlaylist(opts.name, itemIds, uid);
    }
    if (!itemIds.length) {
      const oldEntries = existing.map((e) => e.playlistItemId).filter(Boolean);
      if (oldEntries.length) await this.removeFromPlaylist(playlistId, oldEntries);
      return playlistId;
    }
    if (existing.length === itemIds.length && existing.every((e, i) => e.itemId === itemIds[i])) {
      return playlistId;
    }
    if (existing.some((e) => !e.playlistItemId) && opts.name) {
      const nextId = await this.createAudioPlaylist(opts.name, itemIds, uid);
      await this.deletePlaylist(playlistId).catch(() => undefined);
      return nextId;
    }
    // Append replacement items before removing superseded entries so a failed POST preserves the old playlist.
    await this.addToPlaylist(playlistId, itemIds, uid);
    const oldEntries = existing.map((e) => e.playlistItemId).filter(Boolean);
    if (oldEntries.length) {
      await this.removeFromPlaylist(playlistId, oldEntries);
    }
    return playlistId;
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    try {
      await this.#req(`/Items/${encodeURIComponent(playlistId)}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  }

  // ---------- Artwork & Metadata Curation ----------

  /** Downloads an item's current Primary or Backdrop image bytes (null if not set / 404). */
  async downloadImage(itemId: string, imageType: 'Primary' | 'Backdrop' = 'Primary'): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    await this.ensureToken();
    const url = `${this.url}/Items/${encodeURIComponent(itemId)}/Images/${encodeURIComponent(imageType)}`;
    const res = await this.#fetch(url, { headers: this.#headers(), signal: AbortSignal.timeout(30_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(res.status, url, await res.text());
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || 'image/jpeg',
    };
  }

  /** Uploads a Primary or Backdrop image directly (both Jellyfin and Emby expect a raw Base64 body with image/* Content-Type). */
  async uploadImage(itemId: string, imageType: 'Primary' | 'Backdrop', bytes: Uint8Array, contentType = 'image/jpeg'): Promise<void> {
    await this.ensureToken();
    const url = `${this.url}/Items/${encodeURIComponent(itemId)}/Images/${encodeURIComponent(imageType)}`;
    const base64Body = Buffer.from(bytes).toString('base64');
    const res = await this.#fetch(url, {
      method: 'POST',
      headers: { ...this.#headers(), 'content-type': contentType },
      body: base64Body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new HttpError(res.status, url, await res.text());
  }

  /** Lists available remote artwork candidates from Jellyfin/Emby metadata providers. */
  async remoteImages(itemId: string, imageType?: 'Primary' | 'Backdrop'): Promise<PlexArtwork[]> {
    const res = await this.#req<{ Images?: Record<string, any>[] }>(
      `/Items/${encodeURIComponent(itemId)}/RemoteImages${query({ Type: imageType, Limit: 20 })}`,
    );
    return (res.Images ?? []).map((img) => ({
      key: String(img.Url ?? ''),
      thumb: String(img.ThumbnailUrl ?? img.Url ?? ''),
      provider: img.ProviderName ? String(img.ProviderName) : undefined,
      selected: false,
    }));
  }

  /** Asks Jellyfin/Emby to download and apply a remote image URL as Primary or Backdrop artwork. */
  async setRemoteImage(itemId: string, imageType: 'Primary' | 'Backdrop', imageUrl: string): Promise<void> {
    await this.#req(
      `/Items/${encodeURIComponent(itemId)}/RemoteImages/Download${query({ type: imageType, imageUrl })}`,
      { method: 'POST' },
    );
  }

  /** Updates ForcedSortName and/or Overview on a Jellyfin/Emby item (fetches full DTO first as POST /Items/{id} replaces it). */
  async updateMetadata(itemId: string, fields: { sortName?: string; overview?: string }, userId?: string): Promise<void> {
    const uid = await this.resolveUserId(userId);
    if (!uid) throw new Error('Could not resolve a Jellyfin/Emby user ID to edit item metadata');
    const dto = await this.#req<Record<string, any>>(`/Users/${encodeURIComponent(uid)}/Items/${encodeURIComponent(itemId)}`);
    const locked = new Set<string>(Array.isArray(dto.LockedFields) ? dto.LockedFields.map(String) : []);
    if (fields.sortName !== undefined) {
      dto.ForcedSortName = fields.sortName;
      if (fields.sortName) dto.SortName = fields.sortName;
      else delete dto.SortName;
    }
    if (fields.overview !== undefined) {
      dto.Overview = fields.overview;
      locked.add('Overview');
    }
    dto.LockedFields = [...locked];
    await this.#req(`/Items/${encodeURIComponent(itemId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(dto),
    });
  }

  // ---------- Real stream inspection, item refresh & server health ----------

  /** Reads analyzed MediaSources, MediaStreams, and intro/credits markers for an item, mapped to PlexMediaInfo. */
  async mediaInfo(itemId: string): Promise<PlexMediaInfo | undefined> {
    const res = await this.#req<{ Items?: Record<string, any>[] }>(
      `/Items${query({ Ids: itemId, Fields: 'MediaSources,MediaStreams,Path,Overview,SortName,ForcedSortName,Chapters' })}`,
    );
    const it = res.Items?.[0];
    if (!it) return undefined;
    const isLeafMedia = it.Type === 'Movie' || it.Type === 'Episode';
    const chapters = (it.Chapters ?? []) as { MarkerType?: string }[];
    let hasIntro = chapters.some((c) => c.MarkerType === 'IntroStart');
    let hasCredits = chapters.some((c) => c.MarkerType === 'CreditsStart');
    let markerCount = chapters.filter((c) => c.MarkerType === 'IntroStart' || c.MarkerType === 'CreditsStart').length;
    if (this.flavor !== 'emby' && isLeafMedia) {
      const segs = await this.#req<{ Items?: { Type?: string }[] }>(`/MediaSegments/${encodeURIComponent(itemId)}`).catch(() => undefined);
      if (segs?.Items) {
        const segIntro = segs.Items.some((s) => s.Type === 'Intro');
        const segOutro = segs.Items.some((s) => s.Type === 'Outro');
        hasIntro = hasIntro || segIntro;
        hasCredits = hasCredits || segOutro;
        markerCount = Math.max(markerCount, segs.Items.filter((s) => s.Type === 'Intro' || s.Type === 'Outro').length);
      }
    }
    const sources = (it.MediaSources ?? []) as Record<string, any>[];
    const media: PlexMediaPart[] = sources.map((src, idx) => {
      const rawStreams = (src.MediaStreams ?? it.MediaStreams ?? []) as Record<string, any>[];
      const video = rawStreams.find((s) => s.Type === 'Video');
      const audio = rawStreams.find((s) => s.Type === 'Audio');
      const streams: PlexTrackStream[] = rawStreams
        .filter((s) => ['Video', 'Audio', 'Subtitle'].includes(String(s.Type)))
        .map((s, si): PlexTrackStream => {
          const st = String(s.Type).toLowerCase() as 'video' | 'audio' | 'subtitle';
          const codec = s.Codec ? String(s.Codec) : undefined;
          const range = String(s.VideoRangeType ?? s.VideoRange ?? '');
          const hdr = st === 'video' && range && !/^sdr$/i.test(range) ? range : undefined;
          return {
            id: String(s.Index ?? si),
            streamType: st,
            codec,
            language: s.DisplayLanguage ? String(s.DisplayLanguage) : s.Language ? String(s.Language) : undefined,
            languageCode: s.Language ? String(s.Language) : undefined,
            title: s.Title ? String(s.Title) : undefined,
            displayTitle: s.DisplayTitle ? String(s.DisplayTitle) : undefined,
            default: Boolean(s.IsDefault),
            forced: Boolean(s.IsForced),
            channels: s.Channels ? Number(s.Channels) : undefined,
            hdr,
            burnRisk: st === 'subtitle' && Boolean(codec && BURN_IN_SUBS.test(codec)),
          };
        });
      return {
        id: String(src.Id ?? idx),
        file: src.Path ? String(src.Path) : it.Path ? String(it.Path) : undefined,
        size: src.Size ? Number(src.Size) : undefined,
        container: src.Container ? String(src.Container) : undefined,
        duration: src.RunTimeTicks ? Math.round(Number(src.RunTimeTicks) / 10_000) : undefined,
        videoResolution: resolutionLabel(video?.Width, video?.Height),
        videoCodec: video?.Codec ? String(video.Codec) : undefined,
        audioCodec: audio?.Codec ? String(audio.Codec) : undefined,
        audioChannels: audio?.Channels ? Number(audio.Channels) : undefined,
        bitrate: src.Bitrate ? Math.round(Number(src.Bitrate) / 1000) : undefined,
        accessible: true,
        exists: true,
        streams,
      };
    });
    return {
      ratingKey: String(it.Id),
      type: it.Type === 'Movie' ? 'movie' : it.Type === 'Series' ? 'show' : String(it.Type ?? '').toLowerCase(),
      title: String(it.Name ?? ''),
      titleSort: it.ForcedSortName ? String(it.ForcedSortName) : it.SortName ? String(it.SortName) : undefined,
      summary: it.Overview ? String(it.Overview) : undefined,
      unavailable: false,
      analyzed: media.some((m) => m.streams.length > 0),
      ...(isLeafMedia || markerCount > 0 ? { markers: { hasIntro, hasCredits, count: markerCount } } : {}),
      media,
    };
  }

  /** Ask Jellyfin/Emby to re-scan metadata and media streams for one item. */
  async refreshItem(itemId: string): Promise<void> {
    await this.#req(`/Items/${encodeURIComponent(itemId)}/Refresh?Recursive=true&MetadataRefreshMode=FullRefresh`, { method: 'POST' });
  }

  /** Live server info + scheduled maintenance tasks for Settings → Plex and Jellyfin → Health. */
  async systemHealth(): Promise<JellyfinHealth> {
    const [info, rawTasks] = await Promise.all([
      this.#req<Record<string, any>>('/System/Info'),
      this.#req<Record<string, any>[]>('/ScheduledTasks').catch(() => []),
    ]);
    return {
      id: String(info.Id ?? ''),
      name: String(info.ServerName ?? ''),
      version: String(info.Version ?? ''),
      operatingSystem: info.OperatingSystemDisplayName || info.OperatingSystem ? String(info.OperatingSystemDisplayName || info.OperatingSystem) : undefined,
      hasPendingRestart: Boolean(info.HasPendingRestart),
      hasUpdateAvailable: Boolean(info.HasUpdateAvailable),
      tasks: rawTasks.slice(0, 30).map((t) => ({
        id: String(t.Id),
        name: String(t.Name ?? ''),
        key: t.Key ? String(t.Key) : undefined,
        state: String(t.State ?? 'Idle'),
        lastRun: t.LastExecutionResult?.EndTimeUtc ? String(t.LastExecutionResult.EndTimeUtc) : undefined,
        lastStatus: t.LastExecutionResult?.Status ? String(t.LastExecutionResult.Status) : undefined,
      })),
    };
  }

  /** Trigger a scheduled Jellyfin/Emby task by ID. */
  async runTask(taskId: string): Promise<void> {
    await this.#req(`/ScheduledTasks/Running/${encodeURIComponent(taskId)}`, { method: 'POST' });
  }

  /** Reads hardware transcoding & tone-mapping configuration (returns null if unauthorized/unsupported). */
  async encodingConfig(): Promise<JellyfinEncodingConfig | null> {
    try {
      const cfg = await this.#req<Record<string, any>>('/System/Configuration/encoding');
      const mode = cfg?.HardwareAccelerationMode !== undefined ? Number(cfg.HardwareAccelerationMode) : undefined;
      return {
        hardwareAccelerationType: cfg?.HardwareAccelerationType !== undefined ? String(cfg.HardwareAccelerationType) : undefined,
        ...(mode !== undefined && Number.isFinite(mode) ? { hardwareAccelerationMode: mode } : {}),
        enableTonemapping: cfg?.EnableTonemapping !== undefined ? Boolean(cfg.EnableTonemapping) : undefined,
        enableVppTonemapping: cfg?.EnableVppTonemapping !== undefined ? Boolean(cfg.EnableVppTonemapping) : undefined,
      };
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403 || err.status === 404)) return null;
      throw err;
    }
  }

  /** Lists installed Jellyfin/Emby plugins (returns empty list if unauthorized/unsupported). */
  async plugins(): Promise<JellyfinPlugin[]> {
    try {
      const list = await this.#req<Record<string, any>[]>('/Plugins');
      return (Array.isArray(list) ? list : []).map((p) => ({
        id: String(p.Id ?? ''),
        name: String(p.Name ?? ''),
        version: p.Version ? String(p.Version) : undefined,
        status: p.Status ? String(p.Status) : undefined,
      }));
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403 || err.status === 404)) return [];
      throw err;
    }
  }
}

const tags = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && !!t.trim()) : []);

const toUser = (u: Record<string, any>): JellyfinUser => {
  const pol = (u.Policy ?? {}) as Record<string, any>;
  const scoreVal = typeof pol.MaxParentalRatingScore === 'number'
    ? pol.MaxParentalRatingScore
    : pol.MaxParentalRatingScore?.Value;
  const maxRating = pol.MaxParentalRating ?? scoreVal;
  // Emby can turn its list of tags around: with this set, only titles carrying one of them are shown.
  const inclusive = pol.IsTagBlockingModeInclusive === true;
  const blocked = inclusive ? [] : tags(pol.BlockedTags);
  const only = inclusive ? [...tags(pol.IncludeTags), ...tags(pol.BlockedTags)] : tags(pol.AllowedTags);
  return {
    id: u.Id,
    name: u.Name,
    isAdmin: Boolean(pol.IsAdministrator),
    ...(pol.IsDisabled !== undefined ? { isDisabled: Boolean(pol.IsDisabled) } : {}),
    ...(pol.EnableAllFolders !== undefined ? { enableAllFolders: Boolean(pol.EnableAllFolders) } : {}),
    ...(Array.isArray(pol.EnabledFolders) ? { enabledFolders: pol.EnabledFolders.map(String) } : {}),
    ...(Array.isArray(pol.ExcludedSubFolders) && pol.ExcludedSubFolders.length ? { excludesFolders: true } : {}),
    ...(typeof maxRating === 'number' && Number.isFinite(maxRating) ? { maxParentalRating: maxRating } : {}),
    ...(blocked.length ? { blockedTags: blocked } : {}),
    ...(only.length ? { allowedTags: only } : {}),
    ...(Array.isArray(pol.BlockUnratedItems) && pol.BlockUnratedItems.some((k: unknown) => k === 'Movie' || k === 'Series') ? { blockUnrated: true } : {}),
    ...(typeof pol.MaxActiveSessions === 'number' && Number.isFinite(pol.MaxActiveSessions) ? { maxActiveSessions: pol.MaxActiveSessions } : {}),
    ...(pol.EnableVideoPlaybackTranscoding !== undefined ? { enableVideoPlaybackTranscoding: Boolean(pol.EnableVideoPlaybackTranscoding) } : {}),
    ...(typeof pol.RemoteClientBitrateLimit === 'number' && Number.isFinite(pol.RemoteClientBitrateLimit) ? { remoteClientBitrateLimit: pol.RemoteClientBitrateLimit } : {}),
    ...(u.PrimaryImageTag ? { hasAvatar: true } : {}),
  };
};

const JELLYFIN_EVENTS: Record<string, string> = {
  ItemAdded: 'library.new',
  PlaybackStart: 'media.play',
  PlaybackStop: 'media.stop',
  PlaybackProgress: 'media.progress',
};

const EMBY_EVENTS: Record<string, string> = {
  'library.new': 'library.new',
  'playback.start': 'media.play',
  'playback.pause': 'media.pause',
  'playback.unpause': 'media.resume',
  'playback.stop': 'media.stop',
  'item.markplayed': 'media.scrobble',
  'item.markunplayed': 'media.unscrobble',
  'item.rate': 'media.rate',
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

/** Parse Emby's native Webhook JSON payload (Emby 4.7.9+/4.8/4.9 `{ Event, Server, User, Item, PlaybackInfo }`). */
export function parseEmbyWebhook(payload: string | Record<string, any>): MediaServerEvent {
  const p: Record<string, any> = typeof payload === 'string' ? JSON.parse(payload) : payload;
  const rawEvent = String(p.Event ?? '').toLowerCase();
  let event = EMBY_EVENTS[rawEvent] ?? rawEvent;
  if (rawEvent === 'playback.stop') {
    const completed = p.PlaybackInfo?.PlayedToCompletion ?? p.PlayedToCompletion;
    if (completed === true || completed === 'True' || completed === 'true') event = 'media.scrobble';
  }
  const item = (p.Item ?? {}) as Record<string, any>;
  const user = p.User as Record<string, any> | undefined;
  return {
    event,
    ratingKey: item.Id != null ? String(item.Id) : undefined,
    type: item.Type,
    title: item.Name,
    guids: providerIdsToAliases(item.ProviderIds, item.Type),
    user: user && (user.Id != null || user.Name) ? { id: user.Id != null ? String(user.Id) : undefined, title: user.Name } : undefined,
    serverId: p.Server?.Id != null ? String(p.Server.Id) : undefined,
  };
}
