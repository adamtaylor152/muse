// Music Power Suite UI components: Full-Track / 30s Audio Player with Synced Karaoke Lyrics,
// Smart Music Auto-Mixes, Release Radar, Complete-the-Album Folding, Playlist Import,
// Music Health Audit, Song Lyrics & Credits, and Music Stats.
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, bytes, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { hue, img, useImageFailed, type Status } from './data.ts';
import { reloadLibrary, toast } from './library.ts';
import { LogoMark } from './logo.tsx';
import {
  PlayerConnectDrawer,
  useMuseConnectClient,
  useMuseJamController,
  type ConnectAnnounceEvent,
  type ConnectCommand,
  type JamControlApplyOpts,
  type JamSessionDto,
  type MuseJamController,
} from './music-connect.tsx';
import { generatePlayId, getOfflineStreamUrl, isBrowserOnline, isBundlePinned, isTrackOfflineCached, pinOfflineBundle, queueOfflineScrobble, unpinOfflineBundle, useMusicOffline } from './music-offline.ts';
import { desktopBridge } from './desktop.ts';
import { MusicCarModeOverlay } from './music-car-mode.tsx';
import {
  getBrowserAutoPipStatus,
  getCachedEnterPipActionSupported,
  isAnyBrowserPipSupported,
  PlayerGlyph,
  useEnterPipActionSupported,
  useMusicMiniPlayer,
  type MusicPipTrackSnapshot,
} from './music-pip.tsx';
import {
  clampLyricsScale,
  computeSleepFadeMultiplier,
  dedupeQueueKeepingCurrent,
  filterQueueIndices,
  formatLyricQuoteText,
  formatSleepRemaining,
  formatTrackContext,
  normalizePlaybackRate,
  PLAYBACK_RATES,
  pushPlayHistory,
  resolveAbLoopSeek,
  splitArtistCredits,
  type AbLoopState,
  type PlaybackRate,
  type SleepTimerMode,
  type SleepTimerState,
} from './music-player-helpers.ts';
import { Icon, Shelf } from './ui.tsx';
import { reportMusic } from './music-session.ts';
import { MusicCardTile, type MusicCardData } from './music.tsx';

// ---------- 1. Global Music Player (Full-Track Streaming + 30s Preview + Queue + Synced Karaoke Lyrics) ----------
export type PlayableTrack = {
  key: string;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  fileId?: string | null;
  workId?: string | null;
  mbid?: string | null;
  albumMbid?: string | null;
  artistMbid?: string | null;
  year?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  trackCount?: number | null;
  durationMs?: number | null;
  audioFormat?: string | null;
  bitDepth?: number | null;
  sampleRateKhz?: number | null;
  bitrateKbps?: number | null;
  offlineStreamUrl?: string | null;
  streamUrl?: string | null;
  browserStreamUrl?: string | null;
  isLiveRadio?: boolean;
};

export type AudioAnalysis = {
  fileId: string;
  trackLufs: number | null;
  trackPeakDb: number | null;
  trackGainDb: number | null;
  albumLufs: number | null;
  albumGainDb: number | null;
  albumPeakDb: number | null;
  loudnessRange: number | null;
  bpm: number | null;
  musicalKey: string | null;
  introEndSec: number | null;
  outroStartSec: number | null;
  durationSec: number | null;
  waveformPeaks: number[];
  analyzedAt: string;
};

export type AudioMetaRes = {
  fileId: string;
  analyzed: boolean;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
  artistMbid?: string | null;
  albumMbid?: string | null;
  recordingMbid?: string | null;
  artistName?: string | null;
  albumTitle?: string | null;
  year?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  trackCount?: number | null;
  analysis: AudioAnalysis | null;
};

export type RepeatMode = 'off' | 'all' | 'one';
export type CrossfadeMode = 'sweet' | 0 | 2 | 4 | 6 | 8;
export type StreamProfile = 'original' | 'high' | 'medium' | 'low';
export type PlayerPrefs = {
  crossfadeSec: CrossfadeMode;
  streamProfile: StreamProfile;
  repeat: RepeatMode;
  shuffle: boolean;
  volume: number;
  muted: boolean;
  autoPip: boolean;
  playbackRate: PlaybackRate;
  visualizerEnabled: boolean;
};

export type EqPresetName = 'flat' | 'bass' | 'vocal' | 'acoustic' | 'latenight' | 'custom';
export type NormalizeMode = 'off' | 'auto' | 'track' | 'album';
export type EqGains10 = [number, number, number, number, number, number, number, number, number, number];
export type EqConfig = {
  preset: EqPresetName;
  gains: EqGains10; // dB (-12..+12) across 10 ISO octave bands (32Hz..16kHz)
  normalize: boolean;
  normalizeMode: NormalizeMode;
};

export const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const EQ_LABELS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'] as const;
export const EQ_PRESETS: Record<Exclude<EqPresetName, 'custom'>, EqGains10> = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [5.5, 5, 3.5, 2, 0.5, 0, -0.5, 0, 1, 1.5],
  vocal: [-2.5, -2, -1, 0.5, 2.5, 4, 3.5, 2, 0.5, -0.5],
  acoustic: [2.5, 2, 1.5, 1, 1, 1, 1.5, 2, 2.5, 2],
  latenight: [3, 2.5, 1.5, 0.5, 0, -0.5, -1.5, -2, -2.5, -3],
};

export const STREAM_PROFILE_LABELS: Record<StreamProfile, string> = {
  original: 'Original (Direct)',
  high: 'High · Opus 256k',
  medium: 'Medium · Opus 160k',
  low: 'Data Saver · Opus 96k',
};

function clampGainDb(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(-12, Math.min(12, Math.round(n * 2) / 2)) : 0;
}

function migrateLegacy5To10(g: number[]): EqGains10 {
  const a = clampGainDb(g[0]);
  const b = clampGainDb(g[1]);
  const c = clampGainDb(g[2]);
  const d = clampGainDb(g[3]);
  const e = clampGainDb(g[4]);
  return [
    a,
    a,
    clampGainDb((a + b) / 2),
    b,
    clampGainDb((b + c) / 2),
    c,
    clampGainDb((c + d) / 2),
    d,
    clampGainDb((d + e) / 2),
    e,
  ];
}

const EQ_KEY = 'muse.music.eq';
function loadEq(): EqConfig {
  const def: EqConfig = { preset: 'flat', gains: [...EQ_PRESETS.flat], normalize: false, normalizeMode: 'off' };
  if (typeof window === 'undefined') return def;
  try {
    const raw = JSON.parse(window.localStorage.getItem(EQ_KEY) || '{}') as Partial<Omit<EqConfig, 'gains'>> & { gains?: unknown };
    const rawGains = Array.isArray(raw.gains) ? raw.gains : null;
    const gains: EqGains10 = rawGains && rawGains.length === 10
      ? rawGains.map(clampGainDb) as EqGains10
      : rawGains && rawGains.length === 5
        ? migrateLegacy5To10(rawGains as number[])
        : [...EQ_PRESETS.flat];
    const preset: EqPresetName = raw.preset && ['flat', 'bass', 'vocal', 'acoustic', 'latenight', 'custom'].includes(raw.preset)
      ? raw.preset
      : 'flat';
    const normalizeMode: NormalizeMode = raw.normalizeMode && ['off', 'auto', 'track', 'album'].includes(raw.normalizeMode)
      ? raw.normalizeMode
      : raw.normalize
        ? 'auto'
        : 'off';
    return { preset, gains, normalize: normalizeMode !== 'off', normalizeMode };
  } catch {
    return def;
  }
}

let eqConfig: EqConfig = loadEq();
let audioCtx: AudioContext | null = null;
let eqFilters: BiquadFilterNode[] = [];
let eqReplayGain: GainNode | null = null;
let eqLimiter: DynamicsCompressorNode | null = null;
let eqAnalyser: AnalyserNode | null = null;

export function getPlayerAnalyser(): AnalyserNode | null {
  return eqAnalyser;
}
const connectedDecks = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>();

function disconnectAudioDeck(el: HTMLAudioElement | null | undefined) {
  if (!el) return;
  const node = connectedDecks.get(el);
  if (node) {
    try { node.disconnect(); } catch { /* ignore */ }
    connectedDecks.delete(el);
  }
}

function isEqActive(cfg: EqConfig): boolean {
  return (cfg.normalize && cfg.normalizeMode !== 'off') || cfg.gains.some((g) => Math.abs(g) > 0.05);
}

export function resolveAppliedReplayGain(
  state: PlayerState | null,
  cfg: EqConfig = eqConfig,
): { gainDb: number; source: 'album' | 'track' | 'compressor' | 'bypass' } {
  if (!cfg.normalize || cfg.normalizeMode === 'off') return { gainDb: 0, source: 'bypass' };
  const analysis = state?.audioMeta?.analysis;
  if (analysis) {
    let useAlbum = cfg.normalizeMode === 'album';
    if (cfg.normalizeMode === 'auto' && state && state.album) {
      const prev = state.queue[state.queueIndex - 1];
      const next = state.queue[state.queueIndex + 1];
      const samePrev = Boolean(prev?.album && prev.album === state.album && prev.artist === state.artist);
      const sameNext = Boolean(next?.album && next.album === state.album && next.artist === state.artist);
      useAlbum = samePrev || sameNext;
    }
    if (useAlbum && analysis.albumGainDb != null && Number.isFinite(analysis.albumGainDb)) {
      return { gainDb: analysis.albumGainDb, source: 'album' };
    }
    if (analysis.trackGainDb != null && Number.isFinite(analysis.trackGainDb)) {
      return { gainDb: analysis.trackGainDb, source: 'track' };
    }
  }
  return { gainDb: 0, source: 'compressor' };
}

function applyEqNodes() {
  if (!audioCtx || !eqFilters.length) return;
  const now = audioCtx.currentTime;
  for (let i = 0; i < eqFilters.length; i++) {
    eqFilters[i]!.gain.setTargetAtTime(eqConfig.gains[i] ?? 0, now, 0.03);
  }
  const rg = resolveAppliedReplayGain(previewState, eqConfig);
  if (eqReplayGain) {
    if (rg.source === 'album' || rg.source === 'track') {
      const linear = Math.max(0.1, Math.min(4, Math.pow(10, rg.gainDb / 20)));
      eqReplayGain.gain.setTargetAtTime(linear, now, 0.05);
    } else if (rg.source === 'compressor') {
      eqReplayGain.gain.setTargetAtTime(1.12, now, 0.05);
    } else {
      eqReplayGain.gain.setTargetAtTime(1, now, 0.05);
    }
  }
  if (eqLimiter) {
    if (rg.source === 'album' || rg.source === 'track') {
      // Transparent true-peak safety limiter at -1 dBFS
      eqLimiter.threshold.setTargetAtTime(-1, now, 0.04);
      eqLimiter.knee.setTargetAtTime(3, now, 0.04);
      eqLimiter.ratio.setTargetAtTime(20, now, 0.04);
      eqLimiter.attack.setTargetAtTime(0.002, now, 0.04);
      eqLimiter.release.setTargetAtTime(0.1, now, 0.04);
    } else if (rg.source === 'compressor') {
      // Fallback gentle dynamic leveling while track is unanalyzed
      eqLimiter.threshold.setTargetAtTime(-18, now, 0.05);
      eqLimiter.knee.setTargetAtTime(18, now, 0.05);
      eqLimiter.ratio.setTargetAtTime(4, now, 0.05);
      eqLimiter.attack.setTargetAtTime(0.01, now, 0.05);
      eqLimiter.release.setTargetAtTime(0.2, now, 0.05);
    } else {
      eqLimiter.threshold.setTargetAtTime(0, now, 0.05);
      eqLimiter.ratio.setTargetAtTime(1, now, 0.05);
    }
  }
}

function connectAudioEq(el: HTMLAudioElement) {
  if (typeof window === 'undefined' || (!isEqActive(eqConfig) && !playerPrefs.visualizerEnabled)) return;
  if (connectedDecks.has(el)) {
    if (audioCtx?.state === 'suspended') void audioCtx.resume().catch(() => undefined);
    applyEqNodes();
    return;
  }
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;
  try {
    if (!audioCtx) {
      audioCtx = new Ctx();
      eqFilters = EQ_FREQS.map((freq, idx) => {
        const f = audioCtx!.createBiquadFilter();
        f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
        f.frequency.value = freq;
        f.Q.value = idx === 0 || idx === EQ_FREQS.length - 1 ? 0.8 : 1.4;
        f.gain.value = eqConfig.gains[idx] ?? 0;
        return f;
      });
      eqReplayGain = audioCtx.createGain();
      eqLimiter = audioCtx.createDynamicsCompressor();
      eqLimiter.threshold.value = -1;
      eqLimiter.knee.value = 3;
      eqLimiter.ratio.value = 20;
      eqLimiter.attack.value = 0.002;
      eqLimiter.release.value = 0.1;
      eqAnalyser = audioCtx.createAnalyser();
      eqAnalyser.fftSize = 128;
      eqAnalyser.smoothingTimeConstant = 0.8;
      for (let i = 0; i < eqFilters.length - 1; i++) eqFilters[i]!.connect(eqFilters[i + 1]!);
      eqFilters[eqFilters.length - 1]!.connect(eqReplayGain);
      eqReplayGain.connect(eqLimiter);
      eqLimiter.connect(eqAnalyser);
      eqAnalyser.connect(audioCtx.destination);
    }
    const src = audioCtx.createMediaElementSource(el);
    src.connect(eqFilters[0]!);
    connectedDecks.set(el, src);
    if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => undefined);
    applyEqNodes();
  } catch {
    // Graceful bypass when browser blocks Web Audio graph
  }
}

function saveEq(next: EqConfig) {
  eqConfig = { ...next, normalize: next.normalizeMode !== 'off' };
  try { window.localStorage.setItem(EQ_KEY, JSON.stringify(eqConfig)); } catch { /* quota */ }
  if (audioEl && isEqActive(eqConfig)) connectAudioEq(audioEl);
  else applyEqNodes();
  if (previewState) setPreview({ ...previewState, eq: eqConfig });
}

export function setEqPreset(preset: Exclude<EqPresetName, 'custom'>) {
  saveEq({ ...eqConfig, preset, gains: [...EQ_PRESETS[preset]] as EqGains10 });
}

export function setEqBand(bandIndex: number, db: number) {
  const next = [...eqConfig.gains] as EqGains10;
  next[bandIndex] = clampGainDb(db);
  saveEq({ ...eqConfig, preset: 'custom', gains: next });
}

export function setEqNormalizeMode(normalizeMode: NormalizeMode) {
  saveEq({ ...eqConfig, normalizeMode, normalize: normalizeMode !== 'off' });
}

export function toggleEqNormalize() {
  setEqNormalizeMode(eqConfig.normalizeMode === 'off' ? 'auto' : 'off');
}

export async function startMusicRadio(opts: { artistMbid?: string | null; artist?: string | null; title?: string | null }) {
  const params = new URLSearchParams();
  if (opts.artistMbid) params.set('artistMbid', opts.artistMbid);
  if (opts.artist) params.set('artist', opts.artist);
  if (opts.title) params.set('title', opts.title);
  try {
    const res = await api<{ seedLabel: string; totalTracks: number; ownedCount: number; tracks: PlayableTrack[] }>(`/music/radio?${params}`);
    if (!res.tracks.length) {
      toast('Couldn’t find enough tracks to start radio yet.');
      return;
    }
    toast(`Started ${res.seedLabel} (${res.totalTracks} tracks${res.ownedCount > 0 ? ` · ${res.ownedCount} from your library` : ''}).`);
    await playMusicQueue(res.tracks, 0);
  } catch (e) {
    toast((e as Error).message);
  }
}

const PREFS_KEY = 'muse.music.prefs';
function loadPrefs(): PlayerPrefs {
  const def: PlayerPrefs = { crossfadeSec: 0, streamProfile: 'original', repeat: 'off', shuffle: false, volume: 1, muted: false, autoPip: true, playbackRate: 1, visualizerEnabled: false };
  if (typeof window === 'undefined') return def;
  try {
    const raw = JSON.parse(window.localStorage.getItem(PREFS_KEY) || '{}') as Partial<PlayerPrefs>;
    const cf: CrossfadeMode = raw.crossfadeSec === 'sweet'
      ? 'sweet'
      : ([0, 2, 4, 6, 8] as const).includes(raw.crossfadeSec as 0)
        ? (raw.crossfadeSec as CrossfadeMode)
        : 0;
    const sp: StreamProfile = raw.streamProfile && (['original', 'high', 'medium', 'low'] as const).includes(raw.streamProfile)
      ? raw.streamProfile
      : 'original';
    const rep = raw.repeat === 'all' || raw.repeat === 'one' ? raw.repeat : 'off';
    const vol = typeof raw.volume === 'number' && Number.isFinite(raw.volume) ? Math.max(0, Math.min(1, raw.volume)) : 1;
    const autoPip = typeof raw.autoPip === 'boolean' ? raw.autoPip : true;
    const playbackRate = normalizePlaybackRate(raw.playbackRate);
    const visualizerEnabled = Boolean(raw.visualizerEnabled);
    return { crossfadeSec: cf, streamProfile: sp, repeat: rep, shuffle: Boolean(raw.shuffle), volume: vol, muted: Boolean(raw.muted), autoPip, playbackRate, visualizerEnabled };
  } catch {
    return def;
  }
}

let playerPrefs: PlayerPrefs = loadPrefs();
function syncDeckPlaybackRates() {
  const r = playerPrefs.playbackRate;
  if (audioEl) audioEl.playbackRate = r;
  if (rawAudioEl) rawAudioEl.playbackRate = r;
}
function savePrefs(patch: Partial<PlayerPrefs>) {
  playerPrefs = { ...playerPrefs, ...patch };
  try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(playerPrefs)); } catch { /* quota */ }
  syncDeckVolumes();
  syncDeckPlaybackRates();
  if (previewState) setPreview({ ...previewState, ...playerPrefs });
}

export const setPlayerPlaybackRate = (rate: PlaybackRate) => {
  const next = normalizePlaybackRate(rate);
  savePrefs({ playbackRate: next });
};
export const togglePlayerVisualizer = () => {
  const next = !playerPrefs.visualizerEnabled;
  savePrefs({ visualizerEnabled: next });
  if (next && audioEl) connectAudioEq(audioEl);
};

export const setPlayerCrossfade = (crossfadeSec: CrossfadeMode) => savePrefs({ crossfadeSec });
export const setPlayerStreamProfile = (streamProfile: StreamProfile) => {
  savePrefs({ streamProfile });
  clearPreloadDeck();
  toast(`Stream quality: ${STREAM_PROFILE_LABELS[streamProfile]} (applies to next track).`);
};
export const togglePlayerShuffle = () => savePrefs({ shuffle: !playerPrefs.shuffle });
export const cyclePlayerRepeat = () => savePrefs({ repeat: playerPrefs.repeat === 'off' ? 'all' : playerPrefs.repeat === 'all' ? 'one' : 'off' });
export const setPlayerVolume = (volume: number) => savePrefs({ volume: Math.max(0, Math.min(1, volume)), muted: volume <= 0 });
export const togglePlayerMute = () => savePrefs({ muted: !playerPrefs.muted });
export const setPlayerAutoPip = (autoPip: boolean) => savePrefs({ autoPip });
export const togglePlayerAutoPip = () => {
  const next = !playerPrefs.autoPip;
  savePrefs({ autoPip: next });
  if (!next) {
    toast('Auto Picture-in-Picture disabled.');
    return;
  }
  const desktop = desktopBridge();
  const status = getBrowserAutoPipStatus({
    isDesktop: Boolean(desktop?.syncMusicState && desktop?.toggleMiniPlayer),
    browserSupported: isAnyBrowserPipSupported(),
    autoPip: true,
    protocol: typeof window !== 'undefined' ? window.location.protocol : null,
    enterPipActionSupported: getCachedEnterPipActionSupported(),
  });
  toast(status.code === 'requires-https' || status.code === 'unsupported'
    ? status.hint
    : 'Auto Picture-in-Picture enabled when switching tabs (ensure Chrome Site Settings → Automatic picture-in-picture is set to Allow if needed).');
};

export function musicStreamUrl(fileId: string, profile: StreamProfile = playerPrefs.streamProfile): string {
  const cached = getOfflineStreamUrl(fileId);
  if (cached && !isBrowserOnline()) return cached;
  const base = `api/music/stream/${encodeURIComponent(fileId)}`;
  return profile === 'original' ? base : `${base}?profile=${encodeURIComponent(profile)}`;
}

const audioMetaCache = new Map<string, AudioMetaRes>();
const audioMetaInFlight = new Map<string, Promise<AudioMetaRes | null>>();
function cacheAudioMeta(meta: AudioMetaRes) {
  if (audioMetaCache.size >= 300 && !audioMetaCache.has(meta.fileId)) {
    const oldest = audioMetaCache.keys().next().value;
    if (oldest) audioMetaCache.delete(oldest);
  }
  audioMetaCache.set(meta.fileId, meta);
}

export function fetchTrackAudioMeta(fileId: string, opts: { analyze?: boolean } = {}): Promise<AudioMetaRes | null> {
  const wantAnalyze = Boolean(opts.analyze && isBrowserOnline());
  const cached = audioMetaCache.get(fileId);
  if (cached && (cached.analyzed || !wantAnalyze)) return Promise.resolve(cached);
  const inflightKey = `${fileId}:${wantAnalyze ? '1' : '0'}`;
  const existing = audioMetaInFlight.get(inflightKey);
  if (existing) return existing;
  const p = api<AudioMetaRes>(`/music/tracks/${encodeURIComponent(fileId)}/audio-meta${wantAnalyze ? '?analyze=1' : ''}`)
    .then((meta) => {
      cacheAudioMeta(meta);
      if (previewState?.fileId === fileId) {
        const nextArtistMbid = previewState.artistMbid ?? meta.artistMbid ?? null;
        const nextAlbumMbid = previewState.albumMbid ?? meta.albumMbid ?? null;
        const nextMbid = previewState.mbid ?? meta.recordingMbid ?? null;
        const nextAlbum = previewState.album ?? meta.albumTitle ?? null;
        const nextYear = previewState.year ?? meta.year ?? null;
        const nextTrackNumber = previewState.trackNumber ?? meta.trackNumber ?? null;
        const nextDiscNumber = previewState.discNumber ?? meta.discNumber ?? null;
        const nextTrackCount = previewState.trackCount ?? meta.trackCount ?? null;
        const nextQueue = previewState.queue.map((qt) => (
          qt.fileId === fileId
            ? {
                ...qt,
                artistMbid: qt.artistMbid ?? meta.artistMbid ?? null,
                albumMbid: qt.albumMbid ?? meta.albumMbid ?? null,
                mbid: qt.mbid ?? meta.recordingMbid ?? null,
                album: qt.album ?? meta.albumTitle ?? null,
                year: qt.year ?? meta.year ?? null,
                trackNumber: qt.trackNumber ?? meta.trackNumber ?? null,
                discNumber: qt.discNumber ?? meta.discNumber ?? null,
                trackCount: qt.trackCount ?? meta.trackCount ?? null,
              }
            : qt
        ));
        setPreview({
          ...previewState,
          audioMeta: meta,
          audioFormat: previewState.audioFormat ?? meta.audioFormat,
          bitDepth: previewState.bitDepth ?? meta.bitDepth,
          sampleRateKhz: previewState.sampleRateKhz ?? meta.sampleRateKhz,
          bitrateKbps: previewState.bitrateKbps ?? meta.bitrateKbps,
          artistMbid: nextArtistMbid,
          albumMbid: nextAlbumMbid,
          mbid: nextMbid,
          album: nextAlbum,
          year: nextYear,
          trackNumber: nextTrackNumber,
          discNumber: nextDiscNumber,
          trackCount: nextTrackCount,
          queue: nextQueue,
        });
        applyEqNodes();
      }
      return meta;
    })
    .catch(() => null)
    .finally(() => {
      if (audioMetaInFlight.get(inflightKey) === p) audioMetaInFlight.delete(inflightKey);
    });
  audioMetaInFlight.set(inflightKey, p);
  return p;
}

type PlayerState = {
  key: string;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  fileId?: string | null;
  workId?: string | null;
  mbid?: string | null;
  albumMbid?: string | null;
  artistMbid?: string | null;
  year?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  trackCount?: number | null;
  durationMs?: number | null;
  audioFormat?: string | null;
  bitDepth?: number | null;
  sampleRateKhz?: number | null;
  bitrateKbps?: number | null;
  streamUrl?: string | null;
  browserStreamUrl?: string | null;
  isLiveRadio?: boolean;
  audioMeta?: AudioMetaRes | null;
  isFullTrack: boolean;
  url?: string;
  loading: boolean;
  playing: boolean;
  error?: string | null;
  progress: number;
  currentTimeSec: number;
  durationSec: number;
  queue: PlayableTrack[];
  queueIndex: number;
  lyricsOpen: boolean;
  queueOpen: boolean;
  eqOpen?: boolean;
  connectOpen?: boolean;
  stageOpen?: boolean;
  sheetOpen?: boolean;
  eq?: EqConfig;
  crossfadeSec: CrossfadeMode;
  streamProfile: StreamProfile;
  repeat: RepeatMode;
  shuffle: boolean;
  volume: number;
  muted: boolean;
  autoPip: boolean;
  playbackRate: PlaybackRate;
  visualizerEnabled: boolean;
};

// ---------- Sleep Timer, A-B Loop & Recently Played History Stores ----------
let sleepTimerState: SleepTimerState = { mode: 'off', endsAtMs: null, remainingSec: 0 };
let sleepTimerInterval: ReturnType<typeof setInterval> | null = null;
const sleepSubs = new Set<() => void>();
const emitSleep = () => sleepSubs.forEach((l) => l());

export function useSleepTimer(): SleepTimerState {
  return useSyncExternalStore((l) => (sleepSubs.add(l), () => sleepSubs.delete(l)), () => sleepTimerState);
}

function clearSleepInterval() {
  if (sleepTimerInterval) {
    clearInterval(sleepTimerInterval);
    sleepTimerInterval = null;
  }
}

export function cancelSleepTimer(silent = false) {
  clearSleepInterval();
  sleepTimerState = { mode: 'off', endsAtMs: null, remainingSec: 0 };
  syncDeckVolumes();
  emitSleep();
  if (!silent) toast('Sleep timer canceled.');
}

export function setSleepTimer(mode: SleepTimerMode, minutes?: number) {
  clearSleepInterval();
  if (mode === 'off') {
    cancelSleepTimer();
    return;
  }
  if (mode === 'countdown' && minutes && minutes > 0) {
    const endsAtMs = Date.now() + Math.round(minutes * 60_000);
    sleepTimerState = { mode: 'countdown', endsAtMs, remainingSec: minutes * 60 };
    emitSleep();
    toast(`Sleep timer set for ${minutes} min.`);
    sleepTimerInterval = setInterval(() => {
      if (sleepTimerState.mode !== 'countdown' || sleepTimerState.endsAtMs == null) {
        clearSleepInterval();
        return;
      }
      const remSec = Math.max(0, (sleepTimerState.endsAtMs - Date.now()) / 1000);
      if (remSec <= 0) {
        clearSleepInterval();
        sleepTimerState = { mode: 'off', endsAtMs: null, remainingSec: 0 };
        pauseMusicPlayback();
        syncDeckVolumes();
        emitSleep();
        toast('Sleep timer finished — playback paused.');
        return;
      }
      sleepTimerState = { ...sleepTimerState, remainingSec: remSec };
      syncDeckVolumes();
      emitSleep();
    }, 500);
    return;
  }
  sleepTimerState = { mode, endsAtMs: null, remainingSec: 0 };
  syncDeckVolumes();
  emitSleep();
  toast(mode === 'end_of_track' ? 'Sleep timer: pausing at end of current track.' : 'Sleep timer: pausing at end of queue.');
}

let abLoopState: AbLoopState = { aSec: null, bSec: null };
const abLoopSubs = new Set<() => void>();
const emitAbLoop = () => abLoopSubs.forEach((l) => l());

export function useAbLoop(): AbLoopState {
  return useSyncExternalStore((l) => (abLoopSubs.add(l), () => abLoopSubs.delete(l)), () => abLoopState);
}

export function setAbLoopPointA(sec?: number) {
  const t = typeof sec === 'number' ? sec : (previewState?.currentTimeSec ?? 0);
  const nextB = abLoopState.bSec != null && abLoopState.bSec > t + 0.5 ? abLoopState.bSec : null;
  abLoopState = { aSec: Math.max(0, t), bSec: nextB };
  emitAbLoop();
}

export function setAbLoopPointB(sec?: number) {
  const t = typeof sec === 'number' ? sec : (previewState?.currentTimeSec ?? 0);
  if (abLoopState.aSec == null) {
    abLoopState = { aSec: 0, bSec: Math.max(0.5, t) };
  } else if (t <= abLoopState.aSec + 0.25) {
    toast('Loop point B must be after point A.');
    return;
  } else {
    abLoopState = { aSec: abLoopState.aSec, bSec: t };
  }
  emitAbLoop();
}

export function clearAbLoop() {
  if (abLoopState.aSec == null && abLoopState.bSec == null) return;
  abLoopState = { aSec: null, bSec: null };
  emitAbLoop();
}

const HISTORY_KEY = 'muse.music.history';
export type PlayHistoryEntry = PlayableTrack & { playedAt: number };
function loadPlayHistory(): PlayHistoryEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(raw) ? (raw as PlayHistoryEntry[]).slice(0, 50) : [];
  } catch {
    return [];
  }
}
let playHistory: PlayHistoryEntry[] = loadPlayHistory();
const historySubs = new Set<() => void>();
const emitHistory = () => historySubs.forEach((l) => l());

function recordPlayHistory(track: PlayableTrack) {
  const entry: PlayHistoryEntry = {
    key: track.key,
    title: track.title,
    artist: track.artist,
    album: track.album ?? null,
    coverUrl: track.coverUrl ?? null,
    fileId: track.fileId ?? null,
    workId: track.workId ?? null,
    mbid: track.mbid ?? null,
    albumMbid: track.albumMbid ?? null,
    artistMbid: track.artistMbid ?? null,
    year: track.year ?? null,
    trackNumber: track.trackNumber ?? null,
    discNumber: track.discNumber ?? null,
    trackCount: track.trackCount ?? null,
    durationMs: track.durationMs ?? null,
    audioFormat: track.audioFormat ?? null,
    bitDepth: track.bitDepth ?? null,
    sampleRateKhz: track.sampleRateKhz ?? null,
    bitrateKbps: track.bitrateKbps ?? null,
    isLiveRadio: track.isLiveRadio,
    playedAt: Date.now(),
  };
  playHistory = pushPlayHistory(playHistory, entry, 50);
  try { window.localStorage.setItem(HISTORY_KEY, JSON.stringify(playHistory)); } catch { /* quota */ }
  emitHistory();
}

export function usePlayHistory(): PlayHistoryEntry[] {
  return useSyncExternalStore((l) => (historySubs.add(l), () => historySubs.delete(l)), () => playHistory);
}

export function clearPlayHistory() {
  playHistory = [];
  try { window.localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
  emitHistory();
}

// ---------- Browser Audio Output Device Picker (setSinkId / selectAudioOutput) ----------
type SinkAudioElement = HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> };
type MediaDevicesWithSelect = MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };

const OUTPUT_DEVICE_KEY = 'muse.music.outputDevice';
type OutputDeviceState = { sinkId: string; label: string };
function loadOutputDevice(): OutputDeviceState {
  if (typeof window === 'undefined') return { sinkId: '', label: 'System Default' };
  try {
    const raw = JSON.parse(window.localStorage.getItem(OUTPUT_DEVICE_KEY) || '{}') as Partial<OutputDeviceState>;
    return {
      sinkId: typeof raw.sinkId === 'string' ? raw.sinkId : '',
      label: typeof raw.label === 'string' && raw.label ? raw.label : 'System Default',
    };
  } catch {
    return { sinkId: '', label: 'System Default' };
  }
}
let outputDeviceState: OutputDeviceState = loadOutputDevice();
const outputDeviceSubs = new Set<() => void>();
const emitOutputDevice = () => outputDeviceSubs.forEach((l) => l());

export function isAudioOutputPickerSupported(): boolean {
  if (typeof window === 'undefined' || typeof HTMLAudioElement === 'undefined') return false;
  const hasSink = typeof (HTMLAudioElement.prototype as SinkAudioElement).setSinkId === 'function';
  const md = navigator.mediaDevices as MediaDevicesWithSelect | undefined;
  return Boolean(hasSink && md && (typeof md.selectAudioOutput === 'function' || typeof md.enumerateDevices === 'function'));
}

export function useAudioOutputDevice(): OutputDeviceState {
  return useSyncExternalStore((l) => (outputDeviceSubs.add(l), () => outputDeviceSubs.delete(l)), () => outputDeviceState);
}

function applyOutputDeviceToEl(el: HTMLAudioElement | null | undefined) {
  if (!el || !outputDeviceState.sinkId) return;
  const sinkEl = el as SinkAudioElement;
  if (typeof sinkEl.setSinkId === 'function') {
    void sinkEl.setSinkId(outputDeviceState.sinkId).catch(() => undefined);
  }
}

export async function setPlayerOutputDevice(sinkId: string, label: string) {
  outputDeviceState = { sinkId, label: label || 'System Default' };
  try { window.localStorage.setItem(OUTPUT_DEVICE_KEY, JSON.stringify(outputDeviceState)); } catch { /* quota */ }
  const targets = [audioEl, rawAudioEl].filter((e): e is HTMLAudioElement => Boolean(e));
  for (const el of targets) {
    const sinkEl = el as SinkAudioElement;
    if (typeof sinkEl.setSinkId === 'function') {
      try { await sinkEl.setSinkId(sinkId); } catch { /* ignore */ }
    }
  }
  emitOutputDevice();
  toast(`Audio output: ${outputDeviceState.label}`);
}

export async function pickAudioOutputDevice(): Promise<void> {
  const md = navigator.mediaDevices as MediaDevicesWithSelect | undefined;
  if (md && typeof md.selectAudioOutput === 'function') {
    try {
      const info = await md.selectAudioOutput();
      await setPlayerOutputDevice(info.deviceId, info.label || 'Selected Output');
      return;
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError' || (e as DOMException)?.name === 'NotAllowedError') return;
    }
  }
  toast('Select an output device from the dropdown.');
}

