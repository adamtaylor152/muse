import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.ts';
import { buildHaDiscoveryPayloads, buildHomeAssistantYaml, encodeMqttConnect, encodeMqttPublish, encodeMqttSubscribe } from '../src/smart-home.ts';
import { testDb } from './db.ts';

test('MQTT 3.1.1 packet encoders and Home Assistant discovery generators produce valid wire payloads', () => {
  const conn = encodeMqttConnect({ clientId: 'muse360_test', username: 'ha', password: 'pw' });
  assert.equal(conn[0], 0x10);
  assert.ok(conn.includes(Buffer.from('MQTT')));

  const pub = encodeMqttPublish('muse/players/kitchen/state', '{"state":"playing"}', true);
  assert.equal(pub[0], 0x31); // PUBLISH QoS 0 + retain

  const sub = encodeMqttSubscribe(1, 'muse/players/+/cmd');
  assert.equal(sub[0], 0x82);

  const payloads = buildHaDiscoveryPayloads([
    {
      id: 'sonos:kitchen',
      name: 'Kitchen Sonos',
      primaryProtocol: 'sonos',
      protocols: ['sonos'],
      endpoints: [],
      capabilities: ['play', 'pause', 'stop', 'volume'],
      host: '192.168.1.50',
      state: 'playing',
      volume: 0.42,
      muted: false,
      positionSec: 12,
      durationSec: 200,
      currentTrack: { key: 't1', title: 'Around the World', artist: 'Daft Punk', album: 'Homework' },
      queue: [],
      queueIndex: 0,
      groupId: null,
    } as never,
  ]);
  assert.equal(payloads.length, 6); // state sensor, volume number, 3 transport buttons, live state payload
  assert.ok(payloads.some((m) => m.topic === 'homeassistant/sensor/muse_sonos_kitchen_state/config'));
  assert.ok(payloads.some((m) => m.topic === 'muse/players/sonos_kitchen/state' && m.payload.includes('Around the World')));
});

test('Smart Home Room Presets, HA YAML export, and public Siri/Stream Deck webhooks work end-to-end', async () => {
  const { db, drop } = await testDb('smart_home_milestone5');
  try {
    const app = buildApp({ db });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'password1234' } });
    assert.equal(setup.statusCode, 201);
    const cookie = String(setup.headers['set-cookie']).split(';')[0]!;

    // 1. Create a Room Preset
    const create = await app.inject({
      method: 'POST',
      url: '/api/smart-home/presets',
      headers: { cookie },
      payload: { name: 'Morning Kitchen', playerIds: ['sonos:kitchen'], volume: 40, sourceKind: 'daily_mix', sourceId: 'heavy-rotation' },
    });
    assert.equal(create.statusCode, 200);
    const preset = create.json().preset as { id: string; webhookToken: string; name: string };
    assert.match(preset.webhookToken, /^muse_sh_/);

    // 2. Export Home Assistant configuration.yaml snippet
    const exp = await app.inject({ method: 'GET', url: '/api/smart-home/ha-export', headers: { cookie } });
    assert.equal(exp.statusCode, 200);
    assert.match(exp.json().yaml, /muse_preset_morning_kitchen/);
    assert.match(exp.json().yaml, new RegExp(preset.webhookToken));

    // 3. Trigger preset via unauthenticated single-URL webhook (Siri Shortcuts / Stream Deck)
    const hook = await app.inject({ method: 'POST', url: `/api/smart-home/webhook/${preset.webhookToken}` });
    assert.equal(hook.statusCode, 200);
    assert.equal(hook.json().ok, true);
    assert.equal(hook.json().name, 'Morning Kitchen');

    // Invalid token returns 404
    const badHook = await app.inject({ method: 'POST', url: '/api/smart-home/webhook/muse_sh_invalid' });
    assert.equal(badHook.statusCode, 404);

    // 4. MQTT publish endpoint prepares discovery payloads cleanly
    const pub = await app.inject({ method: 'POST', url: '/api/smart-home/mqtt/publish', headers: { cookie } });
    assert.equal(pub.statusCode, 200);
    assert.equal(pub.json().ok, true);

    // 5. Delete preset
    const del = await app.inject({ method: 'DELETE', url: `/api/smart-home/presets/${preset.id}`, headers: { cookie } });
    assert.equal(del.statusCode, 200);
    assert.equal(del.json().removed, 1);

    const yamlEmpty = buildHomeAssistantYaml('https://muse.local', []);
    assert.match(yamlEmpty, /rest_command:/);

    await app.close();
  } finally {
    await drop();
  }
});
