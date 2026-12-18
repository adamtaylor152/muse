import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nzbSizeBytes, torrentSizeBytes } from '../src/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const str = (s: string) => `${Buffer.byteLength(s, 'latin1')}:${s}`;

test('torrentSizeBytes reads single-file, multi-file (padding left out) and v2 file trees', () => {
  assert.equal(torrentSizeBytes(enc(`d8:announce${str('http://t')}4:infod6:lengthi11000000000e4:name${str('a.mkv')}12:piece lengthi16384e6:pieces${str('x'.repeat(20))}ee`)), 11e9);
  const multi = `d4:infod5:filesld6:lengthi700e4:pathl${str('a.mkv')}eed4:attr${str('p')}6:lengthi300e4:pathl${str('.pad')}eed6:lengthi50e4:pathl${str('b.nfo')}eee4:name${str('dir')}ee`;
  assert.equal(torrentSizeBytes(enc(multi)), 750);
  const v2 = `d4:infod9:file treed${str('dir')}d${str('a.mkv')}d0:d6:lengthi2000eee${str('b.srt')}d0:d6:lengthi5eeeee12:meta versioni2eee`;
  assert.equal(torrentSizeBytes(enc(v2)), 2005);
  assert.equal(torrentSizeBytes(enc('not a torrent')), undefined);
  assert.equal(torrentSizeBytes(enc('d4:infod')), undefined, 'truncated');
});

test('nzbSizeBytes sums segments and leaves par2 recovery out', () => {
  const nzb = `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
    <file subject="&quot;show.mkv&quot; yEnc (1/2)"><segments><segment bytes="600000000" number="1">a@b</segment><segment number="2" bytes="400000000">c@d</segment></segments></file>
    <file subject="&quot;show.vol00+01.par2&quot; yEnc (1/1)"><segments><segment bytes="90000000" number="1">e@f</segment></segments></file>
  </nzb>`;
  assert.equal(nzbSizeBytes(nzb), 1e9);
  assert.equal(nzbSizeBytes(enc(nzb)), 1e9);
  assert.equal(nzbSizeBytes('<nzb></nzb>'), undefined);
});
