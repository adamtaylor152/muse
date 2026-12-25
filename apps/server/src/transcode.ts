// Converting video while it plays. A transcode is one ffmpeg process writing HLS segments (fragmented MP4) into a temp
// folder, for one person and one file. The whole playlist is known before ffmpeg starts: from the file's keyframe index
// when the picture is copied, in equal steps when it is re-encoded. A seek to a part that is not made yet restarts
// ffmpeg there; timestamps stay the file's own, so segments from different runs fit one playlist.
// In this process for now; everything goes through the object createTranscoder returns, so it can move to a worker.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { resolveBin } from './bins.ts';
import { recordLog } from './diagnostics.ts';
import { createHardware, HARDWARE, testEncode, type HardwareChoice, type HardwareId, type HardwareState } from './hwaccel.ts';
import { can } from './auth.ts';
import { getSetting } from './jobs.ts';
import { AUDIO_KBPS, capToQuality, conversionKind, decidePlayback, type CapabilityProfile, type Conversion, type PlaybackDecision } from './playback-decision.ts';
import { applyPolicy, fileKbps, isRemote, playbackRefusal, policyOf, uncountedStreamRefusal } from './playback-policy.ts';
import { isImageSubtitle } from './mediainfo.ts';
import { keyframesOf, type FileStream } from './streams.ts';
import { castHeaders, castViewer, playableFile, profileSchema, streamsFor, type PlayableFile } from './video.ts';
import type { User } from './auth.ts';

/**
 * Length of a segment in seconds when the picture is re-encoded. A player sees nothing of a segment before all of it is
 * made, so this is most of the wait at the start and after a seek: short, at the cost of a few more keyframes.
 */
export const SEGMENT_SEC = 2;
/** The least length of a segment when the picture is copied (cuts fall on keyframes): copying takes next to no time. */
const COPY_SEC = 6;
/** How long before a run's start its burned-in subtitles are read from. ponytail: a subtitle on screen for longer than this is missed after a seek into it. */
const BURN_LEAD_SEC = 30;

/** What one transcode does: the decision's conversion, and the streams it applies to. */
export type TranscodePlan = Conversion & {
  videoStreamIndex: number; audioStreamIndex: number | null; videoCodec: string | null; audioCodec: string | null;
  /** The picture's size in the file, for fitting burned-in subtitles to it. */
  sourceWidth?: number | null; sourceHeight?: number | null;
};

/** HDR to SDR in software (zimg's zscale and tonemap): to linear light, to BT.709 primaries, tone-mapped, back to BT.709 video. */
// HDR is BT.2020 whatever else the file says or leaves out, so that is given rather than read from each frame (a
// file with only its transfer marked would otherwise not convert at all).
export const TONEMAP = 'zscale=pin=bt2020:min=bt2020nc:p=bt2020:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
let zscale: Promise<boolean> | undefined;
/** Whether this ffmpeg can tone-map. Muse's own build can; a system ffmpeg built without zimg cannot, and HDR then looks washed out. */
export const canTonemap = () => (zscale ??= new Promise((done) => execFile(resolveBin('ffmpeg'), ['-hide_banner', '-filters'], (err, out) => {
  if (err) zscale = undefined; // ffmpeg did not run: ask again next time
  done(!err && /\bzscale\b/.test(out));
})));

/** Where each segment starts (seconds) and which of ffmpeg's numbered files it begins with. */
export type Segments = { starts: number[]; first: number[]; files: number; durationSec: number };

/** Equal segments, for a picture that is re-encoded with a keyframe forced at each start. One file each. */
export function evenSegments(durationSec: number): Segments {
  // A last sliver is left to the segment before it: the picture often ends a little before the file's stated length,
  // and ffmpeg would never write a segment that starts after the last frame.
  const n = Math.max(1, Math.ceil((durationSec - 0.5) / SEGMENT_SEC));
  const first = Array.from({ length: n }, (_, i) => i);
  return { starts: first.map((i) => i * SEGMENT_SEC), first, files: n, durationSec };
}

/**
 * Segments for a copied picture. ffmpeg writes one file per keyframe (per group of pictures); a segment is as many of
 * those in a row as it takes to reach COPY_SEC, so a file with a keyframe every second does not become thousands of
 * requests.
 */
export function keyframeSegments(keyframesMs: number[], durationSec: number): Segments {
  const starts: number[] = [];
  const first: number[] = [];
  keyframesMs.forEach((ms, i) => {
    const t = ms / 1000;
    if (!starts.length || t - starts.at(-1)! >= COPY_SEC) { starts.push(starts.length ? t : 0); first.push(i); }
  });
  return { starts, first, files: keyframesMs.length, durationSec: Math.max(durationSec, (keyframesMs.at(-1) ?? 0) / 1000) };
}

/** True when a file is a run of whole MP4 boxes with a moov among them: an init segment ffmpeg has finished writing. */
function wholeInit(path: string): boolean {
  let b: Buffer;
  try { b = readFileSync(path); } catch { return false; }
  let at = 0, moov = false;
  while (at + 8 <= b.length) {
    const size = b.readUInt32BE(at);
    if (size < 8) return false;
    moov ||= b.toString('latin1', at + 4, at + 8) === 'moov';
    at += size;
  }
  return moov && at === b.length;
}

const segmentEnd = (s: Segments, i: number) => s.starts[i + 1] ?? s.durationSec;

/** The whole playlist, written before any segment exists. */
export function playlist(s: Segments): string {
  const longest = Math.max(...s.starts.map((t, i) => segmentEnd(s, i) - t));
  return [
    '#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${Math.ceil(longest)}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-MAP:URI="init.mp4"',
    ...s.starts.flatMap((t, i) => [`#EXTINF:${Math.max(0.001, segmentEnd(s, i) - t).toFixed(6)},`, `${i}.m4s`]),
    '#EXT-X-ENDLIST', '',
  ].join('\n');
}

/**
 * ffmpeg's arguments for one run that starts at segment `from`. Timestamps are the file's own (-copyts) and fragments
 * carry them as they are (frag_discont), so a run that starts in the middle makes the same segments a run from the
 * start would. A copied stream starts at the keyframe exactly: the seek lands on it or before it, and packets before
 * it are dropped.
 */
