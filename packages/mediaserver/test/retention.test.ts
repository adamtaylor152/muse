import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retentionCandidates } from '../src/index.ts';

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 7);

test('retentionCandidates picks items past the keep window', () => {
  const items = [
    { id: 'old', viewCount: 1, watchedAt: now - 40 * DAY, addedAt: now - 100 * DAY },
    { id: 'recent', viewCount: 1, watchedAt: now - 5 * DAY, addedAt: now - 100 * DAY },
    { id: 'edge', viewCount: 2, watchedAt: new Date(now - 30 * DAY), addedAt: now - 100 * DAY },
    { id: 'unwatched', viewCount: 0, addedAt: now - 365 * DAY },
    { id: 'count-no-date', viewCount: 1, addedAt: now - 365 * DAY },
  ];
  assert.deepEqual(retentionCandidates(items, { keepDaysAfterWatched: 30 }, now), [
    { id: 'old', reason: 'Watched 40 days ago, past the 30-day keep period' },
    { id: 'edge', reason: 'Watched 30 days ago, past the 30-day keep period' },
  ]);
});

test('onlyIfAllUsersWatched requires allUsersWatched === true', () => {
  const items = [
    { id: 'all', viewCount: 3, watchedAt: now - 10 * DAY, addedAt: 0, allUsersWatched: true },
    { id: 'some', viewCount: 1, watchedAt: now - 10 * DAY, addedAt: 0, allUsersWatched: false },
    { id: 'unknown', viewCount: 1, watchedAt: now - 10 * DAY, addedAt: 0 },
  ];
  assert.deepEqual(retentionCandidates(items, { keepDaysAfterWatched: 1, onlyIfAllUsersWatched: true }, new Date(now)), [
    { id: 'all', reason: 'Watched by all users 10 days ago, past the 1-day keep period' },
  ]);
});
