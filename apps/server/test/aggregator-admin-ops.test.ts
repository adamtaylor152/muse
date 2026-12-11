import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.ts';
import { testDb } from './db.ts';

test('Aggregator admin ops proxies installs list/unflag/revoke, digest, and art/evict refresh targets', async () => {
  const { db, drop } = await testDb('aggregator_admin_ops');
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const prevToken = process.env.MUSE_AGGREGATOR_ADMIN_TOKEN;
  process.env.MUSE_AGGREGATOR_ADMIN_TOKEN = 'agg-secret-test';
  try {
    const app = buildApp({
      db,
      aggregator: 'https://agg.example.test',
      fetch: async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        calls.push({ method, url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (u.endsWith('/v1/admin/installs')) {
          return new Response(JSON.stringify({ flagged: [{ id: 'inst-abc', reason: 'scrape', revoked: false, flaggedAt: '2026-12-11T12:00:00Z' }], revoked: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.endsWith('/v1/admin/installs/inst-abc/unflag')) {
          return new Response(JSON.stringify({ ok: true, id: 'inst-abc', unflagged: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.endsWith('/v1/admin/installs/inst-abc/revoke')) {
          return new Response(JSON.stringify({ ok: true, id: 'inst-abc', revoked: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/v1/admin/digest')) {
          return new Response(JSON.stringify({ ok: true, sent: true, content: 'digest' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.endsWith('/v1/admin/refresh')) {
          return new Response(JSON.stringify({ ok: true, target: JSON.parse(String(init?.body)).target }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const list = await app.inject({ method: 'GET', url: '/api/system/aggregator/installs' });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().flagged[0].id, 'inst-abc');

    const unf = await app.inject({ method: 'POST', url: '/api/system/aggregator/installs/inst-abc/unflag' });
    assert.equal(unf.statusCode, 200);
    assert.equal(unf.json().unflagged, true);

    const rev = await app.inject({ method: 'POST', url: '/api/system/aggregator/installs/inst-abc/revoke', payload: { reason: 'manual' } });
    assert.equal(rev.statusCode, 200);
    assert.equal(rev.json().revoked, true);

    const dig = await app.inject({ method: 'POST', url: '/api/system/aggregator/digest?dryRun=1' });
    assert.equal(dig.statusCode, 200);
    assert.equal(dig.json().ok, true);

    const warm = await app.inject({ method: 'POST', url: '/api/system/aggregator/refresh', payload: { target: 'art' } });
    assert.equal(warm.statusCode, 200);
    assert.equal(warm.json().target, 'art');

    const evict = await app.inject({ method: 'POST', url: '/api/system/aggregator/refresh', payload: { target: 'evict' } });
    assert.equal(evict.statusCode, 200);
    assert.equal(evict.json().target, 'evict');

    assert.ok(calls.some((c) => c.url.endsWith('/v1/admin/installs')));
    assert.ok(calls.some((c) => c.url.endsWith('/v1/admin/digest?dryRun=1')));
    await app.close();
  } finally {
    if (prevToken === undefined) delete process.env.MUSE_AGGREGATOR_ADMIN_TOKEN;
    else process.env.MUSE_AGGREGATOR_ADMIN_TOKEN = prevToken;
    await drop();
  }
});