const HOLD_LAST_SEC = 60;
/** How fast libx264 works, fastest first: slower gives a better picture at the same size. */
export const PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'] as const;
export type Preset = (typeof PRESETS)[number];
/** The software encoder and its rate control. */
const software = (kbps: number, preset: Preset) => ['-c:v', 'libx264', '-preset', preset, '-crf', '23', '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`];

export function ffmpegArgs(t: { path: string; plan: TranscodePlan; segments: Segments; dir: string }, from: number, run: number, hardware: HardwareId | null = null, tonemap = true, preset: Preset = 'veryfast'): string[] {
  const { plan, segments } = t;
  const at = segments.starts[from]!;
  const copy = plan.video === 'copy';
  const drop = from > 0 ? `noise=drop='lt(pts*tb,${(at - 0.002).toFixed(3)})'` : null;
  const hw = !copy && hardware ? HARDWARE[hardware] : null;
  // The picture's filters: made smaller first (the rest then has less to do), HDR brought to SDR, subtitles drawn on.
  const burn = copy ? null : plan.burnSubtitleStreamIndex;
  const height = plan.height!;
  // Its width is worked out here when subtitles are drawn in, so they can be fitted to it. ponytail: square pixels assumed.
  const width = burn != null ? 2 * Math.round((plan.sourceWidth && plan.sourceHeight ? plan.sourceWidth / plan.sourceHeight : 16 / 9) * height / 2) : null;
  const mapped = Boolean(plan.tonemap && tonemap);
  const chain = [`scale=${width ?? -2}:${height}`, ...(mapped ? [TONEMAP] : [])].join(',');
  // Many files' pictures end a second or more before their sound. ffmpeg cuts segments only where there is a picture, so
  // the last one is held to the end; without it every segment after it would cost a run of its own.
  // ponytail: up to a minute, and not for a run that starts after the last picture; those segments are made one by one.
  const last = `,tpad=stop_mode=clone:stop_duration=${HOLD_LAST_SEC},trim=end=${segments.durationSec.toFixed(3)}${hw ? `,${hw.filter}` : ''}`;
  // An image subtitle track is a picture the size of its own canvas: fitted inside the film's picture and laid over
  // the middle, so a canvas taller than a wide film keeps every line on screen.
  const filters = copy ? []
    : burn != null ? ['-filter_complex', `[0:${plan.videoStreamIndex}]${chain}[v];[1:${burn}]scale=${width}:${height}:force_original_aspect_ratio=decrease[s];[v][s]overlay=(W-w)/2:(H-h)/2${last}[out]`]
      : ['-vf', `${chain}${last}`];
  const video = copy
    ? ['-c:v', 'copy', ...(plan.videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : []), ...(drop ? ['-bsf:v', drop] : [])]
    : [...(hw ? hw.output(plan.videoKbps!) : software(plan.videoKbps!, preset)),
      ...filters, ...(hw ? [] : ['-pix_fmt', 'yuv420p', '-sc_threshold', '0']),
      // What the picture now is, said outright: not every ffmpeg passes the filters' answer on to the encoder.
      ...(mapped ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : []),
      // t counts from where this run starts. None after the last segment's: a last sliver belongs to that one, and
      // a cut there would put it in a file the playlist does not have.
      '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SEC})*lt(n_forced,${segments.starts.length - from})`];
  // AAC from a transport stream carries its header on every packet; MP4 wants it once.
  // AAC begins with a packet or two of run-up before zero. A fragment's time cannot be negative: written anyway it
  // becomes an enormous one, and Safari gives up on the whole stream. They are left out: run-up, or at most the first hundredths of a second.
  const audioFilters = [...(plan.audio === 'copy' && plan.audioCodec === 'aac' ? ['aac_adtstoasc'] : []), plan.audio === 'copy' && drop ? drop : "noise=drop='lt(pts,0)'"];
  const audio = [...(plan.audio === 'copy' ? ['-c:a', 'copy'] : plan.audio === 'aac' ? ['-c:a', 'aac', '-ac', '2', '-b:a', `${AUDIO_KBPS}k`] : []),
    ...(plan.audio ? ['-bsf:a', audioFilters.join(',')] : [])];
  return [
    // AV1 is read in software on a Mac, and still encoded by its hardware: asked to use the hardware, ffmpeg takes an AV1
    // decoder that can do nothing without it, and the Macs before the M3 have none.
    '-nostdin', '-v', 'error', ...(hardware === 'videotoolbox' && plan.videoCodec === 'av1' ? [] : hw?.input() ?? []),
    ...(from > 0 ? ['-ss', (at + (copy ? 0.002 : 0)).toFixed(3)] : []),
    // Never past the length the playlist was made for (a recording still growing when it was scanned): it would all land in the last segment.
    ...(copy ? [] : ['-t', (segments.durationSec - at).toFixed(3)]), '-copyts', '-start_at_zero', '-protocol_whitelist', 'file', '-i', t.path,
    // Subtitles drawn in are read from the file a second time, from a little earlier: one that came on screen before
    // this run's first frame is then still there, as it would be in a run from the start.
    ...(burn != null ? [...(at > 0 ? ['-ss', Math.max(0, at - BURN_LEAD_SEC).toFixed(3)] : []), '-copyts', '-start_at_zero', '-protocol_whitelist', 'file', '-i', t.path] : []),
    '-map', burn != null ? '[out]' : `0:${plan.videoStreamIndex}`, ...(plan.audioStreamIndex != null ? ['-map', `0:${plan.audioStreamIndex}`] : []),
    '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    ...video, ...audio,
    '-avoid_negative_ts', 'disabled', '-max_muxing_queue_size', '2048',
    '-f', 'hls', '-hls_time', copy ? '0.001' : String(SEGMENT_SEC), '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_segment_type', 'fmp4', '-hls_segment_options', 'movflags=+frag_discont', '-hls_flags', 'temp_file',
    '-hls_fmp4_init_filename', `init.${run}.mp4`, '-hls_segment_filename', join(t.dir, '%d.m4s'), '-start_number', String(segments.first[from]),
    join(t.dir, `run.${run}.m3u8`),
  ];
}

type Transcode = {
  id: string; userId: string | null; file: PlayableFile; path: string; plan: TranscodePlan; segments: Segments; dir: string;
  /** What it plays at, for a bitrate limit that starts to apply after it was made (the person went out). */
  kbps: number | null;
  /** How it is converted and why, for the playback session that plays it. */
  decision: PlaybackDecision['decision']; reasons: string[];
  /** The playback session playing it, once one has started, and segments sent before then. */
  sessionId: string | null; served: Set<number>;
  proc: ChildProcess | null; stopped: boolean; run: number;
  /** Whether ffmpeg is paused when far ahead of the player, and how many segments are kept behind it: as set when its latest run started. */
  throttle: boolean; keepBehind: number;
  /** How its picture is made, fixed by its first run: every later run has to match the first one's init segment. */
  picture?: { preset: Preset; tonemap: boolean };
  /** The hardware encoder its picture is made with; null is software, undefined not chosen yet. */
  hardware: HardwareId | null | undefined;
  /** Between a hardware encoder failing and the software run that takes over. */
  restarting: boolean;
  /** The hardware encoder that failed on this stream, until software shows the file was not the reason. */
  blame: { id: HardwareId; why: string } | null;
  /** The segment the current run started at, and the next one it has not finished. */
  runFrom: number; next: number;
  /** The init segment of the latest run that has made a segment. */
  init: string | null;
  /** The segment the player asked for last, and when anything was last asked for. */
  want: number; usedAt: number;
  error: string | null;
};

/**
 * Percent of one processor core each process is using, as `ps` reports it (100 is one whole core).
 * ponytail: `ps` only, so nothing on Windows or in an image without it; the dashboard then shows no figure. Linux's
 * `ps` averages over the process's life, not the last moment; sample /proc twice if a live figure is needed.
 */
export const cpuOf = (pids: number[]) => new Promise<Map<number, number>>((done) => {
  if (!pids.length || process.platform === 'win32') return done(new Map());
  execFile('ps', ['-o', 'pid=,%cpu=', '-p', pids.join(',')], { timeout: 2000 }, (_err, out) => done(new Map(
    String(out ?? '').split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite)) as [number, number][],
  )));
});

