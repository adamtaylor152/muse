// PlayerManager: coordinates multi-protocol discovery, automatic physical device merging,
// static cross-VLAN speakers, Connect clients, and unified playback / grouping / announcement control.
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

export type AnnouncePlaybackSnapshot = {
  state: MergedPlayer['state'];
  track: QueueTrack | null;
  queue: QueueTrack[];
  queueIndex: number;
  positionSec: number;
};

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

  async joinGroup(memberPlayerId: string, coordinatorPlayerId: string): Promise<void> {
    const member = this.getPlayer(memberPlayerId);
    const coord = this.getPlayer(coordinatorPlayerId);
    if (!member || !coord) throw new Error('Both member and coordinator players must exist');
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
