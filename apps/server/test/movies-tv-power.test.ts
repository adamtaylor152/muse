import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { DEFAULT_REQUEST_RULES, evaluateRequestRule } from '../src/movies-tv-power.ts';

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const url = process.env.DATABASE_URL;

test('evaluateRequestRule enforces rating floor, genre blocks, 4K policy, monthly budgets, and role exemptions', () => {
  const cfg = {
    ...DEFAULT_REQUEST_RULES,
    enabled: true,
    minRating: 7.0,
    maxReleaseAgeYears: 15,
    blockedGenres: ['Horror'],
    allow4kAutoApprove: false,
    monthlyBudget: 5,
  };

  assert.equal(evaluateRequestRule(cfg, { rating: 8.2, year: 2024, genres: ['Sci-Fi'], is4k: false }, 2, ['request'], 2026).decision, 'auto_approve');
  assert.equal(evaluateRequestRule(cfg, { rating: 6.1, year: 2024, genres: ['Sci-Fi'], is4k: false }, 2, ['request'], 2026).decision, 'manual_review');
  assert.equal(evaluateRequestRule(cfg, { rating: 8.0, year: 2024, genres: ['Horror'], is4k: false }, 2, ['request'], 2026).decision, 'manual_review');
  assert.equal(evaluateRequestRule(cfg, { rating: 8.5, year: 2024, genres: ['Drama'], is4k: true }, 2, ['request'], 2026).decision, 'manual_review');
  assert.equal(evaluateRequestRule(cfg, { rating: 8.5, year: 2024, genres: ['Drama'], is4k: false }, 5, ['request'], 2026).decision, 'over_budget');
  // Admins are exempt from budget and manual review
  assert.equal(evaluateRequestRule(cfg, { rating: 4.0, year: 1990, genres: ['Horror'], is4k: true }, 99, ['admin'], 2026).decision, 'auto_approve');
});

test('Household activity feed, request rules & budget, and completed TV season-pack upgrades work end-to-end', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_mtvp_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    const { rows: [admin] } = await db.query<{ id: string }>(
      `insert into app_user (username, password_hash, roles, api_key) values ('admin', $1, '{admin}', $2) returning id`,
      [pw, hashToken('key-admin')],
    );
    const { rows: [member] } = await db.query<{ id: string }>(
      `insert into app_user (username, password_hash, roles, api_key) values ('sarah', $1, '{request}', $2) returning id`,
      [pw, hashToken('key-sarah')],
    );

    // Seed a movie rating, watchlist item, and a completed 3-episode TV season with loose episode files
    const { rows: [movie] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status) values ('movie', 'Arrival', 2016, now(), 'active') returning id`,
    );
    await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, 10)`, [member!.id, movie!.id]);
    await db.query(
      `insert into watchlist_item (user_id, type, tmdb_id, title, year) values ($1, 'movie', 329865, 'Arrival', 2016)`,
      [admin!.id],
    );

    const { rows: [series] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status) values ('series', 'Severance', 2022, now(), 'active') returning id`,
    );
    for (let ep = 1; ep <= 3; ep++) {
      const { rows: [u] } = await db.query<{ id: string }>(
        `insert into unit (work_id, kind, title, air_date, numbering)
         values ($1, 'episode', $2, '2022-03-01', $3::jsonb) returning id`,
        [series!.id, `Episode ${ep}`, JSON.stringify({ aired: { season: 1, episode: ep } })],
      );
      await db.query(
        `insert into file (work_id, unit_ids, path, size, facts)
         values ($1, array[$2::uuid], $3, 1500000000, '{"seasonPack":false}'::jsonb)`,
        [series!.id, u!.id, `/tv/Severance/Season 01/S01E0${ep}.mkv`],
      );
    }

    const app = await buildApp({ db });

    // 1. Household activity feed returns both rating & watchlist events
    const feed = (await app.inject({ method: 'GET', url: '/api/household/activity', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.ok(feed.items.length >= 2);
    assert.ok(feed.items.some((i: { kind: string; username: string }) => i.kind === 'rated' && i.username === 'sarah'));
    assert.ok(feed.items.some((i: { kind: string; username: string }) => i.kind === 'watchlisted' && i.username === 'admin'));

    // 2. Request rules settings + budget readout + dry-run evaluator
    const putRules = await app.inject({
      method: 'PUT',
      url: '/api/settings/request-rules',
      headers: { 'x-api-key': 'key-admin' },
      payload: { enabled: true, minRating: 7.5, monthlyBudget: 3, blockedGenres: ['Horror'], autoSeasonPackUpgrades: true },
    });
    assert.equal(putRules.statusCode, 200);
    assert.equal(putRules.json().monthlyBudget, 3);

    const budget = (await app.inject({ method: 'GET', url: '/api/me/request-budget', headers: { 'x-api-key': 'key-sarah' } })).json();
    assert.equal(budget.monthlyBudget, 3);
    assert.equal(budget.remaining, 3);
    assert.equal(budget.exempt, false);

    const evalPass = (await app.inject({
      method: 'POST',
      url: '/api/requests/evaluate-rule',
      headers: { 'x-api-key': 'key-admin' },
      payload: { rating: 8.1, year: 2024, genres: ['Sci-Fi'], is4k: false, userRoles: ['request'], userMonthCount: 1 },
    })).json();
    assert.equal(evalPass.decision, 'auto_approve');

    // 3. Completed TV Season-Pack candidate detection & upgrade queuing
    const cands1 = (await app.inject({ method: 'GET', url: '/api/tv/season-pack-candidates', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(cands1.candidates.length, 1);
    assert.equal(cands1.candidates[0].title, 'Severance');
    assert.equal(cands1.candidates[0].season, 1);

    const upg = (await app.inject({
      method: 'POST',
      url: `/api/tv/season-pack-upgrade/${series!.id}/1`,
      headers: { 'x-api-key': 'key-admin' },
    })).json();
    assert.equal(upg.ok, true);
    assert.equal(upg.season, 1);

    const { rows: jobs } = await db.query<{ payload: { workId?: string; season?: number; seasonPack?: boolean } }>(
      `select payload from job where kind = 'search-work'`,
    );
    assert.ok(jobs.some((j) => j.payload.workId === series!.id && j.payload.season === 1 && j.payload.seasonPack === true));

    // Once queued, it no longer appears as an un-upgraded candidate
    const cands2 = (await app.inject({ method: 'GET', url: '/api/tv/season-pack-candidates', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(cands2.candidates.length, 0);

    await app.close();
  } finally {
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();
  }
});