export type TranscoderOptions = {
  /** Folder for segments. Each server process keeps its own subfolder; those of processes that are gone are removed. */
  root?: string;
  /** Most ffmpeg processes at once. */
  maxConcurrent?: () => number | Promise<number>;
  /** The rest of the settings, read as each run starts. What is left out has its default. */
  tuning?: () => Partial<Tuning> | Promise<Partial<Tuning>>;
  /** The hardware encoder to use for a re-encoded picture (null: software), and where a failure of one is noted. */
  hardware?: { pick: () => Promise<HardwareId | null>; fail: (id: HardwareId, why: string) => void };
  now?: () => number;
};

/** Counts of segments below are of copied ones; a re-encoded picture's are shorter, so as many more of them. */
const times = (t: { plan: TranscodePlan }) => (t.plan.video === 'copy' ? 1 : COPY_SEC / SEGMENT_SEC);
/** Segments made ahead of the player before ffmpeg is paused, and how close the player gets before it goes on. */
const AHEAD_PAUSE = 20, AHEAD_RESUME = 10;
/** A segment this far past what the run is making is waited for; further on, the run restarts there, which is sooner. Of either kind. */
const WAIT_AHEAD = 3;
/** How a stream is made, beyond which encoder: Settings, Transcoder. */
export type Tuning = { tonemap: boolean; preset: Preset; throttle: boolean; keepBehindSec: number };
const TUNING: Tuning = { tonemap: true, preset: 'veryfast', throttle: true, keepBehindSec: 60 };
/** Streams one person may have at once; starting another ends their least recently used. */
const MAX_PER_PERSON = 3; // and never every slot the server has: see create()
/** Segments a stream gives out before a playback session has to be playing it (a player fills its buffer before the viewer presses play). */
const FREE_SEGMENTS = 12;
const IDLE_KILL_MS = 45_000, IDLE_REMOVE_MS = 15 * 60_000, SEGMENT_TIMEOUT_MS = 60_000;

/** Where converted video goes: the folder named in MUSE_TRANSCODE_DIR, else the default, else the private folder used in its place (below). */
export const transcodeRoot = () => process.env.MUSE_TRANSCODE_DIR?.trim() || inPlaceOfDefault || join(tmpdir(), 'muse-transcode');
let inPlaceOfDefault: string | undefined;
const oursAlone = (path: string) => {
  try {
    const s = lstatSync(path);
    return s.isDirectory() && (typeof process.getuid !== 'function' || s.uid === process.getuid());
  } catch { return false; }
};

/** Whether no process has this id any more. One that belongs to someone else (EPERM) is still there. */
const gone = (pid: number) => {
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'EPERM'; }
};

/**
 * Ends each ffmpeg a crashed server left behind. One that was paused at the time would otherwise stay until the
 * machine restarts, and only SIGKILL ends a paused process. It is ours only when all of this holds: this user runs it,
 * it is ffmpeg, it writes the playlist of a stream in this very folder, the server the stream's folder is named after
 * is gone, and it has no parent left (the system's first process took it over, or the user's systemd). That last one
 * spares a server in a container, whose process ids mean nothing here but whose ffmpeg still has its parent.
 * ponytail: `ps` only, so nothing on Windows or in an image without it, as for cpuOf.
 */
function endOrphans(root: string) {
  if (process.platform === 'win32' || !isAbsolute(root)) return; // a relative folder does not say whose it is
  type Row = { pid: number; ppid: number; uid: number; args: string };
  const ps = (...which: string[]) => {
    try {
      return execFileSync('ps', [...which, '-ww', '-o', 'pid=,ppid=,uid=,args='], { encoding: 'utf8', timeout: 2000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n').flatMap((line): Row[] => {
          const m = /^ *(\d+) +(\d+) +(\d+) ([^]*)$/.exec(line);
          return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), args: m[4]!.trim() }] : [];
        });
    } catch { return []; }
  };
  const list = ps('-ax');
  const adopters = new Set([1, ...list.filter((p) => /^(\S*\/)?systemd --user\b/.test(p.args)).map((p) => p.pid)]);
  const folder = ` ${join(root, '/')}`;
  const orphan = (p: Row) => {
    if (p.uid !== process.getuid!() || p.ppid === process.pid || !adopters.has(p.ppid)) return false;
    if (!p.args.startsWith(`${resolveBin('ffmpeg')} `) && !/^(\S*\/)?ffmpeg /.test(p.args)) return false;
    // The playlist is the last thing on the command line (ffmpegArgs).
    const at = p.args.lastIndexOf(folder);
    const server = at < 0 ? null : /^(\d+)\.\d+\/[0-9a-f-]{36}\/run\.\d+\.m3u8$/.exec(p.args.slice(at + folder.length));
    return !!server && (Number(server[1]) === process.pid || gone(Number(server[1])));
  };
  for (const p of list.filter(orphan)) {
    // Asked again about that one process alone: whatever somebody put on a command line to look like a second row of
    // the list, it says nothing about the process they want ended.
    const [now] = ps('-p', String(p.pid));
    if (now?.pid !== p.pid || !orphan(now)) continue;
    try { process.kill(p.pid, 'SIGKILL'); } catch { /* it ended by itself */ }
  }
}

let instances = 0;
const swept = new Set<string>();

