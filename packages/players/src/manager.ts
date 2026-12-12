// PlayerManager: coordinates multi-protocol discovery, automatic physical device merging,
// static cross-VLAN speakers, Connect clients, and unified playback / grouping / announcement control.
import {
  mergePhysicalEndpoints,
  protocolRank,
  type PlayerConfigOverride,
  type PlayerRuntimeOverlay,
} from './merge.ts';
import type {
  AnnounceRequest,
  DiscoveredEndpoint,
  MergedPlayer,
  PlayerProtocol,
  PlayerProvider,
  PlayStreamRequest,
  QueueTrack,
} from './types.ts';

const DEFAULT_PORTS: Partial<Record<PlayerProtocol, number>> = {
  sonos: 1400,
  dlna: 1400,
  cast: 8009,
  airplay: 7000,
  sendspin: 8927,
  snapcast: 1705,
  squeezelite: 9000,
  wiim: 80,
  heos: 1255,
  bluos: 11000,
  musiccast: 80,
  mpd: 6600,
};

export type AnnouncePlaybackSnapshot = {
  state: MergedPlayer['state'];
  track: QueueTrack | null;
  queue: QueueTrack[];
  queueIndex: number;
  positionSec: number;
};

export type GroupVolumeMode = 'proportional' | 'absolute';

export type GroupOperationFailure = {
  playerId: string;
  name?: string;
  error: string;
};

export type SetGroupMembersResult = {
  coordinatorId: string;
  memberIds: string[];
  joined: string[];
  left: string[];
  failed: GroupOperationFailure[];
};

export type GroupAllResult = SetGroupMembersResult & {
  protocol: PlayerProtocol;
};

export type UngroupAllResult = {
  ungrouped: string[];
  failed: GroupOperationFailure[];
};

export type GroupVolumeResult = {
  groupVolume: number;
  mode: GroupVolumeMode;
  members: Array<{ playerId: string; volume: number }>;
  failed: GroupOperationFailure[];
};

export type GroupMuteResult = {
  muted: boolean;
  memberIds: string[];
  failed: GroupOperationFailure[];
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, Math.round(v * 1000) / 1000));
}

/**
 * Computes per-room target volumes for a multi-room group.
 * - `proportional` (default): moves all rooms smoothly so their mean hits `targetVolume` exactly
 *   while preserving relative room-to-room balance (scaling down toward 0 or up into remaining headroom).
 * - `absolute`: sets every room to the exact `targetVolume` ("Sync Levels").
 */
export function computeGroupVolumes(
  members: ReadonlyArray<{ id: string; volume: number }>,
  targetVolume: number,
  mode: GroupVolumeMode = 'proportional',
): Map<string, number> {
  const out = new Map<string, number>();
  if (members.length === 0) return out;

  const target = clamp01(targetVolume);
  if (mode === 'absolute' || target === 0 || target === 1) {
    for (const m of members) out.set(m.id, target);
    return out;
  }

  const clamped = members.map((m) => ({ id: m.id, volume: clamp01(m.volume) }));
  const avg = clamped.reduce((acc, m) => acc + m.volume, 0) / clamped.length;

  if (avg <= 0.001 || (avg >= 0.999 && target >= avg)) {
    for (const m of clamped) out.set(m.id, target);
    return out;
  }

  if (Math.abs(target - avg) < 1e-6) {
    for (const m of clamped) out.set(m.id, m.volume);
    return out;
  }

  if (target < avg) {
    const ratio = target / avg;
    for (const m of clamped) out.set(m.id, clamp01(m.volume * ratio));
    return out;
  }

  const ratio = (target - avg) / (1 - avg);
  for (const m of clamped) out.set(m.id, clamp01(m.volume + (1 - m.volume) * ratio));
  return out;
}

type ActiveAnnouncement = {
  seq: number;
  timer?: ReturnType<typeof setTimeout>;
  ownsVolume: boolean;
  ownsMute: boolean;
  cleanupOnce: () => void;
  restoreSettingsOnce: () => Promise<void>;
};

export class PlayerManager {
  private readonly providers = new Map<PlayerProtocol, PlayerProvider>();
  private readonly discovered = new Map<string, DiscoveredEndpoint>();
  private readonly staticEndpoints = new Map<string, DiscoveredEndpoint>();
  private readonly connectEndpoints = new Map<string, DiscoveredEndpoint>();
  private readonly overrides = new Map<string, PlayerConfigOverride>();
  private readonly runtime = new Map<string, PlayerRuntimeOverlay>();
  private readonly knownIds = new Map<string, string>();
  private readonly cmdSeq = new Map<string, number>();
  private readonly activeAnnouncements = new Map<string, ActiveAnnouncement>();
  private readonly connectExpiryMs = 90_000;
  private onChanged?: (players: MergedPlayer[]) => void;

  constructor(opts: { onChanged?: (players: MergedPlayer[]) => void } = {}) {
    this.onChanged = opts.onChanged;
  }

