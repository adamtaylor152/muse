// Automated background & on-demand SRT subtitle fetching via OpenSubtitles (Bazarr replacement).
import { access, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { Fetch } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { entryById } from './library.ts';
import type { MetadataKeys } from './routes-acquire.ts';
import { refreshMediaServers } from './routes-mediaserver.ts';
import { allowedRatings } from './routes-people.ts';

const OPENSUBTITLES = 'https://api.opensubtitles.com/api/v1';

export type SubtitlePolicy = {
  enabled: boolean;
  languages: string[];
  fix4kBurnIn: boolean;
  hearingImpaired: boolean;
};

export const DEFAULT_SUBTITLE_POLICY: SubtitlePolicy = {
  enabled: false,
  languages: ['en'],
  fix4kBurnIn: true,
  hearingImpaired: false,
};

export type SubtitleCandidate = {
  fileId: number;
  release: string;
  language: string;
  hearingImpaired: boolean;
  downloadCount: number;
  ratings: number;
  fromTrusted: boolean;
};

export async function openSubtitlesKey(db: pg.Pool): Promise<string | undefined> {
  const keys = await getSetting<MetadataKeys & { opensubtitles?: string }>(db, 'metadataKeys');
  return keys?.opensubtitles || process.env.OPENSUBTITLES_API_KEY || undefined;
}

export async function getSubtitlePolicy(db: pg.Pool): Promise<SubtitlePolicy> {
  const raw = (await getSetting<Partial<SubtitlePolicy>>(db, 'subtitles.policy')) ?? {};
  const langs = Array.isArray(raw.languages)
    ? [...new Set(raw.languages.map((l) => String(l).trim().toLowerCase()).filter((l) => /^[a-z]{2,3}$/.test(l)))]
    : DEFAULT_SUBTITLE_POLICY.languages;
  return {
    enabled: Boolean(raw.enabled),
    languages: langs.length ? langs : DEFAULT_SUBTITLE_POLICY.languages,
    fix4kBurnIn: raw.fix4kBurnIn ?? DEFAULT_SUBTITLE_POLICY.fix4kBurnIn,
    hearingImpaired: Boolean(raw.hearingImpaired),
  };
}

export function subtitlePathFor(videoPath: string, language: string): string {
  const ext = extname(videoPath);
  const stem = ext ? videoPath.slice(0, -ext.length) : videoPath;
  return `${stem}.${language.toLowerCase()}.srt`;
}

export async function searchOpenSubtitles(
  db: pg.Pool,
  workId: string,
  language: string,
  fetchImpl: Fetch = fetch,
  opts: { season?: number; episode?: number } = {},
): Promise<{ ok: true; results: SubtitleCandidate[] } | { ok: false; status: number; error: string }> {
  const apiKey = await openSubtitlesKey(db);
  if (!apiKey) return { ok: false, status: 400, error: 'Set OPENSUBTITLES_API_KEY (or add it in Settings → Metadata keys) to search subtitles.' };

  const { rows: [w] } = await db.query<{ title: string; year: number | null; kind: string; imdb: string | null; tmdb: string | null }>(
    `select w.title, w.year, w.kind,
       (select value from external_id where work_id = w.id and provider = 'imdb' and status = 'current' limit 1) as imdb,
       (select value from external_id where work_id = w.id and provider = 'tmdb' and status = 'current' limit 1) as tmdb
     from work w where w.id = $1`,
    [workId],
  );
  if (!w) return { ok: false, status: 404, error: 'Title not found' };

  const qs = new URLSearchParams({ languages: language });
  if (w.imdb) {
    if (opts.season !== undefined) qs.set('parent_imdb_id', w.imdb.replace(/^tt/i, ''));
    else qs.set('imdb_id', w.imdb.replace(/^tt/i, ''));
  } else if (w.tmdb) {
    if (opts.season !== undefined) qs.set('parent_tmdb_id', w.tmdb);
    else qs.set('tmdb_id', w.tmdb);
  } else {
    qs.set('query', w.title);
  }
  if (opts.season !== undefined) qs.set('season_number', String(opts.season));
  if (opts.episode !== undefined) qs.set('episode_number', String(opts.episode));

  const res = await fetchImpl(`${OPENSUBTITLES}/subtitles?${qs}`, {
    headers: { 'Api-Key': apiKey, 'User-Agent': 'Muse360 v1.0', accept: 'application/json' },
  });
  if (!res.ok) return { ok: false, status: 502, error: `OpenSubtitles returned HTTP ${res.status}` };
  const body = (await res.json()) as {
    data?: {
      attributes?: {
        language?: string;
        release?: string;
        hearing_impaired?: boolean;
        download_count?: number;
        ratings?: number;
        from_trusted?: boolean;
        files?: { file_id?: number }[];
      };
    }[];
  };
  const results: SubtitleCandidate[] = (body.data ?? [])
    .map((d) => d.attributes)
    .filter((a): a is NonNullable<typeof a> => Boolean(a?.files?.[0]?.file_id))
    .slice(0, 15)
    .map((a) => ({
      fileId: Number(a.files![0]!.file_id),
      release: String(a.release ?? w.title),
      language: String(a.language ?? language),
      hearingImpaired: Boolean(a.hearing_impaired),
      downloadCount: Number(a.download_count ?? 0),
      ratings: Number(a.ratings ?? 0),
      fromTrusted: Boolean(a.from_trusted),
    }));
  return { ok: true, results };
}

export async function downloadOpenSubtitle(
  db: pg.Pool,
  workId: string,
  videoPath: string,
  fileId: number,
  language: string,
  fetchImpl: Fetch = fetch,
): Promise<{ ok: true; path: string } | { ok: false; status: number; error: string }> {
  const apiKey = await openSubtitlesKey(db);
  if (!apiKey) return { ok: false, status: 400, error: 'OpenSubtitles API key not configured.' };

  const dlRes = await fetchImpl(`${OPENSUBTITLES}/download`, {
    method: 'POST',
    headers: { 'Api-Key': apiKey, 'User-Agent': 'Muse360 v1.0', 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }),
  });
  if (!dlRes.ok) return { ok: false, status: 502, error: `OpenSubtitles download failed (HTTP ${dlRes.status})` };
  const { link } = (await dlRes.json()) as { link?: string };
  if (!link) return { ok: false, status: 502, error: 'OpenSubtitles returned no download link' };

  const srtRes = await fetchImpl(link, { headers: { 'User-Agent': 'Muse360 v1.0' } });
  if (!srtRes.ok) return { ok: false, status: 502, error: `Couldn’t fetch subtitle file (HTTP ${srtRes.status})` };
  const srtText = await srtRes.text();

  const outPath = subtitlePathFor(videoPath, language);
  await writeFile(outPath, srtText, 'utf8');
  await refreshMediaServers(db, [dirname(outPath)], fetchImpl).catch(() => {});
  await logActivity(db, {
    kind: 'subtitle-downloaded',
    workId,
    message: `Saved ${language.toUpperCase()} SRT subtitle next to ${videoPath.split('/').pop()}`,
  });
  return { ok: true, path: outPath };
}

