import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@muse/parser';
import {
  DEFAULT_ORDER, PRESETS, evaluate, isUpgrade, parseMusic, preset, rank, sizeCapMb, testTarget, whatWouldBeatThis,
  type Candidate, type CurrentFile, type QualityTarget,
} from '../src/index.ts';

const GB = 1e9;
const cand = (title: string, extra: Partial<Candidate> = {}): Candidate => ({ release: parse(title), title, ...extra });
const file = (title: string, extra: Partial<CurrentFile> = {}): CurrentFile => ({ release: parse(title), title, ...extra });

const UHD_DV = 'Night.Harbor.S01E01.2160p.AMZN.WEB-DL.DV.HDR10.DDP5.1.Atmos.H.265-FLUX';
const UHD_SDR = 'Night.Harbor.S01E01.2160p.WEB-DL.DDP5.1.H.265-GRP';
const FHD_DV = 'Night.Harbor.S01E01.1080p.WEB-DL.DV.DDP5.1.H.265-GRP';
const FHD_WEB = 'Night.Harbor.S01E01.1080p.WEB-DL.DDP5.1.H.264-NTb';
const FHD_WEBRIP = 'Night.Harbor.S01E01.1080p.WEBRip.x264-GRP';
const HD_HDTV = 'Night.Harbor.S01E01.720p.HDTV.x264-KILLERS';
const REMUX = 'Night.Harbor.2019.2160p.BluRay.REMUX.DV.HDR10.TrueHD.7.1.Atmos-FraMeSToR';

const noScores = (s: string) => assert.doesNotMatch(s, /score|points?\b|\d+\s*pts/i, s);

test('every preset is valid data with a full criteria order', () => {
  assert.deepEqual(Object.values(PRESETS).map((p) => p.name), [
    'Best 4K HDR', '1080p Balanced', 'Small & Fast', 'Archive (Remux)', 'Anime', 'Lossless Music', 'Portable Music',
  ]);
  for (const p of Object.values(PRESETS)) {
    assert.ok(p.criteriaOrder.length > 0);
    for (const k of p.criteriaOrder) assert.ok(DEFAULT_ORDER.includes(k), `${p.name}: ${k}`);
  }
  const copy = preset('best4kHdr');
  copy.resolutions!['720p'] = 'prefer';
  assert.equal(PRESETS.best4kHdr.resolutions['720p'], 'never', 'preset() returns a copy');
});

test('video presets accept and reject what their names promise', () => {
  const cases: [keyof typeof PRESETS, string, boolean][] = [
    ['best4kHdr', UHD_DV, true],
    ['best4kHdr', HD_HDTV, false],
    ['balanced1080p', FHD_WEB, true],
    ['balanced1080p', UHD_DV, false],
    ['balanced1080p', REMUX, false],
    ['smallFast', HD_HDTV, true],
    ['smallFast', UHD_SDR, false],
    ['archiveRemux', REMUX, true],
    ['archiveRemux', UHD_DV, false],
    ['anime', '[SubsPlease] Frieren - 12 (1080p) [ABCD1234].mkv', true],
    ['anime', 'Frieren.S01E12.480p.HDTV.x264-GRP', false],
  ];
  for (const [id, title, ok] of cases) assert.equal(evaluate(cand(title), preset(id)).accepted, ok, `${id}: ${title}`);
});

test('rejections are plain sentences', () => {
  const t: QualityTarget = { ...preset('balanced1080p'), sizeMbPerHour: { max: 3000 } };
  const big = evaluate(cand(FHD_WEB, { sizeBytes: 9.1 * GB }), t, { runtimeMinutes: 120 });
  assert.equal(big.accepted, false);
  assert.deepEqual(big.rejections, ['Larger than your size budget (9.1 GB, budget 6 GB)']);
  assert.equal(big.verdict, 'Rejected: larger than your size budget (9.1 GB, budget 6 GB)');

  const small = evaluate(cand(FHD_WEB, { sizeBytes: 0.2 * GB }), preset('balanced1080p'), { runtimeMinutes: 60 });
  assert.deepEqual(small.rejections, ['Smaller than your size budget (200 MB, at least 300 MB)']);

  const tv = evaluate(cand(HD_HDTV), { name: 't', sources: { hdtv: 'never' }, criteriaOrder: [] });
  assert.deepEqual(tv.rejections, ['This target never accepts HDTV']);

  const remux = evaluate(cand(UHD_DV), preset('archiveRemux'));
  assert.deepEqual(remux.rejections, ['Needs Remux (this release is WEB-DL)']);

  const blocked = evaluate(cand(HD_HDTV), { name: 't', groups: { blocked: ['killers'] }, criteriaOrder: [] });
  assert.deepEqual(blocked.rejections, ['From a blocked release group (KILLERS)']);

  const ix = evaluate(cand(FHD_WEB, { indexer: 'Shady' }), { name: 't', indexers: { allow: ['Good'] }, criteriaOrder: [] });
  assert.deepEqual(ix.rejections, ["From Shady, an indexer this target doesn't use"]);

  for (const e of [big, small, tv, remux, blocked, ix]) [...e.rejections, e.verdict, ...e.misses].forEach(noScores);
});