  /**
   * Supersedes any in-flight announcement for `playerId`: cancels scheduled auto-resume,
   * guarantees one-time temp-resource cleanup, and restores any temporary announcement volume/mute
   * that has not been overridden by an explicit user volume/mute command.
   */
  private supersedeAnnouncement(playerId: string, opts: { restoreSettings?: boolean } = {}) {
    const active = this.activeAnnouncements.get(playerId);
    if (!active) return;
    this.activeAnnouncements.delete(playerId);
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    active.cleanupOnce();
    if (opts.restoreSettings !== false) {
      void active.restoreSettingsOnce().catch(() => undefined);
    }
  }

  private nextSeq(playerId: string, opts: { restoreAnnounceSettings?: boolean } = {}): number {
    this.supersedeAnnouncement(playerId, { restoreSettings: opts.restoreAnnounceSettings ?? true });
    const n = (this.cmdSeq.get(playerId) ?? 0) + 1;
    this.cmdSeq.set(playerId, n);
    return n;
  }

  dispose() {
    for (const [playerId, active] of [...this.activeAnnouncements.entries()]) {
      this.activeAnnouncements.delete(playerId);
      if (active.timer) clearTimeout(active.timer);
      active.cleanupOnce();
    }
  }

  registerProvider(provider: PlayerProvider) {
    this.providers.set(provider.protocol, provider);
  }

  getProvider(protocol: PlayerProtocol): PlayerProvider | undefined {
    return this.providers.get(protocol);
  }

  listProtocols(): Array<{ protocol: PlayerProtocol; label: string }> {
    return [...this.providers.values()].map((p) => ({ protocol: p.protocol, label: p.label }));
  }

  getOverride(playerId: string): PlayerConfigOverride | undefined {
    return this.overrides.get(playerId);
  }

  setOverride(playerId: string, override: PlayerConfigOverride) {
    this.overrides.set(playerId, override);
    this.notify();
  }

  removeOverride(playerId: string) {
    this.overrides.delete(playerId);
    this.notify();
  }

  /** Immediately removes all discovered endpoints belonging to `protocol` (e.g. when disabling a bridge) and notifies listeners. */
  removeDiscoveredByProtocol(protocol: PlayerProtocol) {
    let removed = false;
    for (const [k, ep] of [...this.discovered.entries()]) {
      if (ep.protocol === protocol) {
        this.discovered.delete(k);
        removed = true;
      }
    }
    if (removed) this.notify();
  }

  setStaticEndpoints(endpoints: DiscoveredEndpoint[]) {
    this.staticEndpoints.clear();
    for (const ep of endpoints) {
      this.staticEndpoints.set(`${ep.protocol}:${ep.endpointId}`, ep);
    }
    this.notify();
  }

  upsertStaticEndpoint(ep: DiscoveredEndpoint) {
    this.staticEndpoints.set(`${ep.protocol}:${ep.endpointId}`, ep);
    this.notify();
  }

  removeStaticEndpoint(staticConfigId: string) {
    for (const [k, ep] of this.staticEndpoints.entries()) {
      if (ep.staticConfigId === staticConfigId) this.staticEndpoints.delete(k);
    }
    this.notify();
  }

