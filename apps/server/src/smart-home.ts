// Milestone 5: Home Assistant & Smart-Home Media Ecosystem —
// Zero-dependency MQTT 3.1.1 Auto-Discovery bridge, Home Assistant YAML export,
// Room Presets (multi-room volume + grouping + source), and single-URL Siri Shortcuts / Stream Deck webhooks.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { MergedPlayer, PlayerManager } from '@muse/players';
import { can } from './auth.ts';
import { getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { buildDailyMixes } from './opensubsonic.ts';
import { openFields, redactUrlCredentials, sealFields } from './secrets.ts';

export type SmartHomeMqttConfig = {
  enabled: boolean;
  brokerUrl: string; // e.g. mqtt://homeassistant.local:1883 or mqtts://...
  username: string;
  password: string;
  topicPrefix: string; // default: muse
  discoveryPrefix: string; // default: homeassistant
};

export type RoomPreset = {
  id: string;
  name: string;
  playerIds: string[];
  volume: number | null; // 0..100
  sourceKind: 'resume' | 'daily_mix' | 'playlist';
  sourceId: string | null; // mixId or playlistId
  webhookToken: string;
  createdAt: string;
};

const DEFAULT_MQTT: SmartHomeMqttConfig = {
  enabled: false,
  brokerUrl: '',
  username: '',
  password: '',
  topicPrefix: 'muse',
  discoveryPrefix: 'homeassistant',
};

const safeEq = (a: string, b: string) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};

export const slugifyPlayerId = (id: string) =>
  id.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'player';

// ---------- Zero-dependency MQTT 3.1.1 Packet Encoders ----------
function encodeRemainingLength(len: number): Buffer {
  const bytes: number[] = [];
  let x = len;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return Buffer.from(bytes);
}