test('verdict leads with the target priorities', () => {
  const t = { ...preset('best4kHdr'), groups: { trusted: ['FLUX'] } };
  const e = evaluate(cand(UHD_DV), t);
  assert.equal(e.accepted, true);
  assert.equal(e.verdict, 'Accepted: 2160p, Dolby Vision, WEB-DL');
  assert.ok(e.matches.includes('trusted group'));
  assert.ok(e.matches.includes('Atmos'));
  const [winner] = rank([cand(UHD_DV)], t);
  assert.equal(winner!.verdict, 'Chosen: 2160p, Dolby Vision, WEB-DL');
});

test('ranking follows the criteria order', () => {
  const base: QualityTarget = {
    name: 't',
    resolutions: { '2160p': 'prefer', '1080p': 'prefer' },
    hdr: { dv: 'prefer' },
    criteriaOrder: ['resolution', 'hdr'],
  };
  const list = [cand(FHD_DV), cand(UHD_SDR)];
  assert.equal(rank(list, base)[0]!.candidate.title, UHD_SDR);
  const hdrFirst = rank(list, { ...base, criteriaOrder: ['hdr', 'resolution'] });
  assert.equal(hdrFirst[0]!.candidate.title, FHD_DV);
  assert.equal(hdrFirst[1]!.verdict, 'Passed over: the chosen release is better on HDR');
});

test('ranking puts accepted first, then breaks ties by seeders and age', () => {
  const t = preset('balanced1080p');
  const ranked = rank([
    cand(HD_HDTV.replace('720p', '2160p')),
    cand(FHD_WEB, { seeders: 5, ageMinutes: 10 }),
    cand(FHD_WEB, { seeders: 50, ageMinutes: 900 }),
    cand(FHD_WEB, { seeders: 50, ageMinutes: 30 }),
  ], t);
  assert.deepEqual(ranked.map((r) => [r.accepted, r.candidate.seeders, r.candidate.ageMinutes]), [
    [true, 50, 30], [true, 50, 900], [true, 5, 10], [false, undefined, undefined],
  ]);
  assert.equal(ranked[1]!.verdict, 'Passed over: the chosen release has more seeders or is newer');
});

test('Never rejects, Avoid only ranks lower', () => {
  const never: QualityTarget = { name: 't', videoCodecs: { h265: 'never' }, criteriaOrder: ['videoCodec'] };
  assert.deepEqual(evaluate(cand(UHD_SDR), never).rejections, ['This target never accepts H.265 (HEVC)']);

  const avoid: QualityTarget = { name: 't', videoCodecs: { h265: 'avoid' }, criteriaOrder: ['videoCodec'] };
  const e = evaluate(cand(FHD_DV), avoid);
  assert.equal(e.accepted, true);
  assert.deepEqual(e.misses, ["H.265 (HEVC), which you'd rather avoid"]);
  assert.equal(rank([cand(FHD_DV), cand(FHD_WEB)], avoid)[0]!.candidate.title, FHD_WEB);
});

