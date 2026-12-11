// Milestone 4A — Muse Connect (Session Handoff & Remote Control), Multi-Room Speaker Picker
// (Sonos S1/S2 + Grouping, Google Cast, DLNA/UPnP, Local Server DAC / Jukebox) & Muse Jam Collaborative Queues.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, onLive } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { toast } from './library.ts';

export type ConnectTrack = {
  key: string;
  fileId?: string | null;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  durationMs?: number | null;
  audioFormat?: string | null;
  bitDepth?: number | null;
  sampleRateKhz?: number | null;
  bitrateKbps?: number | null;
};

export type MergedPlayerDto = {
  id: string;
  name: string;
  primaryProtocol: string;
  protocols: string[];
  capabilities: string[];
  host: string;
  model?: string | null;
  manufacturer?: string | null;
  state: 'idle' | 'playing' | 'paused' | 'buffering' | 'unavailable';
  volume: number;
  muted: boolean;
  currentTrack: ConnectTrack | null;
  positionSec: number;
  durationSec: number;
  queue: ConnectTrack[];
  queueIndex: number;
  groupId?: string | null;
  groupCoordinatorId?: string | null;
  groupMemberIds?: string[];
  online: boolean;
  isStatic?: boolean;
  endpoints?: Array<{ staticConfigId?: string | null; protocol: string }>;
};

export type JamSessionDto = {
  id: string;
  code: string;
  hostUserId: string;
  hostName: string;
  targetPlayerId: string | null;
  title: string;
  queue: ConnectTrack[];
  queueIndex: number;
  playing: boolean;
  positionSec: number;
  allowGuestControl: boolean;
  participants: Array<{ id: string; name: string; joinedAt: string }>;
  expiresAt: string;
};

export type LocalPlayerSnapshot = {
  key: string;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  fileId?: string | null;
  durationMs?: number | null;
  playing: boolean;
  loading: boolean;
  currentTimeSec: number;
  durationSec: number;
  volume: number;
  muted: boolean;
  queue: ConnectTrack[];
  queueIndex: number;
};

export type ConnectCommand = {
  action: 'play' | 'pause' | 'resume' | 'stop' | 'next' | 'prev' | 'seek' | 'volume' | 'mute' | 'transfer';
  queue?: ConnectTrack[];
  queueIndex?: number;
  positionSec?: number;
  volume?: number;
  muted?: boolean;
};

const PROTOCOL_BADGE: Record<string, string> = {
  connect: 'Muse Connect',
  sonos: 'Sonos',
  cast: 'Google Cast',
  dlna: 'DLNA',
  jukebox: 'Server DAC',
  airplay: 'AirPlay',
  sendspin: 'Sendspin',
  snapcast: 'Snapcast',
  squeezelite: 'Squeezelite',
  wiim: 'WiiM',
  heos: 'HEOS',
  bluos: 'BluOS',
  musiccast: 'MusicCast',
  mpd: 'MPD',
  homeassistant: 'Home Assistant',
};

const CLIENT_ID_KEY = 'muse.connect.clientId';