// ---------- Queue Undo Snapshot ----------
type QueueUndoSnapshot = { queue: PlayableTrack[]; queueIndex: number; label: string };
let queueUndoSnapshot: QueueUndoSnapshot | null = null;
const queueUndoSubs = new Set<() => void>();
const emitQueueUndo = () => queueUndoSubs.forEach((l) => l());

export function useQueueUndo(): QueueUndoSnapshot | null {
  return useSyncExternalStore((l) => (queueUndoSubs.add(l), () => queueUndoSubs.delete(l)), () => queueUndoSnapshot);
}

function saveQueueUndo(label: string) {
  if (!previewState) return;
  queueUndoSnapshot = {
    queue: [...previewState.queue],
    queueIndex: previewState.queueIndex,
    label,
  };
  emitQueueUndo();
}

export function undoQueueChange() {
  if (!queueUndoSnapshot || !previewState) return;
  const snap = queueUndoSnapshot;
  queueUndoSnapshot = null;
  emitQueueUndo();
  setPreview({ ...previewState, queue: snap.queue, queueIndex: Math.min(snap.queueIndex, Math.max(0, snap.queue.length - 1)) });
  toast(`Restored queue (${snap.queue.length} tracks).`);
}

export function dedupeMusicQueue() {
  if (!previewState) return;
  const res = dedupeQueueKeepingCurrent(previewState.queue, previewState.queueIndex);
  if (res.removedCount === 0) {
    toast('No duplicate tracks in queue.');
    return;
  }
  saveQueueUndo(`Removed ${res.removedCount} duplicate${res.removedCount === 1 ? '' : 's'}`);
  setPreview({ ...previewState, queue: res.queue, queueIndex: res.currentIndex });
  toast(`Removed ${res.removedCount} duplicate ${res.removedCount === 1 ? 'track' : 'tracks'} from queue.`);
}

export type LrcWord = { timeSec: number; endSec?: number; text: string };
export type LrcLine = { timeSec: number; endSec?: number; text: string; words?: LrcWord[] };

/** Extracts an optional `[offset:±ms]` header tag from an LRC/ELRC document. */
export function parseLrcOffsetMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const m = /\[offset:\s*([+-]?\d+)\s*\]/i.exec(raw);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.max(-15_000, Math.min(15_000, Math.round(n))) : 0;
}

function parseElrcWords(lineText: string, lineTimeSec: number): { plainText: string; words?: LrcWord[] } {
  const wordRe = /<(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?>/g;
  if (!wordRe.test(lineText)) return { plainText: lineText.trim() };
  wordRe.lastIndex = 0;
  const words: LrcWord[] = [];
  let match: RegExpExecArray | null;
  let lastIdx = 0;
  let curTime = lineTimeSec;
  let firstTag = true;
  let terminalTime: number | undefined;
  while ((match = wordRe.exec(lineText)) !== null) {
    const chunk = lineText.slice(lastIdx, match.index);
    if (chunk.length > 0 && (!firstTag || chunk.trim().length > 0)) {
      words.push({ timeSec: curTime, text: chunk });
    }
    const ms = match[3] ? Number(match[3].padEnd(3, '0')) : 0;
    curTime = Number(match[1]) * 60 + Number(match[2]) + ms / 1000;
    lastIdx = wordRe.lastIndex;
    firstTag = false;
  }
  const tail = lineText.slice(lastIdx);
  if (tail.trim().length > 0) {
    words.push({ timeSec: curTime, text: tail });
  } else if (!firstTag && words.length > 0) {
    // Preserve an explicit terminal `<mm:ss.xx>` tag as the last word's end boundary.
    terminalTime = curTime;
  }
  if (!words.length) return { plainText: lineText.replace(wordRe, '').trim() };
  for (let i = 0; i < words.length - 1; i++) {
    words[i]!.endSec = words[i + 1]!.timeSec;
  }
  if (terminalTime != null && terminalTime >= words[words.length - 1]!.timeSec) {
    words[words.length - 1]!.endSec = terminalTime;
  }
  const plainText = words.map((w) => w.text).join('').replace(/\s+/g, ' ').trim();
  return { plainText, words };
}

/** Parses standard LRC (`[mm:ss.xx]`) and Enhanced word-by-word ELRC (`<mm:ss.xx>`) into sorted timed lines. */
export function parseLrc(raw: string | null | undefined): LrcLine[] {
  if (!raw) return [];
  const out: LrcLine[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const times: number[] = [];
    const rest = line.replace(/\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g, (_, m: string, s: string, frac?: string) => {
      const ms = frac ? Number(frac.padEnd(3, '0')) : 0;
      times.push(Number(m) * 60 + Number(s) + ms / 1000);
      return '';
    }).trim();
    for (const t of times) {
      if (!rest) continue;
      const { plainText, words } = parseElrcWords(rest, t);
      if (plainText) out.push({ timeSec: t, text: plainText, ...(words ? { words } : {}) });
    }
  }
  out.sort((a, b) => a.timeSec - b.timeSec);
  for (let i = 0; i < out.length - 1; i++) {
    out[i]!.endSec = out[i + 1]!.timeSec;
    const words = out[i]!.words;
    if (words && words.length > 0 && words[words.length - 1]!.endSec == null) {
      words[words.length - 1]!.endSec = out[i + 1]!.timeSec;
    }
  }
  return out;
}

function fmtClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const SESSION_KEY = 'muse.music.session';
const MIXES_CACHE_KEY = 'muse.music.mixes.cache';

function persistQueueSession(state: PlayerState | null) {
  if (typeof window === 'undefined') return;
  try {
    if (!state || !state.queue.length) {
      window.localStorage.removeItem(SESSION_KEY);
      return;
    }
    window.localStorage.setItem(SESSION_KEY, JSON.stringify({
      queue: state.queue.slice(0, 200),
      queueIndex: state.queueIndex,
      currentTimeSec: Math.floor(state.currentTimeSec),
      savedAt: Date.now(),
    }));
  } catch { /* quota */ }
}

function restoreQueueSession(): PlayerState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = JSON.parse(window.localStorage.getItem(SESSION_KEY) || 'null') as {
      queue?: PlayableTrack[];
      queueIndex?: number;
      currentTimeSec?: number;
      savedAt?: number;
    } | null;
    if (!raw?.queue?.length) return null;
    // Drop sessions older than 7 days
    if (raw.savedAt && Date.now() - raw.savedAt > 7 * 86_400_000) return null;
    const idx = Math.max(0, Math.min(raw.queue.length - 1, raw.queueIndex ?? 0));
    const track = raw.queue[idx]!;
    const isFullTrack = Boolean(track.fileId);
    const estDur = track.durationMs ? track.durationMs / 1000 : isFullTrack ? 0 : 30;
    return {
      ...track,
      ...playerPrefs,
      eq: eqConfig,
      isFullTrack,
      loading: false,
      playing: false,
      error: null,
      progress: estDur > 0 && raw.currentTimeSec ? Math.min(1, raw.currentTimeSec / estDur) : 0,
      currentTimeSec: raw.currentTimeSec ?? 0,
      durationSec: estDur,
      queue: raw.queue,
      queueIndex: idx,
      lyricsOpen: false,
      queueOpen: false,
    };
  } catch {
    return null;
  }
}

const accentCache = new Map<string, string>();
function rgbToAccent(r: number, g: number, b: number): string {
  // Boost slightly so dark-mode glow stays luminous without washing out white text
  const max = Math.max(r, g, b, 1);
  const scale = max < 140 ? 150 / max : 1;
  const rr = Math.min(240, Math.round(r * scale));
  const gg = Math.min(240, Math.round(g * scale));
  const bb = Math.min(240, Math.round(b * scale));
  return `${rr} ${gg} ${bb}`;
}

function fallbackAccentRgb(seed: string): string {
  const h = hue(seed);
  // HSL(h, 68%, 54%) -> RGB triplet for CSS `rgb(var(--player-accent) / 0.22)`
  const s = 0.68;
  const l = 0.54;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r1, g1, b1] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return `${Math.round((r1 + m) * 255)} ${Math.round((g1 + m) * 255)} ${Math.round((b1 + m) * 255)}`;
}

/** Extracts a vibrant album-art accent RGB triplet via a tiny offscreen canvas, with deterministic fallback. */
export function useArtAccent(coverUrl: string | null | undefined, seed: string): string {
  const [accent, setAccent] = useState<string>(() => (coverUrl && accentCache.get(coverUrl)) || fallbackAccentRgb(seed));
  useEffect(() => {
    const fallback = fallbackAccentRgb(seed);
    if (!coverUrl || typeof Image === 'undefined' || typeof document === 'undefined') {
      setAccent(fallback);
      return;
    }
    const cached = accentCache.get(coverUrl);
    if (cached) { setAccent(cached); return; }
    setAccent(fallback);
    let alive = true;
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => {
      if (!alive) return;
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 12;
        canvas.height = 12;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(im, 0, 0, 12, 12);
        const data = ctx.getImageData(0, 0, 12, 12).data;
        let r = 0; let g = 0; let b = 0; let wSum = 0;
        for (let i = 0; i < data.length; i += 4) {
          const pr = data[i]!; const pg = data[i + 1]!; const pb = data[i + 2]!; const pa = data[i + 3]!;
          if (pa < 128) continue;
          const lum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
          if (lum < 22 || lum > 238) continue;
          const sat = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
          const weight = 1 + sat / 64;
          r += pr * weight; g += pg * weight; b += pb * weight; wSum += weight;
        }
        if (wSum > 0) {
          const rgb = rgbToAccent(r / wSum, g / wSum, b / wSum);
          accentCache.set(coverUrl, rgb);
          setAccent(rgb);
        }
      } catch { /* tainted cross-origin canvas: keep deterministic fallback */ }
    };
    im.src = img(coverUrl, { w: 120 });
    return () => { alive = false; };
  }, [coverUrl, seed]);
  return accent;
}

let previewState: PlayerState | null = restoreQueueSession();
let lastSessionSaveAt = 0;
let audioEl: HTMLAudioElement | null = null;
let rawAudioEl: HTMLAudioElement | null = null;
let activeDeckEl: HTMLAudioElement | null = null;
let preloadEl: HTMLAudioElement | null = null;
let preloadedNextIndex = -1;
let preloadedNextUrl = '';
let crossfadeTimer: ReturnType<typeof setInterval> | null = null;
let crossfadingFromEl: HTMLAudioElement | null = null;
let activeAnnounceCount = 0;
let previewSeq = 0;
let scrobbledFileId: string | null = null;
// The shuffled pick for the current track, so preload, crossfade and "ended" all agree on what plays next.
let shufflePick: { from: number; len: number; to: number } | null = null;
// The deck source a crossfade was last started from: one attempt per track, not one per timeupdate.
let crossfadeTriedSrc = '';
let lastPresenceAt = 0;
let lastPresenceSig = '';
let mediaSessionBound = false;
let lastMediaSessionMetaSig = '';
let lastMediaSessionPlaybackState: MediaSessionPlaybackState | '' = '';
let lastMediaSessionPosAt = 0;
let lastMediaSessionPosSec = -1;
let lastMediaSessionDurSec = -1;
const previewSubs = new Set<() => void>();
const emitPreview = () => previewSubs.forEach((s) => s());

function effectivePlayerVolume(): number {
  const base = playerPrefs.muted ? 0 : playerPrefs.volume;
  const sleepMult = computeSleepFadeMultiplier(sleepTimerState);
  const scaled = base * sleepMult;
  if (activeAnnounceCount <= 0 || scaled <= 0) return scaled;
  return Math.min(scaled, Math.max(0.05, scaled * 0.2));
}

function syncDeckVolumes() {
  const v = effectivePlayerVolume();
  if (!crossfadeTimer) {
    if (audioEl) audioEl.volume = v;
    if (rawAudioEl) rawAudioEl.volume = v;
  }
}

/** Synthesizes a pleasant two-tone bell chime via Web Audio oscillators for Connect browser announcements. */
function playWebChime(volume = 0.75): number {
  const durationMs = 1150;
  if (typeof window === 'undefined') return durationMs;
  const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return durationMs;
  try {
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const gainLevel = Math.max(0.05, Math.min(1, volume)) * 0.35;
    const scheduleTone = (freq: number, startOffset: number, decay: number) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      g.gain.setValueAtTime(0.0001, now + startOffset);
      g.gain.linearRampToValueAtTime(gainLevel, now + startOffset + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + decay);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + decay + 0.05);
    };
    scheduleTone(880, 0, 0.55); // A5
    scheduleTone(1174.66, 0.26, 0.75); // D6
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    setTimeout(() => { void ctx.close().catch(() => undefined); }, durationMs + 150);
  } catch { /* autoplay or audio context unavailable */ }
  return durationMs;
}

function reportListeningPresence(state: PlayerState | null, force = false) {
  if (typeof window === 'undefined') return;
  if (!state) {
    if (!lastPresenceSig) return;
    lastPresenceSig = '';
    lastPresenceAt = 0;
    void api('/music/listening', { json: { active: false } }).catch(() => undefined);
    return;
  }
  if (state.loading || state.error) return;
  const sig = `${state.key}|${state.playing ? 1 : 0}`;
  const now = Date.now();
  if (!force && sig === lastPresenceSig && now - lastPresenceAt < 25_000) return;
  const isNewTrackStart = sig !== lastPresenceSig && state.playing;
  lastPresenceSig = sig;
  lastPresenceAt = now;
  void api('/music/listening', {
    json: {
      active: true,
      title: state.title,
      artistName: state.artist,
      albumTitle: state.album ?? null,
      coverUrl: state.coverUrl ?? null,
      fileId: state.fileId ?? null,
      progressSec: Math.round(state.currentTimeSec),
      durationSec: state.durationSec > 0 ? Math.round(state.durationSec) : null,
      isPlaying: state.playing,
    },
  }).catch(() => undefined);
  if (isNewTrackStart && state.fileId) {
    void api('/music/scrobble/now-playing', {
      json: {
        artist: state.artist,
        title: state.title,
        album: state.album ?? null,
        durationSec: state.durationSec > 0 ? Math.round(state.durationSec) : null,
      },
    }).catch(() => undefined);
  }
}

let keysAreVideos = false;
function syncMediaSession(state: PlayerState | null) {
  if (keysAreVideos || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  if (!state) {
    lastMediaSessionMetaSig = '';
    lastMediaSessionPlaybackState = 'none';
    lastMediaSessionPosAt = 0;
    lastMediaSessionPosSec = -1;
    lastMediaSessionDurSec = -1;
    try {
      ms.metadata = null;
      ms.playbackState = 'none';
    } catch { /* unsupported browser */ }
    return;
  }
  try {
    const metaSig = `${state.title}\u0000${state.artist}\u0000${state.album ?? ''}\u0000${state.coverUrl ?? ''}`;
    if (typeof MediaMetadata !== 'undefined' && metaSig !== lastMediaSessionMetaSig) {
      lastMediaSessionMetaSig = metaSig;
      const artFor = (w: number) => state.coverUrl && typeof window !== 'undefined'
        ? new URL(img(state.coverUrl, { w }), window.location.href).href
        : null;
      const a96 = artFor(185);
      const a192 = artFor(250);
      const a512 = artFor(500);
      const artwork = [
        a96 && { src: a96, sizes: '96x96' },
        a192 && { src: a192, sizes: '192x192' },
        a512 && { src: a512, sizes: '512x512' },
      ].filter(Boolean) as MediaImage[];
      ms.metadata = new MediaMetadata({
        title: state.title,
        artist: state.artist,
        album: state.album ?? '',
        artwork,
      });
    }
    const nextPlaybackState: MediaSessionPlaybackState = state.playing ? 'playing' : 'paused';
    const playbackChanged = nextPlaybackState !== lastMediaSessionPlaybackState;
    if (playbackChanged) {
      lastMediaSessionPlaybackState = nextPlaybackState;
      ms.playbackState = nextPlaybackState;
    }
    if (typeof ms.setPositionState === 'function' && Number.isFinite(state.durationSec) && state.durationSec > 0) {
      const clampedPos = Math.max(0, Math.min(state.durationSec, state.currentTimeSec));
      const now = Date.now();
      const durChanged = Math.abs(state.durationSec - lastMediaSessionDurSec) > 0.25;
      const jumped = lastMediaSessionPosSec < 0 || Math.abs(clampedPos - lastMediaSessionPosSec) > 2;
      const pausedPosChanged = !state.playing && Math.abs(clampedPos - lastMediaSessionPosSec) > 0.05;
      if (playbackChanged || durChanged || jumped || pausedPosChanged || now - lastMediaSessionPosAt >= 1000) {
        lastMediaSessionPosAt = now;
        lastMediaSessionPosSec = clampedPos;
        lastMediaSessionDurSec = state.durationSec;
        ms.setPositionState({
          duration: state.durationSec,
          playbackRate: 1,
          position: clampedPos,
        });
      }
    }
  } catch { /* ignore mediaSession errors */ }
  if (!mediaSessionBound) {
    mediaSessionBound = true;
    const bind = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, handler); } catch { /* action unsupported */ }
    };
    bind('play', () => { if (previewState && !previewState.playing) void toggleCurrentPlayback(); });
    bind('pause', () => { if (previewState && previewState.playing) void toggleCurrentPlayback(); });
    bind('previoustrack', () => prevMusicTrack());
    bind('nexttrack', () => nextMusicTrack());
    bind('seekbackward', (d) => { if (previewState) seekMusicPlayer(previewState.currentTimeSec - (d.seekOffset ?? 10)); });
    bind('seekforward', (d) => { if (previewState) seekMusicPlayer(previewState.currentTimeSec + (d.seekOffset ?? 10)); });
    bind('seekto', (d) => { if (typeof d.seekTime === 'number') seekMusicPlayer(d.seekTime); });
    bind('stop', () => stopMusicPreview());
  }
}

function maybeScrobbleCurrent(curSec: number, durSec: number, forceEnd = false) {
  if (!previewState || !previewState.isFullTrack || !previewState.fileId) return;
  // Keyed on the file, not previewSeq (which also changes on a remote pause or a failed crossfade); a restart from the top is a new play.
  if (curSec < 2) scrobbledFileId = null;
  if (scrobbledFileId === previewState.fileId) return;
  const threshold = durSec > 0 ? Math.max(5, Math.min(30, durSec * 0.5)) : 30;
  if (!forceEnd && curSec < threshold) return;
  if (forceEnd && curSec < 5) return;
  scrobbledFileId = previewState.fileId;
  const { fileId, title, artist, album } = previewState;
  const playId = generatePlayId();
  const payload = {
    playId,
    fileId,
    listenedMs: Math.round(curSec * 1000),
    durationMs: durSec > 0 ? Math.round(durSec * 1000) : null,
    title: title && title.length <= 300 ? title : undefined,
    artistName: artist && artist.length <= 300 ? artist : undefined,
    albumTitle: album && album.length <= 300 ? album : null,
  };
  if (!isBrowserOnline()) {
    queueOfflineScrobble(payload);
    return;
  }
  void api('/music/scrobble-play', { json: payload }).catch(() => {
    queueOfflineScrobble(payload);
  });
}

const setPreview = (next: PlayerState | null) => {
  const prevKey = previewState?.key;
  const prevLen = previewState?.queue.length;
  previewState = next;
  const now = Date.now();
  if (!next || next.key !== prevKey || next.queue.length !== prevLen || now - lastSessionSaveAt > 5000) {
    lastSessionSaveAt = now;
    persistQueueSession(next);
  }
  syncMediaSession(next);
  reportListeningPresence(next);
  if (!next?.loading) {
    reportMusic(next?.isFullTrack && next.fileId && !next.isLiveRadio && !next.error && isBrowserOnline()
      ? { fileId: next.fileId, playing: next.playing, positionSec: next.currentTimeSec, durationSec: next.durationSec } : null, (why) => { pauseMusic(); toast(why); });
  }
  emitPreview();
};

/** Pauses what is playing, where it is. */
function pauseMusic() {
  if (!previewState?.playing && !previewState?.loading) return;
  previewSeq += 1;
  cancelCrossfade();
  audioEl?.pause();
  rawAudioEl?.pause();
  setPreview({ ...previewState, playing: false, loading: false });
}

/** A video is opening: the music pauses, and the keyboard's and lock screen's media keys are the video's until music plays again. */
export function yieldToVideo(): () => void {
  pauseMusic();
  keysAreVideos = true;
  return () => { keysAreVideos = false; mediaSessionBound = false; lastMediaSessionMetaSig = ''; lastMediaSessionPlaybackState = 'none'; };
}

function cancelCrossfade() {
  if (crossfadeTimer) {
    clearInterval(crossfadeTimer);
    crossfadeTimer = null;
  }
  if (crossfadingFromEl) {
    crossfadingFromEl.pause();
    crossfadingFromEl.removeAttribute('src');
    disconnectAudioDeck(crossfadingFromEl);
    crossfadingFromEl = null;
  }
}

function clearPreloadDeck() {
  preloadedNextIndex = -1;
  preloadedNextUrl = '';
  if (preloadEl) {
    preloadEl.pause();
    preloadEl.removeAttribute('src');
  }
}

function resolveNextQueueIndex(state: PlayerState, manual = false): number {
  const len = state.queue.length;
  if (len <= 0) return -1;
  if (!manual && playerPrefs.repeat === 'one') return state.queueIndex;
  if (playerPrefs.shuffle && len > 1) {
    if (shufflePick?.from === state.queueIndex && shufflePick.len === len) return shufflePick.to;
    let pick = state.queueIndex;
    for (let tries = 0; tries < 6 && pick === state.queueIndex; tries++) {
      pick = Math.floor(Math.random() * len);
    }
    shufflePick = { from: state.queueIndex, len, to: pick };
    return pick;
  }
  if (state.queueIndex + 1 < len) return state.queueIndex + 1;
  if (playerPrefs.repeat === 'all' && len > 0) return 0;
  return -1;
}

function computeClientSweetFade(
  state: PlayerState,
  nextFileId: string | null | undefined,
  dur: number,
): { triggerAtSec: number; fadeSec: number } | null {
  if (!Number.isFinite(dur) || dur <= 10) return null;
  const outro = state.audioMeta?.analysis?.outroStartSec;
  const intro = nextFileId ? audioMetaCache.get(nextFileId)?.analysis?.introEndSec : null;
  if (typeof outro === 'number' && Number.isFinite(outro) && outro > 4 && outro < dur - 0.8) {
    const tail = Math.max(1.5, Math.min(8, dur - outro));
    const lead = typeof intro === 'number' && Number.isFinite(intro) ? Math.max(0.5, Math.min(6, intro)) : 2;
    const desiredFade = Math.max(2, Math.min(8, Math.round(((tail + lead) / 2) * 10) / 10));
    const fadeSec = Math.max(1.5, Math.min(desiredFade, dur - outro));
    const triggerAtSec = Math.max(dur - 8, Math.min(dur - 1.5, dur - fadeSec));
    return { triggerAtSec, fadeSec };
  }
  return { triggerAtSec: dur - 4, fadeSec: 4 };
}

function maybePreloadNext(state: PlayerState) {
  if (typeof Audio === 'undefined' || !state.playing || crossfadeTimer) return;
  const nextIdx = resolveNextQueueIndex(state, false);
  if (nextIdx < 0 || nextIdx === state.queueIndex) return;
  const nextTrack = state.queue[nextIdx];
  if (!nextTrack?.fileId) return;
  void fetchTrackAudioMeta(nextTrack.fileId, { analyze: false });
  const nextUrl = nextTrack.offlineStreamUrl || musicStreamUrl(nextTrack.fileId);
  if (preloadedNextIndex === nextIdx && preloadedNextUrl === nextUrl) return;
  if (!preloadEl) preloadEl = new Audio();
  preloadEl.crossOrigin = 'anonymous';
  preloadEl.preload = 'auto';
  preloadEl.src = nextUrl;
  preloadEl.load();
  preloadedNextIndex = nextIdx;
  preloadedNextUrl = nextUrl;
}

let handledFailureSeq = -1;

async function diagnoseStreamFailure(track: { title: string; fileId?: string | null; offlineStreamUrl?: string | null; isFullTrack: boolean }): Promise<string | null> {
  if (!track.isFullTrack || !track.fileId || track.offlineStreamUrl) return null;
  try {
    const probeUrl = musicStreamUrl(track.fileId);
    const res = await fetch(probeUrl, { headers: { range: 'bytes=0-0' } });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (res.status === 404 && body?.error?.toLowerCase().includes('missing on disk')) {
        return `Audio file for “${track.title}” is missing on disk — check your music folder mount or remap paths in Settings.`;
      }
      if (body?.error) {
        return `Couldn’t stream “${track.title}”: ${body.error}`;
      }
    }
  } catch { /* fall through to default message */ }
  return null;
}

function attachAudioListeners(el: HTMLAudioElement) {
  el.addEventListener('loadedmetadata', () => {
    if (!previewState || activeDeckEl !== el) return;
    const dur = Number.isFinite(el.duration) ? el.duration : previewState.durationSec;
    setPreview({ ...previewState, durationSec: dur });
  });
  el.addEventListener('timeupdate', () => {
    if (!previewState || activeDeckEl !== el) return;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : previewState.durationSec;
    const cur = el.currentTime;
    const loopBack = resolveAbLoopSeek(abLoopState, cur);
    if (loopBack != null) {
      el.currentTime = loopBack;
      return;
    }
    maybeScrobbleCurrent(cur, dur, false);
    const remaining = dur > 0 ? dur - cur : Infinity;
    const preloadWindow = playerPrefs.crossfadeSec === 'sweet'
      ? 14
      : Math.max(10, playerPrefs.crossfadeSec + 4);
    if (remaining <= preloadWindow) maybePreloadNext(previewState);
    // Smooth dual-deck crossfade or Plexamp-style Sweet Fades when configured and next full track is ready.
    if (!crossfadeTimer && crossfadeTriedSrc !== el.src && previewState.playing && remaining > 0.35 && el === audioEl) {
      const nextIdx = resolveNextQueueIndex(previewState, false);
      const nextTrack = nextIdx >= 0 ? previewState.queue[nextIdx] : undefined;
      if (nextTrack?.fileId && nextIdx !== previewState.queueIndex) {
        let fadeSecToUse = 0;
        if (playerPrefs.crossfadeSec === 'sweet') {
          const sf = computeClientSweetFade(previewState, nextTrack.fileId, dur);
          if (sf && cur >= sf.triggerAtSec) fadeSecToUse = sf.fadeSec;
        } else if (playerPrefs.crossfadeSec > 0 && dur > playerPrefs.crossfadeSec + 2 && remaining <= playerPrefs.crossfadeSec) {
          fadeSecToUse = playerPrefs.crossfadeSec;
        }
        if (fadeSecToUse > 0) {
          crossfadeTriedSrc = el.src;
          void crossfadeToIndex(previewState.queue, nextIdx, fadeSecToUse, {
            lyricsOpen: previewState.lyricsOpen,
            queueOpen: previewState.queueOpen,
          });
          return;
        }
      }
    }
    setPreview({
      ...previewState,
      currentTimeSec: cur,
      durationSec: dur,
      progress: dur > 0 ? Math.min(1, cur / dur) : 0,
    });
  });
  el.addEventListener('ended', () => {
    if (!previewState || activeDeckEl !== el) return;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : previewState.durationSec;
    maybeScrobbleCurrent(el.currentTime ?? dur, dur, true);
    if (sleepTimerState.mode === 'end_of_track') {
      cancelSleepTimer(true);
      setPreview({ ...previewState, playing: false, progress: 1 });
      toast('Sleep timer finished — paused at end of track.');
      return;
    }
    if (playerPrefs.repeat === 'one') {
      el.currentTime = 0;
      void el.play().catch(() => undefined);
      setPreview({ ...previewState, currentTimeSec: 0, progress: 0, playing: true });
      return;
    }
    const nextIdx = resolveNextQueueIndex(previewState, false);
    if (nextIdx >= 0) {
      void startQueueIndex(previewState.queue, nextIdx, {
        lyricsOpen: previewState.lyricsOpen,
        queueOpen: previewState.queueOpen,
      });
    } else if (sleepTimerState.mode === 'end_of_queue') {
      cancelSleepTimer(true);
      setPreview({ ...previewState, playing: false, progress: 1 });
      toast('Sleep timer finished — paused at end of queue.');
    } else if (isAutoplayEnabled() && previewState.fileId && !previewState.isLiveRadio) {
      const finishedState = previewState;
      const finishedSeq = previewSeq;
      setPreview({ ...finishedState, playing: false, progress: 1 });
      const recentIds = finishedState.queue.map((t) => t.fileId).filter((id): id is string => Boolean(id)).slice(-60);
      void api<{ tracks: PlayableTrack[] }>('/music/autoplay/next', {
        json: { seedFileId: finishedState.fileId, recentFileIds: recentIds, limit: 8 },
      }).then((res) => {
        if (!isAutoplayEnabled() || !res.tracks?.length || !previewState) return;
        if (previewSeq !== finishedSeq || previewState.key !== finishedState.key || previewState.playing) return;
        const currentQueue = previewState.queue;
        const startAt = currentQueue.length;
        const extended = [...currentQueue, ...res.tracks];
        void startQueueIndex(extended, startAt, {
          lyricsOpen: previewState.lyricsOpen,
          queueOpen: previewState.queueOpen,
        });
        toast(`Infinite Autoplay · Queued ${res.tracks.length} related tracks`);
      }).catch(() => undefined);
    } else {
      setPreview({ ...previewState, playing: false, progress: 1 });
    }
  });
  el.addEventListener('error', () => {
    if (!previewState || activeDeckEl !== el || !el.getAttribute('src')) return;
    const seq = previewSeq;
    if (handledFailureSeq === seq) return;
    handledFailureSeq = seq;
    const failed = previewState;
    el.pause();
    el.removeAttribute('src');
    void (async () => {
      const detail = await diagnoseStreamFailure({
        title: failed.title,
        fileId: failed.fileId,
        offlineStreamUrl: failed.queue[failed.queueIndex]?.offlineStreamUrl,
        isFullTrack: failed.isFullTrack,
      });
      if (seq !== previewSeq) return;
      const errMsg = detail ?? (failed.isFullTrack ? `Couldn’t stream “${failed.title}”.` : 'Couldn’t play audio preview.');
      if (previewState && previewState.queue.length > 1) {
        setPreview({
          ...previewState,
          url: undefined,
          loading: false,
          playing: false,
          error: errMsg,
          progress: 0,
          currentTimeSec: 0,
        });
      } else {
        setPreview(null);
      }
      toast(errMsg);
    })();
  });
}

function ensureAudioEl(): HTMLAudioElement {
  if (audioEl) return audioEl;
  audioEl = new Audio();
  audioEl.volume = effectivePlayerVolume();
  attachAudioListeners(audioEl);
  return audioEl;
}

/** Separate non-Web-Audio element for cross-origin live radio & 30s previews (avoids Web Audio CORS silence). */
function ensureRawAudioEl(): HTMLAudioElement {
  if (rawAudioEl) return rawAudioEl;
  rawAudioEl = new Audio();
  rawAudioEl.volume = effectivePlayerVolume();
  attachAudioListeners(rawAudioEl);
  return rawAudioEl;
}

async function crossfadeToIndex(
  queue: PlayableTrack[],
  index: number,
  fadeSec: number,
  drawers: { lyricsOpen?: boolean; queueOpen?: boolean },
) {
  const track = queue[index];
  if (!track?.fileId || !audioEl) return;
  const outgoing = audioEl;
  const streamUrl = track.offlineStreamUrl || musicStreamUrl(track.fileId);
  const incoming = preloadedNextIndex === index && preloadedNextUrl === streamUrl && preloadEl
    ? preloadEl
    : new Audio();
  if (incoming === preloadEl) {
    preloadEl = null;
    preloadedNextIndex = -1;
    preloadedNextUrl = '';
  } else {
    incoming.crossOrigin = 'anonymous';
    incoming.src = streamUrl;
  }
  incoming.volume = 0;
  attachAudioListeners(incoming);
  connectAudioEq(incoming);

  const seq = ++previewSeq;
  try {
    await incoming.play();
  } catch {
    disconnectAudioDeck(incoming);
    return;
  }
  if (seq !== previewSeq) {
    incoming.pause();
    disconnectAudioDeck(incoming);
    return;
  }

  if (rawAudioEl && !rawAudioEl.paused) rawAudioEl.pause();
  audioEl = incoming;
  activeDeckEl = incoming;
  crossfadingFromEl = outgoing;
  const estDur = track.durationMs ? track.durationMs / 1000 : 0;
  const cachedMeta = audioMetaCache.get(track.fileId) ?? null;
  clearAbLoop();
  recordPlayHistory(track);
  incoming.playbackRate = playerPrefs.playbackRate;
  applyOutputDeviceToEl(incoming);
  setPreview({
    ...track,
    artistMbid: track.artistMbid ?? cachedMeta?.artistMbid ?? null,
    albumMbid: track.albumMbid ?? cachedMeta?.albumMbid ?? null,
    mbid: track.mbid ?? cachedMeta?.recordingMbid ?? null,
    album: track.album ?? cachedMeta?.albumTitle ?? null,
    year: track.year ?? cachedMeta?.year ?? null,
    trackNumber: track.trackNumber ?? cachedMeta?.trackNumber ?? null,
    discNumber: track.discNumber ?? cachedMeta?.discNumber ?? null,
    trackCount: track.trackCount ?? cachedMeta?.trackCount ?? null,
    ...playerPrefs,
    eq: eqConfig,
    audioMeta: cachedMeta,
    isFullTrack: true,
    url: streamUrl,
    loading: false,
    playing: true,
    error: null,
    progress: 0,
    currentTimeSec: 0,
    durationSec: Number.isFinite(incoming.duration) && incoming.duration > 0 ? incoming.duration : estDur,
    queue,
    queueIndex: index,
    lyricsOpen: previewState?.lyricsOpen ?? Boolean(drawers.lyricsOpen),
    queueOpen: previewState?.queueOpen ?? Boolean(drawers.queueOpen),
    eqOpen: previewState?.eqOpen,
    connectOpen: previewState?.connectOpen,
    stageOpen: previewState?.stageOpen,
    sheetOpen: previewState?.sheetOpen,
  });
  applyEqNodes();
  void fetchTrackAudioMeta(track.fileId, { analyze: true });

  const startedAt = Date.now();
  const fadeMs = Math.max(500, fadeSec * 1000);
  crossfadeTimer = setInterval(() => {
    const t = Math.min(1, (Date.now() - startedAt) / fadeMs);
    const v = effectivePlayerVolume();
    outgoing.volume = Math.max(0, v * (1 - t));
    incoming.volume = Math.min(v, v * t);
    if (t >= 1) {
      cancelCrossfade();
      incoming.volume = effectivePlayerVolume();
    }
  }, 80);
}