function encodeMqttString(str: string): Buffer {
  const buf = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

export function encodeMqttConnect(opts: { clientId: string; username?: string; password?: string; keepAliveSec?: number }): Buffer {
  let flags = 0x02; // Clean session
  const payloadParts = [encodeMqttString(opts.clientId)];
  if (opts.username) {
    flags |= 0x80;
    payloadParts.push(encodeMqttString(opts.username));
    if (opts.password) {
      flags |= 0x40;
      payloadParts.push(encodeMqttString(opts.password));
    }
  }
  const keepAlive = Buffer.alloc(2);
  keepAlive.writeUInt16BE(opts.keepAliveSec ?? 60, 0);
  const variableHeader = Buffer.concat([
    encodeMqttString('MQTT'),
    Buffer.from([0x04, flags]), // MQTT 3.1.1
    keepAlive,
  ]);
  const body = Buffer.concat([variableHeader, ...payloadParts]);
  return Buffer.concat([Buffer.from([0x10]), encodeRemainingLength(body.length), body]);
}

export function encodeMqttPublish(topic: string, payload: string, retain = false): Buffer {
  const headerByte = 0x30 | (retain ? 0x01 : 0x00); // QoS 0
  const body = Buffer.concat([encodeMqttString(topic), Buffer.from(payload, 'utf8')]);
  return Buffer.concat([Buffer.from([headerByte]), encodeRemainingLength(body.length), body]);
}

export function encodeMqttSubscribe(packetId: number, topicFilter: string): Buffer {
  const pid = Buffer.alloc(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const body = Buffer.concat([pid, encodeMqttString(topicFilter), Buffer.from([0x00])]);
  return Buffer.concat([Buffer.from([0x82]), encodeRemainingLength(body.length), body]);
}

/** Generates standard Home Assistant MQTT Discovery configs + live state topics for every player. */
export function buildHaDiscoveryPayloads(
  players: MergedPlayer[],
  opts: { topicPrefix?: string; discoveryPrefix?: string } = {},
): { topic: string; payload: string; retain: boolean }[] {
  const prefix = (opts.topicPrefix || 'muse').replace(/^\/+|\/+$/g, '');
  const disc = (opts.discoveryPrefix || 'homeassistant').replace(/^\/+|\/+$/g, '');
  const messages: { topic: string; payload: string; retain: boolean }[] = [];

  for (const p of players) {
    const slug = slugifyPlayerId(p.id);
    const stateTopic = `${prefix}/players/${slug}/state`;
    const cmdTopic = `${prefix}/players/${slug}/cmd`;
    const device = {
      identifiers: [`muse_player_${slug}`],
      name: `Muse · ${p.name}`,
      manufacturer: 'Muse 360',
      model: `${p.primaryProtocol.toUpperCase()} Player`,
    };

    // State sensor (playing / paused / idle + track/artist/album attributes)
    messages.push({
      topic: `${disc}/sensor/muse_${slug}_state/config`,
      retain: true,
      payload: JSON.stringify({
        name: 'Playback State',
        unique_id: `muse_${slug}_state`,
        state_topic: stateTopic,
        value_template: '{{ value_json.state }}',
        json_attributes_topic: stateTopic,
        icon: 'mdi:music-circle',
        device,
      }),
    });

    // Volume slider (0..100)
    messages.push({
      topic: `${disc}/number/muse_${slug}_volume/config`,
      retain: true,
      payload: JSON.stringify({
        name: 'Volume',
        unique_id: `muse_${slug}_volume`,
        state_topic: stateTopic,
        value_template: '{{ value_json.volume }}',
        command_topic: cmdTopic,
        command_template: 'volume:{{ value | int }}',
        min: 0,
        max: 100,
        step: 1,
        unit_of_measurement: '%',
        icon: 'mdi:volume-high',
        device,
      }),
    });

    // Transport buttons (Play, Pause, Stop)
    for (const [action, label, icon] of [
      ['play', 'Play / Resume', 'mdi:play'],
      ['pause', 'Pause', 'mdi:pause'],
      ['stop', 'Stop', 'mdi:stop'],
    ] as const) {
      messages.push({
        topic: `${disc}/button/muse_${slug}_${action}/config`,
        retain: true,
        payload: JSON.stringify({
          name: label,
          unique_id: `muse_${slug}_${action}`,
          command_topic: cmdTopic,
          payload_press: action,
          icon,
          device,
        }),
      });
    }

    // Current live state payload
    messages.push({
      topic: stateTopic,
      retain: true,
      payload: JSON.stringify({
        playerId: p.id,
        name: p.name,
        protocol: p.primaryProtocol,
        state: p.state,
        volume: Math.round(p.volume * 100),
        muted: p.muted,
        track: p.currentTrack?.title ?? null,
        artist: p.currentTrack?.artist ?? null,
        album: p.currentTrack?.album ?? null,
        groupId: p.groupId ?? null,
      }),
    });
  }
  return messages;
}

/** Generates copy-pasteable Home Assistant YAML (`rest_command`) for rooms and room presets. */
export function buildHomeAssistantYaml(baseUrl: string, presets: RoomPreset[]): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const lines = [
    '# Add to Home Assistant configuration.yaml (works with or without MQTT)',
    'rest_command:',
  ];
  if (!presets.length) {
    lines.push('  # Create a Room Preset in Muse 360 first to generate webhook commands.');
  } else {
    for (const pr of presets) {
      const key = `muse_preset_${slugifyPlayerId(pr.name)}`;
      lines.push(`  ${key}:`);
      lines.push(`    url: "${cleanBase}/api/smart-home/webhook/${pr.webhookToken}"`);
      lines.push(`    method: POST`);
    }
  }
  return lines.join('\n') + '\n';
}

const MAX_MQTT_RX_BYTES = 1024 * 1024;
const MQTT_KEEPALIVE_SEC = 60;

/** Minimal persistent MQTT 3.1.1 bridge with auto-discovery publish & inbound command handling. */
class MqttBridge {
  private sock: net.Socket | tls.TLSSocket | null = null;
  private cfg: SmartHomeMqttConfig = structuredClone(DEFAULT_MQTT);
  private connected = false;
  private manualDisconnect = false;
  private lastError: string | null = null;
  private lastPublishAt: string | null = null;
  private publishedEntities = 0;
  private rxBuf = Buffer.alloc(0);
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 2_000;
  private onCommand: (slug: string, cmd: string) => void;

  constructor(onCommand: (slug: string, cmd: string) => void) {
    this.onCommand = onCommand;
  }

  status() {
    return {
      connected: this.connected,
      lastError: this.lastError,
      lastPublishAt: this.lastPublishAt,
      publishedEntities: this.publishedEntities,
    };
  }

  private clearTimers() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  private scheduleReconnect() {
    if (this.manualDisconnect || !this.cfg.enabled || !this.cfg.brokerUrl || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 60_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualDisconnect && this.cfg.enabled && this.cfg.brokerUrl) {
        void this.connectInternal(this.cfg);
      }
    }, delay);
    this.reconnectTimer.unref?.();
  }

  disconnect() {
    this.manualDisconnect = true;
    this.clearTimers();
    this.connected = false;
    this.rxBuf = Buffer.alloc(0);
    if (this.sock) {
      const s = this.sock;
      this.sock = null;
      try { s.end(Buffer.from([0xe0, 0x00])); } catch { /* ignore */ }
      try { s.destroy(); } catch { /* ignore */ }
    }
  }

  async connect(cfg: SmartHomeMqttConfig): Promise<boolean> {
    this.disconnect();
    this.manualDisconnect = false;
    this.reconnectDelayMs = 2_000;
    return this.connectInternal(cfg);
  }

  private async connectInternal(cfg: SmartHomeMqttConfig): Promise<boolean> {
    this.clearTimers();
    this.connected = false;
    this.rxBuf = Buffer.alloc(0);
    if (this.sock) {
      const old = this.sock;
      this.sock = null;
      try { old.destroy(); } catch { /* ignore */ }
    }
    this.cfg = cfg;
    this.lastError = null;
    if (!cfg.enabled || !cfg.brokerUrl) return false;
    let url: URL;
    try {
      url = new URL(cfg.brokerUrl);
    } catch {
      this.lastError = 'Invalid MQTT broker URL';
      return false;
    }
    const isTls = url.protocol === 'mqtts:' || url.protocol === 'ssl:';
    const port = Number(url.port || (isTls ? 8883 : 1883));
    const host = url.hostname;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
      const sock = isTls ? tls.connect({ host, port }) : net.connect({ host, port });
      this.sock = sock;
      const timer = setTimeout(() => {
        if (this.sock === sock && !this.connected) {
          this.lastError = 'MQTT connection timed out';
          try { sock.destroy(); } catch { /* ignore */ }
        }
        finish(false);
      }, 6_000);
      timer.unref?.();

      sock.on('connect', () => {
        const pkt = encodeMqttConnect({
          clientId: `muse360_${randomBytes(4).toString('hex')}`,
          username: cfg.username || undefined,
          password: cfg.password || undefined,
          keepAliveSec: MQTT_KEEPALIVE_SEC,
        });
        sock.write(pkt);
      });

      sock.on('data', (chunk: Buffer) => {
        if (this.sock !== sock) return;
        if (this.rxBuf.length + chunk.length > MAX_MQTT_RX_BYTES) {
          this.lastError = 'MQTT receive buffer overflow';
          this.rxBuf = Buffer.alloc(0);
          sock.destroy();
          return;
        }
        this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
        while (this.rxBuf.length >= 2) {
          const headerByte = this.rxBuf[0]!;
          const type = (headerByte >> 4) & 0x0f;
          const qos = (headerByte >> 1) & 0x03;
          // Decode remaining length
          let mult = 1;
          let rem = 0;
          let idx = 1;
          let b = 0;
          do {
            if (idx >= this.rxBuf.length) return;
            b = this.rxBuf[idx++]!;
            rem += (b & 127) * mult;
            mult *= 128;
          } while ((b & 128) !== 0 && idx < 5);
          if (this.rxBuf.length < idx + rem) return;
          const body = this.rxBuf.subarray(idx, idx + rem);
          this.rxBuf = this.rxBuf.subarray(idx + rem);

          if (type === 2 && body.length >= 2) {
            // CONNACK
            clearTimeout(timer);
            if (body[1] === 0) {
              this.connected = true;
              this.lastError = null;
              this.reconnectDelayMs = 2_000;
              const prefix = (cfg.topicPrefix || 'muse').replace(/^\/+|\/+$/g, '');
              sock.write(encodeMqttSubscribe(1, `${prefix}/players/+/cmd`));
              if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
              this.pingTimer = setInterval(() => {
                if (this.connected && this.sock === sock) {
                  try { sock.write(Buffer.from([0xc0, 0x00])); } catch { /* ignore */ }
                }
              }, MQTT_KEEPALIVE_SEC * 500);
              this.pingTimer.unref?.();
              finish(true);
            } else {
              this.lastError = `MQTT broker rejected connection (code ${body[1]})`;
              this.disconnect();
              finish(false);
            }
          } else if (type === 3 && body.length >= 2) {
            // PUBLISH (QoS 0, 1, or 2)
            const tLen = body.readUInt16BE(0);
            const pidLen = qos > 0 ? 2 : 0;
            if (body.length >= 2 + tLen + pidLen) {
              const topic = body.subarray(2, 2 + tLen).toString('utf8');
              if (qos === 1) {
                const pid = body.readUInt16BE(2 + tLen);
                const puback = Buffer.from([0x40, 0x02, (pid >> 8) & 0xff, pid & 0xff]);
                try { sock.write(puback); } catch { /* ignore */ }
              }
              const payload = body.subarray(2 + tLen + pidLen).toString('utf8').trim();
              const parts = topic.split('/');
              const slug = parts[parts.length - 2] ?? '';
              if (slug && payload) this.onCommand(slug, payload);
            }
          }
        }
      });

      sock.on('error', (err) => {
        clearTimeout(timer);
        finish(false);
        if (this.sock !== sock) return;
        this.lastError = err.message;
        this.connected = false;
      });

      sock.on('close', () => {
        clearTimeout(timer);
        finish(false);
        if (this.sock !== sock) return;
        this.sock = null;
        this.connected = false;
        this.rxBuf = Buffer.alloc(0);
        if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
        this.scheduleReconnect();
      });
    });
  }

  publishPlayers(players: MergedPlayer[]): { published: number; connected: boolean } {
    if (!this.connected || !this.sock) return { published: 0, connected: false };
    const msgs = buildHaDiscoveryPayloads(players, {
      topicPrefix: this.cfg.topicPrefix,
      discoveryPrefix: this.cfg.discoveryPrefix,
    });
    for (const m of msgs) {
      this.sock.write(encodeMqttPublish(m.topic, m.payload, m.retain));
    }
    this.publishedEntities = msgs.length;
    this.lastPublishAt = new Date().toISOString();
    return { published: msgs.length, connected: true };
  }
}

