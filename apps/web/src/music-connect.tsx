// Milestone 4A — Muse Connect (Session Handoff & Remote Control), Multi-Room Speaker Picker
// (Sonos S1/S2 + Grouping, Google Cast, DLNA/UPnP, Local Server DAC / Jukebox) & Muse Jam Collaborative Queues.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, onLive } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { toast } from './library.ts';

export type ConnectTrack = {
  key: string;
  fileId?: string | null;
  streamUrl?: string | null;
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

export type TargetDeliveryStatus = {
  attempted: boolean;
  ok: boolean;
  error?: string;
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
  seq?: number;
  opId?: string;
  targetDelivery?: TargetDeliveryStatus;
};

export type LocalPlayerSnapshot = {
  key: string;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  fileId?: string | null;
  streamUrl?: string | null;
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

export type ConnectAnnounceEvent = {
  audioUrl?: string;
  text?: string;
  title?: string;
  volume?: number;
  chime?: boolean;
  fromUser?: string;
};

export type JamControlApplyOpts = {
  action?: 'play' | 'pause' | 'next' | 'prev' | 'seek';
  explicitIndexChange?: boolean;
  positionSec?: number;
};

export type MuseJamController = {
  activeJam: JamSessionDto | null;
  jamSessions: JamSessionDto[];
  jamBusy: boolean;
  loadJams: () => Promise<void>;
  startJam: () => Promise<void>;
  joinJamByCode: (code: string) => Promise<boolean>;
  addCurrentToJam: () => Promise<void>;
  jamControl: (action: 'play' | 'pause' | 'next' | 'prev' | 'seek', opts?: { queueIndex?: number; positionSec?: number }) => Promise<void>;
  endOrLeaveJam: () => Promise<void>;
  syncLocalPlayback: (snapshot: { queueIndex: number; playing: boolean; positionSec: number }) => void;
};

type StaticSpeakerProtocol =
  | 'sonos'
  | 'airplay'
  | 'cast'
  | 'sendspin'
  | 'snapcast'
  | 'squeezelite'
  | 'wiim'
  | 'heos'
  | 'bluos'
  | 'musiccast'
  | 'dlna'
  | 'mpd';

const STATIC_PROTOCOL_OPTIONS: ReadonlyArray<{ value: StaticSpeakerProtocol; label: string; defaultPort: string }> = [
  { value: 'sonos', label: 'Sonos', defaultPort: '1400' },
  { value: 'airplay', label: 'AirPlay 1 / 2', defaultPort: '7000' },
  { value: 'cast', label: 'Google Cast', defaultPort: '8009' },
  { value: 'sendspin', label: 'Sendspin (Open Home)', defaultPort: '8927' },
  { value: 'snapcast', label: 'Snapcast', defaultPort: '1705' },
  { value: 'squeezelite', label: 'Squeezelite / LMS', defaultPort: '9000' },
  { value: 'wiim', label: 'WiiM / LinkPlay', defaultPort: '80' },
  { value: 'heos', label: 'Denon / Marantz HEOS', defaultPort: '1255' },
  { value: 'bluos', label: 'BluOS (Bluesound / NAD)', defaultPort: '11000' },
  { value: 'musiccast', label: 'Yamaha MusicCast', defaultPort: '80' },
  { value: 'dlna', label: 'DLNA / UPnP', defaultPort: '1400' },
  { value: 'mpd', label: 'MPD', defaultPort: '6600' },
];

const GROUPABLE_PROTOCOLS = new Set(['sonos', 'sendspin', 'snapcast', 'squeezelite', 'wiim', 'heos', 'bluos']);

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

/**
 * Slices a bounded window of `limit` tracks that is guaranteed to contain `queueIndex`,
 * rebasing `queueIndex` into the sliced window so transfers/Jams/heartbeats never select the wrong track.
 */
export function sliceQueueWindow<T>(queue: T[], queueIndex: number, limit = 150): { queue: T[]; queueIndex: number } {
  if (queue.length === 0) return { queue: [], queueIndex: 0 };
  const clamped = Math.max(0, Math.min(queue.length - 1, queueIndex));
  if (queue.length <= limit) return { queue, queueIndex: clamped };
  const start = Math.max(0, Math.min(queue.length - limit, clamped - Math.floor(limit / 3)));
  return {
    queue: queue.slice(start, start + limit),
    queueIndex: clamped - start,
  };
}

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

function makeOpId(): string {
  return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function extractInviteCodeFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const m = /[?&]jam=([A-Za-z0-9]{4,12})/.exec(window.location.hash);
  return m?.[1] ? m[1].toUpperCase() : null;
}

/**
 * Keeps this browser tab registered as a live Muse Connect endpoint across the full tab lifetime
 * (including while idle with no loaded track, so other devices can transfer playback to it)
 * and applies incoming remote control / session handoff commands over SSE.
 */
export function useMuseConnectClient(
  cur: LocalPlayerSnapshot | null,
  onRemoteCommand: (cmd: ConnectCommand, fromUser?: string) => void,
  onRemoteAnnounce?: (ev: ConnectAnnounceEvent) => void,
) {
  const clientId = useMemo(() => getConnectClientId(), []);
  const deviceInfo = useMemo(() => detectDeviceName(), []);
  const cmdRef = useRef(onRemoteCommand);
  cmdRef.current = onRemoteCommand;
  const announceRef = useRef(onRemoteAnnounce);
  announceRef.current = onRemoteAnnounce;
  const curRef = useRef(cur);
  curRef.current = cur;

  const sendHeartbeat = useCallback(() => {
    const s = curRef.current;
    if (!s) {
      void api('/music/connect/register', {
        json: {
          clientId,
          name: deviceInfo.name,
          deviceType: deviceInfo.deviceType,
          state: 'idle',
          volume: 1,
          muted: false,
          currentTrack: null,
          positionSec: 0,
          durationSec: 0,
          queue: [],
          queueIndex: 0,
        },
      }).catch(() => undefined);
      return;
    }
    const windowed = sliceQueueWindow(s.queue, s.queueIndex, 150);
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
        queue: windowed.queue,
        queueIndex: windowed.queueIndex,
      },
    }).catch(() => undefined);
  }, [clientId, deviceInfo.name, deviceInfo.deviceType]);

  // Listen for targeted Muse Connect remote commands & announcements over the existing SSE stream.
  useEffect(() => {
    const off = onLive((type, data) => {
      if (type !== 'music-connect' || !data || typeof data !== 'object') return;
      const msg = data as {
        kind?: string;
        targetClientId?: string;
        command?: ConnectCommand;
        audioUrl?: string;
        text?: string;
        title?: string;
        volume?: number;
        chime?: boolean;
        fromUser?: string;
      };
      if (msg.targetClientId !== clientId) return;
      if (msg.kind === 'command' && msg.command) {
        cmdRef.current(msg.command, msg.fromUser);
      } else if (msg.kind === 'announce') {
        announceRef.current?.({
          audioUrl: msg.audioUrl,
          text: msg.text,
          title: msg.title,
          volume: msg.volume,
          chime: msg.chime,
          fromUser: msg.fromUser,
        });
      }
    });
    return off;
  }, [clientId]);

  // Tab-lifetime registration & periodic heartbeat; unregister ONLY on pagehide or shell unmount.
  useEffect(() => {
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
      void api(`/music/connect/${encodeURIComponent(clientId)}`, { method: 'DELETE' }).catch(() => undefined);
    };
  }, [clientId, sendHeartbeat]);

  // Push immediate snapshot update whenever playback track/state/idle status transitions.
  const hasCur = Boolean(cur);
  useEffect(() => {
    sendHeartbeat();
  }, [sendHeartbeat, hasCur, cur?.key, cur?.playing, cur?.queueIndex]);

  return { clientId, playerId: `connect:${clientId}` };
}