test('size budget scales with runtime', () => {
  const t: QualityTarget = { name: 't', sizeMbPerHour: { max: 3000 }, criteriaOrder: [] };
  const c = cand(FHD_WEB, { sizeBytes: 5 * GB });
  assert.equal(evaluate(c, t, { runtimeMinutes: 120 }).accepted, true, '2.5 GB per hour');
  assert.equal(evaluate(c, t, { runtimeMinutes: 45 }).accepted, false, '6.7 GB per hour');
  assert.equal(evaluate(c, t).accepted, false, 'unknown runtime assumes an hour-long episode, so the budget still caps');

  const smaller = rank([cand(FHD_WEB, { sizeBytes: 2 * GB }), cand(FHD_WEB, { sizeBytes: 1 * GB })], preset('smallFast'), { runtimeMinutes: 60 });
  assert.equal(smaller[0]!.candidate.sizeBytes, 1 * GB);
});

test('custom rules: prefer, never, must and invalid patterns', () => {
  const t: QualityTarget = { name: 't', criteriaOrder: ['customRules'], customRules: [{ pattern: '\\bNTb$', rule: 'prefer', label: 'NTb' }] };
  const ranked = rank([cand(FHD_WEBRIP), cand(FHD_WEB)], t);
  assert.equal(ranked[0]!.candidate.title, FHD_WEB);
  assert.ok(ranked[0]!.matches.includes('custom rule "NTb"'));

  const never = evaluate(cand(FHD_WEB), { name: 't', criteriaOrder: [], customRules: [{ pattern: 'ntb', rule: 'never' }] });
  assert.deepEqual(never.rejections, ['Matches your custom rule "ntb", which is set to Never']);
  const must = evaluate(cand(FHD_WEBRIP), { name: 't', criteriaOrder: [], customRules: [{ pattern: 'AMZN', rule: 'must', label: 'Amazon' }] });
  assert.deepEqual(must.rejections, ['Doesn\'t match your custom rule "Amazon"']);

  const bad = evaluate(cand(FHD_WEB), { name: 't', criteriaOrder: [], customRules: [{ pattern: '([unclosed', rule: 'never' }] });
  assert.equal(bad.accepted, true);
  assert.deepEqual(bad.misses, ['Custom rule "([unclosed" has an invalid pattern and was skipped']);
});

test('languages: untagged means original, tags are checked against it', () => {
  const t: QualityTarget = { name: 't', languages: { original: 'must' }, criteriaOrder: ['language'] };
  assert.equal(evaluate(cand(FHD_WEB), t, { originalLanguage: 'en' }).accepted, true);
  const fr = 'Night.Harbor.S01E01.FRENCH.1080p.WEB-DL.H.264-GRP';
  assert.deepEqual(evaluate(cand(fr), t, { originalLanguage: 'en' }).rejections, ['Needs original language (this release is French)']);
  assert.equal(evaluate(cand(fr), t, { originalLanguage: 'French' }).accepted, true);
  const multi = 'Night.Harbor.S01E01.MULTi.1080p.WEB-DL.H.264-GRP';
  assert.equal(evaluate(cand(multi), t, { originalLanguage: 'ja' }).accepted, true);
});

test('upgrades honour the goal, propers, stop-after and current file', () => {
  const t = preset('balanced1080p'); // until 1080p WEB-DL, stop after 30 days
  const hdtv = file(HD_HDTV, { firstImportedDaysAgo: 2 });
  assert.equal(isUpgrade(hdtv, cand(FHD_WEB), t), true);
  assert.equal(isUpgrade(hdtv, cand(HD_HDTV.replace('KILLERS', 'OTHER')), t), false, 'same quality, not better');

  const atGoal = file(FHD_WEB, { firstImportedDaysAgo: 2 });
  assert.equal(isUpgrade(atGoal, cand('Night.Harbor.S01E01.1080p.BluRay.x264-GRP'), t), false, 'goal reached');
  assert.equal(isUpgrade(atGoal, cand('Night.Harbor.S01E01.PROPER.1080p.WEB-DL.DDP5.1.H.264-NTb'), t), true, 'proper of same quality');
  assert.equal(isUpgrade(atGoal, cand('Night.Harbor.S01E01.REPACK.720p.WEB-DL.H.264-NTb'), t), false, 'repack of a lower quality');
  const proper = cand('Night.Harbor.S01E01.PROPER.1080p.WEB-DL.DDP5.1.H.264-NTb');
  assert.equal(isUpgrade(atGoal, proper, t, { propers: 'doNotUpgrade' }), false, 'propers set not to upgrade');
  assert.equal(isUpgrade(file(HD_HDTV, { firstImportedDaysAgo: 2 }), cand(HD_HDTV.replace('KILLERS', 'OTHER').replace('720p', 'PROPER.720p')), t, { propers: 'doNotUpgrade' }), false, 'a same-quality proper is not better on its own');
  assert.equal(isUpgrade(atGoal, proper, t, { propers: 'doNotPrefer' }), false, 'propers ignored');

  assert.equal(isUpgrade(file(HD_HDTV, { firstImportedDaysAgo: 31 }), cand(FHD_WEB), t), false, 'stopped after 30 days');
  assert.equal(isUpgrade(hdtv, cand(FHD_WEB), { ...t, upgrade: { stopAfterDays: 0 } }), false, 'upgrades off');

  const e = evaluate(cand(HD_HDTV.replace('KILLERS', 'OTHER')), t, { current: hdtv });
  assert.deepEqual(e.rejections, ['Not better than the file you already have']);
  assert.deepEqual(evaluate(cand(FHD_WEBRIP), t, { current: atGoal }).rejections, ['The file you have already meets your upgrade goal']);
  assert.equal(evaluate(cand(FHD_WEB), t, { current: hdtv }).accepted, true);
});

