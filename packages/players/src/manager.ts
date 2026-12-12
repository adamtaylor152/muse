// PlayerManager: coordinates multi-protocol discovery, automatic physical device merging,
// static cross-VLAN speakers, Connect clients, and unified playback / grouping control.
import {
  mergePhysicalEndpoints,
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

export class PlayerManager {
  private readonly providers = new Map<PlayerProtocol, PlayerProvider>();
  private readonly discovered = new Map<string, DiscoveredEndpoint>();
  private readonly staticEndpoints = new Map<string, DiscoveredEndpoint>();
  private readonly connectEndpoints = new Map<string, DiscoveredEndpoint>();
  private readonly overrides = new Map<string, PlayerConfigOverride>();
  private readonly runtime = new Map<string, PlayerRuntimeOverlay>();
  private readonly knownIds = new Map<string, string>();
  private readonly cmdSeq = new Map<string, number>();
  private readonly announceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly connectExpiryMs = 90_000;
  private onChanged?: (players: MergedPlayer[]) => void;

  constructor(opts: { onChanged?: (players: MergedPlayer[]) => void } = {}) {
    this.onChanged = opts.onChanged;
  }

  private clearAnnounceTimer(playerId: string) {
    const t = this.announceTimers.get(playerId);
    if (t) {
      clearTimeout(t);
      this.announceTimers.delete(playerId);
    }
  }

  private nextSeq(playerId: string): number {
    this.clearAnnounceTimer(playerId);
    const n = (this.cmdSeq.get(playerId) ?? 0) + 1;
    this.cmdSeq.set(playerId, n);
    return n;
  }

  dispose() {
    for (const t of this.announceTimers.values()) clearTimeout(t);
    this.announceTimers.clear();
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
      port: port ?? DEFAULT_PORTS[protocol] ?? 80,
      capabilities: ['play', 'pause', 'stop', 'volume'],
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

  async playStream(playerId: string, req: PlayStreamRequest, queueState?: { queue: QueueTrack[]; queueIndex: number }): Promise<void> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    const seq = this.nextSeq(playerId);
    const result = await provider.playStream(ep, req);
    // Do not overwrite state if a newer command (e.g. Stop or Pause) completed while playStream was awaiting I/O.
    if (this.cmdSeq.get(playerId) !== seq) return;
    const appliedPos = result && typeof result.positionSec === 'number'
      ? Math.max(0, result.positionSec)
      : Math.max(0, req.startSec ?? 0);
    this.updateRuntime(playerId, {
      state: 'playing',
      currentTrack: req.track,
      positionSec: appliedPos,
      durationSec: req.track.durationMs ? req.track.durationMs / 1000 : 0,
      ...(queueState ? { queue: queueState.queue, queueIndex: queueState.queueIndex } : {}),
    });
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
    const seq = this.nextSeq(playerId);
    await provider.stop(ep);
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
    await provider.setVolume(ep, v);
    // Keep volume and mute state independent (setting volume does not implicitly unmute).
    this.updateRuntime(playerId, { volume: v });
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
    // Select an endpoint whose provider supports ungrouping (consistent with capability-based joinGroup).
    for (const ep of member.endpoints) {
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
   * Plays a TTS / chime / audio announcement on a hardware speaker with automatic volume ducking
   * and seamless playback resume once the announcement completes (cancelled cleanly if superseded).
   */
  async announce(
    playerId: string,
    req: AnnounceRequest & {
      /** Called after the announcement ends to resume the interrupted track at its previous position. */
      resumePlayback?: (resumePosSec: number) => Promise<void>;
      /** Called when an announcement finishes or is superseded so temporary tokens/files can be released. */
      onDone?: () => void;
      /** When true, waits for the full restore/resume cycle before resolving (useful for deterministic tests). */
      waitForRestore?: boolean;
    },
  ): Promise<{ ducked: boolean; nativeAnnounce: boolean; restoreScheduledMs: number }> {
    const player = this.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const { ep, provider } = this.pickEndpoint(player);
    const seq = this.nextSeq(playerId);

    const wasPlaying = player.state === 'playing';
    const prevVolume = player.volume;
    const prevMuted = player.muted;
    const prevPositionSec = player.positionSec;
    const announceVol = typeof req.volume === 'number' && Number.isFinite(req.volume)
      ? Math.max(0, Math.min(1, req.volume))
      : undefined;
    const durationMs = Math.max(500, Math.min(60_000, Math.round((req.durationSec ?? 5) * 1000)));

    // 1. Native provider announcement path (e.g. Home Assistant `announce: true` / TTS service)
    if (provider.announce) {
      if (prevMuted && provider.setMute) await provider.setMute(ep, false).catch(() => undefined);
      if (announceVol !== undefined) await provider.setVolume(ep, announceVol).catch(() => undefined);
      try {
        await provider.announce(ep, req);
      } catch (err) {
        if (announceVol !== undefined) await provider.setVolume(ep, prevVolume).catch(() => undefined);
        if (prevMuted && provider.setMute) await provider.setMute(ep, true).catch(() => undefined);
        req.onDone?.();
        throw err;
      }
      const restoreNative = async () => {
        try {
          if (this.cmdSeq.get(playerId) !== seq) return;
          if (announceVol !== undefined) await provider.setVolume(ep, prevVolume).catch(() => undefined);
          if (prevMuted && provider.setMute) await provider.setMute(ep, true).catch(() => undefined);
        } finally {
          req.onDone?.();
        }
      };
      if (req.waitForRestore) {
        await new Promise((r) => setTimeout(r, durationMs));
        await restoreNative();
      } else {
        const t = setTimeout(() => {
          this.announceTimers.delete(playerId);
          void restoreNative();
        }, durationMs);
        t.unref?.();
        this.announceTimers.set(playerId, t);
      }
      return { ducked: wasPlaying, nativeAnnounce: true, restoreScheduledMs: durationMs };
    }

    // 2. Universal Duck -> Announce -> Restore & Auto-Resume path for Sonos, Cast, AirPlay, WiiM, DLNA, Jukebox, etc.
    if (!req.streamUrl) {
      req.onDone?.();
      throw new Error(`Player "${player.name}" requires an audio streamUrl for announcements`);
    }

    if (wasPlaying) {
      await provider.pause(ep).catch(() => undefined);
    }
    if (prevMuted && provider.setMute) {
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
      // Roll back volume/mute and attempt resume if playStream failed.
      if (announceVol !== undefined) await provider.setVolume(ep, prevVolume).catch(() => undefined);
      if (prevMuted && provider.setMute) await provider.setMute(ep, true).catch(() => undefined);
      if (wasPlaying && req.resumePlayback && this.cmdSeq.get(playerId) === seq) {
        await req.resumePlayback(prevPositionSec).catch(() => undefined);
      }
      req.onDone?.();
      throw err;
    }

    const restoreAfterAnnounce = async () => {
      try {
        if (this.cmdSeq.get(playerId) !== seq) return;
        if (announceVol !== undefined) await provider.setVolume(ep, prevVolume).catch(() => undefined);
        if (prevMuted && provider.setMute) await provider.setMute(ep, true).catch(() => undefined);
        if (wasPlaying && req.resumePlayback) {
          await req.resumePlayback(prevPositionSec).catch(() => undefined);
        } else if (!wasPlaying) {
          await provider.stop(ep).catch(() => undefined);
          if (this.cmdSeq.get(playerId) === seq) {
            this.updateRuntime(playerId, { state: 'idle', positionSec: 0 });
          }
        }
      } finally {
        req.onDone?.();
      }
    };

    if (req.waitForRestore) {
      await new Promise((r) => setTimeout(r, durationMs));
      await restoreAfterAnnounce();
    } else {
      const t = setTimeout(() => {
        this.announceTimers.delete(playerId);
        void restoreAfterAnnounce();
      }, durationMs);
      t.unref?.();
      this.announceTimers.set(playerId, t);
    }
    return { ducked: wasPlaying, nativeAnnounce: false, restoreScheduledMs: durationMs };
  }

  private notify(players?: MergedPlayer[]) {
    if (this.onChanged) this.onChanged(players ?? this.listPlayers());
  }
}
