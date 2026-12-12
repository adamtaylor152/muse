// Home Assistant `media_player` bridge provider:
// Discovers `media_player.*` entities via HA REST API (`/api/states`), controls playback/volume/grouping,
// and supports native `media_player.play_media` announcements (`announce: true`) + TTS services.
import { safeSpeakerFetch, type SafeNetOptions } from '../net.ts';
import type { AnnounceRequest, DiscoveredEndpoint, PlayerCapability, PlayerProvider, PlayStreamRequest } from '../types.ts';

export type HomeAssistantConfig = {
  url: string;
  token: string;
  enabled: boolean;
  ttsEntityId?: string | null;
};

export type HomeAssistantProviderOptions = SafeNetOptions & {
  getConfig: () => HomeAssistantConfig | null | Promise<HomeAssistantConfig | null>;
};

type HaStateEntity = {
  entity_id: string;
  state: string;
  attributes?: {
    friendly_name?: string;
    supported_features?: number;
    volume_level?: number;
    is_volume_muted?: boolean;
    media_title?: string;
    media_artist?: string;
    group_members?: string[];
    device_class?: string;
  };
};

// Home Assistant MediaPlayerEntityFeature bitmask flags
const HA_FEAT_PAUSE = 1;
const HA_FEAT_SEEK = 2;
const HA_FEAT_VOLUME_SET = 4;
const HA_FEAT_VOLUME_MUTE = 8;
const HA_FEAT_STOP = 4096;
const HA_FEAT_PLAY = 16384;
const HA_FEAT_GROUPING = 524288;
const HA_FEAT_MEDIA_ANNOUNCE = 1048576;

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/** Maps a Home Assistant `media_player.*` state object to a Muse `DiscoveredEndpoint`. */
export function parseHaMediaPlayerState(entity: HaStateEntity, haHost: string, haPort: number): DiscoveredEndpoint | null {
  if (!entity.entity_id || !entity.entity_id.startsWith('media_player.')) return null;
  if (entity.state === 'unavailable') return null;
  const attrs = entity.attributes ?? {};
  const feats = typeof attrs.supported_features === 'number' ? attrs.supported_features : 0;
  const capabilities: PlayerCapability[] = ['play', 'pause', 'stop', 'announce'];
  if ((feats & HA_FEAT_SEEK) !== 0) capabilities.push('seek');
  if ((feats & HA_FEAT_VOLUME_SET) !== 0 || typeof attrs.volume_level === 'number') capabilities.push('volume');
  if ((feats & HA_FEAT_VOLUME_MUTE) !== 0 || typeof attrs.is_volume_muted === 'boolean') capabilities.push('mute');
  if ((feats & HA_FEAT_GROUPING) !== 0) capabilities.push('group');

  const members = Array.isArray(attrs.group_members)
    ? attrs.group_members.filter((m): m is string => typeof m === 'string')
    : [];
  const grouped = members.length > 1;

  return {
    protocol: 'homeassistant',
    endpointId: `ha:${entity.entity_id}`,
    name: attrs.friendly_name?.trim() || entity.entity_id.replace(/^media_player\./, ''),
    host: haHost,
    port: haPort,
    udn: entity.entity_id,
    model: 'Home Assistant media_player',
    manufacturer: 'Home Assistant',
    capabilities: [...new Set(capabilities)],
    metadata: {
      entityId: entity.entity_id,
      haState: entity.state,
      supportsNativeAnnounce: String((feats & HA_FEAT_MEDIA_ANNOUNCE) !== 0),
      ...(feats & HA_FEAT_PLAY ? { hasPlay: '1' } : {}),
      ...(feats & HA_FEAT_PAUSE ? { hasPause: '1' } : {}),
      ...(feats & HA_FEAT_STOP ? { hasStop: '1' } : {}),
    },
    groupId: grouped ? `ha:${members[0]}` : null,
    groupCoordinatorId: grouped ? (members[0] ?? null) : null,
    groupMemberIds: grouped ? members : undefined,
    lastSeenAt: new Date().toISOString(),
  };
}

export class HomeAssistantPlayerProvider implements PlayerProvider {
  readonly protocol = 'homeassistant' as const;
  readonly label = 'Home Assistant';
  private readonly getConfig: HomeAssistantProviderOptions['getConfig'];
  private readonly allowLoopback: boolean;

