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
 * - `connect`, `jukebox`, and `homeassistant` bridge entities NEVER merge across distinct IDs
 *   (multiple Home Assistant entities share the bridge's IP/host and must remain distinct players).
 * - Direct hardware LAN endpoints merge by normalized MAC first, else by LAN IP address (when non-loopback).
 */
export function physicalMergeKey(ep: DiscoveredEndpoint): string {
  if (ep.protocol === 'connect' || ep.protocol === 'jukebox' || ep.protocol === 'homeassistant') {
    return `${ep.protocol}:${ep.endpointId}`;
  }
  const mac = normalizeMac(ep.mac);
  if (mac) return `mac:${mac}`;
  const host = normalizeHost(ep.host);
  if (!isLoopbackHost(host)) return `ip:${host}`;
  return `${ep.protocol}:${ep.endpointId}`;
}

function endpointIdentityKeys(ep: DiscoveredEndpoint): string[] {
  if (ep.protocol === 'connect' || ep.protocol === 'jukebox' || ep.protocol === 'homeassistant') {
    return [`${ep.protocol}:${ep.endpointId}`];
  }
  const keys: string[] = [];
  const mac = normalizeMac(ep.mac);
  if (mac) keys.push(`mac:${mac}`);
  const host = normalizeHost(ep.host);
  if (!isLoopbackHost(host)) keys.push(`ip:${host}`);
  keys.push(`${ep.protocol}:${ep.endpointId}`);
  return keys;
}

function mergeDuplicateEndpoint(prev: DiscoveredEndpoint, incoming: DiscoveredEndpoint): DiscoveredEndpoint {
  // When attaching a static config entry to an already-discovered live endpoint, keep live discovery fields
  // (such as Sonos ZoneGroupTopology group state, MAC, UDN, model) while applying staticConfigId & custom name.
  if (incoming.staticConfigId && !prev.staticConfigId) {
    return {
      ...prev,
      name: incoming.name || prev.name,
      staticConfigId: incoming.staticConfigId,
      metadata: { ...incoming.metadata, ...prev.metadata },
    };
  }
  return {
    ...prev,
    ...incoming,
    mac: incoming.mac ?? prev.mac,
    udn: incoming.udn ?? prev.udn,
    model: incoming.model ?? prev.model,
    manufacturer: incoming.manufacturer ?? prev.manufacturer,
    staticConfigId: incoming.staticConfigId ?? prev.staticConfigId,
    groupId: incoming.groupId !== undefined ? incoming.groupId : prev.groupId,
    groupCoordinatorId: incoming.groupCoordinatorId !== undefined ? incoming.groupCoordinatorId : prev.groupCoordinatorId,
    groupMemberIds: incoming.groupMemberIds ?? prev.groupMemberIds,
    metadata: { ...prev.metadata, ...incoming.metadata },
  };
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
 * per-player custom names, preferred protocol overrides, live runtime playback state,
 * and persistent canonical ID mapping so discovering a MAC later preserves existing IDs.
 */
export function mergePhysicalEndpoints(
  endpoints: DiscoveredEndpoint[],
  opts: {
    overrides?: Map<string, PlayerConfigOverride>;
    runtime?: Map<string, PlayerRuntimeOverlay>;
    /** Mutable alias map (identityKey -> canonical playerId) preserved across scans so IP-only endpoints keep their ID when MAC is discovered later. */
    knownIds?: Map<string, string>;
    includeDisabled?: boolean;
  } = {},
): MergedPlayer[] {
  const buckets = new Map<string, DiscoveredEndpoint[]>();
  const ipToMacKey = new Map<string, string>();

  // First pass: register known MAC -> IP associations so a protocol without MAC (e.g. DLNA/Cast)
  // on the same LAN IP merges into the MAC-identified Sonos/AirPlay bucket!
  for (const ep of endpoints) {
    if (ep.protocol === 'connect' || ep.protocol === 'jukebox' || ep.protocol === 'homeassistant') continue;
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
    // Deduplicate same protocol + endpointId within bucket without losing live discovery metadata.
    const dupIdx = list.findIndex((x) => x.protocol === ep.protocol && x.endpointId === ep.endpointId);
    if (dupIdx >= 0) list[dupIdx] = mergeDuplicateEndpoint(list[dupIdx]!, ep);
    else list.push(ep);
    buckets.set(key, list);
  }

  // Resolve canonical player IDs per bucket; if knownIds already assigned an ID to any IP/MAC in the bucket,
  // reuse that canonical ID so overrides, runtime state, and Jam bindings remain intact across MAC discovery.
  const mergedById = new Map<string, DiscoveredEndpoint[]>();
  for (const [key, list] of buckets.entries()) {
    let id: string;
    if (key.startsWith('connect:') || key.startsWith('jukebox:')) {
      id = key;
    } else {
      let existingId = opts.knownIds?.get(key);
      if (!existingId && opts.knownIds) {
        for (const ep of list) {
          for (const alias of endpointIdentityKeys(ep)) {
            const found = opts.knownIds.get(alias);
            if (found) {
              existingId = found;
              break;
            }
          }
          if (existingId) break;
        }
      }
      id = existingId ?? stableMergedId(key);
      if (opts.knownIds) {
        opts.knownIds.set(key, id);
        for (const ep of list) {
          for (const alias of endpointIdentityKeys(ep)) {
            opts.knownIds.set(alias, id);
          }
        }
      }
    }

    const existingList = mergedById.get(id);
    if (!existingList) {
      mergedById.set(id, [...list]);
    } else {
      for (const ep of list) {
        const dupIdx = existingList.findIndex((x) => x.protocol === ep.protocol && x.endpointId === ep.endpointId);
        if (dupIdx >= 0) existingList[dupIdx] = mergeDuplicateEndpoint(existingList[dupIdx]!, ep);
        else existingList.push(ep);
      }
    }
  }

  const players: MergedPlayer[] = [];
  for (const [id, list] of mergedById.entries()) {
    list.sort((a, b) => protocolRank(a.protocol) - protocolRank(b.protocol));
    const override = opts.overrides?.get(id);
    if (!opts.includeDisabled && override?.enabled === false) continue;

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

    // Honor explicit null in runtime overlay so ungrouping clears discovered endpoint group fields.
    const groupId = rt?.groupId !== undefined ? rt.groupId : (primary.groupId ?? null);
    const groupCoordinatorId = rt?.groupCoordinatorId !== undefined ? rt.groupCoordinatorId : (primary.groupCoordinatorId ?? null);
    const groupMemberIds = rt?.groupMemberIds !== undefined
      ? rt.groupMemberIds
      : (rt?.groupCoordinatorId === null ? undefined : primary.groupMemberIds);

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
      volume: rt?.volume ?? primary.reportedVolume ?? 0.65,
      muted: rt?.muted ?? primary.reportedMuted ?? false,
      currentTrack: rt?.currentTrack ?? null,
      positionSec: rt?.positionSec ?? 0,
      durationSec: rt?.durationSec ?? 0,
      queue: rt?.queue ?? [],
      queueIndex: rt?.queueIndex ?? 0,
      groupId,
      groupCoordinatorId,
      groupMemberIds,
      online: true,
      isStatic: list.some((e) => Boolean(e.staticConfigId)),
      lastSeenAt,
    });
  }

  // Canonicalize groupCoordinatorId & groupMemberIds across merged players:
  // native discovery reports protocol-level IDs (Sonos RINCON, Snapcast clientId, BluOS host, HA entity_id)
  // whereas runtime joinGroup uses canonical MergedPlayer IDs. Normalize both to canonical MergedPlayer IDs
  // when the referenced player is present, while preserving unknown external coordinator IDs.
  const playerById = new Map<string, MergedPlayer>(players.map((p) => [p.id, p]));
  const refToPlayerId = new Map<string, string>();
  const registerRef = (proto: PlayerProtocol, raw: string | null | undefined, playerId: string) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    refToPlayerId.set(`${proto}:${trimmed}`, playerId);
    const noUuid = trimmed.replace(/^uuid:/i, '');
    if (noUuid !== trimmed) refToPlayerId.set(`${proto}:${noUuid}`, playerId);
  };

  for (const p of players) {
    for (const ep of p.endpoints) {
      registerRef(ep.protocol, ep.endpointId, p.id);
      registerRef(ep.protocol, ep.udn, p.id);
      registerRef(ep.protocol, ep.metadata?.rinconId, p.id);
      registerRef(ep.protocol, ep.metadata?.clientId, p.id);
      registerRef(ep.protocol, ep.metadata?.playerId, p.id);
      registerRef(ep.protocol, ep.metadata?.entityId, p.id);
      if (ep.protocol === 'bluos' && ep.host) {
        registerRef(ep.protocol, normalizeHost(ep.host), p.id);
      }
    }
  }

  const resolveGroupRef = (p: MergedPlayer, rawId: string): string => {
    if (playerById.has(rawId)) return rawId;
    const noUuid = rawId.replace(/^uuid:/i, '');
    for (const ep of p.endpoints) {
      const hit = refToPlayerId.get(`${ep.protocol}:${rawId}`)
        ?? refToPlayerId.get(`${ep.protocol}:${noUuid}`)
        ?? (ep.protocol === 'bluos' ? refToPlayerId.get(`${ep.protocol}:${normalizeHost(rawId)}`) : undefined);
      if (hit) return hit;
    }
    return rawId;
  };

  for (const p of players) {
    if (p.groupCoordinatorId) {
      p.groupCoordinatorId = resolveGroupRef(p, p.groupCoordinatorId);
    }
    if (p.groupMemberIds?.length) {
      p.groupMemberIds = [...new Set(p.groupMemberIds.map((m) => resolveGroupRef(p, m)))];
    }
  }

  // Reconcile group membership sets across all known players so coordinators & followers
  // always agree on `groupCoordinatorId` and `groupMemberIds`, and dissolved 1-room groups become standalone.
  const membersByCoord = new Map<string, Set<string>>();
  for (const p of players) {
    const coordId = p.groupCoordinatorId;
    if (!coordId || !playerById.has(coordId)) continue;
    let set = membersByCoord.get(coordId);
    if (!set) {
      set = new Set<string>();
      membersByCoord.set(coordId, set);
    }
    set.add(coordId);
    set.add(p.id);
    if (p.groupMemberIds) {
      for (const mId of p.groupMemberIds) {
        const mPlayer = playerById.get(mId);
        if (!mPlayer) continue;
        // Skip a member that was explicitly ungrouped or moved to another coordinator via runtime overlay.
        const mRt = opts.runtime?.get(mId);
        if (mRt?.groupCoordinatorId === null) continue;
        if (mRt?.groupCoordinatorId && mRt.groupCoordinatorId !== coordId) continue;
        set.add(mId);
      }
    }
  }

  // Apply reconciled membership sets
  for (const [coordId, set] of membersByCoord.entries()) {
    const coordRt = opts.runtime?.get(coordId);
    const coordMovedElsewhere = Boolean(coordRt?.groupCoordinatorId && coordRt.groupCoordinatorId !== coordId);
    const hasRuntimeFollower = [...set].some((mId) => mId !== coordId && opts.runtime?.get(mId)?.groupCoordinatorId === coordId);
    if (coordMovedElsewhere || (coordRt?.groupCoordinatorId === null && !hasRuntimeFollower)) {
      // Coordinator explicitly left its group or joined another coordinator; dissolve stale followers cleanly
      // without overwriting the moved coordinator's new groupCoordinatorId.
      for (const mId of set) {
        if (mId === coordId && coordMovedElsewhere) continue;
        const m = playerById.get(mId);
        if (m && m.groupCoordinatorId === coordId) {
          m.groupCoordinatorId = null;
          m.groupMemberIds = undefined;
          m.groupId = null;
        }
      }
      continue;
    }
    // Exclude any member whose resolved coordinator points elsewhere (or was explicitly cleared).
    for (const mId of [...set]) {
      if (mId === coordId) continue;
      const mRt = opts.runtime?.get(mId);
      if (mRt?.groupCoordinatorId === null || (mRt?.groupCoordinatorId && mRt.groupCoordinatorId !== coordId)) {
        set.delete(mId);
      }
    }
    if (set.size > 1) {
      const ordered = [coordId, ...[...set].filter((id) => id !== coordId)];
      for (const mId of ordered) {
        const m = playerById.get(mId);
        if (!m) continue;
        m.groupCoordinatorId = coordId;
        m.groupMemberIds = ordered;
        m.groupId = m.groupId ?? `group:${coordId}`;
      }
    } else {
      const solo = playerById.get(coordId);
      if (solo && solo.groupCoordinatorId === coordId) {
        solo.groupCoordinatorId = null;
        solo.groupMemberIds = undefined;
        solo.groupId = null;
      }
    }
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
