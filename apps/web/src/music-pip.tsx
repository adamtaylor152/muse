// Browser Automatic Picture-in-Picture (Chrome Document PiP + Video PiP fallback)
// and Muse 360 Desktop native Mini Player synchronization.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useImageFailed } from './data.ts';
import { desktopBridge, type DesktopMusicCommand } from './desktop.ts';
import {
  buildDesktopMusicPayload,
  formatPipClock,
  getBrowserAutoPipStatus,
  isAnyBrowserPipSupported,
  isVideoPipSupported,
  normalizeAccentRgb,
  PIP_STYLES,
  resolveCoverHref,
  shouldAutoCloseBrowserPipOnVisible,
  shouldAutoEnterBrowserPip,
  shouldRegisterEnterPipHandler,
  type BrowserAutoPipStatus,
  type MusicPipTrackSnapshot,
  type PipOpenSource,
} from './music-pip-core.ts';

export { getBrowserAutoPipStatus, isAnyBrowserPipSupported } from './music-pip-core.ts';
export type { BrowserAutoPipStatus, MusicPipTrackSnapshot, PipOpenSource } from './music-pip-core.ts';

type DocumentPictureInPictureApi = {
  requestWindow: (options?: {
    width?: number;
    height?: number;
    disallowReturnToOpener?: boolean;
    preferInitialWindowPlacement?: boolean;
  }) => Promise<Window>;
  window?: Window | null;
};

type WindowWithDocumentPip = Window & {
  documentPictureInPicture?: DocumentPictureInPictureApi;
};

type EnterPipActionDetails = MediaSessionActionDetails & {
  enterPictureInPictureReason?: string;
  reason?: string;
};

export type MusicPipActions = {
  onTogglePlay: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSeek: (positionSec: number) => void;
  onToggleLike: () => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onSetVolume: (volume: number) => void;
  onToggleMute: () => void;
  onStop: () => void;
  onToggleAutoPip: () => void;
  onNavigateEntity?: (kind: 'album' | 'artist' | 'song') => void;
  onNavigatePath?: (path: string) => void;
};