export function getConnectClientId(): string {
  if (typeof window === 'undefined') return 'web_ssr';
  try {
    const existing = window.sessionStorage.getItem(CLIENT_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{4,80}$/.test(existing)) return existing;
    const id = `web_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
    window.sessionStorage.setItem(CLIENT_ID_KEY, id);
    return id;
  } catch {
    return 'web_tab';
  }
}

export function detectDeviceName(): { name: string; deviceType: string } {
  if (typeof navigator === 'undefined') return { name: 'Muse Web Player', deviceType: 'Web Browser' };
  const ua = navigator.userAgent;
  const standalone = typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches;
  const os = /iPhone|iPad|iPod/i.test(ua)
    ? 'iOS'
    : /Android/i.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/i.test(ua)
        ? 'macOS'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Web';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : 'Browser';
  return {
    name: standalone ? `Muse PWA (${os})` : `${browser} on ${os}`,
    deviceType: standalone ? 'PWA' : 'Web Browser',
  };
}

/**
 * Keeps this browser tab registered as a live Muse Connect endpoint and applies
 * incoming remote control / session handoff commands over SSE.
 */
export function useMuseConnectClient(
  cur: LocalPlayerSnapshot | null,
  onRemoteCommand: (cmd: ConnectCommand, fromUser?: string) => void,
) {
  const clientId = useMemo(() => getConnectClientId(), []);
  const deviceInfo = useMemo(() => detectDeviceName(), []);
  const cmdRef = useRef(onRemoteCommand);
  cmdRef.current = onRemoteCommand;
  const curRef = useRef(cur);
  curRef.current = cur;

  const active = Boolean(cur);

  // Listen for targeted Muse Connect remote commands over the existing SSE stream.
  useEffect(() => {
    const off = onLive((type, data) => {
      if (type !== 'music-connect' || !data || typeof data !== 'object') return;
      const msg = data as { kind?: string; targetClientId?: string; command?: ConnectCommand; fromUser?: string };
      if (msg.kind === 'command' && msg.targetClientId === clientId && msg.command) {
        cmdRef.current(msg.command, msg.fromUser);
      }
    });
    return off;
  }, [clientId]);

  // Register & heartbeat while player is active (and clean up on pagehide).
  useEffect(() => {
    if (!active) return;
    const sendHeartbeat = () => {
      const s = curRef.current;
      if (!s) return;
      void api('/music/connect/register', {
        json: {
          clientId,
          name: deviceInfo.name,
          deviceType: deviceInfo.deviceType,
          state: s.loading ? 'buffering' : s.playing ? 'playing' : 'paused',
          volume: s.volume,
          muted: s.muted,
          currentTrack: {
            key: s.key,
            fileId: s.fileId ?? null,
            title: s.title,
            artist: s.artist,
            album: s.album ?? null,
            coverUrl: s.coverUrl ?? null,
            durationMs: s.durationMs ?? null,
          },
          positionSec: Math.max(0, s.currentTimeSec),
          durationSec: Math.max(0, s.durationSec),
          queue: s.queue.slice(0, 150),
          queueIndex: s.queueIndex,
        },
      }).catch(() => undefined);
    };
    sendHeartbeat();
    const timer = setInterval(sendHeartbeat, 25_000);
    const onHide = () => {
      try {
        void fetch(`api/music/connect/${encodeURIComponent(clientId)}`, { method: 'DELETE', keepalive: true, credentials: 'same-origin' });
      } catch { /* ignore */ }
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', onHide);
      if (!curRef.current) {
        void api(`/music/connect/${encodeURIComponent(clientId)}`, { method: 'DELETE' }).catch(() => undefined);
      }
    };
  }, [active, clientId, deviceInfo.name, deviceInfo.deviceType, cur?.key, cur?.playing]);

  return { clientId, playerId: `connect:${clientId}` };
}

export function PlayerConnectDrawer({
  cur,
  selfPlayerId,
  onPauseLocal,
  onApplyJamQueue,
  onClose,
  inline = false,
}: {
  cur: LocalPlayerSnapshot | null;
  selfPlayerId: string;
  onPauseLocal: () => void;
  onApplyJamQueue: (queue: ConnectTrack[], index: number, play: boolean) => void;
  onClose?: () => void;
  inline?: boolean;
}) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const [tab, setTab] = useState<'devices' | 'jam'>(() => {
    if (typeof window !== 'undefined' && /[?&]jam=[A-Za-z0-9]{4,12}/.test(window.location.hash)) return 'jam';
    return 'devices';
  });
  const [players, setPlayers] = useState<MergedPlayerDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addingStatic, setAddingStatic] = useState(false);
  const [staticProto, setStaticProto] = useState<'sonos' | 'cast' | 'dlna'>('sonos');
  const [staticName, setStaticName] = useState('');
  const [staticHost, setStaticHost] = useState('');
  const [staticPort, setStaticPort] = useState('1400');

  // Muse Jam state
  const [jamSessions, setJamSessions] = useState<JamSessionDto[]>([]);
  const [activeJam, setActiveJam] = useState<JamSessionDto | null>(null);
  const [joinCode, setJoinCode] = useState('');
  const [jamBusy, setJamBusy] = useState(false);

  const loadPlayers = useCallback(async () => {
    try {
      const res = await api<{ players: MergedPlayerDto[] }>('/music/players');
      setPlayers(res.players);
    } catch { /* ignore */ } finally {
      setLoading(false);
    }
  }, []);

  const loadJams = useCallback(async () => {
    try {
      const res = await api<{ sessions: JamSessionDto[] }>('/music/jam');
      setJamSessions(res.sessions);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    void loadPlayers();
    void loadJams();
    // Auto-join Jam if URL contains ?jam=CODE
    if (typeof window !== 'undefined') {
      const m = /[?&]jam=([A-Za-z0-9]{4,12})/.exec(window.location.hash);
      if (m?.[1]) {
        void api<JamSessionDto>(`/music/jam/${encodeURIComponent(m[1].toUpperCase())}`)
          .then((j) => { setActiveJam(j); setTab('jam'); })
          .catch(() => undefined);
      }
    }
  }, [loadPlayers, loadJams]);

  useEffect(() => {
    return onLive((type, data) => {
      if (type === 'music-connect') {
        void loadPlayers();
      } else if (type === 'music-jam' && data && typeof data === 'object') {
        const msg = data as { kind?: string; code?: string; jam?: JamSessionDto };
        void loadJams();
        if (activeJam && msg.code === activeJam.code) {
          if (msg.kind === 'ended') {
            setActiveJam(null);
            toast('Muse Jam session ended.');
          } else if (msg.jam) {
            setActiveJam(msg.jam);
            // If this browser is the Jam target device, keep local queue synced!
            if (msg.jam.targetPlayerId === selfPlayerId && msg.jam.queue.length > 0 && msg.kind === 'control') {
              onApplyJamQueue(msg.jam.queue, msg.jam.queueIndex, msg.jam.playing);
            }
          }
        }
      }
    });
  }, [loadPlayers, loadJams, activeJam, selfPlayerId, onApplyJamQueue]);

  const scanLan = async () => {
    setScanning(true);
    try {
      const res = await api<{ players: MergedPlayerDto[] }>('/music/players/discover', { json: { timeoutMs: 2000 } });
      setPlayers(res.players);
      const hw = res.players.filter((p) => p.primaryProtocol !== 'connect').length;
      toast(hw > 0 ? `Found ${hw} hardware ${hw === 1 ? 'speaker' : 'speakers'} on your network.` : 'Scan finished — no LAN speakers responded (you can add cross-VLAN speakers manually).');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setScanning(false);
    }
  };

  const sendCommand = async (playerId: string, body: Record<string, unknown>, successMsg?: string) => {
    setBusyId(playerId);
    try {
      await api(`/music/players/${encodeURIComponent(playerId)}/command`, { json: body });
      if (successMsg) toast(successMsg);
      void loadPlayers();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const transferToPlayer = async (p: MergedPlayerDto) => {
    if (!cur || !cur.queue.length) {
      toast('Start playing a track first to transfer it to a speaker.');
      return;
    }
    if (p.primaryProtocol !== 'connect' && !cur.fileId) {
      toast('Hardware speakers require an owned local track (30s previews play in-browser only).');
      return;
    }
    await sendCommand(
      p.id,
      {
        action: 'transfer',
        queue: cur.queue.slice(0, 150),
        queueIndex: cur.queueIndex,
        positionSec: Math.floor(cur.currentTimeSec),
      },
      `Transferred playback to ${p.name}.`,
    );
    if (p.id !== selfPlayerId && cur.playing) {
      onPauseLocal();
    }
  };

  const addStaticSpeaker = async (e: FormEvent) => {
    e.preventDefault();
    if (!staticName.trim() || !staticHost.trim()) return;
    setBusyId('static-add');
    try {
      const portNum = Number(staticPort);
      const res = await api<{ players: MergedPlayerDto[] }>('/music/players/static', {
        json: {
          protocol: staticProto,
          name: staticName.trim(),
          host: staticHost.trim(),
          ...(Number.isFinite(portNum) && portNum > 0 ? { port: portNum } : {}),
        },
      });
      setPlayers(res.players);
      setStaticName('');
      setStaticHost('');
      setAddingStatic(false);
      toast(`Added ${staticProto.toUpperCase()} speaker.`);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const removeStaticSpeaker = async (staticId: string, name: string) => {
    setBusyId(staticId);
    try {
      const res = await api<{ players: MergedPlayerDto[] }>(`/music/players/static/${encodeURIComponent(staticId)}`, { method: 'DELETE' });
      setPlayers(res.players);
      toast(`Removed ${name}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  // Muse Jam actions
  const startJam = async () => {
    setJamBusy(true);
    try {
      const jam = await api<JamSessionDto>('/music/jam', {
        json: {
          targetPlayerId: selfPlayerId,
          queue: cur?.queue.slice(0, 150) ?? [],
          queueIndex: cur?.queueIndex ?? 0,
          playing: Boolean(cur?.playing),
          positionSec: cur?.currentTimeSec ?? 0,
          allowGuestControl: true,
        },
      });
      setActiveJam(jam);
      void loadJams();
      toast(`Started Muse Jam (${jam.code}) — share the code to queue together!`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setJamBusy(false);
    }
  };

  const joinJamByCode = async (code: string) => {
    const clean = code.trim().toUpperCase();
    if (!clean) return;
    setJamBusy(true);
    try {
      const jam = await api<JamSessionDto>(`/music/jam/${encodeURIComponent(clean)}`);
      setActiveJam(jam);
      setJoinCode('');
      toast(`Joined “${jam.title}” (${jam.code}).`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setJamBusy(false);
    }
  };

  const addCurrentToJam = async () => {
    if (!activeJam || !cur) return;
    setJamBusy(true);
    try {
      const jam = await api<JamSessionDto>(`/music/jam/${encodeURIComponent(activeJam.code)}/queue`, {
        json: {
          op: 'add',
          track: {
            key: cur.key,
            fileId: cur.fileId ?? null,
            title: cur.title,
            artist: cur.artist,
            album: cur.album ?? null,
            coverUrl: cur.coverUrl ?? null,
            durationMs: cur.durationMs ?? null,
          },
        },
      });
      setActiveJam(jam);
      toast(`Added “${cur.title}” to ${jam.title}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setJamBusy(false);
    }
  };

  const jamControl = async (action: 'play' | 'pause' | 'next' | 'prev', queueIndex?: number) => {
    if (!activeJam) return;
    try {
      const jam = await api<JamSessionDto>(`/music/jam/${encodeURIComponent(activeJam.code)}/control`, {
        json: { action, ...(queueIndex != null ? { queueIndex } : {}) },
      });
      setActiveJam(jam);
      if (jam.targetPlayerId === selfPlayerId && jam.queue.length > 0) {
        onApplyJamQueue(jam.queue, jam.queueIndex, jam.playing);
      }
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const copyJamLink = async (code: string) => {
    const base = window.location.href.split('#')[0];
    const url = `${base}#/music?jam=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(url);
      toast(`Copied Jam invite link (${code}).`);
    } catch {
      toast(url);
    }
  };

  const sonosPlayers = useMemo(() => players.filter((p) => p.protocols.includes('sonos')), [players]);

  return (
    <div className={inline ? 'studio-inline-panel' : 'lyrics-drawer connect-drawer'} role="region" aria-label="Connect devices, multi-room speakers, and Muse Jam">
      <div className="lyrics-drawer-head">
        <div className="studio-seg" role="tablist" aria-label="Connect or Jam">
          <button type="button" role="tab" aria-selected={tab === 'devices'} onClick={() => setTab('devices')}>
            Speakers &amp; Connect ({players.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'jam'} onClick={() => setTab('jam')}>
            Muse Jam{activeJam ? ` · ${activeJam.code}` : jamSessions.length > 0 ? ` (${jamSessions.length})` : ''}
          </button>
        </div>
        <div className="toolbar" style={{ gap: 8 }}>
          {tab === 'devices' && (
            <button type="button" className="link-btn" disabled={scanning} onClick={() => void scanLan()}>
              {scanning ? 'Scanning LAN…' : 'Scan LAN'}
            </button>
          )}
          {tab === 'devices' && admin && (
            <button type="button" className="link-btn" onClick={() => setAddingStatic((v) => !v)}>
              {addingStatic ? 'Cancel' : '+ Add IP'}
            </button>
          )}
          {!inline && onClose && <button type="button" className="link-btn" onClick={onClose}>Hide</button>}
        </div>
      </div>

      {tab === 'devices' && (
        <>
          {addingStatic && admin && (
            <form className="connect-static-form" onSubmit={(e) => void addStaticSpeaker(e)}>
              <select
                className="player-xfade-select"
                aria-label="Speaker protocol"
                value={staticProto}
                onChange={(e) => {
                  const p = e.target.value as 'sonos' | 'cast' | 'dlna';
                  setStaticProto(p);
                  setStaticPort(p === 'cast' ? '8009' : '1400');
                }}
              >
                <option value="sonos">Sonos</option>
                <option value="cast">Google Cast</option>
                <option value="dlna">DLNA / UPnP</option>
              </select>
              <input
                type="text"
                required
                placeholder="Room name (e.g. Living Room)"
                value={staticName}
                onChange={(e) => setStaticName(e.target.value)}
              />
              <input
                type="text"
                required
                placeholder="IP / Host (e.g. 192.168.1.40)"
                value={staticHost}
                onChange={(e) => setStaticHost(e.target.value)}
              />
              <input
                type="number"
                min={1}
                max={65535}
                style={{ width: 82 }}
                placeholder="Port"
                value={staticPort}
                onChange={(e) => setStaticPort(e.target.value)}
              />
              <button type="submit" className="pill pill-white pill-sm" disabled={busyId === 'static-add'}>
                Add
              </button>
            </form>
          )}

          {loading ? (
            <p className="muted" style={{ margin: '0.5rem 0' }}>Loading speakers &amp; Connect devices…</p>
          ) : players.length === 0 ? (
            <div style={{ padding: '0.75rem 0' }}>
              <p className="muted" style={{ margin: '0 0 0.6rem', fontSize: 13 }}>
                No remote speakers found yet. Click <strong>Scan LAN</strong> to discover Sonos, Google Cast, DLNA speakers, and local Server DAC outputs.
              </p>
              <button type="button" className="pill pill-white pill-sm" disabled={scanning} onClick={() => void scanLan()}>
                {scanning ? 'Scanning…' : 'Scan LAN Speakers'}
              </button>
            </div>
          ) : (
            <div className="connect-device-list">
              {players.map((p) => {
                const isSelf = p.id === selfPlayerId;
                const staticId = p.endpoints?.find((e) => e.staticConfigId)?.staticConfigId;
                const canGroupSonos = p.protocols.includes('sonos') && sonosPlayers.length > 1;
                const otherSonos = sonosPlayers.find((s) => s.id !== p.id);
                return (
                  <div key={p.id} className={`connect-device-card${isSelf ? ' is-self' : ''}${p.state === 'playing' ? ' is-playing' : ''}`}>
                    <div className="connect-device-top">
                      <div className="connect-device-meta">
                        <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
                          <strong>{p.name}{isSelf ? ' (This device)' : ''}</strong>
                          <span className="connect-protocol-pills">
                            {p.protocols.map((pr) => (
                              <span key={pr} className="tag" style={{ fontSize: 10 }}>
                                {PROTOCOL_BADGE[pr] ?? pr}
                              </span>
                            ))}
                          </span>
                        </div>
                        <small className="muted">
                          {p.currentTrack
                            ? `${p.state === 'playing' ? '▶' : '❚❚'} ${p.currentTrack.title} · ${p.currentTrack.artist}`
                            : p.model || p.host}
                        </small>
                      </div>
                      <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
                        {!isSelf && (
                          <button
                            type="button"
                            className="pill pill-brand pill-sm"
                            disabled={busyId === p.id || !cur}
                            onClick={() => void transferToPlayer(p)}
                          >
                            {p.primaryProtocol === 'connect' ? 'Transfer' : 'Cast here'}
                          </button>
                        )}
                        {!isSelf && (p.state === 'playing' || p.state === 'paused') && (
                          <button
                            type="button"
                            className="pill pill-glass pill-sm"
                            disabled={busyId === p.id}
                            onClick={() => void sendCommand(p.id, { action: p.state === 'playing' ? 'pause' : 'resume' })}
                          >
                            {p.state === 'playing' ? 'Pause' : 'Resume'}
                          </button>
                        )}
                        {!isSelf && p.primaryProtocol !== 'connect' && p.state !== 'idle' && (
                          <button
                            type="button"
                            className="pill pill-glass pill-sm"
                            disabled={busyId === p.id}
                            onClick={() => void sendCommand(p.id, { action: 'stop' })}
                          >
                            Stop
                          </button>
                        )}
                        {canGroupSonos && otherSonos && (
                          p.groupCoordinatorId ? (
                            <button
                              type="button"
                              className="pill pill-glass pill-sm"
                              disabled={busyId === p.id}
                              onClick={() => void sendCommand(p.id, { action: 'ungroup' }, `Ungrouped ${p.name}.`)}
                            >
                              Ungroup
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="pill pill-glass pill-sm"
                              disabled={busyId === p.id}
                              onClick={() => void sendCommand(p.id, { action: 'group', coordinatorId: otherSonos.id }, `Grouped ${p.name} with ${otherSonos.name}.`)}
                            >
                              Group w/ {otherSonos.name}
                            </button>
                          )
                        )}
                        {staticId && admin && (
                          <button
                            type="button"
                            className="queue-icon-btn"
                            title="Remove static speaker"
                            aria-label={`Remove ${p.name}`}
                            disabled={busyId === staticId}
                            onClick={() => void removeStaticSpeaker(staticId, p.name)}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    </div>
                    {!isSelf && p.capabilities.includes('volume') && (
                      <div className="connect-device-vol">
                        <small className="muted">Vol {Math.round(p.volume * 100)}%</small>
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={p.volume}
                          aria-label={`${p.name} volume`}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            setPlayers((prev) => prev.map((x) => (x.id === p.id ? { ...x, volume: v } : x)));
                          }}
                          onMouseUp={(e) => void sendCommand(p.id, { action: 'volume', volume: Number((e.target as HTMLInputElement).value) })}
                          onTouchEnd={(e) => void sendCommand(p.id, { action: 'volume', volume: Number((e.target as HTMLInputElement).value) })}
                          onKeyUp={(e) => void sendCommand(p.id, { action: 'volume', volume: Number((e.target as HTMLInputElement).value) })}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {tab === 'jam' && (
        <div className="jam-panel">
          {!activeJam ? (
            <>
              <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <strong>Start a LAN Muse Jam</strong>
                  <p className="muted" style={{ margin: '2px 0 0', fontSize: 12.5 }}>
                    Listen together — share a 6-letter Jam code or invite link so anyone in the house can queue songs live.
                  </p>
                </div>
                <button type="button" className="pill pill-brand pill-sm" disabled={jamBusy} onClick={() => void startJam()}>
                  {jamBusy ? 'Starting…' : 'Start a Jam'}
                </button>
              </div>
              <form
                className="toolbar"
                style={{ gap: 8, marginTop: '0.75rem' }}
                onSubmit={(e) => { e.preventDefault(); void joinJamByCode(joinCode); }}
              >
                <input
                  type="text"
                  maxLength={12}
                  placeholder="Enter 6-char Jam code…"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                  style={{ width: 190 }}
                />
                <button type="submit" className="pill pill-glass pill-sm" disabled={jamBusy || joinCode.trim().length < 4}>
                  Join Jam
                </button>
              </form>
              {jamSessions.length > 0 && (
                <div style={{ marginTop: '0.75rem', display: 'grid', gap: 6 }}>
                  <small className="muted">Active household Jams:</small>
                  {jamSessions.map((j) => (
                    <div key={j.id} className="connect-device-card">
                      <div className="connect-device-top">
                        <div>
                          <strong>{j.title}</strong>
                          <small className="muted"> · Code <code>{j.code}</code> · {j.participants.length} listening · {j.queue.length} queued</small>
                        </div>
                        <button type="button" className="pill pill-white pill-sm" onClick={() => void joinJamByCode(j.code)}>
                          Join
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="jam-header-card">
                <div>
                  <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <strong>{activeJam.title}</strong>
                    <span className="jam-code-badge">{activeJam.code}</span>
                  </div>
                  <small className="muted">
                    Hosted by {activeJam.hostName} · {activeJam.participants.length} {activeJam.participants.length === 1 ? 'participant' : 'participants'} · {activeJam.queue.length} tracks
                  </small>
                </div>
                <div className="toolbar" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => void copyJamLink(activeJam.code)}>
                    Copy invite link
                  </button>
                  {cur && (
                    <button type="button" className="pill pill-white pill-sm" disabled={jamBusy} onClick={() => void addCurrentToJam()}>
                      + Add current track
                    </button>
                  )}
                  <button
                    type="button"
                    className="link-btn s-problem"
                    onClick={async () => {
                      const isHost = !me || activeJam.hostUserId === me.id || admin;
                      if (isHost) {
                        await api(`/music/jam/${encodeURIComponent(activeJam.code)}`, { method: 'DELETE' }).catch(() => undefined);
                      }
                      setActiveJam(null);
                      void loadJams();
                    }}
                  >
                    {(!me || activeJam.hostUserId === me.id || admin) ? 'End Jam' : 'Leave'}
                  </button>
                </div>
              </div>
              <div className="toolbar" style={{ gap: 8, margin: '0.6rem 0' }}>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void jamControl('prev')}>‹‹</button>
                <button type="button" className="pill pill-white pill-sm" onClick={() => void jamControl(activeJam.playing ? 'pause' : 'play')}>
                  {activeJam.playing ? '❚❚ Pause Jam' : '▶ Play Jam'}
                </button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void jamControl('next')}>››</button>
              </div>
              {activeJam.queue.length > 0 ? (
                <ol className="queue-list" style={{ maxHeight: 190 }}>
                  {activeJam.queue.map((t, idx) => (
                    <li key={`${t.key}-${idx}`} className={`queue-item${idx === activeJam.queueIndex ? ' active' : ''}`}>
                      <button type="button" className="queue-item-main" onClick={() => void jamControl('play', idx)}>
                        <span className="queue-idx">{idx === activeJam.queueIndex ? '▶' : idx + 1}</span>
                        <span className="queue-text">
                          <strong>{t.title}</strong>
                          <small className="muted">{t.artist}</small>
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="muted" style={{ fontSize: 12.5 }}>Queue is empty — tap “+ Add current track” to start the Jam!</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
