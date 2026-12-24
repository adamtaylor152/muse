import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate, GateFull } from '../src/gate.ts';

test('a gate runs so many at once, queues so many, and refuses the rest', async () => {
  const run = gate(2, 1);
  let running = 0, most = 0;
  const release: (() => void)[] = [];
  const work = () => run(async () => { most = Math.max(most, ++running); await new Promise<void>((r) => release.push(r)); running--; return 'done'; });
  const [a, b, c] = [work(), work(), work()];
  await assert.rejects(work(), GateFull, 'two running and one waiting: the fourth is refused at once');
  await new Promise((r) => setImmediate(r));
  assert.equal(release.length, 2, 'the third has not started');
  release.shift()!();
  await a;
  await new Promise((r) => setImmediate(r));
  assert.equal(release.length, 2, 'the third took the place that came free');
  release.forEach((r) => r());
  assert.deepEqual([await b, await c, most], ['done', 'done', 2]);
});

test('a place is given back when the work throws, and nobody waits past the time allowed', async () => {
  const one = gate(1, 5, 30);
  await assert.rejects(one(async () => { throw new Error('no'); }), /no/);
  assert.equal(await one(async () => 'the only place is free again'), 'the only place is free again');
  let free!: () => void;
  const held = one(() => new Promise<void>((r) => { free = r; }));
  await assert.rejects(one(async () => 'late'), GateFull, 'gave up waiting after 30 ms');
  free();
  await held;
  assert.equal(await one(async () => 'and the queue is not left holding the one that gave up'), 'and the queue is not left holding the one that gave up');
});