function pickBestCandidate(candidates: SubtitleCandidate[], preferHi: boolean): SubtitleCandidate | undefined {
  if (!candidates.length) return undefined;
  return [...candidates].sort((a, b) => {
    const hiScore = (c: SubtitleCandidate) => (preferHi ? (c.hearingImpaired ? 1 : 0) : (c.hearingImpaired ? 0 : 1));
    if (hiScore(b) !== hiScore(a)) return hiScore(b) - hiScore(a);
    if (Number(b.fromTrusted) !== Number(a.fromTrusted)) return Number(b.fromTrusted) - Number(a.fromTrusted);
    if (b.ratings !== a.ratings) return b.ratings - a.ratings;
    return b.downloadCount - a.downloadCount;
  })[0];
}

/**
 * Background / post-import subtitle scanner: checks library video files for missing preferred-language SRT sidecars
 * and downloads the highest-scoring clean SRT from OpenSubtitles next to each file.
 */
export async function fetchMissingSubtitles(
  db: pg.Pool,
  fetchImpl: Fetch = fetch,
  opts: { workId?: string; force?: boolean; limit?: number } = {},
): Promise<{ scanned: number; downloaded: number; skipped: number; errors: number }> {
  const policy = await getSubtitlePolicy(db);
  if (!policy.enabled && !opts.force) return { scanned: 0, downloaded: 0, skipped: 0, errors: 0 };
  if (!(await openSubtitlesKey(db))) return { scanned: 0, downloaded: 0, skipped: 0, errors: 0 };

  const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
  const { rows: files } = await db.query<{
    id: string;
    workId: string;
    path: string;
    kind: string;
    season: number | null;
    episode: number | null;
  }>(
    `select f.id, f.work_id as "workId", f.path, w.kind,
       (u.numbering->'aired'->>'season')::int as season,
       (u.numbering->'aired'->>'episode')::int as episode
     from file f
     join work w on w.id = f.work_id
     left join unit u on u.id = f.unit_ids[1]
     where w.kind in ('movie', 'series') and ($1::uuid is null or f.work_id = $1)
     order by f.imported_at desc
     limit $2`,
    [opts.workId ?? null, limit],
  );

  let scanned = 0;
  let downloaded = 0;
  let skipped = 0;
  let errors = 0;

  for (const file of files) {
    scanned++;
    // Skip files that don't actually exist on this host's filesystem.
    try {
      await access(file.path);
    } catch {
      skipped++;
      continue;
    }
    for (const lang of policy.languages) {
      const target = subtitlePathFor(file.path, lang);
      const exists = await access(target).then(() => true, () => false);
      if (exists) {
        skipped++;
        continue;
      }
      const search = await searchOpenSubtitles(
        db,
        file.workId,
        lang,
        fetchImpl,
        file.kind === 'series' && file.season !== null && file.episode !== null ? { season: file.season, episode: file.episode } : {},
      ).catch(() => ({ ok: false as const, status: 502, error: 'search failed' }));
      if (!search.ok) {
        errors++;
        continue;
      }
      const best = pickBestCandidate(search.results, policy.hearingImpaired);
      if (!best) {
        skipped++;
        continue;
      }
      const dl = await downloadOpenSubtitle(db, file.workId, file.path, best.fileId, lang, fetchImpl).catch(() => ({ ok: false as const, status: 502, error: 'download failed' }));
      if (dl.ok) downloaded++;
      else errors++;
    }
  }

  return { scanned, downloaded, skipped, errors };
}

