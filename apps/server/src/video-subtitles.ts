// Subtitles for Muse's own players: a file's embedded text tracks and the subtitle files next to it, each served as
// WebVTT (what a browser's <track> reads). SRT, ASS/SSA and MP4 text are converted by ffmpeg; styling in ASS is dropped.
// Image subtitles (PGS, VobSub) cannot be turned into text: they wait for the transcoder.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { resolveBin } from './bins.ts';
import { cacheDir } from './paths.ts';
import { playableFile, type PlayableFile } from './video.ts';

const SIDECAR_EXT = /\.(srt|ass|ssa|vtt)$/i;

export type SubtitleTrack = {
  /** `e<stream index>` for a track inside the file, `s<hash>` for a subtitle file next to it. */
  id: string;
  source: 'embedded' | 'file';
  language: string | null; title: string | null; codec: string | null;
  isDefault: boolean; isForced: boolean; isHearingImpaired: boolean;
  /** False for image subtitles: listed so a player can say they are there, but there is nothing to fetch yet. */
  isText: boolean;
  /** Where the WebVTT is, for text tracks. */
  url: string | null;
};

type Sidecar = { id: string; path: string; name: string };

/** Subtitle files that belong to a video: same folder, same name, then `.en.srt`, `.en.forced.srt`, `.srt`, … */
async function sidecars(videoPath: string): Promise<Sidecar[]> {
  const dir = dirname(videoPath);
  const stem = basename(videoPath, extname(videoPath));
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => SIDECAR_EXT.test(n) && n.startsWith(`${stem}.`)).sort();
  return names.map((name) => ({ id: `s${createHash('sha1').update(name).digest('hex').slice(0, 12)}`, path: join(dir, name), name }));
}

/** "Film.en.forced.srt" → language en, forced. */
function sidecarFacts(videoPath: string, name: string) {
  const parts = name.slice(basename(videoPath, extname(videoPath)).length + 1).toLowerCase().split('.').slice(0, -1);
  return {
    language: parts.find((p) => /^[a-z]{2,3}$/.test(p) && !['sdh', 'cc', 'hi'].includes(p)) ?? null,
    isForced: parts.includes('forced'),
    isHearingImpaired: parts.some((p) => ['sdh', 'cc', 'hi'].includes(p)),
  };
}

/** Every subtitle track a player can offer for a file. */
export async function subtitleTracks(db: pg.Pool, file: PlayableFile): Promise<SubtitleTrack[]> {
  const url = (id: string) => `/api/video/files/${file.id}/subtitles/${id}.vtt`;
  const { rows } = await db.query<{ idx: number; language: string | null; title: string | null; codec: string | null; isDefault: boolean; isForced: boolean; isHearingImpaired: boolean; isText: boolean | null }>(
    `select idx, language, title, codec, is_default as "isDefault", is_forced as "isForced", is_hearing_impaired as "isHearingImpaired", is_text as "isText"
       from file_stream where file_id = $1 and kind = 'subtitle' order by idx`, [file.id]);
  const embedded = rows.map((r): SubtitleTrack => ({ ...r, id: `e${r.idx}`, source: 'embedded', isText: r.isText === true, url: r.isText === true ? url(`e${r.idx}`) : null }));
  const files = (await sidecars(file.path)).map((s): SubtitleTrack => ({
    id: s.id, source: 'file', title: null, codec: extname(s.name).slice(1).toLowerCase(), isDefault: false, isText: true, url: url(s.id), ...sidecarFacts(file.path, s.name),
  }));
  return [...files, ...embedded];
}

const run = promisify(execFile);
const pending = new Map<string, Promise<string>>();

/**
 * The WebVTT for one track, converted once and kept in the cache folder; a file that changes on disk is converted
 * again (its size and time are part of the cache name). Reading a track out of a large film can take a while, so
 * people asking for the same one share the work.
 */
async function webvtt(source: string, streamIdx: number | null): Promise<string> {
  const st = await stat(source);
  const key = createHash('sha1').update(`${source}\0${streamIdx}\0${st.size}\0${st.mtimeMs}`).digest('hex');
  const out = join(cacheDir(), 'subtitles', `${key}.vtt`);
  const cached = await readFile(out, 'utf8').catch(() => null);
  if (cached !== null) return cached;
  let job = pending.get(key);
  if (!job) {
    job = (async () => {
      await mkdir(dirname(out), { recursive: true });
      const tmp = join(dirname(out), `.${randomUUID()}.vtt`);
      try {
        // -nostdin and no shell: the path is an argument, never a command.
        await run(resolveBin('ffmpeg'), ['-nostdin', '-v', 'error', '-y', '-i', source, '-map', streamIdx === null ? '0:s:0' : `0:${streamIdx}`, '-c:s', 'webvtt', '-f', 'webvtt', tmp],
          { timeout: 5 * 60_000, maxBuffer: 1024 * 1024 });
        await rename(tmp, out);
        return await readFile(out, 'utf8');
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
    })().finally(() => pending.delete(key));
    pending.set(key, job);
  }
  return job;
}

export function videoSubtitleRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const idParam = { type: 'string', format: 'uuid' } as const;

  /** The subtitle tracks of a file: the files next to it first, then the tracks inside it. */
  app.get<{ Params: { id: string } }>('/api/video/files/:id/subtitles', { schema: { params: { type: 'object', properties: { id: idParam } } } }, async (req, reply) => {
    const file = await playableFile(db, req.user, req.params.id);
    return file ? subtitleTracks(db, file) : reply.code(404).send({ error: 'File not found' });
  });

  /** One track as WebVTT. */
  app.get<{ Params: { id: string; track: string } }>('/api/video/files/:id/subtitles/:track', {
    schema: { params: { type: 'object', properties: { id: idParam, track: { type: 'string', pattern: '^(e\\d{1,4}|s[0-9a-f]{12})\\.vtt$' } } } },
  }, async (req, reply) => {
    const file = await playableFile(db, req.user, req.params.id);
    if (!file) return reply.code(404).send({ error: 'File not found' });
    const id = req.params.track.slice(0, -4);
    let source: string;
    let streamIdx: number | null = null;
    if (id.startsWith('e')) {
      streamIdx = Number(id.slice(1));
      const { rows: [s] } = await db.query<{ isText: boolean | null }>(`select is_text as "isText" from file_stream where file_id = $1 and idx = $2 and kind = 'subtitle'`, [file.id, streamIdx]);
      if (!s) return reply.code(404).send({ error: 'This file has no subtitle track with that number' });
      if (s.isText !== true) return reply.code(415).send({ error: 'These subtitles are pictures, not text. Muse cannot show them until it can transcode.' });
      source = file.path;
    } else {
      // The id is looked up among the files that are really there: nothing from the request becomes a path.
      const found = (await sidecars(file.path)).find((s) => s.id === id);
      if (!found) return reply.code(404).send({ error: 'That subtitle file is not there any more' });
      source = found.path;
    }
    try {
      const vtt = await webvtt(source, streamIdx);
      return reply.header('content-type', 'text/vtt; charset=utf-8').header('cache-control', 'private, max-age=3600').send(vtt);
    } catch (err) {
      req.log.warn({ err, fileId: file.id, track: id }, 'subtitle conversion failed');
      return reply.code(502).send({ error: 'Muse could not read these subtitles.' });
    }
  });
}
