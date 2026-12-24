// Self-Hosted Amazon Alexa Custom Skill (AudioPlayer) Setup, Dynamic Interaction Model Export,
// Voice Command Cheat Sheet, Interactive Voice Simulator & Live Activity Monitor.
import { useCallback, useEffect, useState } from 'react';
import { ago, api } from './api.ts';
import { toast } from './library.ts';
import { Advanced, CopyBox, Empty, Panel, SettingRow, SettingSwitch, StatusPill } from './settings-primitives.tsx';

type AlexaAudioFormat = 'mp3' | 'aac';
type AlexaBitrateKbps = 128 | 192 | 256 | 320;

type AlexaConfigResponse = {
  config: {
    enabled: boolean;
    invocationName: string;
    skillId: string;
    verifySignatures: boolean;
    linkedUserId: string | null;
    audioFormat: AlexaAudioFormat;
    bitrateKbps: AlexaBitrateKbps;
    scrobblePlays: boolean;
    webhookToken: string;
    updatedAt: string;
  };
  remotePublicUrl: string;
  remoteMode: string;
  remoteReady: boolean;
  webhookPath: string;
  webhookUrl: string;
  users: Array<{ id: string; username: string; roles: string[] }>;
  library: { tracks: number; playlists: number; stations: number };
  sessions: Array<{
    deviceId: string;
    shortDeviceId: string;
    queueIndex: number;
    queueLength: number;
    currentTitle: string | null;
    currentArtist: string | null;
    contextLabel: string | null;
    isPlaying: boolean;
    shuffle: boolean;
    loopMode: 'off' | 'all' | 'one';
    updatedAt: string;
  }>;
};

type AlexaActivityRow = {
  id: string;
  deviceId: string;
  requestType: string;
  intentName: string | null;
  slots: Record<string, string>;
  speech: string | null;
  trackSummary: string | null;
  ok: boolean;
  error: string | null;
  createdAt: string;
};

type VoiceSimResult = {
  utterance: string;
  parsedIntent: string;
  slots: Record<string, string>;
  speech: string | null;
  trackSummary: string | null;
  streamReady: boolean;
  streamUrlPreview: string | null;
  metadata: { title?: string; subtitle?: string } | null;
};

const VOICE_GROUPS: Array<{ title: string; examples: string[] }> = [
  {
    title: 'Songs, Artists and Albums',
    examples: [
      'Play {Song}',
      'Play {Song} by {Artist}',
      'Play music by {Artist} / Shuffle {Artist}',
      'Play the album {Album} (by {Artist})',
    ],
  },
  {
    title: 'Playlists, Genres and Decades',
    examples: [
      'Play my playlist {Playlist} / Shuffle my {Playlist} playlist',
      'Play jazz music / Play some synthwave',
      'Play 90s music / Play music from the eighties',
      'Play {Station} radio / Play live radio',
    ],
  },
  {
    title: 'Smart Mixes and Library',
    examples: [
      'Play my liked songs / Shuffle my favorites',
      'Play recently added / Play my most played',
      'Shuffle my library / Surprise me',
      'Play something like this / Start track radio',
    ],
  },
  {
    title: 'Queue, Likes and Controls',
    examples: [
      'Add {Song} to the queue / Play {Song} next',
      'What’s playing? / Who sings this?',
      'Like this song / Add this song to {Playlist}',
      'Next · Previous · Pause · Resume · Shuffle on · Loop on · Repeat',
    ],
  },
];

