import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { setSetting } from '../src/jobs.ts';
import { streamsAreCounted, streamsOnServers } from '../src/playback-policy.ts';
import { importPlexHistory, ServerActivity, startActivity, refreshPlays } from '../src/plays.ts';
import { syncEpisodes } from '../src/library.ts';
import { Tmdb } from '@muse/metadata';
import { skip, testDb, url } from './db.ts';

const MOVIE_MS = 2 * 3_600_000;
type S = { key: string; rk: string; user: string; name: string; state: string; pos: number; type?: string; transcode?: boolean };
let sessions: S[] = [];
const T0 = Date.now() - 3 * 3_600_000;
const history = [
  { historyKey: '/h/1', ratingKey: '10', type: 'movie', title: 'Dune', accountID: 1, viewedAt: Math.floor(T0 / 1000) - 86_400 },
  { historyKey: '/h/2', ratingKey: '201', type: 'episode', title: 'Good News About Hell', grandparentTitle: 'Severance', parentIndex: 1, index: 1, accountID: 21, viewedAt: Math.floor(T0 / 1000) - 3_600 },
  { historyKey: '/h/3', ratingKey: '10', type: 'movie', title: 'Dune', accountID: 21, viewedAt: Math.floor(T0 / 1000) + 60 }, // after recording started: skipped
  { historyKey: '/h/4', ratingKey: '7', type: 'track', title: 'A song', accountID: 21, viewedAt: Math.floor(T0 / 1000) - 60 }, // not video
];
const fakePlex = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.pathname === '/status/sessions') {
    return Response.json({ MediaContainer: { Metadata: sessions.map((s) => ({
      sessionKey: s.key, ratingKey: s.rk, type: s.type ?? 'movie', title: s.rk === '10' ? 'Dune' : 'Good News About Hell', grandparentTitle: s.rk === '201' ? 'Severance' : undefined,
      parentIndex: 1, index: 1, viewOffset: s.pos, duration: MOVIE_MS, User: { id: s.user, title: s.name, thumb: `https://plex.tv/users/${s.user}/avatar` },
      Player: { state: s.state, product: 'Plex for Apple TV', platform: 'tvOS', title: 'Living Room', local: true },
      ...(s.transcode ? { TranscodeSession: { videoDecision: 'transcode', audioDecision: 'copy' } } : {}),
    })) } });
  }
  if (u.pathname === '/status/sessions/history/all') {
    const start = Number(new Headers(init?.headers).get('x-plex-container-start') ?? 0);
    return Response.json({ MediaContainer: { Metadata: start ? [] : history } });
  }
  if (u.pathname === '/accounts') return Response.json({ MediaContainer: { Account: [{ id: 1, name: 'Owner' }, { id: 21, name: 'alice', thumb: 'https://plex.tv/a.png' }] } });
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let row: { id: string; kind: 'plex'; name: string; settings: { url: string; token: string } };
let dune: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('plays'));
  app = buildApp({ db, fetch: fakePlex });
  row = { id: '', kind: 'plex', name: 'Home', settings: { url: 'http://plex:32400', token: 't' } };
  row.id = (await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', $1) returning id`, [row.settings])).rows[0].id;
  dune = (await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2021, now()) returning id`)).rows[0].id;
  await db.query(`insert into media_item (server_id, key, section_key, type, title, duration_ms, work_id, match) values ($1, '10', '1', 'movie', 'Dune', $2, $3, 'matched')`, [row.id, MOVIE_MS, dune]);
  await setSetting(db, 'plex.ownerId', '10');
});
after(async () => { if (url) { await app.close(); await drop(); } });

const cookieOf = (res: { headers: Record<string, unknown> }) => ({ cookie: String(res.headers['set-cookie']).split(';')[0]! });

test('live streams become plays; Plex history fills in before; people only see what they may', { skip }, async () => {
  const w = new ServerActivity(db, row, fakePlex);
  const at = (s: number) => T0 + s * 1000;

  // Alice watches Dune; the owner (account "1" on their own server) watches an episode, transcoded, then pauses and stops.
  sessions = [
    { key: '5', rk: '10', user: '21', name: 'alice', state: 'playing', pos: 0 },
    { key: '6', rk: '201', user: '1', name: 'Owner', state: 'playing', pos: 0, type: 'episode', transcode: true },
  ];
  await w.poll(at(0));
  sessions = [{ ...sessions[0]!, pos: 30_000 }, { ...sessions[1]!, state: 'paused', pos: 25_000 }];
  await w.poll(at(30));
  sessions = [{ ...sessions[0]!, pos: 90_000 }];
  await w.poll(at(90));
  sessions = [];
  await w.poll(at(120));
  assert.equal((await db.query(`select count(*)::int as n from play_event`)).rows[0].n, 6, 'two starts, a pause, alice at the minute mark, two stops');

  // An hour later alice picks Dune up again and finishes it: the same play.
  sessions = [{ key: '9', rk: '10', user: '21', name: 'alice', state: 'playing', pos: 90_000 }];
  await w.poll(at(3600));
  sessions = [{ ...sessions[0]!, pos: MOVIE_MS * 0.95 }];
  await w.poll(at(3600 + 120)); // a jump: skipped ahead, so it doesn't all count as watched
  sessions = [];
  await w.poll(at(3600 + 150));
  await refreshPlays(db);

  const plays = (await db.query(`select account, title, work_id, sessions, complete, watched_ms::int as watched, decision from play_history order by account`)).rows;
  assert.deepEqual(plays, [
    { account: '10', title: 'Good News About Hell', work_id: null, sessions: 1, complete: false, watched: 25_000, decision: 'transcode' },
    { account: '21', title: 'Dune', work_id: dune, sessions: 2, complete: true, watched: 90_000 + 125_000, decision: 'direct play' },
  ]);

  // Plex's history: only views from before recording started, video only, and only once.
  assert.equal(await importPlexHistory(db, row.id, fakePlex), 2);
  assert.equal(await importPlexHistory(db, row.id, fakePlex), 0);
  const imported = (await db.query(`select account, account_name, title, complete, watched_ms::int as watched from play_history where source = 'plex_history' order by started_at`)).rows;
  assert.deepEqual(imported, [
    { account: '10', account_name: 'Owner', title: 'Dune', complete: true, watched: MOVIE_MS },
    { account: '21', account_name: 'alice', title: 'Good News About Hell', complete: true, watched: 0 },
  ]);

  // Privacy: the admin sees everyone; alice sees herself, and the owner once they share.
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'correct horse' } }));
  await db.query(`update app_user set plex_id = '10' where username = 'owner'`);
  await app.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { username: 'alice', password: 'alicepassword' } });
  await db.query(`update app_user set plex_id = '21' where username = 'alice'`);
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'alicepassword' } }));
  const hist = async (h: object, q = '') => (await app.inject({ method: 'GET', url: `/api/history${q}`, headers: h as Record<string, string> })).json() as { username: string | null; accountName: string }[];
  assert.equal((await hist(admin)).length, 4);
  assert.deepEqual([...new Set((await hist(alice)).map((p) => p.username))], ['alice']);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/me/sharing', headers: admin, payload: { share: true } })).statusCode, 200);
  assert.deepEqual([...new Set((await hist(alice)).map((p) => p.username))].sort(), ['alice', 'owner']);
  assert.deepEqual((await hist(admin, `?workId=${dune}`)).map((p) => p.username), ['alice', 'owner']);

  const watchers = (await app.inject({ method: 'GET', url: `/api/works/${dune}/watchers`, headers: alice })).json();
  assert.deepEqual(watchers.map((x: { name: string; plays: number; finished: number }) => [x.name, x.plays, x.finished]), [['alice', 1, 1], ['owner', 1, 1]]);

  // Now playing: what's streaming right now.
  sessions = [{ key: '12', rk: '10', user: '21', name: 'alice', state: 'playing', pos: 5_000 }];
  await w.poll();
  const now = (await app.inject({ method: 'GET', url: '/api/now-playing', headers: admin })).json();
  assert.deepEqual(now.map((n: { name: string; title: string; state: string }) => [n.name, n.title, n.state]), [['alice', 'Dune', 'playing']]);
  sessions = [];
  await w.poll();
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/now-playing', headers: admin })).json(), []);
});

test('Jellyfin streams are recorded too; reaching the end credits counts as finished', { skip }, async () => {
  const TICKS = 10_000; // Jellyfin counts 100 ns ticks
  let pos = 0;
  let playing = true;
  const jf = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname === '/Sessions') {
      return Response.json(playing ? [{ Id: 'js1', UserId: 'jf-bob', UserName: 'bob', DeviceName: 'Lounge TV', Client: 'Jellyfin Android TV',
        PlayState: { PositionTicks: pos * TICKS, IsPaused: false, PlayMethod: 'Transcode' },
        NowPlayingItem: { Id: 'jm1', Type: 'Movie', Name: 'Arrival', RunTimeTicks: 6_000_000 * TICKS, ProviderIds: { Tmdb: '329865' } } }] : []);
    }
    if (u.pathname === '/MediaSegments/jm1') return Response.json({ Items: [{ Type: 'Outro', StartTicks: 5_100_000 * TICKS }] }); // credits at 85%
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const id = (await db.query(`insert into media_server (kind, name, settings) values ('jellyfin', 'JF', '{"url":"http://jf:8096","apiKey":"k"}') returning id`)).rows[0].id;
  await db.query(`insert into app_user (username, jellyfin_id, share_activity) values ('bob', 'jf-bob', true)`);
  const w = new ServerActivity(db, { id, kind: 'jellyfin', name: 'JF', settings: { url: 'http://jf:8096', apiKey: 'k' } } as never, jf);
  const t = Date.now() - 7_200_000;
  for (const [s, p] of [[0, 0], [60, 60_000], [5_200, 5_200_000]] as const) { pos = p; await w.poll(t + s * 1000); }
  playing = false;
  await w.poll(t + 5_230_000);
  await refreshPlays(db);
  const p = (await db.query(`select account, account_name, decision, complete, player->>'title' as device from play_history where server_id = $1`, [id])).rows;
  assert.deepEqual(p, [{ account: 'jf-bob', account_name: 'bob', decision: 'transcode', complete: true, device: 'Lounge TV' }], 'stopped at 87%, past the credits');
  const hist = (await app.inject({ method: 'GET', url: '/api/history?account=jf-bob', headers: cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'owner', password: 'correct horse' } })) })).json();
  assert.equal(hist[0].username, 'bob', 'matched to the MUSE account by Jellyfin ID');
});

test('a Plex server that refuses the live-updates connection doesn\'t bring MUSE down', { skip }, async () => {
  const w = new ServerActivity(db, { ...row, settings: { url: 'http://127.0.0.1:1', token: 't' } }, (async () => Response.json({ MediaContainer: {} })) as typeof fetch);
  w.start();
  await new Promise((r) => setTimeout(r, 300));
  w.stop();
});

test('seasons keep their poster and episodes their still; who watched which episode', { skip }, async () => {
  const fakeTmdb = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/tv/77')) return Response.json({ seasons: [{ season_number: 1, name: 'Season 1', air_date: '2024-01-01', poster_path: '/s1.jpg' }] });
    if (u.pathname.endsWith('/tv/77/season/1')) return Response.json({ season_number: 1, name: 'Season 1', air_date: '2024-01-01', poster_path: '/s1.jpg', overview: 'It begins.',
      episodes: [1, 2].map((n) => ({ id: 7700 + n, episode_number: n, season_number: 1, name: `Ep ${n}`, air_date: '2024-01-0' + n, overview: '', runtime: 50, still_path: `/e${n}.jpg` })) });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const show = (await db.query(`insert into work (kind, title, added_at) values ('series', 'Show', now()) returning id`)).rows[0].id;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'tv', '77', $1)`, [show]);
  await syncEpisodes(db, new Tmdb({ apiKey: 'k', fetch: fakeTmdb }), show);
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'owner', password: 'correct horse' } }));
  const detail = (await app.inject({ method: 'GET', url: `/api/works/${show}`, headers: admin })).json();
  assert.equal(detail.seasons[0].poster, '/s1.jpg');
  assert.equal(detail.seasons[0].overview, 'It begins.');
  assert.deepEqual(detail.seasons[0].episodes.map((e: { still: string; runtime: number }) => [e.still, e.runtime]), [['/e1.jpg', 50], ['/e2.jpg', 50]]);

  // alice finishes episode 1 and starts episode 2.
  const [e1, e2] = detail.seasons[0].episodes.map((e: { id: string }) => e.id);
  const t = Date.now() - 3_600_000;
  for (const [unit, pos, i] of [[e1, 2_900_000, 0], [e2, 600_000, 1]] as const) {
    for (const [state, p, at] of [['playing', 0, t + i * 4e6], ['stopped', pos, t + i * 4e6 + pos]] as const) {
      await db.query(`insert into play_event (server_id, session, item_key, account, account_name, media_type, title, work_id, unit_id, state, position_ms, duration_ms, at)
        values ($1, $2, $3, '21', 'alice', 'episode', 'Ep', $4, $5, $6, $7, 3000000, $8)`, [row.id, `s-${unit}`, `k-${unit}`, show, unit, state, p, new Date(at)]);
    }
  }
  await refreshPlays(db);
  const w = (await app.inject({ method: 'GET', url: `/api/works/${show}/episode-watchers`, headers: admin })).json();
  assert.deepEqual(w.map((x: { unitId: string; name: string; finished: boolean }) => [x.unitId, x.name, x.finished]), [[e2, 'alice', false], [e1, 'alice', true]]);
});

