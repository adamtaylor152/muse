import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { parse } from '@muse/parser';
import { applyChanges, feedSync, reportRuleTags } from '../src/changes.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('changes')); });
after(async () => { if (url) await drop(); });

const work = async (title: string, alias: [string, string, string], withFile?: string) => {
  const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ('series', $1, now()) returning id`, [title]);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4)`, [...alias, w.id]);
  if (withFile) await db.query(`insert into file (work_id, path, size) values ($1, $2, 1)`, [w.id, withFile]);
  return w.id as string;
};

test('a TVDB merge of two library titles becomes one card, and the merge can be undone', { skip }, async () => {
  const dupe = await work('Night Harbour', ['tvdb', 'series', '1001'], '/tv/a.mkv');
  const keep = await work('Night Harbor', ['tvdb', 'series', '2002'], '/tv/b.mkv');
  const app = buildApp({ db });

  // Through the feed protocol.
  const feed = (async () => Response.json({ events: [{ kind: 'redirected', provider: 'tvdb', namespace: 'series', value: '1001', redirectTo: '2002', at: 0 }], cursor: '7', more: false })) as unknown as typeof fetch;
  assert.equal(await feedSync(db, 'http://feed', feed), 1);
  const lib = (await app.inject({ url: '/api/library' })).json();
  assert.deepEqual(lib.map((e: { id: string }) => e.id), [keep], 'one card');
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [keep])).rows[0].n, 2, 'files moved over');
  assert.deepEqual((await db.query(`select status, redirect_to from external_id where value = '1001'`)).rows[0], { status: 'redirected', redirect_to: '2002' });

  const merged = (await app.inject({ url: '/api/activity' })).json().find((a: { kind: string }) => a.kind === 'merged');
  assert.ok(merged.undoable);
  assert.equal((await app.inject({ method: 'POST', url: `/api/activity/${merged.id}/undo` })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/library' })).json().length, 2, 'split again');
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [dupe])).rows[0].n, 1);
  await app.close();
});

test('upstream deletes never touch files: works go to Needs attention, episodes are orphaned', { skip }, async () => {
  const id = await work('Gone Show', ['tmdb', 'tv', '999'], '/tv/gone.mkv');
  const { rows: [u] } = await db.query(`insert into unit (work_id, kind) values ($1, 'episode') returning id`, [id]);
  await db.query(`insert into external_id (provider, namespace, value, unit_id) values ('tvdb', 'episode', '55', $1)`, [u.id]);
  await applyChanges(db, [
    { kind: 'deleted', provider: 'tmdb', namespace: 'tv', value: '999', at: 0 },
    { kind: 'deleted', provider: 'tvdb', namespace: 'episode', value: '55', at: 0 },
    { kind: 'deleted', provider: 'tmdb', namespace: 'tv', value: 'not-ours', at: 0 },
  ]);
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [id])).rows[0].n, 1);
  assert.equal((await db.query(`select status from unit where id = $1`, [u.id])).rows[0].status, 'orphaned');
  const { rows } = await db.query(`select title, actions from attention where kind = 'metadata-deleted'`);
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /TMDB removed Gone Show/);
  assert.equal(rows[0].actions[0].action, 'rematch');
});

test('feed sync takes a newer attribute pack, keeps it, and the parser uses it', { skip }, async () => {
  let version = 3;
  const feed = (async (input: string) => String(input).endsWith('/packs/attributes')
    ? Response.json({ version, streamingServices: ['MUBI'] })
    : Response.json({ events: [], cursor: '7', more: false })) as unknown as typeof fetch;
  await feedSync(db, 'http://feed', feed);
  assert.equal((await db.query(`select value->>'version' as v from setting where key = 'pack.attributes'`)).rows[0].v, '3');
  assert.equal(parse('Film.2020.1080p.MUBI.WEB-DL-GRP').streamingService, 'MUBI');
  version = 2;
  await feedSync(db, 'http://feed', feed);
  assert.equal((await db.query(`select value->>'version' as v from setting where key = 'pack.attributes'`)).rows[0].v, '3', 'never goes back');
});

test('custom-rule patterns go to the feed only when shared, and each only once', { skip }, async () => {
  await db.query(`insert into quality_target (name, config) values ('Rules', $1)`, [{ name: 'Rules', criteriaOrder: [], customRules: [{ pattern: '\\bAV1F\\b', rule: 'prefer' }] }]);
  const posts: string[][] = [];
  const feed = (async (_: string, init?: RequestInit) => { posts.push(JSON.parse(String(init!.body)).patterns); return Response.json({ ok: true }); }) as unknown as typeof fetch;
  await reportRuleTags(db, 'http://feed', feed);
  assert.equal(posts.length, 0, 'off by default');
  await db.query(`insert into setting (key, value) values ('shareRuleTags', 'true')`);
  await reportRuleTags(db, 'http://feed', feed);
  await reportRuleTags(db, 'http://feed', feed);
  assert.deepEqual(posts, [['\\bAV1F\\b']]);
});

test('a reordered series re-syncs its episodes', { skip }, async () => {
  const id = await work('Reorder Show', ['tvdb', 'series', '3003']);
  await applyChanges(db, [{ kind: 'reordered', provider: 'tvdb', namespace: 'series', value: '3003', at: 0 }]);
  assert.equal((await db.query(`select count(*)::int as n from job where kind = 'sync-episodes' and payload->>'workId' = $1`, [id])).rows[0].n, 1);
});

test('installs without a feed use the pack shipped with MUSE, including its group lists', { skip }, async () => {
  await db.query(`delete from setting where key = 'pack.attributes'`);
  const app = buildApp({ db });
  const lists = (await app.inject({ url: '/api/quality/group-lists' })).json();
  assert.ok(lists.web.trusted.length > 10 && lists['low-quality'].blocked.length > 10);
  assert.ok(lists.web.trusted.every((g: string) => /^[A-Za-z0-9][A-Za-z0-9._&+-]*$/.test(g)));
  await app.close();
});
