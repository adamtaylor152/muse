// The Muse Playback API for TV and mobile apps: what a client needs to draw its home screen, a library, a title,
// a season and search, and to start playing, each in one request. Its contract is in docs/API.md ("Muse Playback
// API"); apps are built against that, so a change here that removes or renames a field is a breaking change.
//
//   - Every title comes through the central check (access.ts `withinScope`): a person, or a device signed in as
//     them, sees only what their libraries, rating limit and tags allow. Ids outside it answer 404, as unknown ids do.
//   - Lists hold only titles that have something to play: these clients are for watching, not for managing.
//   - Playing goes through the existing decision route and playback sessions; this file adds no second way to play.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { scopeFor, withinScope, type Scope } from './access.ts';
import { playsAsItIs, type DecisionReason } from './playback-decision.ts';
import { signedStreamUrl, playTarget } from './video.ts';
import { continueWatching } from './watch-state.ts';

const TMDB_IMAGES = 'https://image.tmdb.org/t/p';
/** An image address on this server (`/api/img`); the client adds `&w=<64 to 1200>` for the width it draws at. */
const image = (path: string | null | undefined, size: string) =>
  (path ? `/api/v1/img?u=${encodeURIComponent(/^https?:\/\//.test(path) ? path : `${TMDB_IMAGES}/${size}${path}`)}` : null);

type CardRow = {
  id: string; kind: 'movie' | 'series'; title: string; year: number | null; poster: string | null; backdrop: string | null; overview: string | null;
  rating: string | null; runtime: number | null; genres: string[] | null; addedAt: Date; positionMs: number | null; durationMs: number | null; watched: boolean | null;
};
// A film or show with its artwork and, for a film, where this person is in it. `$1` is the scope, `$2` the person.
const CARDS = `
  select w.id, w.kind, w.title, w.year, w.added_at as "addedAt",
         coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as poster,
         coalesce(s.payload->>'backdrop_path', w.metadata->>'backdrop_path') as backdrop,
         coalesce(s.payload->>'overview', w.metadata->>'overview') as overview,
         coalesce(tmdb_certification(s.payload), nullif(w.metadata->>'certification', '')) as rating,
         case when s.payload->>'runtime' ~ '^[0-9]+$' then (s.payload->>'runtime')::int end as runtime,
         (select array_agg(g->>'name') from jsonb_array_elements(case when jsonb_typeof(s.payload->'genres') = 'array' then s.payload->'genres' else '[]' end) g where g->>'name' is not null) as genres,
         ws.position_ms as "positionMs", ws.duration_ms as "durationMs", ws.watched
    from work w
    left join lateral (select e.namespace, e.value from external_id e where e.work_id = w.id and e.unit_id is null and e.provider = 'tmdb' and e.status = 'current' order by e.first_seen, e.value limit 1) e on true
    left join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
    left join watch_state ws on ws.user_id = $2 and ws.work_id = w.id and ws.unit_id is null
   where w.kind in ('movie', 'series') and w.status = 'active' and w.added_at is not null
     and exists (select 1 from file f where f.work_id = w.id)
     and ${withinScope('$1')}`;

const card = (r: CardRow) => ({
  id: r.id, kind: r.kind, title: r.title, year: r.year, rating: r.rating,
  images: { poster: image(r.poster, 'w500'), backdrop: image(r.backdrop, 'w1280') },
  // A film's own progress. A show's is per episode (see the title and season routes).
  ...(r.kind === 'movie' ? { progress: { positionMs: r.positionMs ?? 0, durationMs: r.durationMs, watched: r.watched ?? false } } : {}),
});
const detail = (r: CardRow) => ({ ...card(r), overview: r.overview, genres: r.genres ?? [], runtimeMinutes: r.runtime, addedAt: r.addedAt.toISOString() });

type EpisodeRow = {
  id: string; season: number; episode: number; title: string | null; overview: string | null; airDate: string | null; runtime: number | null; still: string | null;
  fileId: string | null; fileMs: number | null; positionMs: number | null; durationMs: number | null; watched: boolean | null;
};
// Episodes of one show (`$1`), numbered as aired, with this person's place in each (`$2`).
const EPISODES = `
  select u.id, (u.numbering->'aired'->>'season')::int as season, (u.numbering->'aired'->>'episode')::int as episode, u.title,
         u.metadata->>'overview' as overview, u.air_date::text as "airDate", case when u.metadata->>'runtime' ~ '^[0-9]+$' then (u.metadata->>'runtime')::int end as runtime,
         u.metadata->>'still' as still, f.id as "fileId", f.duration_ms::float8 as "fileMs",
         ws.position_ms as "positionMs", ws.duration_ms as "durationMs", ws.watched
    from unit u
    left join lateral (select f.id, f.duration_ms from file f where u.id = any (f.unit_ids) order by f.size desc nulls last limit 1) f on true
    left join watch_state ws on ws.user_id = $2 and ws.work_id = u.work_id and ws.unit_id = u.id
   where u.work_id = $1 and u.kind = 'episode' and u.numbering->'aired'->>'season' is not null and u.numbering->'aired'->>'episode' is not null`;