async function startQueueIndex(
  queue: PlayableTrack[],
  index: number,
  drawers: { lyricsOpen?: boolean; queueOpen?: boolean; startSec?: number } = {},
): Promise<boolean> {
  const track = queue[index];
  if (!track) return false;
  const seq = ++previewSeq;
  cancelCrossfade();
  if (audioEl) audioEl.pause();
  if (rawAudioEl) rawAudioEl.pause();
  const isFullTrack = Boolean(track.fileId || track.streamUrl || track.browserStreamUrl);
  const estDur = track.durationMs ? track.durationMs / 1000 : isFullTrack ? 0 : 30;
  const lyricsOpen = Boolean(drawers.lyricsOpen);
  const queueOpen = !lyricsOpen && Boolean(drawers.queueOpen);
  const stageOpen = Boolean(previewState?.stageOpen);
  const sheetOpen = Boolean(previewState?.sheetOpen);
  const eqOpen = Boolean(previewState?.eqOpen);
  const connectOpen = Boolean(previewState?.connectOpen);
  const cachedMeta = track.fileId ? (audioMetaCache.get(track.fileId) ?? null) : null;
  clearAbLoop();
  recordPlayHistory(track);
  syncDeckPlaybackRates();
  applyOutputDeviceToEl(audioEl);
  applyOutputDeviceToEl(rawAudioEl);
  setPreview({
    ...track,
    artistMbid: track.artistMbid ?? cachedMeta?.artistMbid ?? null,
    albumMbid: track.albumMbid ?? cachedMeta?.albumMbid ?? null,
    mbid: track.mbid ?? cachedMeta?.recordingMbid ?? null,
    album: track.album ?? cachedMeta?.albumTitle ?? null,
    year: track.year ?? cachedMeta?.year ?? null,
    trackNumber: track.trackNumber ?? cachedMeta?.trackNumber ?? null,
    discNumber: track.discNumber ?? cachedMeta?.discNumber ?? null,
    trackCount: track.trackCount ?? cachedMeta?.trackCount ?? null,
    ...playerPrefs,
    eq: eqConfig,
    audioMeta: cachedMeta,
    isFullTrack,
    loading: true,
    playing: false,
    error: null,
    progress: 0,
    currentTimeSec: 0,
    durationSec: estDur,
    queue,
    queueIndex: index,
    lyricsOpen,
    queueOpen,
    eqOpen,
    connectOpen,
    stageOpen,
    sheetOpen,
  });

  const handleFailure = (msg: string) => {
    if (audioEl) {
      audioEl.pause();
      audioEl.removeAttribute('src');
    }
    if (rawAudioEl) {
      rawAudioEl.pause();
      rawAudioEl.removeAttribute('src');
    }
    if (queue.length > 1) {
      setPreview({
        ...track,
        ...playerPrefs,
        eq: eqConfig,
        audioMeta: cachedMeta,
        isFullTrack,
        url: undefined,
        loading: false,
        playing: false,
        error: msg,
        progress: 0,
        currentTimeSec: 0,
        durationSec: estDur,
        queue,
        queueIndex: index,
        lyricsOpen: previewState?.lyricsOpen ?? lyricsOpen,
        queueOpen: previewState?.queueOpen ?? queueOpen,
        eqOpen: previewState?.eqOpen ?? eqOpen,
        connectOpen: previewState?.connectOpen ?? connectOpen,
        stageOpen: previewState?.stageOpen ?? stageOpen,
        sheetOpen: previewState?.sheetOpen ?? sheetOpen,
      });
    } else {
      setPreview(null);
    }
    toast(msg);
  };

  try {
    let streamUrl: string | null = null;
    if (track.fileId) {
      streamUrl = track.offlineStreamUrl || musicStreamUrl(track.fileId);
    } else if (track.browserStreamUrl || track.streamUrl) {
      streamUrl = track.browserStreamUrl || track.streamUrl || null;
    } else {
      const res = await api<{ previewUrl?: string | null }>(`/music/preview?artist=${encodeURIComponent(track.artist)}&title=${encodeURIComponent(track.title)}`);
      if (seq !== previewSeq) return false;
      streamUrl = res.previewUrl ?? null;
    }
    if (!streamUrl) {
      handleFailure(`No 30-second preview available for “${track.title}”.`);
      return false;
    }
    // Gapless cutover for local EQ tracks; dedicated non-Web-Audio deck for cross-origin radio/previews.
    let el: HTMLAudioElement;
    if (track.fileId) {
      if (preloadedNextIndex === index && preloadedNextUrl === streamUrl && preloadEl) {
        const prev = audioEl;
        el = preloadEl;
        preloadEl = null;
        preloadedNextIndex = -1;
        preloadedNextUrl = '';
        audioEl = el;
        if (prev && prev !== el) {
          prev.pause();
          prev.removeAttribute('src');
          disconnectAudioDeck(prev);
        }
        attachAudioListeners(el);
      } else {
        clearPreloadDeck();
        el = ensureAudioEl();
        el.crossOrigin = 'anonymous';
        el.src = streamUrl;
      }
      connectAudioEq(el);
    } else {
      clearPreloadDeck();
      el = ensureRawAudioEl();
      el.removeAttribute('crossorigin');
      el.src = streamUrl;
    }
    activeDeckEl = el;
    el.volume = effectivePlayerVolume();
    await el.play();
    if (seq !== previewSeq) {
      if (el.getAttribute('src') === streamUrl) el.pause();
      return false;
    }
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : estDur;
    let appliedSec = 0;
    if (typeof drawers.startSec === 'number' && drawers.startSec > 1) {
      appliedSec = Math.max(0, Math.min(dur > 0 ? dur : drawers.startSec, drawers.startSec));
      try { el.currentTime = appliedSec; } catch { appliedSec = 0; }
    }
    setPreview({
      ...track,
      ...playerPrefs,
      eq: eqConfig,
      audioMeta: track.fileId ? (audioMetaCache.get(track.fileId) ?? cachedMeta) : null,
      isFullTrack,
      url: streamUrl,
      loading: false,
      playing: true,
      error: null,
      progress: dur > 0 ? Math.min(1, appliedSec / dur) : 0,
      currentTimeSec: appliedSec,
      durationSec: dur,
      queue,
      queueIndex: index,
      lyricsOpen: previewState?.lyricsOpen ?? lyricsOpen,
      queueOpen: previewState?.queueOpen ?? queueOpen,
      eqOpen: previewState?.eqOpen ?? eqOpen,
      connectOpen: previewState?.connectOpen ?? connectOpen,
      stageOpen: previewState?.stageOpen ?? stageOpen,
      sheetOpen: previewState?.sheetOpen ?? sheetOpen,
    });
    if (track.fileId) {
      applyEqNodes();
      void fetchTrackAudioMeta(track.fileId, { analyze: true });
    }
    return true;
  } catch {
    if (seq !== previewSeq || handledFailureSeq === seq) return false;
    handledFailureSeq = seq;
    const detail = await diagnoseStreamFailure({
      title: track.title,
      fileId: track.fileId,
      offlineStreamUrl: track.offlineStreamUrl,
      isFullTrack,
    });
    if (seq !== previewSeq) return false;
    handleFailure(detail ?? (isFullTrack ? `Couldn’t stream “${track.title}”.` : `Couldn’t load preview for “${track.title}”.`));
    return false;
  }
}

export function stopMusicPreview() {
  previewSeq += 1;
  cancelCrossfade();
  clearPreloadDeck();
  setPreview(null);
  activeDeckEl = null;
  if (audioEl) {
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
  }
  if (rawAudioEl) {
    rawAudioEl.pause();
    rawAudioEl.removeAttribute('src');
    rawAudioEl.load();
  }
}

export function seekMusicPlayer(sec: number) {
  if (!activeDeckEl || !previewState) return;
  const dur = Number.isFinite(activeDeckEl.duration) && activeDeckEl.duration > 0 ? activeDeckEl.duration : previewState.durationSec;
  const clamped = Math.max(0, Math.min(dur || sec, sec));
  activeDeckEl.currentTime = clamped;
  lastMediaSessionPosAt = 0;
  setPreview({ ...previewState, currentTimeSec: clamped, progress: dur > 0 ? clamped / dur : 0 });
}

export function nextMusicTrack() {
  if (!previewState) return;
  const nextIdx = resolveNextQueueIndex(previewState, true);
  if (nextIdx < 0) return;
  void startQueueIndex(previewState.queue, nextIdx, {
    lyricsOpen: previewState.lyricsOpen,
    queueOpen: previewState.queueOpen,
  });
}

export function prevMusicTrack() {
  if (!previewState) return;
  if (activeDeckEl && activeDeckEl.currentTime > 3) {
    seekMusicPlayer(0);
    return;
  }
  if (previewState.queueIndex > 0) {
    void startQueueIndex(previewState.queue, previewState.queueIndex - 1, {
      lyricsOpen: previewState.lyricsOpen,
      queueOpen: previewState.queueOpen,
    });
  }
}

export function togglePlayerLyrics() {
  if (!previewState) return;
  const next = !previewState.lyricsOpen;
  setPreview({ ...previewState, lyricsOpen: next, queueOpen: next ? false : previewState.queueOpen, eqOpen: next ? false : previewState.eqOpen, connectOpen: next ? false : previewState.connectOpen });
}

export function togglePlayerQueue() {
  if (!previewState) return;
  const next = !previewState.queueOpen;
  setPreview({ ...previewState, queueOpen: next, lyricsOpen: next ? false : previewState.lyricsOpen, eqOpen: next ? false : previewState.eqOpen, connectOpen: next ? false : previewState.connectOpen });
}

export function togglePlayerEq() {
  if (!previewState) return;
  const next = !previewState.eqOpen;
  setPreview({ ...previewState, eqOpen: next, eq: eqConfig, lyricsOpen: next ? false : previewState.lyricsOpen, queueOpen: next ? false : previewState.queueOpen, connectOpen: next ? false : previewState.connectOpen });
}

export function togglePlayerConnect(force?: boolean) {
  if (!previewState) return;
  const next = typeof force === 'boolean' ? force : !previewState.connectOpen;
  setPreview({ ...previewState, connectOpen: next, lyricsOpen: next ? false : previewState.lyricsOpen, queueOpen: next ? false : previewState.queueOpen, eqOpen: next ? false : previewState.eqOpen });
}

export function togglePlayerStage(force?: boolean) {
  if (!previewState) return;
  const next = force ?? !previewState.stageOpen;
  setPreview({ ...previewState, stageOpen: next, sheetOpen: next ? false : previewState.sheetOpen });
}

export function togglePlayerSheet(force?: boolean) {
  if (!previewState) return;
  const next = force ?? !previewState.sheetOpen;
  setPreview({ ...previewState, sheetOpen: next, stageOpen: next ? false : previewState.stageOpen });
}

// ---------- Reactive Music Likes Store (Profile-Scoped, Serialized & Mutation-Versioned) ----------
type LikesSnapshot = { profileKey: string; keys: Set<string>; trackCount: number; loaded: boolean; failedAt: number | null };
let likesSnap: LikesSnapshot = { profileKey: '', keys: new Set(), trackCount: 0, loaded: false, failedAt: null };
let likesFetchInFlight: Promise<void> | null = null;
let likesProfileSeq = 0;
let likesMutationSeq = 0;
const likeWriteQueues = new Map<string, Promise<void>>();
const likesSubs = new Set<() => void>();
const emitLikes = () => likesSubs.forEach((l) => l());

function ensureLikesProfile(profileKey: string) {
  if (likesSnap.profileKey === profileKey) return;
  likesProfileSeq += 1;
  likesMutationSeq += 1;
  likesFetchInFlight = null;
  likeWriteQueues.clear();
  likesSnap = { profileKey, keys: new Set(), trackCount: 0, loaded: false, failedAt: null };
  emitLikes();
}

export function refreshMusicLikes(profileKey = likesSnap.profileKey || 'local') {
  ensureLikesProfile(profileKey);
  if (likesFetchInFlight) return likesFetchInFlight;
  const reqProfileSeq = likesProfileSeq;
  const reqMutSeq = likesMutationSeq;
  const p = api<{ keys: string[]; trackCount: number }>('/music/likes/keys')
    .then((d) => {
      if (reqProfileSeq !== likesProfileSeq) return;
      if (reqMutSeq !== likesMutationSeq) {
        // Newer optimistic mutations happened while fetching; do not clobber them.
        return;
      }
      likesSnap = { profileKey, keys: new Set(d.keys), trackCount: d.trackCount, loaded: true, failedAt: null };
      emitLikes();
    })
    .catch(() => {
      if (reqProfileSeq !== likesProfileSeq) return;
      likesSnap = { ...likesSnap, loaded: false, failedAt: Date.now() };
      emitLikes();
    })
    .finally(() => {
      if (likesFetchInFlight === p) likesFetchInFlight = null;
    });
  likesFetchInFlight = p;
  return p;
}

export function useMusicLikes() {
  const me = useMe();
  const profileKey = me?.id ?? 'local';
  const snap = useSyncExternalStore((l) => (likesSubs.add(l), () => likesSubs.delete(l)), () => likesSnap);
  useEffect(() => {
    ensureLikesProfile(profileKey);
    const shouldRetry = snap.failedAt === null || Date.now() - snap.failedAt > 10_000;
    if ((!likesSnap.loaded || likesSnap.profileKey !== profileKey) && shouldRetry && !likesFetchInFlight) {
      void refreshMusicLikes(profileKey);
    }
  }, [profileKey, snap.failedAt]);
  return snap.profileKey === profileKey ? snap : { profileKey, keys: new Set<string>(), trackCount: 0, loaded: false, failedAt: null };
}

export function trackLikeTargetId(track: { key?: string; fileId?: string | null; mbid?: string | null }): string {
  if (track.fileId) return `file:${track.fileId}`;
  if (track.mbid) return `mbid:${track.mbid}`;
  return track.key || '';
}

export function isTrackLiked(snap: LikesSnapshot, track: { key?: string; fileId?: string | null; mbid?: string | null }): boolean {
  if (track.fileId && (snap.keys.has(`track:file:${track.fileId}`) || snap.keys.has(`track:${track.fileId}`))) return true;
  const tid = trackLikeTargetId(track);
  return Boolean(tid && snap.keys.has(`track:${tid}`));
}

