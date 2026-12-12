import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  HomeAssistantPlayerProvider,
  mergePhysicalEndpoints,
  parseHaMediaPlayerState,
  PlayerManager,
  type DiscoveredEndpoint,
  type PlayerProvider,
  type PlayStreamRequest,
} from '../src/index.ts';

function listenHttp(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    });
  });
}

test('HomeAssistantPlayerProvider discovers media_player entities, controls playback, groups, and sends native announcements', async () => {
  const parsed = parseHaMediaPlayerState({
    entity_id: 'media_player.living_room',
    state: 'idle',
    attributes: {
      friendly_name: 'Living Room',
      supported_features: 1 | 2 | 4 | 8 | 4096 | 16384 | 524288 | 1048576,
      volume_level: 0.5,
      group_members: ['media_player.living_room', 'media_player.kitchen'],
    },
  }, '192.168.1.50', 8123);
  assert.equal(parsed?.name, 'Living Room');
  assert.ok(parsed?.capabilities.includes('group'));
  assert.ok(parsed?.capabilities.includes('announce'));
  assert.equal(parsed?.groupCoordinatorId, 'media_player.living_room');

  const serviceCalls: Array<{ path: string; body: Record<string, unknown>; auth: string }> = [];
  const { server, port } = await listenHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/api/states') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([
          { entity_id: 'light.kitchen', state: 'on', attributes: {} },
          {
            entity_id: 'media_player.office',
            state: 'idle',
            attributes: { friendly_name: 'Office Speaker', supported_features: 1 | 4 | 8 | 4096 | 16384 | 524288 | 1048576 },
          },
          {
            entity_id: 'media_player.hallway',
            state: 'unavailable',
            attributes: { friendly_name: 'Offline Hallway' },
          },
        ]));
        return;
      }
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
      serviceCalls.push({ path: req.url ?? '', body, auth: String(req.headers.authorization ?? '') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    });
  });

  try {
    // SSRF policy rejects loopback by default
    const prodHa = new HomeAssistantPlayerProvider({
      getConfig: () => ({ enabled: true, url: `http://127.0.0.1:${port}`, token: 'secret-tok' }),
    });
    await assert.rejects(() => prodHa.testConnection());

    const ha = new HomeAssistantPlayerProvider({
      allowLoopback: true,
      getConfig: () => ({ enabled: true, url: `http://127.0.0.1:${port}`, token: 'ha-token-123', ttsEntityId: 'tts.piper' }),
    });
    const testRes = await ha.testConnection();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.entityCount, 1);

    const eps = await ha.discover();
    assert.equal(eps.length, 1);
    const ep = eps[0]!;
    assert.equal(ep.name, 'Office Speaker');

    await ha.playStream(ep, {
      streamUrl: 'http://192.168.1.5:4000/api/music/players/stream/tok.flac',
      contentType: 'audio/flac',
      track: { key: 't1', title: 'Dawn', artist: 'Nova' },
    });
    await ha.announce(ep, { streamUrl: 'http://192.168.1.5:4000/chime.wav', title: 'Doorbell' });
    await ha.announce(ep, { text: 'Dinner is ready' });
    await ha.setVolume(ep, 0.72);
    await ha.joinGroup({ ...ep, metadata: { entityId: 'media_player.kitchen' } }, ep);
    await ha.leaveGroup(ep);

    assert.ok(serviceCalls.every((c) => c.auth === 'Bearer ha-token-123'));
    assert.ok(serviceCalls.some((c) => c.path === '/api/services/media_player/play_media' && c.body.announce === true));
    assert.ok(serviceCalls.some((c) => c.path === '/api/services/tts/speak' && c.body.entity_id === 'tts.piper' && c.body.message === 'Dinner is ready'));
    assert.ok(serviceCalls.some((c) => c.path === '/api/services/media_player/volume_set' && c.body.volume_level === 0.72));
    assert.ok(serviceCalls.some((c) => c.path === '/api/services/media_player/join'));
    assert.ok(serviceCalls.some((c) => c.path === '/api/services/media_player/unjoin'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('PlayerManager.announce ducks active playback, plays announcement, restores volume, and auto-resumes unless superseded', async () => {
  const ops: string[] = [];
  const ep: DiscoveredEndpoint = {
    protocol: 'sonos',
    endpointId: 'RINCON_TEST_ANNOUNCE',
    name: 'Living Room',
    host: '192.168.1.40',
    port: 1400,
    capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'announce'],
    lastSeenAt: new Date().toISOString(),
  };
  const fakeProvider: PlayerProvider = {
    protocol: 'sonos',
    label: 'Mock Sonos',
    async discover() { return [ep]; },
    async playStream(_ep, req: PlayStreamRequest) { ops.push(`play:${req.streamUrl}`); },
    async pause() { ops.push('pause'); },
    async stop() { ops.push('stop'); },
    async setVolume(_ep, v) { ops.push(`vol:${v.toFixed(2)}`); },
    async setMute(_ep, m) { ops.push(`mute:${m}`); },
  };

  const mgr = new PlayerManager();
  mgr.registerProvider(fakeProvider);
  const players = await mgr.discoverAll();
  const pid = players[0]!.id;

  // Start music playback at volume 0.40, position 45s
  await mgr.setVolume(pid, 0.4);
  await mgr.playStream(pid, {
    streamUrl: 'http://192.168.1.2:4000/track.flac',
    contentType: 'audio/flac',
    track: { key: 't1', title: 'Track 1', artist: 'Artist' },
    startSec: 45,
  });
  ops.length = 0;

  let resumedAt: number | null = null;
  let cleanedUp = 0;
  const res = await mgr.announce(pid, {
    streamUrl: 'http://192.168.1.2:4000/chime.wav',
    volume: 0.75,
    durationSec: 0.5,
    waitForRestore: true,
    onDone: () => { cleanedUp += 1; },
    resumePlayback: async (snapshot) => {
      resumedAt = snapshot.positionSec;
      ops.push(`resume:${snapshot.positionSec}`);
    },
  });

  assert.equal(res.ducked, true);
  assert.equal(res.nativeAnnounce, false);
  assert.equal(resumedAt, 45);
  assert.equal(cleanedUp, 1);
  assert.deepEqual(ops, ['pause', 'vol:0.75', 'play:http://192.168.1.2:4000/chime.wav', 'vol:0.40', 'resume:45']);

  // Verify a manual Stop during a non-blocking announcement cancels auto-resume deterministically,
  // invokes onDone exactly once, and still restores the previous speaker volume!
  ops.length = 0;
  let resumedAfterStop = false;
  let stopCleanupCount = 0;
  await mgr.announce(pid, {
    streamUrl: 'http://192.168.1.2:4000/chime2.wav',
    volume: 0.8,
    durationSec: 0.6,
    onDone: () => { stopCleanupCount += 1; },
    resumePlayback: async () => { resumedAfterStop = true; },
  });
  await mgr.stop(pid);
  assert.equal(stopCleanupCount, 1, 'Manual Stop must invoke announcement onDone exactly once');
  assert.equal(resumedAfterStop, false, 'Manual Stop during announcement must suppress auto-resume');
  assert.ok(ops.includes('vol:0.40'), 'Manual Stop must restore temporary announcement volume');

  // Verify a paused track is preserved via restorePaused instead of cleared to idle
  ops.length = 0;
  await mgr.playStream(pid, {
    streamUrl: 'http://192.168.1.2:4000/track2.flac',
    contentType: 'audio/flac',
    track: { key: 't2', title: 'Paused Song', artist: 'Artist' },
    startSec: 12,
  });
  await mgr.pause(pid);
  ops.length = 0;
  let restoredPausedKey: string | null = null;
  await mgr.announce(pid, {
    streamUrl: 'http://192.168.1.2:4000/chime3.wav',
    volume: 0.7,
    durationSec: 0.5,
    waitForRestore: true,
    restorePaused: async (snapshot) => {
      restoredPausedKey = snapshot.track?.key ?? null;
      ops.push(`restorePaused:${snapshot.track?.key}`);
    },
  });
  assert.equal(restoredPausedKey, 't2');
  assert.ok(ops.includes('restorePaused:t2'));
  assert.ok(!ops.includes('stop'), 'Paused track restoration must not clear playback with stop');

  mgr.dispose();
});

test('Home Assistant multi-entity merging, strict /api/states validation, cross-origin redirect blocking, and MEDIA_ANNOUNCE fallback', async () => {
  const ep1 = parseHaMediaPlayerState({
    entity_id: 'media_player.office',
    state: 'idle',
    attributes: { friendly_name: 'Office', volume_level: 0.35, is_volume_muted: true, supported_features: 1 | 4 | 8 | 16384 },
  }, '192.168.1.50', 8123)!;
  const ep2 = parseHaMediaPlayerState({
    entity_id: 'media_player.kitchen',
    state: 'idle',
    attributes: { friendly_name: 'Kitchen', volume_level: 0.8, is_volume_muted: false, supported_features: 1 | 4 | 8 | 16384 | 1048576 },
  }, '192.168.1.50', 8123)!;

  assert.ok(!ep1.capabilities.includes('announce'), 'Entity without MEDIA_ANNOUNCE bit should not advertise native announce');
  assert.ok(ep2.capabilities.includes('announce'), 'Entity with MEDIA_ANNOUNCE bit should advertise native announce');

  // Entities sharing the same HA bridge host MUST NOT merge into one speaker!
  const merged = mergePhysicalEndpoints([ep1, ep2]);
  assert.equal(merged.length, 2);
  const office = merged.find((p) => p.name === 'Office')!;
  const kitchen = merged.find((p) => p.name === 'Kitchen')!;
  assert.equal(office.volume, 0.35);
  assert.equal(office.muted, true);
  assert.equal(kitchen.volume, 0.8);
  assert.equal(kitchen.muted, false);

  const haCheck = new HomeAssistantPlayerProvider({
    allowLoopback: true,
    getConfig: () => ({ enabled: true, url: 'http://127.0.0.1:8123', token: 'tok' }),
  });
  assert.equal(haCheck.supportsNativeAnnounce(ep1, { streamUrl: 'http://192.168.1.5:4000/chime.wav' }), false);
  assert.equal(haCheck.supportsNativeAnnounce(ep2, { streamUrl: 'http://192.168.1.5:4000/chime.wav' }), true);
  assert.equal(haCheck.supportsNativeAnnounce(ep1, { text: 'Hello' }), true);

  // Non-array JSON on /api/states must be rejected
  const badJson = await listenHttp((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'not an array' }));
  });
  // Cross-origin redirect must be rejected so Bearer token never leaves configured origin
  const redirectTarget = await listenHttp((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  const redirector = await listenHttp((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${redirectTarget.port}/api/states` });
    res.end();
  });
  try {
    const haBad = new HomeAssistantPlayerProvider({
      allowLoopback: true,
      getConfig: () => ({ enabled: true, url: `http://127.0.0.1:${badJson.port}`, token: 'tok' }),
    });
    await assert.rejects(() => haBad.testConnection(), /did not return a JSON state list/i);

    const haRedir = new HomeAssistantPlayerProvider({
      allowLoopback: true,
      getConfig: () => ({ enabled: true, url: `http://127.0.0.1:${redirector.port}`, token: 'secret-bearer' }),
    });
    await assert.rejects(() => haRedir.testConnection(), /cross-origin redirect/i);
  } finally {
    await new Promise<void>((r) => badJson.server.close(() => r()));
    await new Promise<void>((r) => redirector.server.close(() => r()));
    await new Promise<void>((r) => redirectTarget.server.close(() => r()));
  }
});