test('upgrade goal with a trusted group', () => {
  const t: QualityTarget = {
    ...preset('balanced1080p'),
    groups: { trusted: ['NTb'] },
    upgrade: { until: { resolution: '1080p', source: 'webdl', trustedGroup: true } },
  };
  const untrusted = file('Night.Harbor.S01E01.1080p.WEB-DL.H.264-GRP');
  assert.equal(isUpgrade(untrusted, cand(FHD_WEB), t), true);
  assert.equal(isUpgrade(file(FHD_WEB), cand('Night.Harbor.S01E01.1080p.WEB-DL.H.264-FLUX'), t), false);
});

test('whatWouldBeatThis explains in words', () => {
  const t = { ...preset('best4kHdr'), groups: { trusted: ['FLUX'] } };
  assert.equal(
    whatWouldBeatThis(file(FHD_WEB), t),
    'What would replace it, most important first: 2160p (this is 1080p), Dolby Vision (this is SDR), Atmos (this is Dolby Digital Plus). '
      + 'Upgrades stop once a file reaches 2160p Dolby Vision or 90 days after the first download.',
  );
  assert.equal(
    whatWouldBeatThis(file(UHD_DV), t),
    'Meets your upgrade goal (2160p Dolby Vision). Only a proper or repack of the same quality would replace it.',
  );
  const best: QualityTarget = { name: 't', resolutions: { '1080p': 'prefer' }, criteriaOrder: ['resolution'] };
  assert.match(whatWouldBeatThis(file(FHD_WEB), best), /^Already the best this target allows/);
  noScores(whatWouldBeatThis(file(HD_HDTV), t));
});

test('delay waits for something better unless the goal is already met', () => {
  const t = preset('best4kHdr'); // 2 h delay, goal 2160p Dolby Vision
  const fresh = evaluate(cand(UHD_SDR, { ageMinutes: 20 }), t);
  assert.deepEqual(fresh.rejections, ['Waiting up to 2 h for a better release (this one appeared 20 min ago)']);
  assert.equal(evaluate(cand(UHD_SDR, { ageMinutes: 200 }), t).accepted, true);
  assert.equal(evaluate(cand(UHD_DV, { ageMinutes: 20 }), t).accepted, true, 'meets the goal, no need to wait');
  const usenetOnly = { ...t, delay: { minutes: 120, protocol: 'usenet' as const } };
  assert.equal(evaluate(cand(UHD_SDR, { ageMinutes: 20, protocol: 'torrent' }), usenetOnly).accepted, true);
});

test('music formats are parsed from names', () => {
  assert.deepEqual(parseMusic('Artist - Album (2020) [FLAC 24bit 96kHz]'), { formats: ['flac-24bit', 'flac'], lossless: true, bitDepth: 24, sampleRateKhz: 96 });
  assert.deepEqual(parseMusic('Artist - Album (2020) [FLAC 24-96]').formats, ['flac-24bit', 'flac']);
  assert.deepEqual(parseMusic('Artist - Album [MP3 320]').formats, ['mp3-320', 'mp3']);
  assert.deepEqual(parseMusic('Artist-Album-WEB-2021-V0').formats, ['mp3-v0', 'mp3']);
  assert.deepEqual(parseMusic('Artist - Album 320kbps').formats, ['mp3-320', 'mp3']);
  assert.deepEqual(parseMusic('Artist - Album (2019) [AAC 256kbps]'), { formats: ['aac'], lossless: false, bitrateKbps: 256 });
  assert.deepEqual(parseMusic('Artist - Album [ALAC]').formats, ['alac']);
});