export async function toggleTrackLike(track: {
  key?: string;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  fileId?: string | null;
  workId?: string | null;
  mbid?: string | null;
  albumMbid?: string | null;
  artistMbid?: string | null;
  year?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  trackCount?: number | null;
  durationMs?: number | null;
}) {
  const targetId = trackLikeTargetId(track);
  if (!targetId) return;
  const reqProfileSeq = likesProfileSeq;
  const wantLiked = !isTrackLiked(likesSnap, track);
  likesMutationSeq += 1;

  const nextKeys = new Set(likesSnap.keys);
  if (!wantLiked) {
    nextKeys.delete(`track:${targetId}`);
    if (track.fileId) {
      nextKeys.delete(`track:file:${track.fileId}`);
      nextKeys.delete(`track:${track.fileId}`);
    }
    likesSnap = { ...likesSnap, keys: nextKeys, trackCount: Math.max(0, likesSnap.trackCount - 1), loaded: true, failedAt: null };
  } else {
    nextKeys.add(`track:${targetId}`);
    if (track.fileId) {
      nextKeys.add(`track:file:${track.fileId}`);
      nextKeys.add(`track:${track.fileId}`);
    }
    likesSnap = { ...likesSnap, keys: nextKeys, trackCount: likesSnap.trackCount + 1, loaded: true, failedAt: null };
  }
  emitLikes();

  // Serialize writes per targetId so rapid like/unlike clicks always reach the server in click order.
  const prev = likeWriteQueues.get(targetId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(async () => {
    if (reqProfileSeq !== likesProfileSeq) return;
    try {
      if (!wantLiked) {
        await api(`/music/likes/track/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
        if (reqProfileSeq === likesProfileSeq) toast(`Removed “${track.title}” from Liked Songs.`);
      } else {
        await api('/music/likes', {
          method: 'PUT',
          json: {
            kind: 'track',
            targetId,
            title: track.title,
            artistName: track.artist,
            albumTitle: track.album ?? null,
            coverUrl: track.coverUrl ?? null,
            fileId: track.fileId ?? null,
            workId: track.workId ?? null,
            mbid: track.mbid ?? null,
            albumMbid: track.albumMbid ?? null,
            durationMs: track.durationMs ?? null,
          },
        });
        if (reqProfileSeq === likesProfileSeq) toast(`Saved “${track.title}” to Liked Songs.`);
      }
    } catch (e) {
      if (reqProfileSeq === likesProfileSeq) {
        void refreshMusicLikes(likesSnap.profileKey || 'local');
        toast((e as Error).message);
      }
    }
  });
  const tracked = next.finally(() => {
    if (likeWriteQueues.get(targetId) === tracked) likeWriteQueues.delete(targetId);
  });
  likeWriteQueues.set(targetId, tracked);
  return tracked;
}

export function formatQualityLabel(track: {
  isFullTrack?: boolean;
  fileId?: string | null;
  audioFormat?: string | null;
  bitDepth?: number | null;
  sampleRateKhz?: number | null;
}): string {
  if (!track.fileId && track.isFullTrack === false) return '30s preview';
  const fmt = (track.audioFormat ?? '').toUpperCase();
  if (track.bitDepth && track.sampleRateKhz) {
    const codec = fmt.includes('FLAC') ? 'FLAC' : fmt.includes('ALAC') ? 'ALAC' : fmt.includes('WAV') ? 'WAV' : fmt || 'FLAC';
    return `${track.bitDepth}/${track.sampleRateKhz} ${codec}`;
  }
  if (fmt) return fmt.replace('FLAC-24BIT', '24-bit FLAC').replace('MP3-', 'MP3 ');
  return track.fileId ? 'Full track' : '30s preview';
}

export async function toggleCurrentPlayback() {
  if (!previewState) return;
  await toggleMusicPreview(
    {
      key: previewState.key,
      title: previewState.title,
      artist: previewState.artist,
      album: previewState.album,
      coverUrl: previewState.coverUrl,
      fileId: previewState.fileId,
      streamUrl: previewState.streamUrl,
      browserStreamUrl: previewState.browserStreamUrl,
      isLiveRadio: previewState.isLiveRadio,
      durationMs: previewState.durationMs,
    },
    previewState.queue,
  );
}

export async function playMusicQueue(tracks: PlayableTrack[], startIndex = 0, opts?: { startSec?: number }): Promise<boolean> {
  if (!tracks.length) return false;
  const idx = Math.max(0, Math.min(tracks.length - 1, startIndex));
  return startQueueIndex(tracks, idx, {
    lyricsOpen: previewState?.lyricsOpen,
    queueOpen: previewState?.queueOpen,
    startSec: opts?.startSec,
  });
}

/**
 * Stages a track (such as a Live Internet Radio station) into the player and opens the
 * Multi-Room Connect drawer immediately without requiring local browser decode/autoplay to succeed.
 */
export function stageTrackForCast(track: PlayableTrack) {
  previewSeq += 1;
  cancelCrossfade();
  if (audioEl && !audioEl.paused) audioEl.pause();
  if (rawAudioEl && !rawAudioEl.paused) rawAudioEl.pause();
  const isFullTrack = Boolean(track.fileId || track.streamUrl || track.browserStreamUrl);
  const estDur = track.durationMs ? track.durationMs / 1000 : isFullTrack ? 0 : 30;
  setPreview({
    ...track,
    ...playerPrefs,
    eq: eqConfig,
    audioMeta: track.fileId ? (audioMetaCache.get(track.fileId) ?? null) : null,
    isFullTrack,
    loading: false,
    playing: false,
    error: null,
    progress: 0,
    currentTimeSec: 0,
    durationSec: estDur,
    queue: [track],
    queueIndex: 0,
    lyricsOpen: false,
    queueOpen: false,
    eqOpen: false,
    connectOpen: true,
    stageOpen: previewState?.stageOpen,
    sheetOpen: previewState?.sheetOpen,
  });
}

/**
 * Synchronizes an external Jam queue update into the local player WITHOUT restarting
 * the currently playing track when it remains active (preserving position and paused state).
 */
function syncExternalMusicQueue(tracks: PlayableTrack[], index: number, playing: boolean) {
  if (!tracks.length) {
    pauseMusicPlayback();
    if (previewState) setPreview({ ...previewState, queue: [], queueIndex: 0, playing: false });
    return;
  }
  const clamped = Math.max(0, Math.min(tracks.length - 1, index));
  const target = tracks[clamped]!;
  if (previewState) {
    const sameTrack = previewState.key === target.key && (previewState.fileId ?? null) === (target.fileId ?? null);
    if (sameTrack) {
      setPreview({ ...previewState, queue: tracks, queueIndex: clamped });
      return;
    }
    if (playing) {
      void playMusicQueue(tracks, clamped);
    } else {
      pauseMusicPlayback();
      const isFullTrack = Boolean(target.fileId);
      const estDur = target.durationMs ? target.durationMs / 1000 : isFullTrack ? 0 : 30;
      setPreview({
        ...previewState,
        ...target,
        isFullTrack,
        url: undefined,
        loading: false,
        playing: false,
        progress: 0,
        currentTimeSec: 0,
        durationSec: estDur,
        queue: tracks,
        queueIndex: clamped,
      });
    }
  } else if (playing) {
    void playMusicQueue(tracks, clamped);
  }
}

/**
 * Cancels any pending preview lookup and active crossfade deck, pauses all active audio,
 * and preserves the queue's paused state so Resume can restart playback intentionally.
 */
function pauseMusicPlayback() {
  previewSeq += 1;
  cancelCrossfade();
  if (audioEl && !audioEl.paused) {
    audioEl.pause();
  }
  if (rawAudioEl && !rawAudioEl.paused) {
    rawAudioEl.pause();
  }
  if (previewState && (previewState.playing || previewState.loading)) {
    setPreview({ ...previewState, loading: false, playing: false });
  }
}

export function playNextInQueue(track: PlayableTrack) {
  if (!previewState) {
    void playMusicQueue([track], 0);
    return;
  }
  const head = previewState.queue.slice(0, previewState.queueIndex + 1);
  const tail = previewState.queue.slice(previewState.queueIndex + 1).filter((t) => t.key !== track.key);
  setPreview({ ...previewState, queue: [...head, track, ...tail] });
  toast(`Playing “${track.title}” next.`);
}

export function addToMusicQueue(track: PlayableTrack) {
  if (!previewState) {
    void playMusicQueue([track], 0);
    return;
  }
  const nextQueue = [...previewState.queue, { ...track, key: previewState.queue.some((t) => t.key === track.key) ? `${track.key}-${Date.now()}` : track.key }];
  setPreview({ ...previewState, queue: nextQueue });
  toast(`Added “${track.title}” to queue.`);
}

export function jumpToMusicQueueIndex(index: number) {
  if (!previewState || index < 0 || index >= previewState.queue.length) return;
  void startQueueIndex(previewState.queue, index, { lyricsOpen: previewState.lyricsOpen, queueOpen: previewState.queueOpen });
}

export function removeFromMusicQueue(index: number) {
  if (!previewState || index < 0 || index >= previewState.queue.length) return;
  const removed = previewState.queue[index];
  saveQueueUndo(`Removed “${removed?.title ?? 'track'}”`);
  const nextQueue = previewState.queue.filter((_, i) => i !== index);
  if (!nextQueue.length) {
    stopMusicPreview();
    return;
  }
  if (index === previewState.queueIndex) {
    const nextIdx = Math.min(index, nextQueue.length - 1);
    void startQueueIndex(nextQueue, nextIdx, { lyricsOpen: previewState.lyricsOpen, queueOpen: previewState.queueOpen });
    return;
  }
  const nextIdx = index < previewState.queueIndex ? previewState.queueIndex - 1 : previewState.queueIndex;
  setPreview({ ...previewState, queue: nextQueue, queueIndex: nextIdx });
}

export function moveInMusicQueue(from: number, to: number) {
  if (!previewState) return;
  const len = previewState.queue.length;
  if (from < 0 || from >= len || to < 0 || to >= len || from === to) return;
  const nextQueue = [...previewState.queue];
  const [item] = nextQueue.splice(from, 1);
  nextQueue.splice(to, 0, item!);
  let nextIdx = previewState.queueIndex;
  if (previewState.queueIndex === from) nextIdx = to;
  else if (from < previewState.queueIndex && to >= previewState.queueIndex) nextIdx -= 1;
  else if (from > previewState.queueIndex && to <= previewState.queueIndex) nextIdx += 1;
  setPreview({ ...previewState, queue: nextQueue, queueIndex: nextIdx });
}

export function clearUpNextQueue() {
  if (!previewState) return;
  const removed = Math.max(0, previewState.queue.length - previewState.queueIndex - 1);
  if (removed > 0) saveQueueUndo(`Cleared ${removed} up next`);
  const kept = previewState.queue.slice(0, previewState.queueIndex + 1);
  setPreview({ ...previewState, queue: kept });
}

export async function toggleMusicPreview(opts: PlayableTrack, queue?: PlayableTrack[]) {
  if (previewState?.key === opts.key) {
    if (previewState.loading) return;
    if (previewState.error || !previewState.url || !activeDeckEl?.getAttribute('src')) {
      await startQueueIndex(previewState.queue, previewState.queueIndex, {
        lyricsOpen: previewState.lyricsOpen,
        queueOpen: previewState.queueOpen,
      });
      return;
    }
    const el = activeDeckEl;
    if (el) {
      if (el.paused) {
        const seq = previewSeq;
        try {
          await el.play();
          if (seq === previewSeq && previewState?.key === opts.key && !el.paused) {
            setPreview({ ...previewState, playing: true, error: null });
          }
        } catch {
          if (seq === previewSeq && previewState?.key === opts.key) {
            setPreview({ ...previewState, playing: false, error: `Couldn’t resume “${opts.title}”.` });
            toast(`Couldn’t resume “${opts.title}”.`);
          }
        }
      } else {
        el.pause();
        setPreview({ ...previewState, playing: false });
      }
    }
    return;
  }
  const list = queue && queue.length ? queue : [opts];
  const idx = Math.max(0, list.findIndex((t) => t.key === opts.key));
  await startQueueIndex(list, idx, { lyricsOpen: previewState?.lyricsOpen, queueOpen: previewState?.queueOpen });
}

export function useMusicPreview() {
  return useSyncExternalStore((l) => (previewSubs.add(l), () => previewSubs.delete(l)), () => previewState);
}

export function PreviewButton({ trackKey, title, artist, album, coverUrl, fileId, mbid, albumMbid, artistMbid, year, durationMs, queue, label }: {
  trackKey: string;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  fileId?: string | null;
  mbid?: string | null;
  albumMbid?: string | null;
  artistMbid?: string | null;
  year?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  trackCount?: number | null;
  durationMs?: number | null;
  queue?: PlayableTrack[];
  label?: string;
}) {
  const cur = useMusicPreview();
  const active = cur?.key === trackKey;
  const playing = active && cur.playing;
  const loading = active && cur.loading;
  const isFull = Boolean(fileId);
  return (
    <button
      type="button"
      className={label ? `pill ${isFull ? 'pill-white' : 'pill-glass'} pill-lg` : `preview-btn${isFull ? ' preview-btn-full' : ''}`}
      aria-label={playing ? `Pause ${title}` : isFull ? `Play ${title}` : `Preview ${title}`}
      aria-pressed={playing}
      disabled={loading}
      onClick={(e) => {
        e.stopPropagation();
        void toggleMusicPreview({ key: trackKey, title, artist, album, coverUrl, fileId, mbid, albumMbid, artistMbid, year, durationMs }, queue);
      }}
      title={playing ? 'Pause' : isFull ? 'Play full track' : 'Play 30s preview'}
    >
      {loading ? '…' : playing ? '❚❚' : <Icon.play />}
      {label && <span>{loading ? 'Loading…' : playing ? 'Pause' : label}</span>}
    </button>
  );
}

export function PlayerLyricsDrawer({ track, currentTimeSec, isFullTrack, inline = false, hideTrack = false }: { track: PlayableTrack; currentTimeSec: number; isFullTrack: boolean; inline?: boolean; /** The caller shows the title and artist itself. */ hideTrack?: boolean }) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const qs = useMemo(() => new URLSearchParams({
    artist: track.artist,
    title: track.title,
    ...(track.album ? { album: track.album } : {}),
    ...(track.durationMs ? { duration: String(Math.round(track.durationMs / 1000)) } : {}),
    ...(track.fileId ? { fileId: track.fileId } : {}),
  }).toString(), [track.artist, track.title, track.album, track.durationMs, track.fileId]);
  const [retryToken, setRetryToken] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [savingLrc, setSavingLrc] = useState(false);
  const [offsetMs, setOffsetMs] = useState(0);
  const [offsetUnavailable, setOffsetUnavailable] = useState(false);
  const [savingOffset, setSavingOffset] = useState(false);
  const [lyricsScale, setLyricsScale] = useState<number>(() => {
    if (typeof window === 'undefined') return 1;
    try { return clampLyricsScale(window.localStorage.getItem('muse.music.lyricsScale')); } catch { return 1; }
  });
  const [quoteMode, setQuoteMode] = useState(false);
  const [quoteLines, setQuoteLines] = useState<number[]>([]);
  const [state, setState] = useState<{ trackKey: string; lyrics?: LyricsRes & { source?: string; offsetMs?: number | null; offsetUnavailable?: boolean; hasWordSync?: boolean }; error?: string }>({ trackKey: track.key });
  const reqSeqRef = useRef(0);

  const stepLyricsScale = (delta: number) => {
    setLyricsScale((prev) => {
      const next = clampLyricsScale(prev + delta);
      try { window.localStorage.setItem('muse.music.lyricsScale', String(next)); } catch { /* quota */ }
      return next;
    });
  };

  useEffect(() => {
    setEditing(false);
    setQuoteMode(false);
    setQuoteLines([]);
    setOffsetMs(0);
    setOffsetUnavailable(false);
    const reqSeq = ++reqSeqRef.current;
    setState({ trackKey: track.key });
    if (!track.artist || !track.title) return;
    let cancelled = false;
    api<LyricsRes & { source?: string; offsetMs?: number | null; offsetUnavailable?: boolean; hasWordSync?: boolean }>(`/music/lyrics?${qs}`).then(
      (d) => {
        if (!cancelled && reqSeq === reqSeqRef.current) {
          setState({ trackKey: track.key, lyrics: d });
          setOffsetUnavailable(Boolean(d.offsetUnavailable));
          const initialOffset = typeof d.offsetMs === 'number'
            ? d.offsetMs
            : d.offsetUnavailable
              ? 0
              : parseLrcOffsetMs(d.syncedLyrics);
          setOffsetMs(initialOffset);
        }
      },
      (e: Error) => {
        if (!cancelled && reqSeq === reqSeqRef.current) setState({ trackKey: track.key, error: e.message });
      },
    );
    return () => { cancelled = true; };
  }, [track.key, track.artist, track.title, qs, retryToken]);

  const lyrics = state.trackKey === track.key ? state.lyrics : undefined;
  const error = state.trackKey === track.key ? state.error : undefined;
  const reload = () => setRetryToken((n) => n + 1);

  const nudgeOffset = async (deltaOrZero: number | 'reset') => {
    const next = deltaOrZero === 'reset' ? 0 : Math.max(-15_000, Math.min(15_000, offsetMs + deltaOrZero));
    setOffsetMs(next);
    setOffsetUnavailable(false);
    if (!track.fileId) return;
    setSavingOffset(true);
    try {
      await api<{ fileId: string; offsetMs: number }>(`/music/lyrics/offset/${encodeURIComponent(track.fileId)}`, {
        method: 'PUT',
        json: { offsetMs: next },
      });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingOffset(false);
    }
  };

  const openEditor = () => {
    setDraft(lyrics?.syncedLyrics || lyrics?.plainLyrics || '');
    setEditing((v) => !v);
  };

  const saveLocalLrc = async () => {
    if (!track.fileId || !draft.trim()) return;
    setSavingLrc(true);
    try {
      const r = await api<{ ok: boolean; isSynced: boolean }>(`/music/lyrics/local/${encodeURIComponent(track.fileId)}`, {
        method: 'PUT',
        json: { text: draft },
      });
      toast(r.isSynced ? 'Saved synced .lrc sidecar beside audio file.' : 'Saved lyrics sidecar beside audio file.');
      setEditing(false);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingLrc(false);
    }
  };

  const downloadLrc = () => {
    const body = lyrics?.syncedLyrics || lyrics?.plainLyrics;
    if (!body) return;
    const blob = new Blob([`${body}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${track.artist} - ${track.title}.lrc`.replace(/[/\\:*?"<>|]/g, '_');
    a.click();
    URL.revokeObjectURL(url);
  };

  const onUploadFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setDraft(text);
  };

  const parsed = useMemo(() => parseLrc(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);
  const hasWordSync = useMemo(() => parsed.some((l) => Boolean(l.words?.length)), [parsed]);
  const effectiveTimeSec = currentTimeSec + offsetMs / 1000;
  // Use exact line boundaries for word-synced ELRC so final words are not cut short by early line lookahead.
  const activeIdx = useMemo(() => {
    if (!isFullTrack || !parsed.length) return -1;
    const lookahead = hasWordSync ? 0 : 0.25;
    let idx = -1;
    for (let i = 0; i < parsed.length; i++) {
      if (parsed[i]!.timeSec <= effectiveTimeSec + lookahead) idx = i;
      else break;
    }
    return idx;
  }, [isFullTrack, parsed, effectiveTimeSec, hasWordSync]);
  const activeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (isFullTrack && activeIdx >= 0) activeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [isFullTrack, activeIdx, track.key]);

  return (
    <div className={inline ? 'studio-inline-panel' : 'lyrics-drawer'} role="region" aria-label={`Lyrics for ${track.title}`}>
      <div className="lyrics-drawer-head">
        <div>
          {!hideTrack && <strong>{track.title}</strong>}
          <small className="muted">
            {[
              !hideTrack && `${' '}· ${track.artist}`,
              hasWordSync ? 'Word-synced ELRC' : parsed.length > 0 ? 'Synced lyrics' : '',
              lyrics?.source === 'local' ? 'Local .lrc' : '',
              offsetUnavailable ? 'Sync offset unavailable' : '',
            ].filter(Boolean).join(' · ')}
          </small>
        </div>
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          {parsed.length > 0 && isFullTrack && !editing && (
            <span className="lyrics-offset-group" aria-label="Lyric timing offset">
              <button
                type="button"
                className="lyrics-offset-btn"
                title="Delay lyrics 250ms"
                disabled={savingOffset}
                onClick={() => void nudgeOffset(-250)}
              >
                −.25s
              </button>
              <button
                type="button"
                className="lyrics-offset-val"
                title={offsetMs === 0 ? 'Lyric timing offset: 0.00s' : 'Click to set lyric timing offset to 0.00s'}
                disabled={savingOffset || offsetMs === 0}
                onClick={() => void nudgeOffset('reset')}
              >
                {offsetMs === 0 ? '0.00s' : `${offsetMs > 0 ? '+' : ''}${(offsetMs / 1000).toFixed(2)}s`}
              </button>
              <button
                type="button"
                className="lyrics-offset-btn"
                title="Advance lyrics 250ms"
                disabled={savingOffset}
                onClick={() => void nudgeOffset(250)}
              >
                +.25s
              </button>
            </span>
          )}
          {(lyrics?.syncedLyrics || lyrics?.plainLyrics) && (
            <>
              <span className="lyrics-offset-ctl" role="group" aria-label="Lyrics font size">
                <button type="button" className="link-btn" title="Smaller lyrics" onClick={() => stepLyricsScale(-0.1)}>A−</button>
                <button type="button" className="link-btn" title="Larger lyrics" onClick={() => stepLyricsScale(0.1)}>A+</button>
              </span>
              <button
                type="button"
                className="link-btn"
                title="Copy lyrics to clipboard"
                onClick={() => {
                  const text = parsed.length > 0
                    ? parsed.map((l) => l.text).join('\n')
                    : (lyrics?.plainLyrics || lyrics?.syncedLyrics || '');
                  if (!text.trim()) return;
                  void navigator.clipboard?.writeText(text).then(
                    () => toast('Lyrics copied to clipboard.'),
                    () => toast('Could not access clipboard.'),
                  );
                }}
              >
                Copy
              </button>
              {parsed.length > 0 && (
                <button
                  type="button"
                  className="link-btn"
                  aria-pressed={quoteMode}
                  title="Select 1–4 lines to export a styled lyric quote card"
                  onClick={() => {
                    setQuoteMode((v) => !v);
                    setQuoteLines([]);
                  }}
                >
                  {quoteMode ? 'Done quote' : 'Quote card'}
                </button>
              )}
              <button type="button" className="link-btn" onClick={downloadLrc}>Export .lrc</button>
            </>
          )}
          {admin && track.fileId && (
            <button type="button" className="link-btn" onClick={openEditor}>{editing ? 'Cancel edit' : 'Edit .lrc'}</button>
          )}
          {!inline && <button type="button" className="link-btn" onClick={togglePlayerLyrics}>Hide</button>}
        </div>
      </div>
      {editing && track.fileId ? (
        <div className="lyrics-editor">
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <small className="muted">Paste plain text, synced <code>[mm:ss.xx]</code> LRC, or word-synced <code>&lt;mm:ss.xx&gt;</code> ELRC:</small>
            <label className="link-btn" style={{ cursor: 'pointer' }}>
              Load .lrc file
              <input type="file" accept=".lrc,.txt" style={{ display: 'none' }} onChange={(e) => void onUploadFile(e.target.files?.[0])} />
            </label>
          </div>
          <textarea
            rows={8}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="[00:12.40] <00:12.40>First <00:12.90>line <00:13.30>of lyrics..."
          />
          <div className="toolbar" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
            <button type="button" className="pill pill-white pill-sm" disabled={savingLrc || !draft.trim()} onClick={() => void saveLocalLrc()}>
              {savingLrc ? 'Saving…' : 'Save .lrc sidecar'}
            </button>
          </div>
        </div>
      ) : error ? (
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <span className="s-problem">{error}</span>
          <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
        </div>
      ) : !lyrics ? (
        <p className="muted" style={{ margin: '0.5rem 0' }}>Loading lyrics…</p>
      ) : lyrics.instrumental ? (
        <p className="muted" style={{ margin: '0.5rem 0' }}>Instrumental track.</p>
      ) : parsed.length > 0 ? (
        <div className="karaoke-list" style={{ ['--lyrics-scale' as string]: String(lyricsScale) }}>
          {quoteMode && (
            <div className="lyrics-quote-bar">
              <small className="muted">
                {quoteLines.length === 0 ? 'Click 1–4 lines to build a lyric card' : `${quoteLines.length} ${quoteLines.length === 1 ? 'line' : 'lines'} selected`}
              </small>
              <div className="toolbar" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="pill pill-glass pill-sm"
                  disabled={quoteLines.length === 0}
                  onClick={() => {
                    const selected = [...quoteLines].sort((a, b) => a - b).map((idx) => parsed[idx]?.text ?? '').filter(Boolean);
                    const formatted = formatLyricQuoteText(selected, track.title, track.artist);
                    if (!formatted) return;
                    void navigator.clipboard?.writeText(formatted).then(
                      () => toast('Lyric quote copied.'),
                      () => toast('Could not access clipboard.'),
                    );
                  }}
                >
                  Copy quote
                </button>
                <button
                  type="button"
                  className="pill pill-white pill-sm"
                  disabled={quoteLines.length === 0}
                  onClick={() => {
                    const selected = [...quoteLines].sort((a, b) => a - b).map((idx) => parsed[idx]?.text ?? '').filter(Boolean);
                    if (!selected.length) return;
                    const canvas = document.createElement('canvas');
                    canvas.width = 1080;
                    canvas.height = 1080;
                    const ctx = canvas.getContext('2d');
                    if (!ctx) return;
                    const grad = ctx.createLinearGradient(0, 0, 1080, 1080);
                    grad.addColorStop(0, '#131320');
                    grad.addColorStop(1, '#251a3d');
                    ctx.fillStyle = grad;
                    ctx.fillRect(0, 0, 1080, 1080);
                    ctx.fillStyle = 'rgba(255,255,255,0.06)';
                    ctx.beginPath();
                    ctx.roundRect(72, 72, 936, 936, 44);
                    ctx.fill();
                    ctx.fillStyle = '#ffffff';
                    ctx.font = '700 54px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    let y = 260;
                    for (const line of selected) {
                      const words = line.split(/\s+/);
                      let curLine = '';
                      for (const w of words) {
                        const test = curLine ? `${curLine} ${w}` : w;
                        if (ctx.measureText(test).width > 820 && curLine) {
                          ctx.fillText(curLine, 130, y);
                          y += 72;
                          curLine = w;
                        } else {
                          curLine = test;
                        }
                      }
                      if (curLine) {
                        ctx.fillText(curLine, 130, y);
                        y += 88;
                      }
                    }
                    ctx.fillStyle = 'rgba(255,255,255,0.88)';
                    ctx.font = '600 34px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillText(track.title, 130, 880);
                    ctx.fillStyle = 'rgba(255,255,255,0.62)';
                    ctx.font = '500 28px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
                    ctx.fillText(`${track.artist}${track.album ? ` · ${track.album}` : ''}`, 130, 926);
                    const a = document.createElement('a');
                    a.href = canvas.toDataURL('image/png');
                    a.download = `${track.artist} - ${track.title} (quote).png`.replace(/[\\/:*?"<>|]+/g, '_');
                    a.click();
                    toast('Saved lyric quote card PNG.');
                  }}
                >
                  Save PNG
                </button>
              </div>
            </div>
          )}
          {!isFullTrack && <p className="muted" style={{ fontSize: 12, margin: '0 0 0.5rem' }}>Playing 30s preview — own the track for full-song karaoke sync.</p>}
          {parsed.map((line, i) => {
            const isActiveLine = i === activeIdx;
            const isPastLine = activeIdx >= 0 && i < activeIdx;
            const lineHasWords = Boolean(line.words && line.words.length > 0);
            const isSelectedQuote = quoteMode && quoteLines.includes(i);
            return (
              <button
                key={`${line.timeSec}-${i}`}
                ref={isActiveLine ? activeRef : undefined}
                type="button"
                className={`karaoke-line${lineHasWords ? ' has-words' : ''}${isActiveLine ? ' active' : isPastLine ? ' past' : ''}${isSelectedQuote ? ' is-quote-selected' : ''}`}
                onClick={() => {
                  if (quoteMode) {
                    setQuoteLines((prev) => (
                      prev.includes(i)
                        ? prev.filter((x) => x !== i)
                        : prev.length >= 4
                          ? prev
                          : [...prev, i]
                    ));
                    return;
                  }
                  if (isFullTrack) seekMusicPlayer(Math.max(0, line.timeSec - offsetMs / 1000));
                }}
                title={quoteMode ? 'Select line for quote card' : isFullTrack ? `Jump to ${fmtClock(line.timeSec)}` : undefined}
              >
                {lineHasWords ? (
                  <span className="karaoke-words">
                    {line.words!.map((w, wi) => {
                      const wordActive = isActiveLine && effectiveTimeSec >= w.timeSec && (w.endSec == null || effectiveTimeSec < w.endSec);
                      const wordPast = isPastLine || (isActiveLine && w.endSec != null && effectiveTimeSec >= w.endSec);
                      return (
                        <span
                          key={`${w.timeSec}-${wi}`}
                          className={`karaoke-word${wordActive ? ' is-active' : wordPast ? ' is-past' : ''}`}
                        >
                          {w.text}
                        </span>
                      );
                    })}
                  </span>
                ) : (
                  line.text
                )}
              </button>
            );
          })}
        </div>
      ) : lyrics.plainLyrics ? (
        <pre className="lyrics-box" style={{ maxHeight: 240 }}>{lyrics.plainLyrics}</pre>
      ) : (
        <p className="muted" style={{ margin: '0.5rem 0' }}>No lyrics found on LRCLIB for this track.</p>
      )}
    </div>
  );
}

const AUTOPLAY_KEY = 'muse.player.autoplay';
let autoplayEnabled: boolean = typeof window === 'undefined' ? true : window.localStorage.getItem(AUTOPLAY_KEY) !== '0';
const autoplayListeners = new Set<() => void>();
export function isAutoplayEnabled(): boolean { return autoplayEnabled; }
export function setAutoplayEnabled(next: boolean): void {
  autoplayEnabled = next;
  if (typeof window !== 'undefined') {
    try { window.localStorage.setItem(AUTOPLAY_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  }
  autoplayListeners.forEach((fn) => fn());
}
function useAutoplayEnabled(): boolean {
  return useSyncExternalStore(
    (cb) => { autoplayListeners.add(cb); return () => autoplayListeners.delete(cb); },
    () => autoplayEnabled,
    () => true,
  );
}

export function PlayerQueueDrawer({ queue, currentIndex, inline = false }: { queue: PlayableTrack[]; currentIndex: number; inline?: boolean }) {
  const autoplay = useAutoplayEnabled();
  const history = usePlayHistory();
  const undoSnap = useQueueUndo();
  const goTo = useTrackNavigator();
  const [view, setView] = useState<'upnext' | 'history'>('upnext');
  const [filterText, setFilterText] = useState('');
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const visibleIndices = useMemo(() => filterQueueIndices(queue, filterText), [queue, filterText]);
  const upNextCount = Math.max(0, queue.length - currentIndex - 1);
  const [savingPl, setSavingPl] = useState(false);
  const playlistableTracks = queue.filter((t) => !t.isLiveRadio && (Boolean(t.fileId) || !t.streamUrl));
  const skippedRadioCount = queue.length - playlistableTracks.length;
  const saveQueueAsPlaylist = async () => {
    if (!playlistableTracks.length) {
      toast('Live radio stations are saved under Live Radio, not playlists.');
      return;
    }
    const title = window.prompt('Save queue as playlist:', `${playlistableTracks[0]?.artist ?? 'Muse'} Queue`);
    if (!title?.trim()) return;
    setSavingPl(true);
    try {
      await api('/music/playlists', {
        json: {
          title: title.trim(),
          collaborative: true,
          isShared: true,
          tracks: playlistableTracks.map((t) => ({
            fileId: t.fileId ?? null,
            title: t.title,
            artistName: t.artist,
            albumTitle: t.album ?? null,
            coverUrl: t.coverUrl ?? null,
            durationMs: t.durationMs ?? null,
          })),
        },
      });
      toast(
        skippedRadioCount > 0
          ? `Saved ${playlistableTracks.length} tracks as “${title.trim()}” (skipped ${skippedRadioCount} live radio ${skippedRadioCount === 1 ? 'station' : 'stations'}).`
          : `Saved ${playlistableTracks.length} tracks as “${title.trim()}”.`,
      );
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingPl(false);
    }
  };
  return (
    <div className={inline ? 'studio-inline-panel' : 'lyrics-drawer queue-drawer'} role="region" aria-label="Play queue">
      <div className="lyrics-drawer-head">
        <div className="toolbar" style={{ gap: 8 }}>
          <div className="studio-seg" role="tablist" aria-label="Queue view">
            <button type="button" role="tab" aria-selected={view === 'upnext'} onClick={() => setView('upnext')}>
              Up Next ({queue.length})
            </button>
            <button type="button" role="tab" aria-selected={view === 'history'} onClick={() => setView('history')}>
              History{history.length > 0 ? ` (${history.length})` : ''}
            </button>
          </div>
        </div>
        <div className="toolbar" style={{ gap: 10 }}>
          {view === 'upnext' ? (
            <>
              <button
                type="button"
                className="link-btn"
                aria-pressed={autoplay}
                title="Automatically queue sonically similar tracks when this queue finishes"
                onClick={() => {
                  setAutoplayEnabled(!autoplay);
                  toast(!autoplay ? 'Infinite Autoplay enabled' : 'Infinite Autoplay paused');
                }}
              >
                {autoplay ? '∞ Autoplay: On' : '∞ Autoplay: Off'}
              </button>
              {queue.length > 0 && (
                <button
                  type="button"
                  className="link-btn"
                  disabled={savingPl || playlistableTracks.length === 0}
                  title={playlistableTracks.length === 0 ? 'Live radio stations are saved under Live Radio, not playlists' : undefined}
                  onClick={() => void saveQueueAsPlaylist()}
                >
                  {savingPl ? 'Saving…' : 'Save as playlist'}
                </button>
              )}
              {queue.length > 1 && (
                <button type="button" className="link-btn" onClick={dedupeMusicQueue}>Dedupe</button>
              )}
              {upNextCount > 0 && (
                <button type="button" className="link-btn" onClick={clearUpNextQueue}>Clear up next</button>
              )}
            </>
          ) : (
            history.length > 0 && (
              <button type="button" className="link-btn" onClick={clearPlayHistory}>Clear history</button>
            )
          )}
          {!inline && <button type="button" className="link-btn" onClick={togglePlayerQueue}>Hide</button>}
        </div>
      </div>
      {undoSnap && view === 'upnext' && (
        <div className="queue-undo-bar">
          <small className="muted">{undoSnap.label}</small>
          <button type="button" className="link-btn" onClick={undoQueueChange}>Undo</button>
        </div>
      )}
      {view === 'upnext' && queue.length > 3 && (
        <div className="queue-filter-bar">
          <input
            type="search"
            className="queue-filter-input"
            aria-label="Filter queue"
            placeholder="Filter queue by track, artist, or album…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>
      )}
      {view === 'upnext' ? (
        <ol className="queue-list">
          {visibleIndices.map((i) => {
            const t = queue[i]!;
            const active = i === currentIndex;
            const isDragging = dragIdx === i;
            const isDragOver = dragOverIdx === i && dragIdx !== null && dragIdx !== i;
            return (
              <li
                key={`${t.key}-${i}`}
                className={`queue-item${active ? ' active' : ''}${isDragging ? ' is-dragging' : ''}${isDragOver ? ' is-drag-over' : ''}`}
                draggable={queue.length > 1 && !filterText.trim()}
                onDragStart={(e) => {
                  setDragIdx(i);
                  e.dataTransfer.effectAllowed = 'move';
                  try { e.dataTransfer.setData('text/plain', String(i)); } catch { /* ignore */ }
                }}
                onDragOver={(e) => {
                  if (dragIdx === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverIdx !== i) setDragOverIdx(i);
                }}
                onDragLeave={() => {
                  if (dragOverIdx === i) setDragOverIdx(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const from = dragIdx;
                  setDragIdx(null);
                  setDragOverIdx(null);
                  if (from !== null && from !== i) moveInMusicQueue(from, i);
                }}
                onDragEnd={() => {
                  setDragIdx(null);
                  setDragOverIdx(null);
                }}
              >
                {queue.length > 1 && (
                  <span className="queue-drag-handle" aria-hidden="true" title="Drag to reorder">⋮⋮</span>
                )}
                <button
                  type="button"
                  className="queue-item-play"
                  onClick={() => jumpToMusicQueueIndex(i)}
                  title={active ? 'Now playing' : `Play ${t.title}`}
                  aria-label={active ? `Now playing ${t.title}` : `Play ${t.title}`}
                >
                  <span className="queue-idx">{active ? '▶' : i + 1}</span>
                  {t.coverUrl ? (
                    <img className="queue-thumb" src={img(t.coverUrl, { w: 80 })} alt="" loading="lazy" />
                  ) : (
                    <span className="queue-thumb preview-art-ph" aria-hidden="true">{t.isLiveRadio ? '📻' : '♪'}</span>
                  )}
                </button>
                <span className="queue-text">
                  <button
                    type="button"
                    className="queue-title-btn"
                    onClick={() => jumpToMusicQueueIndex(i)}
                    title={active ? 'Now playing' : `Play ${t.title}`}
                  >
                    <strong>{t.title}</strong>
                  </button>
                  <small className="muted queue-sub">
                    {t.isLiveRadio ? (
                      t.artist
                    ) : (
                      <>
                        <ArtistCreditsLinks track={t} />
                        {t.album && (
                          <>
                            {' · '}
                            <button type="button" className="player-meta-link" onClick={() => void goTo(t, 'album')}>
                              {t.album}
                            </button>
                          </>
                        )}
                        {t.fileId ? '' : ' · 30s'}
                      </>
                    )}
                  </small>
                </span>
                <span className="queue-item-actions">
                  <PlayerTrackMenu track={t} placement="up" compact showQueueActions />
                  <button type="button" className="queue-icon-btn" aria-label={`Move ${t.title} up`} disabled={i === 0} onClick={() => moveInMusicQueue(i, i - 1)}>↑</button>
                  <button type="button" className="queue-icon-btn" aria-label={`Move ${t.title} down`} disabled={i === queue.length - 1} onClick={() => moveInMusicQueue(i, i + 1)}>↓</button>
                  <button type="button" className="queue-icon-btn" aria-label={`Remove ${t.title} from queue`} onClick={() => removeFromMusicQueue(i)}>×</button>
                </span>
              </li>
            );
          })}
        </ol>
      ) : history.length === 0 ? (
        <p className="muted" style={{ padding: '16px 8px', fontSize: 13 }}>
          No recently played tracks yet. Tracks you play appear here so you can jump back or re-queue them anytime.
        </p>
      ) : (
        <ol className="queue-list">
          {history.map((h, i) => (
            <li key={`${h.key}-${h.playedAt}-${i}`} className="queue-item">
              <button
                type="button"
                className="queue-item-play"
                onClick={() => void playMusicQueue([h], 0)}
                title={`Play ${h.title}`}
                aria-label={`Play ${h.title}`}
              >
                {h.coverUrl ? (
                  <img className="queue-thumb" src={img(h.coverUrl, { w: 80 })} alt="" loading="lazy" />
                ) : (
                  <span className="queue-thumb preview-art-ph" aria-hidden="true">{h.isLiveRadio ? '📻' : '♪'}</span>
                )}
              </button>
              <span className="queue-text">
                <button
                  type="button"
                  className="queue-title-btn"
                  onClick={() => void playMusicQueue([h], 0)}
                  title={`Play ${h.title}`}
                >
                  <strong>{h.title}</strong>
                </button>
                <small className="muted queue-sub">
                  {h.isLiveRadio ? (
                    h.artist
                  ) : (
                    <>
                      <ArtistCreditsLinks track={h} />
                      {h.album && (
                        <>
                          {' · '}
                          <button type="button" className="player-meta-link" onClick={() => void goTo(h, 'album')}>
                            {h.album}
                          </button>
                        </>
                      )}
                    </>
                  )}
                </small>
              </span>
              <span className="queue-item-actions">
                <button type="button" className="queue-icon-btn" title="Play next" aria-label={`Play ${h.title} next`} onClick={() => playNextInQueue(h)}>
                  +1
                </button>
                <PlayerTrackMenu track={h} placement="up" compact showQueueActions />
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function buildFallbackWaveform(seed: string, count = 120): number[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    const norm = ((h >>> 0) % 1000) / 1000;
    const env = Math.sin((i / (count - 1)) * Math.PI);
    const wave = 0.25 + 0.55 * env * (0.45 + 0.55 * norm);
    out.push(Math.max(24, Math.min(230, Math.round(wave * 255))));
  }
  return out;
}

export function WaveformScrubber({
  peaks,
  seed,
  currentTimeSec,
  durationSec,
  introEndSec,
  outroStartSec,
  showFadeCues,
  abLoop,
  onSetLoopA,
  onSetLoopB,
  accentRgb,
  disabled,
  height = 28,
  onSeek,
}: {
  peaks?: number[] | null;
  seed: string;
  currentTimeSec: number;
  durationSec: number;
  introEndSec?: number | null;
  outroStartSec?: number | null;
  showFadeCues?: boolean;
  abLoop?: AbLoopState;
  onSetLoopA?: (sec: number) => void;
  onSetLoopB?: (sec: number) => void;
  accentRgb: string;
  disabled?: boolean;
  height?: number;
  onSeek: (sec: number) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [width, setWidth] = useState(260);
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);
  const draggingRef = useRef<false | 'seek' | 'a' | 'b'>(false);

  const hasMeasuredPeaks = Boolean(peaks && peaks.length >= 16);
  const bars = useMemo(
    () => (hasMeasuredPeaks ? peaks! : buildFallbackWaveform(seed, 120)),
    [hasMeasuredPeaks, peaks, seed],
  );

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const next = Math.max(80, Math.floor(el.clientWidth));
      setWidth((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const progress = safeDur > 0 ? Math.max(0, Math.min(1, currentTimeSec / safeDur)) : 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const barPitch = 3;
    const barW = 2;
    const count = Math.max(24, Math.min(bars.length, Math.floor(width / barPitch)));
    const actualPitch = width / count;
    const midY = height / 2;
    const maxAmp = Math.max(4, height - 4);

    for (let i = 0; i < count; i++) {
      const srcIdx = Math.min(bars.length - 1, Math.floor((i / count) * bars.length));
      const val = (bars[srcIdx] ?? 32) / 255;
      const barH = Math.max(3, Math.round(val * maxAmp));
      const x = i * actualPitch;
      const frac = (i + 0.5) / count;
      if (frac <= progress) {
        ctx.fillStyle = hasMeasuredPeaks ? `rgb(${accentRgb})` : `rgb(${accentRgb} / 0.85)`;
      } else if (hoverFrac != null && frac <= hoverFrac) {
        ctx.fillStyle = `rgb(${accentRgb} / 0.45)`;
      } else {
        ctx.fillStyle = hasMeasuredPeaks ? 'rgba(255, 255, 255, 0.24)' : 'rgba(255, 255, 255, 0.14)';
      }
      const y = midY - barH / 2;
      const bw = Math.min(barW, Math.max(1.2, actualPitch - 0.8));
      if (typeof ctx.roundRect === 'function') {
        ctx.beginPath();
        ctx.roundRect(x, y, bw, barH, 1);
        ctx.fill();
      } else {
        ctx.fillRect(x, y, bw, barH);
      }
    }

    if (showFadeCues && safeDur > 0) {
      ctx.fillStyle = 'rgba(34, 211, 238, 0.82)';
      if (typeof introEndSec === 'number' && introEndSec > 0.5 && introEndSec < safeDur * 0.4) {
        const ix = Math.round((introEndSec / safeDur) * width);
        ctx.fillRect(ix, 1, 1.5, height - 2);
      }
      if (typeof outroStartSec === 'number' && outroStartSec > safeDur * 0.5 && outroStartSec < safeDur - 0.5) {
        const ox = Math.round((outroStartSec / safeDur) * width);
        ctx.fillRect(ox, 1, 1.5, height - 2);
      }
    }

    if (abLoop && safeDur > 0 && abLoop.aSec != null) {
      const ax = Math.max(0, Math.min(width, (abLoop.aSec / safeDur) * width));
      if (abLoop.bSec != null && abLoop.bSec > abLoop.aSec) {
        const bx = Math.max(ax, Math.min(width, (abLoop.bSec / safeDur) * width));
        ctx.fillStyle = `rgb(${accentRgb} / 0.22)`;
        ctx.fillRect(ax, 0, Math.max(2, bx - ax), height);
        ctx.fillStyle = `rgb(${accentRgb} / 0.95)`;
        ctx.fillRect(bx - 1, 0, 2, height);
      }
      ctx.fillStyle = `rgb(${accentRgb} / 0.95)`;
      ctx.fillRect(ax, 0, 2, height);
    }

    if (safeDur > 0) {
      const px = Math.max(0, Math.min(width - 1.5, progress * width));
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.fillRect(px, 0, 1.5, height);
    }
  }, [bars, hasMeasuredPeaks, width, height, progress, hoverFrac, accentRgb, showFadeCues, introEndSec, outroStartSec, abLoop, safeDur]);

  const fracFromClientX = (clientX: number): number => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const commitSeek = (frac: number) => {
    if (disabled || safeDur <= 0) return;
    onSeek(frac * safeDur);
  };

  return (
    <div
      ref={wrapRef}
      className={`waveform-scrubber${disabled ? ' is-disabled' : ''}${hasMeasuredPeaks ? ' is-measured' : ''}`}
      style={{ height }}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label="Seek track position"
      aria-valuemin={0}
      aria-valuemax={Math.max(1, Math.round(safeDur))}
      aria-valuenow={Math.round(Math.min(currentTimeSec, safeDur || currentTimeSec))}
      aria-valuetext={`${fmtClock(currentTimeSec)} of ${fmtClock(safeDur)}`}
      aria-disabled={disabled || undefined}
      onPointerDown={(e) => {
        if (disabled || safeDur <= 0) return;
        draggingRef.current = 'seek';
        e.currentTarget.setPointerCapture(e.pointerId);
        const f = fracFromClientX(e.clientX);
        setHoverFrac(f);
        commitSeek(f);
      }}
      onPointerMove={(e) => {
        if (disabled || safeDur <= 0) return;
        const f = fracFromClientX(e.clientX);
        setHoverFrac(f);
        if (draggingRef.current === 'seek') commitSeek(f);
        else if (draggingRef.current === 'a') onSetLoopA?.(f * safeDur);
        else if (draggingRef.current === 'b') onSetLoopB?.(f * safeDur);
      }}
      onPointerUp={(e) => {
        if (draggingRef.current) {
          draggingRef.current = false;
          try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        }
      }}
      onPointerLeave={() => {
        if (!draggingRef.current) setHoverFrac(null);
      }}
      onKeyDown={(e) => {
        if (disabled || safeDur <= 0) return;
        if (e.key === 'ArrowLeft') { e.preventDefault(); onSeek(Math.max(0, currentTimeSec - 5)); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); onSeek(Math.min(safeDur, currentTimeSec + 5)); }
        else if (e.key === 'PageDown') { e.preventDefault(); onSeek(Math.max(0, currentTimeSec - 15)); }
        else if (e.key === 'PageUp') { e.preventDefault(); onSeek(Math.min(safeDur, currentTimeSec + 15)); }
        else if (e.key === 'Home') { e.preventDefault(); onSeek(0); }
        else if (e.key === 'End') { e.preventDefault(); onSeek(safeDur); }
      }}
    >
      <canvas ref={canvasRef} className="waveform-canvas" style={{ width: '100%', height }} aria-hidden="true" />
      {abLoop && safeDur > 0 && abLoop.aSec != null && (
        <span
          className="waveform-ab-pin"
          style={{ left: `${Math.max(0, Math.min(100, (abLoop.aSec / safeDur) * 100))}%` }}
          title={`Loop A: ${fmtClock(abLoop.aSec)} (drag to adjust)`}
          onPointerDown={(e) => {
            if (disabled || !onSetLoopA) return;
            e.stopPropagation();
            draggingRef.current = 'a';
            wrapRef.current?.setPointerCapture?.(e.pointerId);
          }}
        >
          A
        </span>
      )}
      {abLoop && safeDur > 0 && abLoop.bSec != null && (
        <span
          className="waveform-ab-pin"
          style={{ left: `${Math.max(0, Math.min(100, (abLoop.bSec / safeDur) * 100))}%` }}
          title={`Loop B: ${fmtClock(abLoop.bSec)} (drag to adjust)`}
          onPointerDown={(e) => {
            if (disabled || !onSetLoopB) return;
            e.stopPropagation();
            draggingRef.current = 'b';
            wrapRef.current?.setPointerCapture?.(e.pointerId);
          }}
        >
          B
        </span>
      )}
      {hoverFrac != null && safeDur > 0 && (
        <span
          className="waveform-tooltip"
          style={{ left: `${Math.max(6, Math.min(94, hoverFrac * 100))}%` }}
          aria-hidden="true"
        >
          {fmtClock(hoverFrac * safeDur)}
        </span>
      )}
    </div>
  );
}

function PlayerEqDrawer({ eq, cur, inline = false }: { eq: EqConfig; cur: PlayerState; inline?: boolean }) {
  const abLoop = useAbLoop();
  const outputDevice = useAudioOutputDevice();
  const outputSupported = isAudioOutputPickerSupported();
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    if (!outputSupported || !navigator.mediaDevices?.enumerateDevices) return;
    let alive = true;
    const refresh = () => {
      void navigator.mediaDevices.enumerateDevices()
        .then((devs) => {
          if (alive) setAudioOutputs(devs.filter((d) => d.kind === 'audiooutput'));
        })
        .catch(() => undefined);
    };
    refresh();
    navigator.mediaDevices.addEventListener?.('devicechange', refresh);
    return () => {
      alive = false;
      navigator.mediaDevices.removeEventListener?.('devicechange', refresh);
    };
  }, [outputSupported]);
  const rg = resolveAppliedReplayGain(cur, eq);
  const lufs = cur.audioMeta?.analysis?.trackLufs;
  const desktop = desktopBridge();
  const isDesktopMiniSupported = Boolean(desktop?.syncMusicState && desktop?.updateSettings);
  const enterPipActionSupported = useEnterPipActionSupported();
  const autoPipStatus = getBrowserAutoPipStatus({
    isDesktop: isDesktopMiniSupported,
    browserSupported: isAnyBrowserPipSupported(),
    autoPip: cur.autoPip,
    protocol: typeof window !== 'undefined' ? window.location.protocol : null,
    enterPipActionSupported,
  });
  const [desktopAutoMini, setDesktopAutoMini] = useState<boolean>(true);
  useEffect(() => {
    if (!isDesktopMiniSupported || !desktop) return;
    let alive = true;
    void desktop.getInfo()
      .then((info) => {
        if (alive && typeof info.miniPlayerOnMinimize === 'boolean') {
          setDesktopAutoMini(info.miniPlayerOnMinimize);
        }
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [isDesktopMiniSupported, desktop]);
  return (
    <div className={inline ? 'studio-inline-panel' : 'lyrics-drawer eq-drawer'} role="region" aria-label="Audio engine, equalizer, loudness, and stream quality">
      <div className="lyrics-drawer-head">
        <div>
          <strong>Audio Engine and 10-Band EQ</strong>
          <small className="muted">
            {' · '}
            {rg.source === 'album'
              ? `EBU R128 Album (${rg.gainDb >= 0 ? '+' : ''}${rg.gainDb.toFixed(1)} dB)`
              : rg.source === 'track'
                ? `EBU R128 Track (${rg.gainDb >= 0 ? '+' : ''}${rg.gainDb.toFixed(1)} dB)`
                : rg.source === 'compressor'
                  ? 'Dynamic loudness leveling'
                  : 'Loudness bypass'}
            {lufs != null ? ` · ${lufs.toFixed(1)} LUFS` : ''}
          </small>
        </div>
        <div className="toolbar" style={{ gap: 10 }}>
          <button type="button" className="link-btn" onClick={() => setEqPreset('flat')}>Reset EQ</button>
          {!inline && <button type="button" className="link-btn" onClick={togglePlayerEq}>Hide</button>}
        </div>
      </div>
      <div className="eq-controls-row">
        <div className="toolbar" style={{ flexWrap: 'wrap', gap: 6 }}>
          {(['flat', 'bass', 'vocal', 'acoustic', 'latenight'] as const).map((p) => (
            <button
              key={p}
              type="button"
              className={`pill ${eq.preset === p ? 'pill-white' : 'pill-glass'} pill-sm`}
              onClick={() => setEqPreset(p)}
            >
              {p === 'flat' ? 'Flat' : p === 'bass' ? 'Bass Boost' : p === 'vocal' ? 'Vocal' : p === 'acoustic' ? 'Acoustic' : 'Late Night'}
            </button>
          ))}
        </div>
        <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
          <label className="eq-inline-select">
            <span className="muted">Loudness</span>
            <select
              aria-label="Loudness normalization mode"
              className="player-xfade-select"
              value={eq.normalizeMode}
              onChange={(e) => setEqNormalizeMode(e.target.value as NormalizeMode)}
            >
              <option value="off">Off (Bit-exact)</option>
              <option value="auto">Auto (Album / Track)</option>
              <option value="track">Track (-14 LUFS)</option>
              <option value="album">Album (-14 LUFS)</option>
            </select>
          </label>
          <label className="eq-inline-select">
            <span className="muted">Quality</span>
            <select
              aria-label="Streaming audio quality profile"
              className="player-xfade-select"
              value={cur.streamProfile}
              onChange={(e) => setPlayerStreamProfile(e.target.value as StreamProfile)}
            >
              <option value="original">{STREAM_PROFILE_LABELS.original}</option>
              <option value="high">{STREAM_PROFILE_LABELS.high}</option>
              <option value="medium">{STREAM_PROFILE_LABELS.medium}</option>
              <option value="low">{STREAM_PROFILE_LABELS.low}</option>
            </select>
          </label>
          {isDesktopMiniSupported ? (
            <button
              type="button"
              className={`pill ${desktopAutoMini ? 'pill-white' : 'pill-glass'} pill-sm`}
              aria-pressed={desktopAutoMini}
              title="Automatically float the Muse Desktop Mini Player when you minimize the window during music playback"
              onClick={() => {
                const next = !desktopAutoMini;
                setDesktopAutoMini(next);
                void desktop?.updateSettings?.({ miniPlayerOnMinimize: next })
                  .then((res) => {
                    if (typeof res?.info?.miniPlayerOnMinimize === 'boolean') {
                      setDesktopAutoMini(res.info.miniPlayerOnMinimize);
                    }
                    toast(next ? 'Desktop Mini Player will auto-open when minimized.' : 'Auto Mini Player on minimize disabled.');
                  })
                  .catch(() => setDesktopAutoMini(!next));
              }}
            >
              Auto Mini Player: {desktopAutoMini ? 'On' : 'Off'}
            </button>
          ) : (
            <button
              type="button"
              className={`pill ${cur.autoPip ? 'pill-white' : 'pill-glass'} pill-sm`}
              aria-pressed={cur.autoPip}
              title={autoPipStatus.hint}
              onClick={togglePlayerAutoPip}
            >
              {cur.autoPip && autoPipStatus.code === 'requires-https'
                ? 'Auto PiP: HTTPS required'
                : `Auto PiP: ${cur.autoPip ? 'On' : 'Off'}`}
            </button>
          )}
        </div>
        {!isDesktopMiniSupported && cur.autoPip && (
          <p className="muted" style={{ fontSize: 11.5, margin: '4px 0 0', lineHeight: 1.4 }}>
            {autoPipStatus.hint}
          </p>
        )}
        {!cur.isLiveRadio && (
          <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
            <label className="eq-inline-select">
              <span className="muted">Speed</span>
              <select
                aria-label="Playback speed"
                className="player-xfade-select"
                value={String(cur.playbackRate)}
                onChange={(e) => setPlayerPlaybackRate(normalizePlaybackRate(e.target.value))}
              >
                {PLAYBACK_RATES.map((r) => (
                  <option key={r} value={String(r)}>{r}×</option>
                ))}
              </select>
            </label>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => seekMusicPlayer(cur.currentTimeSec - 15)}>
              −15s
            </button>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => seekMusicPlayer(cur.currentTimeSec + 15)}>
              +15s
            </button>
            <button
              type="button"
              className={`pill ${abLoop.aSec != null ? 'pill-white' : 'pill-glass'} pill-sm`}
              title="Set A-B loop start point"
              onClick={() => setAbLoopPointA()}
            >
              {abLoop.aSec != null ? `A ${fmtClock(abLoop.aSec)}` : 'Set A'}
            </button>
            <button
              type="button"
              className={`pill ${abLoop.bSec != null ? 'pill-white' : 'pill-glass'} pill-sm`}
              title="Set A-B loop end point"
              onClick={() => setAbLoopPointB()}
            >
              {abLoop.bSec != null ? `B ${fmtClock(abLoop.bSec)}` : 'Set B'}
            </button>
            {(abLoop.aSec != null || abLoop.bSec != null) && (
              <button type="button" className="link-btn" style={{ fontSize: 12 }} onClick={clearAbLoop}>
                Clear loop
              </button>
            )}
          </div>
        )}
        {outputSupported && (
          <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
            <label className="eq-inline-select">
              <span className="muted">Output</span>
              {audioOutputs.length > 0 ? (
                <select
                  aria-label="Audio output device"
                  className="player-xfade-select"
                  value={outputDevice.sinkId}
                  onChange={(e) => {
                    const id = e.target.value;
                    const match = audioOutputs.find((d) => d.deviceId === id);
                    void setPlayerOutputDevice(id, match?.label || 'System Default');
                  }}
                >
                  <option value="">System Default</option>
                  {audioOutputs.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, idx) => (
                    <option key={d.deviceId} value={d.deviceId}>{d.label || `Audio Output ${idx + 1}`}</option>
                  ))}
                </select>
              ) : (
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void pickAudioOutputDevice()}>
                  {outputDevice.label}
                </button>
              )}
            </label>
          </div>
        )}
      </div>
      <div className="eq-bands eq-bands-10">
        {EQ_LABELS.map((lbl, idx) => (
          <label key={lbl} className="eq-band">
            <span className="muted eq-band-val">{eq.gains[idx]! > 0 ? `+${eq.gains[idx]}` : eq.gains[idx]}</span>
            <input
              type="range"
              min={-12}
              max={12}
              step={0.5}
              value={eq.gains[idx]}
              aria-label={`${lbl} Hz gain`}
              onChange={(e) => setEqBand(idx, Number(e.target.value))}
            />
            <span className="muted eq-band-lbl">{lbl}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

// ---------- Shared Track Navigation, Context Menu, Signal Path & Track Info ----------
export type TrackNavKind = 'album' | 'artist' | 'song';

const resolvedMbidCache = new Map<string, string | null>();

export async function resolveTrackNavPath(
  track: Pick<PlayableTrack, 'key' | 'title' | 'artist' | 'album' | 'mbid' | 'albumMbid' | 'artistMbid' | 'isLiveRadio'>,
  kind: TrackNavKind,
): Promise<{ to: '/music/album/$mbid' | '/music/artist/$mbid' | '/music/song/$mbid'; params: { mbid: string } } | null> {
  if (track.isLiveRadio) return null;

  if (kind === 'album' && track.albumMbid) {
    return { to: '/music/album/$mbid', params: { mbid: track.albumMbid } };
  }
  if (kind === 'artist' && track.artistMbid) {
    return { to: '/music/artist/$mbid', params: { mbid: track.artistMbid } };
  }
  if (kind === 'song' && track.mbid) {
    return { to: '/music/song/$mbid', params: { mbid: track.mbid } };
  }

  const query = kind === 'artist'
    ? track.artist?.trim()
    : kind === 'album'
      ? [track.album?.trim(), track.artist?.trim()].filter(Boolean).join(' ')
      : [track.title?.trim(), track.artist?.trim()].filter(Boolean).join(' ');

  if (!query) {
    if (kind === 'song' && track.albumMbid) {
      return { to: '/music/album/$mbid', params: { mbid: track.albumMbid } };
    }
    return null;
  }

  const cacheKey = `${kind}:${query.toLowerCase()}`;
  let resolved = resolvedMbidCache.get(cacheKey);
  if (resolved === undefined) {
    try {
      const searchType = kind === 'song' ? 'track' : kind;
      const hits = await api<{ mbid?: string; artistMbid?: string | null; albumMbid?: string | null }[]>(
        `/music/search?type=${searchType}&q=${encodeURIComponent(query)}`,
      );
      const first = hits?.[0];
      resolved = first?.mbid ?? null;
      resolvedMbidCache.set(cacheKey, resolved);
      if (resolved && previewState && previewState.key === track.key) {
        setPreview({
          ...previewState,
          ...(kind === 'artist' && !previewState.artistMbid ? { artistMbid: resolved } : {}),
          ...(kind === 'album' && !previewState.albumMbid ? { albumMbid: resolved } : {}),
          ...(kind === 'song' && !previewState.mbid ? { mbid: resolved } : {}),
        });
      }
    } catch {
      resolved = null;
    }
  }

  if (resolved) {
    const to = kind === 'artist'
      ? '/music/artist/$mbid' as const
      : kind === 'album'
        ? '/music/album/$mbid' as const
        : '/music/song/$mbid' as const;
    return { to, params: { mbid: resolved } };
  }

  if (kind === 'song' && track.albumMbid) {
    return { to: '/music/album/$mbid', params: { mbid: track.albumMbid } };
  }
  return null;
}

export function useTrackNavigator(onAfterNavigate?: () => void) {
  const navigate = useNavigate();
  return async (
    track: Pick<PlayableTrack, 'key' | 'title' | 'artist' | 'album' | 'mbid' | 'albumMbid' | 'artistMbid' | 'isLiveRadio'>,
    kind: TrackNavKind,
  ) => {
    const target = await resolveTrackNavPath(track, kind);
    if (!target) {
      toast(
        kind === 'album'
          ? `Couldn't find an album page for “${track.album || track.title}”.`
          : kind === 'artist'
            ? `Couldn't find an artist page for “${track.artist}”.`
            : `Couldn't find a song page for “${track.title}”.`,
      );
      return;
    }
    togglePlayerStage(false);
    togglePlayerSheet(false);
    onAfterNavigate?.();
    void navigate(target);
  };
}

type EditablePlaylistSummary = { id: string; title: string; trackCount: number; canEdit: boolean };

export function PlayerTrackMenu({
  track,
  placement = 'up',
  compact = false,
  showQueueActions = false,
  onAfterNavigate,
}: {
  track: PlayableTrack;
  placement?: 'up' | 'down';
  compact?: boolean;
  showQueueActions?: boolean;
  onAfterNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [plOpen, setPlOpen] = useState(false);
  const [playlists, setPlaylists] = useState<EditablePlaylistSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const goTo = useTrackNavigator(onAfterNavigate);
  const offline = useMusicOffline();

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setPlOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setPlOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const togglePlaylists = async () => {
    if (plOpen) { setPlOpen(false); return; }
    setPlOpen(true);
    if (playlists !== null) return;
    try {
      const res = await api<{ playlists: EditablePlaylistSummary[] }>('/music/playlists');
      setPlaylists(res.playlists.filter((p) => p.canEdit));
    } catch {
      setPlaylists([]);
    }
  };

  const trackPayload = {
    workId: track.workId ?? null,
    fileId: track.fileId ?? null,
    mbid: track.mbid ?? null,
    albumMbid: track.albumMbid ?? null,
    title: track.title,
    artistName: track.artist,
    albumTitle: track.album ?? null,
    coverUrl: track.coverUrl ?? null,
    durationMs: track.durationMs ?? null,
  };

  const addToPl = async (pl: EditablePlaylistSummary) => {
    setBusy(true);
    try {
      await api(`/music/playlists/${pl.id}/tracks`, { json: trackPayload });
      toast(`Added “${track.title}” to ${pl.title}.`);
      setOpen(false);
      setPlOpen(false);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const createNewPl = async () => {
    const title = window.prompt('New playlist name:', `${track.artist} Mix`);
    if (!title?.trim()) return;
    setBusy(true);
    try {
      await api('/music/playlists', {
        json: { title: title.trim(), collaborative: true, isShared: true, tracks: [trackPayload] },
      });
      toast(`Created “${title.trim()}” with “${track.title}”.`);
      setOpen(false);
      setPlOpen(false);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const albumBundleKey = track.albumMbid ? `album:${track.albumMbid}` : null;
  const albumPinned = Boolean(albumBundleKey && (offline.bundles[albumBundleKey] || isBundlePinned(albumBundleKey)));

  const toggleOfflineAlbum = async () => {
    if (!track.albumMbid || !albumBundleKey) return;
    setOpen(false);
    if (albumPinned) {
      await unpinOfflineBundle(albumBundleKey);
    } else {
      await pinOfflineBundle({ kind: 'album', mbid: track.albumMbid });
    }
  };

  return (
    <span ref={wrapRef} className={`player-menu-wrap${placement === 'down' ? ' is-down' : ''}`}>
      <button
        type="button"
        className={compact ? 'queue-icon-btn' : 'player-btn'}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More actions for ${track.title}`}
        title="Track actions and navigation"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
          setPlOpen(false);
        }}
      >
        <PlayerGlyph name="more" size={compact ? 14 : 16} />
      </button>
      {open && (
        <div
          className={`player-menu-pop${placement === 'down' ? ' is-down' : ''}`}
          role="menu"
          aria-label={`Actions for ${track.title}`}
          onClick={(e) => e.stopPropagation()}
        >
          {!track.isLiveRadio && (track.albumMbid || track.album) && (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); void goTo(track, 'album'); }}>
              Go to Album
            </button>
          )}
          {!track.isLiveRadio && track.artist && (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); void goTo(track, 'artist'); }}>
              Go to Artist
            </button>
          )}
          {!track.isLiveRadio && (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); void goTo(track, 'song'); }}>
              Go to Song and Credits
            </button>
          )}
          {!track.isLiveRadio && <div className="player-menu-sep" role="separator" />}
          {showQueueActions && (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); playNextInQueue(track); }}>
              Play Next
            </button>
          )}
          {!track.isLiveRadio && (
            <>
              <button type="button" role="menuitem" aria-expanded={plOpen} onClick={() => void togglePlaylists()}>
                {plOpen ? '▾ Add to Playlist' : '▸ Add to Playlist'}
              </button>
              {plOpen && (
                <div className="player-menu-sub">
                  {playlists === null ? (
                    <span className="muted" style={{ padding: '4px 10px', fontSize: 12 }}>Loading…</span>
                  ) : (
                    playlists.map((pl) => (
                      <button key={pl.id} type="button" role="menuitem" disabled={busy} onClick={() => void addToPl(pl)}>
                        {pl.title}
                      </button>
                    ))
                  )}
                  <button type="button" role="menuitem" disabled={busy} onClick={() => void createNewPl()}>
                    + New Playlist…
                  </button>
                </div>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  void startMusicRadio({ artistMbid: track.artistMbid, artist: track.artist, title: track.title });
                }}
              >
                Start Artist Radio
              </button>
            </>
          )}
          {track.fileId && track.albumMbid && !track.isLiveRadio && (
            <button type="button" role="menuitem" onClick={() => void toggleOfflineAlbum()}>
              {albumPinned ? 'Remove Album Offline' : 'Download Album Offline'}
            </button>
          )}
          {!showQueueActions && (
            <>
              <div className="player-menu-sep" role="separator" />
              <button type="button" role="menuitem" onClick={() => { setOpen(false); togglePlayerEq(); }}>
                Audio Engine and EQ
              </button>
            </>
          )}
        </div>
      )}
    </span>
  );
}

export function PlayerSignalPathPanel({
  cur,
  onAfterNavigate,
}: {
  cur: PlayerState;
  onAfterNavigate?: () => void;
}) {
  const goTo = useTrackNavigator(onAfterNavigate);
  const analysis = cur.audioMeta?.analysis;
  const rg = resolveAppliedReplayGain(cur, cur.eq);
  const activeProfile = cur.url?.includes('profile=low')
    ? 'low'
    : cur.url?.includes('profile=medium')
      ? 'medium'
      : cur.url?.includes('profile=high')
        ? 'high'
        : 'original';
  const fmtCue = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
  const eqActive = Boolean(cur.eq && cur.eq.gains.some((g) => Math.abs(g) > 0.05));
  return (
    <div>
      <div className="studio-signal-path">
        <div className="studio-signal-step">
          <span className="studio-signal-dot is-cyan" />
          <div>
            <strong>Source and Transport</strong>
            <small className="muted">
              {formatQualityLabel(cur)}
              {cur.bitrateKbps ? ` · ${cur.bitrateKbps.toLocaleString()} kbps` : ''}
              {cur.isFullTrack
                ? ` · ${activeProfile === 'original' ? 'Direct Play (Bit-exact)' : `Transcode (${STREAM_PROFILE_LABELS[activeProfile]})`}`
                : ' · Remote 30s Preview'}
            </small>
          </div>
        </div>
        <div className="studio-signal-step">
          <span className="studio-signal-dot is-green" />
          <div>
            <strong>EBU R128 Loudness</strong>
            <small className="muted">
              {analysis?.trackLufs != null
                ? `${analysis.trackLufs.toFixed(1)} LUFS${analysis.albumLufs != null ? ` · Album ${analysis.albumLufs.toFixed(1)} LUFS` : ''}${analysis.loudnessRange != null ? ` · LRA ${analysis.loudnessRange.toFixed(1)} LU` : ''}`
                : cur.isFullTrack
                  ? 'Analyzing track loudness…'
                  : 'Preview stream'}
            </small>
            <small className="muted">
              {rg.source === 'album'
                ? `Applied Album Gain: ${rg.gainDb >= 0 ? '+' : ''}${rg.gainDb.toFixed(1)} dB + True-Peak Limiter (-1 dBFS)`
                : rg.source === 'track'
                  ? `Applied Track Gain: ${rg.gainDb >= 0 ? '+' : ''}${rg.gainDb.toFixed(1)} dB + True-Peak Limiter (-1 dBFS)`
                  : rg.source === 'compressor'
                    ? 'Active · Dynamic leveling (pending EBU R128 scan)'
                    : 'Bypassed (Bit-faithful gain)'}
            </small>
          </div>
        </div>
        <div className="studio-signal-step">
          <span className="studio-signal-dot is-violet" />
          <div>
            <strong>10-Band Web Audio EQ</strong>
            <small className="muted">
              {eqActive ? `Active (${cur.eq!.preset}) · 32 Hz – 16 kHz` : 'Flat · Transparent'}
            </small>
          </div>
        </div>
        <div className="studio-signal-step">
          <span className="studio-signal-dot is-indigo" />
          <div>
            <strong>Transitions and Track DNA</strong>
            <small className="muted">
              {cur.crossfadeSec === 'sweet'
                ? 'Sweet Fades (Adaptive intro/outro overlap)'
                : cur.crossfadeSec > 0
                  ? `Smooth Crossfade (${cur.crossfadeSec}s)`
                  : 'Gapless Preload'}
            </small>
            {analysis && (
              <small className="muted">
                {[
                  analysis.bpm != null ? `${Math.round(analysis.bpm)} BPM` : null,
                  analysis.musicalKey ? `Key ${analysis.musicalKey}` : null,
                  analysis.outroStartSec != null ? `Outro cue ${fmtCue(analysis.outroStartSec)}` : null,
                  analysis.waveformPeaks.length > 0 ? `${analysis.waveformPeaks.length}-bar waveform` : null,
                ].filter(Boolean).join(' · ') || 'Waveform ready'}
              </small>
            )}
          </div>
        </div>
        <div className="studio-signal-step">
          <span className="studio-signal-dot is-white" />
          <div>
            <strong>Output Endpoint</strong>
            <small className="muted">
              {eqActive || rg.source !== 'bypass'
                ? 'Muse Web Audio DSP · This Browser'
                : 'Direct Browser Audio Output'}
            </small>
          </div>
        </div>
      </div>
      <div className="toolbar" style={{ gap: 8, marginTop: '0.85rem', flexWrap: 'wrap' }}>
        <button type="button" className="pill pill-glass pill-sm" onClick={togglePlayerEq}>Audio Engine and EQ</button>
        {!cur.isLiveRadio && (cur.albumMbid || cur.album) && (
          <button type="button" className="pill pill-glass pill-sm" onClick={() => void goTo(cur, 'album')}>Open Album</button>
        )}
        {!cur.isLiveRadio && cur.artist && (
          <button type="button" className="pill pill-glass pill-sm" onClick={() => void goTo(cur, 'artist')}>Open Artist</button>
        )}
      </div>
    </div>
  );
}

type TrackInfoDetail = {
  mbid: string;
  title: string;
  artistName: string;
  artistMbid: string | null;
  albumTitle: string | null;
  albumMbid: string | null;
  year: number | null;
  credits?: SongCredit[];
};

export function PlayerTrackInfoPanel({
  cur,
  onAfterNavigate,
}: {
  cur: PlayerState;
  onAfterNavigate?: () => void;
}) {
  const goTo = useTrackNavigator(onAfterNavigate);
  const { data: songDetail } = useApi<TrackInfoDetail>(
    !cur.isLiveRadio && cur.mbid ? `/music/track/${cur.mbid}` : null,
  );
  const artistMbid = cur.artistMbid ?? songDetail?.artistMbid ?? null;
  const year = cur.year ?? songDetail?.year ?? null;
  const analysis = cur.audioMeta?.analysis;
  const credits = songDetail?.credits ?? [];
  const groupedCredits = useMemo(() => {
    const map = new Map<string, SongCredit[]>();
    for (const c of credits) {
      const list = map.get(c.role) ?? [];
      list.push(c);
      map.set(c.role, list);
    }
    return [...map.entries()];
  }, [credits]);

  return (
    <div className="player-info-panel">
      <div className="player-info-links">
        {!cur.isLiveRadio && (cur.albumMbid || cur.album) && (
          <button type="button" className="player-info-card" onClick={() => void goTo(cur, 'album')}>
            {cur.coverUrl ? (
              <img className="player-info-thumb" src={img(cur.coverUrl, { w: 120 })} alt="" />
            ) : (
              <span className="player-info-thumb preview-art-ph" aria-hidden="true">♪</span>
            )}
            <span className="player-info-card-text">
              <small className="muted">Album{year ? ` · ${year}` : ''}</small>
              <strong>{cur.album || 'Open Album'}</strong>
            </span>
            <span className="muted" aria-hidden="true">›</span>
          </button>
        )}
        {!cur.isLiveRadio && cur.artist && (
          <button type="button" className="player-info-card" onClick={() => void goTo(cur, 'artist')}>
            <span className="player-info-thumb preview-art-ph" aria-hidden="true">♫</span>
            <span className="player-info-card-text">
              <small className="muted">Artist</small>
              <strong>{cur.artist}</strong>
            </span>
            <span className="muted" aria-hidden="true">›</span>
          </button>
        )}
        {!cur.isLiveRadio && (
          <button type="button" className="player-info-card" onClick={() => void goTo(cur, 'song')}>
            <span className="player-info-thumb preview-art-ph" aria-hidden="true">ⓘ</span>
            <span className="player-info-card-text">
              <small className="muted">Song and Liner Notes</small>
              <strong>{cur.title}</strong>
            </span>
            <span className="muted" aria-hidden="true">›</span>
          </button>
        )}
      </div>

      {!cur.isLiveRadio && (
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="pill pill-glass pill-sm"
            onClick={() => void startMusicRadio({ artistMbid, artist: cur.artist, title: cur.title })}
          >
            Start Artist Radio
          </button>
          <span className={`tag ${cur.isFullTrack ? 'tag-res' : ''}`}>{formatQualityLabel(cur)}</span>
          {analysis?.bpm != null && <span className="tag">{Math.round(analysis.bpm)} BPM</span>}
          {analysis?.musicalKey && <span className="tag">{analysis.musicalKey}</span>}
          {analysis?.trackLufs != null && <span className="tag">{analysis.trackLufs.toFixed(1)} LUFS</span>}
        </div>
      )}

      {groupedCredits.length > 0 && (
        <div className="player-info-section">
          <strong className="player-info-heading">Credits and Personnel</strong>
          <dl className="credits-list" style={{ marginTop: 8 }}>
            {groupedCredits.map(([role, people]) => (
              <div key={role} className="credit-row">
                <dt>{role}</dt>
                <dd>
                  {people.map((p, idx) => (
                    <span key={`${p.artistMbid}-${idx}`}>
                      {idx > 0 ? ', ' : ''}
                      <Link
                        to="/music/artist/$mbid"
                        params={{ mbid: p.artistMbid }}
                        onClick={() => {
                          togglePlayerStage(false);
                          togglePlayerSheet(false);
                          onAfterNavigate?.();
                        }}
                      >
                        {p.artistName}
                      </Link>
                    </span>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {artistMbid && !cur.isLiveRadio && (
        <div className="player-info-section" onClick={() => { togglePlayerStage(false); togglePlayerSheet(false); onAfterNavigate?.(); }}>
          <ArtistConcertsBand mbid={artistMbid} artistName={cur.artist} />
        </div>
      )}
    </div>
  );
}

export function ArtistCreditsLinks({
  track,
  onAfterNavigate,
}: {
  track: Pick<PlayableTrack, 'key' | 'title' | 'artist' | 'album' | 'mbid' | 'albumMbid' | 'artistMbid' | 'isLiveRadio'>;
  onAfterNavigate?: () => void;
}) {
  const goTo = useTrackNavigator(onAfterNavigate);
  const segments = useMemo(() => splitArtistCredits(track.artist), [track.artist]);
  if (track.isLiveRadio || segments.length === 0) return <>{track.artist}</>;
  return (
    <>
      {segments.map((seg, idx) => (
        <span key={`${seg.name}-${idx}`}>
          {seg.prefix}
          <button
            type="button"
            className="player-meta-link"
            title={`Go to artist: ${seg.name}`}
            onClick={(e) => {
              e.stopPropagation();
              void goTo(
                {
                  ...track,
                  artist: seg.name,
                  artistMbid: seg.isPrimary ? track.artistMbid : null,
                },
                'artist',
              );
            }}
          >
            {seg.name}
          </button>
        </span>
      ))}
    </>
  );
}

export function PlayerSleepTimerMenu({
  placement = 'up',
  variant = 'chip',
}: {
  placement?: 'up' | 'down';
  variant?: 'chip' | 'pill';
}) {
  const sleep = useSleepTimer();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const active = sleep.mode !== 'off';
  const label = active ? `☾ ${formatSleepRemaining(sleep)}` : '☾ Sleep';
  const btnClass = variant === 'pill'
    ? `pill ${active ? 'pill-white' : 'pill-glass'} pill-sm`
    : `player-chip${active ? ' is-on' : ''}`;

  return (
    <span ref={wrapRef} className={`player-menu-wrap${placement === 'down' ? ' is-down' : ''}`}>
      <button
        type="button"
        className={btnClass}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-pressed={active}
        title={active ? `Sleep timer active (${formatSleepRemaining(sleep)})` : 'Sleep timer with 10s fade-out'}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        {label}
      </button>
      {open && (
        <div
          className={`player-menu-pop${placement === 'down' ? ' is-down' : ''}`}
          role="menu"
          aria-label="Sleep timer options"
          onClick={(e) => e.stopPropagation()}
        >
          {([15, 30, 45, 60] as const).map((mins) => (
            <button
              key={mins}
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); setSleepTimer('countdown', mins); }}
            >
              {mins} minutes
            </button>
          ))}
          <div className="player-menu-sep" role="separator" />
          <button type="button" role="menuitem" onClick={() => { setOpen(false); setSleepTimer('end_of_track'); }}>
            End of current track
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); setSleepTimer('end_of_queue'); }}>
            End of queue
          </button>
          {active && (
            <>
              <div className="player-menu-sep" role="separator" />
              <button type="button" role="menuitem" onClick={() => { setOpen(false); cancelSleepTimer(); }}>
                Cancel sleep timer
              </button>
            </>
          )}
        </div>
      )}
    </span>
  );
}

function StageVisualizerCanvas({
  playing,
  accentRgb,
  onEnergy,
}: {
  playing: boolean;
  accentRgb: string;
  onEnergy?: (level: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let raf = 0;
    let phase = 0;
    const barCount = 32;
    const bins = new Uint8Array(64);

    const draw = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = canvas.clientWidth || 320;
      const h = canvas.clientHeight || 48;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const analyser = getPlayerAnalyser();
      let hasLive = false;
      if (analyser && playing) {
        analyser.getByteFrequencyData(bins);
        for (let i = 0; i < barCount; i++) {
          if (bins[i]! > 0) { hasLive = true; break; }
        }
      }

      phase += playing ? 0.08 : 0.015;
      const gap = 3;
      const barW = Math.max(2, (w - gap * (barCount - 1)) / barCount);
      let bassSum = 0;

      for (let i = 0; i < barCount; i++) {
        let amp: number;
        if (hasLive) {
          amp = bins[i]! / 255;
        } else if (playing) {
          const wave = 0.5 + 0.5 * Math.sin(phase + i * 0.42) * Math.cos(phase * 0.6 - i * 0.21);
          amp = 0.14 + wave * 0.52 * (1 - Math.abs(i / barCount - 0.35));
        } else {
          amp = 0.06;
        }
        if (i < 6) bassSum += amp;
        const barH = Math.max(3, amp * (h - 4));
        const x = i * (barW + gap);
        const y = h - barH;
        const alpha = 0.35 + amp * 0.65;
        ctx.fillStyle = `rgb(${accentRgb} / ${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.roundRect(x, y, barW, barH, Math.min(3, barW / 2));
        ctx.fill();
      }
      onEnergy?.(playing ? Math.min(1, bassSum / 6) : 0);
      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      onEnergy?.(0);
    };
  }, [playing, accentRgb, onEnergy]);

  return <canvas ref={canvasRef} className="stage-viz-canvas" aria-hidden="true" />;
}

const PLAYER_SHORTCUTS: [string, string][] = [
  ['Space', 'Play / Pause'],
  ['← / →', 'Seek −10s / +10s'],
  ['Shift + ← / →', 'Previous / Next track'],
  ['B / N', 'Previous / Next track'],
  ['↑ / ↓', 'Volume +5% / −5%'],
  ['M', 'Mute / Unmute'],
  ['L', 'Like / Unlike current track'],
  ['Q', 'Toggle Queue drawer'],
  ['S', 'Toggle Shuffle'],
  ['R', 'Cycle Repeat (Off / All / One)'],
  ['F', 'Toggle Full-Screen Stage'],
  ['P', 'Toggle Mini Player / PiP'],
  ['G then A', 'Go to current Album'],
  ['G then R', 'Go to current Artist'],
  ['?', 'Show / hide this cheat sheet'],
];

function PlayerShortcutsModal({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="shortcuts-backdrop" role="dialog" aria-modal="true" aria-label="Music player keyboard shortcuts" onClick={onClose}>
      <div className="shortcuts-card" onClick={(e) => e.stopPropagation()}>
        <div className="lyrics-drawer-head" style={{ marginBottom: 12 }}>
          <strong>Player Keyboard Shortcuts</strong>
          <button type="button" className="queue-icon-btn" aria-label="Close shortcuts" onClick={onClose}>×</button>
        </div>
        <dl className="shortcuts-grid">
          {PLAYER_SHORTCUTS.map(([keys, desc]) => (
            <div key={keys} className="shortcut-row">
              <dt><kbd>{keys}</kbd></dt>
              <dd>{desc}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

function MusicFullScreenStage({
  cur,
  accentRgb,
  liked,
  miniPlayerSupported,
  miniPlayerOpen,
  onToggleMiniPlayer,
}: {
  cur: PlayerState;
  accentRgb: string;
  liked: boolean;
  miniPlayerSupported?: boolean;
  miniPlayerOpen?: boolean;
  onToggleMiniPlayer?: () => void;
}) {
  const [stageTab, setStageTab] = useState<'lyrics' | 'queue' | 'info' | 'signal'>('lyrics');
  const [ambientMode, setAmbientMode] = useState(false);
  const [ambientIdle, setAmbientIdle] = useState(false);
  const [ambientClock, setAmbientClock] = useState(() => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  const abLoop = useAbLoop();
  const goTo = useTrackNavigator();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const exitBtnRef = useRef<HTMLButtonElement | null>(null);
  const artWrapRef = useRef<HTMLDivElement | null>(null);
  const trackContext = formatTrackContext(cur);

  useEffect(() => {
    if (!ambientMode) {
      setAmbientIdle(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      setAmbientIdle(false);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setAmbientIdle(true), 4000);
    };
    arm();
    const clockTimer = setInterval(() => {
      setAmbientClock(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    }, 15_000);
    window.addEventListener('pointermove', arm);
    window.addEventListener('pointerdown', arm);
    window.addEventListener('keydown', arm);
    return () => {
      if (timer) clearTimeout(timer);
      clearInterval(clockTimer);
      window.removeEventListener('pointermove', arm);
      window.removeEventListener('pointerdown', arm);
      window.removeEventListener('keydown', arm);
    };
  }, [ambientMode]);
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    exitBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        togglePlayerStage(false);
        return;
      }
      if (e.key === 'Tab' && overlayRef.current) {
        const focusables = [...overlayRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        )];
        if (!focusables.length) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prev?.focus();
    };
  }, []);
  const hasQueue = cur.queue.length > 1;
  const hasPrev = hasQueue && (cur.queueIndex > 0 || cur.currentTimeSec > 3);
  const hasNext = hasQueue && (cur.queueIndex + 1 < cur.queue.length || cur.repeat === 'all' || cur.shuffle);
  const analysis = cur.audioMeta?.analysis;
  const rg = resolveAppliedReplayGain(cur, cur.eq ?? eqConfig);
  const stageBgSrc = cur.coverUrl ? img(cur.coverUrl, { w: 500 }) : null;
  const stageArtSrc = cur.coverUrl ? img(cur.coverUrl, { w: 600 }) : null;
  const [stageBgFailed, onStageBgError] = useImageFailed(stageBgSrc);
  const [stageArtFailed, onStageArtError] = useImageFailed(stageArtSrc);
  const fallbackGlyph = cur.isLiveRadio ? '📻' : '♪';
  return (
    <div
      ref={overlayRef}
      className={`music-stage-overlay${ambientMode ? ' is-ambient' : ''}${ambientIdle ? ' is-ambient-idle' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={`Now playing ${cur.title}`}
      style={{ ['--player-accent' as string]: accentRgb }}
    >
      {ambientMode && <div className="stage-ambient-clock" aria-hidden="true">{ambientClock}</div>}
      {stageBgSrc && !stageBgFailed && (
        <img className="music-stage-bg" src={stageBgSrc} alt="" aria-hidden="true" onError={onStageBgError} />
      )}
      <div className="music-stage-scrim" aria-hidden="true" />
      <div className="music-stage-top">
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`tag ${cur.isFullTrack ? 'tag-res' : ''} player-quality-tag`}
            title="Inspect audio signal path"
            onClick={() => setStageTab('signal')}
          >
            {formatQualityLabel(cur)}
          </button>
          {rg.source !== 'bypass' && (
            <button type="button" className="tag player-quality-tag" title="Inspect EBU R128 loudness" onClick={() => setStageTab('signal')}>
              {rg.source === 'album' || rg.source === 'track'
                ? `EBU R128 ${rg.gainDb >= 0 ? '+' : ''}${rg.gainDb.toFixed(1)} dB`
                : 'Normalized'}
            </button>
          )}
          {cur.crossfadeSec === 'sweet'
            ? <button type="button" className="tag player-quality-tag" onClick={() => setStageTab('signal')}>Sweet Fades</button>
            : cur.crossfadeSec > 0 && <button type="button" className="tag player-quality-tag" onClick={() => setStageTab('signal')}>Crossfade {cur.crossfadeSec}s</button>}
          {analysis?.bpm != null && <span className="tag">{Math.round(analysis.bpm)} BPM</span>}
          {analysis?.musicalKey && <span className="tag">{analysis.musicalKey}</span>}
        </div>
        <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`pill ${ambientMode ? 'pill-white' : 'pill-glass'} pill-sm`}
            aria-pressed={ambientMode}
            title="Living-room ambient display (auto-hides controls after 4s idle)"
            onClick={() => setAmbientMode((v) => !v)}
          >
            Ambient
          </button>
          <button
            type="button"
            className={`pill ${cur.visualizerEnabled ? 'pill-white' : 'pill-glass'} pill-sm`}
            aria-pressed={cur.visualizerEnabled}
            title="Toggle real-time audio spectrum visualizer"
            onClick={togglePlayerVisualizer}
          >
            Visualizer
          </button>
          <PlayerSleepTimerMenu placement="down" variant="pill" />
          {!cur.isLiveRadio && (
            <button
              type="button"
              className={`pill ${cur.playbackRate !== 1 ? 'pill-white' : 'pill-glass'} pill-sm`}
              title="Cycle playback speed"
              onClick={() => {
                const idx = PLAYBACK_RATES.indexOf(cur.playbackRate);
                const next = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length]!;
                setPlayerPlaybackRate(next);
              }}
            >
              {cur.playbackRate}×
            </button>
          )}
          {miniPlayerSupported && onToggleMiniPlayer && (
            <button
              type="button"
              className="pill pill-glass pill-sm"
              aria-pressed={Boolean(miniPlayerOpen)}
              title="Picture-in-Picture Mini Player (P)"
              onClick={onToggleMiniPlayer}
            >
              Mini Player
            </button>
          )}
          <button
            type="button"
            className="pill pill-glass pill-sm"
            onClick={() => { togglePlayerStage(false); togglePlayerEq(); }}
          >
            EQ
          </button>
          <button
            type="button"
            className="pill pill-glass pill-sm"
            onClick={() => { togglePlayerStage(false); togglePlayerConnect(true); }}
          >
            Devices
          </button>
          <button ref={exitBtnRef} type="button" className="pill pill-glass pill-sm" onClick={() => togglePlayerStage(false)}>
            Exit Stage (Esc)
          </button>
        </div>
      </div>
      <div className="music-stage-body">
        <div className="music-stage-left">
          <div ref={artWrapRef} className={`music-stage-art-wrap${cur.visualizerEnabled ? ' has-viz-glow' : ''}`}>
            {cur.isLiveRadio ? (
              stageArtSrc && !stageArtFailed ? (
                <img className="music-stage-art" src={stageArtSrc} alt="" onError={onStageArtError} />
              ) : (
                <div className="music-stage-art music-stage-art-ph" aria-hidden="true">{fallbackGlyph}</div>
              )
            ) : (
              <button
                type="button"
                className="music-stage-art-btn"
                title={cur.album ? `Go to album: ${cur.album}` : 'Go to album'}
                aria-label={cur.album ? `Go to album ${cur.album}` : `Go to album for ${cur.title}`}
                onClick={() => void goTo(cur, 'album')}
              >
                {stageArtSrc && !stageArtFailed ? (
                  <img className="music-stage-art" src={stageArtSrc} alt="" onError={onStageArtError} />
                ) : (
                  <div className="music-stage-art music-stage-art-ph" aria-hidden="true">{fallbackGlyph}</div>
                )}
              </button>
            )}
          </div>
          <div className="music-stage-meta">
            <div className="toolbar" style={{ justifyContent: 'center', gap: 10 }}>
              {cur.isLiveRadio ? (
                <h2 className="music-stage-title">{cur.title}</h2>
              ) : (
                <h2 className="music-stage-title">
                  <button type="button" className="player-meta-link" title={`Go to song: ${cur.title}`} onClick={() => void goTo(cur, 'song')}>
                    {cur.title}
                  </button>
                </h2>
              )}
              <button
                type="button"
                className={`studio-heart-btn${liked ? ' is-liked' : ''}`}
                aria-pressed={liked}
                aria-label={liked ? `Unlike ${cur.title}` : `Like ${cur.title}`}
                onClick={() => void toggleTrackLike(cur)}
              >
                {liked ? '♥' : '♡'}
              </button>
              <PlayerTrackMenu track={cur} placement="down" />
            </div>
            <p className="muted" style={{ marginTop: 4 }}>
              {cur.isLiveRadio ? (
                cur.artist
              ) : (
                <>
                  <ArtistCreditsLinks track={cur} />
                  {cur.album && (
                    <>
                      {' · '}
                      <button type="button" className="player-meta-link" title={`Go to album: ${cur.album}`} onClick={() => void goTo(cur, 'album')}>
                        {cur.album}
                      </button>
                    </>
                  )}
                </>
              )}
            </p>
            {trackContext && !cur.isLiveRadio && (
              <p className="muted" style={{ marginTop: 2, fontSize: 12 }}>{trackContext}</p>
            )}
          </div>
          {cur.visualizerEnabled && (
            <StageVisualizerCanvas
              playing={cur.playing}
              accentRgb={accentRgb}
              onEnergy={(lvl) => {
                artWrapRef.current?.style.setProperty('--viz-energy', lvl.toFixed(3));
              }}
            />
          )}
          <div className="music-stage-scrub">
            <span className="preview-time">{fmtClock(cur.currentTimeSec)}</span>
            <WaveformScrubber
              peaks={analysis?.waveformPeaks}
              seed={cur.key}
              currentTimeSec={cur.currentTimeSec}
              durationSec={cur.durationSec}
              introEndSec={analysis?.introEndSec}
              outroStartSec={analysis?.outroStartSec}
              showFadeCues={cur.crossfadeSec === 'sweet'}
              abLoop={abLoop}
              onSetLoopA={setAbLoopPointA}
              onSetLoopB={setAbLoopPointB}
              accentRgb={accentRgb}
              disabled={Boolean(cur.error)}
              height={42}
              onSeek={seekMusicPlayer}
            />
            <span className="preview-time">{fmtClock(cur.durationSec)}</span>
          </div>
          <div className="music-stage-transport">
            {hasQueue && (
              <button type="button" className={`pill ${cur.shuffle ? 'pill-white' : 'pill-glass'} pill-sm`} aria-pressed={cur.shuffle} onClick={togglePlayerShuffle}>⇄</button>
            )}
            {hasQueue && (
              <button type="button" className="pill pill-glass pill-sm" disabled={!hasPrev} onClick={prevMusicTrack}>‹‹</button>
            )}
            <button type="button" className="pill pill-white" onClick={() => void toggleCurrentPlayback()}>
              {cur.loading ? '…' : cur.playing ? '❚❚ Pause' : '▶ Play'}
            </button>
            {hasQueue && (
              <button type="button" className="pill pill-glass pill-sm" disabled={!hasNext} onClick={nextMusicTrack}>››</button>
            )}
            <button type="button" className={`pill ${cur.repeat !== 'off' ? 'pill-white' : 'pill-glass'} pill-sm`} aria-pressed={cur.repeat !== 'off'} onClick={cyclePlayerRepeat}>
              {cur.repeat === 'one' ? '↻1' : '↻'}
            </button>
          </div>
          <div className="music-stage-volume">
            <button
              type="button"
              className="player-btn"
              aria-label={cur.muted ? 'Unmute (M)' : 'Mute (M)'}
              title={cur.muted ? 'Unmute (M)' : 'Mute (M)'}
              onClick={togglePlayerMute}
            >
              <PlayerGlyph name={cur.muted || cur.volume === 0 ? 'volumeMuted' : cur.volume < 0.5 ? 'volumeLow' : 'volume'} />
            </button>
            <input
              type="range"
              aria-label="Stage volume"
              className="player-volume-range"
              min={0}
              max={1}
              step={0.05}
              value={cur.muted ? 0 : cur.volume}
              onChange={(e) => setPlayerVolume(Number(e.target.value))}
            />
          </div>
        </div>
        <div className="music-stage-right">
          <div className="music-stage-right-head">
            <div className="studio-seg" role="tablist" aria-label="Full-screen stage view">
              <button type="button" role="tab" aria-selected={stageTab === 'lyrics'} onClick={() => setStageTab('lyrics')}>Lyrics</button>
              <button type="button" role="tab" aria-selected={stageTab === 'queue'} onClick={() => setStageTab('queue')}>
                Up Next{cur.queue.length > 1 ? ` (${cur.queue.length})` : ''}
              </button>
              <button type="button" role="tab" aria-selected={stageTab === 'info'} onClick={() => setStageTab('info')}>Track Info</button>
              <button type="button" role="tab" aria-selected={stageTab === 'signal'} onClick={() => setStageTab('signal')}>Signal</button>
            </div>
          </div>
          <div className="music-stage-right-body">
            {stageTab === 'lyrics' && (
              <PlayerLyricsDrawer track={cur} currentTimeSec={cur.currentTimeSec} isFullTrack={cur.isFullTrack} inline hideTrack />
            )}
            {stageTab === 'queue' && (
              <PlayerQueueDrawer queue={cur.queue} currentIndex={cur.queueIndex} inline />
            )}
            {stageTab === 'info' && (
              <PlayerTrackInfoPanel cur={cur} />
            )}
            {stageTab === 'signal' && (
              <PlayerSignalPathPanel cur={cur} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function MobilePlayerSheet({
  cur,
  accentRgb,
  liked,
  selfPlayerId,
  jam,
  onPauseLocal,
  onOpenCarMode,
}: {
  cur: PlayerState;
  accentRgb: string;
  liked: boolean;
  selfPlayerId: string;
  jam: MuseJamController;
  onPauseLocal: () => void;
  onOpenCarMode: () => void;
}) {
  const [tab, setTab] = useState<'playing' | 'lyrics' | 'queue' | 'audio' | 'connect'>('playing');
  const goTo = useTrackNavigator();
  const offline = useMusicOffline();
  const [dragY, setDragY] = useState(0);
  const dragStartRef = useRef<{ y: number; active: boolean } | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        togglePlayerSheet(false);
        return;
      }
      if (e.key === 'Tab' && sheetRef.current) {
        const focusables = [...sheetRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        )];
        if (!focusables.length) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prev?.focus();
    };
  }, []);

  const hasQueue = cur.queue.length > 1;
  const hasPrev = hasQueue && (cur.queueIndex > 0 || cur.currentTimeSec > 3);
  const hasNext = hasQueue && (cur.queueIndex + 1 < cur.queue.length || cur.repeat === 'all' || cur.shuffle);
  const analysis = cur.audioMeta?.analysis;
  const offlineCached = isTrackOfflineCached(cur.fileId);
  const sheetArtSrc = cur.coverUrl ? img(cur.coverUrl, { w: 500 }) : null;
  const [sheetArtFailed, onSheetArtError] = useImageFailed(sheetArtSrc);
  const fallbackGlyph = cur.isLiveRadio ? '📻' : '♪';

  return (
    <div
      ref={sheetRef}
      className="mobile-sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Now playing ${cur.title}`}
      style={{
        ['--player-accent' as string]: accentRgb,
        transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
        transition: dragY > 0 ? 'none' : undefined,
      }}
    >
      {sheetArtSrc && !sheetArtFailed && (
        <img className="music-stage-bg" src={sheetArtSrc} alt="" aria-hidden="true" onError={onSheetArtError} />
      )}
      <div className="music-stage-scrim" aria-hidden="true" />
      <div
        className="mobile-sheet-head"
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t) dragStartRef.current = { y: t.clientY, active: true };
        }}
        onTouchMove={(e) => {
          const st = dragStartRef.current;
          const t = e.touches[0];
          if (!st?.active || !t) return;
          const dy = Math.max(0, t.clientY - st.y);
          setDragY(dy);
        }}
        onTouchEnd={() => {
          const dy = dragY;
          dragStartRef.current = null;
          setDragY(0);
          if (dy > 90) togglePlayerSheet(false);
        }}
      >
        <div className="mobile-sheet-handle" aria-hidden="true" />
        <div className="mobile-sheet-topbar">
          <button ref={closeBtnRef} type="button" className="queue-icon-btn" aria-label="Close player sheet" onClick={() => togglePlayerSheet(false)}>
            ⌄
          </button>
          <div className="studio-seg" role="tablist" aria-label="Player sheet view">
            <button type="button" role="tab" aria-selected={tab === 'playing'} onClick={() => setTab('playing')}>Playing</button>
            <button type="button" role="tab" aria-selected={tab === 'lyrics'} onClick={() => setTab('lyrics')}>Lyrics</button>
            <button type="button" role="tab" aria-selected={tab === 'queue'} onClick={() => setTab('queue')}>Queue</button>
            <button type="button" role="tab" aria-selected={tab === 'audio'} onClick={() => setTab('audio')}>Audio</button>
            <button type="button" role="tab" aria-selected={tab === 'connect'} onClick={() => setTab('connect')}>Cast</button>
          </div>
          <div className="toolbar" style={{ gap: 4 }}>
            <button
              type="button"
              className={`studio-heart-btn${liked ? ' is-liked' : ''}`}
              aria-pressed={liked}
              aria-label={liked ? `Unlike ${cur.title}` : `Like ${cur.title}`}
              onClick={() => void toggleTrackLike(cur)}
            >
              {liked ? '♥' : '♡'}
            </button>
            <PlayerTrackMenu track={cur} placement="down" compact />
          </div>
        </div>
      </div>

      <div className="mobile-sheet-body">
        {tab === 'playing' && (
          <div className="mobile-sheet-playing">
            <div className="mobile-sheet-art-wrap">
              {cur.isLiveRadio ? (
                sheetArtSrc && !sheetArtFailed ? (
                  <img className="mobile-sheet-art" src={sheetArtSrc} alt="" onError={onSheetArtError} />
                ) : (
                  <div className="mobile-sheet-art music-stage-art-ph" aria-hidden="true">{fallbackGlyph}</div>
                )
              ) : (
                <button
                  type="button"
                  className="music-stage-art-btn"
                  title={cur.album ? `Go to album: ${cur.album}` : 'Go to album'}
                  aria-label={cur.album ? `Go to album ${cur.album}` : `Go to album for ${cur.title}`}
                  onClick={() => void goTo(cur, 'album')}
                >
                  {sheetArtSrc && !sheetArtFailed ? (
                    <img className="mobile-sheet-art" src={sheetArtSrc} alt="" onError={onSheetArtError} />
                  ) : (
                    <div className="mobile-sheet-art music-stage-art-ph" aria-hidden="true">{fallbackGlyph}</div>
                  )}
                </button>
              )}
            </div>
            <div className="mobile-sheet-meta">
              <h2>
                {cur.isLiveRadio ? (
                  cur.title
                ) : (
                  <button type="button" className="player-meta-link" onClick={() => void goTo(cur, 'song')}>
                    {cur.title}
                  </button>
                )}
              </h2>
              <p className="muted">
                {cur.isLiveRadio ? (
                  cur.artist
                ) : (
                  <>
                    <ArtistCreditsLinks track={cur} />
                    {cur.album && (
                      <>
                        {' · '}
                        <button type="button" className="player-meta-link" onClick={() => void goTo(cur, 'album')}>
                          {cur.album}
                        </button>
                      </>
                    )}
                  </>
                )}
              </p>
              <div className="toolbar" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                <button type="button" className={`tag ${cur.isFullTrack ? 'tag-res' : ''} player-quality-tag`} onClick={() => setTab('audio')}>
                  {formatQualityLabel(cur)}
                </button>
                <PlayerSleepTimerMenu placement="down" variant="pill" />
                {cur.fileId && cur.albumMbid && !cur.isLiveRadio ? (
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    style={{ padding: '2px 10px', fontSize: 11 }}
                    onClick={() => {
                      const key = `album:${cur.albumMbid}`;
                      if (offline.bundles[key] || isBundlePinned(key)) {
                        void unpinOfflineBundle(key);
                      } else if (cur.albumMbid) {
                        void pinOfflineBundle({ kind: 'album', mbid: cur.albumMbid });
                      }
                    }}
                  >
                    {offlineCached || offline.bundles[`album:${cur.albumMbid}`] ? '↓ Offline' : '↓ Save Album'}
                  </button>
                ) : (
                  offlineCached && <span className="tag">↓ Offline</span>
                )}
                {cur.crossfadeSec === 'sweet' && <span className="tag">Sweet Fades</span>}
                <button type="button" className="pill pill-glass pill-sm" onClick={onOpenCarMode} style={{ padding: '2px 10px', fontSize: 11 }}>
                  Car Mode
                </button>
              </div>
            </div>
            <div className="mobile-sheet-scrub">
              <WaveformScrubber
                peaks={analysis?.waveformPeaks}
                seed={cur.key}
                currentTimeSec={cur.currentTimeSec}
                durationSec={cur.durationSec}
                introEndSec={analysis?.introEndSec}
                outroStartSec={analysis?.outroStartSec}
                showFadeCues={cur.crossfadeSec === 'sweet'}
                accentRgb={accentRgb}
                disabled={Boolean(cur.error)}
                height={40}
                onSeek={seekMusicPlayer}
              />
              <div className="mobile-sheet-times">
                <span className="preview-time">{fmtClock(cur.currentTimeSec)}</span>
                <span className="preview-time">{fmtClock(cur.durationSec)}</span>
              </div>
            </div>
            <div className="mobile-sheet-transport">
              <button type="button" className={`pill ${cur.shuffle ? 'pill-white' : 'pill-glass'} pill-sm`} aria-pressed={cur.shuffle} aria-label="Shuffle" onClick={togglePlayerShuffle}>⇄</button>
              <button type="button" className="pill pill-glass" aria-label="Previous track" disabled={!hasPrev} onClick={prevMusicTrack}>‹‹</button>
              <button type="button" className="pill pill-white mobile-sheet-play-btn" aria-label={cur.playing ? 'Pause' : 'Play'} onClick={() => void toggleCurrentPlayback()}>
                {cur.loading ? '…' : cur.playing ? '❚❚' : '▶'}
              </button>
              <button type="button" className="pill pill-glass" aria-label="Next track" disabled={!hasNext} onClick={nextMusicTrack}>››</button>
              <button type="button" className={`pill ${cur.repeat !== 'off' ? 'pill-white' : 'pill-glass'} pill-sm`} aria-pressed={cur.repeat !== 'off'} aria-label={`Repeat ${cur.repeat}`} onClick={cyclePlayerRepeat}>
                {cur.repeat === 'one' ? '↻1' : '↻'}
              </button>
            </div>
            {cur.isFullTrack && (
              <div className="toolbar" style={{ justifyContent: 'center', gap: 10 }}>
                <select
                  className="player-xfade-select"
                  aria-label="Track transition mode"
                  value={String(cur.crossfadeSec)}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPlayerCrossfade(v === 'sweet' ? 'sweet' : (Number(v) as CrossfadeMode));
                  }}
                >
                  <option value="0">Gapless</option>
                  <option value="sweet">Sweet Fades</option>
                  <option value="2">Fade 2s</option>
                  <option value="4">Fade 4s</option>
                  <option value="6">Fade 6s</option>
                  <option value="8">Fade 8s</option>
                </select>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setTab('lyrics')}>Lyrics</button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setTab('audio')}>EQ and Audio</button>
              </div>
            )}
          </div>
        )}
        {tab === 'lyrics' && (
          <div className="mobile-sheet-scroll">
            <PlayerLyricsDrawer track={cur} currentTimeSec={cur.currentTimeSec} isFullTrack={cur.isFullTrack} inline />
          </div>
        )}
        {tab === 'queue' && (
          <div className="mobile-sheet-scroll">
            <PlayerQueueDrawer queue={cur.queue} currentIndex={cur.queueIndex} inline />
          </div>
        )}
        {tab === 'audio' && (
          <div className="mobile-sheet-scroll">
            <PlayerEqDrawer eq={cur.eq ?? eqConfig} cur={cur} inline />
          </div>
        )}
        {tab === 'connect' && (
          <div className="mobile-sheet-scroll">
            <PlayerConnectDrawer
              cur={cur}
              selfPlayerId={selfPlayerId}
              jam={jam}
              onPauseLocal={onPauseLocal}
              inline
            />
          </div>
        )}
      </div>
    </div>
  );
}

export function MusicPreviewBar() {
  const cur = useMusicPreview();
  const likes = useMusicLikes();
  const offline = useMusicOffline();
  const abLoop = useAbLoop();
  const navigateTrack = useTrackNavigator();
  const navigate = useNavigate();
  const accentRgb = useArtAccent(cur?.coverUrl, cur ? `${cur.artist}-${cur.album ?? cur.title}` : 'muse');
  const miniTouchRef = useRef<{ x: number; y: number } | null>(null);
  const [idleConnectOpen, setIdleConnectOpen] = useState(false);
  const [connectInitialTab, setConnectInitialTab] = useState<'devices' | 'jam' | undefined>(undefined);
  const [carModeOpen, setCarModeOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const chordRef = useRef<{ key: string; at: number } | null>(null);
  const barArtSrc = cur?.coverUrl ? img(cur.coverUrl, { w: 120 }) : null;
  const [barArtFailed, onBarArtError] = useImageFailed(barArtSrc);

  const pauseLocal = () => {
    pauseMusicPlayback();
  };

  const applyJamControl = (jamSnap: JamSessionDto, ctrl: JamControlApplyOpts) => {
    if (ctrl.action === 'pause') {
      pauseMusicPlayback();
      return;
    }
    if (ctrl.action === 'seek') {
      if (typeof ctrl.positionSec === 'number') seekMusicPlayer(ctrl.positionSec);
      return;
    }
    if (!jamSnap.queue.length) {
      pauseMusicPlayback();
      return;
    }
    const idx = Math.max(0, Math.min(jamSnap.queue.length - 1, jamSnap.queueIndex));
    const target = jamSnap.queue[idx]!;
    const sameTrackLoaded = Boolean(
      previewState
      && previewState.key === target.key
      && (previewState.fileId ?? null) === (target.fileId ?? null)
      && activeDeckEl?.getAttribute('src'),
    );
    if (ctrl.action === 'play') {
      if (sameTrackLoaded && !ctrl.explicitIndexChange) {
        // Resume the already-loaded paused Jam track in-place without reloading from 0s.
        if (previewState) {
          setPreview({ ...previewState, queue: jamSnap.queue, queueIndex: idx });
        }
        if (previewState && !previewState.playing) void toggleCurrentPlayback();
        return;
      }
      void playMusicQueue(jamSnap.queue, idx, { startSec: jamSnap.positionSec });
      return;
    }
    if (ctrl.action === 'next' || ctrl.action === 'prev') {
      if (!sameTrackLoaded) {
        void playMusicQueue(jamSnap.queue, idx);
      } else if (jamSnap.playing && previewState && !previewState.playing) {
        void toggleCurrentPlayback();
      }
      return;
    }
    if (jamSnap.playing) {
      if (sameTrackLoaded) {
        if (previewState && !previewState.playing) void toggleCurrentPlayback();
      } else {
        void playMusicQueue(jamSnap.queue, idx, { startSec: jamSnap.positionSec });
      }
    } else {
      pauseMusicPlayback();
    }
  };

  const syncJamQueue = (jamSnap: JamSessionDto) => {
    syncExternalMusicQueue(jamSnap.queue, jamSnap.queueIndex, jamSnap.playing);
  };

  const handleRemoteConnectCommand = (cmd: ConnectCommand, fromUser?: string) => {
    if (cmd.action === 'transfer' || cmd.action === 'play') {
      if (cmd.queue?.length) {
        const idx = Math.max(0, Math.min(cmd.queue.length - 1, cmd.queueIndex ?? 0));
        // Pass positionSec directly into playMusicQueue so startQueueIndex verifies the playback
        // generation before seeking and superseded transfers never seek a newer track.
        void playMusicQueue(cmd.queue, idx, {
          startSec: typeof cmd.positionSec === 'number' && cmd.positionSec > 1 ? cmd.positionSec : undefined,
        });
        toast(`Playback transferred from ${fromUser || 'Muse Connect'}.`);
      } else if (previewState && !previewState.playing) {
        void toggleCurrentPlayback();
      }
    } else if (cmd.action === 'pause') {
      pauseLocal();
    } else if (cmd.action === 'resume') {
      if (previewState && !previewState.playing) void toggleCurrentPlayback();
    } else if (cmd.action === 'stop') {
      stopMusicPreview();
    } else if (cmd.action === 'next') {
      nextMusicTrack();
    } else if (cmd.action === 'prev') {
      prevMusicTrack();
    } else if (cmd.action === 'seek' && typeof cmd.positionSec === 'number') {
      seekMusicPlayer(cmd.positionSec);
    } else if (cmd.action === 'volume' && typeof cmd.volume === 'number') {
      setPlayerVolume(cmd.volume);
    } else if (cmd.action === 'mute' && typeof cmd.muted === 'boolean') {
      if (Boolean(previewState?.muted) !== cmd.muted) togglePlayerMute();
    }
  };

  const handleRemoteAnnounce = (ev: ConnectAnnounceEvent) => {
    activeAnnounceCount += 1;
    syncDeckVolumes();
    let released = false;
    const releaseDuck = () => {
      if (released) return;
      released = true;
      activeAnnounceCount = Math.max(0, activeAnnounceCount - 1);
      syncDeckVolumes();
    };

    const announceVol = typeof ev.volume === 'number' && Number.isFinite(ev.volume)
      ? Math.max(0, Math.min(1, ev.volume))
      : 0.85;
    const label = ev.text?.trim() || ev.title || 'Announcement';
    toast(`📢 ${ev.fromUser ? `${ev.fromUser}: ` : ''}${label}`);

    if (ev.audioUrl) {
      const clip = new Audio(ev.audioUrl);
      clip.volume = announceVol;
      clip.addEventListener('ended', releaseDuck, { once: true });
      clip.addEventListener('error', releaseDuck, { once: true });
      void clip.play().catch(releaseDuck);
      return;
    }
    if (ev.text?.trim() && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        if (ev.chime) playWebChime(announceVol);
        const utter = new SpeechSynthesisUtterance(ev.text.trim());
        utter.volume = announceVol;
        utter.onend = releaseDuck;
        utter.onerror = releaseDuck;
        window.speechSynthesis.speak(utter);
        return;
      } catch { /* fall through to chime/restore */ }
    }
    const chimeMs = playWebChime(announceVol);
    setTimeout(releaseDuck, chimeMs);
  };

  const { playerId: selfPlayerId } = useMuseConnectClient(cur, handleRemoteConnectCommand, handleRemoteAnnounce);

  const jam = useMuseJamController({
    cur,
    selfPlayerId,
    onApplyJamControl: applyJamControl,
    onSyncJamQueue: syncJamQueue,
    onInviteJoined: () => {
      setConnectInitialTab('jam');
      if (previewState) togglePlayerConnect(true);
      else setIdleConnectOpen(true);
    },
  });

  // Report local track transitions (natural track end, host Next/Prev/Play/Pause) back to the owning Jam session.
  const activeJamCode = jam.activeJam?.code;
  const activeJamTarget = jam.activeJam?.targetPlayerId;
  useEffect(() => {
    if (!cur || cur.loading) return;
    if (!activeJamCode || activeJamTarget !== selfPlayerId) return;
    jam.syncLocalPlayback({
      queueIndex: cur.queueIndex,
      playing: cur.playing,
      positionSec: cur.currentTimeSec,
    });
  }, [cur?.key, cur?.queueIndex, cur?.playing, cur?.loading, activeJamCode, activeJamTarget, selfPlayerId, jam.syncLocalPlayback]);

  const liked = cur ? isTrackLiked(likes, cur) : false;
  const hasQueue = cur ? cur.queue.length > 1 : false;
  const hasPrev = Boolean(cur && hasQueue && (cur.queueIndex > 0 || cur.currentTimeSec > 3));
  const hasNext = Boolean(cur && hasQueue && (cur.queueIndex + 1 < cur.queue.length || cur.repeat === 'all' || cur.shuffle));

  const pipSnap: MusicPipTrackSnapshot | null = cur
    ? {
        key: cur.key,
        title: cur.title,
        artist: cur.artist,
        album: cur.album ?? null,
        coverUrl: cur.coverUrl ?? null,
        playing: cur.playing,
        loading: cur.loading,
        error: cur.error ?? null,
        currentTimeSec: cur.currentTimeSec,
        durationSec: cur.durationSec,
        progress: cur.progress,
        liked,
        hasPrev,
        hasNext,
        shuffle: cur.shuffle,
        repeat: cur.repeat,
        volume: cur.volume,
        muted: cur.muted,
        qualityLabel: formatQualityLabel(cur),
        queueLength: cur.queue.length,
        queueIndex: cur.queueIndex,
        isLiveRadio: cur.isLiveRadio,
        accentRgb,
        artistMbid: cur.artistMbid ?? null,
        albumMbid: cur.albumMbid ?? null,
        mbid: cur.mbid ?? null,
      }
    : null;

  const miniPlayer = useMusicMiniPlayer(pipSnap, cur?.autoPip ?? playerPrefs.autoPip, {
    onTogglePlay: () => { void toggleCurrentPlayback(); },
    onPrev: () => prevMusicTrack(),
    onNext: () => nextMusicTrack(),
    onSeek: (sec) => seekMusicPlayer(sec),
    onToggleLike: () => { if (previewState) void toggleTrackLike(previewState); },
    onToggleShuffle: () => togglePlayerShuffle(),
    onCycleRepeat: () => cyclePlayerRepeat(),
    onSetVolume: (vol) => setPlayerVolume(vol),
    onToggleMute: () => togglePlayerMute(),
    onStop: () => stopMusicPreview(),
    onToggleAutoPip: () => togglePlayerAutoPip(),
    onNavigateEntity: (kind) => {
      if (previewState) void navigateTrack(previewState, kind);
    },
    onNavigatePath: (path) => {
      if (path.startsWith('/')) {
        togglePlayerStage(false);
        togglePlayerSheet(false);
        void navigate({ to: path as never });
      }
    },
  });

  const isOpen = Boolean(cur);
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(target.tagName) || target.getAttribute('role') === 'slider')) return;

      const lower = e.key.toLowerCase();
      const now = Date.now();
      if (chordRef.current && chordRef.current.key === 'g' && now - chordRef.current.at < 900) {
        chordRef.current = null;
        if (lower === 'a' && previewState) {
          e.preventDefault();
          void navigateTrack(previewState, 'album');
          return;
        }
        if (lower === 'r' && previewState) {
          e.preventDefault();
          void navigateTrack(previewState, 'artist');
          return;
        }
      }
      if (lower === 'g' && !e.shiftKey) {
        chordRef.current = { key: 'g', at: now };
        return;
      }

      if (e.key === '?' || (e.key === '/' && e.shiftKey)) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if (e.code === 'Space') {
        e.preventDefault();
        void toggleCurrentPlayback();
      } else if (e.key === 'ArrowLeft' && e.shiftKey) {
        e.preventDefault();
        prevMusicTrack();
      } else if (e.key === 'ArrowRight' && e.shiftKey) {
        e.preventDefault();
        nextMusicTrack();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (previewState) seekMusicPlayer(previewState.currentTimeSec - 10);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (previewState) seekMusicPlayer(previewState.currentTimeSec + 10);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (previewState) setPlayerVolume(previewState.volume + 0.05);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (previewState) setPlayerVolume(previewState.volume - 0.05);
      } else if (lower === 'n') {
        e.preventDefault();
        nextMusicTrack();
      } else if (lower === 'b') {
        e.preventDefault();
        prevMusicTrack();
      } else if (lower === 'l') {
        e.preventDefault();
        if (previewState) void toggleTrackLike(previewState);
      } else if (lower === 'q') {
        e.preventDefault();
        togglePlayerQueue();
      } else if (lower === 's') {
        e.preventDefault();
        togglePlayerShuffle();
      } else if (lower === 'r') {
        e.preventDefault();
        cyclePlayerRepeat();
      } else if (lower === 'm') {
        e.preventDefault();
        togglePlayerMute();
      } else if (lower === 'f') {
        e.preventDefault();
        togglePlayerStage();
      } else if (lower === 'p' && miniPlayer.supported) {
        e.preventDefault();
        void miniPlayer.toggleMiniPlayer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, miniPlayer.supported, miniPlayer.toggleMiniPlayer, navigateTrack]);

  // Allow `#/music?jam=CODE` invite drawer to render even when no local track is playing yet.
  if (!cur) {
    if (!idleConnectOpen) return null;
    return (
      <div className="preview-dock preview-dock-adaptive" style={{ ['--player-accent' as string]: accentRgb }}>
        <PlayerConnectDrawer
          cur={null}
          selfPlayerId={selfPlayerId}
          jam={jam}
          onPauseLocal={pauseLocal}
          initialTab={connectInitialTab}
          onClose={() => setIdleConnectOpen(false)}
        />
      </div>
    );
  }
  const analysis = cur.audioMeta?.analysis;
  const isCached = Boolean(cur.fileId && offline.cachedFileUrls[cur.fileId]);
  return (
    <>
      {miniPlayer.portal}
      {shortcutsOpen && <PlayerShortcutsModal onClose={() => setShortcutsOpen(false)} />}
      {carModeOpen && (
        <MusicCarModeOverlay
          track={{
            title: cur.title,
            artist: cur.artist,
            album: cur.album,
            coverUrl: cur.coverUrl,
            playing: cur.playing,
            loading: cur.loading,
            currentTimeSec: cur.currentTimeSec,
            durationSec: cur.durationSec,
            progress: cur.progress,
            shuffle: cur.shuffle,
            repeat: cur.repeat,
            queue: cur.queue,
            queueIndex: cur.queueIndex,
            isOfflineCached: isCached,
            isLiveRadio: cur.isLiveRadio,
            error: cur.error,
          }}
          liked={liked}
          onTogglePlay={() => void toggleCurrentPlayback()}
          onPrev={prevMusicTrack}
          onNext={nextMusicTrack}
          onSeek={seekMusicPlayer}
          onToggleLike={() => void toggleTrackLike(cur)}
          onToggleShuffle={togglePlayerShuffle}
          onCycleRepeat={cyclePlayerRepeat}
          onPlayQueue={(tracks, idx) => void playMusicQueue(tracks, idx ?? 0)}
          onClose={() => setCarModeOpen(false)}
        />
      )}
      {cur.stageOpen && (
        <MusicFullScreenStage
          cur={cur}
          accentRgb={accentRgb}
          liked={liked}
          miniPlayerSupported={miniPlayer.supported}
          miniPlayerOpen={miniPlayer.isOpen}
          onToggleMiniPlayer={() => void miniPlayer.toggleMiniPlayer()}
        />
      )}
      {cur.sheetOpen && (
        <MobilePlayerSheet
          cur={cur}
          accentRgb={accentRgb}
          liked={liked}
          selfPlayerId={selfPlayerId}
          jam={jam}
          onPauseLocal={pauseLocal}
          onOpenCarMode={() => { togglePlayerSheet(false); setCarModeOpen(true); }}
        />
      )}
      <div className="preview-dock preview-dock-adaptive" style={{ ['--player-accent' as string]: accentRgb }}>
        {cur.lyricsOpen && <PlayerLyricsDrawer track={cur} currentTimeSec={cur.currentTimeSec} isFullTrack={cur.isFullTrack} />}
        {cur.queueOpen && <PlayerQueueDrawer queue={cur.queue} currentIndex={cur.queueIndex} />}
        {cur.eqOpen && <PlayerEqDrawer eq={cur.eq ?? eqConfig} cur={cur} />}
        {cur.connectOpen && (
          <PlayerConnectDrawer
            cur={cur}
            selfPlayerId={selfPlayerId}
            jam={jam}
            onPauseLocal={pauseLocal}
            initialTab={connectInitialTab}
            onClose={() => togglePlayerConnect(false)}
          />
        )}
        <div
          className="mobile-mini-player"
          role="region"
          aria-label="Mobile music player"
          onTouchStart={(e) => {
            const t = e.touches[0];
            if (t) miniTouchRef.current = { x: t.clientX, y: t.clientY };
          }}
          onTouchEnd={(e) => {
            const start = miniTouchRef.current;
            const t = e.changedTouches[0];
            miniTouchRef.current = null;
            if (!start || !t) return;
            const dx = t.clientX - start.x;
            const dy = t.clientY - start.y;
            if (Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.3) {
              if (dx < 0 && hasNext) nextMusicTrack();
              else if (dx > 0 && hasPrev) prevMusicTrack();
            } else if (dy < -42 && Math.abs(dy) > Math.abs(dx) * 1.2) {
              togglePlayerSheet(true);
            }
          }}
        >
          <button
            type="button"
            className="mobile-mini-main"
            aria-label={`Expand player for ${cur.title}`}
            onClick={() => togglePlayerSheet(true)}
          >
            {barArtSrc && !barArtFailed ? (
              <img className="mobile-mini-art" src={barArtSrc} alt="" onError={onBarArtError} />
            ) : (
              <span className="mobile-mini-art preview-art-ph" aria-hidden="true">{cur.isLiveRadio ? '📻' : '♪'}</span>
            )}
            <span className="mobile-mini-text">
              <strong>{cur.title}</strong>
              <small className={cur.error ? 's-problem' : 'muted'}>
                {cur.error ?? `${cur.artist}${isCached ? ' · ↓ Offline' : ''}`}
              </small>
            </span>
          </button>
          <div className="mobile-mini-actions">
            <button
              type="button"
              className={`studio-heart-btn${liked ? ' is-liked' : ''}`}
              aria-pressed={liked}
              aria-label={liked ? `Unlike ${cur.title}` : `Like ${cur.title}`}
              onClick={() => void toggleTrackLike(cur)}
            >
              {liked ? '♥' : '♡'}
            </button>
            <button
              type="button"
              className="pill pill-white pill-sm"
              aria-label={cur.playing ? 'Pause' : 'Play'}
              onClick={() => void toggleCurrentPlayback()}
            >
              {cur.loading ? '…' : cur.playing ? '❚❚' : '▶'}
            </button>
          </div>
          <div className="mobile-mini-progress" aria-hidden="true">
            <div className="mobile-mini-progress-fill" style={{ width: `${Math.max(0, Math.min(100, cur.progress * 100))}%` }} />
          </div>
        </div>
        <div className="preview-bar" role="region" aria-label="Music player">
          <div className="player-head">
            {barArtSrc && !barArtFailed ? (
              <button
                type="button"
                className="preview-art-btn"
                onClick={() => (cur.isLiveRadio ? togglePlayerStage(true) : void navigateTrack(cur, 'album'))}
                title={cur.isLiveRadio ? 'Open Full-Screen Stage (F)' : cur.album ? `Go to album: ${cur.album}` : 'Go to album'}
                aria-label={cur.isLiveRadio ? 'Open Full-Screen Stage' : cur.album ? `Go to album ${cur.album}` : `Go to album for ${cur.title}`}
              >
                <img className="preview-art" src={barArtSrc} alt="" onError={onBarArtError} />
              </button>
            ) : (
              <button
                type="button"
                className="preview-art-btn preview-art preview-art-ph"
                onClick={() => (cur.isLiveRadio ? togglePlayerStage(true) : void navigateTrack(cur, 'album'))}
                title={cur.isLiveRadio ? 'Open Full-Screen Stage (F)' : 'Go to album'}
                aria-label={cur.isLiveRadio ? 'Open Full-Screen Stage' : `Go to album for ${cur.title}`}
              >
                {cur.isLiveRadio ? '📻' : '♪'}
              </button>
            )}
            <div className="preview-meta">
              <div className="preview-title-row">
                {cur.isLiveRadio ? (
                  <strong className="preview-title">{cur.title}</strong>
                ) : (
                  <button
                    type="button"
                    className="preview-title player-meta-link"
                    title={`Go to song: ${cur.title}`}
                    onClick={() => void navigateTrack(cur, 'song')}
                  >
                    {cur.title}
                  </button>
                )}
                <button
                  type="button"
                  className={`tag ${cur.isFullTrack ? 'tag-res' : ''} player-quality-tag`}
                  style={{ fontSize: 10 }}
                  title="Open Audio Engine and EQ"
                  onClick={togglePlayerEq}
                >
                  {formatQualityLabel(cur)}
                </button>
              </div>
              <small className={`preview-sub ${cur.error ? 's-problem' : 'muted'}`}>
                {cur.error ? (
                  cur.error
                ) : cur.isLiveRadio ? (
                  `${cur.artist}${hasQueue ? ` · ${cur.queueIndex + 1}/${cur.queue.length}` : ''}`
                ) : (
                  <>
                    <ArtistCreditsLinks track={cur} />
                    {cur.album && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="player-meta-link"
                          title={`Go to album: ${cur.album}`}
                          onClick={() => void navigateTrack(cur, 'album')}
                        >
                          {cur.album}
                        </button>
                      </>
                    )}
                    {hasQueue ? ` · ${cur.queueIndex + 1}/${cur.queue.length}` : ''}
                  </>
                )}
              </small>
            </div>
            <div className="player-head-actions">
              <button
                type="button"
                className={`player-btn${liked ? ' is-liked' : ''}`}
                aria-pressed={liked}
                aria-label={liked ? `Remove ${cur.title} from Liked Songs` : `Save ${cur.title} to Liked Songs`}
                title={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                onClick={() => void toggleTrackLike(cur)}
              >
                <PlayerGlyph name={liked ? 'heartFilled' : 'heart'} />
              </button>
              <PlayerTrackMenu track={cur} placement="up" />
              {miniPlayer.supported && (
                <button
                  type="button"
                  className="player-btn"
                  aria-pressed={miniPlayer.isOpen}
                  aria-label={miniPlayer.isDesktop ? 'Toggle Desktop Mini Player (P)' : 'Toggle Picture-in-Picture Mini Player (P)'}
                  title={miniPlayer.isDesktop
                    ? 'Desktop Mini Player (P · auto-opens when minimized)'
                    : `Picture-in-Picture Mini Player (P) · ${miniPlayer.autoPipStatus.hint}`}
                  onClick={() => void miniPlayer.toggleMiniPlayer()}
                >
                  <PlayerGlyph name="pip" />
                </button>
              )}
              <button type="button" className="player-btn" aria-label="Full-Screen Stage (F)" title="Full-Screen Stage (F)" onClick={() => togglePlayerStage(true)}>
                <PlayerGlyph name="expand" />
              </button>
              <button type="button" className="player-btn" aria-label="Close player" title="Close player" onClick={stopMusicPreview}>
                <PlayerGlyph name="close" />
              </button>
            </div>
          </div>
          <div className="preview-scrub">
            <span className="preview-time">{fmtClock(cur.currentTimeSec)}</span>
            <WaveformScrubber
              peaks={analysis?.waveformPeaks}
              seed={cur.key}
              currentTimeSec={cur.currentTimeSec}
              durationSec={cur.durationSec}
              introEndSec={analysis?.introEndSec}
              outroStartSec={analysis?.outroStartSec}
              showFadeCues={cur.crossfadeSec === 'sweet'}
              abLoop={abLoop}
              onSetLoopA={setAbLoopPointA}
              onSetLoopB={setAbLoopPointB}
              accentRgb={accentRgb}
              disabled={Boolean(cur.error)}
              height={26}
              onSeek={seekMusicPlayer}
            />
            <span className="preview-time">{fmtClock(cur.durationSec)}</span>
          </div>
          <div className="player-transport-row">
            <div className="player-side">
              {cur.isFullTrack && (
                <select
                  className="player-xfade-select"
                  aria-label="Track transition crossfade"
                  title="Gapless preload, adaptive Sweet Fades, or smooth crossfade duration"
                  value={String(cur.crossfadeSec)}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPlayerCrossfade(v === 'sweet' ? 'sweet' : (Number(v) as CrossfadeMode));
                  }}
                >
                  <option value="0">Gapless</option>
                  <option value="sweet">Sweet Fades</option>
                  <option value="2">Fade 2s</option>
                  <option value="4">Fade 4s</option>
                  <option value="6">Fade 6s</option>
                  <option value="8">Fade 8s</option>
                </select>
              )}
            </div>
            <div className="player-transport">
              {hasQueue && (
                <button
                  type="button"
                  className="player-btn"
                  aria-pressed={cur.shuffle}
                  aria-label={cur.shuffle ? 'Disable shuffle' : 'Enable shuffle'}
                  title={cur.shuffle ? 'Shuffle on' : 'Shuffle off'}
                  onClick={togglePlayerShuffle}
                >
                  <PlayerGlyph name="shuffle" />
                </button>
              )}
              {hasQueue && (
                <button type="button" className="player-btn" aria-label="Previous track" title="Previous track" disabled={!hasPrev} onClick={prevMusicTrack}>
                  <PlayerGlyph name="prev" />
                </button>
              )}
              <button
                type="button"
                className="player-play"
                aria-label={cur.playing ? 'Pause' : cur.error ? 'Retry' : 'Play'}
                title={cur.error ? 'Retry' : 'Play or pause (Space)'}
                onClick={() => void toggleCurrentPlayback()}
              >
                {cur.loading ? '…' : <PlayerGlyph name={cur.playing ? 'pause' : cur.error ? 'retry' : 'play'} size={18} />}
              </button>
              {hasQueue && (
                <button type="button" className="player-btn" aria-label="Next track" title="Next track" disabled={!hasNext} onClick={nextMusicTrack}>
                  <PlayerGlyph name="next" />
                </button>
              )}
              <button
                type="button"
                className="player-btn"
                aria-pressed={cur.repeat !== 'off'}
                aria-label={`Repeat: ${cur.repeat}`}
                title={`Repeat: ${cur.repeat}`}
                onClick={cyclePlayerRepeat}
              >
                <PlayerGlyph name="repeat" />
                {cur.repeat === 'one' && <span className="player-btn-badge">1</span>}
              </button>
            </div>
            <div className="player-side player-side-end">
              <span className="player-volume-wrap">
                <button
                  type="button"
                  className="player-btn"
                  aria-label={cur.muted ? 'Unmute (M)' : 'Mute (M)'}
                  title={cur.muted ? 'Unmute (M)' : 'Mute (M)'}
                  onClick={togglePlayerMute}
                >
                  <PlayerGlyph name={cur.muted || cur.volume === 0 ? 'volumeMuted' : cur.volume < 0.5 ? 'volumeLow' : 'volume'} />
                </button>
                <input
                  type="range"
                  aria-label="Player volume"
                  className="player-volume-range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={cur.muted ? 0 : cur.volume}
                  onChange={(e) => setPlayerVolume(Number(e.target.value))}
                />
              </span>
            </div>
          </div>
          <div className="player-tools">
            <button type="button" className="player-chip" aria-pressed={cur.queueOpen} onClick={togglePlayerQueue}>
              Queue{cur.queue.length > 1 ? ` · ${cur.queue.length}` : ''}
            </button>
            <button type="button" className="player-chip" aria-pressed={cur.lyricsOpen} onClick={togglePlayerLyrics}>
              Lyrics
            </button>
            <button type="button" className={`player-chip${isEqActive(cur.eq ?? eqConfig) || cur.playbackRate !== 1 ? ' is-on' : ''}`} aria-pressed={Boolean(cur.eqOpen)} onClick={togglePlayerEq}>
              EQ{cur.playbackRate !== 1 ? ` · ${cur.playbackRate}×` : ''}
            </button>
            <PlayerSleepTimerMenu placement="up" variant="chip" />
            <button type="button" className="player-chip" aria-pressed={Boolean(cur.connectOpen)} title="Multi-room speakers, Muse Connect and Jam" onClick={() => togglePlayerConnect()}>
              Devices
            </button>
            <button
              type="button"
              className="player-chip"
              aria-pressed={carModeOpen}
              title="Car / Driving Mode (large high-contrast controls and screen wake lock)"
              onClick={() => setCarModeOpen(true)}
            >
              Car
            </button>
            <button
              type="button"
              className="player-chip"
              aria-pressed={shortcutsOpen}
              title="Keyboard shortcuts (?)"
              onClick={() => setShortcutsOpen(true)}
            >
              ?
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

