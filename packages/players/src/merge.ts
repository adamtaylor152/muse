// Automatic Physical Device Merging: collapses a physical speaker discovered across multiple protocols
// (e.g., Sonos + AirPlay + DLNA on the same IP/MAC) into a single clean speaker card, choosing the highest-fidelity protocol.
import { createHash } from 'node:crypto';
import type { DiscoveredEndpoint, MergedPlayer, PlayerCapability, PlayerProtocol } from './types.ts';

/** Highest-priority native protocol wins when the same physical speaker speaks multiple protocols. */
export const PROTOCOL_PRIORITY: readonly PlayerProtocol[] = [
  'sonos',
  'sendspin',
  'airplay',
  'cast',
  'squeezelite',
  'snapcast',
  'wiim',
  'heos',
  'bluos',
  'musiccast',
  'dlna',
  'mpd',
  'homeassistant',
  'jukebox',
  'connect',
];

const PROTOCOL_RANK = new Map<PlayerProtocol, number>(PROTOCOL_PRIORITY.map((p, i) => [p, i]));

export function protocolRank(p: PlayerProtocol): number {
  return PROTOCOL_RANK.get(p) ?? 99;
}

export function normalizeMac(mac: string | null | undefined): string | null {
  if (!mac) return null;
  const hex = mac.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex.length === 12 ? hex : null;
}

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
}

function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host);
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function stableMergedId(key: string): string {
  return `mp_${createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
}

/**
 * Computes the physical-device merge key for an endpoint:
 * - `connect` clients and `jukebox` / loopback virtual endpoints NEVER merge across distinct IDs.
 * - Hardware LAN endpoints merge by normalized MAC first, else by LAN IP address (when non-loopback).
 */
export function physicalMergeKey(ep: DiscoveredEndpoint): string {
  if (ep.protocol === 'connect' || ep.protocol === 'jukebox') {
    return `${ep.protocol}:${ep.endpointId}`;
  }
  const mac = normalizeMac(ep.mac);
  if (mac) return `mac:${mac}`;
  const host = normalizeHost(ep.host);
  if (!isLoopbackHost(host)) return `ip:${host}`;
  return `${ep.protocol}:${ep.endpointId}`;
}

export type PlayerRuntimeOverlay = {
  state?: MergedPlayer['state'];
  volume?: number;
  muted?: boolean;
  currentTrack?: MergedPlayer['currentTrack'];
  positionSec?: number;
  durationSec?: number;
  queue?: MergedPlayer['queue'];
  queueIndex?: number;
  groupId?: string | null;
  groupCoordinatorId?: string | null;
  groupMemberIds?: string[];
};

export type PlayerConfigOverride = {
  customName?: string | null;
  preferredProtocol?: PlayerProtocol | null;
  enabled?: boolean;
};

/**
 * Merges multi-protocol endpoints into deduplicated physical players, applying optional
 * per-player custom names, preferred protocol overrides, and live runtime playback state.
 */
export function mergePhysicalEndpoints(
  endpoints: DiscoveredEndpoint[],
  opts: {
    overrides?: Map<string, PlayerConfigOverride>;
    runtime?: Map<string, PlayerRuntimeOverlay>;
  } = {},
): MergedPlayer[] {
  const buckets = new Map<string, DiscoveredEndpoint[]>();
  const ipToMacKey = new Map<string, string>();

  // First pass: register known MAC -> IP associations so a protocol without MAC (e.g. DLNA/Cast)
  // on the same LAN IP merges into the MAC-identified Sonos/AirPlay bucket!
  for (const ep of endpoints) {
    if (ep.protocol === 'connect' || ep.protocol === 'jukebox') continue;
    const mac = normalizeMac(ep.mac);
    const host = normalizeHost(ep.host);
    if (mac && !isLoopbackHost(host)) {
      ipToMacKey.set(host, `mac:${mac}`);
    }
  }

  for (const ep of endpoints) {
    let key = physicalMergeKey(ep);
    if (key.startsWith('ip:')) {
      const macKey = ipToMacKey.get(key.slice(3));
      if (macKey) key = macKey;
    }
    const list = buckets.get(key) ?? [];
    // Deduplicate same protocol + endpointId within bucket (keep latest)
    const dupIdx = list.findIndex((x) => x.protocol === ep.protocol && x.endpointId === ep.endpointId);
    if (dupIdx >= 0) list[dupIdx] = ep;
    else list.push(ep);
    buckets.set(key, list);
  }

  const players: MergedPlayer[] = [];
  for (const [key, list] of buckets.entries()) {
    list.sort((a, b) => protocolRank(a.protocol) - protocolRank(b.protocol));
    const id = key.startsWith('connect:') || key.startsWith('jukebox:')
      ? key
      : stableMergedId(key);
    const override = opts.overrides?.get(id);
    if (override?.enabled === false) continue;

    let primary = list[0]!;
    if (override?.preferredProtocol) {
      const preferred = list.find((e) => e.protocol === override.preferredProtocol);
      if (preferred) primary = preferred;
    }

    const protocols = [...new Set(list.map((e) => e.protocol))];
    const capSet = new Set<PlayerCapability>();
    for (const e of list) for (const c of e.capabilities) capSet.add(c);

    const rt = opts.runtime?.get(id);
    const lastSeenAt = list.reduce((latest, e) => (e.lastSeenAt > latest ? e.lastSeenAt : latest), list[0]!.lastSeenAt);

    players.push({
      id,
      name: override?.customName?.trim() || primary.name,
      primaryProtocol: primary.protocol,
      protocols,
      endpoints: list,
      capabilities: [...capSet],
      host: primary.host,
      model: primary.model ?? list.find((e) => e.model)?.model ?? null,
      manufacturer: primary.manufacturer ?? list.find((e) => e.manufacturer)?.manufacturer ?? null,
      state: rt?.state ?? 'idle',
      volume: rt?.volume ?? 0.65,
      muted: rt?.muted ?? false,
      currentTrack: rt?.currentTrack ?? null,
      positionSec: rt?.positionSec ?? 0,
      durationSec: rt?.durationSec ?? 0,
      queue: rt?.queue ?? [],
      queueIndex: rt?.queueIndex ?? 0,
      groupId: rt?.groupId ?? primary.groupId ?? null,
      groupCoordinatorId: rt?.groupCoordinatorId ?? primary.groupCoordinatorId ?? null,
      groupMemberIds: rt?.groupMemberIds ?? primary.groupMemberIds,
      online: true,
      isStatic: list.some((e) => Boolean(e.staticConfigId)),
      lastSeenAt,
    });
  }

  // Sort: playing/paused first, then Connect, then hardware speakers alphabetically.
  players.sort((a, b) => {
    const aActive = a.state === 'playing' || a.state === 'paused' ? 0 : 1;
    const bActive = b.state === 'playing' || b.state === 'paused' ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    if (a.primaryProtocol === 'connect' && b.primaryProtocol !== 'connect') return -1;
    if (b.primaryProtocol === 'connect' && a.primaryProtocol !== 'connect') return 1;
    return a.name.localeCompare(b.name);
  });
  return players;
}