// Shared transport icons for the player dock and the Picture-in-Picture window (inline SVG, so they
// render the same in the PiP document, which has none of the app's stylesheets or fonts).
const GLYPHS = {
  play: { fill: true, d: 'M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z' },
  pause: { fill: true, d: 'M6.5 4h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM14.5 4h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z' },
  prev: { fill: true, d: 'M5 5h2.5v14H5zM20 5.6v12.8a.8.8 0 0 1-1.24.67L9 12.67a.8.8 0 0 1 0-1.34l9.76-6.4A.8.8 0 0 1 20 5.6z' },
  next: { fill: true, d: 'M16.5 5H19v14h-2.5zM4 5.6v12.8a.8.8 0 0 0 1.24.67L15 12.67a.8.8 0 0 0 0-1.34L5.24 4.93A.8.8 0 0 0 4 5.6z' },
  retry: { fill: false, d: 'M20 11a8 8 0 1 0-2.34 5.66M20 4v7h-7' },
  shuffle: { fill: false, d: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5' },
  repeat: { fill: false, d: 'm17 2 4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3' },
  heart: { fill: false, d: 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21.2l7.8-7.7 1-1.1a5.5 5.5 0 0 0 0-7.8z' },
  heartFilled: { fill: true, d: 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21.2l7.8-7.7 1-1.1a5.5 5.5 0 0 0 0-7.8z' },
  volume: { fill: false, d: 'M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13' },
  volumeLow: { fill: false, d: 'M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7' },
  volumeMuted: { fill: false, d: 'M11 5 6 9H2v6h4l5 4zM22 9l-6 6M16 9l6 6' },
  expand: { fill: false, d: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7' },
  close: { fill: false, d: 'M6 6l12 12M18 6 6 18' },
  pip: { fill: false, d: 'M21 10V6a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h6M14 14h7v5h-7z' },
  more: { fill: true, d: 'M5 12a1.75 1.75 0 1 1 3.5 0A1.75 1.75 0 0 1 5 12zm5.25 0a1.75 1.75 0 1 1 3.5 0 1.75 1.75 0 0 1-3.5 0zm5.25 0a1.75 1.75 0 1 1 3.5 0 1.75 1.75 0 0 1-3.5 0z' },
} as const;

export function PlayerGlyph({ name, size = 16 }: { name: keyof typeof GLYPHS; size?: number }) {
  const g = GLYPHS[name];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill={g.fill ? 'currentColor' : 'none'}
      stroke={g.fill ? 'none' : 'currentColor'}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={g.d} />
    </svg>
  );
}

export function renderCanvasPipFrame(
  ctx: CanvasRenderingContext2D,
  snap: MusicPipTrackSnapshot,
  artImg: HTMLImageElement | null,
) {
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const accent = normalizeAccentRgb(snap.accentRgb);
  ctx.clearRect(0, 0, w, h);

  // Adaptive ambient dark background
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#0e101c');
  bg.addColorStop(1, '#07070c');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const glow = ctx.createRadialGradient(72, 72, 10, 72, 72, 260);
  glow.addColorStop(0, `rgb(${accent} / 0.42)`);
  glow.addColorStop(1, 'rgb(0 0 0 / 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  // Cover art box
  const artX = 24;
  const artY = 30;
  const artSize = 156;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(artX, artY, artSize, artSize, 16);
  ctx.clip();
  if (artImg && artImg.complete && artImg.naturalWidth > 0) {
    ctx.drawImage(artImg, artX, artY, artSize, artSize);
  } else {
    ctx.fillStyle = `rgb(${accent} / 0.28)`;
    ctx.fillRect(artX, artY, artSize, artSize);
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 56px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(snap.isLiveRadio ? '📻' : '♪', artX + artSize / 2, artY + artSize / 2);
  }
  ctx.restore();

  // Text block
  const textX = artX + artSize + 22;
  const textMaxW = w - textX - 24;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  ctx.fillStyle = `rgb(${accent} / 0.95)`;
  ctx.font = '700 13px -apple-system, BlinkMacSystemFont, sans-serif';
  const statusTag = `${snap.playing ? 'NOW PLAYING' : 'PAUSED'} · ${snap.qualityLabel || 'MUSE MUSIC'}`;
  ctx.fillText(statusTag.slice(0, 34), textX, 38, textMaxW);

  ctx.fillStyle = '#f5f5f7';
  ctx.font = '700 24px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(snap.title, textX, 68, textMaxW);

  ctx.fillStyle = 'rgba(235, 235, 245, 0.74)';
  ctx.font = '500 17px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(snap.artist, textX, 104, textMaxW);

  if (snap.album) {
    ctx.fillStyle = 'rgba(235, 235, 245, 0.5)';
    ctx.font = '400 14px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(snap.album, textX, 134, textMaxW);
  }

  // Progress bar at bottom
  const barX = 24;
  const barY = h - 42;
  const barW = w - 48;
  const barH = 6;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.beginPath();
  ctx.roundRect(barX, barY, barW, barH, 3);
  ctx.fill();

  const pct = Math.max(0, Math.min(1, snap.progress || 0));
  if (pct > 0) {
    ctx.fillStyle = `rgb(${accent})`;
    ctx.beginPath();
    ctx.roundRect(barX, barY, Math.max(6, barW * pct), barH, 3);
    ctx.fill();
  }

  ctx.fillStyle = 'rgba(235, 235, 245, 0.68)';
  ctx.font = '500 13px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(formatPipClock(snap.currentTimeSec), barX, barY + 12);
  ctx.textAlign = 'right';
  ctx.fillText(snap.isLiveRadio ? 'LIVE' : formatPipClock(snap.durationSec), barX + barW, barY + 12);
}

function MusicPipPortalView({
  snap,
  autoPip,
  autoPipHint,
  actions,
  onReturnToTab,
}: {
  snap: MusicPipTrackSnapshot;
  autoPip: boolean;
  autoPipHint: string;
  actions: MusicPipActions;
  onReturnToTab: () => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const canSeek = !snap.isLiveRadio && Number.isFinite(snap.durationSec) && snap.durationSec > 0 && !snap.error;
  const pct = Math.max(0, Math.min(100, (snap.progress || 0) * 100));
  const coverHref = resolveCoverHref(snap.coverUrl, 250);
  const [coverFailed, onCoverError] = useImageFailed(coverHref);
  const showCover = Boolean(coverHref && !coverFailed);

  const seekAtClientX = (clientX: number) => {
    if (!canSeek || !trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    actions.onSeek(ratio * snap.durationSec);
  };

  return (
    <div
      className="pip-shell"
      role="region"
      aria-label="Muse Music mini player"
      style={{ ['--pip-accent' as string]: normalizeAccentRgb(snap.accentRgb) }}
    >
      {showCover && <img className="pip-backdrop" src={coverHref!} alt="" aria-hidden="true" onError={onCoverError} />}
      <div className="pip-top">
        <button
          type="button"
          className="pip-art-btn"
          title={snap.isLiveRadio ? 'Return to Muse Music tab' : snap.album ? `Open album: ${snap.album}` : 'Open album in Muse'}
          aria-label={snap.isLiveRadio ? 'Return to Muse Music tab' : snap.album ? `Open album ${snap.album}` : 'Open album in Muse'}
          onClick={() => {
            onReturnToTab();
            if (!snap.isLiveRadio) actions.onNavigateEntity?.('album');
          }}
        >
          {showCover ? <img src={coverHref!} alt="" onError={onCoverError} /> : <span aria-hidden="true">{snap.isLiveRadio ? '📻' : '♪'}</span>}
        </button>
        <div className="pip-meta">
          <div className="pip-title-row">
            {snap.isLiveRadio ? (
              <span className="pip-title" title={snap.title}>{snap.title}</span>
            ) : (
              <button
                type="button"
                className="pip-title pip-link"
                title={`Open song: ${snap.title}`}
                onClick={() => {
                  onReturnToTab();
                  actions.onNavigateEntity?.('song');
                }}
              >
                {snap.title}
              </button>
            )}
            {snap.qualityLabel && <span className="pip-badge">{snap.qualityLabel}</span>}
          </div>
          <span className="pip-sub" title={snap.album ? `${snap.artist} · ${snap.album}` : snap.artist}>
            {snap.error ? (
              snap.error
            ) : snap.isLiveRadio ? (
              `${snap.artist}${snap.queueLength > 1 ? ` · ${snap.queueIndex + 1}/${snap.queueLength}` : ''}`
            ) : (
              <>
                <button
                  type="button"
                  className="pip-link"
                  title={`Open artist: ${snap.artist}`}
                  onClick={() => {
                    onReturnToTab();
                    actions.onNavigateEntity?.('artist');
                  }}
                >
                  {snap.artist}
                </button>
                {snap.album && (
                  <>
                    {' · '}
                    <button
                      type="button"
                      className="pip-link"
                      title={`Open album: ${snap.album}`}
                      onClick={() => {
                        onReturnToTab();
                        actions.onNavigateEntity?.('album');
                      }}
                    >
                      {snap.album}
                    </button>
                  </>
                )}
                {snap.queueLength > 1 ? ` · ${snap.queueIndex + 1}/${snap.queueLength}` : ''}
              </>
            )}
          </span>
        </div>
        <div className="pip-top-actions">
          <button
            type="button"
            className={`pip-icon-btn${snap.liked ? ' is-liked' : ''}`}
            aria-pressed={snap.liked}
            aria-label={snap.liked ? `Remove ${snap.title} from Liked Songs` : `Save ${snap.title} to Liked Songs`}
            title={snap.liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
            onClick={actions.onToggleLike}
          >
            <PlayerGlyph name={snap.liked ? 'heartFilled' : 'heart'} size={15} />
          </button>
          <button
            type="button"
            className="pip-icon-btn"
            aria-label="Return to Muse Music tab"
            title="Return to Muse Music tab"
            onClick={onReturnToTab}
          >
            <PlayerGlyph name="expand" size={14} />
          </button>
        </div>
      </div>

      <div className="pip-scrub">
        <span className="pip-time">{formatPipClock(snap.currentTimeSec)}</span>
        <div
          ref={trackRef}
          className={`pip-scrub-track${canSeek ? '' : ' is-disabled'}`}
          role="slider"
          tabIndex={canSeek ? 0 : -1}
          aria-label="Seek track position"
          aria-valuemin={0}
          aria-valuemax={Math.round(snap.durationSec || 0)}
          aria-valuenow={Math.round(snap.currentTimeSec || 0)}
          onPointerDown={(e) => {
            if (!canSeek) return;
            draggingRef.current = true;
            e.currentTarget.setPointerCapture?.(e.pointerId);
            seekAtClientX(e.clientX);
          }}
          onPointerMove={(e) => {
            if (draggingRef.current) seekAtClientX(e.clientX);
          }}
          onPointerUp={(e) => {
            draggingRef.current = false;
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          }}
          onKeyDown={(e) => {
            if (!canSeek) return;
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              actions.onSeek(Math.max(0, snap.currentTimeSec - 5));
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              actions.onSeek(Math.min(snap.durationSec, snap.currentTimeSec + 5));
            }
          }}
        >
          <div className="pip-scrub-rail">
            <div className="pip-scrub-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
        <span className="pip-time">{snap.isLiveRadio ? 'LIVE' : formatPipClock(snap.durationSec)}</span>
      </div>

      <div className="pip-controls">
        <div className="pip-left">
          <button
            type="button"
            className={`pip-chip${autoPip ? ' is-active' : ''}`}
            aria-pressed={autoPip}
            title={autoPipHint}
            onClick={actions.onToggleAutoPip}
          >
            Auto
          </button>
        </div>
        <div className="pip-transport">
          {snap.queueLength > 1 && (
            <button
              type="button"
              className={`pip-icon-btn${snap.shuffle ? ' is-active' : ''}`}
              aria-pressed={snap.shuffle}
              aria-label={snap.shuffle ? 'Disable shuffle' : 'Enable shuffle'}
              title={snap.shuffle ? 'Shuffle on' : 'Shuffle off'}
              onClick={actions.onToggleShuffle}
            >
              <PlayerGlyph name="shuffle" size={14} />
            </button>
          )}
          <button
            type="button"
            className="pip-icon-btn"
            aria-label="Previous track"
            title="Previous track"
            disabled={!snap.hasPrev}
            onClick={actions.onPrev}
          >
            <PlayerGlyph name="prev" size={15} />
          </button>
          <button
            type="button"
            className="pip-play-btn"
            aria-label={snap.playing ? 'Pause' : 'Play'}
            title={snap.playing ? 'Pause (Space)' : 'Play (Space)'}
            onClick={actions.onTogglePlay}
          >
            {snap.loading ? '…' : <PlayerGlyph name={snap.playing ? 'pause' : 'play'} size={16} />}
          </button>
          <button
            type="button"
            className="pip-icon-btn"
            aria-label="Next track"
            title="Next track"
            disabled={!snap.hasNext}
            onClick={actions.onNext}
          >
            <PlayerGlyph name="next" size={15} />
          </button>
          <button
            type="button"
            className={`pip-icon-btn${snap.repeat !== 'off' ? ' is-active' : ''}`}
            aria-pressed={snap.repeat !== 'off'}
            aria-label={`Repeat: ${snap.repeat}`}
            title={`Repeat: ${snap.repeat}`}
            onClick={actions.onCycleRepeat}
          >
            <PlayerGlyph name="repeat" size={14} />
            {snap.repeat === 'one' && <span className="pip-btn-badge">1</span>}
          </button>
        </div>

        <div className="pip-right">
          <button
            type="button"
            className="pip-icon-btn"
            aria-label={snap.muted ? 'Unmute' : 'Mute'}
            title={snap.muted ? 'Unmute (M)' : 'Mute (M)'}
            onClick={actions.onToggleMute}
          >
            <PlayerGlyph name={snap.muted || snap.volume === 0 ? 'volumeMuted' : snap.volume < 0.5 ? 'volumeLow' : 'volume'} size={14} />
          </button>
          <input
            type="range"
            className="pip-vol"
            aria-label="Volume"
            min={0}
            max={1}
            step={0.05}
            value={snap.muted ? 0 : snap.volume}
            onChange={(e) => actions.onSetVolume(Number(e.target.value))}
          />
        </div>
      </div>
    </div>
  );
}

export type UseMusicMiniPlayerResult = {
  supported: boolean;
  isDesktop: boolean;
  isOpen: boolean;
  autoPipStatus: BrowserAutoPipStatus;
  toggleMiniPlayer: () => Promise<void>;
  portal: ReturnType<typeof createPortal> | null;
};

let cachedEnterPipActionSupported: boolean | null = null;
const enterPipSupportListeners = new Set<() => void>();

function setCachedEnterPipActionSupported(value: boolean | null) {
  if (cachedEnterPipActionSupported === value) return;
  cachedEnterPipActionSupported = value;
  enterPipSupportListeners.forEach((fn) => fn());
}

/** Returns the last runtime result of registering `navigator.mediaSession.setActionHandler('enterpictureinpicture', ...)`. */
export function getCachedEnterPipActionSupported(): boolean | null {
  if (cachedEnterPipActionSupported !== null) return cachedEnterPipActionSupported;
  if (typeof navigator !== 'undefined' && !('mediaSession' in navigator)) return false;
  return null;
}

/** Subscribes to runtime `enterpictureinpicture` Media Session registration support updates. */
export function useEnterPipActionSupported(): boolean | null {
  const [supported, setSupported] = useState<boolean | null>(getCachedEnterPipActionSupported);
  useEffect(() => {
    setSupported(getCachedEnterPipActionSupported());
    const onChange = () => setSupported(getCachedEnterPipActionSupported());
    enterPipSupportListeners.add(onChange);
    return () => { enterPipSupportListeners.delete(onChange); };
  }, []);
  return supported;
}

/**
 * Coordinates both:
 * 1) Browser Automatic Picture-in-Picture (Chrome `enterpictureinpicture` + Document PiP, with Canvas Video PiP fallback), and
 * 2) Muse 360 Desktop native floating Mini Player IPC sync (auto-opens on minimize, floats always-on-top).
 */
export function useMusicMiniPlayer(
  snap: MusicPipTrackSnapshot | null,
  autoPip: boolean,
  actions: MusicPipActions,
): UseMusicMiniPlayerResult {
  const desktop = desktopBridge();
  const isDesktop = Boolean(desktop?.syncMusicState && desktop?.toggleMiniPlayer);
  const browserSupported = !isDesktop && isAnyBrowserPipSupported();
  const supported = isDesktop || browserSupported;

  const [pipWindow, setPipWindow] = useState<Window | null>(null);
  const [videoPipOpen, setVideoPipOpen] = useState(false);
  const [desktopMiniOpen, setDesktopMiniOpen] = useState(false);
  const enterPipActionSupported = useEnterPipActionSupported();

  const snapRef = useRef<MusicPipTrackSnapshot | null>(snap);
  snapRef.current = snap;
  const autoPipRef = useRef(autoPip);
  autoPipRef.current = autoPip;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const pipWindowRef = useRef<Window | null>(null);
  pipWindowRef.current = pipWindow;
  const openSourceRef = useRef<PipOpenSource>(null);
  const dismissedWhileHiddenRef = useRef(false);
  const closingProgrammaticallyRef = useRef(false);
  const openingPipRef = useRef(false);

  // Canvas/Video PiP fallback resources
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const artImgRef = useRef<{ url: string; img: HTMLImageElement } | null>(null);
  const videoPipOpenRef = useRef(false);
  videoPipOpenRef.current = videoPipOpen;

  const cleanupVideoPipResources = useCallback(() => {
    const v = videoRef.current;
    if (v) {
      const stream = v.srcObject as MediaStream | null;
      stream?.getTracks().forEach((t) => t.stop());
      v.pause();
      v.srcObject = null;
      v.remove();
      videoRef.current = null;
    }
    canvasRef.current = null;
  }, []);

  const closeBrowserPip = useCallback((programmatic = true) => {
    closingProgrammaticallyRef.current = programmatic;
    const win = pipWindowRef.current;
    if (win && !win.closed) {
      try { win.close(); } catch { /* ignore */ }
    }
    pipWindowRef.current = null;
    setPipWindow(null);

    if (typeof document !== 'undefined' && document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => undefined);
    }
    cleanupVideoPipResources();
    setVideoPipOpen(false);
    openSourceRef.current = null;
    setTimeout(() => { closingProgrammaticallyRef.current = false; }, 0);
  }, [cleanupVideoPipResources]);

  const drawVideoPipCanvas = useCallback((current: MusicPipTrackSnapshot) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const coverHref = resolveCoverHref(current.coverUrl, 250);
    if (coverHref) {
      if (!artImgRef.current || artImgRef.current.url !== coverHref) {
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.onload = () => {
          if (artImgRef.current?.img !== im) return;
          if (snapRef.current && canvasRef.current) {
            const c2 = canvasRef.current.getContext('2d');
            if (c2) renderCanvasPipFrame(c2, snapRef.current, im);
          }
        };
        im.onerror = () => {
          if (artImgRef.current?.img !== im) return;
          if (snapRef.current && canvasRef.current) {
            const c2 = canvasRef.current.getContext('2d');
            if (c2) renderCanvasPipFrame(c2, snapRef.current, null);
          }
        };
        im.src = coverHref;
        artImgRef.current = { url: coverHref, img: im };
      }
    } else {
      artImgRef.current = null;
    }
    renderCanvasPipFrame(ctx, current, artImgRef.current?.img ?? null);
  }, []);

  const openVideoPipFallback = useCallback(async (source: Exclude<PipOpenSource, null>): Promise<boolean> => {
    const current = snapRef.current;
    if (!current || typeof document === 'undefined' || !isVideoPipSupported(document)) return false;
    try {
      cleanupVideoPipResources();
      const canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = 240;
      canvasRef.current = canvas;

      const stream = canvas.captureStream(5);
      // Paint after captureStream() starts so the track immediately receives a frame for loadedmetadata.
      drawVideoPipCanvas(current);
      const videoTrack = stream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
      try { videoTrack?.requestFrame?.(); } catch { /* unsupported */ }

      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.style.position = 'fixed';
      video.style.width = '1px';
      video.style.height = '1px';
      video.style.opacity = '0';
      video.style.pointerEvents = 'none';
      video.srcObject = stream;
      document.body.appendChild(video);
      videoRef.current = video;

      await video.play();
      if (video.readyState < 1) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          video.addEventListener('loadedmetadata', () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      }
      const onLeave = () => {
        if (!closingProgrammaticallyRef.current && document.visibilityState === 'hidden' && !document.hasFocus()) {
          dismissedWhileHiddenRef.current = true;
        }
        cleanupVideoPipResources();
        setVideoPipOpen(false);
        openSourceRef.current = null;
      };
      video.addEventListener('leavepictureinpicture', onLeave, { once: true });
      // ponytail: no visible-page self-close; Chrome may fire before the tab reports hidden and closes auto-PiP itself on return.
      await video.requestPictureInPicture();
      openSourceRef.current = source;
      setVideoPipOpen(true);
      return true;
    } catch {
      cleanupVideoPipResources();
      return false;
    }
  }, [cleanupVideoPipResources, drawVideoPipCanvas]);

  const openBrowserPip = useCallback(async (source: Exclude<PipOpenSource, null>): Promise<boolean> => {
    const current = snapRef.current;
    if (!current || isDesktop || typeof window === 'undefined') return false;

    const existing = pipWindowRef.current;
    if (existing && !existing.closed) {
      if (source === 'manual') openSourceRef.current = 'manual';
      try { existing.focus(); } catch { /* ignore */ }
      return true;
    }
    if (videoPipOpenRef.current) {
      if (source === 'manual') openSourceRef.current = 'manual';
      return true;
    }
    if (openingPipRef.current) return false;
    openingPipRef.current = true;

    try {
      const dpip = (window as WindowWithDocumentPip).documentPictureInPicture;
      if (dpip && typeof dpip.requestWindow === 'function') {
        try {
          const win = await dpip.requestWindow({
            width: 376,
            height: 178,
            disallowReturnToOpener: false,
          });
          win.document.title = `${current.title} · Muse Music`;
          const styleEl = win.document.createElement('style');
          styleEl.textContent = PIP_STYLES;
          win.document.head.appendChild(styleEl);

          const onKeyDown = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const target = e.target as HTMLElement | null;
            if (target && /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(target.tagName)) return;
            if (e.defaultPrevented) return;
            if (e.code === 'Space') {
              e.preventDefault();
              actionsRef.current.onTogglePlay();
            } else if (e.key === 'ArrowLeft') {
              e.preventDefault();
              const cur = snapRef.current;
              if (cur) actionsRef.current.onSeek(Math.max(0, cur.currentTimeSec - 10));
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              const cur = snapRef.current;
              if (cur) actionsRef.current.onSeek(cur.currentTimeSec + 10);
            } else if (e.key === 'm' || e.key === 'M') {
              e.preventDefault();
              actionsRef.current.onToggleMute();
            }
          };
          win.addEventListener('keydown', onKeyDown);

          win.addEventListener('pagehide', () => {
            win.removeEventListener('keydown', onKeyDown);
            if (!closingProgrammaticallyRef.current && document.visibilityState === 'hidden' && !document.hasFocus()) {
              dismissedWhileHiddenRef.current = true;
            }
            if (pipWindowRef.current === win) {
              pipWindowRef.current = null;
              setPipWindow(null);
              openSourceRef.current = null;
            }
          }, { once: true });

          openSourceRef.current = source;
          pipWindowRef.current = win;
          setPipWindow(win);
          return true;
        } catch {
          // Fall through to canvas video PiP fallback if Document PiP was rejected/unsupported.
        }
      }

      return await openVideoPipFallback(source);
    } finally {
      openingPipRef.current = false;
    }
  }, [isDesktop, openVideoPipFallback]);

  // Update Document PiP title & Canvas fallback frame whenever track/progress updates.
  useEffect(() => {
    if (!snap) {
      if (pipWindowRef.current || videoPipOpenRef.current) {
        closeBrowserPip(true);
      }
      return;
    }
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      pipWindowRef.current.document.title = `${snap.title} · Muse Music`;
    }
    if (videoPipOpenRef.current) {
      drawVideoPipCanvas(snap);
    }
  }, [
    snap?.key,
    snap?.title,
    snap?.artist,
    snap?.album,
    snap?.coverUrl,
    snap?.playing,
    snap?.progress,
    snap?.currentTimeSec,
    snap?.durationSec,
    snap?.accentRgb,
    closeBrowserPip,
    drawVideoPipCanvas,
  ]);

  // Register Chrome Automatic Picture-in-Picture (`enterpictureinpicture`) Media Session handler.
  // Kept registered eagerly whenever Auto-PiP is enabled (even before a track starts) so Chrome
  // exposes "Automatic picture-in-picture" in Page Info / Site Settings and attaches tab observers.
  const shouldRegisterEnterPip = shouldRegisterEnterPipHandler({ isDesktop, browserSupported, autoPip });
  useEffect(() => {
    if (isDesktop || typeof navigator === 'undefined') return;
    if (!('mediaSession' in navigator)) {
      setCachedEnterPipActionSupported(false);
      return;
    }
    const ms = navigator.mediaSession;
    const setEnterPipHandler = (handler: ((details: EnterPipActionDetails) => void) | null): boolean => {
      try {
        ms.setActionHandler('enterpictureinpicture' as MediaSessionAction, handler as MediaSessionActionHandler | null);
        return true;
      } catch {
        // Browser does not support the enterpictureinpicture Media Session action.
        return false;
      }
    };

    if (!shouldRegisterEnterPip) {
      setEnterPipHandler(null);
      return;
    }

    const ok = setEnterPipHandler((details) => {
      const current = snapRef.current;
      const reason = details?.enterPictureInPictureReason ?? details?.reason ?? null;
      const allowed = shouldAutoEnterBrowserPip({
        isDesktop,
        autoPip: autoPipRef.current,
        hasTrack: Boolean(current),
        playing: Boolean(current?.playing),
        reason,
        dismissedWhileHidden: dismissedWhileHiddenRef.current,
      });
      if (!allowed) return;
      const source: Exclude<PipOpenSource, null> = reason === 'useraction' ? 'manual' : 'auto';
      void openBrowserPip(source);
    });
    setCachedEnterPipActionSupported(ok);

    return () => {
      setEnterPipHandler(null);
    };
  }, [isDesktop, shouldRegisterEnterPip, openBrowserPip]);

  // Auto-close browser PiP when the user returns to the Muse Music tab (if opened automatically).
  useEffect(() => {
    if (isDesktop || typeof document === 'undefined') return;
    const onReturn = () => {
      dismissedWhileHiddenRef.current = false;
      if (shouldAutoCloseBrowserPipOnVisible({ openSource: openSourceRef.current, visibilityState: document.visibilityState })) {
        closeBrowserPip(true);
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') onReturn();
    };
    const onFocus = () => {
      dismissedWhileHiddenRef.current = false;
    };
    const onPageHide = () => closeBrowserPip(true);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [isDesktop, closeBrowserPip]);

  // Desktop Mini Player state sync (immediate on metadata/control changes, throttled with trailing flush for seeks/progress).
  const lastDesktopMetaSigRef = useRef<string>('');
  const lastDesktopPushAtRef = useRef<number>(0);
  const desktopSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDesktopSyncTimer = useCallback(() => {
    if (desktopSyncTimerRef.current) {
      clearTimeout(desktopSyncTimerRef.current);
      desktopSyncTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isDesktop || !desktop?.syncMusicState) return;
    if (!snap) {
      clearDesktopSyncTimer();
      if (lastDesktopMetaSigRef.current !== '') {
        lastDesktopMetaSigRef.current = '';
        lastDesktopPushAtRef.current = 0;
        desktop.syncMusicState(null);
      }
      return;
    }
    const metaSig = [
      snap.key,
      snap.playing ? '1' : '0',
      snap.loading ? '1' : '0',
      snap.liked ? '1' : '0',
      snap.shuffle ? '1' : '0',
      snap.repeat,
      snap.muted ? '1' : '0',
      Math.round(snap.volume * 100),
      snap.queueIndex,
      snap.queueLength,
      snap.coverUrl ?? '',
      snap.accentRgb,
      snap.qualityLabel,
    ].join('|');
    const now = Date.now();
    const elapsed = now - lastDesktopPushAtRef.current;
    if (metaSig === lastDesktopMetaSigRef.current && elapsed < 300) {
      if (!desktopSyncTimerRef.current) {
        desktopSyncTimerRef.current = setTimeout(() => {
          desktopSyncTimerRef.current = null;
          if (!snapRef.current) return;
          lastDesktopPushAtRef.current = Date.now();
          desktop.syncMusicState?.(buildDesktopMusicPayload(snapRef.current));
        }, Math.max(20, 300 - elapsed));
      }
      return;
    }
    clearDesktopSyncTimer();
    lastDesktopMetaSigRef.current = metaSig;
    lastDesktopPushAtRef.current = now;
    desktop.syncMusicState(buildDesktopMusicPayload(snap));
  }, [
    isDesktop,
    desktop,
    clearDesktopSyncTimer,
    snap?.key,
    snap?.title,
    snap?.artist,
    snap?.album,
    snap?.coverUrl,
    snap?.playing,
    snap?.loading,
    snap?.currentTimeSec,
    snap?.durationSec,
    snap?.progress,
    snap?.liked,
    snap?.hasPrev,
    snap?.hasNext,
    snap?.shuffle,
    snap?.repeat,
    snap?.volume,
    snap?.muted,
    snap?.qualityLabel,
    snap?.queueIndex,
    snap?.queueLength,
    snap?.isLiveRadio,
    snap?.accentRgb,
  ]);

  // Receive Desktop Mini Player transport commands and visibility updates.
  useEffect(() => {
    if (!isDesktop || !desktop) return;
    const unsubCmd = desktop.onMusicCommand?.((cmd: DesktopMusicCommand) => {
      const a = actionsRef.current;
      const cur = snapRef.current;
      if (cmd.action === 'togglePlay') a.onTogglePlay();
      else if (cmd.action === 'play') { if (cur && !cur.playing) a.onTogglePlay(); }
      else if (cmd.action === 'pause') { if (cur && cur.playing) a.onTogglePlay(); }
      else if (cmd.action === 'next') a.onNext();
      else if (cmd.action === 'prev') a.onPrev();
      else if (cmd.action === 'seek' && typeof cmd.positionSec === 'number') a.onSeek(cmd.positionSec);
      else if (cmd.action === 'toggleLike') a.onToggleLike();
      else if (cmd.action === 'toggleShuffle') a.onToggleShuffle();
      else if (cmd.action === 'cycleRepeat') a.onCycleRepeat();
      else if (cmd.action === 'setVolume' && typeof cmd.volume === 'number') a.onSetVolume(cmd.volume);
      else if (cmd.action === 'toggleMute') a.onToggleMute();
      else if (cmd.action === 'stop') a.onStop();
      else if (cmd.action === 'navigate' && typeof cmd.path === 'string') a.onNavigatePath?.(cmd.path);
    });
    const unsubVis = desktop.onMiniPlayerVisibility?.((open) => {
      setDesktopMiniOpen(Boolean(open));
    });
    return () => {
      unsubCmd?.();
      unsubVis?.();
    };
  }, [isDesktop, desktop]);

  // Clear desktop state if component unmounts.
  useEffect(() => {
    return () => {
      clearDesktopSyncTimer();
      if (isDesktop) desktop?.syncMusicState?.(null);
      else closeBrowserPip(true);
    };
  }, [isDesktop, desktop, clearDesktopSyncTimer, closeBrowserPip]);

  const isOpen = isDesktop ? desktopMiniOpen : Boolean((pipWindow && !pipWindow.closed) || videoPipOpen);

  const toggleMiniPlayer = useCallback(async () => {
    if (!snapRef.current) return;
    if (isDesktop && desktop?.toggleMiniPlayer) {
      try {
        const nextOpen = await desktop.toggleMiniPlayer();
        setDesktopMiniOpen(Boolean(nextOpen));
      } catch { /* ignore */ }
      return;
    }
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      closeBrowserPip(true);
      return;
    }
    if (videoPipOpenRef.current) {
      closeBrowserPip(true);
      return;
    }
    dismissedWhileHiddenRef.current = false;
    await openBrowserPip('manual');
  }, [isDesktop, desktop, closeBrowserPip, openBrowserPip]);

  const handleReturnToTab = useCallback(() => {
    try { window.focus(); } catch { /* ignore */ }
    closeBrowserPip(true);
  }, [closeBrowserPip]);

  const autoPipStatus = getBrowserAutoPipStatus({
    isDesktop,
    browserSupported,
    autoPip,
    protocol: typeof window !== 'undefined' ? window.location.protocol : null,
    enterPipActionSupported,
  });

  const portal = pipWindow && !pipWindow.closed && snap
    ? createPortal(
        <MusicPipPortalView
          snap={snap}
          autoPip={autoPip}
          autoPipHint={autoPipStatus.hint}
          actions={actions}
          onReturnToTab={handleReturnToTab}
        />,
        pipWindow.document.body,
      )
    : null;

  return {
    supported,
    isDesktop,
    isOpen,
    autoPipStatus,
    toggleMiniPlayer,
    portal,
  };
}