/**
 * Persistent Muse Jam controller mounted outside the drawer lifetime so closing Devices or
 * switching tabs keeps Jam membership, live queue sync, remote controls, and `?jam=CODE` invites active.
 */
export function useMuseJamController(opts: {
  cur: LocalPlayerSnapshot | null;
  selfPlayerId: string;
  onApplyJamControl: (jam: JamSessionDto, control: JamControlApplyOpts) => void;
  onSyncJamQueue: (jam: JamSessionDto) => void;
  onInviteJoined: () => void;
}): MuseJamController {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const [jamSessions, setJamSessions] = useState<JamSessionDto[]>([]);
  const [activeJam, setActiveJam] = useState<JamSessionDto | null>(null);
  const [jamBusy, setJamBusy] = useState(false);

  const curRef = useRef(opts.cur);
  curRef.current = opts.cur;
  const activeJamRef = useRef(activeJam);
  activeJamRef.current = activeJam;
  const applyCtrlRef = useRef(opts.onApplyJamControl);
  applyCtrlRef.current = opts.onApplyJamControl;
  const syncQueueRef = useRef(opts.onSyncJamQueue);
  syncQueueRef.current = opts.onSyncJamQueue;
  const onInviteJoinedRef = useRef(opts.onInviteJoined);
  onInviteJoinedRef.current = opts.onInviteJoined;

  // Monotonic sequence & opId tracking so out-of-order delayed events are ignored
  // and host self-target commands never execute twice from HTTP response + SSE echo.
  const lastSeqByCode = useRef<Map<string, number>>(new Map());
  const appliedOps = useRef<Set<string>>(new Set());
  const handledInviteCode = useRef<string | null>(null);

  const recordOpApplied = (opId?: string) => {
    if (!opId) return;
    appliedOps.current.add(opId);
    if (appliedOps.current.size > 100) {
      const first = appliedOps.current.values().next().value;
      if (first) appliedOps.current.delete(first);
    }
  };

  const acceptSeq = (code: string, seq?: number): boolean => {
    if (typeof seq !== 'number') return true;
    const prev = lastSeqByCode.current.get(code) ?? 0;
    if (seq < prev) return false;
    lastSeqByCode.current.set(code, seq);
    return true;
  };

  const loadJams = useCallback(async () => {
    try {
      const res = await api<{ sessions: JamSessionDto[] }>('/music/jam');
      setJamSessions(res.sessions);
    } catch { /* ignore */ }
  }, []);

  const joinJamByCode = useCallback(async (code: string): Promise<boolean> => {
    const clean = code.trim().toUpperCase();
    if (!clean) return false;
    setJamBusy(true);
    try {
      const jam = await api<JamSessionDto>(`/music/jam/${encodeURIComponent(clean)}`);
      if (typeof jam.seq === 'number') lastSeqByCode.current.set(jam.code, jam.seq);
      setActiveJam(jam);
      toast(`Joined “${jam.title}” (${jam.code}).`);
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      setJamBusy(false);
    }
  }, []);

  // Load household Jams & watch `#/music?jam=CODE` invite links even when no track is playing.
  useEffect(() => {
    void loadJams();
    const checkInvite = () => {
      const invite = extractInviteCodeFromHash();
      if (!invite || invite === handledInviteCode.current) return;
      handledInviteCode.current = invite;
      void joinJamByCode(invite).then((ok) => {
        if (ok) onInviteJoinedRef.current();
      });
    };
    checkInvite();
    window.addEventListener('hashchange', checkInvite);
    return () => window.removeEventListener('hashchange', checkInvite);
  }, [loadJams, joinJamByCode]);

  // Persistent SSE listener for all `music-jam` events.
  useEffect(() => {
    return onLive((type, data) => {
      if (type !== 'music-jam' || !data || typeof data !== 'object') return;
      const msg = data as {
        kind?: string;
        code?: string;
        action?: 'play' | 'pause' | 'next' | 'prev' | 'seek' | 'sync';
        explicitIndexChange?: boolean;
        seq?: number;
        opId?: string;
        jam?: JamSessionDto;
        targetDelivery?: TargetDeliveryStatus;
      };
      void loadJams();
      const current = activeJamRef.current;
      if (!current || msg.code !== current.code) return;

      if (msg.kind === 'ended') {
        lastSeqByCode.current.delete(current.code);
        setActiveJam(null);
        toast('Muse Jam session ended.');
        return;
      }
      if (!msg.jam) return;
      if (!acceptSeq(current.code, msg.seq)) {
        // Ignore stale out-of-order snapshot (e.g. a slow Play arriving after a newer Pause).
        return;
      }

      setActiveJam({ ...msg.jam, seq: msg.seq, targetDelivery: msg.targetDelivery });

      if (msg.targetDelivery && msg.targetDelivery.attempted && !msg.targetDelivery.ok) {
        toast(`Speaker could not apply command: ${msg.targetDelivery.error || 'unreachable'}`);
      }

      if (msg.jam.targetPlayerId !== opts.selfPlayerId) return;
      if (msg.opId && appliedOps.current.has(msg.opId)) {
        // Already applied directly from our own HTTP response — skip duplicate SSE echo.
        return;
      }
      if (msg.kind === 'queue') {
        syncQueueRef.current(msg.jam);
      } else if (msg.kind === 'control') {
        recordOpApplied(msg.opId);
        const action = msg.action === 'sync' ? undefined : msg.action;
        applyCtrlRef.current(msg.jam, {
          action,
          explicitIndexChange: Boolean(msg.explicitIndexChange),
          positionSec: msg.jam.positionSec,
        });
      }
    });
  }, [loadJams, opts.selfPlayerId]);

  const startJam = useCallback(async () => {
    setJamBusy(true);
    try {
      const s = curRef.current;
      const windowed = s ? sliceQueueWindow(s.queue, s.queueIndex, 150) : { queue: [], queueIndex: 0 };
      const jam = await api<JamSessionDto>('/music/jam', {
        json: {
          targetPlayerId: opts.selfPlayerId,
          queue: windowed.queue,
          queueIndex: windowed.queueIndex,
          playing: Boolean(s?.playing),
          positionSec: s?.currentTimeSec ?? 0,
          allowGuestControl: true,
        },
      });
      if (typeof jam.seq === 'number') lastSeqByCode.current.set(jam.code, jam.seq);
      setActiveJam(jam);
      void loadJams();
      toast(`Started Muse Jam (${jam.code}) — share the code to queue together!`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setJamBusy(false);
    }
  }, [opts.selfPlayerId, loadJams]);

  const addCurrentToJam = useCallback(async () => {
    const jamNow = activeJamRef.current;
    const s = curRef.current;
    if (!jamNow || !s) return;
    setJamBusy(true);
    try {
      const jam = await api<JamSessionDto>(`/music/jam/${encodeURIComponent(jamNow.code)}/queue`, {
        json: {
          op: 'add',
          track: {
            key: s.key,
            fileId: s.fileId ?? null,
            title: s.title,
            artist: s.artist,
            album: s.album ?? null,
            coverUrl: s.coverUrl ?? null,
            durationMs: s.durationMs ?? null,
          },
        },
      });
      if (acceptSeq(jam.code, jam.seq)) {
        setActiveJam(jam);
        if (jam.targetPlayerId === opts.selfPlayerId) {
          syncQueueRef.current(jam);
        }
      }
      toast(`Added “${s.title}” to ${jam.title}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setJamBusy(false);
    }
  }, [opts.selfPlayerId]);

  const jamControl = useCallback(async (
    action: 'play' | 'pause' | 'next' | 'prev' | 'seek',
    ctrlOpts: { queueIndex?: number; positionSec?: number } = {},
  ) => {
    const jamNow = activeJamRef.current;
    if (!jamNow) return;
    const opId = makeOpId();
    try {
      const jam = await api<JamSessionDto>(`/music/jam/${encodeURIComponent(jamNow.code)}/control`, {
        json: {
          action,
          opId,
          ...(ctrlOpts.queueIndex != null ? { queueIndex: ctrlOpts.queueIndex } : {}),
          ...(ctrlOpts.positionSec != null ? { positionSec: ctrlOpts.positionSec } : {}),
        },
      });
      if (acceptSeq(jam.code, jam.seq)) {
        setActiveJam(jam);
      }
      if (jam.targetDelivery && jam.targetDelivery.attempted && !jam.targetDelivery.ok) {
        toast(`Speaker could not apply command: ${jam.targetDelivery.error || 'unreachable'}`);
      }
      if (jam.targetPlayerId === opts.selfPlayerId) {
        // Apply once locally and record opId so the SSE broadcast echo is deduplicated.
        recordOpApplied(jam.opId ?? opId);
        applyCtrlRef.current(jam, {
          action,
          explicitIndexChange: ctrlOpts.queueIndex != null && ctrlOpts.queueIndex !== jamNow.queueIndex,
          positionSec: jam.positionSec,
        });
      }
    } catch (e) {
      toast((e as Error).message);
    }
  }, [opts.selfPlayerId]);

  const endOrLeaveJam = useCallback(async () => {
    const jamNow = activeJamRef.current;
    if (!jamNow) return;
    const isHost = !me || jamNow.hostUserId === me.id || admin;
    if (isHost) {
      try {
        await api(`/music/jam/${encodeURIComponent(jamNow.code)}`, { method: 'DELETE' });
      } catch (e) {
        // Keep the active room visible on failure so the host sees the error and can retry.
        toast((e as Error).message || 'Could not end Jam session — please try again.');
        return;
      }
    }
    lastSeqByCode.current.delete(jamNow.code);
    setActiveJam(null);
    void loadJams();
  }, [me, admin, loadJams]);

  const syncLocalPlayback = useCallback((snapshot: { queueIndex: number; playing: boolean; positionSec: number }) => {
    const jamNow = activeJamRef.current;
    if (!jamNow || jamNow.targetPlayerId !== opts.selfPlayerId) return;
    if (snapshot.queueIndex < 0 || snapshot.queueIndex >= jamNow.queue.length) return;
    if (jamNow.queueIndex === snapshot.queueIndex && jamNow.playing === snapshot.playing) return;
    const opId = makeOpId();
    recordOpApplied(opId);
    void api<JamSessionDto>(`/music/jam/${encodeURIComponent(jamNow.code)}/control`, {
      json: {
        action: 'sync',
        opId,
        queueIndex: snapshot.queueIndex,
        playing: snapshot.playing,
        positionSec: Math.max(0, Math.floor(snapshot.positionSec)),
      },
    }).then((jam) => {
      if (acceptSeq(jam.code, jam.seq)) setActiveJam(jam);
    }).catch(() => undefined);
  }, [opts.selfPlayerId]);

  return {
    activeJam,
    jamSessions,
    jamBusy,
    loadJams,
    startJam,
    joinJamByCode,
    addCurrentToJam,
    jamControl,
    endOrLeaveJam,
    syncLocalPlayback,
  };
}

export function PlayerConnectDrawer({
  cur,
  selfPlayerId,
  jam,
  onPauseLocal,
  onClose,
  initialTab,
  inline = false,
}: {
  cur: LocalPlayerSnapshot | null;
  selfPlayerId: string;
  jam: MuseJamController;
  onPauseLocal: () => void;
  onClose?: () => void;
  initialTab?: 'devices' | 'jam';
  inline?: boolean;
}) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const [tab, setTab] = useState<'devices' | 'jam'>(() => {
    if (initialTab) return initialTab;
    if (jam.activeJam) return 'jam';
    if (extractInviteCodeFromHash()) return 'jam';
    return 'devices';
  });
  const [players, setPlayers] = useState<MergedPlayerDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addingStatic, setAddingStatic] = useState(false);
  const [staticProto, setStaticProto] = useState<StaticSpeakerProtocol>('sonos');
  const [staticName, setStaticName] = useState('');
  const [staticHost, setStaticHost] = useState('');
  const [staticPort, setStaticPort] = useState('1400');
  const [joinCode, setJoinCode] = useState('');

  // Home Assistant bridge admin config
  const [showHaConfig, setShowHaConfig] = useState(false);
  const [haLoading, setHaLoading] = useState(false);
  const [haLoaded, setHaLoaded] = useState(false);
  const [haLoadError, setHaLoadError] = useState<string | null>(null);
  const [haEnabled, setHaEnabled] = useState(false);
  const [haUrl, setHaUrl] = useState('');
  const [haToken, setHaToken] = useState('');
  const [haHasToken, setHaHasToken] = useState(false);
  const [haTtsEntity, setHaTtsEntity] = useState('');

  // TTS Announcement quick bar
  const [announceTarget, setAnnounceTarget] = useState<MergedPlayerDto | null>(null);
  const [announceText, setAnnounceText] = useState('');
  const [announceVol, setAnnounceVol] = useState('0.7');

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  const loadPlayers = useCallback(async () => {
    try {
      const res = await api<{ players: MergedPlayerDto[] }>('/music/players');
      setPlayers(res.players);
    } catch { /* ignore */ } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPlayers();
    void jam.loadJams();
  }, [loadPlayers, jam.loadJams]);

  useEffect(() => {
    return onLive((type) => {
      if (type === 'music-connect') void loadPlayers();
    });
  }, [loadPlayers]);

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

  const sendCommand = async (playerId: string, body: Record<string, unknown>, successMsg?: string): Promise<boolean> => {
    setBusyId(playerId);
    try {
      await api(`/music/players/${encodeURIComponent(playerId)}/command`, { json: body });
      if (successMsg) toast(successMsg);
      void loadPlayers();
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const transferToPlayer = async (p: MergedPlayerDto) => {
    if (!cur || !cur.queue.length) {
      toast('Start playing a track first to transfer it to a speaker.');
      return;
    }
    if (p.primaryProtocol !== 'connect' && !cur.fileId && !cur.streamUrl) {
      toast('Hardware speakers require an owned local track or live radio stream (30s previews play in-browser only).');
      return;
    }
    const windowed = sliceQueueWindow(cur.queue, cur.queueIndex, 150);
    const ok = await sendCommand(
      p.id,
      {
        action: 'transfer',
        queue: windowed.queue,
        queueIndex: windowed.queueIndex,
        positionSec: Math.floor(cur.currentTimeSec),
      },
      `Transferred playback to ${p.name}.`,
    );
    if (ok && p.id !== selfPlayerId && cur.playing) {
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

  const loadHaConfig = async () => {
    setHaLoading(true);
    setHaLoadError(null);
    setHaLoaded(false);
    try {
      const cfg = await api<{ enabled: boolean; url: string; ttsEntityId: string; hasToken: boolean }>('/music/players/homeassistant');
      setHaEnabled(cfg.enabled);
      setHaUrl(cfg.url);
      setHaTtsEntity(cfg.ttsEntityId);
      setHaHasToken(cfg.hasToken);
      setHaToken('');
      setHaLoaded(true);
    } catch (err) {
      setHaLoadError((err as Error).message || 'Could not load Home Assistant settings');
    } finally {
      setHaLoading(false);
    }
  };

  const openHaConfig = async () => {
    const next = !showHaConfig;
    setShowHaConfig(next);
    if (next && admin) {
      await loadHaConfig();
    }
  };

  const testHaBridge = async () => {
    setBusyId('ha-test');
    try {
      const res = await api<{ ok: true; entityCount: number }>('/music/players/homeassistant/test', {
        json: {
          url: haUrl.trim(),
          ...(haToken.trim() ? { token: haToken.trim() } : {}),
          ttsEntityId: haTtsEntity.trim() || null,
        },
      });
      toast(`Connected to Home Assistant — found ${res.entityCount} media_player ${res.entityCount === 1 ? 'entity' : 'entities'}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const saveHaBridge = async (e: FormEvent) => {
    e.preventDefault();
    setBusyId('ha-save');
    try {
      const res = await api<{ players: MergedPlayerDto[]; hasToken: boolean }>('/music/players/homeassistant', {
        method: 'PUT',
        json: {
          enabled: haEnabled,
          url: haUrl.trim(),
          ...(haToken.trim() ? { token: haToken.trim() } : {}),
          ttsEntityId: haTtsEntity.trim() || null,
        },
      });
      setPlayers(res.players);
      setHaHasToken(res.hasToken);
      setHaToken('');
      setShowHaConfig(false);
      toast(haEnabled ? 'Saved Home Assistant bridge and synced speakers.' : 'Disabled Home Assistant bridge.');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const sendAnnouncement = async (e: FormEvent) => {
    e.preventDefault();
    if (!announceTarget) return;
    const text = announceText.trim();
    const vol = Number(announceVol);
    setBusyId(`announce:${announceTarget.id}`);
    try {
      await api(`/music/players/${encodeURIComponent(announceTarget.id)}/announce`, {
        json: {
          ...(text ? { text } : { chime: true }),
          ...(Number.isFinite(vol) ? { volume: Math.max(0, Math.min(1, vol)) } : {}),
        },
      });
      toast(`Announcement sent to ${announceTarget.name}.`);
      setAnnounceText('');
      setAnnounceTarget(null);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyId(null);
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

  const { activeJam, jamSessions, jamBusy } = jam;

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
          {tab === 'devices' && admin && (
            <button type="button" className="link-btn" onClick={() => void openHaConfig()}>
              {showHaConfig ? 'Hide HA' : 'HA Bridge'}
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
                  const p = e.target.value as StaticSpeakerProtocol;
                  setStaticProto(p);
                  const found = STATIC_PROTOCOL_OPTIONS.find((o) => o.value === p);
                  if (found) setStaticPort(found.defaultPort);
                }}
              >
                {STATIC_PROTOCOL_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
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

          {showHaConfig && admin && (
            <form className="connect-static-form" style={{ marginBottom: 8 }} onSubmit={(e) => void saveHaBridge(e)}>
              {haLoadError && (
                <div className="toolbar" style={{ gap: 8, width: '100%' }}>
                  <small style={{ color: 'var(--danger, #f87171)' }}>{haLoadError}</small>
                  <button type="button" className="pill pill-glass pill-sm" disabled={haLoading} onClick={() => void loadHaConfig()}>
                    Retry
                  </button>
                </div>
              )}
              {haLoading && <small className="muted">Loading Home Assistant settings…</small>}
              <label className="toolbar" style={{ gap: 6, fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={haEnabled}
                  disabled={!haLoaded || haLoading}
                  onChange={(e) => setHaEnabled(e.target.checked)}
                />
                Home Assistant
              </label>
              <input
                type="url"
                placeholder="http://homeassistant.local:8123"
                value={haUrl}
                disabled={!haLoaded || haLoading}
                onChange={(e) => setHaUrl(e.target.value)}
                style={{ minWidth: 200 }}
              />
              <input
                type="password"
                placeholder={haHasToken ? 'Saved token (leave blank to keep)' : 'Long-Lived Access Token'}
                value={haToken}
                disabled={!haLoaded || haLoading}
                onChange={(e) => setHaToken(e.target.value)}
                style={{ minWidth: 180 }}
              />
              <input
                type="text"
                placeholder="TTS entity (optional, e.g. tts.piper)"
                value={haTtsEntity}
                disabled={!haLoaded || haLoading}
                onChange={(e) => setHaTtsEntity(e.target.value)}
                style={{ minWidth: 160 }}
              />
              <button
                type="button"
                className="pill pill-glass pill-sm"
                disabled={!haLoaded || haLoading || Boolean(haLoadError) || busyId === 'ha-test'}
                onClick={() => void testHaBridge()}
              >
                {busyId === 'ha-test' ? 'Testing…' : 'Test'}
              </button>
              <button
                type="submit"
                className="pill pill-white pill-sm"
                disabled={!haLoaded || haLoading || Boolean(haLoadError) || busyId === 'ha-save'}
              >
                Save
              </button>
            </form>
          )}

          {announceTarget && (
            <form className="connect-static-form" style={{ marginBottom: 8 }} onSubmit={(e) => void sendAnnouncement(e)}>
              <strong style={{ fontSize: 12.5 }}>Announce → {announceTarget.name}</strong>
              <input
                type="text"
                placeholder="Dinner is ready! (blank = chime)"
                value={announceText}
                onChange={(e) => setAnnounceText(e.target.value)}
                style={{ flex: '1 1 200px' }}
              />
              <input
                type="number"
                min={0.1}
                max={1}
                step={0.05}
                style={{ width: 72 }}
                title="Announcement volume (0.1–1.0)"
                value={announceVol}
                onChange={(e) => setAnnounceVol(e.target.value)}
              />
              <button type="submit" className="pill pill-brand pill-sm" disabled={busyId === `announce:${announceTarget.id}`}>
                Send
              </button>
              <button type="button" className="link-btn" onClick={() => setAnnounceTarget(null)}>Cancel</button>
            </form>
          )}

          {loading ? (
            <p className="muted" style={{ margin: '0.5rem 0' }}>Loading speakers &amp; Connect devices…</p>
          ) : players.length === 0 ? (
            <div style={{ padding: '0.75rem 0' }}>
              <p className="muted" style={{ margin: '0 0 0.6rem', fontSize: 13 }}>
                No remote speakers found yet. Click <strong>Scan LAN</strong> to discover Sonos, AirPlay, Google Cast, Sendspin, Snapcast, Squeezelite, WiiM, HEOS, BluOS, MusicCast, DLNA, MPD, and local Server DAC outputs.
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
                const groupProtos = p.protocols.filter((pr) => GROUPABLE_PROTOCOLS.has(pr));
                const groupPeer = p.capabilities.includes('group')
                  ? players.find((other) => other.id !== p.id && other.protocols.some((pr) => groupProtos.includes(pr)))
                  : undefined;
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
                        {groupPeer && (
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
                              onClick={() => void sendCommand(p.id, { action: 'group', coordinatorId: groupPeer.id }, `Grouped ${p.name} with ${groupPeer.name}.`)}
                            >
                              Group w/ {groupPeer.name}
                            </button>
                          )
                        )}
                        {(p.capabilities.includes('announce') || p.primaryProtocol === 'connect') && (
                          <button
                            type="button"
                            className="pill pill-glass pill-sm"
                            title="Send TTS or chime announcement (ducks & resumes playback)"
                            disabled={busyId === `announce:${p.id}`}
                            onClick={() => setAnnounceTarget(announceTarget?.id === p.id ? null : p)}
                          >
                            Announce
                          </button>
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
                <button type="button" className="pill pill-brand pill-sm" disabled={jamBusy} onClick={() => void jam.startJam()}>
                  {jamBusy ? 'Starting…' : 'Start a Jam'}
                </button>
              </div>
              <form
                className="toolbar"
                style={{ gap: 8, marginTop: '0.75rem' }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void jam.joinJamByCode(joinCode).then((ok) => {
                    if (ok) setJoinCode('');
                  });
                }}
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
                        <button type="button" className="pill pill-white pill-sm" onClick={() => void jam.joinJamByCode(j.code)}>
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
                    <button type="button" className="pill pill-white pill-sm" disabled={jamBusy} onClick={() => void jam.addCurrentToJam()}>
                      + Add current track
                    </button>
                  )}
                  <button
                    type="button"
                    className="link-btn s-problem"
                    onClick={() => void jam.endOrLeaveJam()}
                  >
                    {(!me || activeJam.hostUserId === me.id || admin) ? 'End Jam' : 'Leave'}
                  </button>
                </div>
              </div>
              {activeJam.targetDelivery && activeJam.targetDelivery.attempted && !activeJam.targetDelivery.ok && (
                <p className="s-problem" style={{ margin: '0.45rem 0 0', fontSize: 12 }}>
                  Speaker delivery failed: {activeJam.targetDelivery.error || 'Bound speaker unreachable'}
                </p>
              )}
              <div className="toolbar" style={{ gap: 8, margin: '0.6rem 0' }}>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void jam.jamControl('prev')}>‹‹</button>
                <button type="button" className="pill pill-white pill-sm" onClick={() => void jam.jamControl(activeJam.playing ? 'pause' : 'play')}>
                  {activeJam.playing ? '❚❚ Pause Jam' : '▶ Play Jam'}
                </button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void jam.jamControl('next')}>››</button>
              </div>
              {activeJam.queue.length > 0 ? (
                <ol className="queue-list" style={{ maxHeight: 190 }}>
                  {activeJam.queue.map((t, idx) => (
                    <li key={`${t.key}-${idx}`} className={`queue-item${idx === activeJam.queueIndex ? ' active' : ''}`}>
                      <button type="button" className="queue-item-main" onClick={() => void jam.jamControl('play', { queueIndex: idx })}>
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