  /** Registers or updates a Muse Connect Web/Desktop/Mobile client heartbeat. */
  upsertConnectClient(opts: {
    clientId: string;
    name: string;
    host: string;
    deviceType?: string;
    state: MergedPlayer['state'];
    volume: number;
    muted: boolean;
    currentTrack: QueueTrack | null;
    positionSec: number;
    durationSec: number;
    queue: QueueTrack[];
    queueIndex: number;
  }) {
    const ep: DiscoveredEndpoint = {
      protocol: 'connect',
      endpointId: opts.clientId,
      name: opts.name,
      host: opts.host,
      port: 0,
      model: opts.deviceType || 'Muse Web Player',
      manufacturer: 'Muse Connect',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'queue', 'announce'],
      lastSeenAt: new Date().toISOString(),
    };
    const key = `connect:${opts.clientId}`;
    this.connectEndpoints.set(key, ep);
    this.runtime.set(key, {
      state: opts.state,
      volume: opts.volume,
      muted: opts.muted,
      currentTrack: opts.currentTrack,
      positionSec: opts.positionSec,
      durationSec: opts.durationSec,
      queue: opts.queue,
      queueIndex: opts.queueIndex,
    });
    this.notify();
  }

  removeConnectClient(clientId: string) {
    const key = `connect:${clientId}`;
    const existed = this.connectEndpoints.delete(key);
    this.runtime.delete(key);
    if (existed) this.notify();
  }

  private pruneStaleConnectClients() {
    const cutoff = Date.now() - this.connectExpiryMs;
    for (const [k, ep] of this.connectEndpoints.entries()) {
      const ts = Date.parse(ep.lastSeenAt);
      if (!Number.isFinite(ts) || ts < cutoff) {
        this.connectEndpoints.delete(k);
        this.runtime.delete(k);
      }
    }
  }

  /** Runs live discovery across all registered providers and merges endpoints cleanly. */
  async discoverAll(timeoutMs = 1800): Promise<MergedPlayer[]> {
    const settled = await Promise.allSettled(
      [...this.providers.values()].map((p) => p.discover(timeoutMs)),
    );
    const next = new Map<string, DiscoveredEndpoint>();
    for (const s of settled) {
      if (s.status !== 'fulfilled') continue;
      for (const ep of s.value) {
        next.set(`${ep.protocol}:${ep.endpointId}`, ep);
      }
    }
    this.discovered.clear();
    for (const [k, v] of next.entries()) this.discovered.set(k, v);
    // Clear stale runtime group overlays for freshly discovered endpoints so physical topology
    // (e.g. changes made in the Sonos / Home Assistant app) stays authoritative after a LAN scan.
    const discoveredPlayers = mergePhysicalEndpoints([...this.discovered.values()], {
      overrides: this.overrides,
      knownIds: this.knownIds,
      includeDisabled: true,
    });
    for (const dp of discoveredPlayers) {
      const rt = this.runtime.get(dp.id);
      if (rt && (rt.groupId !== undefined || rt.groupCoordinatorId !== undefined || rt.groupMemberIds !== undefined)) {
        const { groupId: _g, groupCoordinatorId: _gc, groupMemberIds: _gm, ...rest } = rt;
        this.runtime.set(dp.id, rest);
      }
    }
    const merged = this.listPlayers();
    this.notify(merged);
    return merged;
  }

  /** Probes a manually configured host/port with its protocol provider to build an endpoint. */
  async probeStatic(protocol: PlayerProtocol, host: string, port?: number, name?: string, staticConfigId?: string): Promise<DiscoveredEndpoint> {
    const provider = this.providers.get(protocol);
    const probed = provider?.probeEndpoint ? await provider.probeEndpoint(host, port, name).catch(() => null) : null;
    if (probed) {
      return { ...probed, staticConfigId: staticConfigId ?? null };
    }
    const fallbackCaps: DiscoveredEndpoint['capabilities'] = ['play', 'pause', 'stop', 'volume'];
    if (provider?.seek) fallbackCaps.push('seek');
    if (provider?.setMute) fallbackCaps.push('mute');
    if (provider?.joinGroup) fallbackCaps.push('group');
    return {
      protocol,
      endpointId: `static:${protocol}:${host}:${port ?? 0}`,
      name: name?.trim() || `${protocol.toUpperCase()} (${host})`,
      host,
      port: port ?? DEFAULT_PORTS[protocol] ?? 80,
      capabilities: fallbackCaps,
      staticConfigId: staticConfigId ?? null,
      lastSeenAt: new Date().toISOString(),
    };
  }

  listPlayers(opts: { includeDisabled?: boolean } = {}): MergedPlayer[] {
    this.pruneStaleConnectClients();
    const all: DiscoveredEndpoint[] = [
      ...this.connectEndpoints.values(),
      ...this.discovered.values(),
      ...this.staticEndpoints.values(),
    ];
    return mergePhysicalEndpoints(all, {
      overrides: this.overrides,
      runtime: this.runtime,
      knownIds: this.knownIds,
      includeDisabled: opts.includeDisabled,
    });
  }

  getPlayer(playerId: string, opts: { includeDisabled?: boolean } = {}): MergedPlayer | undefined {
    return this.listPlayers(opts).find((p) => p.id === playerId);
  }

  updateRuntime(playerId: string, patch: Partial<PlayerRuntimeOverlay>) {
    const prev = this.runtime.get(playerId) ?? {};
    this.runtime.set(playerId, { ...prev, ...patch });
    this.notify();
  }

  /** Marks a player idle when its provider reports EOF/error, unless a newer command superseded it. */
  markTrackEnded(playerId: string, expectedSeq?: number) {
    if (expectedSeq !== undefined && this.cmdSeq.get(playerId) !== expectedSeq) return;
    this.nextSeq(playerId);
    this.updateRuntime(playerId, { state: 'idle', positionSec: 0 });
  }

  getCommandSequence(playerId: string): number {
    return this.cmdSeq.get(playerId) ?? 0;
  }

  private pickEndpoint(player: MergedPlayer): { ep: DiscoveredEndpoint; provider: PlayerProvider } {
    const primaryEp = player.endpoints.find((e) => e.protocol === player.primaryProtocol) ?? player.endpoints[0];
    if (!primaryEp) throw new Error(`Player "${player.name}" has no active endpoints`);
    const provider = this.providers.get(primaryEp.protocol);
    if (!provider) throw new Error(`No provider registered for protocol "${primaryEp.protocol}"`);
    return { ep: primaryEp, provider };
  }

  async playStream(
    playerId: string,
    req: PlayStreamRequest,
    queueState?: { queue: QueueTrack[]; queueIndex: number },
    opts: { expectedSeq?: number; pauseAfterStart?: boolean } = {},
  ): Promise<boolean> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    // Atomically guard against superseded announcement restores with zero awaits before nextSeq().
    if (opts.expectedSeq !== undefined && this.cmdSeq.get(playerId) !== opts.expectedSeq) {
      return false;
    }
    const seq = this.nextSeq(playerId);
    const result = await provider.playStream(ep, req);
    if (this.cmdSeq.get(playerId) !== seq) return false;
    const appliedPos = result && typeof result.positionSec === 'number'
      ? Math.max(0, result.positionSec)
      : Math.max(0, req.startSec ?? 0);
    if (opts.pauseAfterStart) {
      await provider.pause(ep).catch(() => undefined);
      if (this.cmdSeq.get(playerId) !== seq) return false;
      this.updateRuntime(playerId, {
        state: 'paused',
        currentTrack: req.track,
        positionSec: appliedPos,
        durationSec: req.track.durationMs ? req.track.durationMs / 1000 : 0,
        ...(queueState ? { queue: queueState.queue, queueIndex: queueState.queueIndex } : {}),
      });
      return true;
    }
    this.updateRuntime(playerId, {
      state: 'playing',
      currentTrack: req.track,
      positionSec: appliedPos,
      durationSec: req.track.durationMs ? req.track.durationMs / 1000 : 0,
      ...(queueState ? { queue: queueState.queue, queueIndex: queueState.queueIndex } : {}),
    });
    return true;
  }

  async pause(playerId: string): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    const seq = this.nextSeq(playerId);
    await provider.pause(ep);
    if (this.cmdSeq.get(playerId) !== seq) return;
    this.updateRuntime(playerId, { state: 'paused' });
  }

  async resume(playerId: string): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    const seq = this.nextSeq(playerId);
    if (provider.resume) await provider.resume(ep);
    if (this.cmdSeq.get(playerId) !== seq) return;
    this.updateRuntime(playerId, { state: 'playing' });
  }

  async stop(playerId: string): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    // Cancel scheduled auto-resume, clean up temp files, and restore any announcement-owned settings.
    const active = this.activeAnnouncements.get(playerId);
    if (active) {
      this.activeAnnouncements.delete(playerId);
      if (active.timer) {
        clearTimeout(active.timer);
        active.timer = undefined;
      }
      active.cleanupOnce();
    }
    const seq = this.nextSeq(playerId, { restoreAnnounceSettings: false });
    await provider.stop(ep);
    if (active) {
      await active.restoreSettingsOnce().catch(() => undefined);
    }
    if (this.cmdSeq.get(playerId) !== seq) return;
    this.updateRuntime(playerId, { state: 'idle', positionSec: 0 });
  }

  async seek(playerId: string, sec: number): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    if (!provider.seek) throw new Error(`Player "${player.name}" does not support seeking`);
    const seq = this.nextSeq(playerId);
    await provider.seek(ep, sec);
    if (this.cmdSeq.get(playerId) !== seq) return;
    this.updateRuntime(playerId, { positionSec: Math.max(0, sec) });
  }

  async setVolume(playerId: string, volume: number): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    const v = Math.max(0, Math.min(1, volume));
    // Explicit user volume command takes ownership so an active announcement will not overwrite it later.
    const active = this.activeAnnouncements.get(playerId);
    if (active) active.ownsVolume = false;
    await provider.setVolume(ep, v);
    // Keep volume and mute state independent (setting volume does not implicitly unmute).
    this.updateRuntime(playerId, { volume: v });
  }

  async setMute(playerId: string, muted: boolean): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    // Explicit user mute command takes ownership so an active announcement will not overwrite it later.
    const active = this.activeAnnouncements.get(playerId);
    if (active) active.ownsMute = false;
    if (provider.setMute) await provider.setMute(ep, muted);
    this.updateRuntime(playerId, { muted });
  }

  findSharedGroupingProtocol(
    member: MergedPlayer,
    coordinator: MergedPlayer,
    preferredProtocol?: PlayerProtocol,
  ): { protocol: PlayerProtocol; memberEp: DiscoveredEndpoint; coordEp: DiscoveredEndpoint; provider: PlayerProvider } | null {
    const candidates = preferredProtocol
      ? member.endpoints.filter((e) => e.protocol === preferredProtocol)
      : member.endpoints;
    for (const mEp of candidates) {
      const cEp = coordinator.endpoints.find((e) => e.protocol === mEp.protocol);
      const prov = this.providers.get(mEp.protocol);
      if (cEp && prov?.joinGroup) {
        return { protocol: mEp.protocol, memberEp: mEp, coordEp: cEp, provider: prov };
      }
    }
    return null;
  }

  /** Returns all members currently grouped with `playerId` (coordinator first, then rooms alphabetically). */
  getGroupMembers(playerId: string): MergedPlayer[] {
    const players = this.listPlayers();
    const target = players.find((p) => p.id === playerId);
    if (!target) return [];
    const coordId = target.groupCoordinatorId;
    if (!coordId) return [target];

    const memberSet = new Set<string>([target.id]);
    for (const mId of target.groupMemberIds ?? []) memberSet.add(mId);
    for (const p of players) {
      if (p.id === coordId || p.groupCoordinatorId === coordId) {
        memberSet.add(p.id);
      }
    }
    const members = players.filter((p) => memberSet.has(p.id));
    members.sort((a, b) => {
      if (a.id === coordId) return -1;
      if (b.id === coordId) return 1;
      return a.name.localeCompare(b.name);
    });
    return members.length ? members : [target];
  }

  async joinGroup(memberPlayerId: string, coordinatorPlayerId: string, preferredProtocol?: PlayerProtocol): Promise<void> {
    if (memberPlayerId === coordinatorPlayerId) return;
    const member = this.getPlayer(memberPlayerId);
    const coord = this.getPlayer(coordinatorPlayerId);
    if (!member || !coord) throw new Error('Both member and coordinator players must exist');
    const shared = this.findSharedGroupingProtocol(member, coord, preferredProtocol);
    if (!shared) {
      throw new Error(`No shared grouping protocol between "${member.name}" and "${coord.name}"`);
    }
    // If the chosen coordinator is itself following another coordinator, promote it standalone first.
    if (coord.groupCoordinatorId && coord.groupCoordinatorId !== coordinatorPlayerId) {
      await this.leaveGroup(coordinatorPlayerId);
    }
    await shared.provider.joinGroup!(shared.memberEp, shared.coordEp);
    const coordRt = this.runtime.get(coordinatorPlayerId);
    if (coordRt?.groupCoordinatorId === null) {
      const { groupId: _g, groupCoordinatorId: _gc, groupMemberIds: _gm, ...rest } = coordRt;
      this.runtime.set(coordinatorPlayerId, rest);
    }
    this.updateRuntime(memberPlayerId, {
      groupCoordinatorId: coordinatorPlayerId,
      groupId: `group:${coordinatorPlayerId}`,
      groupMemberIds: undefined,
    });
  }

  async leaveGroup(memberPlayerId: string): Promise<void> {
    const member = this.getPlayer(memberPlayerId);
    if (!member) throw new Error('Player not found');
    const orderedEndpoints = [
      ...member.endpoints.filter((e) => e.protocol === member.primaryProtocol),
      ...member.endpoints.filter((e) => e.protocol !== member.primaryProtocol),
    ];
    for (const ep of orderedEndpoints) {
      const prov = this.providers.get(ep.protocol);
      if (prov?.leaveGroup) {
        await prov.leaveGroup(ep);
        this.updateRuntime(memberPlayerId, { groupCoordinatorId: null, groupId: null, groupMemberIds: undefined });
        return;
      }
    }
    throw new Error(`Player "${member.name}" does not support ungrouping`);
  }

  /**
   * Declaratively reconciles the multi-room group led by `coordinatorPlayerId` to match `memberPlayerIds`
   * (always implicitly including the coordinator). Joins newly selected rooms and ungroups deselected rooms.
   */
  async setGroupMembers(
    coordinatorPlayerId: string,
    memberPlayerIds: string[],
    preferredProtocol?: PlayerProtocol,
  ): Promise<SetGroupMembersResult> {
    const coord = this.getPlayer(coordinatorPlayerId);
    if (!coord) throw new Error('Coordinator player not found');
    const coordCanGroup = coord.endpoints.some(
      (ep) => (!preferredProtocol || ep.protocol === preferredProtocol) && Boolean(this.providers.get(ep.protocol)?.joinGroup),
    );
    if (!coordCanGroup) {
      throw new Error(
        preferredProtocol
          ? `Player "${coord.name}" does not support grouping via ${preferredProtocol}`
          : `Player "${coord.name}" does not support multi-room grouping`,
      );
    }

    const desiredSet = new Set<string>([coordinatorPlayerId, ...memberPlayerIds]);
    const joined: string[] = [];
    const left: string[] = [];
    const failed: GroupOperationFailure[] = [];

    // Promote coordinator if it is currently following a different room.
    if (coord.groupCoordinatorId && coord.groupCoordinatorId !== coordinatorPlayerId) {
      try {
        await this.leaveGroup(coordinatorPlayerId);
      } catch (err) {
        throw new Error(`Could not promote "${coord.name}" to group coordinator: ${(err as Error).message}`);
      }
    }

    const currentMembers = this.getGroupMembers(coordinatorPlayerId);
    const toLeave = currentMembers.filter((m) => m.id !== coordinatorPlayerId && !desiredSet.has(m.id));
    const currentMemberIdSet = new Set(currentMembers.map((m) => m.id));
    const toJoinIds = [...desiredSet].filter((id) => id !== coordinatorPlayerId && !currentMemberIdSet.has(id));

    await Promise.all([
      ...toLeave.map(async (m) => {
        try {
          await this.leaveGroup(m.id);
          left.push(m.id);
        } catch (err) {
          failed.push({ playerId: m.id, name: m.name, error: (err as Error).message });
        }
      }),
      ...toJoinIds.map(async (id) => {
        const candidate = this.getPlayer(id);
        if (!candidate) {
          failed.push({ playerId: id, error: 'Player not found' });
          return;
        }
        try {
          await this.joinGroup(id, coordinatorPlayerId, preferredProtocol);
          joined.push(id);
        } catch (err) {
          failed.push({ playerId: id, name: candidate.name, error: (err as Error).message });
        }
      }),
    ]);

    const finalMembers = this.getGroupMembers(coordinatorPlayerId).map((m) => m.id);
    return {
      coordinatorId: coordinatorPlayerId,
      memberIds: finalMembers,
      joined,
      left,
      failed,
    };
  }

  /**
   * "Whole House" grouping: joins every speaker sharing a native grouping protocol onto one coordinator.
   * When `coordinatorId` / `protocol` are omitted, picks the ecosystem with the most speakers and prefers
   * a currently playing/paused room as coordinator.
   */
  async groupAll(opts: { coordinatorId?: string; protocol?: PlayerProtocol } = {}): Promise<GroupAllResult> {
    const players = this.listPlayers();
    const canGroupWithProto = (p: MergedPlayer, proto: PlayerProtocol) =>
      p.endpoints.some((ep) => ep.protocol === proto && Boolean(this.providers.get(proto)?.joinGroup));

    let chosenProtocol: PlayerProtocol | undefined = opts.protocol;
    let coordinator: MergedPlayer | undefined = opts.coordinatorId
      ? players.find((p) => p.id === opts.coordinatorId)
      : undefined;

    if (opts.coordinatorId && !coordinator) {
      throw new Error('Coordinator player not found');
    }

    if (coordinator && !chosenProtocol) {
      const coordGroupEp = coordinator.endpoints.find((ep) => Boolean(this.providers.get(ep.protocol)?.joinGroup));
      chosenProtocol = coordGroupEp?.protocol;
    }

    if (!chosenProtocol) {
      // Group players by every protocol whose provider supports joinGroup and pick the largest cluster.
      const clusters = new Map<PlayerProtocol, MergedPlayer[]>();
      for (const p of players) {
        for (const ep of p.endpoints) {
          if (!this.providers.get(ep.protocol)?.joinGroup) continue;
          const list = clusters.get(ep.protocol) ?? [];
          if (!list.some((x) => x.id === p.id)) list.push(p);
          clusters.set(ep.protocol, list);
        }
      }
      const ranked = [...clusters.entries()]
        .filter(([, list]) => list.length >= 2)
        .sort(([protoA, listA], [protoB, listB]) => {
          if (listB.length !== listA.length) return listB.length - listA.length;
          const aPlaying = listA.some((p) => p.state === 'playing' || p.state === 'paused') ? 0 : 1;
          const bPlaying = listB.some((p) => p.state === 'playing' || p.state === 'paused') ? 0 : 1;
          if (aPlaying !== bPlaying) return aPlaying - bPlaying;
          return protocolRank(protoA) - protocolRank(protoB);
        });
      if (!ranked.length) {
        throw new Error('Need at least 2 compatible speakers to form a Whole House group');
      }
      chosenProtocol = ranked[0]![0];
    }

    const compatible = players.filter((p) => canGroupWithProto(p, chosenProtocol!));
    if (compatible.length < 2) {
      throw new Error(`Need at least 2 compatible ${chosenProtocol} speakers to form a group`);
    }

    if (!coordinator) {
      coordinator = compatible.find((p) => p.state === 'playing')
        ?? compatible.find((p) => p.state === 'paused')
        ?? compatible[0]!;
    } else if (!canGroupWithProto(coordinator, chosenProtocol)) {
      throw new Error(`Player "${coordinator.name}" does not support grouping via ${chosenProtocol}`);
    }

    const res = await this.setGroupMembers(
      coordinator.id,
      compatible.map((p) => p.id),
      chosenProtocol,
    );
    return { ...res, protocol: chosenProtocol };
  }

  /**
   * Ungroups all grouped rooms (optionally scoped to a single coordinator's group or protocol).
   * Detaches followers cleanly so the coordinator remains standalone without unnecessary handoffs.
   */
  async ungroupAll(opts: { coordinatorId?: string; protocol?: PlayerProtocol } = {}): Promise<UngroupAllResult> {
    const players = this.listPlayers();
    const playerIdSet = new Set(players.map((p) => p.id));

    const candidates = players.filter((p) => {
      if (!p.groupCoordinatorId) return false;
      if (opts.coordinatorId && p.groupCoordinatorId !== opts.coordinatorId) return false;
      if (opts.protocol && !p.protocols.includes(opts.protocol)) return false;
      // Leave followers (and rooms attached to an external unknown coordinator);
      // once all followers leave, the coordinator itself is automatically standalone.
      const isKnownCoordinator = p.groupCoordinatorId === p.id && playerIdSet.has(p.id);
      return !isKnownCoordinator;
    });

    const ungrouped: string[] = [];
    const failed: GroupOperationFailure[] = [];

    await Promise.all(
      candidates.map(async (p) => {
        try {
          await this.leaveGroup(p.id);
          ungrouped.push(p.id);
        } catch (err) {
          failed.push({ playerId: p.id, name: p.name, error: (err as Error).message });
        }
      }),
    );

    return { ungrouped, failed };
  }

  /**
   * Master Group Volume: adjusts volume across all rooms in `playerId`'s group in lockstep,
   * preserving relative room balance (`proportional`, default) or equalizing all rooms (`absolute`).
   */
  async setGroupVolume(
    playerId: string,
    targetVolume: number,
    opts: { mode?: GroupVolumeMode } = {},
  ): Promise<GroupVolumeResult> {
    const allMembers = this.getGroupMembers(playerId);
    if (!allMembers.length) throw new Error('Player not found');
    const members = allMembers.filter((m) => m.capabilities.includes('volume'));
    if (!members.length) throw new Error('Group has no volume-capable speakers');

    const mode: GroupVolumeMode = opts.mode ?? 'proportional';
    const plan = computeGroupVolumes(members, targetVolume, mode);
    const updated: Array<{ playerId: string; volume: number }> = [];
    const failed: GroupOperationFailure[] = [];

    await Promise.all(
      members.map(async (m) => {
        const nextVol = plan.get(m.id) ?? clamp01(targetVolume);
        try {
          await this.setVolume(m.id, nextVol);
          updated.push({ playerId: m.id, volume: nextVol });
        } catch (err) {
          failed.push({ playerId: m.id, name: m.name, error: (err as Error).message });
        }
      }),
    );

    const refreshed = this.getGroupMembers(playerId).filter((m) => m.capabilities.includes('volume'));
    const groupVolume = refreshed.length
      ? clamp01(refreshed.reduce((acc, m) => acc + m.volume, 0) / refreshed.length)
      : clamp01(targetVolume);

    return { groupVolume, mode, members: updated, failed };
  }

  /** Mutes or unmutes every speaker in `playerId`'s multi-room group. */
  async setGroupMute(playerId: string, muted: boolean): Promise<GroupMuteResult> {
    const members = this.getGroupMembers(playerId);
    if (!members.length) throw new Error('Player not found');

    const memberIds: string[] = [];
    const failed: GroupOperationFailure[] = [];

    await Promise.all(
      members.map(async (m) => {
        try {
          await this.setMute(m.id, muted);
          memberIds.push(m.id);
        } catch (err) {
          failed.push({ playerId: m.id, name: m.name, error: (err as Error).message });
        }
      }),
    );

    return { muted, memberIds, failed };
  }

  /**
   * Plays a TTS / chime / audio announcement on a hardware speaker with automatic volume ducking
   * and seamless playback resume (or paused-track preservation) once complete.
   * Captures a single atomic playback snapshot at interruption time and guarantees one-time cleanup
   * and temporary-setting restoration even if a manual Stop cancels auto-resume.
   */
  async announce(
    playerId: string,
    req: AnnounceRequest & {
      /** Called after the announcement ends to resume the interrupted playing track at its previous position. */
      resumePlayback?: (snapshot: AnnouncePlaybackSnapshot, expectedSeq: number) => Promise<void>;
      /** Called after the announcement ends to restore a previously paused track without starting audio. */
      restorePaused?: (snapshot: AnnouncePlaybackSnapshot, expectedSeq: number) => Promise<void>;
      /** Called exactly once when an announcement finishes, fails, or is superseded. */
      onDone?: () => void;
      /** When true, waits for the full restore/resume cycle before resolving (useful for deterministic tests). */
      waitForRestore?: boolean;
    },
  ): Promise<{ ducked: boolean; nativeAnnounce: boolean; restoreScheduledMs: number }> {
    const player = this.getPlayer(playerId);
    if (!player) {
      req.onDone?.();
      throw new Error('Player not found');
    }
    const { ep, provider } = this.pickEndpoint(player);
    const seq = this.nextSeq(playerId);

    const snapshot: AnnouncePlaybackSnapshot = {
      state: player.state,
      track: player.currentTrack,
      queue: [...player.queue],
      queueIndex: player.queueIndex,
      positionSec: player.positionSec,
    };
    const wasPlaying = snapshot.state === 'playing';
    const wasPausedWithTrack = snapshot.state === 'paused' && Boolean(snapshot.track);

    const rt = this.runtime.get(playerId);
    const hasKnownVolume = rt?.volume !== undefined || (typeof ep.reportedVolume === 'number' && Number.isFinite(ep.reportedVolume));
    const hasKnownMute = rt?.muted !== undefined || typeof ep.reportedMuted === 'boolean';
    const prevVolume = rt?.volume ?? ep.reportedVolume ?? player.volume;
    const prevMuted = rt?.muted ?? ep.reportedMuted ?? player.muted;

    const announceVol = typeof req.volume === 'number' && Number.isFinite(req.volume)
      ? Math.max(0, Math.min(1, req.volume))
      : undefined;
    const durationMs = Math.max(500, Math.min(60_000, Math.round((req.durationSec ?? 5) * 1000)));

    let cleaned = false;
    const cleanupOnce = () => {
      if (cleaned) return;
      cleaned = true;
      req.onDone?.();
    };

    let restoredSettings = false;
    const activeRecord: ActiveAnnouncement = {
      seq,
      ownsVolume: announceVol !== undefined && hasKnownVolume,
      ownsMute: hasKnownMute && prevMuted,
      cleanupOnce,
      restoreSettingsOnce: async () => {
        if (restoredSettings) return;
        restoredSettings = true;
        if (activeRecord.ownsVolume && hasKnownVolume) {
          await provider.setVolume(ep, prevVolume).catch(() => undefined);
        }
        if (activeRecord.ownsMute && hasKnownMute && prevMuted && provider.setMute) {
          await provider.setMute(ep, true).catch(() => undefined);
        }
      },
    };

    const useNative = Boolean(
      provider.announce
      && (provider.supportsNativeAnnounce ? provider.supportsNativeAnnounce(ep, req) : true),
    );

    // 1. Native provider announcement path (e.g. Home Assistant `MEDIA_ANNOUNCE` or `tts.speak`)
    if (useNative && provider.announce) {
      this.activeAnnouncements.set(playerId, activeRecord);
      if (prevMuted && hasKnownMute && provider.setMute) await provider.setMute(ep, false).catch(() => undefined);
      if (announceVol !== undefined) await provider.setVolume(ep, announceVol).catch(() => undefined);
      try {
        await provider.announce(ep, req);
      } catch (err) {
        if (this.activeAnnouncements.get(playerId) === activeRecord) this.activeAnnouncements.delete(playerId);
        await activeRecord.restoreSettingsOnce();
        cleanupOnce();
        throw err;
      }
      const finishNative = async () => {
        try {
          if (this.activeAnnouncements.get(playerId) === activeRecord) this.activeAnnouncements.delete(playerId);
          await activeRecord.restoreSettingsOnce();
        } finally {
          cleanupOnce();
        }
      };
      if (req.waitForRestore) {
        await new Promise((r) => setTimeout(r, durationMs));
        await finishNative();
      } else {
        const t = setTimeout(() => {
          activeRecord.timer = undefined;
          void finishNative();
        }, durationMs);
        t.unref?.();
        activeRecord.timer = t;
      }
      return { ducked: wasPlaying, nativeAnnounce: true, restoreScheduledMs: durationMs };
    }

    // 2. Universal Duck -> Announce -> Restore Settings & Resume/Preserve Track path
    if (!req.streamUrl) {
      cleanupOnce();
      throw new Error(`Player "${player.name}" requires an audio streamUrl for announcements`);
    }

    this.activeAnnouncements.set(playerId, activeRecord);
    if (wasPlaying) {
      await provider.pause(ep).catch(() => undefined);
    }
    if (prevMuted && hasKnownMute && provider.setMute) {
      await provider.setMute(ep, false).catch(() => undefined);
    }
    if (announceVol !== undefined) {
      await provider.setVolume(ep, announceVol).catch(() => undefined);
    }

    try {
      await provider.playStream(ep, {
        streamUrl: req.streamUrl,
        contentType: req.contentType ?? 'audio/mpeg',
        track: {
          key: `announce-${Date.now()}`,
          title: req.title ?? 'Announcement',
          artist: 'Muse',
        },
        startSec: 0,
        volume: announceVol ?? prevVolume,
      });
    } catch (err) {
      if (this.activeAnnouncements.get(playerId) === activeRecord) this.activeAnnouncements.delete(playerId);
      await activeRecord.restoreSettingsOnce();
      if (wasPlaying && req.resumePlayback && this.cmdSeq.get(playerId) === seq) {
        await req.resumePlayback(snapshot, seq).catch(() => undefined);
      } else if (wasPausedWithTrack && req.restorePaused && this.cmdSeq.get(playerId) === seq) {
        await req.restorePaused(snapshot, seq).catch(() => undefined);
      }
      cleanupOnce();
      throw err;
    }

    const restoreAfterAnnounce = async () => {
      try {
        if (this.activeAnnouncements.get(playerId) === activeRecord) {
          this.activeAnnouncements.delete(playerId);
        }
        // Always restore temporary announcement volume/mute if still owned by this announcement,
        // even if Stop/another playback command cancelled automatic track resume!
        await activeRecord.restoreSettingsOnce();

        if (this.cmdSeq.get(playerId) !== seq) return;

        if (wasPlaying && req.resumePlayback) {
          await req.resumePlayback(snapshot, seq).catch(() => undefined);
        } else if (wasPausedWithTrack && req.restorePaused) {
          await req.restorePaused(snapshot, seq).catch(() => undefined);
        } else if (!wasPlaying) {
          await provider.stop(ep).catch(() => undefined);
          if (this.cmdSeq.get(playerId) === seq) {
            this.updateRuntime(playerId, { state: 'idle', positionSec: 0 });
          }
        }
      } finally {
        cleanupOnce();
      }
    };

    if (req.waitForRestore) {
      await new Promise((r) => setTimeout(r, durationMs));
      await restoreAfterAnnounce();
    } else {
      const t = setTimeout(() => {
        activeRecord.timer = undefined;
        void restoreAfterAnnounce();
      }, durationMs);
      t.unref?.();
      activeRecord.timer = t;
    }
    return { ducked: wasPlaying, nativeAnnounce: false, restoreScheduledMs: durationMs };
  }

  private notify(players?: MergedPlayer[]) {
    if (this.onChanged) this.onChanged(players ?? this.listPlayers());
  }
}
