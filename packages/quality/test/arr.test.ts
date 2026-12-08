import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from '@muse/parser';
import { evaluate, fromArrProfile, rank, type ArrQualityProfile, type Candidate } from '../src/index.ts';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const cand = (title: string, extra: Partial<Candidate> = {}): Candidate => ({ release: parse(title), title, ...extra });
const unmappedNames = (r: ReturnType<typeof fromArrProfile>) => r.unmapped.map((u) => u.name);

const sonarr = fromArrProfile({ app: 'sonarr', profile: fixture('sonarr-qualityprofile'), customFormats: fixture('sonarr-customformat') });
const radarr = fromArrProfile({
  app: 'radarr',
  profile: fixture('radarr-qualityprofile'),
  customFormats: fixture('radarr-customformat'),
  qualityDefinitions: fixture('radarr-qualitydefinition'),
});

test('the same quality ID means different things in Sonarr and Radarr', () => {
  const one = (id: number): ArrQualityProfile => ({ name: 'One', upgradeAllowed: true, cutoff: id, items: [{ quality: { id }, allowed: true }] });
  const s20 = fromArrProfile({ app: 'sonarr', profile: one(20), customFormats: [] }).target;
  const r20 = fromArrProfile({ app: 'radarr', profile: one(20), customFormats: [] }).target;
  assert.deepEqual([s20.resolutions, s20.sources], [{ '1080p': 'prefer' }, { remux: 'prefer' }]);
  assert.deepEqual([r20.resolutions, r20.sources], [{ '480p': 'prefer' }, { bluray: 'prefer' }]);
  assert.deepEqual(fromArrProfile({ app: 'sonarr', profile: one(22), customFormats: [] }).target.resolutions, { '576p': 'prefer' });
  assert.deepEqual(fromArrProfile({ app: 'radarr', profile: one(31), customFormats: [] }).target.upgrade, { until: { resolution: '2160p', source: 'remux' } });
  assert.deepEqual(unmappedNames(fromArrProfile({ app: 'radarr', profile: one(13), customFormats: [] })), ['quality 13 has no MUSE equivalent']);
});

test('sonarr: quality list, cutoff and groups', () => {
  const t = sonarr.target;
  assert.equal(t.name, 'WEB-1080p');
  assert.deepEqual(t.resolutions, { '1080p': 'prefer', '720p': 'prefer', '2160p': 'never', '480p': 'never' });
  assert.deepEqual(Object.keys(t.sources!), ['bluray', 'webdl', 'webrip', 'hdtv', 'remux', 'dvd']);
  assert.equal(t.sources!.remux, 'never', 'Sonarr ID 20 is a 1080p remux');
  assert.equal(t.sources!.hdtv, 'avoid', 'SourceSpecification with a negative score');
  assert.deepEqual(t.upgrade, { until: { resolution: '1080p', source: 'webdl' } }, 'cutoff is a quality group');
  assert.deepEqual(t.groups, { blocked: ['BadGrp', 'YIFY'], trusted: ['FLUX', 'NTb'] });
});

test('sonarr: custom formats become controls, the rest is flagged', () => {
  const t = sonarr.target;
  assert.deepEqual(t.videoCodecs, { h265: 'never' });
  assert.deepEqual(t.streamingServices, { AMZN: 'prefer', NF: 'prefer' }, 'higher score first');
  assert.deepEqual(t.languages, { french: 'never' });
  assert.deepEqual(t.indexerFlags, { freeleech: 'prefer' });
  assert.deepEqual(t.sizeMbPerHour, { max: 8000 });
  assert.deepEqual(sonarr.notes, ['"Huge episodes" sizes were converted per hour assuming 45-minute runtimes']);
  assert.deepEqual(t.customRules, [{ pattern: '\\b10bit\\b', rule: 'avoid', label: '10bit tag' }]);
  assert.deepEqual(unmappedNames(sonarr), [
    'Blocked quality combinations (resolution and source are allowed separately)',
    'Dual audio, not English',
    '10bit tag',
    'Season pack',
  ]);
  assert.deepEqual(sonarr.unmapped[0]!.specs, ['Bluray-720p', 'HDTV-720p']);
  assert.ok(!unmappedNames(sonarr).includes('Repack/Proper'), 'propers are built in');
  assert.ok(!unmappedNames(sonarr).includes('Unused'), 'zero-score formats are ignored');
  assert.deepEqual(t.criteriaOrder.slice(0, 2), ['resolution', 'source']);
});