test('music presets judge audio format facts', () => {
  const albums = ['Artist - Album (2020) [MP3 320]', 'Artist - Album (2020) [FLAC]', 'Artist - Album (2020) [FLAC 24bit 96kHz]', 'Artist - Album (2020) [MP3 V0]', 'Artist - Album (2020) [MP3 128]'];
  const lossless = rank(albums.map((a) => cand(a)), preset('losslessMusic'));
  assert.deepEqual(lossless.filter((r) => r.accepted).map((r) => r.candidate.title), [albums[2], albums[1]]);
  assert.match(lossless.at(-1)!.rejections[0]!, /^Needs 24-bit FLAC or FLAC or ALAC or WAV \(this release is MP3/);

  const portable = rank(albums.map((a) => cand(a)), preset('portableMusic'));
  assert.deepEqual(portable.filter((r) => r.accepted).map((r) => r.candidate.title), [albums[3], albums[0]]);
  assert.ok(portable.some((r) => r.rejections.includes('This target never accepts FLAC')));
  assert.ok(portable.some((r) => r.rejections.includes('This target never accepts MP3 128')));

  assert.equal(isUpgrade(file(albums[1]!), cand(albums[2]!), preset('losslessMusic')), false, 'FLAC already meets the goal');
});

test('testTarget summarises a replay', () => {
  const t = { ...preset('balanced1080p'), sizeMbPerHour: { max: 3000 } };
  const summary = testTarget(t, [
    cand(FHD_WEB, { sizeBytes: 2 * GB }),
    cand(FHD_WEBRIP, { sizeBytes: 9 * GB }),
    cand(UHD_DV, { sizeBytes: 9 * GB }),
    cand(UHD_SDR, { sizeBytes: 2 * GB }),
  ], { runtimeMinutes: 60 });
  assert.equal(summary.total, 4);
  assert.equal(summary.accepted, 1);
  assert.equal(summary.rejected, 3);
  assert.equal(summary.chosen, FHD_WEB);
  assert.deepEqual([...summary.commonRejections].sort((a, b) => a.reason.localeCompare(b.reason)), [
    { reason: 'Larger than your size budget', count: 2 },
    { reason: 'This target never accepts 2160p', count: 2 },
  ]);
  assert.equal(summary.results[0]!.verdict, 'Chosen: 1080p, WEB-DL, original language');
  summary.results.forEach((r) => noScores(r.verdict));
});

test('install-wide limits: Usenet minimum age and retention, maximum size, minimum seeders', () => {
  const t = preset('balanced1080p');
  const r = (over: Partial<Candidate>) => evaluate({ ...cand(FHD_WEB), ...over }, t, { limits: { minimumAgeMinutes: 60, retentionDays: 1000, maximumSizeMb: 5000, minimumSeeders: 3 } });
  assert.match(r({ protocol: 'usenet', ageMinutes: 10 }).rejections.join(), /Too new/);
  assert.match(r({ protocol: 'usenet', ageMinutes: 1001 * 1440 }).rejections.join(), /retention/);
  assert.equal(r({ protocol: 'torrent', ageMinutes: 10, seeders: 5, sizeBytes: 2e9 }).accepted, true, 'age limits are Usenet only');
  assert.match(r({ sizeBytes: 6e9 }).rejections.join(), /maximum size/);
  assert.match(r({ sizeBytes: 0 }).rejections.join(), /Size unknown/, 'a 0 size from an indexer means unknown, never "fits"');
  assert.match(r({}).rejections.join(), /Size unknown/);
  assert.match(r({ protocol: 'torrent', seeders: 1 }).rejections.join(), /Too few seeders/);
  const perIndexer = (indexer: string) => evaluate({ ...cand(FHD_WEB), protocol: 'torrent', seeders: 2, indexer }, t, { limits: { minimumSeeders: { Strict: 5, Loose: 1 } } }).rejections.join();
  assert.match(perIndexer('Strict'), /Too few seeders \(2, minimum 5\)/);
  assert.doesNotMatch(perIndexer('Loose'), /seeders/);
  assert.doesNotMatch(perIndexer('Unlisted'), /seeders/);
});

test('a preferred size: the release closest to it ranks higher, per episode for TV and per movie', () => {
  const t: QualityTarget = { ...preset('balanced1080p'), sizeAround: { episodeMb: 1000, movieMb: 2000 } };
  const eps = [0.6, 1.1, 3].map((gb) => cand(FHD_WEB, { sizeBytes: gb * GB, indexer: `${gb}` }));
  assert.equal(rank(eps, t)[0]!.candidate.indexer, '1.1');
  const near = evaluate(cand(FHD_WEB, { sizeBytes: 1.1 * GB }), t);
  assert.ok(near.matches.includes('about the size you prefer (1.1 GB an episode)'), near.matches.join('; '));
  const far = evaluate(cand(FHD_WEB, { sizeBytes: 3 * GB }), t);
  assert.ok(far.accepted, 'a preference, never a reason to reject');
  assert.ok(far.misses.includes('Larger than the size you prefer (3 GB an episode, you prefer about 1 GB)'), far.misses.join('; '));

  const pack = evaluate(cand('Night.Harbor.S01.1080p.WEB-DL.DDP5.1.H.264-NTb', { sizeBytes: 10.5 * GB }), t, { episodes: 10 });
  assert.ok(pack.matches.some((m) => m.startsWith('about the size you prefer (1.1 GB an episode')), 'a season pack is divided by its episodes');
  const movie = (gb: number) => cand('Night.Harbor.2019.1080p.BluRay.x264-GRP', { sizeBytes: gb * GB, indexer: `${gb}` });
  assert.equal(rank([movie(8), movie(2.2), movie(1)], t)[0]!.candidate.indexer, '2.2');
});

test('H.265 or H.264 first: the order of preferred codecs decides between otherwise equal releases', () => {
  const x265 = cand('Night.Harbor.S01E01.1080p.WEB-DL.DDP5.1.H.265-GRP');
  const x264 = cand('Night.Harbor.S01E01.1080p.WEB-DL.DDP5.1.H.264-GRP');
  const base = preset('balanced1080p');
  assert.equal(rank([x264, x265], { ...base, videoCodecs: { h265: 'prefer', h264: 'prefer' } })[0]!.candidate, x265);
  assert.equal(rank([x265, x264], { ...base, videoCodecs: { h264: 'prefer', h265: 'prefer' } })[0]!.candidate, x264);
});

test('a size budget still caps when the runtime or size is unknown', () => {
  const t: QualityTarget = { ...preset('smallFast'), sizeMbPerHour: { max: 1500 } };
  const eleven = evaluate(cand('Night.Harbor.S01E01.1080p.WEB-DL.x265-GRP', { sizeBytes: 11 * GB }), t);
  assert.match(eleven.rejections.join(), /Larger than your size budget/, 'no runtime: falls back to a typical length');
  assert.match(evaluate(cand('Night.Harbor.2019.1080p.WEB-DL.x265-GRP', { sizeBytes: 11 * GB }), t).rejections.join(), /size budget/);
  const floor: QualityTarget = { ...t, sizeMbPerHour: { min: 8000 } };
  assert.doesNotMatch(evaluate(cand('Night.Harbor.2019.1080p.WEB-DL.x265-GRP', { sizeBytes: 2 * GB }), floor).rejections.join(), /size budget/, 'a guessed runtime never floors');
});

test('sizeCapMb: the smaller of the install-wide maximum and the size budget, by the same runtime rules', () => {
  const t: QualityTarget = { ...preset('balanced1080p'), sizeMbPerHour: { max: 1500 } };
  assert.equal(sizeCapMb(parse(FHD_WEB), t, { runtimeMinutes: 120 }), 3000);
  assert.equal(sizeCapMb(parse(FHD_WEB), t, { runtimeMinutes: 120, limits: { maximumSizeMb: 2000 } }), 2000);
  assert.equal(sizeCapMb(parse(FHD_WEB), t), 1500, 'unknown runtime: an hour-long episode');
  assert.equal(sizeCapMb(parse(FHD_WEB), { ...t, sizeMbPerHour: undefined }), undefined);
});
