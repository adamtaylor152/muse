// Self-Hosted Amazon Alexa Custom Skill (AudioPlayer) Setup, Dynamic Interaction Model Export,
// Voice Command Cheat Sheet, Interactive Voice Simulator & Live Activity Monitor.
import { useCallback, useEffect, useState } from 'react';
import { ago, api } from './api.ts';
import { toast } from './library.ts';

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
    title: 'Songs, Artists & Albums',
    examples: [
      'Play {Song}',
      'Play {Song} by {Artist}',
      'Play music by {Artist} / Shuffle {Artist}',
      'Play the album {Album} (by {Artist})',
    ],
  },
  {
    title: 'Playlists, Genres & Decades',
    examples: [
      'Play my playlist {Playlist} / Shuffle my {Playlist} playlist',
      'Play jazz music / Play some synthwave',
      'Play 90s music / Play music from the eighties',
      'Play {Station} radio / Play live radio',
    ],
  },
  {
    title: 'Smart Mixes & Library',
    examples: [
      'Play my liked songs / Shuffle my favorites',
      'Play recently added / Play my most played',
      'Shuffle my library / Surprise me',
      'Play something like this / Start track radio',
    ],
  },
  {
    title: 'Queue, Likes & Controls',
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
  const [showCommands, setShowCommands] = useState(false);
  const [showActivity, setShowActivity] = useState(false);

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
      toast('Saved Amazon Alexa skill settings.');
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
      toast('Rotated Alexa webhook secret & stream signing key. Update your Alexa Developer Console endpoint URL.');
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
      await copyText(JSON.stringify(model, null, 2), 'Alexa Interaction Model JSON');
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
    <section className="card" style={{ padding: '1.15rem 1.25rem', marginBottom: '1.25rem', display: 'grid', gap: '1rem' }}>
      {/* Header */}
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <span className="page-kicker kicker-music">Voice Streaming · Self-Hosted Alexa Skill</span>
          <h2 style={{ margin: '2px 0 0', fontSize: 19 }}>Amazon Alexa (Echo AudioPlayer)</h2>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Stream your Muse library directly to Echo devices over your Cloudflare Tunnel, Tailscale Funnel, or HTTPS proxy.
            Ask Alexa for songs, artists, albums, playlists, genres, decades, favorites, live radio, or similar mixes.
          </p>
        </div>
        <div className="toolbar" style={{ gap: 8 }}>
          <span
            className="tag"
            style={{
              fontSize: 11.5,
              background: enabled && data.remoteReady ? 'rgba(29,185,84,0.18)' : undefined,
              borderColor: enabled && data.remoteReady ? 'rgba(29,185,84,0.4)' : undefined,
            }}
          >
            {enabled ? (data.remoteReady ? 'Alexa Skill Live' : 'Needs HTTPS URL') : 'Disabled'}
          </span>
        </div>
      </div>

      {/* HTTPS Readiness Banner */}
      {!data.remoteReady ? (
        <div
          style={{
            padding: '0.8rem 1rem',
            borderRadius: 10,
            background: 'rgba(251,191,36,0.12)',
            border: '1px solid rgba(251,191,36,0.35)',
            fontSize: 12.5,
          }}
        >
          <strong>Public HTTPS Remote Access Required:</strong> Amazon Alexa only connects to <code>https://</code> endpoints.
          Configure your Cloudflare Tunnel, Tailscale Funnel, or HTTPS reverse proxy in <strong>Remote Access</strong> above,
          and your Alexa webhook URL will appear here automatically.
        </div>
      ) : (
        <div
          style={{
            padding: '0.85rem 1rem',
            borderRadius: 10,
            background: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.09)',
            display: 'grid',
            gap: 8,
          }}
        >
          <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <strong style={{ fontSize: 13 }}>Alexa Skill HTTPS Endpoint URL</strong>
            <span className="muted" style={{ fontSize: 11.5 }}>
              Via {data.remoteMode === 'cloudflare' ? 'Cloudflare Tunnel' : data.remoteMode === 'tailscale' ? 'Tailscale Funnel' : 'HTTPS Remote Access'}
            </span>
          </div>
          <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
            <code
              style={{
                flex: '1 1 300px',
                padding: '6px 10px',
                borderRadius: 8,
                background: 'rgba(0,0,0,0.38)',
                fontSize: 12,
                wordBreak: 'break-all',
              }}
            >
              {data.webhookUrl}
            </code>
            <button
              type="button"
              className="pill pill-brand pill-sm"
              onClick={() => void copyText(data.webhookUrl, 'Alexa HTTPS Endpoint URL')}
            >
              Copy Endpoint URL
            </button>
            <button
              type="button"
              className="pill pill-glass pill-sm"
              disabled={busy === 'rotate'}
              onClick={() => void rotateToken()}
            >
              {busy === 'rotate' ? 'Rotating…' : 'Rotate Secret'}
            </button>
          </div>
        </div>
      )}

      {/* Core Settings */}
      <div style={{ display: 'grid', gap: '0.75rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', alignItems: 'center' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Enable Alexa Custom Skill webhook & audio streaming
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={verifySignatures}
              onChange={(e) => setVerifySignatures(e.target.checked)}
            />
            Verify Amazon RSA signatures (recommended)
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={scrobblePlays}
              onChange={(e) => setScrobblePlays(e.target.checked)}
            />
            Scrobble completed Echo plays
          </label>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.6rem' }}>
          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span className="muted">Invocation Name (2+ words)</span>
            <input
              value={invocationName}
              onChange={(e) => setInvocationName(e.target.value)}
              placeholder="muse music"
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span className="muted">Alexa Skill ID (optional lock)</span>
            <input
              value={skillId}
              onChange={(e) => setSkillId(e.target.value)}
              placeholder="amzn1.ask.skill.…"
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span className="muted">Linked Muse Account</span>
            <select value={linkedUserId} onChange={(e) => setLinkedUserId(e.target.value)}>
              <option value="">Default Admin Account</option>
              {data.users.map((u) => (
                <option key={u.id} value={u.id}>{u.username}</option>
              ))}
            </select>
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span className="muted">Echo Audio Codec</span>
            <select value={audioFormat} onChange={(e) => setAudioFormat(e.target.value as AlexaAudioFormat)}>
              <option value="mp3">MP3 (Universal Echo compatibility)</option>
              <option value="aac">AAC / M4A</option>
            </select>
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
            <span className="muted">Transcode Bitrate</span>
            <select value={bitrateKbps} onChange={(e) => setBitrateKbps(Number(e.target.value) as AlexaBitrateKbps)}>
              <option value={128}>128 kbps</option>
              <option value={192}>192 kbps</option>
              <option value={256}>256 kbps (Recommended)</option>
              <option value={320}>320 kbps</option>
            </select>
          </label>
        </div>

        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="pill pill-brand pill-sm"
            disabled={busy === 'save'}
            onClick={() => void saveConfig()}
          >
            {busy === 'save' ? 'Saving…' : 'Save Alexa Settings'}
          </button>
          <button
            type="button"
            className="pill pill-glass pill-sm"
            disabled={busy === 'model'}
            onClick={() => void copyModelJson()}
          >
            {busy === 'model' ? 'Building JSON…' : 'Copy Interaction Model JSON'}
          </button>
          <a
            href="/api/music/alexa/model?download=1"
            download="muse-alexa-interaction-model.json"
            className="pill pill-glass pill-sm"
            style={{ textDecoration: 'none' }}
          >
            Download Model JSON
          </a>
          <button
            type="button"
            className="pill pill-glass pill-sm"
            onClick={() => setShowCommands((v) => !v)}
          >
            {showCommands ? 'Hide Voice Commands' : 'Voice Commands Guide'}
          </button>
          <button
            type="button"
            className="pill pill-glass pill-sm"
            onClick={() => setShowActivity((v) => !v)}
          >
            {showActivity ? 'Hide Activity Log' : `Sessions & Log (${activity.length})`}
          </button>
        </div>
      </div>

      {/* 4-Step Setup Guide */}
      <div
        style={{
          padding: '0.85rem 1rem',
          borderRadius: 10,
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid rgba(255,255,255,0.07)',
          fontSize: 12.5,
          lineHeight: 1.55,
        }}
      >
        <strong style={{ display: 'block', marginBottom: 4, fontSize: 13 }}>Quick Setup in Amazon Alexa Developer Console (Private Dev Mode — No Store Certification Needed)</strong>
        <ol style={{ margin: 0, paddingLeft: '1.2rem', display: 'grid', gap: 3 }} className="muted">
          <li>
            Sign in to <code>developer.amazon.com/alexa/console/ask</code> with the same Amazon account as your Echo, click <strong>Create Skill</strong> → <strong>Custom</strong> → <strong>Provision your own</strong>.
          </li>
          <li>
            In the left sidebar open <strong>Interfaces</strong>, toggle <strong>Audio Player</strong> ON, and click <strong>Save Interfaces</strong>.
          </li>
          <li>
            Open <strong>Interaction Model → JSON Editor</strong>, paste the <strong>Interaction Model JSON</strong> above (automatically seeded with your {data.library.tracks} tracks, {data.library.playlists} playlists &amp; {data.library.stations} radio stations), then click <strong>Save &amp; Build Model</strong>.
          </li>
          <li>
            Open <strong>Endpoint → HTTPS</strong>, paste your <strong>Alexa HTTPS Endpoint URL</strong>, select <em>“My development endpoint is a sub-domain of a domain that has a wildcard certificate”</em> (works with Cloudflare Tunnel &amp; Tailscale), save, and say: <strong>“Alexa, ask {inv} to play my liked songs.”</strong>
          </li>
        </ol>
        <p className="muted" style={{ margin: '6px 0 0', fontSize: 11.5 }}>
          Note: Amazon limits custom AudioPlayer skills to the single Echo that hears you (native multi-room groups are restricted by Amazon to commercial providers).
          Enable <strong>Music-Only Remote Mode</strong> above if you want your Cloudflare Tunnel restricted strictly to music &amp; Alexa streaming.
        </p>
      </div>

      {/* Collapsible Voice Commands Cheat Sheet */}
      {showCommands && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '0.75rem',
            padding: '0.85rem 1rem',
            borderRadius: 10,
            background: 'rgba(255,255,255,0.03)',
            border: '1px solid rgba(255,255,255,0.07)',
          }}
        >
          {VOICE_GROUPS.map((g) => (
            <div key={g.title} style={{ display: 'grid', gap: 4, alignContent: 'start' }}>
              <strong style={{ fontSize: 12.5 }}>{g.title}</strong>
              <ul style={{ margin: 0, paddingLeft: '1.05rem', fontSize: 12, display: 'grid', gap: 3 }} className="muted">
                {g.examples.map((ex) => (
                  <li key={ex}>“Alexa, ask {inv} to {ex.toLowerCase()}”</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {/* Interactive Voice Simulator */}
      <div
        style={{
          padding: '0.85rem 1rem',
          borderRadius: 10,
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid rgba(255,255,255,0.07)',
          display: 'grid',
          gap: 8,
        }}
      >
        <strong style={{ fontSize: 13 }}>Voice Command Simulator</strong>
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          <input
            value={utterance}
            onChange={(e) => setUtterance(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void runSimulator(); }}
            placeholder='Try: play bohemian rhapsody by queen, play 90s music, play my favorites…'
            style={{ flex: '1 1 260px', minWidth: 200 }}
          />
          <button
            type="button"
            className="pill pill-brand pill-sm"
            disabled={busy === 'sim' || !utterance.trim()}
            onClick={() => void runSimulator()}
          >
            {busy === 'sim' ? 'Testing…' : 'Test Command'}
          </button>
        </div>
        <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
          {[
            'play my liked songs',
            'play recently added',
            'shuffle my library',
            'what is playing',
            'how many songs do I have',
          ].map((preset) => (
            <button
              key={preset}
              type="button"
              className="pill pill-glass pill-sm"
              style={{ fontSize: 11.5 }}
              disabled={busy === 'sim'}
              onClick={() => void runSimulator(preset)}
            >
              “{preset}”
            </button>
          ))}
        </div>
        {simResult && (
          <div
            style={{
              padding: '0.7rem 0.85rem',
              borderRadius: 8,
              background: 'rgba(0,0,0,0.3)',
              fontSize: 12.5,
              display: 'grid',
              gap: 4,
            }}
          >
            <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="tag" style={{ fontSize: 11 }}>{simResult.parsedIntent}</span>
              {Object.entries(simResult.slots).map(([k, v]) => (
                <span key={k} className="tag" style={{ fontSize: 11 }}>{k}: {v}</span>
              ))}
            </div>
            {simResult.speech && <div><strong>Alexa says:</strong> “{simResult.speech}”</div>}
            {simResult.trackSummary && <div className="muted"><strong>Matched:</strong> {simResult.trackSummary}</div>}
            {simResult.streamUrlPreview && (
              <div className="muted" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                <strong>Signed Stream URL:</strong> <code>{simResult.streamUrlPreview}</code>
                {!simResult.streamReady && ' (placeholder until HTTPS Remote Access URL is saved)'}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Active Echo Sessions & Recent Activity */}
      {showActivity && (
        <div style={{ display: 'grid', gap: 10 }}>
          {data.sessions.length > 0 && (
            <div style={{ display: 'grid', gap: 6 }}>
              <strong style={{ fontSize: 13 }}>Active Echo Sessions ({data.sessions.length})</strong>
              {data.sessions.map((s) => (
                <div
                  key={s.deviceId}
                  className="toolbar"
                  style={{
                    justifyContent: 'space-between',
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'rgba(255,255,255,0.03)',
                    fontSize: 12,
                  }}
                >
                  <div>
                    <strong>{s.shortDeviceId}</strong>{' '}
                    <span className="muted">
                      {s.currentTitle ? `${s.currentTitle} — ${s.currentArtist ?? ''}` : 'Idle'}
                      {s.queueLength > 0 ? ` (${s.queueIndex + 1}/${s.queueLength})` : ''}
                    </span>
                  </div>
                  <span className="muted">
                    {s.isPlaying ? 'Playing' : 'Paused'}
                    {s.shuffle ? ' · Shuffle' : ''}
                    {s.loopMode !== 'off' ? ` · Loop ${s.loopMode}` : ''}
                    {' · '}{ago(s.updatedAt)}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div style={{ display: 'grid', gap: 6 }}>
            <div className="toolbar" style={{ justifyContent: 'space-between' }}>
              <strong style={{ fontSize: 13 }}>Recent Voice &amp; Playback Events</strong>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => void load()}>
                Refresh
              </button>
            </div>
            {activity.length === 0 ? (
              <span className="muted" style={{ fontSize: 12 }}>No Alexa requests logged yet.</span>
            ) : (
              activity.slice(0, 12).map((a) => (
                <div
                  key={a.id}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: a.ok ? 'rgba(255,255,255,0.03)' : 'rgba(248,113,113,0.12)',
                    fontSize: 12,
                    display: 'grid',
                    gap: 2,
                  }}
                >
                  <div className="toolbar" style={{ justifyContent: 'space-between', gap: 8 }}>
                    <strong>{a.intentName || a.requestType}</strong>
                    <span className="muted">{a.deviceId} · {ago(a.createdAt)}</span>
                  </div>
                  {a.speech && <div className="muted">“{a.speech}”</div>}
                  {a.trackSummary && <div className="muted">{a.trackSummary}</div>}
                  {a.error && <div style={{ color: '#f87171' }}>{a.error}</div>}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </section>
  );
}
