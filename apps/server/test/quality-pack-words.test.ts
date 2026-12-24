import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILTIN_QUALITY_PACKS, normalizePack } from '../src/quality-packs.ts';

test('a rule set Muse ships keeps Muse’s words when the aggregator sends its own; rules and unknown sets pass through', () => {
  const own = BUILTIN_QUALITY_PACKS[0]!;
  const rule = own.target.customRules![0]!;
  const sent = normalizePack({
    id: own.id, name: 'THEIR NAME', tagline: 'their tagline', description: 'their description', highlights: ['Tier-1 groups'], version: '9',
    target: { ...own.target, name: 'THEIR NAME', customRules: [{ ...rule, rule: 'avoid', label: 'THEIR LABEL' }, { pattern: 'x', rule: 'prefer', label: 'Only theirs' }] },
  }, '1')!;
  assert.deepEqual([sent.name, sent.tagline, sent.description, sent.highlights, sent.target.name], [own.name, own.tagline, own.description, own.highlights, own.target.name]);
  assert.equal(sent.version, '9');
  assert.deepEqual(sent.target.customRules, [{ ...rule, rule: 'avoid' }, { pattern: 'x', rule: 'prefer', label: 'Only theirs' }]);
  const other = normalizePack({ id: 'someone-elses', name: 'Their set', highlights: ['a'], target: { ...own.target, name: 'Their set' } }, '1')!;
  assert.deepEqual([other.name, other.highlights, other.target.name], ['Their set', ['a'], 'Their set']);
});
