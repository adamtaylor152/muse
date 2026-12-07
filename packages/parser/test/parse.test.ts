import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from '../src/index.ts';

type Fixture = { name: string; expect: Record<string, unknown> };
const fixtures: Fixture[] = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
const GATE = 0.98;

// Each fixture checks only the fields it lists; `null` means "must be absent". Hard names may join the corpus
// before they parse right: the gate is accuracy per attribute, and every miss is listed.
test(`parser accuracy is at least ${GATE * 100}% for every attribute`, (t) => {
  const score = new Map<string, { ok: number; total: number }>();
  const misses: string[] = [];
  for (const { name, expect } of fixtures) {
    const got = parse(name) as Record<string, unknown>;
    for (const [field, want] of Object.entries(expect)) {
      const s = score.get(field) ?? { ok: 0, total: 0 };
      s.total++;
      if (isDeepStrictEqual(got[field], want ?? undefined)) s.ok++;
      else misses.push(`${field} of "${name}": got ${JSON.stringify(got[field])}, want ${JSON.stringify(want)}`);
      score.set(field, s);
    }
  }
  const rows = [...score].sort(([a], [b]) => a.localeCompare(b)).map(([field, s]) => `${field.padEnd(18)} ${((s.ok / s.total) * 100).toFixed(1).padStart(5)}%  (${s.ok}/${s.total})`);
  t.diagnostic(`${fixtures.length} names`);
  for (const line of [...rows, ...misses.map((m) => `miss: ${m}`)]) t.diagnostic(line);
  const below = [...score].filter(([, s]) => s.ok / s.total < GATE).map(([f]) => f);
  assert.deepEqual(below, [], `below the gate:\n${misses.join('\n')}`);
});
