// Milestone 5 UI: Home Assistant & MQTT Auto-Discovery + Room Presets (Siri Shortcuts / Stream Deck / NFC webhooks).
import { useEffect, useState } from 'react';
import { absolute, ago, api, useApi } from './api.ts';
import { toast } from './library.ts';
import { Panel, StatusPill } from './settings-primitives.tsx';

type SmartHomeCfg = {
  enabled: boolean;
  brokerUrl: string;
  username: string;
  hasPassword: boolean;
  topicPrefix: string;
  discoveryPrefix: string;
  runtime: {
    connected: boolean;
    lastError: string | null;
    lastPublishAt: string | null;
    publishedEntities: number;
  };
};

type RoomPreset = {
  id: string;
  name: string;
  playerIds: string[];
  volume: number | null;
  sourceKind: 'resume' | 'daily_mix' | 'playlist';
  sourceId: string | null;
  webhookToken: string;
  createdAt: string;
};

type PlayerSummary = { id: string; name: string; primaryProtocol: string; state: string };

export function SmartHomePanel() {
  const { data: cfg, reload: reloadCfg } = useApi<SmartHomeCfg>('/smart-home/config');
  const { data: presetsRes, reload: reloadPresets } = useApi<{ presets: RoomPreset[] }>('/smart-home/presets');
  const { data: playersRes } = useApi<{ players: PlayerSummary[] }>('/music/players');

  const [enabled, setEnabled] = useState(false);
  const [brokerUrl, setBrokerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [topicPrefix, setTopicPrefix] = useState('muse');
  const [discoveryPrefix, setDiscoveryPrefix] = useState('homeassistant');
  const [busy, setBusy] = useState<string | null>(null);

  const [presetName, setPresetName] = useState('');
  const [presetVolume, setPresetVolume] = useState('45');
  const [presetSource, setPresetSource] = useState<'resume' | 'daily_mix' | 'playlist'>('daily_mix');
  const [selectedRooms, setSelectedRooms] = useState<string[]>([]);

  useEffect(() => {
    if (!cfg) return;
    setEnabled(cfg.enabled);
    setBrokerUrl(cfg.brokerUrl);
    setUsername(cfg.username);
    setTopicPrefix(cfg.topicPrefix);
    setDiscoveryPrefix(cfg.discoveryPrefix);
  }, [cfg]);

  const players = playersRes?.players ?? [];
  const presets = presetsRes?.presets ?? [];
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const saveMqtt = async () => {
    setBusy('mqtt');
    try {
      const r = await api<{ runtime: SmartHomeCfg['runtime'] }>('/smart-home/config', {
        method: 'PUT',
        json: {
          enabled,
          brokerUrl,
          username,
          ...(password.trim() ? { password: password.trim() } : {}),
          topicPrefix,
          discoveryPrefix,
        },
      });
      setPassword('');
      toast(r.runtime.connected ? 'Connected to MQTT broker and published Home Assistant discovery.' : r.runtime.lastError ? `Saved (MQTT: ${r.runtime.lastError})` : 'Saved smart home MQTT settings.');
      reloadCfg();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const publishNow = async () => {
    setBusy('pub');
    try {
      const r = await api<{ players: number; entityPayloads: number; connected: boolean }>('/smart-home/mqtt/publish', { method: 'POST' });
      toast(r.connected ? `Published ${r.entityPayloads} Home Assistant entities across ${r.players} rooms.` : `Prepared ${r.entityPayloads} entities (enable & connect MQTT broker first).`);
      reloadCfg();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const copyHaYaml = async () => {
    setBusy('yaml');
    try {
      const r = await api<{ yaml: string }>('/smart-home/ha-export');
      await navigator.clipboard?.writeText(r.yaml);
      toast('Copied Home Assistant configuration.yaml snippet.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const createPreset = async () => {
    if (!presetName.trim()) { toast('Enter a preset name (e.g. Morning Kitchen).'); return; }
    setBusy('create');
    try {
      await api('/smart-home/presets', {
        method: 'POST',
        json: {
          name: presetName.trim(),
          playerIds: selectedRooms,
          volume: presetVolume === '' ? null : Number(presetVolume),
          sourceKind: presetSource,
          sourceId: presetSource === 'daily_mix' ? 'heavy-rotation' : null,
        },
      });
      setPresetName('');
      setSelectedRooms([]);
      toast('Created room preset with Siri Shortcuts / Stream Deck webhook.');
      reloadPresets();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runPreset = async (p: RoomPreset) => {
    setBusy(`run:${p.id}`);
    try {
      await api(`/smart-home/presets/${encodeURIComponent(p.id)}/run`, { method: 'POST' });
      toast(`Triggered room preset “${p.name}”.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const deletePreset = async (p: RoomPreset) => {
    setBusy(`del:${p.id}`);
    try {
      await api(`/smart-home/presets/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      toast(`Removed preset “${p.name}”.`);
      reloadPresets();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const toggleRoom = (id: string) => {
    setSelectedRooms((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <Panel
      title="Home Assistant, MQTT & Room Presets"
      lede="Auto-discover Muse multi-room speakers in Home Assistant via MQTT, or trigger multi-room presets from Siri Shortcuts, NFC tags, and Stream Deck."
      badge={cfg?.runtime.connected
        ? <StatusPill tone="ok">MQTT connected · {cfg.runtime.publishedEntities} entities</StatusPill>
        : cfg?.enabled
          ? <StatusPill tone="warn">{cfg.runtime.lastError || 'Disconnected'}</StatusPill>
          : <StatusPill tone="muted">MQTT off</StatusPill>}
      actions={
        <div className="toolbar">
          <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void copyHaYaml()}>
            {busy === 'yaml' ? 'Copying…' : 'Copy HA YAML'}
          </button>
          <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void publishNow()}>
            {busy === 'pub' ? 'Publishing…' : 'Publish discovery'}
          </button>
          <button type="button" className="pill pill-brand pill-sm" disabled={Boolean(busy)} onClick={() => void saveMqtt()}>
            {busy === 'mqtt' ? 'Saving…' : 'Save MQTT'}
          </button>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: '0.85rem' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: 13 }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Enable Home Assistant MQTT Auto-Discovery bridge
          {cfg?.runtime.lastPublishAt ? <span className="muted"> · last published {ago(cfg.runtime.lastPublishAt)}</span> : null}
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.5rem' }}>
          <input placeholder="mqtt://homeassistant.local:1883" value={brokerUrl} onChange={(e) => setBrokerUrl(e.target.value)} />
          <input placeholder="MQTT username (optional)" value={username} onChange={(e) => setUsername(e.target.value)} />
          <input type="password" placeholder={cfg?.hasPassword ? 'Password (saved)' : 'MQTT password (optional)'} value={password} onChange={(e) => setPassword(e.target.value)} />
          <input placeholder="Topic prefix (muse)" value={topicPrefix} onChange={(e) => setTopicPrefix(e.target.value)} />
          <input placeholder="HA discovery prefix (homeassistant)" value={discoveryPrefix} onChange={(e) => setDiscoveryPrefix(e.target.value)} />
        </div>

        <div className="panel-sub" style={{ marginTop: '0.4rem' }}>
          <h3 className="sub-label">Room presets (Siri Shortcuts · Stream Deck · NFC · Home Assistant)</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.5rem', marginBottom: '0.5rem' }}>
            <input placeholder="Preset name (e.g. Morning Kitchen)" value={presetName} onChange={(e) => setPresetName(e.target.value)} />
            <input type="number" min={0} max={100} placeholder="Volume %" value={presetVolume} onChange={(e) => setPresetVolume(e.target.value)} />
            <select value={presetSource} onChange={(e) => setPresetSource(e.target.value as RoomPreset['sourceKind'])}>
              <option value="daily_mix">Play Heavy Rotation Daily Mix</option>
              <option value="resume">Resume current queue</option>
              <option value="playlist">Play playlist</option>
            </select>
            <button type="button" className="pill pill-brand pill-sm" disabled={busy === 'create'} onClick={() => void createPreset()}>
              {busy === 'create' ? 'Adding…' : 'Create preset'}
            </button>
          </div>

          {players.length > 0 && (
            <div className="chips" style={{ marginBottom: '0.6rem', gap: '0.35rem' }}>
              {players.map((pl) => (
                <button
                  key={pl.id}
                  type="button"
                  aria-pressed={selectedRooms.includes(pl.id)}
                  onClick={() => toggleRoom(pl.id)}
                >
                  {pl.name} ({pl.primaryProtocol})
                </button>
              ))}
            </div>
          )}

          {presets.length > 0 ? (
            <ul className="rows">
              {presets.map((p) => {
                const webhookUrl = p.webhookToken ? absolute(`api/smart-home/webhook/${p.webhookToken}`) : '';
                return (
                  <li key={p.id} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        <strong>{p.name}</strong>{' '}
                        <StatusPill tone="muted">{p.playerIds.length} {p.playerIds.length === 1 ? 'room' : 'rooms'}</StatusPill>
                        {p.volume !== null ? <StatusPill tone="muted">{p.volume}% vol</StatusPill> : null}
                      </span>
                      {webhookUrl ? <small className="muted">Webhook: <code>{webhookUrl}</code></small> : null}
                    </div>
                    <div className="row-actions">
                      <button type="button" className="pill pill-white pill-sm" disabled={Boolean(busy)} onClick={() => void runPreset(p)}>
                        {busy === `run:${p.id}` ? 'Running…' : 'Run now'}
                      </button>
                      {webhookUrl ? (
                        <button
                          type="button"
                          className="pill pill-glass pill-sm"
                          onClick={() => void navigator.clipboard?.writeText(webhookUrl).then(() => toast('Copied Siri Shortcut / Stream Deck webhook URL.'))}
                        >
                          Copy URL
                        </button>
                      ) : null}
                      <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void deletePreset(p)}>
                        Delete
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted" style={{ fontSize: 13, margin: 0 }}>
              No room presets yet. Create one above to get a 1-tap webhook URL for Siri Shortcuts, NFC stickers, Stream Deck, or Home Assistant automations.
            </p>
          )}
        </div>
      </div>
    </Panel>
  );
}
