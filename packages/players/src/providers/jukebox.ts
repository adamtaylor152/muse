// Local Server DAC / Jukebox provider: plays audio directly out of the Muse host's audio output via ffplay.
import { spawn, type ChildProcess } from 'node:child_process';
import { hostname } from 'node:os';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

export type JukeboxOptions = {
  resolveFfplay: () => string | null;
  onTrackEnded?: (endpointId: string) => void;
};

export class JukeboxPlayerProvider implements PlayerProvider {
  readonly protocol = 'jukebox' as const;
  readonly label = 'Server Audio Output';
  private readonly opts: JukeboxOptions;
  private proc: ChildProcess | null = null;
  private currentReq: PlayStreamRequest | null = null;
  private volume = 0.75;
  private muted = false;
  private paused = false;

  constructor(opts: JukeboxOptions) {
    this.opts = opts;
  }

  async discover(): Promise<DiscoveredEndpoint[]> {
    const bin = this.opts.resolveFfplay();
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

  private killCurrent() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    this.paused = false;
    try {
      if (process.platform !== 'win32') p.kill('SIGCONT');
      p.kill('SIGTERM');
    } catch { /* ignore */ }
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<void> {
    const bin = this.opts.resolveFfplay();
    if (!bin) throw new Error('ffplay is not installed on this server for Jukebox playback');
    this.killCurrent();
    this.currentReq = req;
    if (typeof req.volume === 'number' && Number.isFinite(req.volume)) {
      this.volume = Math.max(0, Math.min(1, req.volume));
    }
    const vol100 = this.muted ? 0 : Math.round(this.volume * 100);
    const args = [
      '-nodisp',
      '-autoexit',
      '-loglevel', 'error',
      '-volume', String(vol100),
      ...(req.startSec && req.startSec > 0 ? ['-ss', String(req.startSec)] : []),
      req.streamUrl,
    ];
    const child = spawn(bin, args, { stdio: 'ignore' });
    this.proc = child;
    this.paused = false;
    child.on('error', () => {
      if (this.proc === child) this.proc = null;
    });
    child.on('exit', (code) => {
      if (this.proc === child) {
        this.proc = null;
        if (code === 0) this.opts.onTrackEnded?.(ep.endpointId);
      }
    });
  }

  async pause(): Promise<void> {
    if (!this.proc || this.paused) return;
    if (process.platform !== 'win32') {
      try {
        this.proc.kill('SIGSTOP');
        this.paused = true;
      } catch { /* ignore */ }
    } else {
      this.killCurrent();
    }
  }

  async resume(): Promise<void> {
    if (!this.proc || !this.paused) return;
    if (process.platform !== 'win32') {
      try {
        this.proc.kill('SIGCONT');
        this.paused = false;
      } catch { /* ignore */ }
    }
  }

  async stop(): Promise<void> {
    this.killCurrent();
    this.currentReq = null;
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    if (!this.currentReq) return;
    await this.playStream(ep, { ...this.currentReq, startSec: Math.max(0, sec) });
  }

  async setVolume(_ep: DiscoveredEndpoint, volume: number): Promise<void> {
    this.volume = Math.max(0, Math.min(1, volume));
  }

  async setMute(_ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    this.muted = muted;
  }
}