const episode = (r: EpisodeRow) => ({
  id: r.id, season: r.season, episode: r.episode, title: r.title, overview: r.overview, airDate: r.airDate, runtimeMinutes: r.runtime,
  images: { still: image(r.still, 'w300') },
  playable: r.fileId != null,
  progress: { positionMs: r.positionMs ?? 0, durationMs: r.durationMs ?? (r.fileMs ? Math.round(r.fileMs) : null), watched: r.watched ?? false },
});

const uuid = { type: 'string', format: 'uuid' } as const;
const idParam = { type: 'object', properties: { id: uuid } } as const;
const limitOf = (max: number) => ({ type: 'integer', minimum: 1, maximum: max }) as const;
const listQuery = { type: 'object', additionalProperties: false, properties: { limit: limitOf(50) } } as const;
// Where the next page starts. Opaque to clients: they send back what they were given.
const cursorOut = (offset: number) => Buffer.from(String(offset)).toString('base64url');
const cursorIn = (raw: string | undefined) => { const n = raw ? Number(Buffer.from(raw, 'base64url').toString()) : 0; return Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000 ? n : null; };
// What the decision route reads of a request: the caller (auth.ts) and the path it came by (playback-policy.ts isRemote).
const FORWARDED = ['authorization', 'cookie', 'x-api-key', 'x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip'];
const SORT = { title: `lower(w.title), w.id`, added: `w.added_at desc, w.id`, year: `w.year desc nulls last, lower(w.title), w.id` } as const;