test('one person’s streams are counted together, in Muse and on every connected server', { skip }, async () => {
  const people = (await db.query<{ id: string; username: string }>(`select id, username from app_user`)).rows;
  const aliceId = people.find((p) => p.username === 'alice')!.id;
  await db.query(`update app_user set jellyfin_id = 'jf-alice' where id = $1`, [aliceId]);
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'alicepassword' } }));
  const file = (await db.query(`insert into file (work_id, path, size) values ($1, '/films/dune.mkv', 1000) returning id`, [dune])).rows[0].id;
  const start = async (device: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/playback/sessions', headers: alice, payload: { fileId: file, device: { id: device } } });
    return { status: r.statusCode, body: r.json() as { id: string; error?: string; code?: string } };
  };
  const policy = (p: object) => setSetting(db, 'playback.policy', p);
  const ended: string[] = [];
  const plex = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).pathname.includes('terminate')) { ended.push(new URL(String(input)).searchParams.get('sessionId')!); return new Response(''); }
    const r = await fakePlex(input, init);
    if (new URL(String(input)).pathname !== '/status/sessions') return r;
    const body = await r.json() as { MediaContainer: { Metadata: { sessionKey: string }[] } };
    return Response.json({ MediaContainer: { Metadata: body.MediaContainer.Metadata.map((m) => ({ ...m, Session: { id: `s${m.sessionKey}`, location: 'lan', bandwidth: 1 } })) } });
  }) as typeof fetch;
  const w = new ServerActivity(db, row, plex);
  sessions = [{ key: '31', rk: '10', user: '21', name: 'alice', state: 'playing', pos: 0 }];
  await w.poll();

  // Her own limit: what plays on Plex takes the one place.
  await db.query(`update app_user set playback = '{"maxStreams": 1}' where id = $1`, [aliceId]);
  assert.deepEqual([(await start('tv')).status, (await start('tv')).body.code], [429, 'stream-limit']);
  await db.query(`update app_user set playback = '{}' where id = $1`, [aliceId]);

  // The server-wide limit: a dry run only writes it down.
  await policy({ concurrentLimit: 1, enforceConcurrent: true, dryRun: true });
  const first = await start('tv');
  assert.equal(first.status, 201);
  assert.equal((await db.query(`select 1 from activity where message like '[Dry run] Would not have let alice start%'`)).rowCount, 1);
  await policy({ concurrentLimit: 2, enforceConcurrent: true, dryRun: false });
  assert.equal((await start('tv')).status, 201, 'the same player starting again replaces its own');
  const refused = await start('phone');
  assert.deepEqual([refused.status, refused.body.error], [429, 'You already have 2 streams playing, the most this server allows one person (1 on Plex, Jellyfin or Emby). Stop one to play here.']);
  await policy({ concurrentLimit: 2, enforceConcurrent: true, dryRun: false, exemptUserIds: [aliceId] });
  assert.equal((await start('phone')).status, 201, 'someone who is never stopped');
  await db.query(`update playback_session set stopped_at = now() where player->>'id' = 'phone'`);

  // The other way: with one stream on Plex and one in Muse, a second on Plex is the one stopped.
  await policy({ concurrentLimit: 2, enforceConcurrent: true, dryRun: false });
  sessions = [...sessions, { key: '32', rk: '201', user: '21', name: 'alice', state: 'playing', pos: 0, type: 'episode' }];
  await w.poll();
  assert.deepEqual(ended, ['s32']);
  // Stopped, it counts for nothing; an app that ignores the stop and plays on counts again after a minute.
  assert.equal(streamsOnServers(['21']), 1);
  for (const l of w.active.values()) if (l.endedAt) l.endedAt -= 61_000;
  await w.poll();
  assert.equal(streamsOnServers(['21']), 2);
  // Music is not a stream to limit, and a Muse session gone quiet (the app crashed, and she went on in Plex) does not count.
  sessions = [sessions[0]!, { key: '34', rk: '10', user: '21', name: 'alice', state: 'playing', pos: 0, type: 'track' }];
  await w.poll();
  assert.deepEqual([ended, streamsOnServers(['21'])], [['s32'], 1]);
  await db.query(`update playback_session set updated_at = now() - interval '2 minutes' where stopped_at is null`);
  sessions = [sessions[0]!, { key: '35', rk: '201', user: '21', name: 'alice', state: 'playing', pos: 0, type: 'episode' }];
  await w.poll();
  assert.deepEqual(ended, ['s32']);
  await db.query(`update playback_session set updated_at = now() where stopped_at is null`);
  sessions = [sessions[0]!];
  await w.poll();
  // Reading a film without ever starting a session is not a way round the limit.
  const someone = (roles: string[], uid = aliceId) => ({ id: uid, roles }) as never;
  assert.deepEqual([await streamsAreCounted(db, someone([])), await streamsAreCounted(db, someone(['admin']))], [true, true]);
  // Someone else on the same server is not counted with her, and a server that is gone counts for nothing.
  sessions = [sessions[0]!, { key: '33', rk: '10', user: '77', name: 'bo', state: 'playing', pos: 0 }];
  await w.poll();
  assert.deepEqual(ended, ['s32']);
  assert.equal((await start('phone')).status, 429);
  assert.deepEqual([streamsOnServers(['21']), streamsOnServers(['21'], undefined, Date.now() + 4 * 60_000)], [1, 0], 'a server that stopped answering counts for nothing');
  w.stop();
  assert.equal((await start('phone')).status, 201);
  // Music in Muse is left out as well.
  await db.query(`update playback_session set stopped_at = now() where stopped_at is null`);
  await policy({ concurrentLimit: 1, enforceConcurrent: true, dryRun: false });
  const track = (await db.query(`with w as (insert into work (kind, title, added_at) values ('album', 'Field recordings', now()) returning id) insert into file (work_id, path, size) select id, '/music/a.flac', 10 from w returning id`)).rows[0].id;
  const song = () => app.inject({ method: 'POST', url: '/api/playback/sessions', headers: alice, payload: { fileId: track, device: { id: 'speaker' } } });
  assert.equal((await song()).statusCode, 201);
  assert.equal((await start('tv')).status, 201);
  assert.equal((await song()).statusCode, 201);
  await db.query(`update playback_session set stopped_at = now() where stopped_at is null`);
  // Stopped on Plex a moment ago, and Muse has not heard yet: it looks again before it says no.
  sessions = [{ key: '40', rk: '10', user: '21', name: 'alice', state: 'playing', pos: 0 }];
  const stop = startActivity(db, plex);
  for (let i = 0; i < 100 && !streamsOnServers(['21']); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal((await start('tv')).status, 429);
  sessions = [];
  assert.equal((await start('tv')).status, 201);
  stop();
});