async function loadMqttConfig(db: pg.Pool): Promise<SmartHomeMqttConfig> {
  const raw = await getSetting<Record<string, unknown>>(db, 'smarthome.mqtt').catch(() => null);
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_MQTT);
  const opened = openFields(raw) as Partial<SmartHomeMqttConfig>;
  return { ...DEFAULT_MQTT, ...opened };
}

async function loadPresets(db: pg.Pool): Promise<RoomPreset[]> {
  const raw = await getSetting<RoomPreset[]>(db, 'smarthome.presets').catch(() => null);
  return Array.isArray(raw) ? raw : [];
}

export function smartHomeRoutes(
  app: FastifyInstance,
  { db, players, ensurePlayersLoaded }: { db: pg.Pool; players?: PlayerManager; ensurePlayersLoaded?: () => Promise<void> },
) {
  const bridge = new MqttBridge((slug, cmd) => {
    if (!players) return;
    const match = players.listPlayers().find((p) => slugifyPlayerId(p.id) === slug);
    if (!match) return;
    if (cmd === 'play') void players.resume(match.id).catch(() => undefined);
    else if (cmd === 'pause') void players.pause(match.id).catch(() => undefined);
    else if (cmd === 'stop') void players.stop(match.id).catch(() => undefined);
    else if (cmd === 'mute') void players.setMute(match.id, true).catch(() => undefined);
    else if (cmd === 'unmute') void players.setMute(match.id, false).catch(() => undefined);
    else if (cmd.startsWith('volume:')) {
      const vol = Math.max(0, Math.min(100, Number(cmd.slice(7)) || 0));
      void players.setVolume(match.id, vol / 100).catch(() => undefined);
    }
  });

  app.addHook('onClose', async () => {
    bridge.disconnect();
  });
  // Reconnect a saved, enabled broker at startup (otherwise it stays down until someone re-saves the settings).
  void loadMqttConfig(db).then(async (cfg) => {
    if (cfg.enabled && cfg.brokerUrl && (await bridge.connect(cfg)) && players) bridge.publishPlayers(players.listPlayers());
  }).catch(() => undefined);

  async function executePreset(preset: RoomPreset, triggeredBy: string) {
    if (ensurePlayersLoaded) await ensurePlayersLoaded();
    const results: { playerId: string; ok: boolean; error?: string }[] = [];
    const targetIds = preset.playerIds.filter(Boolean);
    const coordinatorId = targetIds[0];

    // 1. Best-effort multi-room grouping if >1 player selected
    if (players && coordinatorId && targetIds.length > 1) {
      for (const memberId of targetIds.slice(1)) {
        await players.joinGroup(memberId, coordinatorId).catch(() => undefined);
      }
    }

    // 2. Apply target volume & playback action to each player
    for (const pid of targetIds) {
      if (!players) {
        results.push({ playerId: pid, ok: false, error: 'Player manager unavailable' });
        continue;
      }
      try {
        const found = players.getPlayer(pid);
        if (!found) {
          results.push({ playerId: pid, ok: false, error: 'Player offline or not discovered' });
          continue;
        }
        if (preset.volume !== null && preset.volume !== undefined) {
          await players.setVolume(pid, Math.max(0, Math.min(100, preset.volume)) / 100).catch(() => undefined);
        }
        if (preset.sourceKind === 'resume') {
          await players.resume(pid).catch(() => undefined);
        } else {
          // Publish a connect handoff event so browser/Connect players or hardware coordinators can load the mix/playlist
          let tracksCount = 0;
          if (preset.sourceKind === 'daily_mix') {
            const mixes = await buildDailyMixes(db, null);
            const mix = mixes.find((m) => m.id === preset.sourceId) ?? mixes[0];
            tracksCount = mix?.tracks.length ?? 0;
          }
          publish('music-connect', {
            kind: 'preset-triggered',
            presetId: preset.id,
            presetName: preset.name,
            playerId: pid,
            sourceKind: preset.sourceKind,
            sourceId: preset.sourceId,
            volume: preset.volume,
            tracksCount,
          });
        }
        results.push({ playerId: pid, ok: true });
      } catch (e) {
        results.push({ playerId: pid, ok: false, error: (e as Error).message });
      }
    }

    await logActivity(db, {
      kind: 'smarthome.preset',
      message: `Room preset “${preset.name}” triggered by ${triggeredBy} (${results.filter((r) => r.ok).length}/${results.length} rooms ready)`,
      data: { presetId: preset.id, results },
    }).catch(() => undefined);

    return { ok: true, presetId: preset.id, name: preset.name, results };
  }

  // ---------- 1. MQTT & Home Assistant Configuration ----------
  app.get('/api/smart-home/config', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view smart home settings' });
    const cfg = await loadMqttConfig(db);
    return {
      enabled: cfg.enabled,
      brokerUrl: redactUrlCredentials(cfg.brokerUrl),
      username: cfg.username,
      hasPassword: Boolean(cfg.password),
      topicPrefix: cfg.topicPrefix,
      discoveryPrefix: cfg.discoveryPrefix,
      runtime: bridge.status(),
    };
  });

  app.put<{
    Body: {
      enabled?: boolean;
      brokerUrl?: string;
      username?: string;
      password?: string;
      topicPrefix?: string;
      discoveryPrefix?: string;
    };
  }>('/api/smart-home/config', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure smart home settings' });
    const cur = await loadMqttConfig(db);
    const incomingUrl = req.body?.brokerUrl !== undefined ? req.body.brokerUrl.trim() : undefined;
    const brokerUrl = incomingUrl === undefined
      ? cur.brokerUrl
      : (incomingUrl === redactUrlCredentials(cur.brokerUrl) ? cur.brokerUrl : incomingUrl);
    const next: SmartHomeMqttConfig = {
      enabled: req.body?.enabled ?? cur.enabled,
      brokerUrl,
      username: req.body?.username !== undefined ? req.body.username.trim() : cur.username,
      password: req.body?.password !== undefined && req.body.password.trim() ? req.body.password.trim() : cur.password,
      topicPrefix: req.body?.topicPrefix?.trim() || cur.topicPrefix || 'muse',
      discoveryPrefix: req.body?.discoveryPrefix?.trim() || cur.discoveryPrefix || 'homeassistant',
    };
    await setSetting(db, 'smarthome.mqtt', sealFields(next));
    if (next.enabled && next.brokerUrl) {
      const ok = await bridge.connect(next);
      if (ok && players) bridge.publishPlayers(players.listPlayers());
    } else {
      bridge.disconnect();
    }
    return { ok: true, runtime: bridge.status() };
  });

  app.post('/api/smart-home/mqtt/publish', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can publish MQTT discovery' });
    if (ensurePlayersLoaded) await ensurePlayersLoaded();
    const list = players ? players.listPlayers() : [];
    const payloads = buildHaDiscoveryPayloads(list);
    const live = bridge.publishPlayers(list);
    return { ok: true, players: list.length, entityPayloads: payloads.length, ...live };
  });

  // ---------- 2. Home Assistant YAML Export ----------
  app.get('/api/smart-home/ha-export', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can export Home Assistant YAML' });
    const presets = await loadPresets(db);
    const proto = req.protocol || 'http';
    const host = req.headers.host || 'localhost:4000';
    const baseUrl = process.env.MUSE_PUBLIC_URL || `${proto}://${host}`;
    return {
      yaml: buildHomeAssistantYaml(baseUrl, presets),
      presetCount: presets.length,
    };
  });

  // ---------- 3. Room Presets & Single-URL Siri / Stream Deck Webhooks ----------
  app.get('/api/smart-home/presets', async (req, reply) => {
    if (req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'Sign in to view room presets' });
    }
    const presets = await loadPresets(db);
    const isAdmin = !req.user || can(req.user, 'admin');
    return {
      presets: isAdmin ? presets : presets.map(({ webhookToken: _t, ...rest }) => rest),
    };
  });

  app.post<{
    Body: {
      id?: string;
      name: string;
      playerIds: string[];
      volume?: number | null;
      sourceKind?: 'resume' | 'daily_mix' | 'playlist';
      sourceId?: string | null;
    };
  }>('/api/smart-home/presets', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage room presets' });
    const name = req.body?.name?.trim();
    if (!name) return reply.code(400).send({ error: 'Preset name is required' });
    const presets = await loadPresets(db);
    const existing = req.body.id ? presets.find((p) => p.id === req.body.id) : undefined;
    const preset: RoomPreset = {
      id: existing?.id ?? randomUUID(),
      name: name.slice(0, 80),
      playerIds: Array.isArray(req.body.playerIds) ? [...new Set(req.body.playerIds.map(String).filter(Boolean))] : [],
      volume: req.body.volume === null || req.body.volume === undefined ? null : Math.max(0, Math.min(100, Math.round(Number(req.body.volume)))),
      sourceKind: req.body.sourceKind ?? 'resume',
      sourceId: req.body.sourceId ?? null,
      webhookToken: existing?.webhookToken ?? `muse_sh_${randomBytes(18).toString('base64url')}`,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    const next = existing ? presets.map((p) => (p.id === preset.id ? preset : p)) : [preset, ...presets];
    await setSetting(db, 'smarthome.presets', sealFields(next));
    return { ok: true, preset };
  });

  app.delete<{ Params: { id: string } }>('/api/smart-home/presets/:id', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can delete room presets' });
    const presets = await loadPresets(db);
    const next = presets.filter((p) => p.id !== req.params.id);
    await setSetting(db, 'smarthome.presets', sealFields(next));
    return { ok: true, removed: presets.length - next.length };
  });

  app.post<{ Params: { id: string } }>('/api/smart-home/presets/:id/run', async (req, reply) => {
    if (req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'Sign in to run room presets' });
    }
    const presets = await loadPresets(db);
    const preset = presets.find((p) => p.id === req.params.id);
    if (!preset) return reply.code(404).send({ error: 'Room preset not found' });
    return executePreset(preset, req.user?.username ?? 'Admin');
  });

  // Token-authenticated public webhook for Siri Shortcuts, NFC tags, Stream Deck & Home Assistant rest_command.
  const handleWebhook = async (req: { params: { token: string } }, reply: { code: (n: number) => { send: (v: unknown) => unknown } }) => {
    const token = (req.params.token ?? '').trim();
    if (!token) return reply.code(401).send({ error: 'Missing preset webhook token' });
    const presets = await loadPresets(db);
    const preset = presets.find((p) => safeEq(p.webhookToken, token));
    if (!preset) return reply.code(404).send({ error: 'Invalid room preset webhook token' });
    return executePreset(preset, 'Webhook / Shortcut');
  };
  app.post<{ Params: { token: string } }>('/api/smart-home/webhook/:token', handleWebhook);
  app.get<{ Params: { token: string } }>('/api/smart-home/webhook/:token', handleWebhook);
}
