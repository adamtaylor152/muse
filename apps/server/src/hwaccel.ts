// Hardware video encoders: which ones this machine really has, and ffmpeg's arguments for each. Found by trying a
// tiny encode with each one (listing ffmpeg's encoders says what it was built with, not what the machine can do).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolveBin } from './bins.ts';

export type HardwareId = 'videotoolbox' | 'nvenc' | 'qsv' | 'vaapi';
export type HardwareChoice = 'auto' | 'off' | HardwareId;

type Hardware = {
  name: string;
  /** Where it can exist at all; elsewhere it is not tried. */
  platforms: NodeJS.Platform[];
  /** Arguments before the input. */
  input: () => string[];
  /** The picture's last filters, after scaling. */
  filter: string;
  /** The encoder and its rate control. */
  output: (kbps: number) => string[];
};

// The target sits under the ceiling: with the two equal, Quick Sync and VA-API switch to a constant bitrate. The
// only keyframes are the forced ones (VideoToolbox otherwise adds one every half second), hence the long -g.
const rate = (kbps: number) => ['-b:v', `${Math.round(kbps * 0.8)}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`, '-g', '600'];
export const vaapiDevice = () => process.env.MUSE_VAAPI_DEVICE?.trim() || '/dev/dri/renderD128';

// ponytail: only VideoToolbox also decodes on the GPU; the other three decode in software and encode on the GPU,
// until they can be run on real hardware (MUSE-236). Every forced keyframe has to be an IDR frame, or segments
// could not start on their own: that is what forced-idr / forced_idr are for.
export const HARDWARE: Record<HardwareId, Hardware> = {
  videotoolbox: {
    name: 'Apple VideoToolbox', platforms: ['darwin'], input: () => ['-hwaccel', 'videotoolbox'], filter: 'format=yuv420p',
    output: (k) => ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-allow_sw', '0', ...rate(k)],
  },
  nvenc: {
    name: 'NVIDIA NVENC', platforms: ['linux', 'win32'], input: () => [], filter: 'format=yuv420p',
    output: (k) => ['-c:v', 'h264_nvenc', '-preset', 'p4', '-profile:v', 'high', '-rc', 'vbr', '-forced-idr', '1', ...rate(k)],
  },
  qsv: {
    name: 'Intel Quick Sync', platforms: ['linux', 'win32'], input: () => [], filter: 'format=nv12',
    output: (k) => ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-profile:v', 'high', '-forced_idr', '1', ...rate(k)],
  },
  vaapi: {
    name: 'VA-API', platforms: ['linux'], input: () => ['-vaapi_device', vaapiDevice()], filter: 'format=nv12,hwupload',
    output: (k) => ['-c:v', 'h264_vaapi', '-profile:v', 'high', ...rate(k)],
  },
};
/** Which is used when the choice is left to Muse: the first of these that works. */
const ORDER: HardwareId[] = ['videotoolbox', 'nvenc', 'qsv', 'vaapi'];

export type Detected = { id: HardwareId; name: string; ok: boolean; error: string | null };

/** Tries one encoder on a quarter-second test pattern. Resolves to null when it works, else to why it did not. */
function probe(ffmpeg: string, h: Hardware): Promise<string | null> {
  const args = ['-nostdin', '-v', 'error', ...h.input(), '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24:duration=0.25', '-vf', h.filter, ...h.output(1000), '-f', 'null', '-'];
  return new Promise((done) => {
    execFile(ffmpeg, args, { timeout: 10_000, killSignal: 'SIGKILL' }, (err, _out, stderr) => done(err ? (stderr.trim().split('\n').pop() || err.message).slice(0, 300) : null));
  });
}

/**
 * Two seconds of a 720p test pattern through one encoder (null: software, with the arguments given), timed. For the
 * self-test on Settings, Transcoder: the same encoder arguments as a real stream.
 */
export function testEncode(id: HardwareId | null, software: string[], ffmpeg = resolveBin('ffmpeg')): Promise<{ error: string | null; fps: number | null }> {
  const h = id ? HARDWARE[id] : null;
  const args = ['-nostdin', '-v', 'error', ...(h?.input() ?? []), '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=2', '-vf', h?.filter ?? 'format=yuv420p', ...(h ? h.output(4000) : software), '-f', 'null', '-'];
  const began = performance.now();
  return new Promise((done) => {
    // The speed counts starting ffmpeg and the encoder too, so it is a floor, not a benchmark.
    execFile(ffmpeg, args, { timeout: 30_000, killSignal: 'SIGKILL' }, (err, _out, stderr) => done(err
      ? { error: (stderr.trim().split('\n').pop() || err.message).slice(0, 300), fps: null }
      : { error: null, fps: Math.round(48_000 / (performance.now() - began)) }));
  });
}

/** Every encoder this platform could have, tried once. MUSE_HARDWARE_ENCODERS=off skips the lot (software only). */
export async function detectHardware(ffmpeg = resolveBin('ffmpeg')): Promise<Detected[]> {
  const found: Detected[] = [];
  if (process.env.MUSE_HARDWARE_ENCODERS?.trim().toLowerCase() === 'off') return found;
  // All at once: a driver that hangs costs ten seconds, not ten for each encoder.
  return Promise.all(ORDER.filter((id) => HARDWARE[id].platforms.includes(process.platform)).map(async (id) => {
    const h = HARDWARE[id];
    // No render device, no VA-API: say that rather than ffmpeg's error about a file.
    const error = id === 'vaapi' && !existsSync(vaapiDevice()) ? `There is no ${vaapiDevice()} on this machine (in Docker, pass it in with --device).` : await probe(ffmpeg, h);
    return { id, name: h.name, ok: !error, error };
  }));
}

/**
 * What this server knows about its hardware: detected once, the first time it is asked (the server asks as it starts),
 * and again on request, with encoders that failed in real use since then struck off until the next detection.
 * ponytail: one failure at the start of a stream that software then converts strikes the encoder off for everyone,
 * a GPU with no encoding session left included; software still plays everything, and detecting again brings it back.
 */
export function createHardware(detect: () => Promise<Detected[]> = detectHardware) {
  let found: Promise<Detected[]> | undefined;
  const failed = new Map<HardwareId, string>();
  return {
    /** Detects again, forgetting earlier failures. */
    refresh() { failed.clear(); found = detect().catch(() => []); return found; },
    async list(): Promise<Detected[]> {
      // A detection replaced while this waited for it is out of date: wait for the one that replaced it.
      let asked: Promise<Detected[]>, got: Detected[];
      do { asked = found ??= detect().catch(() => []); got = await asked; } while (asked !== found);
      return got.map((d) => (failed.has(d.id) ? { ...d, ok: false, error: failed.get(d.id)! } : d));
    },
    /** The encoder to use for a choice: null means software. */
    async pick(choice: HardwareChoice): Promise<HardwareId | null> {
      if (choice === 'off') return null;
      const ok = (await this.list()).filter((d) => d.ok).map((d) => d.id);
      return choice === 'auto' ? ORDER.find((id) => ok.includes(id)) ?? null : ok.includes(choice) ? choice : null;
    },
    /** An encoder that failed while converting: not used again until the next detection. */
    fail(id: HardwareId, why: string) { failed.set(id, why.slice(0, 300)); },
  };
}
export type HardwareState = ReturnType<typeof createHardware>;