// ---------- 1B. Smart Music Auto-Mixes Shelf (Play in-app & sync to Plex / Jellyfin / Navidrome) ----------
type SmartMixTrack = {
  workId: string;
  unitId: string | null;
  fileId: string;
  mbid: string | null;
  albumMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  coverUrl: string | null;
  lengthMs: number | null;
  audioFormat: string | null;
};

type SmartMusicMix = {
  slug: 'forgotten-favorites' | 'unplayed-albums' | 'new-arrivals' | 'lossless-showcase';
  title: string;
  description: string;
  trackCount: number;
  artwork: string[];
  tracks: SmartMixTrack[];
};

type SmartMixAutoSyncCfg = {
  enabled: boolean;
  slugs: SmartMusicMix['slug'][];
  everyHours: number;
  lastRunAt: string | null;
  lastSummary: string | null;
};

export function MusicMixesShelf() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data: liveData, error: mixesError } = useApi<{ mixes: SmartMusicMix[]; hasMediaServers: boolean }>('/music/mixes', ['activity']);
  const [cachedMixes, setCachedMixes] = useState<{ mixes: SmartMusicMix[]; hasMediaServers: boolean } | null>(() => {
    if (typeof window === 'undefined') return null;
    try { return JSON.parse(window.localStorage.getItem(MIXES_CACHE_KEY) || 'null'); } catch { return null; }
  });
  useEffect(() => {
    if (!liveData?.mixes?.length || typeof window === 'undefined') return;
    setCachedMixes(liveData);
    try { window.localStorage.setItem(MIXES_CACHE_KEY, JSON.stringify(liveData)); } catch { /* quota */ }
  }, [liveData]);
  const data = liveData ?? (mixesError ? cachedMixes : undefined);
  const usingOfflineMixes = Boolean(!liveData && mixesError && cachedMixes?.mixes.length);
  const { data: autoSync, setData: setAutoSync } = useApi<SmartMixAutoSyncCfg>(admin && data?.hasMediaServers ? '/settings/music-mixes' : null);
  const [syncingSlugs, setSyncingSlugs] = useState<ReadonlySet<string>>(() => new Set());
  const [savingAuto, setSavingAuto] = useState(false);
  if (!data?.mixes.length) return null;

  const updateAutoSync = async (patch: Partial<Pick<SmartMixAutoSyncCfg, 'enabled' | 'everyHours'>>) => {
    setSavingAuto(true);
    try {
      const next = await api<SmartMixAutoSyncCfg>('/settings/music-mixes', { method: 'PUT', json: patch });
      setAutoSync(next);
      toast(next.enabled ? `Smart Mix auto-sync enabled (every ${next.everyHours === 24 ? 'day' : next.everyHours === 168 ? 'week' : `${next.everyHours}h`}).` : 'Smart Mix auto-sync paused.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingAuto(false);
    }
  };

  const playMix = (mix: SmartMusicMix) => {
    const queue: PlayableTrack[] = mix.tracks.map((t) => ({
      key: `mix-${mix.slug}-${t.fileId}`,
      title: t.title,
      artist: t.artistName,
      album: t.albumTitle,
      coverUrl: t.coverUrl,
      fileId: t.fileId,
      durationMs: t.lengthMs,
    }));
    void playMusicQueue(queue, 0);
  };

  const syncMix = async (mix: SmartMusicMix) => {
    setSyncingSlugs((prev) => {
      const next = new Set(prev);
      next.add(mix.slug);
      return next;
    });
    try {
      const r = await api<{ synced: number; servers: string[]; error?: string }>(`/music/mixes/${mix.slug}/sync`, { method: 'POST' });
      if (r.synced > 0 && r.error) {
        toast(`Synced “Muse Mix: ${mix.title}” to ${r.servers.join(', ')}, but failed on another server: ${r.error}`);
      } else if (r.synced > 0) {
        toast(`Synced “Muse Mix: ${mix.title}” to ${r.servers.join(', ')}.`);
      } else if (r.error) {
        toast(`Couldn’t sync mix: ${r.error}`);
      } else {
        toast('No matching tracks found on connected Plex, Jellyfin, or Navidrome servers yet.');
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncingSlugs((prev) => {
        const next = new Set(prev);
        next.delete(mix.slug);
        return next;
      });
    }
  };

  return (
    <section className="shelf" aria-label="Smart mixes">
      <div className="shelf-head">
        <div>
          <div className="toolbar" style={{ gap: 8 }}>
            <h2 style={{ margin: 0 }}>Smart mixes</h2>
            {usingOfflineMixes && <span className="tag">Offline snapshot</span>}
          </div>
          <span className="muted" style={{ fontSize: 13 }}>Built from your library and listening history</span>
        </div>
        {admin && data.hasMediaServers && autoSync && (
          <div className="mix-autosync-bar">
            <label className="switch" style={{ fontSize: 13 }}>
              <input
                type="checkbox"
                checked={autoSync.enabled}
                disabled={savingAuto}
                onChange={(e) => void updateAutoSync({ enabled: e.target.checked })}
              />
              <span>Auto-sync playlists</span>
            </label>
            {autoSync.enabled && (
              <select
                aria-label="Smart Mix auto-sync frequency"
                value={autoSync.everyHours}
                disabled={savingAuto}
                onChange={(e) => void updateAutoSync({ everyHours: Number(e.target.value) })}
              >
                <option value={24}>Daily</option>
                <option value={72}>Every 3 days</option>
                <option value={168}>Weekly</option>
              </select>
            )}
          </div>
        )}
      </div>
      <div className="mix-grid">
        {data.mixes.map((mix) => (
          <article key={mix.slug} className="panel mix-card">
            <div className={`mix-mosaic${mix.artwork.length >= 4 ? ' mix-mosaic-4' : ''}`} aria-hidden="true">
              {mix.artwork.length >= 4 ? (
                mix.artwork.slice(0, 4).map((u, i) => <img key={i} src={img(u, { w: 200 })} alt="" loading="lazy" />)
              ) : mix.artwork[0] ? (
                <img src={img(mix.artwork[0], { w: 300 })} alt="" loading="lazy" />
              ) : (
                <div className="mix-mosaic-empty"><Icon.disc /></div>
              )}
            </div>
            <div className="mix-body">
              <div className="mix-head">
                <h3>{mix.title}</h3>
                <span className="muted" style={{ fontSize: 12 }}>{mix.trackCount} {mix.trackCount === 1 ? 'track' : 'tracks'}</span>
              </div>
              <p className="muted mix-desc">{mix.description}</p>
              <div className="row-actions" style={{ marginTop: 'auto' }}>
                <button type="button" className="pill pill-white pill-sm" onClick={() => playMix(mix)}>
                  <Icon.play /> Play mix
                </button>
                {admin && data.hasMediaServers && (
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={syncingSlugs.has(mix.slug)}
                    onClick={() => void syncMix(mix)}
                  >
                    {syncingSlugs.has(mix.slug) ? 'Syncing…' : 'Sync to servers'}
                  </button>
                )}
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

// ---------- 2. New Release Radar Shelf ----------
type RadarItem = MusicCardData & { source: 'library' | 'listenbrainz'; upcoming: boolean };

export function MusicRadarShelf() {
  const { data } = useApi<{ releases: RadarItem[]; artistCount: number }>('/music/radar');
  if (!data?.releases.length) return null;
  return (
    <Shelf title="New from your artists">
      {data.releases.slice(0, 16).map((r) => (
        <MusicCardTile
          key={r.mbid}
          item={r}
          sub={[r.artistName, r.upcoming ? `Coming ${r.releaseDate}` : r.releaseDate, r.primaryType !== 'Album' ? r.primaryType : null].filter(Boolean).join(' · ')}
        />
      ))}
    </Shelf>
  );
}

// ---------- 2B. Artist Concerts & Library Tour Radar ----------
export type ConcertEvent = {
  mbid: string;
  name: string;
  type: string | null;
  date: string | null;
  endDate: string | null;
  time: string | null;
  cancelled: boolean;
  venue: string | null;
  address: string | null;
  city: string | null;
  upcoming: boolean;
};

type LibraryConcert = ConcertEvent & {
  artistMbid: string;
  artistName: string;
  artistWorkId: string;
  artistImage: string | null;
};

function splitConcertDate(iso: string | null): { mon: string; day: string; year: string } {
  if (!iso) return { mon: 'TBA', day: '—', year: '' };
  const parsed = Date.parse(iso.length === 10 ? `${iso}T12:00:00Z` : iso);
  if (!Number.isFinite(parsed)) return { mon: iso.slice(0, 4), day: '', year: '' };
  const d = new Date(parsed);
  return {
    mon: d.toLocaleDateString(undefined, { month: 'short' }).toUpperCase(),
    day: String(d.getDate()),
    year: String(d.getFullYear()),
  };
}

export function ArtistConcertsBand({ mbid, artistName }: { mbid: string; artistName: string }) {
  const { data } = useApi<{ artistMbid: string; upcomingCount: number; upcoming: ConcertEvent[] }>(`/music/artist/${mbid}/events`);
  const shows = (data?.upcoming ?? []).slice(0, 10);
  if (!shows.length) return null;
  return (
    <section className="title-band" aria-labelledby="concerts-heading">
      <div className="band-head">
        <div className="band-title-group">
          <div className="band-title-row">
            <h2 id="concerts-heading">Upcoming shows</h2>
            <span className="band-meta muted">{data?.upcomingCount ?? shows.length} scheduled for {artistName}</span>
          </div>
        </div>
      </div>
      <ul className="concert-list">
        {shows.map((s) => {
          const dt = splitConcertDate(s.date);
          return (
            <li key={s.mbid} className={`concert-row${s.cancelled ? ' concert-cancelled' : ''}`}>
              <div className="concert-date-badge" aria-hidden="true">
                <span className="concert-mon">{dt.mon}</span>
                <strong className="concert-day">{dt.day}</strong>
              </div>
              <div className="concert-info">
                <strong className="concert-name">
                  {s.name}
                  {s.cancelled && <span className="tag" style={{ marginLeft: 8 }}>Cancelled</span>}
                </strong>
                <span className="muted concert-where">
                  {[s.venue, s.city, s.time].filter(Boolean).join(' · ') || s.date || 'Date TBA'}
                </span>
              </div>
              {s.type && <span className="tag">{s.type}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

type ConcertAlertCfg = {
  enabled: boolean;
  city: string;
  country: string;
  lastCheckedAt: string | null;
  lastMatches: number;
};

export function MusicConcertsShelf() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data } = useApi<{ shows: LibraryConcert[]; artistsChecked: number }>('/music/concerts');
  const { data: alertCfg, setData: setAlertCfg } = useApi<ConcertAlertCfg>(admin ? '/settings/music-concerts' : null);
  const [city, setCity] = useState('');
  const [country, setCountry] = useState('');
  const [alertOpen, setAlertOpen] = useState(false);
  const [savingAlert, setSavingAlert] = useState(false);

  useEffect(() => {
    if (!alertCfg) return;
    setCity(alertCfg.city);
    setCountry(alertCfg.country);
  }, [alertCfg]);

  const saveAlerts = async (patch: Partial<Pick<ConcertAlertCfg, 'enabled' | 'city' | 'country'>>) => {
    setSavingAlert(true);
    try {
      const next = await api<ConcertAlertCfg>('/settings/music-concerts', { method: 'PUT', json: patch });
      setAlertCfg(next);
      toast(next.enabled ? `Concert alerts active${next.city ? ` for ${next.city}` : ''}.` : 'Concert alerts paused.');
    } catch (e) { toast((e as Error).message); } finally { setSavingAlert(false); }
  };

  const checkAlertsNow = async () => {
    setSavingAlert(true);
    try {
      const r = await api<{ checkedArtists: number; newAlerts: number }>('/music/concerts/check-now', { method: 'POST' });
      toast(r.newAlerts > 0 ? `Found ${r.newAlerts} new concert ${r.newAlerts === 1 ? 'alert' : 'alerts'} across ${r.checkedArtists} artists.` : `Checked ${r.checkedArtists} artists — no new shows matched.`);
    } catch (e) { toast((e as Error).message); } finally { setSavingAlert(false); }
  };

  if (!data?.shows.length && !alertCfg?.enabled) return null;
  return (
    <section className="shelf" aria-label="Live shows from your artists">
      <div className="shelf-head">
        <div>
          <h2>Live shows from your artists</h2>
          <span className="muted" style={{ fontSize: 13 }}>
            Upcoming concerts from your music library
            {alertCfg?.enabled ? ` · Alerts on${alertCfg.city ? ` (${alertCfg.city})` : ''}` : ''}
          </span>
        </div>
        {admin && alertCfg && (
          <div className="toolbar" style={{ gap: 8 }}>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => setAlertOpen((v) => !v)}>
              {alertOpen ? 'Hide alerts' : alertCfg.enabled ? 'Concert alerts: On' : 'Concert alerts'}
            </button>
          </div>
        )}
      </div>
      {admin && alertOpen && alertCfg && (
        <div className="playlist-create-bar" style={{ marginInline: 0 }}>
          <input placeholder="City (optional, e.g. Austin)" value={city} onChange={(e) => setCity(e.target.value)} />
          <input placeholder="Country (optional, e.g. US)" value={country} onChange={(e) => setCountry(e.target.value)} />
          <button
            type="button"
            className="pill pill-white pill-sm"
            disabled={savingAlert}
            onClick={() => void saveAlerts({ enabled: true, city, country })}
          >
            {savingAlert ? 'Saving…' : 'Save and enable'}
          </button>
          {alertCfg.enabled && (
            <button type="button" className="pill pill-glass pill-sm" disabled={savingAlert} onClick={() => void saveAlerts({ enabled: false })}>
              Pause
            </button>
          )}
          <button type="button" className="pill pill-glass pill-sm" disabled={savingAlert} onClick={() => void checkAlertsNow()}>
            Check now
          </button>
        </div>
      )}
      {data?.shows && data.shows.length > 0 && (
        <div className="concerts-grid">
          {data.shows.slice(0, 8).map((s) => {
            const dt = splitConcertDate(s.date);
            return (
              <Link key={`${s.artistMbid}-${s.mbid}`} to="/music/artist/$mbid" params={{ mbid: s.artistMbid }} className="panel concert-card">
                <div className="concert-date-badge" aria-hidden="true">
                  <span className="concert-mon">{dt.mon}</span>
                  <strong className="concert-day">{dt.day}</strong>
              </div>
              <div className="concert-info">
                <strong className="concert-artist">{s.artistName}</strong>
                <span className="concert-name">{s.name}</span>
                <span className="muted concert-where">{[s.venue, s.city].filter(Boolean).join(' · ') || s.date}</span>
              </div>
              </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}

// ---------- 3. Smart Single → Album Folding Banners ----------
type FoldableAlbum = {
  albumMbid: string; albumTitle: string; artistName: string; artistMbid: string | null;
  year: number | null; coverUrl: string; songCount: number; ownedFileCount: number;
  songs: { workId: string; title: string; mbid: string | null; hasFile: boolean }[];
};

export function FoldSuggestionsBanner() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, reload } = useApi<{ items: FoldableAlbum[] }>('/music/fold-suggestions', ['activity']);
  const [busy, setBusy] = useState<string>();
  const items = data?.items.filter((i) => i.songCount >= 2) ?? [];
  if (!admin || !items.length) return null;

  const complete = async (a: FoldableAlbum) => {
    setBusy(a.albumMbid);
    try {
      const r = await api<{ foldedSongs: number }>(`/music/albums/${a.albumMbid}/complete`, { method: 'POST' });
      toast(`Added full album “${a.albumTitle}” and folded ${r.foldedSongs} individual songs.`);
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  return (
    <section className="panel fold-banner" aria-label="Complete the album suggestions">
      <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
        <strong>Complete the album</strong>
        <span className="muted" style={{ fontSize: 13 }}>You added several songs from these albums — grab the full album and fold them cleanly.</span>
      </div>
      <ul className="rows">
        {items.slice(0, 4).map((a) => (
          <li key={a.albumMbid} className="row">
            <img className="row-poster" src={img(a.coverUrl)} alt="" style={{ width: 44, height: 44, objectFit: 'cover' }} />
            <div className="row-main">
              <Link to="/music/album/$mbid" params={{ mbid: a.albumMbid }} className="row-title">{a.albumTitle}{a.year ? ` (${a.year})` : ''}</Link>
              <small className="muted">{a.artistName} · {a.songCount} individual songs in library</small>
            </div>
            <button className="pill pill-white pill-sm" disabled={busy === a.albumMbid} onClick={() => void complete(a)}>
              {busy === a.albumMbid ? 'Completing…' : 'Get full album'}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CompleteAlbumBanner({ albumMbid, albumTitle, songCount, onDone }: {
  albumMbid: string; albumTitle: string; songCount: number; onDone: () => void;
}) {
  const me = useMe();
  const [busy, setBusy] = useState(false);
  if (!canDo(me, 'admin') || songCount < 1) return null;
  const run = async () => {
    setBusy(true);
    try {
      const r = await api<{ foldedSongs: number }>(`/music/albums/${albumMbid}/complete`, { method: 'POST' });
      toast(`Added “${albumTitle}” and folded ${r.foldedSongs} individual ${r.foldedSongs === 1 ? 'song' : 'songs'}.`);
      void reloadLibrary();
      onDone();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="panel" style={{ margin: '1rem 0', padding: '0.9rem 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
      <div>
        <strong>You already have {songCount} individual {songCount === 1 ? 'song' : 'songs'} from this album</strong>
        <p className="muted" style={{ margin: '0.2rem 0 0', fontSize: 13 }}>Upgrade to the full album to download the remaining tracks and fold your existing files together without duplicates.</p>
      </div>
      <button className="pill pill-white" disabled={busy} onClick={() => void run()}>
        {busy ? 'Upgrading…' : 'Get the rest of this album'}
      </button>
    </div>
  );
}

// ---------- 4. Song Credits & Lyrics (LRCLIB) ----------
type SongCredit = { role: string; artistName: string; artistMbid: string };
type LyricsRes = { found: boolean; instrumental?: boolean; plainLyrics: string | null; syncedLyrics: string | null };

export function SongLyricsAndCredits({ artistName, title, albumTitle, lengthMs, credits }: {
  artistName: string; title: string; albumTitle?: string | null; lengthMs?: number | null; credits: SongCredit[];
}) {
  const [open, setOpen] = useState(false);
  const [syncedView, setSyncedView] = useState(true);
  const player = useMusicPreview();
  const isPlayingThis = Boolean(
    player && player.title.toLowerCase() === title.toLowerCase() && player.artist.toLowerCase() === artistName.toLowerCase(),
  );
  const qs = new URLSearchParams({
    artist: artistName,
    title,
    ...(albumTitle ? { album: albumTitle } : {}),
    ...(lengthMs ? { duration: String(Math.round(lengthMs / 1000)) } : {}),
  }).toString();
  const { data: lyrics, error: lyricsError, reload: reloadLyrics } = useApi<LyricsRes>(open ? `/music/lyrics?${qs}` : null);
  useEffect(() => { setOpen(false); }, [artistName, title]);

  const isFullTrackPlayingThis = isPlayingThis && Boolean(player?.isFullTrack);
  const parsedLrc = useMemo(() => parseLrc(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);
  const activeIdx = useMemo(() => {
    if (!isFullTrackPlayingThis || !player || !parsedLrc.length) return -1;
    let idx = -1;
    for (let i = 0; i < parsedLrc.length; i++) {
      if (parsedLrc[i]!.timeSec <= player.currentTimeSec + 0.25) idx = i;
      else break;
    }
    return idx;
  }, [isFullTrackPlayingThis, player?.currentTimeSec, parsedLrc]);
  const activeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (isFullTrackPlayingThis && activeIdx >= 0) activeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [isFullTrackPlayingThis, activeIdx]);

  const showKaraoke = syncedView && parsedLrc.length > 0;
  const plainText = lyrics?.plainLyrics ?? lyrics?.syncedLyrics ?? null;

  return (
    <section className="title-band" aria-label="Lyrics and credits">
      <div className="song-extras-grid">
        <div className="panel song-lyrics-card">
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <div>
              <h3 style={{ margin: '0.15rem 0 0' }}>Lyrics</h3>
            </div>
            <div className="row-actions">
              {open && parsedLrc.length > 0 && lyrics?.plainLyrics && (
                <button className="pill pill-glass pill-sm" aria-pressed={syncedView} onClick={() => setSyncedView((v) => !v)}>
                  {syncedView ? 'Plain text' : 'Synced karaoke'}
                </button>
              )}
              <button className="pill pill-glass pill-sm" onClick={() => setOpen((v) => !v)}>
                {open ? 'Hide lyrics' : 'Load lyrics'}
              </button>
            </div>
          </div>
          {!open ? (
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>Fetch live synced karaoke or plain-text lyrics from LRCLIB (keyless).</p>
          ) : lyricsError ? (
            <div className="toolbar" style={{ justifyContent: 'space-between', gap: '0.75rem' }}>
              <p className="s-problem" style={{ margin: 0 }}>{lyricsError}</p>
              <button type="button" className="pill pill-glass pill-sm" onClick={reloadLyrics}>Retry</button>
            </div>
          ) : !lyrics ? (
            <p className="muted" style={{ margin: 0 }}>Searching LRCLIB…</p>
          ) : lyrics.instrumental ? (
            <p className="muted" style={{ margin: 0 }}>Instrumental track.</p>
          ) : showKaraoke ? (
            <div className="karaoke-list karaoke-list-inline">
              {parsedLrc.map((line, i) => (
                <button
                  key={`${line.timeSec}-${i}`}
                  ref={i === activeIdx ? activeRef : undefined}
                  type="button"
                  className={`karaoke-line${i === activeIdx ? ' active' : i < activeIdx && activeIdx >= 0 ? ' past' : ''}`}
                  onClick={() => isPlayingThis && player?.isFullTrack && seekMusicPlayer(line.timeSec)}
                  title={isPlayingThis && player?.isFullTrack ? `Jump to ${fmtClock(line.timeSec)}` : fmtClock(line.timeSec)}
                >
                  <span className="karaoke-ts">{fmtClock(line.timeSec)}</span>
                  <span>{line.text}</span>
                </button>
              ))}
            </div>
          ) : !plainText ? (
            <p className="muted" style={{ margin: 0 }}>No lyrics found on LRCLIB for this recording.</p>
          ) : (
            <pre className="lyrics-box">{plainText}</pre>
          )}
        </div>

        {credits.length > 0 && (
          <div className="panel song-credits-card">
            <h3 style={{ margin: '0.15rem 0 0.75rem' }}>Credits</h3>
            <dl className="credits-list">
              {[...Map.groupBy(credits, (c) => c.role).entries()].slice(0, 12).map(([role, people]) => (
                <div key={role} className="credit-row">
                  <dt>{role}</dt>
                  <dd>
                    {people.map((p, idx) => (
                      <span key={`${p.artistMbid}-${idx}`}>
                        {idx > 0 && ', '}
                        <Link to="/music/artist/$mbid" params={{ mbid: p.artistMbid }}>{p.artistName}</Link>
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>
    </section>
  );
}

// ---------- 5. Playlist Import Panel (M3U / Text / Public URL) ----------
type ImportHit = {
  query: { artist: string; title: string };
  match: (MusicCardData & { albumTitle: string | null; albumMbid: string | null; lengthMs: number | null }) | null;
};

export function PlaylistImportPanel() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [addingAll, setAddingAll] = useState(false);
  const [res, setRes] = useState<{ title: string | null; totalParsed: number; processed: number; matchedCount: number; items: ImportHit[] }>();
  const [addedMbids, setAddedMbids] = useState<Set<string>>(new Set());
  const [requestedMbids, setRequestedMbids] = useState<Set<string>>(new Set());

  const runImport = async () => {
    const val = input.trim();
    if (!val) return;
    const isUrl = /^https?:\/\//i.test(val) && !val.includes('\n');
    if (isUrl && !admin) {
      toast('Only admins can import playlists by URL. Paste M3U text or “Artist - Song” lines instead.');
      return;
    }
    setBusy(true);
    setRes(undefined);
    try {
      const data = await api<NonNullable<typeof res>>('/music/playlists/import', { json: isUrl ? { url: val } : { text: val } });
      setRes(data);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addOne = async (m: NonNullable<ImportHit['match']>): Promise<boolean> => {
    try {
      if (admin) {
        await api('/music/tracks', {
          json: { mbid: m.mbid, title: m.title, artistName: m.artistName, artistMbid: m.artistMbid, albumTitle: m.albumTitle, albumMbid: m.albumMbid, year: m.year, lengthMs: m.lengthMs },
        });
        setAddedMbids((s) => new Set(s).add(m.mbid));
      } else {
        const r = await api<{ status?: string }>('/requests/music', { json: { type: 'track', mbid: m.mbid, title: m.title, artistName: m.artistName ?? undefined, albumTitle: m.albumTitle ?? undefined, albumMbid: m.albumMbid ?? undefined, year: m.year ?? null } });
        if (r?.status === 'approved') {
          setAddedMbids((s) => new Set(s).add(m.mbid));
        } else {
          setRequestedMbids((s) => new Set(s).add(m.mbid));
        }
      }
      void reloadLibrary();
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    }
  };

  const addAll = async () => {
    const todo = (res?.items ?? []).map((i) => i.match).filter((m): m is NonNullable<ImportHit['match']> => Boolean(m && !m.inLibrary && !addedMbids.has(m.mbid) && !requestedMbids.has(m.mbid)));
    if (!todo.length) return;
    setAddingAll(true);
    let ok = 0;
    for (const m of todo) {
      if (await addOne(m)) ok++;
    }
    setAddingAll(false);
    if (ok > 0) {
      toast(
        ok === todo.length
          ? `${admin ? 'Added' : 'Requested'} ${ok} ${ok === 1 ? 'song' : 'songs'} from playlist.`
          : `${admin ? 'Added' : 'Requested'} ${ok} of ${todo.length} songs from playlist.`,
      );
    }
  };

  if (!open) {
    return (
      <div className="panel" style={{ padding: '0.85rem 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
        <div>
          <strong>Import a playlist</strong>
          <p className="muted" style={{ margin: '0.15rem 0 0', fontSize: 13 }}>
            {admin
              ? 'Paste M3U text, “Artist - Song” lines, or a public Spotify / Apple Music playlist link to match and add individual songs.'
              : 'Paste M3U text or “Artist - Song” lines to match and request individual songs.'}
          </p>
        </div>
        <button className="pill pill-glass" onClick={() => setOpen(true)}><Icon.plus /> Import playlist</button>
      </div>
    );
  }

  return (
    <section className="panel" style={{ padding: '1.1rem 0', display: 'grid', gap: '0.85rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between' }}>
        <strong>Import a playlist</strong>
        <button className="link-btn" onClick={() => setOpen(false)}>Close</button>
      </div>
      <textarea
        rows={4}
        aria-label={admin ? 'Playlist tracks or URL' : 'Playlist tracks'}
        placeholder={admin
          ? 'Paste a public playlist URL, M3U text, or one song per line:\nChris Zabriskie - Cylinder Two\nJosh Woodward - Saturday\nBrad Sucks - Fake It'
          : 'Paste M3U text or one song per line:\nChris Zabriskie - Cylinder Two\nJosh Woodward - Saturday\nBrad Sucks - Fake It'}
        value={input}
        onChange={(e) => setInput(e.target.value)}
      />
      <div className="toolbar">
        <button className="pill pill-white" disabled={busy || !input.trim()} onClick={() => void runImport()}>
          {busy ? 'Matching on MusicBrainz…' : 'Match songs'}
        </button>
        {res && res.matchedCount > 0 && (
          <button className="pill pill-glass" disabled={addingAll} onClick={() => void addAll()}>
            {addingAll ? 'Adding…' : `${admin ? 'Add' : 'Ask for'} all ${res.matchedCount} matched songs`}
          </button>
        )}
        {res && <span className="muted" style={{ fontSize: 13 }}>{res.matchedCount} of {res.processed} matched{res.totalParsed > res.processed ? ` (first ${res.processed} of ${res.totalParsed})` : ''}.</span>}
      </div>
      {res && (
        <ul className="rows">
          {res.items.map((it, idx) => (
            <li key={idx} className="row">
              {it.match?.coverUrl && <img className="row-poster" src={img(it.match.coverUrl)} alt="" style={{ width: 40, height: 40, objectFit: 'cover' }} />}
              <div className="row-main">
                {it.match ? (
                  <>
                    <Link to="/music/song/$mbid" params={{ mbid: it.match.mbid }} className="row-title">{it.match.title}</Link>
                    <small className="muted">{[it.match.artistName, it.match.albumTitle, it.match.year].filter(Boolean).join(' · ')}</small>
                  </>
                ) : (
                  <>
                    <span className="row-title muted">{it.query.artist ? `${it.query.artist} – ${it.query.title}` : it.query.title}</span>
                    <small className="muted">No MusicBrainz match</small>
                  </>
                )}
              </div>
              {it.match && (
                <div className="row-actions">
                  <PreviewButton trackKey={`imp-${it.match.mbid}`} title={it.match.title} artist={it.match.artistName ?? ''} coverUrl={it.match.coverUrl} />
                  {it.match.inLibrary ? (
                    <span className="s-available" style={{ fontSize: 13 }}>In library</span>
                  ) : addedMbids.has(it.match.mbid) ? (
                    <span className="s-available" style={{ fontSize: 13 }}>Added</span>
                  ) : requestedMbids.has(it.match.mbid) ? (
                    <span className="s-pending" style={{ fontSize: 13 }}>Requested</span>
                  ) : (
                    <button className="pill pill-glass pill-sm" onClick={() => void addOne(it.match!)}>{admin ? '+ Add song' : '+ Ask for song'}</button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------- 6. Music Health Tab (/music?tab=health) ----------
type MusicHealthData = {
  incompleteAlbums: { id: string; title: string; artistName: string | null; mbid: string | null; year: number | null; have: number; total: number }[];
  lossyAlbums: { id: string; kind: string; title: string; artistName: string | null; mbid: string | null; year: number | null; format: string; size: number }[];
  missingCover: { id: string; title: string; artistName: string | null; mbid: string; path: string }[];
  unmatchedAudio: { workId: string; title: string; artistName: string | null; mbid: string | null; count: number; samplePath: string }[];
  foldableSingles: FoldableAlbum[];
  acoustIdReady: boolean;
};

type MusicDuplicateGroup = {
  groupKey: string;
  label: string;
  artistName: string;
  albumTitle: string;
  keep: { fileId: string; qualityLabel: string; size: number; path: string };
  extras: { fileId: string; qualityLabel: string; size: number; path: string; reason?: string }[];
  reclaimableBytes: number;
};

type MusicDuplicatesReport = {
  groups: MusicDuplicateGroup[];
  totalDuplicateFiles: number;
  reclaimableBytes: number;
};

type AudioAnalysisStatus = {
  totalFiles: number;
  analyzedFiles: number;
  pendingFiles: number;
  inFlight: number;
};

type MusicSurgeryItem = {
  fileId: string;
  workId: string;
  path: string;
  albumTitle: string;
  artistName: string | null;
  trackTitle: string;
  trackNumber: number | null;
  issues: ('tag-mismatch' | 'missing-embedded-cover' | 'missing-replaygain')[];
  canEmbedCover: boolean;
  canWriteReplayGain: boolean;
  trackGainDb: number | null;
};

type MusicSurgeryAuditRes = {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  auditedFiles: number;
  summary: { tagMismatch: number; missingEmbeddedCover: number; missingReplayGain: number };
  items: MusicSurgeryItem[];
};

function MusicTagSurgeryPanel() {
  const [audit, setAudit] = useState<MusicSurgeryAuditRes | null>(null);
  const [loading, setLoading] = useState(false);
  const [fixing, setFixing] = useState<string | null>(null);

  const runAudit = async () => {
    setLoading(true);
    try {
      const res = await api<MusicSurgeryAuditRes>('/music/surgery/audit?limit=80');
      setAudit(res);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const applyFix = async (action: 'normalize-tags' | 'embed-cover' | 'write-replaygain', fileIds: string[], label: string) => {
    if (!fileIds.length) return;
    setFixing(label);
    try {
      const res = await api<{ fixed: number; failed: number }>('/music/surgery/fix', {
        json: { action, fileIds: fileIds.slice(0, 50) },
      });
      toast(`Applied ${label} to ${res.fixed} ${res.fixed === 1 ? 'track' : 'tracks'}${res.failed ? ` (${res.failed} failed)` : ''} losslessly.`);
      await runAudit();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setFixing(null);
    }
  };

  const tagIds = audit ? audit.items.filter((i) => i.issues.includes('tag-mismatch')).map((i) => i.fileId) : [];
  const coverIds = audit ? audit.items.filter((i) => i.issues.includes('missing-embedded-cover') && i.canEmbedCover).map((i) => i.fileId) : [];
  const rgIds = audit ? audit.items.filter((i) => i.issues.includes('missing-replaygain') && i.canWriteReplayGain).map((i) => i.fileId) : [];

  return (
    <section className="panel" style={{ padding: '1.1rem 0' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h3 style={{ margin: 0 }}>Tag, Embedded Cover Art and ReplayGain Surgery</h3>
          <p className="muted" style={{ margin: '0.25rem 0 0', fontSize: 13 }}>
            Audit on-disk audio tags with <code>ffprobe</code> and apply lossless <code>ffmpeg -c copy</code> fixes (normalize MusicBrainz tags, embed album <code>cover.jpg</code>, or write EBU R128 ReplayGain tags).
          </p>
        </div>
        <button type="button" className="pill pill-white pill-sm" disabled={loading || Boolean(fixing)} onClick={() => void runAudit()}>
          {loading ? 'Auditing files…' : audit ? 'Re-scan audio tags' : 'Scan audio tags'}
        </button>
      </div>

      {audit && !audit.ffprobeAvailable && (
        <p className="s-problem" style={{ marginTop: '0.75rem', fontSize: 13 }}>
          <code>ffprobe</code> is not available on this host — install ffmpeg/ffprobe to run tag surgery.
        </p>
      )}

      {audit && audit.ffprobeAvailable && (
        <div style={{ marginTop: '0.9rem', display: 'grid', gap: '0.85rem' }}>
          <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span className="tag">Audited {audit.auditedFiles} tracks</span>
            <span className="tag">Tag drift: {audit.summary.tagMismatch}</span>
            <span className="tag">Missing embedded cover: {audit.summary.missingEmbeddedCover}</span>
            <span className="tag">Missing ReplayGain: {audit.summary.missingReplayGain}</span>
          </div>

          {audit.ffmpegAvailable && (tagIds.length > 0 || coverIds.length > 0 || rgIds.length > 0) && (
            <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
              {tagIds.length > 0 && (
                <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(fixing)} onClick={() => void applyFix('normalize-tags', tagIds, 'tag normalization')}>
                  {fixing === 'tag normalization' ? 'Fixing tags…' : `Normalize ${Math.min(50, tagIds.length)} tags`}
                </button>
              )}
              {coverIds.length > 0 && (
                <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(fixing)} onClick={() => void applyFix('embed-cover', coverIds, 'cover art embed')}>
                  {fixing === 'cover art embed' ? 'Embedding…' : `Embed cover in ${Math.min(50, coverIds.length)} tracks`}
                </button>
              )}
              {rgIds.length > 0 && (
                <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(fixing)} onClick={() => void applyFix('write-replaygain', rgIds, 'ReplayGain tags')}>
                  {fixing === 'ReplayGain tags' ? 'Writing…' : `Write ReplayGain to ${Math.min(50, rgIds.length)} tracks`}
                </button>
              )}
            </div>
          )}

          {audit.items.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              All {audit.auditedFiles} scanned tracks have clean tags, embedded artwork, and ReplayGain metadata.
            </p>
          ) : (
            <ul className="rows">
              {audit.items.slice(0, 20).map((item) => (
                <li key={item.fileId} className="row">
                  <div className="row-main">
                    <span className="row-title">
                      {item.artistName ? `${item.artistName} — ` : ''}{item.trackTitle}
                    </span>
                    <small className="muted">
                      {item.albumTitle} · {item.issues.join(', ')}
                    </small>
                  </div>
                  {audit.ffmpegAvailable && (
                    <div className="toolbar" style={{ gap: 6 }}>
                      {item.issues.includes('tag-mismatch') && (
                        <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(fixing)} onClick={() => void applyFix('normalize-tags', [item.fileId], `tags:${item.fileId}`)}>
                          Fix tags
                        </button>
                      )}
                      {item.issues.includes('missing-embedded-cover') && item.canEmbedCover && (
                        <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(fixing)} onClick={() => void applyFix('embed-cover', [item.fileId], `cover:${item.fileId}`)}>
                          Embed cover
                        </button>
                      )}
                      {item.issues.includes('missing-replaygain') && item.canWriteReplayGain && (
                        <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(fixing)} onClick={() => void applyFix('write-replaygain', [item.fileId], `rg:${item.fileId}`)}>
                          Write RG
                        </button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export function MusicHealthTab() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, error, reload } = useApi<MusicHealthData>(admin ? '/music/health' : null, ['activity']);
  const { data: dupes, reload: reloadDupes } = useApi<MusicDuplicatesReport>(admin ? '/music/health/duplicates' : null, ['activity']);
  const { data: analysisStatus, reload: reloadAnalysis } = useApi<AudioAnalysisStatus>('/music/audio-analysis/status', ['activity']);
  const [busy, setBusy] = useState<string>();

  if (!admin) {
    return analysisStatus && analysisStatus.totalFiles > 0 ? (
      <section className="panel" style={{ padding: '1.1rem 0' }}>
        <h3 style={{ margin: 0 }}>Audio Analysis · EBU R128, Sweet Fades and Waveforms</h3>
        <p className="muted" style={{ margin: '0.25rem 0 0', fontSize: 13 }}>
          {analysisStatus.analyzedFiles.toLocaleString()} / {analysisStatus.totalFiles.toLocaleString()} tracks analyzed
        </p>
      </section>
    ) : null;
  }

  if (error) {
    return (
      <div className="empty-card">
        <p className="s-problem">{error}</p>
        <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
      </div>
    );
  }
  if (!data) return <p className="empty">Auditing your music library…</p>;
  const dupeCount = dupes?.totalDuplicateFiles ?? 0;
  const totalIssues = data.incompleteAlbums.length + data.lossyAlbums.length + data.missingCover.length + data.unmatchedAudio.length + data.foldableSingles.length + dupeCount;

  const triggerAudioAnalysis = async (sync: boolean) => {
    setBusy('analysis');
    try {
      const r = await api<{ ok: boolean; mode: string; analyzed?: number; failed?: number }>(`/music/audio-analysis/scan?sync=${sync ? '1' : '0'}&limit=25`, {
        method: 'POST',
      });
      if (r.mode === 'sync') {
        toast(`Analyzed ${r.analyzed ?? 0} tracks${r.failed ? ` (${r.failed} failed)` : ''} for EBU R128 loudness, Sweet Fades, and waveforms.`);
      } else {
        toast('Queued background audio analysis for EBU R128 loudness, Sweet Fades, and waveforms.');
      }
      reloadAnalysis();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  const analysisCard = analysisStatus && analysisStatus.totalFiles > 0 ? (
    <section className="panel" style={{ padding: '1.1rem 0' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h3 style={{ margin: 0 }}>Audio Analysis · EBU R128, Sweet Fades and Waveforms</h3>
          <p className="muted" style={{ margin: '0.25rem 0 0', fontSize: 13 }}>
            {analysisStatus.analyzedFiles.toLocaleString()} / {analysisStatus.totalFiles.toLocaleString()} tracks analyzed
            {analysisStatus.pendingFiles > 0
              ? ` · ${analysisStatus.pendingFiles.toLocaleString()} pending`
              : ' · 100% coverage'}
            {analysisStatus.inFlight > 0 ? ` · ${analysisStatus.inFlight} running` : ''}
          </p>
        </div>
        {admin && analysisStatus.pendingFiles > 0 && (
          <div className="toolbar" style={{ gap: 8 }}>
            <button
              type="button"
              className="pill pill-white pill-sm"
              disabled={busy === 'analysis'}
              onClick={() => void triggerAudioAnalysis(false)}
            >
              {busy === 'analysis' ? 'Queueing…' : 'Analyze library in background'}
            </button>
          </div>
        )}
      </div>
      <div className="audio-analysis-bar" role="progressbar" aria-valuenow={analysisStatus.analyzedFiles} aria-valuemin={0} aria-valuemax={analysisStatus.totalFiles}>
        <div
          className="audio-analysis-bar-fill"
          style={{ width: `${Math.min(100, Math.round((analysisStatus.analyzedFiles / Math.max(1, analysisStatus.totalFiles)) * 100))}%` }}
        />
      </div>
    </section>
  ) : null;

  const cleanDuplicates = async (fileIds?: string[]) => {
    const label = fileIds ? `${fileIds.length} duplicate file(s)` : `all ${dupeCount} duplicate files (${bytes(dupes?.reclaimableBytes ?? 0)})`;
    if (!confirm(`Move ${label} to the Recycle Bin? Higher-quality copies are always kept.`)) return;
    setBusy('dupes');
    try {
      const r = await api<{ cleaned: number; freedBytes: number }>('/music/health/duplicates/clean', {
        json: fileIds ? { fileIds } : {},
      });
      toast(`Moved ${r.cleaned} duplicate ${r.cleaned === 1 ? 'file' : 'files'} (${bytes(r.freedBytes)}) to the Recycle Bin.`);
      reloadDupes();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  const fetchCovers = async (workIds?: string[]) => {
    setBusy('covers');
    try {
      const r = await api<{ checked: number; saved: number }>('/music/health/fetch-covers', { json: workIds ? { workIds } : {} });
      toast(`Saved ${r.saved} cover.jpg ${r.saved === 1 ? 'file' : 'files'} from Cover Art Archive.`);
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  const fingerprint = async (workId: string, title: string) => {
    setBusy(workId);
    try {
      const r = await api<{ unmatchedRemaining: number }>(`/music/health/fingerprint/${workId}`, { method: 'POST' });
      toast(r.unmatchedRemaining === 0 ? `Matched every track for ${title}.` : `${r.unmatchedRemaining} tracks still unmatched for ${title}.`);
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  const completeAlbum = async (a: FoldableAlbum) => {
    setBusy(a.albumMbid);
    try {
      const r = await api<{ foldedSongs: number }>(`/music/albums/${a.albumMbid}/complete`, { method: 'POST' });
      toast(`Added “${a.albumTitle}” and folded ${r.foldedSongs} individual songs.`);
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(undefined); }
  };

  if (totalIssues === 0) {
    return (
      <div style={{ display: 'grid', gap: '1.25rem' }}>
        {analysisCard}
        {admin && <MusicTagSurgeryPanel />}
        <div className="empty-card">
          <LogoMark size={30} />
          <p className="empty">Your music library looks spotless — complete albums, lossless audio, local cover art, and cleanly matched tracks.</p>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: '1.5rem' }}>
      {analysisCard}
      {admin && <MusicTagSurgeryPanel />}
      <div className="stat-strip">
        <div className="stat-tile"><strong>{data.incompleteAlbums.length}</strong><small>Incomplete albums</small></div>
        <div className="stat-tile"><strong>{data.lossyAlbums.length}</strong><small>Lossy → FLAC upgrades</small></div>
        <div className="stat-tile"><strong>{dupeCount}</strong><small>Duplicate tracks ({bytes(dupes?.reclaimableBytes ?? 0)})</small></div>
        <div className="stat-tile"><strong>{data.missingCover.length}</strong><small>Missing cover.jpg</small></div>
        <div className="stat-tile"><strong>{data.unmatchedAudio.length}</strong><small>Unmatched audio</small></div>
        <div className="stat-tile"><strong>{data.foldableSingles.length}</strong><small>Single → Album upgrades</small></div>
      </div>

      {dupes && dupes.groups.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <h3 style={{ margin: 0 }}>Smart duplicate tracks ({dupes.totalDuplicateFiles} extra · {bytes(dupes.reclaimableBytes)})</h3>
            {admin && (
              <button type="button" className="pill pill-white pill-sm" disabled={busy === 'dupes'} onClick={() => void cleanDuplicates()}>
                {busy === 'dupes' ? 'Cleaning…' : 'Clean all to Recycle Bin'}
              </button>
            )}
          </div>
          <ul className="rows">
            {dupes.groups.slice(0, 25).map((g) => (
              <li key={g.groupKey} className="row">
                <div className="row-main">
                  <span className="row-title">{g.artistName} — {g.label}</span>
                  <small className="muted">
                    Keep <strong className="s-available">{g.keep.qualityLabel}</strong> ({bytes(g.keep.size)}) · Remove {g.extras.map((e) => `${e.qualityLabel} (${bytes(e.size)})`).join(', ')}
                  </small>
                </div>
                {admin && (
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={busy === 'dupes'}
                    onClick={() => void cleanDuplicates(g.extras.map((e) => e.fileId))}
                  >
                    Recycle {g.extras.length === 1 ? 'extra' : `${g.extras.length} extras`}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.incompleteAlbums.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Incomplete albums ({data.incompleteAlbums.length})</h3>
          <ul className="rows">
            {data.incompleteAlbums.map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? '/music/album/$mbid' : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.id }} className="row-title">{a.title}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName} · {a.have} of {a.total} tracks on disk ({a.total - a.have} missing)</small>
                </div>
                {admin && (
                  <button className="pill pill-glass pill-sm" onClick={() => api(`/works/${a.id}/search`, { method: 'POST' }).then(() => toast(`Searching for ${a.title}.`), (err: Error) => toast(err.message))}>
                    Search
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.lossyAlbums.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Lossy → FLAC upgrade candidates ({data.lossyAlbums.length})</h3>
          <ul className="rows">
            {data.lossyAlbums.map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? (a.kind === 'track' ? '/music/song/$mbid' : '/music/album/$mbid') : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.id }} className="row-title">{a.title}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName} · {a.format.toUpperCase()} · {bytes(a.size)}</small>
                </div>
                {admin && (
                  <button
                    className="pill pill-glass pill-sm"
                    onClick={async () => {
                      try {
                        const r = await api<{ mode: string; targetName?: string | null }>(`/music/albums/${a.id}/upgrade-lossless`, { method: 'POST' });
                        toast(r.targetName ? `Upgrading ${a.title} using ${r.targetName}…` : `Searching for a lossless upgrade for ${a.title}…`);
                      } catch (e) { toast((e as Error).message); }
                    }}
                  >
                    Upgrade to FLAC
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.missingCover.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <h3 style={{ margin: 0 }}>Albums missing local cover.jpg ({data.missingCover.length})</h3>
            {admin && (
              <button className="pill pill-white pill-sm" disabled={busy === 'covers'} onClick={() => void fetchCovers()}>
                {busy === 'covers' ? 'Fetching…' : 'Fetch all cover art'}
              </button>
            )}
          </div>
          <ul className="rows">
            {data.missingCover.slice(0, 15).map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to="/music/album/$mbid" params={{ mbid: a.mbid }} className="row-title">{a.title}</Link>
                  <small className="muted">{a.artistName} · {a.path}</small>
                </div>
                {admin && (
                  <button className="pill pill-glass pill-sm" disabled={busy === 'covers'} onClick={() => void fetchCovers([a.id])}>Fetch cover</button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.unmatchedAudio.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <h3 style={{ margin: 0 }}>Unmatched audio files ({data.unmatchedAudio.length})</h3>
            {!data.acoustIdReady && <small className="muted">Set ACOUSTID_KEY in .env to enable audio fingerprinting.</small>}
          </div>
          <ul className="rows">
            {data.unmatchedAudio.map((a) => (
              <li key={a.workId} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? '/music/album/$mbid' : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.workId }} className="row-title">{a.title}</Link>
                  <small className="muted">{a.artistName} · {a.count} unmatched {a.count === 1 ? 'file' : 'files'}</small>
                </div>
                {admin && (
                  <button className="pill pill-glass pill-sm" disabled={busy === a.workId} onClick={() => void fingerprint(a.workId, a.title)}>
                    {busy === a.workId ? 'Identifying…' : 'Identify tracks'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.foldableSingles.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Individual songs ready to upgrade to full albums ({data.foldableSingles.length})</h3>
          <ul className="rows">
            {data.foldableSingles.map((a) => (
              <li key={a.albumMbid} className="row">
                <img className="row-poster" src={img(a.coverUrl)} alt="" style={{ width: 42, height: 42, objectFit: 'cover' }} />
                <div className="row-main">
                  <Link to="/music/album/$mbid" params={{ mbid: a.albumMbid }} className="row-title">{a.albumTitle}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName} · {a.songCount} individual {a.songCount === 1 ? 'song' : 'songs'} ({a.songs.map((s) => s.title).slice(0, 3).join(', ')})</small>
                </div>
                {admin && (
                  <button className="pill pill-white pill-sm" disabled={busy === a.albumMbid} onClick={() => void completeAlbum(a)}>
                    {busy === a.albumMbid ? 'Upgrading…' : 'Complete album'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

// ---------- 7. Music Stats Section (for /stats) ----------
type MusicStatsData = {
  days: number;
  totals: { artists: number; albums: number; songs: number; files: number; bytes: number };
  listening: { plays: number; minutes: number; listeners: number };
  losslessPct: number;
  formats: { format: string; lossless: boolean; files: number; bytes: number }[];
  topArtists: { name: string; plays: number; minutes: number }[];
  topAlbums: { title: string; artist: string | null; plays: number; minutes: number }[];
  topTracks: { title: string; artist: string | null; album: string | null; plays: number; minutes: number }[];
  unplayedAlbums: { id: string; title: string; artistName: string | null; mbid: string | null; year: number | null; bytes: number; addedAt: string }[];
};

export function MusicStatsSection({ days = 365 }: { days?: number }) {
  const { data, error, reload } = useApi<MusicStatsData>(`/stats/music?days=${days}`);
  if (error) {
    return (
      <div className="empty-card">
        <p className="s-problem">{error}</p>
        <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
      </div>
    );
  }
  if (!data) return <p className="empty">Loading music stats…</p>;

  return (
    <div style={{ display: 'grid', gap: '1.5rem' }}>
      <div className="stat-strip">
        <div className="stat-tile"><strong>{data.totals.artists}</strong><small>Artists</small></div>
        <div className="stat-tile"><strong>{data.totals.albums}</strong><small>Albums</small></div>
        <div className="stat-tile"><strong>{data.totals.songs}</strong><small>Individual songs</small></div>
        <div className="stat-tile"><strong>{data.losslessPct}%</strong><small>Lossless audio</small></div>
        <div className="stat-tile"><strong>{bytes(data.totals.bytes)}</strong><small>Music storage</small></div>
        <div className="stat-tile"><strong>{data.listening.plays}</strong><small>Track plays ({Math.round(data.listening.minutes / 60)}h)</small></div>
      </div>

      {data.formats.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Audio quality breakdown</h3>
          <div className="meter" style={{ height: 10, marginBottom: '0.75rem' }}>
            <span style={{ width: `${data.losslessPct}%` }} />
          </div>
          <ul className="rows">
            {data.formats.map((f) => (
              <li key={f.format} className="row">
                <div className="row-main">
                  <span className="row-title">{f.format} {f.lossless && <span className="tag tag-res">Lossless</span>}</span>
                  <small className="muted">{f.files} {f.files === 1 ? 'file' : 'files'}</small>
                </div>
                <span className="muted">{bytes(f.bytes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="stats-music-grid">
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Top artists</h3>
          {!data.topArtists.length ? <p className="muted">No listening activity in this period yet.</p> : (
            <ol className="rows">
              {data.topArtists.map((a) => (
                <li key={a.name} className="row">
                  <div className="row-main"><span className="row-title">{a.name}</span><small className="muted">{a.minutes} min</small></div>
                  <strong>{a.plays} {a.plays === 1 ? 'play' : 'plays'}</strong>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Top albums</h3>
          {!data.topAlbums.length ? <p className="muted">No listening activity in this period yet.</p> : (
            <ol className="rows">
              {data.topAlbums.map((a) => (
                <li key={`${a.artist}-${a.title}`} className="row">
                  <div className="row-main"><span className="row-title">{a.title}</span><small className="muted">{a.artist}</small></div>
                  <strong>{a.plays} {a.plays === 1 ? 'play' : 'plays'}</strong>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Top tracks</h3>
          {!data.topTracks.length ? <p className="muted">No track plays recorded yet.</p> : (
            <ol className="rows">
              {data.topTracks.map((t) => (
                <li key={`${t.artist}-${t.title}`} className="row">
                  <div className="row-main"><span className="row-title">{t.title}</span><small className="muted">{[t.artist, t.album].filter(Boolean).join(' · ')}</small></div>
                  <strong>{t.plays}</strong>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      {data.unplayedAlbums.length > 0 && (
        <section className="panel" style={{ padding: '1.1rem 0' }}>
          <h3 style={{ marginTop: 0 }}>Largest unplayed albums</h3>
          <ul className="rows">
            {data.unplayedAlbums.map((a) => (
              <li key={a.id} className="row">
                <div className="row-main">
                  <Link to={a.mbid ? '/music/album/$mbid' : '/work/$id'} params={a.mbid ? { mbid: a.mbid } : { id: a.id }} className="row-title">{a.title}{a.year ? ` (${a.year})` : ''}</Link>
                  <small className="muted">{a.artistName}</small>
                </div>
                <span className="muted">{bytes(a.bytes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