  constructor(opts: HomeAssistantProviderOptions) {
    this.getConfig = opts.getConfig;
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private async requireConfig(): Promise<HomeAssistantConfig> {
    const cfg = await this.getConfig();
    if (!cfg || !cfg.enabled || !cfg.url?.trim() || !cfg.token?.trim()) {
      throw new Error('Home Assistant bridge is not configured or disabled');
    }
    return cfg;
  }

  private entityId(ep: DiscoveredEndpoint): string {
    return ep.metadata?.entityId || ep.udn || ep.endpointId.replace(/^ha:/, '');
  }

  private async callService(
    cfg: HomeAssistantConfig,
    domain: string,
    service: string,
    data: Record<string, unknown>,
    timeoutMs = 5000,
  ): Promise<void> {
    const url = `${normalizeBaseUrl(cfg.url)}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`;
    const { res } = await safeSpeakerFetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(data),
      timeoutMs,
    }, { allowLoopback: this.allowLoopback });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Home Assistant ${domain}.${service} failed (HTTP ${res.status}): ${txt.slice(0, 140)}`);
    }
  }

  /** Tests connectivity to Home Assistant and returns the count of reachable `media_player.*` entities. */
  async testConnection(overrideCfg?: HomeAssistantConfig): Promise<{ ok: true; entityCount: number; entities: string[] }> {
    const cfg = overrideCfg ?? (await this.requireConfig());
    const base = normalizeBaseUrl(cfg.url);
    const { res } = await safeSpeakerFetch(`${base}/api/states`, {
      method: 'GET',
      headers: { authorization: `Bearer ${cfg.token}` },
      timeoutMs: 4500,
    }, { allowLoopback: this.allowLoopback });
    if (!res.ok) {
      throw new Error(`Home Assistant returned HTTP ${res.status}`);
    }
    const states = (await res.json()) as HaStateEntity[];
    const players = Array.isArray(states)
      ? states.filter((s) => s.entity_id?.startsWith('media_player.') && s.state !== 'unavailable')
      : [];
    return {
      ok: true,
      entityCount: players.length,
      entities: players.map((p) => p.entity_id),
    };
  }

  async discover(timeoutMs = 3500): Promise<DiscoveredEndpoint[]> {
    const cfg = await this.getConfig();
    if (!cfg || !cfg.enabled || !cfg.url?.trim() || !cfg.token?.trim()) return [];
    try {
      const base = normalizeBaseUrl(cfg.url);
      const parsedBase = new URL(base);
      const haHost = parsedBase.hostname;
      const haPort = parsedBase.port ? Number(parsedBase.port) : (parsedBase.protocol === 'https:' ? 443 : 80);
      const { res } = await safeSpeakerFetch(`${base}/api/states`, {
        method: 'GET',
        headers: { authorization: `Bearer ${cfg.token}` },
        timeoutMs: Math.max(1500, timeoutMs),
      }, { allowLoopback: this.allowLoopback });
      if (!res.ok) return [];
      const states = (await res.json()) as HaStateEntity[];
      if (!Array.isArray(states)) return [];
      const out: DiscoveredEndpoint[] = [];
      for (const s of states) {
        const ep = parseHaMediaPlayerState(s, haHost, haPort);
        if (ep) out.push(ep);
      }
      return out;
    } catch {
      return [];
    }
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const cfg = await this.requireConfig();
    const entity_id = this.entityId(ep);
    await this.callService(cfg, 'media_player', 'play_media', {
      entity_id,
      media_content_id: req.streamUrl,
      media_content_type: 'music',
      extra: {
        title: req.track.title,
        thumb: req.track.coverUrl ?? undefined,
      },
    });
    if (req.startSec && req.startSec > 1 && ep.capabilities.includes('seek')) {
      try {
        await this.seek(ep, req.startSec);
        return { positionSec: req.startSec };
      } catch {
        return { positionSec: 0 };
      }
    }
    return { positionSec: 0 };
  }

  async announce(ep: DiscoveredEndpoint, req: AnnounceRequest): Promise<void> {
    const cfg = await this.requireConfig();
    const entity_id = this.entityId(ep);
    // Prefer audio URL with Home Assistant native `announce: true` (HA ducks/resumes natively on supported speakers)
    if (req.streamUrl) {
      await this.callService(cfg, 'media_player', 'play_media', {
        entity_id,
        media_content_id: req.streamUrl,
        media_content_type: 'music',
        announce: true,
        extra: { title: req.title ?? 'Muse Announcement' },
      });
      return;
    }
    if (req.text?.trim()) {
      // Use Home Assistant `tts.speak` when a TTS entity is configured, else fallback to `tts.cloud_say`.
      if (cfg.ttsEntityId?.trim()) {
        await this.callService(cfg, 'tts', 'speak', {
          entity_id: cfg.ttsEntityId.trim(),
          media_player_entity_id: entity_id,
          message: req.text.trim(),
        });
      } else {
        await this.callService(cfg, 'tts', 'cloud_say', {
          entity_id,
          message: req.text.trim(),
        });
      }
      return;
    }
    throw new Error('Announcement requires either audioUrl or text');
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'media_pause', { entity_id: this.entityId(ep) });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'media_play', { entity_id: this.entityId(ep) });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'media_stop', { entity_id: this.entityId(ep) });
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'media_seek', {
      entity_id: this.entityId(ep),
      seek_position: Math.max(0, sec),
    });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'volume_set', {
      entity_id: this.entityId(ep),
      volume_level: Math.max(0, Math.min(1, volume)),
    });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'volume_mute', {
      entity_id: this.entityId(ep),
      is_volume_muted: muted,
    });
  }

  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'join', {
      entity_id: this.entityId(coordinator),
      group_members: [this.entityId(ep)],
    });
  }

  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    const cfg = await this.requireConfig();
    await this.callService(cfg, 'media_player', 'unjoin', {
      entity_id: this.entityId(ep),
    });
  }
}
