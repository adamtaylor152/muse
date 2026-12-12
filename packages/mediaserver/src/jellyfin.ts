import { HttpError, requestJson, query, trimSlash, type Fetch } from './http.ts';
import { providerIdsToAliases, type Alias } from './guids.ts';
import type { MediaServerEvent, PlexCollection, PlexMediaInfo, PlexMediaPart, PlexSession, PlexStreamInfo, PlexTrackStream } from './plex.ts';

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
  maxParentalRating?: number;
  hasAvatar?: boolean;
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
      Fields: 'ProviderIds,Path,DateCreated,ParentId',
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

  // ---------- Collections (BoxSets) ----------

  async collections(): Promise<PlexCollection[]> {
    const res = await this.#req<{ Items?: Record<string, any>[] }>('/Items?IncludeItemTypes=BoxSet&Recursive=true&Fields=ChildCount');
    return (res.Items ?? []).map((i) => ({
      ratingKey: String(i.Id),
      title: String(i.Name ?? ''),
      childCount: Number(i.ChildCount ?? 0),
    }));
  }

  async collectionItems(collectionId: string): Promise<string[]> {
    const res = await this.#req<{ Items?: Record<string, any>[] }>(`/Items?ParentId=${encodeURIComponent(collectionId)}&Recursive=true`);
    return (res.Items ?? []).map((i) => String(i.Id));
  }

  async createCollection(name: string, itemIds: string[]): Promise<string> {
    const res = await this.#req<{ Id: string }>(`/Collections${query({ Name: name, Ids: itemIds.join(',') })}`, { method: 'POST' });
    return String(res.Id);
  }

  async addToCollection(collectionId: string, itemIds: string[]): Promise<void> {
    if (!itemIds.length) return;
    await this.#req(`/Collections/${encodeURIComponent(collectionId)}/Items${query({ Ids: itemIds.join(',') })}`, { method: 'POST' });
  }

  async removeFromCollection(collectionId: string, itemIds: string[]): Promise<void> {
    if (!itemIds.length) return;
    await this.#req(`/Collections/${encodeURIComponent(collectionId)}/Items${query({ Ids: itemIds.join(',') })}`, { method: 'DELETE' });
  }

  async deleteCollection(collectionId: string): Promise<void> {
    await this.#req(`/Items/${encodeURIComponent(collectionId)}`, { method: 'DELETE' });
  }

  /** Creates an audio playlist in Jellyfin / Emby; returns its playlist ID. */
  async createAudioPlaylist(name: string, itemIds: string[], userId?: string): Promise<string> {
    const uid = userId ?? this.userId;
    const res = await this.#req<{ Id: string }>('/Playlists', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Name: name, Ids: itemIds, MediaType: 'Audio', IsPublic: true, ...(uid ? { UserId: uid } : {}) }),
    });
    return String(res.Id);
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    await this.#req(`/Items/${encodeURIComponent(playlistId)}`, { method: 'DELETE' });
  }

  // ---------- Real stream inspection, item refresh & server health ----------

  /** Reads analyzed MediaSources and MediaStreams for an item, mapped to the shared PlexMediaInfo shape. */
  async mediaInfo(itemId: string): Promise<PlexMediaInfo | undefined> {
    const res = await this.#req<{ Items?: Record<string, any>[] }>(
      `/Items${query({ Ids: itemId, Fields: 'MediaSources,MediaStreams,Path,Overview,SortName' })}`,
    );
    const it = res.Items?.[0];
    if (!it) return undefined;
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
      titleSort: it.SortName ? String(it.SortName) : undefined,
      summary: it.Overview ? String(it.Overview) : undefined,
      unavailable: false,
      analyzed: media.some((m) => m.streams.length > 0),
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
}

const toUser = (u: Record<string, any>): JellyfinUser => {
  const maxRating = u.Policy?.MaxParentalRating ?? u.Policy?.MaxParentalRatingScore?.Value;
  return {
    id: u.Id,
    name: u.Name,
    isAdmin: Boolean(u.Policy?.IsAdministrator),
    ...(typeof maxRating === 'number' && Number.isFinite(maxRating) ? { maxParentalRating: maxRating } : {}),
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
