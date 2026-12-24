// Milestone 5 UI: Home Assistant & MQTT Auto-Discovery + Room Presets (Siri Shortcuts / Stream Deck / NFC webhooks).
import { useEffect, useState } from 'react';
import { absolute, ago, api, useApi } from './api.ts';
import { toast } from './library.ts';
import { Advanced, Empty, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from './settings-primitives.tsx';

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
  const { data: cfg, error: cfgErr, reload: reloadCfg } = useApi<SmartHomeCfg>('/smart-home/config');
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
      toast(r.runtime.connected ? 'Saved. Connected to the MQTT broker and published to Home Assistant.' : r.runtime.lastError ? `Saved, but MQTT reported: ${r.runtime.lastError}` : 'MQTT settings saved.');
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
      toast(r.connected ? `Published ${r.entityPayloads} Home Assistant entities across ${r.players} rooms.` : `Prepared ${r.entityPayloads} entities. Turn on MQTT and connect the broker to publish them.`);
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
      toast('Copied the Home Assistant configuration.yaml snippet.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const createPreset = async () => {
    if (!presetName.trim()) { toast('Give the preset a name.'); return; }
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
      toast('Created the room preset and its webhook address.');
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
      toast(`Started room preset “${p.name}”.`);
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
      title="Home Assistant and MQTT"
      lede="Shows Muse 360 speakers in Home Assistant over MQTT, and gives each room preset a web address that a shortcut, NFC tag or button can call."
      badge={cfg?.runtime.connected
        ? <StatusPill tone="ok">Connected</StatusPill>
        : cfg?.enabled
          ? <StatusPill tone="warn">Disconnected</StatusPill>
          : <StatusPill tone="muted">Off</StatusPill>}
    >
      {cfgErr && !cfg && <LoadError what="the MQTT settings" error={cfgErr} retry={reloadCfg} />}
      {cfg?.enabled && !cfg.runtime.connected && cfg.runtime.lastError && <p className="form-error" role="alert">{cfg.runtime.lastError}</p>}
      {cfg?.runtime.connected && (
        <p className="settings-note">
          {cfg.runtime.publishedEntities} {cfg.runtime.publishedEntities === 1 ? 'entity' : 'entities'} published{cfg.runtime.lastPublishAt ? `, last ${ago(cfg.runtime.lastPublishAt)}` : ''}.
        </p>
      )}
      <div className="settings-list">
        <SettingSwitch label="Publish to Home Assistant over MQTT" hint="Home Assistant finds each speaker by itself once the broker is connected." checked={enabled} onChange={setEnabled} />
        <SettingRow label="Broker address" control={(ids) => <input {...ids} className="input-mono" placeholder="mqtt://homeassistant.local:1883" value={brokerUrl} onChange={(e) => setBrokerUrl(e.target.value)} />} />
        <SettingRow label="Username" hint="Leave empty if the broker does not ask for one." control={(ids) => <input {...ids} autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />} />
        <SettingRow label="Password" hint={cfg?.hasPassword ? 'A password is saved; leave this empty to keep it.' : 'Leave empty if the broker does not ask for one.'} state={cfg?.hasPassword ? 'Saved' : undefined} control={(ids) => <input {...ids} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />} />
      </div>
      <Advanced>
        <div className="settings-list">
          <SettingRow label="Topic prefix" hint="Muse 360 publishes its own topics under this." control={(ids) => <input {...ids} className="input-mono" placeholder="muse" value={topicPrefix} onChange={(e) => setTopicPrefix(e.target.value)} />} />
          <SettingRow label="Discovery prefix" hint="Change it only if Home Assistant listens somewhere other than homeassistant." control={(ids) => <input {...ids} className="input-mono" placeholder="homeassistant" value={discoveryPrefix} onChange={(e) => setDiscoveryPrefix(e.target.value)} />} />
        </div>
      </Advanced>
      <div className="settings-actions">
        <button type="button" className="pill pill-white" disabled={Boolean(busy)} onClick={() => void saveMqtt()}>
          {busy === 'mqtt' ? 'Saving…' : 'Save changes'}
        </button>
        <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void publishNow()}>
          {busy === 'pub' ? 'Publishing…' : 'Publish to Home Assistant now'}
        </button>
        <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void copyHaYaml()}>
          {busy === 'yaml' ? 'Copying…' : 'Copy Home Assistant YAML'}
        </button>
      </div>

      <h4 className="settings-subhead">Room presets</h4>
      <p className="settings-note">A preset starts music in the rooms you pick, and has a webhook address for Siri Shortcuts, Stream Deck, NFC tags or Home Assistant.</p>
      <div className="settings-subcard">
        <div className="settings-list">
          <SettingRow label="Name" control={(ids) => <input {...ids} placeholder="Morning kitchen" value={presetName} onChange={(e) => setPresetName(e.target.value)} />} />
          <SettingRow label="Volume" hint="Leave empty to keep each room at its current volume." control={(ids) => (
            <span className="with-unit">
              <input {...ids} type="number" min={0} max={100} value={presetVolume} onChange={(e) => setPresetVolume(e.target.value)} />
              <span>%</span>
            </span>
          )} />
          <SettingRow label="Play" control={(ids) => (
            <select {...ids} value={presetSource} onChange={(e) => setPresetSource(e.target.value as RoomPreset['sourceKind'])}>
              <option value="daily_mix">Heavy Rotation daily mix</option>
              <option value="resume">Resume the current queue</option>
              <option value="playlist">A playlist</option>
            </select>
          )} />
        </div>
        {players.length > 0 && (
          <>
            <h4 className="settings-subhead">Rooms</h4>
            <div className="chips" role="group" aria-label="Rooms">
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
          </>
        )}
        <div className="settings-actions">
          <button type="button" className="pill pill-glass" disabled={busy === 'create'} onClick={() => void createPreset()}>
            {busy === 'create' ? 'Adding…' : 'Create preset'}
          </button>
        </div>
      </div>

      {presets.length > 0 ? (
        <ul className="rows">
          {presets.map((p) => {
            const webhookUrl = p.webhookToken ? absolute(`api/smart-home/webhook/${p.webhookToken}`) : '';
            return (
              <li key={p.id} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {p.name}{' '}
                    <StatusPill tone="muted">{p.playerIds.length} {p.playerIds.length === 1 ? 'room' : 'rooms'}</StatusPill>
                    {p.volume !== null ? <StatusPill tone="muted">Volume {p.volume}%</StatusPill> : null}
                  </span>
                  {webhookUrl ? <small className="muted">Webhook: <code>{webhookUrl}</code></small> : null}
                </div>
                <div className="row-actions">
                  <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void runPreset(p)}>
                    {busy === `run:${p.id}` ? 'Running…' : 'Run now'}
                  </button>
                  {webhookUrl ? (
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      onClick={() => void navigator.clipboard?.writeText(webhookUrl).then(() => toast('Copied the webhook address.'))}
                    >
                      Copy URL
                    </button>
                  ) : null}
                  <button type="button" className="pill pill-glass pill-sm pill-danger" disabled={Boolean(busy)} onClick={() => void deletePreset(p)}>
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty>No room presets yet. Create one above to get a webhook address you can call from a shortcut, an NFC tag or an automation.</Empty>
      )}
    </Panel>
  );
}