export function AlexaSkillCard({ refreshKey = 0 }: { refreshKey?: number }) {
  const [data, setData] = useState<AlexaConfigResponse | null>(null);
  const [activity, setActivity] = useState<AlexaActivityRow[]>([]);
  const [loading, setLoading] = useState(true);

  const [enabled, setEnabled] = useState(false);
  const [invocationName, setInvocationName] = useState('muse music');
  const [skillId, setSkillId] = useState('');
  const [verifySignatures, setVerifySignatures] = useState(true);
  const [linkedUserId, setLinkedUserId] = useState<string>('');
  const [audioFormat, setAudioFormat] = useState<AlexaAudioFormat>('mp3');
  const [bitrateKbps, setBitrateKbps] = useState<AlexaBitrateKbps>(256);
  const [scrobblePlays, setScrobblePlays] = useState(true);

  const [busy, setBusy] = useState<string | null>(null);

  const [utterance, setUtterance] = useState('play my liked songs');
  const [simResult, setSimResult] = useState<VoiceSimResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [cfgRes, actRes] = await Promise.all([
        api<AlexaConfigResponse>('/music/alexa/config'),
        api<{ activity: AlexaActivityRow[] }>('/music/alexa/activity').catch(() => ({ activity: [] })),
      ]);
      setData(cfgRes);
      setActivity(actRes.activity ?? []);
      setEnabled(cfgRes.config.enabled);
      setInvocationName(cfgRes.config.invocationName);
      setSkillId(cfgRes.config.skillId);
      setVerifySignatures(cfgRes.config.verifySignatures);
      setLinkedUserId(cfgRes.config.linkedUserId ?? '');
      setAudioFormat(cfgRes.config.audioFormat);
      setBitrateKbps(cfgRes.config.bitrateKbps);
      setScrobblePlays(cfgRes.config.scrobblePlays);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${label}.`);
    } catch {
      toast(text);
    }
  };

  const saveConfig = async (overrides?: Partial<AlexaConfigResponse['config']>) => {
    setBusy('save');
    try {
      await api('/music/alexa/config', {
        method: 'PUT',
        json: {
          enabled: overrides?.enabled ?? enabled,
          invocationName: (overrides?.invocationName ?? invocationName).trim() || 'muse music',
          skillId: (overrides?.skillId ?? skillId).trim(),
          verifySignatures: overrides?.verifySignatures ?? verifySignatures,
          linkedUserId: (overrides?.linkedUserId !== undefined ? overrides.linkedUserId : (linkedUserId || null)),
          audioFormat: overrides?.audioFormat ?? audioFormat,
          bitrateKbps: overrides?.bitrateKbps ?? bitrateKbps,
          scrobblePlays: overrides?.scrobblePlays ?? scrobblePlays,
        },
      });
      toast('Alexa settings saved.');
      await load();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const rotateToken = async () => {
    setBusy('rotate');
    try {
      await api('/music/alexa/rotate-token', { method: 'POST' });
      toast('Secret rotated. Paste the new endpoint address into the Alexa developer console.');
      await load();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const copyModelJson = async () => {
    setBusy('model');
    try {
      const model = await api<Record<string, unknown>>('/music/alexa/model');
      await copyText(JSON.stringify(model, null, 2), 'the interaction model JSON');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runSimulator = async (phrase?: string) => {
    const q = (phrase ?? utterance).trim();
    if (!q) return;
    if (phrase) setUtterance(phrase);
    setBusy('sim');
    try {
      const res = await api<VoiceSimResult>('/music/alexa/test-utterance', {
        method: 'POST',
        json: { utterance: q },
      });
      setSimResult(res);
      const actRes = await api<{ activity: AlexaActivityRow[] }>('/music/alexa/activity').catch(() => null);
      if (actRes) setActivity(actRes.activity);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (loading || !data) return null;

  const inv = invocationName.trim() || 'muse music';

  return (
    <Panel
      title="Amazon Alexa (Echo AudioPlayer)"
      lede="Plays your music library on Echo devices through a private Alexa skill that reaches Muse 360 over HTTPS."
      badge={<StatusPill tone={!enabled ? 'muted' : data.remoteReady ? 'ok' : 'warn'}>{enabled ? (data.remoteReady ? 'On' : 'Needs an HTTPS address') : 'Off'}</StatusPill>}
    >
      {!data.remoteReady ? (
        <div className="callout callout-warn">
          <p>Alexa only connects to <code>https://</code> addresses. Set up remote access with Cloudflare Tunnel, Tailscale Funnel or an HTTPS reverse proxy, and the skill endpoint address appears here.</p>
        </div>
      ) : (
        <>
          <h4 className="settings-subhead">Skill endpoint address</h4>
          <p className="settings-note">
            Reached through {data.remoteMode === 'cloudflare' ? 'Cloudflare Tunnel' : data.remoteMode === 'tailscale' ? 'Tailscale Funnel' : 'your HTTPS remote access'}. Paste it into the Alexa developer console.
          </p>
          <CopyBox value={data.webhookUrl} label="the skill endpoint address" />
        </>
      )}

      <div className="settings-list">
        <SettingSwitch label="Alexa skill" hint="Answers requests from the skill and streams audio to Echo devices." checked={enabled} onChange={setEnabled} />
        <SettingRow
          label="Invocation name"
          hint="Two or more words, said after “Alexa, ask”."
          control={(ids) => <input {...ids} value={invocationName} onChange={(e) => setInvocationName(e.target.value)} placeholder="muse music" />}
        />
        <SettingRow
          label="Muse 360 account"
          hint="Alexa plays this person’s library, playlists and liked songs."
          control={(ids) => (
            <select {...ids} value={linkedUserId} onChange={(e) => setLinkedUserId(e.target.value)}>
              <option value="">Default admin account</option>
              {data.users.map((u) => (
                <option key={u.id} value={u.id}>{u.username}</option>
              ))}
            </select>
          )}
        />
        <SettingSwitch label="Scrobble Echo plays" hint="Counts a track as played once an Echo finishes it." checked={scrobblePlays} onChange={setScrobblePlays} />
      </div>
      <Advanced>
        <div className="settings-list">
          <SettingRow
            label="Audio format"
            hint="Every Echo plays MP3."
            control={(ids) => (
              <select {...ids} value={audioFormat} onChange={(e) => setAudioFormat(e.target.value as AlexaAudioFormat)}>
                <option value="mp3">MP3</option>
                <option value="aac">AAC (M4A)</option>
              </select>
            )}
          />
          <SettingRow
            label="Bitrate"
            hint="256 suits most connections."
            control={(ids) => (
              <span className="with-unit">
                <select {...ids} value={bitrateKbps} onChange={(e) => setBitrateKbps(Number(e.target.value) as AlexaBitrateKbps)}>
                  <option value={128}>128</option>
                  <option value={192}>192</option>
                  <option value={256}>256</option>
                  <option value={320}>320</option>
                </select>
                <span>kbps</span>
              </span>
            )}
          />
          <SettingRow
            label="Skill ID"
            hint="Only requests from this skill are accepted; leave empty to accept any skill."
            control={(ids) => <input {...ids} className="input-mono" value={skillId} onChange={(e) => setSkillId(e.target.value)} placeholder="amzn1.ask.skill.…" />}
          />
          <SettingSwitch label="Verify Amazon signatures" hint="Rejects requests that Amazon did not sign; leave it on unless you are testing." checked={verifySignatures} onChange={setVerifySignatures} />
          {data.remoteReady && (
            <SettingRow
              label="Endpoint secret"
              hint="Rotating it changes the endpoint address, so the old one stops working."
              control={(ids) => (
                <button aria-describedby={ids['aria-describedby']} type="button" className="pill pill-glass pill-sm" disabled={busy === 'rotate'} onClick={() => void rotateToken()}>
                  {busy === 'rotate' ? 'Rotating…' : 'Rotate secret'}
                </button>
              )}
            />
          )}
        </div>
      </Advanced>
      <div className="settings-actions">
        <button type="button" className="pill pill-white" disabled={busy === 'save'} onClick={() => void saveConfig()}>
          {busy === 'save' ? 'Saving…' : 'Save changes'}
        </button>
        <button type="button" className="pill pill-glass" disabled={busy === 'model'} onClick={() => void copyModelJson()}>
          {busy === 'model' ? 'Building…' : 'Copy interaction model JSON'}
        </button>
        <a href="api/music/alexa/model?download=1" download="muse-alexa-interaction-model.json" className="pill pill-glass">
          Download interaction model JSON
        </a>
      </div>

      <h4 className="settings-subhead">Set up the skill in the Alexa developer console</h4>
      <p className="settings-note">The skill stays in development mode on your own Amazon account, so it needs no store review.</p>
      <ol className="settings-note">
        <li>
          Sign in to <code>developer.amazon.com/alexa/console/ask</code> with the Amazon account your Echo uses, then choose <strong>Create Skill</strong>, <strong>Custom</strong> and <strong>Provision your own</strong>.
        </li>
        <li>
          Open <strong>Interfaces</strong>, turn on <strong>Audio Player</strong> and choose <strong>Save Interfaces</strong>.
        </li>
        <li>
          Open <strong>Interaction Model</strong>, then <strong>JSON Editor</strong>, paste the interaction model JSON from above (it lists your {data.library.tracks} tracks, {data.library.playlists} playlists and {data.library.stations} radio stations) and choose <strong>Save and Build Model</strong>.
        </li>
        <li>
          Open <strong>Endpoint</strong>, choose <strong>HTTPS</strong>, paste the skill endpoint address, pick the option for a sub-domain of a domain with a wildcard certificate, save, and say “Alexa, ask {inv} to play my liked songs.”
        </li>
      </ol>
      <p className="settings-note">
        Amazon plays a custom skill only on the Echo that heard you, not on a multi-room group. Turn on music-only remote mode if the tunnel should carry nothing but music and Alexa streaming.
      </p>

      <Advanced label="Voice commands">
        {VOICE_GROUPS.map((g) => (
          <div key={g.title}>
            <h4 className="settings-subhead">{g.title}</h4>
            <ul className="settings-note">
              {g.examples.map((ex) => (
                <li key={ex}>“Alexa, ask {inv} to {ex.toLowerCase()}”</li>
              ))}
            </ul>
          </div>
        ))}
      </Advanced>

      <h4 className="settings-subhead">Try a voice command</h4>
      <div className="settings-list">
        <SettingRow
          label="Phrase"
          hint={`What you would say after “Alexa, ask ${inv} to”.`}
          control={(ids) => (
            <>
              <input
                {...ids}
                value={utterance}
                onChange={(e) => setUtterance(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void runSimulator(); }}
                placeholder="play 90s music"
              />
              <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'sim' || !utterance.trim()} onClick={() => void runSimulator()}>
                {busy === 'sim' ? 'Testing…' : 'Test command'}
              </button>
            </>
          )}
        />
      </div>
      <div className="toolbar">
        {[
          'play my liked songs',
          'play recently added',
          'shuffle my library',
          'what is playing',
          'how many songs do I have',
        ].map((preset) => (
          <button key={preset} type="button" className="pill pill-glass pill-sm" disabled={busy === 'sim'} onClick={() => void runSimulator(preset)}>
            “{preset}”
          </button>
        ))}
      </div>
      {simResult && (
        <div className="callout">
          <div className="toolbar">
            <StatusPill tone="info">{simResult.parsedIntent}</StatusPill>
            {Object.entries(simResult.slots).map(([k, v]) => (
              <StatusPill key={k}>{k}: {v}</StatusPill>
            ))}
          </div>
          {simResult.speech && <p><strong>Alexa says:</strong> “{simResult.speech}”</p>}
          {simResult.trackSummary && <p className="muted"><strong>Matched:</strong> {simResult.trackSummary}</p>}
          {simResult.streamUrlPreview && (
            <p className="muted">
              <strong>Signed stream address:</strong> <code>{simResult.streamUrlPreview}</code>
              {!simResult.streamReady && ' (a placeholder until an HTTPS remote access address is saved)'}
            </p>
          )}
        </div>
      )}

      <Advanced label={`Sessions and recent requests (${activity.length})`}>
        {data.sessions.length > 0 && (
          <>
            <h4 className="settings-subhead">Echo devices playing now ({data.sessions.length})</h4>
            <ul className="rows">
              {data.sessions.map((s) => (
                <li key={s.deviceId} className="row">
                  <div className="row-main">
                    <span className="row-title">{s.shortDeviceId}</span>
                    <small className="muted">
                      {s.currentTitle ? `${s.currentTitle}, ${s.currentArtist ?? ''}` : 'Idle'}
                      {s.queueLength > 0 ? ` (${s.queueIndex + 1}/${s.queueLength})` : ''}
                    </small>
                    <small className="muted">
                      {s.isPlaying ? 'Playing' : 'Paused'}
                      {s.shuffle ? ' · Shuffle' : ''}
                      {s.loopMode !== 'off' ? ` · Loop ${s.loopMode}` : ''}
                      {' · '}{ago(s.updatedAt)}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
        <h4 className="settings-subhead">Recent requests</h4>
        {activity.length === 0 ? (
          <Empty>No Alexa requests yet. Ask your Echo to play something, or try a phrase above.</Empty>
        ) : (
          <ul className="rows">
            {activity.slice(0, 12).map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {a.intentName || a.requestType}{' '}
                    {!a.ok && <StatusPill tone="bad">Failed</StatusPill>}
                  </span>
                  <small className="muted">{a.deviceId} · {ago(a.createdAt)}</small>
                  {a.speech && <small className="muted">“{a.speech}”</small>}
                  {a.trackSummary && <small className="muted">{a.trackSummary}</small>}
                  {a.error && <small className="s-problem">{a.error}</small>}
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="settings-actions">
          <button type="button" className="pill pill-glass" onClick={() => void load()}>Refresh</button>
        </div>
      </Advanced>
    </Panel>
  );
}
