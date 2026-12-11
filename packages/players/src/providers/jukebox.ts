// Local Server DAC / Jukebox provider: plays audio directly out of the Muse host's audio output via ffplay.
import { spawn, type ChildProcess } from 'node:child_process';
import { hostname } from 'node:os';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

export type JukeboxOptions = {
  resolveFfplay: () => string | null | Promise<string | null>;
  onTrackEnded?: (endpointId: string, info?: { error?: boolean }) => void;
};

export class JukeboxPlayerProvider implements PlayerProvider {
  readonly protocol = 'jukebox' as const;
  readonly label = 'Server Audio Output';
  private readonly opts: JukeboxOptions;
  private proc: ChildProcess | null = null;
  private currentEp: DiscoveredEndpoint | null = null;
  private currentReq: PlayStreamRequest | null = null;
  private volume = 0.75;
  private muted = false;
  private paused = false;
  private needsRestartOnResume = false;
  private basePosSec = 0;
  private startedAtMs = 0;
  private pausedPosSec = 0;

  constructor(opts: JukeboxOptions) {
    this.opts = opts;
  }

  async discover(): Promise<DiscoveredEndpoint[]> {
    const bin = await this.opts.resolveFfplay();
    if (!bin) return [];
    const hostLabel = hostname().replace(/\.local$/i, '') || 'Muse Server';
    return [{
      protocol: 'jukebox',
      endpointId: 'local-dac',
      name: `${hostLabel} Audio Out (Jukebox)`,
      host: '127.0.0.1',
      port: 0,
      model: 'Local Server DAC',
      manufacturer: 'Host Audio',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'announce'],
      metadata: { binary: bin },
      lastSeenAt: new Date().toISOString(),
    }];
  }

  private currentPositionSec(): number {
    if (this.paused) return this.pausedPosSec;
    if (this.proc && this.startedAtMs > 0) {
      return this.basePosSec + Math.max(0, (Date.now() - this.startedAtMs) / 1000);
    }
    return this.basePosSec;
  }

  private killProcessOnly() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    try {
      if (process.platform !== 'win32') p.kill('SIGCONT');
      p.kill('SIGTERM');
    } catch { /* ignore */ }
  }

  private async spawnFfplay(ep: DiscoveredEndpoint, req: PlayStreamRequest, startSec: number): Promise<void> {
    const bin = await this.opts.resolveFfplay();
    if (!bin) throw new Error('ffplay is not installed on this server for Jukebox playback');
    this.killProcessOnly();

    const safeStart = Math.max(0, startSec);
    const vol100 = this.muted ? 0 : Math.round(this.volume * 100);
    const args = [
      '-nodisp',
      '-autoexit',
      '-loglevel', 'error',
      '-volume', String(vol100),
      ...(safeStart > 0 ? ['-ss', String(safeStart)] : []),
      req.streamUrl,
    ];

    const child = spawn(bin, args, { stdio: 'ignore' });
    this.proc = child;
    this.currentEp = ep;
    this.currentReq = { ...req, volume: this.volume };
    this.paused = false;
    this.needsRestartOnResume = false;
    this.basePosSec = safeStart;
    this.pausedPosSec = safeStart;

    // Wait for either successful process spawn or immediate startup error (e.g. ENOENT)
    // so callers/PlayerManager never record 'playing' when ffplay fails to launch.
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onSpawn = () => {
        if (settled) return;
        settled = true;
        child.off('error', onStartupError);
        this.startedAtMs = Date.now();
        resolve();
      };
      const onStartupError = (err: Error) => {
        if (settled) return;
        settled = true;
        child.off('spawn', onSpawn);
        if (this.proc === child) {
          this.proc = null;
          this.currentReq = null;
          this.currentEp = null;
        }
        reject(err);
      };
      child.once('spawn', onSpawn);
      child.once('error', onStartupError);
    });

    child.on('error', () => {
      if (this.proc !== child) return;
      this.proc = null;
      this.currentReq = null;
      this.currentEp = null;
      this.paused = false;
      this.needsRestartOnResume = false;
      this.opts.onTrackEnded?.(ep.endpointId, { error: true });
    });

    child.on('exit', (code, signal) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.currentReq = null;
      this.currentEp = null;
      this.paused = false;
      this.needsRestartOnResume = false;
      const failed = code !== 0 && signal == null;
      this.opts.onTrackEnded?.(ep.endpointId, { error: failed });
    });
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    if (typeof req.volume === 'number' && Number.isFinite(req.volume)) {
      this.volume = Math.max(0, Math.min(1, req.volume));
    }
    const startSec = req.startSec && req.startSec > 0 ? req.startSec : 0;
    await this.spawnFfplay(ep, req, startSec);
    return { positionSec: startSec };
  }

  async pause(): Promise<void> {
    if (!this.currentReq || this.paused) return;
    this.pausedPosSec = this.currentPositionSec();
    if (process.platform !== 'win32' && this.proc) {
      try {
        this.proc.kill('SIGSTOP');
        this.paused = true;
        this.needsRestartOnResume = false;
        return;
      } catch { /* fall through to kill + resume-restart */ }
    }
    // On Windows (no SIGSTOP) or if SIGSTOP failed, kill process cleanly while preserving
    // currentReq and pausedPosSec so resume() restarts seamlessly at the exact position.
    this.killProcessOnly();
    this.paused = true;
    this.needsRestartOnResume = true;
  }

  async resume(): Promise<void> {
    if (!this.currentReq || !this.paused) return;
    if (process.platform !== 'win32' && this.proc && !this.needsRestartOnResume) {
      try {
        this.proc.kill('SIGCONT');
        this.paused = false;
        this.basePosSec = this.pausedPosSec;
        this.startedAtMs = Date.now();
        return;
      } catch { /* fall through to restart */ }
    }
    if (this.currentEp) {
      await this.spawnFfplay(this.currentEp, { ...this.currentReq, volume: this.volume }, this.pausedPosSec);
    }
  }

  async stop(): Promise<void> {
    this.killProcessOnly();
    this.currentReq = null;
    this.currentEp = null;
    this.paused = false;
    this.needsRestartOnResume = false;
    this.basePosSec = 0;
    this.pausedPosSec = 0;
    this.startedAtMs = 0;
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    if (!this.currentReq) return;
    const target = Math.max(0, sec);
    if (this.paused) {
      // Preserve pre-seek paused state: do not spawn audio until resume().
      this.pausedPosSec = target;
      this.basePosSec = target;
      this.killProcessOnly();
      this.needsRestartOnResume = true;
      return;
    }
    await this.spawnFfplay(ep, { ...this.currentReq, volume: this.volume }, target);
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    this.volume = Math.max(0, Math.min(1, volume));
    if (!this.currentReq) return;
    this.currentReq = { ...this.currentReq, volume: this.volume };
    if (this.paused) {
      this.killProcessOnly();
      this.needsRestartOnResume = true;
      return;
    }
    if (this.proc) {
      const pos = this.currentPositionSec();
      await this.spawnFfplay(ep, this.currentReq, pos);
    }
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    this.muted = muted;
    if (!this.currentReq) return;
    if (this.paused) {
      this.killProcessOnly();
      this.needsRestartOnResume = true;
      return;
    }
    if (this.proc) {
      const pos = this.currentPositionSec();
      await this.spawnFfplay(ep, { ...this.currentReq, volume: this.volume }, pos);
    }
  }
}