test('sonarr: the imported target behaves like the profile', () => {
  const t = sonarr.target;
  assert.deepEqual(evaluate(cand('Show.S01E01.1080p.WEB-DL.x265-GRP'), t).rejections, ['This target never accepts H.265 (HEVC)']);
  assert.deepEqual(evaluate(cand('Show.S01E01.1080p.WEB-DL.H.264-YIFY'), t).rejections, ['From a blocked release group (YIFY)']);
  const ranked = rank([
    cand('Show.S01E01.1080p.WEB-DL.H.264-GRP'),
    cand('Show.S01E01.1080p.AMZN.WEB-DL.H.264-GRP'),
    cand('Show.S01E01.2160p.WEB-DL.H.264-GRP'),
  ], t);
  assert.equal(ranked[0]!.candidate.title, 'Show.S01E01.1080p.AMZN.WEB-DL.H.264-GRP');
  assert.equal(ranked[2]!.accepted, false);
});

test('radarr: quality list, size definitions and language', () => {
  const t = radarr.target;
  assert.deepEqual(t.resolutions, { '2160p': 'prefer', '1080p': 'never', '576p': 'never', '480p': 'never' });
  assert.equal(t.sources!.cam, 'never');
  assert.equal(t.sources!.remux, 'never');
  assert.deepEqual(t.upgrade, { until: { resolution: '2160p', source: 'bluray' } });
  assert.deepEqual(t.sizeMbPerHour, { min: 3000, max: 24000 }, 'MB per minute × 60 over allowed qualities');
  assert.deepEqual(t.languages, { original: 'must' });
  assert.ok(unmappedNames(radarr).includes('BR-DISK has no MUSE equivalent'));
});

test('radarr: formats needed to reach the minimum score become Must', () => {
  const t = radarr.target;
  assert.deepEqual(t.hdr, { dv: 'must', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer' });
  assert.deepEqual(t.groups, { trusted: ['FraMeSToR', 'HQMUX'] });
  assert.deepEqual(t.editions, { IMAX: 'prefer' });
  assert.deepEqual(t.streamingServices, { DSNP: 'prefer' });
  assert.deepEqual(t.indexerFlags, { internal: 'prefer', freeleech: 'prefer' });
  assert.equal(t.sources!.webdl, 'prefer');
});

test('radarr: multi-spec title formats become flagged custom rules', () => {
  const rules = radarr.target.customRules!;
  assert.deepEqual(rules.map((r) => [r.label, r.rule]), [
    ['DV without HDR fallback', 'never'],
    ['TrueHD Atmos', 'prefer'],
    ['BR-DISK', 'never'],
  ]);
  for (const name of ['DV without HDR fallback', 'TrueHD Atmos', 'BR-DISK']) assert.ok(unmappedNames(radarr).includes(name));

  const t = radarr.target;
  const dvOnly = evaluate(cand('Movie.2023.2160p.WEB-DL.DV.DDP5.1.H.265-GRP'), t);
  assert.ok(dvOnly.rejections.includes('Matches your custom rule "DV without HDR fallback", which is set to Never'));
  assert.equal(evaluate(cand('Movie.2023.2160p.WEB-DL.DV.HDR10.DDP5.1.H.265-GRP'), t).accepted, true);
  const atmos = evaluate(cand('Movie.2023.2160p.BluRay.DV.HDR10.TrueHD.7.1.Atmos.H.265-FraMeSToR'), t);
  assert.ok(atmos.matches.includes('custom rule "TrueHD Atmos"'));
  assert.deepEqual(evaluate(cand('Movie.2023.2160p.WEB-DL.HDR10.DDP5.1.H.265-GRP'), t).rejections, ['Needs Dolby Vision (this release is HDR10)']);
});

test('upgrades off in the profile turns upgrades off in the target', () => {
  const profile = { ...fixture('sonarr-qualityprofile'), upgradeAllowed: false };
  assert.deepEqual(fromArrProfile({ app: 'sonarr', profile, customFormats: [] }).target.upgrade, { stopAfterDays: 0 });
});
