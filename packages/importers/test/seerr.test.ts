import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSeerr, rolesFromPermissions, summarize, type SeerrInput } from '../src/index.ts';
import { fixture } from './helpers.ts';

const base = () => fixture<SeerrInput>('seerr');

test('detects Overseerr; status 6 means deleted, not excluded', () => {
  const plan = readSeerr(base());
  assert.equal(plan.source.app, 'overseerr');
  assert.equal(plan.source.url, 'https://requests.example.com');
  assert.deepEqual(plan.exclusions, []);
  assert.equal(plan.watchlist, undefined);
});

test('detects Seerr by its blocklist table; status 6 becomes an exclusion, merged with blocklist rows', () => {
  const input = base();
  input.rows.blocklist = [
    { id: 1, mediaType: 'movie', title: 'The Fast and the Furious', tmdbId: 9799, userId: 1, mediaId: 3 },
    { id: 2, mediaType: 'tv', title: 'Some Show', tmdbId: 1399, userId: 1, mediaId: null },
  ];
  input.rows.watchlist = [{ id: 1, ratingKey: 'x', mediaType: 'movie', title: 'Arrival', tmdbId: 329865, requestedById: 2, mediaId: 4 }];
  const plan = readSeerr(input);
  assert.equal(plan.source.app, 'seerr');
  assert.deepEqual(plan.exclusions, [
    [{ provider: 'tmdb', namespace: 'movie', value: '9799' }],
    [{ provider: 'tmdb', namespace: 'tv', value: '1399' }],
  ]);
  assert.deepEqual(plan.watchlist, [{ user: 2, kind: 'movie', title: 'Arrival', aliases: [{ provider: 'tmdb', namespace: 'movie', value: '329865' }] }]);
});

test('Seerr with an empty blacklist table still maps status 6 to an exclusion', () => {
  const input = base();
  input.rows.blacklist = [];
  const plan = readSeerr(input);
  assert.equal(plan.source.app, 'seerr');
  assert.deepEqual(plan.exclusions, [[{ provider: 'tmdb', namespace: 'movie', value: '9799' }]]);
});

test('permission bitmask maps to roles', () => {
  assert.deepEqual(rolesFromPermissions(2), ['admin']);
  assert.deepEqual(rolesFromPermissions(4194464), ['request', 'auto_approve', 'create_issues']);
  assert.deepEqual(rolesFromPermissions(1180720), ['manage_requests', 'request', 'request_4k', 'auto_approve_4k_tv', 'manage_issues']);
  assert.deepEqual(rolesFromPermissions(0), []);
});

test('users: names, plex ids, roles; no tokens carried over', () => {
  const plan = readSeerr(base());
  const [owner, kid, mod] = plan.users;
  assert.deepEqual(owner, {
    sourceId: 1, displayName: 'owner', email: 'owner@example.com', username: undefined, plexId: 1234567, plexUsername: 'owner',
    jellyfinUserId: undefined, roles: ['admin'], permissions: 2, createdAt: '2022-01-01 00:00:00',
  });
  assert.equal(kid!.displayName, 'Kiddo');
  assert.equal(kid!.plexId, undefined);
  assert.ok(mod!.roles.includes('manage_requests'));
  assert.ok(!JSON.stringify(plan).includes('secret-token'));
  assert.match(plan.warnings[0]!, /sign-in tokens are not imported/);
});

test('requests: status, availability, 4k, seasons, missing media', () => {
  const plan = readSeerr(base());
  const byId = new Map(plan.requests.map((r) => [r.sourceId, r]));
  assert.equal(byId.get(1)!.status, 'available', 'approved + media available');
  assert.deepEqual(byId.get(1)!.aliases, [
    { provider: 'tmdb', namespace: 'movie', value: '438631' },
    { provider: 'imdb', namespace: 'movie', value: 'tt1160419' },
  ]);
  const tv = byId.get(2)!;
  assert.equal(tv.kind, 'series');
  assert.equal(tv.status, 'pending');
  assert.deepEqual(tv.seasons, [1, 2]);
  assert.deepEqual(tv.aliases, [
    { provider: 'tmdb', namespace: 'tv', value: '63639' },
    { provider: 'tvdb', namespace: 'series', value: '280619' },
  ]);
  assert.equal(byId.get(3)!.status, 'declined');
  assert.equal(byId.get(4)!.is4k, true);
  assert.equal(byId.get(4)!.status, 'approved', '4k checks status4k, which is pending');
  assert.equal(byId.get(4)!.requestedBy, 1);
  assert.equal(byId.has(5), false);
  assert.match(plan.warnings.join('\n'), /Request 5 points at media that no longer exists/);
});

test('postgres-style rows: booleans and Date objects', () => {
  const input = base();
  input.rows.media_request = [{ id: 9, status: 5, type: 'movie', is4k: true, mediaId: 1, requestedById: 1, createdAt: new Date('2024-01-02T03:04:05Z') }];
  const [r] = readSeerr(input).requests;
  assert.equal(r!.is4k, true);
  assert.equal(r!.status, 'available');
  assert.equal(r!.createdAt, '2024-01-02T03:04:05.000Z');
});

test('issues with comments; season 0 means whole show', () => {
  const plan = readSeerr(base());
  const [audio, subs] = plan.issues;
  assert.equal(audio!.type, 'audio');
  assert.equal(audio!.status, 'open');
  assert.equal(audio!.kind, 'series');
  assert.equal(audio!.season, 1);
  assert.equal(audio!.episode, 3);
  assert.deepEqual(audio!.comments.map((c) => c.message), ['No sound after the intro', 'Replaced the file']);
  assert.equal(subs!.type, 'subtitles');
  assert.equal(subs!.status, 'resolved');
  assert.equal(subs!.season, undefined);
  assert.deepEqual(summarize(plan).counts, { users: 3, requests: 4, issues: 2 });
});
