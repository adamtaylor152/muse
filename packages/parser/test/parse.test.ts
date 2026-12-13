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

test('parse handles 4-digit year seasons, split-letter episodes, single-digit NxN, Season/Episode words, and HDRip', () => {
  const yearSeason = parse('Quiz Show - S2023E01 - Annual Special HDTV-1080p.mkv');
  assert.equal(yearSeason.season, 2023);
  assert.deepEqual(yearSeason.episodes, [1]);
  assert.equal(yearSeason.title, 'Quiz Show');

  const splitLetter = parse('Cartoon Show - S04E03b - Holiday Part 2.mkv');
  assert.equal(splitLetter.season, 4);
  assert.deepEqual(splitLetter.episodes, [3]);

  const singleNxn = parse('8x3 The Intervention.mkv');
  assert.equal(singleNxn.season, 8);
  assert.deepEqual(singleNxn.episodes, [3]);

  const rangeNxn = parse('Comedy Show 2x05-06.mkv');
  assert.equal(rangeNxn.season, 2);
  assert.deepEqual(rangeNxn.episodes, [5, 6]);

  const seasonWord = parse('Adventure Show Season 3 Episode 12 1080p.mkv');
  assert.equal(seasonWord.season, 3);
  assert.deepEqual(seasonWord.episodes, [12]);
  assert.equal(seasonWord.title, 'Adventure Show');

  const epWord = parse('Classic Toon - Ep. 04 - Finale (480p - DVDRip).mkv');
  assert.deepEqual(epWord.absoluteEpisodes, [4]);
  assert.equal(epWord.title, 'Classic Toon');

  const hdrip = parse('Future City 2049.HDRip.XviD.AC3-GRP.avi');
  assert.equal(hdrip.title, 'Future City 2049');
  assert.equal(hdrip.source, 'webrip');
  assert.equal(hdrip.videoCodec, 'xvid');
});