export function subtitleRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  app.get('/api/settings/subtitles', async () => ({
    ...(await getSubtitlePolicy(db)),
    configured: Boolean(await openSubtitlesKey(db)),
  }));

  app.put<{ Body: Partial<SubtitlePolicy> }>('/api/settings/subtitles', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          languages: { type: 'array', maxItems: 10, items: { type: 'string', pattern: '^[a-z]{2,3}$' } },
          fix4kBurnIn: { type: 'boolean' },
          hearingImpaired: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change subtitle settings' });
    const next = { ...(await getSubtitlePolicy(db)), ...req.body };
    if (!next.languages.length) next.languages = ['en'];
    await setSetting(db, 'subtitles.policy', next);
    return { ...next, configured: Boolean(await openSubtitlesKey(db)) };
  });

  app.post<{ Body?: { workId?: string; limit?: number } }>('/api/subtitles/sync', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workId: { type: 'string', format: 'uuid' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run subtitle sync' });
    if (!(await openSubtitlesKey(db))) {
      return reply.code(400).send({ error: 'Set OPENSUBTITLES_API_KEY (or add it in Settings → Metadata keys) first.' });
    }
    return fetchMissingSubtitles(db, f, { workId: req.body?.workId, limit: req.body?.limit, force: true });
  });

  // ---------- Interactive Subtitle Manager per Work (Bazarr UI parity) ----------
  const SUB_EXT = /\.(srt|ass|ssa|vtt|sub)$/i;
  const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

  app.get<{ Params: { id: string } }>('/api/works/:id/subtitles', { schema: { params: uuidParam } }, async (req, reply) => {
    const visible = await entryById(db, req.params.id, allowedRatings(req.user?.ratingCap));
    if (!visible) return reply.code(404).send({ error: 'Title not found' });
    const [policy, key, { rows: files }] = await Promise.all([
      getSubtitlePolicy(db),
      openSubtitlesKey(db),
      db.query<{
        id: string; path: string; facts: { mediaInfo?: { subtitleLanguages?: string[]; embeddedSubCodecs?: string[]; hasImageSubtitles?: boolean; hasTextSubtitles?: boolean } };
        season: number | null; episode: number | null;
      }>(
        `select f.id, f.path, f.facts,
                (u.numbering->'aired'->>'season')::int as season,
                (u.numbering->'aired'->>'episode')::int as episode
         from file f left join unit u on u.id = f.unit_ids[1]
         where f.work_id = $1 order by f.path`,
        [req.params.id],
      ),
    ]);

    const dirCache = new Map<string, Promise<string[]>>();
    const readDirOnce = (dir: string) => {
      let p = dirCache.get(dir);
      if (!p) { p = readdir(dir).catch(() => []); dirCache.set(dir, p); }
      return p;
    };

    const items = await Promise.all(files.map(async (file) => {
      const dir = dirname(file.path);
      const stem = basename(file.path, extname(file.path));
      const entries = await readDirOnce(dir);
      const sidecars: { path: string; name: string; language: string; format: string; size: number }[] = [];
      for (const name of entries) {
        if (!SUB_EXT.test(name) || !name.startsWith(`${stem}.`)) continue;
        const full = join(dir, name);
        const s = await stat(full).catch(() => null);
        if (!s?.isFile()) continue;
        const rest = name.slice(stem.length).replace(/\.[^.]+$/, '');
        const langMatch = rest.match(/\.([a-z]{2,3})(?:\.|$)/i);
        sidecars.push({
          path: full,
          name,
          language: (langMatch?.[1] ?? 'und').toLowerCase(),
          format: extname(name).slice(1).toLowerCase(),
          size: s.size,
        });
      }
      const mi = file.facts?.mediaInfo;
      return {
        fileId: file.id,
        path: file.path,
        name: basename(file.path),
        season: file.season,
        episode: file.episode,
        embeddedLanguages: mi?.subtitleLanguages ?? [],
        embeddedCodecs: mi?.embeddedSubCodecs ?? [],
        hasImageSubtitles: Boolean(mi?.hasImageSubtitles),
        hasTextSubtitles: Boolean(mi?.hasTextSubtitles),
        sidecars,
      };
    }));

    return { configured: Boolean(key), languages: policy.languages, files: items };
  });

  app.get<{ Params: { id: string }; Querystring: { language?: string; season?: string; episode?: string } }>('/api/works/:id/subtitles/search', {
    schema: {
      params: uuidParam,
      querystring: {
        type: 'object',
        properties: {
          language: { type: 'string', pattern: '^[a-z]{2,3}$' },
          season: { type: 'string', pattern: '^\\d+$' },
          episode: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search subtitles' });
    const lang = req.query.language ?? 'en';
    const opts = req.query.season && req.query.episode ? { season: Number(req.query.season), episode: Number(req.query.episode) } : {};
    const res = await searchOpenSubtitles(db, req.params.id, lang, f, opts);
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    return { language: lang, results: res.results };
  });

  app.delete<{ Params: { id: string }; Body: { path: string } }>('/api/works/:id/subtitles', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: { path: { type: 'string', minLength: 1, maxLength: 2000 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can remove subtitles' });
    const target = resolve(req.body.path);
    if (!SUB_EXT.test(target)) return reply.code(400).send({ error: 'Only subtitle sidecar files (.srt, .ass, .vtt, .sub) can be deleted here' });
    const { rows: files } = await db.query<{ path: string }>(`select path from file where work_id = $1`, [req.params.id]);
    const allowedDirs = new Set(files.map((x) => resolve(dirname(x.path))));
    if (!allowedDirs.has(resolve(dirname(target)))) {
      return reply.code(400).send({ error: 'Subtitle file does not belong to this title’s folder' });
    }
    await unlink(target).catch(() => { throw Object.assign(new Error('Subtitle file not found'), { statusCode: 404 }); });
    await logActivity(db, { kind: 'subtitle', workId: req.params.id, message: `Removed subtitle ${basename(target)}` });
    return reply.code(204).send();
  });
}
