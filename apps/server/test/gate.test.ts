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
  // A piece of work that throws gives its place back.
  await assert.rejects(run(async () => { throw new Error('no'); }));
  assert.equal(await run(async () => 'still works'), 'still works');
});
