import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@muse/parser';
import { evaluate, type QualityTarget } from '../src/index.ts';

test('parser detects Dolby Vision Profile 5 (no HDR10 fallback) vs hybrid DV+HDR10/Profile 8 safely', () => {
  const p5WebDl = parse('Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.H.265-FLUX');
  assert.equal(p5WebDl.dvProfile5, true);

  const explicitP5 = parse('Movie.2024.2160p.WEB-DL.DoVi.Profile.5.H.265-GRP');
  assert.equal(explicitP5.dvProfile5, true);

  const hybridHdr10 = parse('Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR10.H.265-FLUX');
  assert.equal(hybridHdr10.dvProfile5, false);

  const hybridHdr = parse('Movie.2024.2160p.UHD.BluRay.Remux.DV.HDR.HEVC-FraMeSToR');
  assert.equal(hybridHdr.dvProfile5, false);

  const profile8 = parse('Movie.2024.2160p.WEB-DL.DV.P8.H.265-GRP');
  assert.equal(profile8.dvProfile5, false);
});

test('Quality Target dvNoHdr never blocks Profile 5 and avoid ranks DV+HDR10 above Profile 5', () => {
  const blockTarget: QualityTarget = {
    name: '4K Safe HDR',
    resolutions: { '2160p': 'must' },
    hdr: { dv: 'prefer', hdr10: 'prefer', dvNoHdr: 'never' },
    criteriaOrder: ['resolution', 'hdr', 'source'],
  };

  const p5Title = 'Oppenheimer.2023.2160p.WEB-DL.DV.DDP5.1.H.265-FLUX';
  const hybridTitle = 'Oppenheimer.2023.2160p.WEB-DL.DV.HDR10.DDP5.1.H.265-FLUX';

  const resP5 = evaluate({ release: parse(p5Title), title: p5Title }, blockTarget);
  assert.equal(resP5.accepted, false);
  assert.ok(resP5.rejections.some((r) => r.includes('Profile 5')));

  const resHybrid = evaluate({ release: parse(hybridTitle), title: hybridTitle }, blockTarget);
  assert.equal(resHybrid.accepted, true);

  const avoidTarget: QualityTarget = {
    ...blockTarget,
    hdr: { dv: 'prefer', hdr10: 'prefer', dvNoHdr: 'avoid' },
  };
  const avoidP5 = evaluate({ release: parse(p5Title), title: p5Title }, avoidTarget);
  const avoidHybrid = evaluate({ release: parse(hybridTitle), title: hybridTitle }, avoidTarget);
  assert.equal(avoidP5.accepted, true);
  assert.equal(avoidHybrid.accepted, true);
  assert.ok(avoidHybrid.sortKey[1]! > avoidP5.sortKey[1]!);
});
