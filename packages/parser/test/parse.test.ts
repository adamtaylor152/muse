import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from '../src/index.ts';

type Fixture = { name: string; expect: Record<string, unknown> };
const fixtures: Fixture[] = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));

// Each fixture asserts only the fields it lists; `null` means "must be absent".
for (const { name, expect } of fixtures) {
  test(name, () => {
    const got = parse(name) as Record<string, unknown>;
    for (const [field, want] of Object.entries(expect)) {
      assert.deepEqual(got[field], want ?? undefined, `${field} of "${name}"`);
    }
  });
}
