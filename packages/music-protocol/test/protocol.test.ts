import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildMobilePairingUri,
  encodeQrMatrix,
  MOBILE_PLATFORMS,
  MUSIC_PROTOCOL_VERSION,
  parseMobilePairingUri,
  type AutomotiveTreeResponse,
  type BatchOfflineManifestResponse,
  type DailyMixesResponse,
  type MobileAuthSessionResponse,
  type MusicDeltaSyncResponse,
  type ServerDiscoveryInfo,
  type SmartHomePresetsResponse,
} from '../src/index.ts';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(fixturesDir, name), 'utf8')) as T;
}

test('buildMobilePairingUri and parseMobilePairingUri round-trip cleanly and reject invalid inputs', () => {
  const uri = buildMobilePairingUri({
    code: 'abc-1234',
    lanUrl: 'http://192.168.1.50:4000/',
    publicUrl: 'https://music.example.com/',
    serverName: 'Home Muse Server',
    serverId: 'muse-srv-01',
  });
  assert.ok(uri.startsWith('musemusic://pair?'));
  const parsed = parseMobilePairingUri(uri);
  assert.deepEqual(parsed, {
    code: 'ABC-1234',
    lanUrl: 'http://192.168.1.50:4000',
    publicUrl: 'https://music.example.com',
    serverName: 'Home Muse Server',
    serverId: 'muse-srv-01',
  });

  // Duplicate LAN/public omits redundant public param
  const lanOnly = buildMobilePairingUri({
    code: 'ZXCVBN12',
    lanUrl: 'http://192.168.1.50:4000',
    publicUrl: 'http://192.168.1.50:4000',
    serverName: null,
    serverId: null,
  });
  assert.ok(!lanOnly.includes('public='));

  // Rejects non-http(s), embedded credentials, and bad codes
  assert.throws(() => buildMobilePairingUri({ code: 'bad', lanUrl: 'http://192.168.1.50:4000', publicUrl: null, serverName: null, serverId: null }));
  assert.throws(() => buildMobilePairingUri({ code: 'ABCDEF12', lanUrl: 'javascript:alert(1)', publicUrl: null, serverName: null, serverId: null }));
  assert.throws(() => buildMobilePairingUri({ code: 'ABCDEF12', lanUrl: 'http://user:pass@192.168.1.50:4000', publicUrl: null, serverName: null, serverId: null }));
  assert.equal(parseMobilePairingUri('https://example.com/pair?code=ABCDEF12&lan=http://192.168.1.50:4000'), null);
  assert.equal(parseMobilePairingUri('musemusic://pair?code=SHORT&lan=http://192.168.1.50:4000'), null);
});

test('golden JSON fixtures match protocol v1 contracts for Server, Swift, and Kotlin clients', () => {
  const discovery = readFixture<ServerDiscoveryInfo>('server-discovery.json');
  assert.equal(discovery.protocolVersion, MUSIC_PROTOCOL_VERSION);
  assert.ok(discovery.serverId.length > 0);
  assert.equal(typeof discovery.authMethods.local, 'boolean');
  assert.equal(discovery.imageCdn?.enabled, true);
  assert.equal(discovery.imageCdn?.webpSupported, true);

  const session = readFixture<MobileAuthSessionResponse>('mobile-auth-session.json');
  assert.equal(session.protocolVersion, MUSIC_PROTOCOL_VERSION);
  assert.ok(MOBILE_PLATFORMS.includes(session.platform));
  assert.ok(session.accessToken.length > 16);
  assert.ok(session.refreshToken.length > 16);

  const sync = readFixture<MusicDeltaSyncResponse>('delta-sync-page.json');
  assert.equal(sync.protocolVersion, MUSIC_PROTOCOL_VERSION);
  assert.equal(sync.tracks.length, 1);
  assert.equal(sync.tracks[0]?.analysis?.introEndSec, 8.4);
  assert.equal(sync.tombstones[0]?.entityType, 'like');

  const manifest = readFixture<BatchOfflineManifestResponse>('batch-offline-manifest.json');
  assert.equal(manifest.protocolVersion, MUSIC_PROTOCOL_VERSION);
  assert.equal(manifest.totalUniqueTracks, manifest.uniqueTracks.length);
  assert.ok(manifest.uniqueTracks[0]?.streamUrl.includes('format=aac'));

  const tree = readFixture<AutomotiveTreeResponse>('automotive-tree.json');
  assert.equal(tree.protocolVersion, MUSIC_PROTOCOL_VERSION);
  assert.equal(tree.parentId, 'root');
  assert.ok(tree.nodes.length >= 4);

  const dailyMixes = readFixture<DailyMixesResponse>('daily-mixes.json');
  assert.ok(dailyMixes.mixes.length >= 2);
  assert.equal(dailyMixes.mixes[0]?.id, 'heavy-rotation');
  assert.equal(dailyMixes.mixes[0]?.tracks[0]?.title, 'Time');

  const presets = readFixture<SmartHomePresetsResponse>('smart-home-presets.json');
  assert.equal(presets.presets.length, 1);
  assert.equal(presets.presets[0]?.name, 'Morning Kitchen');
  assert.equal(presets.presets[0]?.volume, 40);
  assert.equal(presets.presets[0]?.sourceKind, 'daily_mix');
});

test('encodeQrMatrix produces valid ISO/IEC 18004 finder, timing, and dark-module geometry for pairing URIs', () => {
  const uri = buildMobilePairingUri({
    code: 'ABCD-2345',
    lanUrl: 'http://192.168.1.50:4000',
    publicUrl: 'https://music.example.com',
    serverName: 'Home Muse',
    serverId: 'muse-srv-01',
  });
  const m = encodeQrMatrix(uri);
  const n = m.length;
  assert.ok(n >= 25 && (n - 17) % 4 === 0, `QR size ${n} must be 21 + 4*(v-1)`);
  assert.ok(m.every((row) => row.length === n));
  // Top-left 7x7 finder outer border is dark, inner ring white, 3x3 center dark
  assert.equal(m[0]![0], true);
  assert.equal(m[0]![6], true);
  assert.equal(m[1]![1], false);
  assert.equal(m[3]![3], true);
  // Top-right and bottom-left finder centers are dark
  assert.equal(m[3]![n - 4], true);
  assert.equal(m[n - 4]![3], true);
  // Dark module at (n - 8, 8)
  assert.equal(m[n - 8]![8], true);
  // Rejects oversized payloads cleanly
  assert.throws(() => encodeQrMatrix('x'.repeat(300)), /too long/i);
});

test('QR versions 7+ draw the alignment patterns that sit on the timing rows', () => {
  const m = encodeQrMatrix('x'.repeat(150)); // over 134 bytes: version 7, alignment centres at 6, 22, 38
  assert.equal(m.length, 45);
  for (const [r, c] of [[6, 22], [22, 6]] as const) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        assert.equal(m[r + dr]![c + dc], Math.max(Math.abs(dr), Math.abs(dc)) !== 1, `alignment module at ${r + dr},${c + dc}`);
      }
    }
  }
});
