// PlayerManager: coordinates multi-protocol discovery, automatic physical device merging,
// static cross-VLAN speakers, Connect clients, and unified playback / grouping control.
import {
  mergePhysicalEndpoints,
  type PlayerConfigOverride,
  type PlayerRuntimeOverlay,
} from './merge.ts';
import type {
  DiscoveredEndpoint,
  MergedPlayer,
  PlayerProtocol,
  PlayerProvider,
  PlayStreamRequest,
  QueueTrack,
} from './types.ts';

export class PlayerManager {
  private readonly providers = new Map<PlayerProtocol, PlayerProvider>();
  private readonly discovered = new Map<string, DiscoveredEndpoint>();
  private readonly staticEndpoints = new Map<string, DiscoveredEndpoint>();
  private readonly connectEndpoints = new Map<string, DiscoveredEndpoint>();
  private readonly overrides = new Map<string, PlayerConfigOverride>();
  private readonly runtime = new Map<string, PlayerRuntimeOverlay>();
  private readonly connectExpiryMs = 90_000;
  private onChanged?: (players: MergedPlayer[]) => void;

  constructor(opts: { onChanged?: (players: MergedPlayer[]) => void } = {}) {
    this.onChanged = opts.onChanged;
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

  setOverride(playerId: string, override: PlayerConfigOverride) {
    this.overrides.set(playerId, override);
    this.notify();
  }

  removeOverride(playerId: string) {
    this.overrides.delete(playerId);
    this.notify();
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
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'queue'],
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
    return {
      protocol,
      endpointId: `static:${protocol}:${host}:${port ?? 0}`,
      name: name?.trim() || `${protocol.toUpperCase()} (${host})`,
      host,
      port: port ?? (protocol === 'cast' ? 8009 : protocol === 'sonos' ? 1400 : 80),
      capabilities: ['play', 'pause', 'stop', 'volume'],
      staticConfigId: staticConfigId ?? null,
      lastSeenAt: new Date().toISOString(),
    };
  }

  listPlayers(): MergedPlayer[] {
    this.pruneStaleConnectClients();
    const all: DiscoveredEndpoint[] = [
      ...this.connectEndpoints.values(),
      ...this.discovered.values(),
      ...this.staticEndpoints.values(),
    ];
    return mergePhysicalEndpoints(all, {
      overrides: this.overrides,
      runtime: this.runtime,
    });
  }

  getPlayer(playerId: string): MergedPlayer | undefined {
    return this.listPlayers().find((p) => p.id === playerId);
  }

  updateRuntime(playerId: string, patch: Partial<PlayerRuntimeOverlay>) {
    const prev = this.runtime.get(playerId) ?? {};
    this.runtime.set(playerId, { ...prev, ...patch });
    this.notify();
  }

  private pickEndpoint(player: MergedPlayer): { ep: DiscoveredEndpoint; provider: PlayerProvider } {
    const primaryEp = player.endpoints.find((e) => e.protocol === player.primaryProtocol) ?? player.endpoints[0];
    if (!primaryEp) throw new Error(`Player "${player.name}" has no active endpoints`);
    const provider = this.providers.get(primaryEp.protocol);
    if (!provider) throw new Error(`No provider registered for protocol "${primaryEp.protocol}"`);
    return { ep: primaryEp, provider };
  }

  async playStream(playerId: string, req: PlayStreamRequest, queueState?: { queue: QueueTrack[]; queueIndex: number }): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    await provider.playStream(ep, req);
    this.updateRuntime(playerId, {
      state: 'playing',
      currentTrack: req.track,
      positionSec: req.startSec ?? 0,
      durationSec: req.track.durationMs ? req.track.durationMs / 1000 : 0,
      ...(queueState ? { queue: queueState.queue, queueIndex: queueState.queueIndex } : {}),
    });
  }

  async pause(playerId: string): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    await provider.pause(ep);
    this.updateRuntime(playerId, { state: 'paused' });
  }

  async resume(playerId: string): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    if (provider.resume) await provider.resume(ep);
    this.updateRuntime(playerId, { state: 'playing' });
  }

  async stop(playerId: string): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    await provider.stop(ep);
    this.updateRuntime(playerId, { state: 'idle', positionSec: 0 });
  }

  async seek(playerId: string, sec: number): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    if (!provider.seek) throw new Error(`Player "${player.name}" does not support seeking`);
    await provider.seek(ep, sec);
    this.updateRuntime(playerId, { positionSec: Math.max(0, sec) });
  }

  async setVolume(playerId: string, volume: number): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    const v = Math.max(0, Math.min(1, volume));
    await provider.setVolume(ep, v);
    this.updateRuntime(playerId, { volume: v, muted: v === 0 });
  }

  async setMute(playerId: string, muted: boolean): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    if (provider.setMute) await provider.setMute(ep, muted);
    this.updateRuntime(playerId, { muted });
  }

  async joinGroup(memberPlayerId: string, coordinatorPlayerId: string): Promise<void> {
    const member = this.getPlayer(memberPlayerId);
    const coord = this.getPlayer(coordinatorPlayerId);
    if (!member || !coord) throw new Error('Both member and coordinator players must exist');
    // Find a shared protocol that supports grouping (e.g., Sonos)
    for (const mEp of member.endpoints) {
      const cEp = coord.endpoints.find((e) => e.protocol === mEp.protocol);
      const prov = this.providers.get(mEp.protocol);
      if (cEp && prov?.joinGroup) {
        await prov.joinGroup(mEp, cEp);
        this.updateRuntime(memberPlayerId, { groupCoordinatorId: coordinatorPlayerId });
        return;
      }
    }
    throw new Error(`No shared grouping protocol between "${member.name}" and "${coord.name}"`);
  }

  async leaveGroup(memberPlayerId: string): Promise<void> {
    const member = this.getPlayer(memberPlayerId);
    if (!member) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(member);
    if (!provider.leaveGroup) throw new Error(`Player "${member.name}" does not support ungrouping`);
    await provider.leaveGroup(ep);
    this.updateRuntime(memberPlayerId, { groupCoordinatorId: null, groupId: null });
  }

  private notify(players?: MergedPlayer[]) {
    if (this.onChanged) this.onChanged(players ?? this.listPlayers());
  }
}
