// Driving / Car Mode full-screen Now Playing view with large high-contrast touch targets,
// Screen Wake Lock management, and 2-tap Quick Mix switching (Daily Mixes, Liked Songs, Offline Bundles).
import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { img, useImageFailed } from './data.ts';
import { toast } from './library.ts';
import { useMusicOffline } from './music-offline.ts';
import type { PlayableTrack, RepeatMode } from './music-extras.tsx';

type WakeLockSentinelLike = { release(): Promise<void> };
type NavigatorWithWakeLock = Navigator & {
  wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> };
};

export type CarModeTrack = {
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  playing: boolean;
  loading: boolean;
  currentTimeSec: number;
  durationSec: number;
  progress: number;
  shuffle: boolean;
  repeat: RepeatMode;
  queue: PlayableTrack[];
  queueIndex: number;
  isOfflineCached: boolean;
  isLiveRadio?: boolean;
  error?: string | null;
};

type DailyMixQuick = {
  id: string;
  title: string;
  subtitle: string;
  tracks: {
    fileId: string;
    workId: string;
    title: string;
    artistName: string;
    albumTitle?: string | null;
    coverUrl?: string | null;
    durationMs?: number | null;
  }[];
};

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function MusicCarModeOverlay({
  track,
  liked,
  onTogglePlay,
  onPrev,
  onNext,
  onSeek,
  onToggleLike,
  onToggleShuffle,
  onCycleRepeat,
  onPlayQueue,
  onClose,
}: {
  track: CarModeTrack;
  liked: boolean;
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSeek: (sec: number) => void;
  onToggleLike: () => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onPlayQueue: (tracks: PlayableTrack[], startIndex?: number) => void;
  onClose: () => void;
}) {
  const offline = useMusicOffline();
  const [wakeLocked, setWakeLocked] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dailyMixes, setDailyMixes] = useState<DailyMixQuick[]>([]);
  const [loadingMixes, setLoadingMixes] = useState(false);
  const carArtSrc = track.coverUrl ? img(track.coverUrl, { w: 500 }) : null;
  const [carArtFailed, onCarArtError] = useImageFailed(carArtSrc);

  // Keep dashboard/mounted screen awake while Car Mode is open.
  useEffect(() => {
    let sentinel: WakeLockSentinelLike | null = null;
    let active = true;

    const acquire = async () => {
      try {
        const nav = navigator as NavigatorWithWakeLock;
        if (!nav.wakeLock || document.visibilityState !== 'visible') return;
        const lock = await nav.wakeLock.request('screen');
        if (!active) {
          void lock.release().catch(() => undefined);
          return;
        }
        sentinel = lock;
        setWakeLocked(true);
      } catch {
        setWakeLocked(false);
      }
    };

    const onVis = () => {
      if (document.visibilityState === 'visible') void acquire();
    };

    void acquire();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVis);
      if (sentinel) void sentinel.release().catch(() => undefined);
    };
  }, []);

  // ESC closes Car Mode cleanly on desktop/tablet keyboards.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const openPicker = async () => {
    setPickerOpen(true);
    if (!offline.isOnline || dailyMixes.length > 0) return;
    setLoadingMixes(true);
    try {
      const res = await api<{ mixes: DailyMixQuick[] }>('/music/daily-mixes');
      setDailyMixes(res.mixes ?? []);
    } catch {
      // Offline bundles remain available in picker even when API is unreachable.
    } finally {
      setLoadingMixes(false);
    }
  };

  const nextTrack = track.queue[track.queueIndex + 1] ?? null;
  const hasPrev = track.queue.length > 1 && (track.queueIndex > 0 || track.currentTimeSec > 3);
  const hasNext = track.queue.length > 1 && (track.queueIndex + 1 < track.queue.length || track.repeat === 'all' || track.shuffle);
  const offlineBundles = Object.values(offline.bundles);

  const playMix = (mix: DailyMixQuick) => {
    const q: PlayableTrack[] = mix.tracks.map((t) => ({
      key: `file:${t.fileId}`,
      fileId: t.fileId,
      workId: t.workId,
      title: t.title,
      artist: t.artistName,
      album: t.albumTitle ?? null,
      coverUrl: t.coverUrl ?? null,
      durationMs: t.durationMs ?? null,
    }));
    if (!q.length) {
      toast('No playable tracks in this mix yet.');
      return;
    }
    onPlayQueue(q, 0);
    setPickerOpen(false);
    toast(`Playing ${mix.title}`);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Car Mode music player"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: '#07090f',
        color: '#f8fafc',
        display: 'grid',
        gridTemplateRows: 'auto 1fr auto',
        padding: 'clamp(16px, 3vw, 28px)',
        gap: 'clamp(14px, 2.4vh, 24px)',
        overflow: 'hidden',
      }}
    >
      {/* Top Bar */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 800, letterSpacing: '0.06em', textTransform: 'uppercase', fontSize: 13, color: '#38bdf8' }}>
            Car Mode
          </span>
          {track.isOfflineCached && (
            <span style={{ padding: '4px 10px', borderRadius: 999, background: 'rgba(34,197,94,0.18)', color: '#86efac', fontSize: 12, fontWeight: 700 }}>
              ↓ Offline Ready
            </span>
          )}
          {wakeLocked && (
            <span style={{ padding: '4px 10px', borderRadius: 999, background: 'rgba(255,255,255,0.1)', color: '#cbd5e1', fontSize: 12 }}>
              Screen Awake
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            onClick={() => (pickerOpen ? setPickerOpen(false) : void openPicker())}
            style={{
              minHeight: 52,
              padding: '0 20px',
              borderRadius: 16,
              border: '1px solid rgba(255,255,255,0.2)',
              background: pickerOpen ? '#f8fafc' : 'rgba(255,255,255,0.1)',
              color: pickerOpen ? '#07090f' : '#f8fafc',
              fontSize: 16,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            {pickerOpen ? 'Now Playing' : 'Switch Mix'}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Exit Car Mode"
            style={{
              minHeight: 52,
              padding: '0 20px',
              borderRadius: 16,
              border: '1px solid rgba(255,255,255,0.2)',
              background: 'rgba(255,255,255,0.1)',
              color: '#f8fafc',
              fontSize: 16,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Exit
          </button>
        </div>
      </div>

      {/* Main Content */}
      {pickerOpen ? (
        <div style={{ overflowY: 'auto', display: 'grid', gap: 14, alignContent: 'start' }}>
          <h2 style={{ margin: 0, fontSize: 22 }}>Quick Mixes &amp; Offline Downloads</h2>
          {loadingMixes && <p style={{ color: '#94a3b8', fontSize: 16 }}>Loading mixes…</p>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 14 }}>
            {offlineBundles.map((b) => (
              <button
                key={b.bundleKey}
                type="button"
                onClick={() => {
                  const q: PlayableTrack[] = b.tracks.map((t) => ({
                    key: t.key,
                    fileId: t.fileId,
                    workId: t.workId ?? null,
                    title: t.title,
                    artist: t.artist,
                    album: t.album ?? null,
                    coverUrl: t.coverUrl ?? null,
                    durationMs: t.durationMs ?? null,
                    offlineStreamUrl: t.streamUrl,
                  }));
                  onPlayQueue(q, 0);
                  setPickerOpen(false);
                  toast(`Playing offline: ${b.title}`);
                }}
                style={{
                  minHeight: 92,
                  padding: '16px 20px',
                  borderRadius: 20,
                  border: '1px solid rgba(34,197,94,0.45)',
                  background: 'rgba(34,197,94,0.14)',
                  color: '#f8fafc',
                  textAlign: 'left',
                  cursor: 'pointer',
                  display: 'grid',
                  gap: 4,
                }}
              >
                <strong style={{ fontSize: 19 }}>↓ {b.title}</strong>
                <span style={{ color: '#bbf7d0', fontSize: 14 }}>{b.tracks.length} tracks · Offline</span>
              </button>
            ))}
            {dailyMixes.map((mix) => (
              <button
                key={mix.id}
                type="button"
                onClick={() => playMix(mix)}
                style={{
                  minHeight: 92,
                  padding: '16px 20px',
                  borderRadius: 20,
                  border: '1px solid rgba(255,255,255,0.18)',
                  background: 'rgba(255,255,255,0.08)',
                  color: '#f8fafc',
                  textAlign: 'left',
                  cursor: 'pointer',
                  display: 'grid',
                  gap: 4,
                }}
              >
                <strong style={{ fontSize: 19 }}>{mix.title}</strong>
                <span style={{ color: '#94a3b8', fontSize: 14 }}>{mix.subtitle || `${mix.tracks.length} tracks`}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            alignItems: 'center',
            gap: 'clamp(18px, 3vw, 40px)',
            maxWidth: 1080,
            width: '100%',
            margin: '0 auto',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'center' }}>
            {carArtSrc && !carArtFailed ? (
              <img
                src={carArtSrc}
                alt=""
                onError={onCarArtError}
                style={{
                  width: 'min(320px, 42vh, 72vw)',
                  height: 'min(320px, 42vh, 72vw)',
                  objectFit: 'cover',
                  borderRadius: 24,
                  boxShadow: '0 24px 60px rgba(0,0,0,0.65)',
                }}
              />
            ) : (
              <div
                aria-hidden="true"
                style={{
                  width: 'min(320px, 42vh, 72vw)',
                  height: 'min(320px, 42vh, 72vw)',
                  borderRadius: 24,
                  background: 'rgba(255,255,255,0.08)',
                  display: 'grid',
                  placeItems: 'center',
                  fontSize: 84,
                }}
              >
                {track.isLiveRadio ? '📻' : '♪'}
              </div>
            )}
          </div>
          <div style={{ display: 'grid', gap: 14 }}>
            <h1 style={{ margin: 0, fontSize: 'clamp(28px, 4.5vw, 48px)', lineHeight: 1.1, fontWeight: 800 }}>
              {track.title}
            </h1>
            <p style={{ margin: 0, fontSize: 'clamp(19px, 2.8vw, 28px)', color: '#cbd5e1', fontWeight: 600 }}>
              {track.artist}{track.album ? ` · ${track.album}` : ''}
            </p>
            {track.error && <p style={{ margin: 0, color: '#f87171', fontSize: 16 }}>{track.error}</p>}
            {nextTrack && (
              <div style={{ fontSize: 15, color: '#94a3b8' }}>
                Up next: <strong style={{ color: '#e2e8f0' }}>{nextTrack.title}</strong> — {nextTrack.artist}
              </div>
            )}
            <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
              <input
                type="range"
                aria-label="Track position"
                min={0}
                max={Math.max(1, track.durationSec)}
                value={Math.min(track.durationSec || 1, track.currentTimeSec)}
                onChange={(e) => onSeek(Number(e.target.value))}
                style={{ width: '100%', height: 14, accentColor: '#f8fafc', cursor: 'pointer' }}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15, color: '#94a3b8', fontVariantNumeric: 'tabular-nums' }}>
                <span>{fmtClock(track.currentTimeSec)}</span>
                <span>{fmtClock(track.durationSec)}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Oversized Driving Controls */}
      <div style={{ display: 'grid', gap: 14, maxWidth: 960, width: '100%', margin: '0 auto' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr 1.6fr 1.2fr 1fr', gap: 12, alignItems: 'center' }}>
          <button
            type="button"
            aria-label="Back 15 seconds"
            onClick={() => onSeek(Math.max(0, track.currentTimeSec - 15))}
            style={{
              minHeight: 76,
              borderRadius: 20,
              border: '1px solid rgba(255,255,255,0.2)',
              background: 'rgba(255,255,255,0.09)',
              color: '#f8fafc',
              fontSize: 20,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            -15s
          </button>
          <button
            type="button"
            aria-label="Previous track"
            disabled={!hasPrev}
            onClick={onPrev}
            style={{
              minHeight: 82,
              borderRadius: 22,
              border: '1px solid rgba(255,255,255,0.22)',
              background: 'rgba(255,255,255,0.12)',
              color: hasPrev ? '#f8fafc' : '#64748b',
              fontSize: 30,
              fontWeight: 800,
              cursor: hasPrev ? 'pointer' : 'not-allowed',
            }}
          >
            ‹‹
          </button>
          <button
            type="button"
            aria-label={track.playing ? 'Pause' : 'Play'}
            onClick={onTogglePlay}
            style={{
              minHeight: 96,
              borderRadius: 28,
              border: 'none',
              background: '#f8fafc',
              color: '#07090f',
              fontSize: 34,
              fontWeight: 900,
              cursor: 'pointer',
              boxShadow: '0 12px 32px rgba(255,255,255,0.2)',
            }}
          >
            {track.loading ? '…' : track.playing ? '❚❚' : '▶'}
          </button>
          <button
            type="button"
            aria-label="Next track"
            disabled={!hasNext}
            onClick={onNext}
            style={{
              minHeight: 82,
              borderRadius: 22,
              border: '1px solid rgba(255,255,255,0.22)',
              background: 'rgba(255,255,255,0.12)',
              color: hasNext ? '#f8fafc' : '#64748b',
              fontSize: 30,
              fontWeight: 800,
              cursor: hasNext ? 'pointer' : 'not-allowed',
            }}
          >
            ››
          </button>
          <button
            type="button"
            aria-label="Forward 15 seconds"
            onClick={() => onSeek(Math.min(track.durationSec || track.currentTimeSec + 15, track.currentTimeSec + 15))}
            style={{
              minHeight: 76,
              borderRadius: 20,
              border: '1px solid rgba(255,255,255,0.2)',
              background: 'rgba(255,255,255,0.09)',
              color: '#f8fafc',
              fontSize: 20,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            +15s
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
          <button
            type="button"
            aria-pressed={liked}
            onClick={onToggleLike}
            style={{
              minHeight: 62,
              borderRadius: 18,
              border: `1px solid ${liked ? '#f43f5e' : 'rgba(255,255,255,0.2)'}`,
              background: liked ? 'rgba(244,63,94,0.22)' : 'rgba(255,255,255,0.08)',
              color: liked ? '#fda4af' : '#f8fafc',
              fontSize: 18,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            {liked ? '♥ Liked' : '♡ Like'}
          </button>
          <button
            type="button"
            aria-pressed={track.shuffle}
            onClick={onToggleShuffle}
            style={{
              minHeight: 62,
              borderRadius: 18,
              border: '1px solid rgba(255,255,255,0.2)',
              background: track.shuffle ? '#f8fafc' : 'rgba(255,255,255,0.08)',
              color: track.shuffle ? '#07090f' : '#f8fafc',
              fontSize: 18,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            ⇄ Shuffle {track.shuffle ? 'On' : 'Off'}
          </button>
          <button
            type="button"
            aria-pressed={track.repeat !== 'off'}
            onClick={onCycleRepeat}
            style={{
              minHeight: 62,
              borderRadius: 18,
              border: '1px solid rgba(255,255,255,0.2)',
              background: track.repeat !== 'off' ? '#f8fafc' : 'rgba(255,255,255,0.08)',
              color: track.repeat !== 'off' ? '#07090f' : '#f8fafc',
              fontSize: 18,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            {track.repeat === 'one' ? '↻ Repeat One' : track.repeat === 'all' ? '↻ Repeat All' : '↻ Repeat Off'}
          </button>
        </div>
      </div>
    </div>
  );
}