export function clientApiRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const who = (req: FastifyRequest): [Scope, string | null] => [scopeFor(req.user), req.user?.id ?? null];
  const cards = async (req: FastifyRequest, where: string, args: unknown[], order: string, limit: number, offset = 0) =>
    (await db.query<CardRow>(`${CARDS} and ${where} order by ${order} limit ${limit} offset ${offset}`, [...who(req), ...args])).rows;

  /** Continue watching (left part way) and next up (the next episode of a show being watched), newest first. */
  const shelves = async (req: FastifyRequest) => {
    if (!req.user) return { resume: [], next: [] };
    type Line = { workId: string; kind: 'resume' | 'next'; unitId: string | null; season: number | null; episode: number | null; episodeTitle: string | null; positionMs: number | null; durationMs: number | null; playable: boolean };
    // ponytail: continueWatching returns the person's newest 20; someone whose recent history is mostly titles now hidden
    // from them gets a short row. Give it the scope if that is ever noticed.
    const lines = ((await continueWatching(db, req.user.id)) as Line[]).filter((l) => l.playable);
    // continueWatching is the person's own history; what they may still see is decided here, by the central check.
    const seen = new Map((await cards(req, `w.id = any ($3::uuid[])`, [lines.map((l) => l.workId)], 'w.id', 50)).map((c) => [c.id, c]));
    const items = lines.filter((l) => seen.has(l.workId)).map((l) => ({
      kind: l.kind,
      item: {
        ...card(seen.get(l.workId)!),
        ...(l.unitId ? { episode: { id: l.unitId, season: l.season, episode: l.episode, title: l.episodeTitle } } : {}),
        ...(l.kind === 'resume' ? { progress: { positionMs: l.positionMs ?? 0, durationMs: l.durationMs, watched: false } } : {}),
      },
    }));
    return { resume: items.filter((i) => i.kind === 'resume').map((i) => i.item), next: items.filter((i) => i.kind === 'next').map((i) => i.item) };
  };

  /** The home screen in one request: rows of titles, in the order to draw them. A row with nothing in it is left out. */
  app.get<{ Querystring: { limit?: number } }>('/api/playback/home', { schema: { querystring: listQuery } }, async (req) => {
    const limit = req.query.limit ?? 20;
    const [{ resume, next }, movies, shows] = await Promise.all([
      shelves(req),
      cards(req, `w.kind = 'movie'`, [], SORT.added, limit),
      cards(req, `w.kind = 'series'`, [], SORT.added, limit),
    ]);
    const rows = [
      { id: 'continue', title: 'Continue watching', items: resume.slice(0, limit) },
      { id: 'next-up', title: 'Next up', items: next.slice(0, limit) },
      { id: 'recent-movies', title: 'Recently added films', items: movies.map(card) },
      { id: 'recent-shows', title: 'Recently added shows', items: shows.map(card) },
    ];
    return { rows: rows.filter((r) => r.items.length) };
  });

  app.get('/api/playback/continue', async (req) => ({ items: (await shelves(req)).resume }));
  app.get('/api/playback/next-up', async (req) => ({ items: (await shelves(req)).next }));

  /** The film and show libraries this person may see, with how many titles in each have something to play. */
  app.get('/api/playback/libraries', async (req) => ({
    libraries: (await db.query(
      `select l.id, l.name, l.kind,
              (select count(*)::int from work w join root_folder rf on rf.id = w.root_folder_id
                where rf.library_id = l.id and w.kind in ('movie', 'series') and w.status = 'active' and w.added_at is not null
                  and exists (select 1 from file f where f.work_id = w.id) and ${withinScope('$1')}) as titles
         from library l
        where l.kind in ('movie', 'series') and ($1::jsonb is null or coalesce(jsonb_typeof($1::jsonb->'libraries'), 'null') = 'null' or l.id::text in (select jsonb_array_elements_text($1::jsonb->'libraries')))
        order by l.kind, l.created_at, l.id`, [scopeFor(req.user)])).rows,
  }));

  /** One library's titles, a page at a time. */
  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string; sort?: keyof typeof SORT } }>('/api/playback/libraries/:id/titles', {
    schema: { params: idParam, querystring: { type: 'object', additionalProperties: false, properties: { limit: limitOf(100), cursor: { type: 'string', maxLength: 24 }, sort: { enum: Object.keys(SORT) } } } },
  }, async (req, reply) => {
    const offset = cursorIn(req.query.cursor);
    if (offset == null) return reply.code(400).send({ error: 'That cursor is not one this server gave out' });
    const limit = req.query.limit ?? 50;
    // A library the person may not see holds no titles for them: the same answer as a library that does not exist.
    const libraries = scopeFor(req.user)?.libraries;
    const known = (!libraries || libraries.includes(req.params.id.toLowerCase())) && (await db.query(`select 1 from library where id = $1 and kind in ('movie', 'series')`, [req.params.id])).rowCount;
    if (!known) return reply.code(404).send({ error: 'Library not found' });
    const rows = await cards(req, `exists (select 1 from root_folder rf where rf.id = w.root_folder_id and rf.library_id = $3)`, [req.params.id], SORT[req.query.sort ?? 'title'], limit + 1, offset);
    return { items: rows.slice(0, limit).map(card), next: rows.length > limit ? cursorOut(offset + limit) : null };
  });

  /** Titles by name. */
  app.get<{ Querystring: { q: string; limit?: number } }>('/api/playback/search', {
    schema: { querystring: { type: 'object', required: ['q'], additionalProperties: false, properties: { q: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[^\\u0000-\\u001f\\u007f]+$' }, limit: limitOf(50) } } },
  }, async (req) => {
    const q = req.query.q.trim();
    if (!q) return { items: [] };
    // Names that start with what was typed first, then names that contain it.
    const like = q.replace(/[\\%_]/g, (c) => `\\${c}`);
    const rows = await cards(req, `w.title ilike '%' || $3 || '%'`, [like], `(w.title ilike $3 || '%') desc, lower(w.title), w.id`, req.query.limit ?? 20);
    return { items: rows.map(card) };
  });

  /** A film or show: what to draw on its page, a show's seasons, and what pressing Play would play. */
  app.get<{ Params: { id: string } }>('/api/playback/titles/:id', { schema: { params: idParam } }, async (req, reply) => {
    const [row] = await cards(req, `w.id = $3`, [req.params.id], 'w.id', 1);
    if (!row) return reply.code(404).send({ error: 'Title not found' });
    const target = await playTarget(db, req.user, row.id);
    const play = target?.file ? { episodeId: target.unit?.id ?? null, season: target.unit?.season ?? null, episode: target.unit?.episode ?? null, positionMs: target.positionMs } : null;
    if (row.kind === 'movie') return { ...detail(row), seasons: [], play };
    const { rows: seasons } = await db.query(
      `select e.season, count(*)::int as episodes, count(e."fileId")::int as playable, count(*) filter (where e.watched)::int as watched
         from (${EPISODES}) e group by e.season order by e.season = 0, e.season`, [row.id, req.user?.id ?? null]);
    return { ...detail(row), seasons, play };
  });

  /** One season's episodes, in order. Season 0 is the specials. */
  app.get<{ Params: { id: string; season: number } }>('/api/playback/titles/:id/seasons/:season', {
    schema: { params: { type: 'object', properties: { id: uuid, season: { type: 'integer', minimum: 0, maximum: 10_000 } } } },
  }, async (req, reply) => {
    const [row] = await cards(req, `w.id = $3 and w.kind = 'series'`, [req.params.id], 'w.id', 1);
    if (!row) return reply.code(404).send({ error: 'Show not found' });
    const { rows } = await db.query<EpisodeRow>(`select * from (${EPISODES}) e where e.season = $3 order by e.episode`, [row.id, req.user?.id ?? null, req.params.season]);
    return rows.length ? { title: card(row), season: req.params.season, episodes: rows.map(episode) } : reply.code(404).send({ error: 'Season not found' });
  });

  /** One episode, the show it belongs to, and the episode after it. */
  app.get<{ Params: { id: string } }>('/api/playback/episodes/:id', { schema: { params: idParam } }, async (req, reply) => {
    const { rows: [unit] } = await db.query<{ workId: string }>(`select work_id as "workId" from unit where id = $1 and kind = 'episode'`, [req.params.id]);
    const [row] = unit ? await cards(req, `w.id = $3 and w.kind = 'series'`, [unit.workId], 'w.id', 1) : [];
    if (!row) return reply.code(404).send({ error: 'Episode not found' });
    const { rows } = await db.query<EpisodeRow>(`select * from (${EPISODES}) e order by e.season = 0, e.season, e.episode`, [row.id, req.user?.id ?? null]);
    const at = rows.findIndex((e) => e.id === req.params.id);
    if (at < 0) return reply.code(404).send({ error: 'Episode not found' });
    const after = rows[at]!.season > 0 ? rows.slice(at + 1).find((e) => e.season > 0 && e.fileId) : undefined;
    return { title: card(row), episode: episode(rows[at]!), next: after ? episode(after) : null };
  });

  /**
   * How to play a title on this client: the file, where to start, whether the client can play it as it is, and the
   * addresses to fetch. The decision itself is the existing route's answer, passed on as it is.
   */
  app.post<{ Body: { titleId: string; episodeId?: string; profile: object; audioStreamIndex?: number | null; burnSubtitleStreamIndex?: number | null; maxKbps?: number | null; startMs?: number; deviceId?: string } }>('/api/playback/plan', {
    schema: { body: { type: 'object', required: ['titleId', 'profile'], additionalProperties: false, properties: {
      titleId: uuid, episodeId: uuid, profile: { type: 'object' }, audioStreamIndex: { type: ['integer', 'null'] }, deviceId: { type: 'string', maxLength: 120 },
      burnSubtitleStreamIndex: { type: ['integer', 'null'] }, maxKbps: { type: ['integer', 'null'], minimum: 200, maximum: 1_000_000 }, startMs: { type: 'integer', minimum: 0 },
    } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const target = await playTarget(db, req.user, req.body.titleId, req.body.episodeId);
    // An episode asked for must be one of this title's: a film has none, and another show's is not reached through this one.
    if (!target || (req.body.episodeId && target.unit?.id !== req.body.episodeId)) return reply.code(404).send({ error: 'Title not found' });
    const what = { titleId: target.workId, kind: target.kind, title: target.title, episode: target.unit, next: target.next ? { episodeId: target.next.unitId, season: target.next.season, episode: target.next.episode, title: target.next.title } : null };
    if (!target.file) return { ...what, playable: false, reason: 'no-file', message: 'Muse has no file for this yet.' };
    // The one place that decides, asked as this same caller from this same address, so every rule it applies (who may
    // play, from where, at what bitrate) applies here unchanged. Its answer, including a refusal, is passed on.
    const { profile, audioStreamIndex, burnSubtitleStreamIndex, maxKbps, deviceId } = req.body;
    const tracks = { ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}), ...(burnSubtitleStreamIndex !== undefined ? { burnSubtitleStreamIndex } : {}) };
    // Only who is asking and how the request reached us go along: nothing about its encoding or length.
    const forward = Object.fromEntries(FORWARDED.flatMap((k) => (req.headers[k] === undefined ? [] : [[k, req.headers[k]]])));
    const answer = await app.inject({
      method: 'POST', url: '/api/playback/decision', headers: forward, remoteAddress: req.ip || '0.0.0.0', // no address: not at home
      payload: { fileId: target.file.id, profile, ...tracks, ...(deviceId ? { deviceId } : {}) },
    });
    if (answer.statusCode !== 200) return reply.code(answer.statusCode).send(answer.json());
    const decision = answer.json() as { decision: string; reasons: DecisionReason[]; refusal?: string | null; convert?: object | null; bitrateKbps?: number | null; canEncode?: boolean; mayConvert?: boolean; selected?: { audioStreamIndex: number | null }; quality?: { maxKbps: number | null; over: boolean } };
    const startPositionMs = target.watched ? 0 : target.positionMs;
    const base = { ...what, fileId: target.file.id, durationMs: target.file.durationMs, startPositionMs, decision };
    if (decision.refusal) return { ...base, playable: false, reason: 'refused', message: decision.refusal };
    const asItIs = playsAsItIs(decision);
    const subtitlesUrl = `/api/v1/video/files/${target.file.id}/subtitles`;
    const session = { startUrl: '/api/v1/playback/sessions', fileId: target.file.id, ...(target.unit ? { unitId: target.unit.id } : {}) };
    // A converted stream when the decision says the file is converted for this client (it cannot play it as it is, or
    // the person's saved quality is below it), or when this request asks for a quality below the file's.
    const lower = maxKbps != null && decision.bitrateKbps != null && decision.bitrateKbps > maxKbps && !!decision.canEncode && !!decision.mayConvert;
    // What the decision settled on goes to the stream, which knows nothing of saved choices: the quality this person
    // saved for where they are (when the request names none), and the audio track they prefer (when it names none).
    const quality = maxKbps ?? (decision.quality?.over ? decision.quality.maxKbps : null);
    const audio = audioStreamIndex !== undefined ? audioStreamIndex : decision.selected?.audioStreamIndex;
    // (`convert` alone says what converting would do, and is there for a file that direct plays too.)
    if ((decision.decision !== 'direct play' && decision.convert) || lower) {
      // Started by the one route that starts them, as this same caller: its rules, its limit on how many run at once.
      const made = await app.inject({
        method: 'POST', url: '/api/video/transcodes', headers: forward, remoteAddress: req.ip || '0.0.0.0',
        payload: { fileId: target.file.id, profile, ...tracks, ...(audio != null ? { audioStreamIndex: audio } : {}), ...(quality != null ? { maxKbps: quality } : {}), startMs: req.body.startMs ?? startPositionMs },
      });
      if (made.statusCode === 201) {
        const t = made.json() as { id: string; video: string; audio: string | null; height: number | null; videoKbps: number | null; audioStreamIndex: number | null; burnSubtitleStreamIndex: number | null; decision: string };
        return {
          ...base, playable: true,
          stream: {
            type: 'hls', url: `/api/v1/video/transcodes/${t.id}/index.m3u8`, transcodeId: t.id, stopUrl: `/api/v1/video/transcodes/${t.id}`,
            how: t.decision, video: t.video, audio: t.audio, height: t.height, videoKbps: t.videoKbps, audioStreamIndex: t.audioStreamIndex, burnSubtitleStreamIndex: t.burnSubtitleStreamIndex,
          },
          subtitlesUrl, session: { ...session, transcodeId: t.id },
        };
      }
      // No room to convert right now, or nothing Muse can make for this client. A file that plays as it is still plays.
      if (!asItIs) {
        if (made.statusCode === 409) return { ...base, playable: false, reason: 'needs-converting', message: (made.json() as { error?: string }).error ?? 'This device cannot play this file, and Muse cannot convert it for this device.' };
        // Every converting slot taken: say when to ask again. Anything else is passed on as it came.
        return reply.code(made.statusCode).headers(made.statusCode === 503 ? { 'retry-after': String(made.headers['retry-after'] ?? 5) } : {}).send(made.json());
      }
    }
    if (!asItIs) return { ...base, playable: false, reason: 'needs-converting', message: decision.reasons.find((r) => r.code === 'client' || r.code === 'dolby-vision')?.message ?? 'This device cannot play this file, and Muse cannot convert it for this device.' };
    const signed = await signedStreamUrl(db, target.file.id, req.user.id);
    if (!signed) return reply.code(404).send({ error: 'Title not found' });
    return {
      ...base, playable: true,
      stream: {
        // With the device's token, or the signed address for a player that cannot send one with its media requests.
        type: 'file', url: `/api/v1/video/files/${target.file.id}/stream`, signedUrl: signed.url.replace('/api/', '/api/v1/'), signedUrlExpiresAt: signed.expiresAt,
      },
      subtitlesUrl, session,
    };
  });
}
