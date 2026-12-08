import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAttributePack, parse } from '../src/index.ts';

test('an attribute pack teaches new service tags and HDR spellings, skips unsafe entries, and replaces the last pack', () => {
  const name = 'Show.S01E01.2160p.MUBI.WEB-DL.HDR10P.H.265-GRP';
  assert.equal(parse(name).streamingService, undefined);
  assert.deepEqual(parse(name).hdr, []);

  applyAttributePack({ version: 1, streamingServices: ['MUBI', 'A|B', '(.*)'], hdrAliases: { hdr10plus: ['HDR10P'], ['bogus' as 'hdr']: ['X'] } });
  assert.equal(parse(name).streamingService, 'MUBI');
  assert.deepEqual(parse(name).hdr, ['hdr10plus']);
  assert.equal(parse('Show.S01E01.1080p.A|B.WEB-DL-GRP').streamingService, undefined, 'regex-like tags are ignored');
  assert.deepEqual(parse('Show.S01E01.2160p.AMZN.WEB-DL.DV.HDR10.H.265-GRP').hdr, ['dv', 'hdr10'], 'built-ins unchanged');

  applyAttributePack({ version: 2 });
  assert.equal(parse(name).streamingService, undefined, 'a newer pack replaces the old one');
});
