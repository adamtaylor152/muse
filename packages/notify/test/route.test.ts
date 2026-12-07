import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route, type RouteRule } from '../src/index.ts';

const rules: RouteRule[] = [
  { channelId: 'admin-discord', eventTypes: ['grabbed', 'imported', 'failed', 'request.created', 'health'] },
  { channelId: 'music-ntfy', eventTypes: ['imported'], kinds: ['album'] },
  { channelId: 'alex-push', userIds: ['alex'], eventTypes: ['request.approved', 'request.available', 'request.declined'] },
  { channelId: 'sam-push', userIds: ['sam'], eventTypes: ['request.approved', 'request.available'] },
  { channelId: 'admin-discord', eventTypes: ['imported'] },
];

test('routes by event type and de-duplicates', () => {
  assert.deepEqual(route({ type: 'imported', title: 'A', kind: 'movie' }, rules), ['admin-discord']);
  assert.deepEqual(route({ type: 'health', title: 'Disk low' }, rules), ['admin-discord']);
  assert.deepEqual(route({ type: 'upgraded', title: 'A' }, rules), []);
});

test('kind filter', () => {
  assert.deepEqual(route({ type: 'imported', title: 'A', kind: 'album' }, rules), ['admin-discord', 'music-ntfy']);
  assert.deepEqual(route({ type: 'imported', title: 'A' }, rules), ['admin-discord']);
});

test('requesters only get their own request events', () => {
  assert.deepEqual(route({ type: 'request.available', title: 'A', user: 'alex' }, rules), ['alex-push']);
  assert.deepEqual(route({ type: 'request.available', title: 'A', user: 'sam' }, rules), ['sam-push']);
  assert.deepEqual(route({ type: 'request.available', title: 'A' }, rules), []);
  assert.deepEqual(route({ type: 'request.declined', title: 'A', user: 'sam' }, rules), []);
});