export function createTranscoder(opts: TranscoderOptions = {}) {
  const now = opts.now ?? Date.now;
  let root = opts.root ?? transcodeRoot();
  // Folders are named <process id>.<n>. Left behind by a server that crashed: those of processes that no longer exist,
  // and those under this process's id from before it started. An ffmpeg that outlived such a server is ended first; one
  // that cannot be told for certain to be ours fails on its next write, once its folder is gone, and exits.
  // The folder holds what people are watching, and only folders with our own kind of name are ever removed from it.
  // One the admin named (MUSE_TRANSCODE_DIR) is theirs to arrange: it may be a link or a share with its own owner.
  // The default sits in the shared temporary folder, where anyone can leave something under that name first, so it
  // must be a real folder of ours alone (0700); when it is not, a fresh private one is used instead and the server
  // carries on.
  const named = opts.root === undefined && !!process.env.MUSE_TRANSCODE_DIR?.trim();
  // Something else in the place of the default (a file, a dangling link) is found below; a folder the admin named must work.
  try { mkdirSync(root, { recursive: true, mode: 0o700 }); } catch (e) { if (named) throw e; }
  // Folders a crashed server may have been using besides this one: none when the admin named the folder.
  let others: string[] = [];
  if (named) {
    try { chmodSync(root, 0o700); } catch { /* a share that keeps its own permissions */ }
  } else {
    // The private folders made at earlier starts, and the default: whichever of them are real folders of ours alone.
    others = [...readdirSync(tmpdir()).filter((n) => /^muse-transcode-[A-Za-z0-9]{6}$/.test(n)).map((n) => join(tmpdir(), n)), join(tmpdir(), 'muse-transcode')].filter(oursAlone);
    try {
      if (!oursAlone(root)) throw new Error('not ours');
      if (process.platform !== 'win32') chmodSync(root, 0o700);
    } catch {
      const was = root;
      // One made at an earlier start is used again, rather than a new one at every start.
      const usable = (p: string) => { try { chmodSync(p, 0o700); return true; } catch { return false; } }; // it may be gone by now
      root = others.find((p) => p !== join(tmpdir(), 'muse-transcode') && usable(p)) ?? mkdtempSync(join(tmpdir(), 'muse-transcode-'));
      if (opts.root === undefined) inPlaceOfDefault = root; // the settings page and the health check look where the video is
      recordLog('warn', 'transcode', `The converting folder ${was} is a link, belongs to someone else or cannot be made private. Using ${root} instead; set MUSE_TRANSCODE_DIR to a folder of Muse's own.`);
    }
  }
  // Every one of them is cleared, not only the one in use: the server that crashed may have been using another.
  for (const dir of new Set([root, ...others])) {
    if (swept.has(dir)) continue;
    endOrphans(dir);
    // Gone since it was listed, not readable, or not removable: clearing up is never a reason not to start.
    const clear = (path: string, what: () => void) => {
      try { what(); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') recordLog('warn', 'transcode', `Could not clear ${path}, left by an earlier start: ${(e as Error).message}`);
      }
    };
    clear(dir, () => {
      for (const name of readdirSync(dir)) {
        if (!/^\d+(\.\d+)?$/.test(name)) continue;
        const pid = Number(name.split('.')[0]);
        if (pid === process.pid || gone(pid)) clear(join(dir, name), () => rmSync(join(dir, name), { recursive: true, force: true }));
      }
    });
    swept.add(dir);
  }
  const mine = join(root, `${process.pid}.${instances++}`);
  mkdirSync(mine, { recursive: true, mode: 0o700 });

  const all = new Map<string, Transcode>();
  const file = (t: Transcode, n: number) => join(t.dir, `${n}.m4s`);
  /** ffmpeg's files that make up segment `i`. */
  const filesOf = (t: Transcode, i: number) => {
    const end = t.segments.first[i + 1] ?? t.segments.files;
    return Array.from({ length: end - t.segments.first[i]! }, (_, k) => file(t, t.segments.first[i]! + k));
  };
  const made = (t: Transcode, i: number) => filesOf(t, i).every((f) => existsSync(f));
  // ponytail: Windows cannot pause a process, so there ffmpeg runs on to the end of the file; segments behind the player are still cleared.
  const canPause = process.platform !== 'win32';
  const signal = (t: Transcode, s: NodeJS.Signals) => { try { t.proc?.kill(s); } catch { /* already gone */ } };
  const halt = (t: Transcode) => { t.proc?.kill('SIGKILL'); t.proc = null; t.stopped = false; };

  /** `takeover`: only if run number `takeover` is still the latest and nothing runs (a seek that got in first wins). */
  async function start(t: Transcode, from: number, takeover?: number): Promise<'started' | 'busy'> {
    if (t.hardware === undefined) t.hardware = t.plan.video === 'h264' ? await opts.hardware?.pick().catch(() => null) ?? null : null;
    const max = Math.max(1, await (opts.maxConcurrent?.() ?? 3));
    const tuning = { ...TUNING, ...(await opts.tuning?.()) };
    t.picture ??= { preset: tuning.preset, tonemap: tuning.tonemap && t.plan.tonemap && t.plan.video === 'h264' && await canTonemap() };
    // From here to the spawn nothing waits, so two starts cannot both take the last place.
    if (!all.has(t.id)) return 'busy'; // removed while the limit was read
    if (takeover !== undefined && (t.run !== takeover || t.proc)) return 'started';
    halt(t);
    if ([...all.values()].filter((x) => x.proc).length >= max) return 'busy';
    // Segments of an earlier run go: what is on disk is then exactly what this run has made, and a re-encoded
    // picture never mixes runs (their cuts can differ by a frame when the frame rate is not a whole number).
    for (const name of readdirSync(t.dir)) if (name.endsWith('.m4s') || name.endsWith('.tmp')) rmSync(join(t.dir, name), { force: true });
    const run = ++t.run;
    t.throttle = tuning.throttle;
    t.keepBehind = Math.ceil(tuning.keepBehindSec / COPY_SEC) * times(t);
    t.runFrom = t.next = from;
    t.error = null;
    const hardware = t.hardware;
    const proc = spawn(resolveBin('ffmpeg'), ffmpegArgs(t, from, run, hardware, t.picture.tonemap, t.picture.preset), { stdio: ['ignore', 'ignore', 'pipe'] });
    t.proc = proc;
    let stderr = '';
    proc.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
    const ended = (why: string | null) => {
      if (t.proc !== proc) return; // a later run took over
      t.proc = null;
      t.stopped = false;
      if (!why) return;
      // A hardware encoder that gave up (a driver, a full GPU, no encoding session left). Software takes over.
      if (hardware && all.has(t.id)) {
        advance(t);
        // After it has made part of the stream, software cannot carry on in place: its segments do not play
        // against the hardware encoder's init segment, which the player already holds. The stream ends, and the
        // player starts another where it was. That one tries the encoder again and lands in the case below.
        if (t.init) return void api.remove(t.id);
        // Before it made anything: the same stream starts again in software, and the request waiting for its first
        // segment is answered by that run. The encoder is struck off once software has made a segment, so a file
        // that nothing can read does not count against it.
        t.hardware = null;
        t.blame = { id: hardware, why };
        t.restarting = true;
        // ponytail: another stream can take this one's place while it restarts; then this one fails and the player asks again.
        void start(t, t.runFrom, run).then((r) => { if (r === 'busy') t.error = why; }, (e: Error) => { if (t.run === run) t.error = e.message; }).finally(() => { t.restarting = false; });
        return;
      }
      t.error = why;
    };
    proc.on('error', (e) => ended(e.message));
    proc.on('close', (code) => ended(code === 0 ? null : stderr.trim() || `ffmpeg stopped with code ${code}`));
    return 'started';
  }

  /** How far the current run has got, and the init segment once a run has made one. Every run's init is the same, so the first is kept. */
  function advance(t: Transcode) {
    while (t.next < t.segments.starts.length && made(t, t.next)) t.next++;
    const init = join(t.dir, `init.${t.run}.mp4`);
    if (!t.init && t.next > t.runFrom && wholeInit(init)) t.init = init;
    if (t.blame && t.next > t.runFrom) { opts.hardware?.fail(t.blame.id, t.blame.why); t.blame = null; }
  }

  /**
   * Waits until `ready` answers, starting ffmpeg at segment `at()` when the current run will not get there soon. A
   * request starts ffmpeg once at most: if that run ends, or another request moves it elsewhere, this one gives up
   * (the player asks again), so two requests can never keep restarting each other.
   */
  async function waitFor<T>(t: Transcode, at: () => number, ready: () => T | null, alive: () => boolean): Promise<T | 'busy' | 'failed' | 'gone'> {
    const deadline = now() + SEGMENT_TIMEOUT_MS;
    let started = false;
    for (;;) {
      if (!all.has(t.id)) return 'gone';
      advance(t);
      const got = ready();
      if (got) return got;
      if (!alive() || now() > deadline) return 'failed';
      const i = at();
      // Being made, or about to be. A segment behind the run that is no longer kept needs a new run.
      const coming = (t.proc || t.restarting) && i >= t.next && i <= t.next + WAIT_AHEAD;
      if (!coming) {
        if (started) return 'failed';
        if (await start(t, i) === 'busy') return 'busy';
        started = true;
      } else if (t.stopped) { signal(t, 'SIGCONT'); t.stopped = false; }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  const touch = (t: Transcode, i?: number) => { t.usedAt = now(); if (i != null) t.want = i; };

  const api = {
    root: mine,
    get: (id: string) => all.get(id),
    /** Ties a stream to the playback session playing it. A session plays one stream: the one it had before ends. */
    async attach(t: Transcode, sessionId: string) {
      t.sessionId = sessionId;
      for (const other of [...all.values()]) if (other !== t && other.sessionId === sessionId) await api.remove(other.id);
    },
    count: () => all.size,
    running: () => [...all.values()].filter((t) => t.proc).length,
    /** What is being converted now, for the admin's dashboard. `pid` is for reading how much processor it uses. */
    list: () => [...all.values()].map((t) => (advance(t), {
      id: t.id, userId: t.userId, fileId: t.file.id, workId: t.file.workId, sessionId: t.sessionId, decision: t.decision, reasons: t.reasons,
      video: t.plan.video, audio: t.plan.audio, height: t.plan.height, kbps: t.kbps, tonemap: t.plan.video !== 'copy' && t.plan.tonemap,
      hardware: t.hardware ?? null,
      // 'ahead' is ffmpeg paused because it is far enough in front of the viewer; 'idle' has no ffmpeg (it finished, or nobody is watching).
      state: t.error ? 'failed' as const : !t.proc ? 'idle' as const : t.stopped ? 'ahead' as const : 'converting' as const,
      madeSec: t.segments.starts[t.next] ?? t.segments.durationSec, durationSec: t.segments.durationSec, pid: t.proc?.pid ?? null,
    })),

    /** Makes a transcode and starts ffmpeg at the segment that holds `startSec`. 'busy' when as many are running as allowed. */
    async create(input: { userId: string | null; file: PlayableFile; plan: TranscodePlan; segments: Segments; startSec?: number; kbps?: number | null; decision?: PlaybackDecision['decision']; reasons?: string[] }): Promise<Transcode | 'busy'> {
      // Read before counting: nothing may wait between counting this person's streams and adding the new one, or
      // several asked for together would each see none.
      const slots = Math.max(1, await (opts.maxConcurrent?.() ?? 3));
      // One person never holds every slot: with three slots (the default) that is two streams each, so someone else
      // can always start one. Their oldest stream ends to make room for the new one.
      // (A server with a single slot has nothing to share out: there the slot itself is the limit.)
      const perPerson = slots > 1 ? Math.min(MAX_PER_PERSON, slots - 1) : MAX_PER_PERSON;
      // Counted again after each one ends, because ending one waits and another of theirs may have started meanwhile.
      for (;;) {
        const theirs = [...all.values()].filter((x) => x.userId === input.userId).sort((a, b) => a.usedAt - b.usedAt);
        if (theirs.length < perPerson) break;
        await api.remove(theirs[0]!.id);
      }
      const id = randomUUID();
      const t: Transcode = {
        id, userId: input.userId, file: input.file, path: input.file.path, plan: input.plan, segments: input.segments, dir: join(mine, id),
        kbps: input.kbps ?? null, decision: input.decision ?? 'transcode', reasons: input.reasons ?? [], sessionId: null, served: new Set(), proc: null, stopped: false, throttle: TUNING.throttle, keepBehind: 0, hardware: undefined, restarting: false, blame: null, run: 0, runFrom: 0, next: 0, init: null, want: 0, usedAt: now(), error: null,
      };
      const at = Math.max(0, input.segments.starts.findLastIndex((s) => s <= (input.startSec ?? 0)));
      t.want = at;
      mkdirSync(t.dir, { recursive: true });
      all.set(id, t);
      if (await start(t, at) === 'busy') { await api.remove(id); return 'busy'; }
      return t;
    },

    /** The files of segment `i`, once they are whole. `alive` turns false when the player stops waiting. */
    segment: (t: Transcode, i: number, alive = () => true) => { touch(t, i); return waitFor(t, () => i, () => (made(t, i) ? filesOf(t, i) : null), alive); },
    init: (t: Transcode, alive = () => true) => { touch(t); return waitFor(t, () => t.want, () => t.init, alive); },

    /** The session a stream was playing for is over: its stream stops now, not when it has sat idle long enough. */
    async endSession(sessionId: string) {
      for (const t of [...all.values()]) if (t.sessionId === sessionId) await api.remove(t.id);
    },
    async remove(id: string) {
      const t = all.get(id);
      if (!t) return false;
      all.delete(id);
      halt(t);
      await rm(t.dir, { recursive: true, force: true }).catch(() => undefined);
      return true;
    },

    /** Housekeeping, once a second: stop what nobody is watching, pause ffmpeg when it is far ahead, clear segments behind the player. */
    async tick() {
      for (const t of [...all.values()]) {
        const idle = now() - t.usedAt;
        if (idle > IDLE_REMOVE_MS) { await api.remove(t.id); continue; }
        // Behind the player first: ffmpeg may have finished the film (or been stopped) with all of it still on disk.
        for (let n = t.segments.first[Math.max(0, t.want - t.keepBehind)]! - 1; n >= 0 && existsSync(file(t, n)); n--) rmSync(file(t, n), { force: true });
        if (!t.proc) continue;
        if (idle > IDLE_KILL_MS) { halt(t); continue; }
        advance(t);
        const ahead = t.next - t.want;
        if (canPause && t.throttle && !t.stopped && ahead > AHEAD_PAUSE * times(t)) { signal(t, 'SIGSTOP'); t.stopped = true; }
        else if (t.stopped && ahead < AHEAD_RESUME * times(t)) { signal(t, 'SIGCONT'); t.stopped = false; }
      }
    },

    async close() {
      clearInterval(timer);
      process.off('exit', killAll);
      killAll();
      all.clear();
      await rm(mine, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  const killAll = () => { for (const t of all.values()) t.proc?.kill('SIGKILL'); };
  process.on('exit', killAll); // no ffmpeg outlives the server
  const timer = setInterval(() => void api.tick().catch(() => undefined), 1000);
  timer.unref();
  return api;
}

export type Transcoder = ReturnType<typeof createTranscoder>;

const uuid = { type: 'string', format: 'uuid' } as const;
const BUSY = { error: 'This server is already converting as many streams as it can. Try again in a moment.', code: 'transcode-busy' };

type TranscoderConfig = { maxConcurrent: number; hardware: HardwareChoice } & Tuning;
const HARDWARE_CHOICES: HardwareChoice[] = ['auto', 'off', 'videotoolbox', 'nvenc', 'qsv', 'vaapi'];
/** The transcoder's settings, with a stored value that is not one of the choices read as the default. */
export async function getTranscoderConfig(db: pg.Pool): Promise<TranscoderConfig> {
  const saved = (await getSetting<Partial<TranscoderConfig>>(db, 'transcoder')) ?? {};
  return {
    maxConcurrent: Number.isInteger(saved.maxConcurrent) && saved.maxConcurrent! >= 1 ? saved.maxConcurrent! : 3,
    hardware: HARDWARE_CHOICES.includes(saved.hardware!) ? saved.hardware! : 'auto',
    tonemap: typeof saved.tonemap === 'boolean' ? saved.tonemap : TUNING.tonemap,
    preset: PRESETS.includes(saved.preset!) ? saved.preset! : TUNING.preset,
    throttle: typeof saved.throttle === 'boolean' ? saved.throttle : TUNING.throttle,
    keepBehindSec: Number.isInteger(saved.keepBehindSec) && saved.keepBehindSec! >= 30 ? saved.keepBehindSec! : TUNING.keepBehindSec,
  };
}

export function transcodeRoutes(app: FastifyInstance, { db, hardware = createHardware() }: { db: pg.Pool; hardware?: HardwareState }) {
  const transcoder = createTranscoder({
    maxConcurrent: async () => (await getTranscoderConfig(db)).maxConcurrent,
    tuning: () => getTranscoderConfig(db),
    // Detection that is still running (or stuck in a driver) does not hold a stream up: that one is made in software.
    hardware: { pick: async () => Promise.race([hardware.pick((await getTranscoderConfig(db)).hardware), new Promise<null>((r) => setTimeout(() => r(null), 3000).unref())]), fail: (id, why) => hardware.fail(id, why) },
  });
  app.addHook('onClose', () => transcoder.close());
  // Hardware is detected when the server starts listening, so the first stream does not wait for it.
  app.addHook('onListen', async () => { void hardware.list(); });

  // The transcoder's settings and what hardware this machine has. Admin only: the writes through the auth guard, the read here.
  const settings = async () => {
    const config = await getTranscoderConfig(db);
    // What the temporary folder holds now: every stream's segments (and those of other Muse servers sharing the folder).
    const root = transcodeRoot();
    const sizes = await Promise.all((await readdir(root, { recursive: true }).catch(() => [])).map((f) => stat(join(root, f)).then((s) => (s.isFile() ? s.size : 0), () => 0)));
    return {
      ...config, encoders: await hardware.list(), using: await hardware.pick(config.hardware),
      canTonemap: await canTonemap(), tempDir: root, tempBytes: sizes.reduce((a, b) => a + b, 0),
    };
  };
  app.get('/api/settings/transcoder', async (req, reply) => (can(req.user, 'admin') ? settings() : reply.code(403).send({ error: 'Only an admin can see these settings' })));
  app.put<{ Body: Partial<TranscoderConfig> }>('/api/settings/transcoder', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      maxConcurrent: { type: 'integer', minimum: 1, maximum: 32 }, hardware: { enum: HARDWARE_CHOICES },
      tonemap: { type: 'boolean' }, preset: { enum: PRESETS }, throttle: { type: 'boolean' }, keepBehindSec: { type: 'integer', minimum: 30, maximum: 3600 },
    } } },
  }, async (req) => {
    await db.query(`insert into setting (key, value) values ('transcoder', $1) on conflict (key) do update set value = case when jsonb_typeof(setting.value) = 'object' then setting.value || excluded.value else excluded.value end`, [JSON.stringify(req.body ?? {})]);
    return settings();
  });
  /** Tries every encoder again: after a driver update, a new GPU, or an encoder that failed while converting. */
  app.post('/api/settings/transcoder/detect', async () => { await hardware.refresh(); return settings(); });
  /**
   * A short real encode with the encoder a stream would get now, so an admin can see that hardware acceleration works
   * without reading logs. A hardware encoder that fails it is struck off, as it would be on a stream, and software is tried.
   */
  let testing: Promise<object> | null = null;
  const selfTest = async () => {
    const config = await getTranscoderConfig(db);
    const id = await hardware.pick(config.hardware);
    const soft = software(4000, config.preset);
    const first = await testEncode(id, soft);
    const fellBack = id && first.error ? { id, name: HARDWARE[id].name, error: first.error } : null;
    const ran = fellBack ? await testEncode(null, soft) : first;
    // Only when software then manages it: otherwise the fault is not shown to be the encoder's.
    if (fellBack && !ran.error) hardware.fail(fellBack.id, fellBack.error);
    return { ok: !ran.error, encoder: fellBack ? null : id, name: !fellBack && id ? HARDWARE[id].name : 'Software (libx264)', fps: ran.fps, error: ran.error, fellBack };
  };
  // One at a time: a second request while a test runs gets that test's answer.
  app.post('/api/settings/transcoder/test', () => (testing ??= selfTest().finally(() => { testing = null; })));

  /**
   * Start converting a file for this client. The server decides how (playback-decision.ts): streams the client can
   * play are copied, the rest re-encoded. Answers with the playlist to play.
   */
  app.post<{ Body: { fileId: string; profile: CapabilityProfile; audioStreamIndex?: number | null; burnSubtitleStreamIndex?: number | null; maxKbps?: number | null; startMs?: number } }>('/api/video/transcodes', {
    schema: { body: { type: 'object', required: ['fileId', 'profile'], additionalProperties: false, properties: {
      fileId: uuid, profile: profileSchema, audioStreamIndex: { type: ['integer', 'null'], minimum: 0, maximum: 9999 },
      burnSubtitleStreamIndex: { type: ['integer', 'null'], minimum: 0, maximum: 9999 },
      maxKbps: { type: ['integer', 'null'], minimum: 200, maximum: 1_000_000 }, startMs: { type: 'integer', minimum: 0 },
    } } },
  }, async (req, reply) => {
    const found = await streamsFor(db, req.user, req.body.fileId);
    if (!found) return reply.code(404).send({ error: 'File not found' });
    const { file, streams } = found;
    const policy = policyOf(req.user);
    if (!policy.transcode) return reply.code(403).send({ error: 'This needs converting to play on this device, and converting is turned off for your account.', code: 'playback-policy' });
    const wanted = req.body.audioStreamIndex;
    if (wanted != null && !streams.some((x) => x.kind === 'audio' && x.idx === wanted)) return reply.code(400).send({ error: 'This file has no audio track with that index' });
    const burnSubtitleStreamIndex = req.body.burnSubtitleStreamIndex;
    if (burnSubtitleStreamIndex != null && !streams.some((x) => x.kind === 'subtitle' && x.idx === burnSubtitleStreamIndex && isImageSubtitle(x.codec))) return reply.code(400).send({ error: 'This file has no image subtitle track with that index' });
    if (!file.durationMs) return reply.code(409).send({ error: 'Muse has not been able to read this file yet, so it cannot convert it.' });
    const kbps = fileKbps(file);
    const remote = isRemote(req);
    // The decision every client gets (playback-decision.ts), under the person's rules, held to the quality they asked
    // for when that is lower than any limit on their account.
    const decide = (canCopyVideo: boolean) => {
      const d = applyPolicy(decidePlayback(file, streams, req.body.profile, { audioStreamIndex: wanted, canCopyVideo, burnSubtitleStreamIndex }), policy, { remote, kbps });
      const chosen = req.body.maxKbps;
      return chosen != null && !(remote && policy.maxRemoteBitrateKbps != null && policy.maxRemoteBitrateKbps <= chosen) ? capToQuality(d, chosen, kbps) : d;
    };
    let decision = decide(true);
    const video = streams.find((s) => s.idx === decision.videoStreamIndex);
    if (!video || !decision.convert) return reply.code(409).send({ error: decision.reasons.find((r) => r.code === 'client' || r.code === 'dolby-vision')?.message ?? 'This file has no picture Muse can read.' });
    if (!existsSync(file.path)) return reply.code(404).send({ error: 'The file is missing on disk' });
    // The keyframe index is only read (and, for a file not indexed yet, made) when the picture would be copied.
    const keyframes = decision.convert.video === 'copy' ? await keyframesOf(db, file) : null;
    if (decision.convert.video === 'copy' && !(keyframes?.streamIdx === video.idx && keyframes.ptsMs.length)) decision = decide(false);
    // Without an index the picture cannot be copied, and a client that plays no H.264 has nothing else Muse can make.
    if (!decision.convert) return reply.code(409).send({ error: decision.reasons.find((r) => r.code === 'client' || r.code === 'dolby-vision')?.message ?? 'Muse cannot convert this file for this device.' });
    const audio = streams.find((s) => s.idx === decision.audioStreamIndex);
    const plan: TranscodePlan = { ...decision.convert!, videoStreamIndex: video.idx, audioStreamIndex: audio?.idx ?? null, videoCodec: video.codec, audioCodec: audio?.codec ?? null, sourceWidth: video.width, sourceHeight: video.height };
    const durationSec = file.durationMs / 1000;
    const segments = plan.video === 'copy' ? keyframeSegments(keyframes!.ptsMs, durationSec) : evenSegments(durationSec);
    const t = await transcoder.create({
      userId: req.user?.id ?? null, file, plan, segments, startSec: (req.body.startMs ?? 0) / 1000,
      // (A stream made under a limit is as low as Muse goes: it is not then ended for being over that limit.)
      kbps: plan.videoKbps ? Math.min(plan.videoKbps + AUDIO_KBPS, (remote ? policy.maxRemoteBitrateKbps : null) ?? Infinity) : kbps,
      // A file that would direct play, converted because the client asked (another audio track, say).
      decision: conversionKind(decision.convert!), reasons: decision.reasons.map((r) => r.code),
    });
    if (t === 'busy') return reply.code(503).send(BUSY);
    return reply.code(201).send({
      id: t.id, playlist: `/api/video/transcodes/${t.id}/index.m3u8`, fileId: file.id, durationMs: file.durationMs,
      decision: t.decision, reasons: decision.reasons,
      video: plan.video, audio: plan.audio, height: plan.height, videoKbps: plan.videoKbps, audioStreamIndex: plan.audioStreamIndex,
      burnSubtitleStreamIndex: plan.video === 'h264' ? plan.burnSubtitleStreamIndex : null,
    });
  });

  /** A transcode of the caller's (or of the person a cast ticket stands for), while they may still play its file. */
  const own = async (req: FastifyRequest, id: string, user: User | undefined = req.user) => {
    const t = transcoder.get(id);
    if (!t || t.userId !== (user?.id ?? null)) return undefined;
    const policy = policyOf(user);
    // A stream made at home at the file's own bitrate does not follow the person out past their limit away from home.
    const over = isRemote(req) && policy.maxRemoteBitrateKbps != null && (t.kbps == null || t.kbps > policy.maxRemoteBitrateKbps);
    // Tied to a playback session, it ends with it: stopped by the viewer, by an admin, by a rule, or gone quiet.
    const session = t.sessionId;
    // (Read again after the query: a new session may have taken the stream over while it ran.)
    const ended = session != null && !(await db.query(`select 1 from playback_session where id = $1 and stopped_at is null`, [session])).rowCount && t.sessionId === session;
    if (policy.transcode && !over && !ended && await playableFile(db, user, t.file.id)) return t;
    await transcoder.remove(id); // their access or rules changed while it played
    return undefined;
  };

  /** The playlist (index.m3u8), the init segment (init.mp4) and the segments (0.m4s, 1.m4s, …) of a transcode. */
  app.get<{ Params: { id: string; name: string } }>('/api/video/transcodes/:id/:name', {
    schema: { params: { type: 'object', properties: { id: uuid, name: { type: 'string', pattern: '^(index\\.m3u8|init\\.mp4|\\d{1,7}\\.m4s)$' } } } },
  }, async (req, reply) => serve(req, reply, await own(req, req.params.id), req.params.name, Boolean(req.user), req.user));

  /** The same, for a cast device: by the ticket in its link, and only the stream of the file the ticket is for. */
  app.get<{ Params: { ticket: string; id: string; name: string } }>('/api/video/cast/:ticket/:id/:name', {
    schema: { params: { type: 'object', properties: { id: uuid, name: { type: 'string', pattern: '^(index\\.m3u8|init\\.mp4|\\d{1,7}\\.m4s)$' } } } },
  }, async (req, reply) => {
    castHeaders(reply);
    const cast = await castViewer(db, req.params.ticket);
    if (!cast) return reply.code(403).send({ error: 'This link is not valid or has ended' });
    // The rules every play route is held to by the sign-in guard, which this route (no sign-in) goes round.
    const why = playbackRefusal(req, cast.viewer, { kind: 'play' });
    if (why) return reply.code(403).send({ error: why, code: 'playback-policy' });
    const t = await own(req, req.params.id, cast.viewer);
    return serve(req, reply, t?.file.id === cast.file.id ? t : undefined, req.params.name, true);
  });

  const serve = async (req: FastifyRequest, reply: FastifyReply, t: Awaited<ReturnType<typeof own>>, name: string, signedIn: boolean, viewer?: User) => {
    if (!t) return reply.code(404).send({ error: 'This stream has ended. Start it again.', code: 'transcode-gone' });
    reply.header('x-content-type-options', 'nosniff');
    if (name === 'index.m3u8') return reply.header('cache-control', 'private, no-store').type('application/vnd.apple.mpegurl').send(playlist(t.segments));
    const i = name === 'init.mp4' ? null : Number.parseInt(name, 10);
    if (i != null && i >= t.segments.starts.length) return reply.code(404).send({ error: 'No such segment' });
    // The limit on streams at once is counted in playback sessions, so a stream cannot go far without one.
    if (i != null && signedIn && !t.sessionId && !t.served.has(i) && t.served.size >= FREE_SEGMENTS * times(t)) {
      return reply.code(409).send({ error: 'Start a playback session for this stream to keep playing it.', code: 'no-session' });
    }
    // For a person with a limit on streams at once, the time without a session is counted for the title, not for
    // each stream of it: one stream after another, a few parts each, would otherwise never need a session.
    if (i != null && viewer && !t.sessionId && !t.served.has(i)) {
      const why = await uncountedStreamRefusal(db, viewer, t.file);
      if (why) return reply.code(409).send(why);
    }
    let open = true;
    reply.raw.once('close', () => { open = false; });
    const got = i == null ? await transcoder.init(t, () => open) : await transcoder.segment(t, i, () => open);
    if (got === 'gone') return reply.code(404).send({ error: 'This stream has ended. Start it again.', code: 'transcode-gone' });
    if (got === 'busy') return reply.code(503).header('retry-after', '5').send(BUSY);
    if (got === 'failed') {
      if (t.error) req.log.warn({ transcode: t.id, file: t.file.id, ffmpeg: t.error }, 'transcode failed');
      return reply.code(t.error ? 500 : 503).send({ error: 'Muse could not convert this part of the file.', code: 'transcode-failed' });
    }
    const files = typeof got === 'string' ? [got] : got;
    if (i != null) t.served.add(i);
    let length = 0;
    try { for (const f of files) length += statSync(f).size; } catch { return reply.code(404).send({ error: 'This part is no longer kept. Ask for it again.' }); }
    const body = Readable.from((async function* () { for (const f of files) yield* createReadStream(f); })());
    return reply.header('cache-control', 'private, max-age=3600').header('content-length', length).type('video/mp4').send(body);
  };

  /** Stop converting and delete what was made. */
  /** Admin: every stream being converted now, with who and what, how, and how much processor its ffmpeg is using. */
  app.get('/api/video/transcodes', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see what is being converted' });
    const list = transcoder.list();
    if (!list.length) return [];
    const [{ rows: titles }, { rows: people }, cpu] = await Promise.all([
      db.query<{ id: string; title: string }>(`select id, title from work where id = any($1::uuid[])`, [list.map((t) => t.workId)]),
      db.query<{ id: string; username: string }>(`select id, username from app_user where id = any($1::uuid[])`, [list.map((t) => t.userId).filter(Boolean)]),
      cpuOf(list.flatMap((t) => (t.pid ? [t.pid] : []))),
    ]);
    return list.map(({ pid, ...t }) => ({
      ...t, title: titles.find((w) => w.id === t.workId)?.title ?? null, username: people.find((u) => u.id === t.userId)?.username ?? null,
      hardwareName: t.hardware ? HARDWARE[t.hardware]?.name ?? t.hardware : null, cpuPercent: pid && t.state === 'converting' ? cpu.get(pid) ?? null : null,
    }));
  });

  app.delete<{ Params: { id: string } }>('/api/video/transcodes/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req, reply) => {
    const t = transcoder.get(req.params.id);
    if (!t || t.userId !== (req.user?.id ?? null)) return reply.code(404).send({ error: 'Stream not found' });
    await transcoder.remove(t.id);
    return reply.code(204).send();
  });

  // `serve` is for a route of another kind that has made its own checks (a download kept on a device, downloads.ts).
  return Object.assign(transcoder, { serve });
}

/** The transcoder as the routes hand it on: with `serve`, which sends one part of a converted stream. */
export type TranscodeRoutes = ReturnType<typeof transcodeRoutes>;
