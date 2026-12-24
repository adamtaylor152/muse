// Pure logic, capability detection, payload formatting, and styling for Muse Music
// Browser Picture-in-Picture (Chrome Auto-PiP + Document PiP) and Desktop Mini Player sync.
import { img } from './data.ts';
import type { DesktopMusicRepeatMode, DesktopMusicState } from './desktop.ts';

export type MusicPipTrackSnapshot = {
  key: string;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  playing: boolean;
  loading: boolean;
  error?: string | null;
  currentTimeSec: number;
  durationSec: number;
  progress: number;
  liked: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  shuffle: boolean;
  repeat: DesktopMusicRepeatMode;
  volume: number;
  muted: boolean;
  qualityLabel: string;
  queueLength: number;
  queueIndex: number;
  isLiveRadio?: boolean;
  accentRgb: string;
  artistMbid?: string | null;
  albumMbid?: string | null;
  mbid?: string | null;
};

export type PipOpenSource = 'auto' | 'manual' | null;

export function isDocumentPipSupported(win: unknown = typeof window !== 'undefined' ? window : undefined): boolean {
  if (!win || typeof win !== 'object') return false;
  const dpi = (win as { documentPictureInPicture?: { requestWindow?: unknown } }).documentPictureInPicture;
  return Boolean(dpi && typeof dpi.requestWindow === 'function');
}

export function isVideoPipSupported(doc: unknown = typeof document !== 'undefined' ? document : undefined): boolean {
  if (!doc || typeof doc !== 'object') return false;
  const d = doc as { pictureInPictureEnabled?: unknown };
  return d.pictureInPictureEnabled === true;
}

export type BrowserAutoPipStatusCode =
  | 'desktop'
  | 'disabled'
  | 'unsupported'
  | 'requires-https'
  | 'ready';

export type BrowserAutoPipStatus = {
  code: BrowserAutoPipStatusCode;
  eligible: boolean;
  hint: string;
};

export function isAnyBrowserPipSupported(
  win: unknown = typeof window !== 'undefined' ? window : undefined,
  doc: unknown = typeof document !== 'undefined' ? document : undefined,
): boolean {
  return isDocumentPipSupported(win) || isVideoPipSupported(doc);
}

/**
 * Determines whether the page should register a Media Session `enterpictureinpicture`
 * action handler. Registering eagerly while Auto-PiP is enabled (even before a track
 * starts) ensures Chrome exposes "Automatic picture-in-picture" in Page Info / Site
 * Settings and keeps its tab-switch observer active across track transitions.
 */
export function shouldRegisterEnterPipHandler(opts: {
  isDesktop: boolean;
  browserSupported: boolean;
  autoPip: boolean;
}): boolean {
  return !opts.isDesktop && opts.browserSupported && opts.autoPip;
}

/**
 * Evaluates whether Chrome Automatic Picture-in-Picture can trigger on tab switch
 * in the current browsing context (Chrome's AutoPictureInPictureTabHelper requires
 * an `https:` or `file:` URL plus Media Session `enterpictureinpicture` support).
 */
export function getBrowserAutoPipStatus(opts: {
  isDesktop: boolean;
  browserSupported: boolean;
  autoPip: boolean;
  protocol?: string | null;
  enterPipActionSupported?: boolean | null;
}): BrowserAutoPipStatus {
  if (opts.isDesktop) {
    return {
      code: 'desktop',
      eligible: false,
      hint: 'Muse Desktop uses the native floating Mini Player when minimized.',
    };
  }
  if (!opts.autoPip) {
    return {
      code: 'disabled',
      eligible: false,
      hint: 'Auto Picture-in-Picture on tab switch is off.',
    };
  }
  if (!opts.browserSupported) {
    return {
      code: 'unsupported',
      eligible: false,
      hint: 'Picture-in-Picture is not supported in this browser.',
    };
  }
  if (opts.enterPipActionSupported === false) {
    return {
      code: 'unsupported',
      eligible: false,
      hint: 'This browser does not support automatic Picture-in-Picture on tab switch (use the PiP button or press P).',
    };
  }
  const proto = (opts.protocol ?? '').toLowerCase();
  if (proto && proto !== 'https:' && proto !== 'file:') {
    return {
      code: 'requires-https',
      eligible: false,
      hint: 'Chrome requires HTTPS for automatic Picture-in-Picture on tab switch (manual PiP button or P still works).',
    };
  }
  return {
    code: 'ready',
    eligible: true,
    hint: 'Auto-opens on tab switch in Chrome. If it does not appear on a newer site, click the site icon left of Chrome’s address bar → Site settings → Automatic picture-in-picture → Allow.',
  };
}

export function shouldAutoEnterBrowserPip(opts: {
  isDesktop: boolean;
  autoPip: boolean;
  hasTrack: boolean;
  playing: boolean;
  reason?: string | null;
  dismissedWhileHidden: boolean;
}): boolean {
  if (opts.isDesktop || !opts.hasTrack) return false;
  if (opts.reason === 'useraction') return true;
  if (!opts.autoPip) return false;
  if (!opts.playing) return false;
  if (opts.dismissedWhileHidden) return false;
  return true;
}

export function shouldAutoCloseBrowserPipOnVisible(opts: {
  openSource: PipOpenSource;
  visibilityState: string;
}): boolean {
  return opts.openSource === 'auto' && opts.visibilityState === 'visible';
}

export function formatPipClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function resolveCoverHref(coverUrl: string | null | undefined, width: number, baseHref?: string): string | null {
  if (!coverUrl) return null;
  const rel = img(coverUrl, { w: width });
  const originBase = baseHref ?? (typeof window !== 'undefined' ? window.location.href : undefined);
  if (!originBase) return rel;
  try {
    return new URL(rel, originBase).href;
  } catch {
    return rel;
  }
}

export const DEFAULT_ACCENT_RGB = '100 210 255';

/** Normalizes either space-separated (`"100 210 255"`) or comma-separated (`"100, 210, 255"`) RGB channels to CSS Color 4 space-separated `"R G B"`. */
export function normalizeAccentRgb(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return DEFAULT_ACCENT_RGB;
  const match = /^\s*(\d{1,3})\s*(?:,|\s)\s*(\d{1,3})\s*(?:,|\s)\s*(\d{1,3})\s*$/.exec(raw);
  if (!match) return DEFAULT_ACCENT_RGB;
  const r = Math.min(255, Number(match[1]));
  const g = Math.min(255, Number(match[2]));
  const b = Math.min(255, Number(match[3]));
  return `${r} ${g} ${b}`;
}

export function buildDesktopMusicPayload(
  snap: MusicPipTrackSnapshot | null,
  baseHref?: string,
): DesktopMusicState | null {
  if (!snap) return null;
  const durationSec = Number.isFinite(snap.durationSec) && snap.durationSec > 0 ? snap.durationSec : 0;
  const currentTimeSec = Number.isFinite(snap.currentTimeSec) && snap.currentTimeSec > 0
    ? (durationSec > 0 ? Math.min(durationSec, snap.currentTimeSec) : snap.currentTimeSec)
    : 0;
  const progress = Number.isFinite(snap.progress) ? Math.max(0, Math.min(1, snap.progress)) : 0;
  const volume = Number.isFinite(snap.volume) ? Math.max(0, Math.min(1, snap.volume)) : 1;
  return {
    active: true,
    playing: Boolean(snap.playing),
    loading: Boolean(snap.loading),
    title: snap.title,
    artist: snap.artist,
    album: snap.album ?? null,
    coverUrl: resolveCoverHref(snap.coverUrl, 250, baseHref),
    accentRgb: normalizeAccentRgb(snap.accentRgb),
    currentTimeSec,
    durationSec,
    progress,
    liked: Boolean(snap.liked),
    hasPrev: Boolean(snap.hasPrev),
    hasNext: Boolean(snap.hasNext),
    shuffle: Boolean(snap.shuffle),
    repeat: snap.repeat,
    volume,
    muted: Boolean(snap.muted),
    qualityLabel: snap.qualityLabel,
    queuePosition: snap.queueLength > 1 ? `${snap.queueIndex + 1} / ${snap.queueLength}` : null,
    isLiveRadio: Boolean(snap.isLiveRadio),
    artistMbid: snap.artistMbid ?? null,
    albumMbid: snap.albumMbid ?? null,
    mbid: snap.mbid ?? null,
  };
}

export const PIP_STYLES = `
:root {
  color-scheme: dark;
  --pip-accent: 100 210 255;
  --pip-bg: #090910;
  --pip-surface: rgba(255, 255, 255, 0.08);
  --pip-surface-hover: rgba(255, 255, 255, 0.14);
  --pip-border: rgba(255, 255, 255, 0.12);
  --pip-text: #f5f5f7;
  --pip-muted: rgba(235, 235, 245, 0.68);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--pip-bg);
  color: var(--pip-text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, Inter, sans-serif;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}
.pip-shell {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  height: 100%;
  padding: 12px 14px;
  background:
    radial-gradient(120% 110% at 0% 0%, rgb(var(--pip-accent) / 0.34), transparent 62%),
    radial-gradient(90% 90% at 100% 100%, rgba(191, 90, 242, 0.18), transparent 65%),
    linear-gradient(180deg, #0d0e17 0%, #07070c 100%);
}
.pip-backdrop {
  position: absolute;
  inset: -24px;
  width: calc(100% + 48px);
  height: calc(100% + 48px);
  object-fit: cover;
  filter: blur(28px) saturate(1.3);
  opacity: 0.28;
  pointer-events: none;
}
.pip-top,
.pip-scrub,
.pip-controls {
  position: relative;
}
.pip-top {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
}
.pip-art-btn {
  position: relative;
  flex: 0 0 54px;
  width: 54px;
  height: 54px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 10px;
  padding: 0;
  overflow: hidden;
  cursor: pointer;
  background: linear-gradient(135deg, rgb(var(--pip-accent) / 0.45), rgba(125, 122, 255, 0.35));
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 22px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
}
.pip-art-btn img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.pip-meta {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.pip-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.pip-title {
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pip-badge {
  flex: 0 0 auto;
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  padding: 2px 5px;
  border-radius: 5px;
  background: rgb(var(--pip-accent) / 0.2);
  border: 1px solid rgb(var(--pip-accent) / 0.42);
  color: #f5f5f7;
}
.pip-sub {
  font-size: 12px;
  color: var(--pip-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pip-link {
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pip-link:hover {
  text-decoration: underline;
  color: #ffffff;
}
.pip-top-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 4px;
}
.pip-icon-btn {
  position: relative;
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--pip-muted);
  width: 28px;
  height: 28px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  font-size: 14px;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease, transform 120ms ease;
}
.pip-icon-btn:hover:not(:disabled) {
  background: var(--pip-surface);
  color: var(--pip-text);
}
.pip-icon-btn:focus-visible,
.pip-play-btn:focus-visible,
.pip-chip:focus-visible,
.pip-art-btn:focus-visible,
.pip-scrub-track:focus-visible {
  outline: 2px solid rgb(var(--pip-accent) / 0.9);
  outline-offset: 2px;
}
.pip-icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.pip-icon-btn.is-active {
  color: #fff;
  background: rgb(var(--pip-accent) / 0.24);
  border-color: rgb(var(--pip-accent) / 0.45);
}
.pip-icon-btn.is-liked {
  color: #ff4f79;
}
.pip-btn-badge {
  position: absolute;
  top: 1px;
  right: 2px;
  font-size: 8px;
  font-weight: 800;
  line-height: 1;
}
.pip-scrub {
  display: flex;
  align-items: center;
  gap: 8px;
}
.pip-time {
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: var(--pip-muted);
  min-width: 30px;
}
.pip-time:last-child {
  text-align: right;
}
.pip-scrub-track {
  position: relative;
  flex: 1 1 auto;
  height: 16px;
  display: flex;
  align-items: center;
  cursor: pointer;
  touch-action: none;
}
.pip-scrub-track.is-disabled {
  cursor: default;
  opacity: 0.55;
}
.pip-scrub-rail {
  width: 100%;
  height: 4px;
  transition: height 120ms ease;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.16);
  overflow: hidden;
}
.pip-scrub-track:not(.is-disabled):hover .pip-scrub-rail {
  height: 6px;
}
.pip-scrub-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, rgb(var(--pip-accent) / 0.95), #ffffff);
  transition: width 80ms linear;
}
.pip-controls {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 8px;
}
.pip-left {
  display: flex;
  align-items: center;
  min-width: 0;
}
.pip-transport {
  display: flex;
  align-items: center;
  gap: 5px;
}
.pip-play-btn {
  appearance: none;
  border: none;
  background: #ffffff;
  color: #090910;
  width: 38px;
  height: 38px;
  margin: 0 3px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  transition: transform 110ms ease, opacity 110ms ease;
}
.pip-play-btn:hover {
  transform: scale(1.05);
}
.pip-play-btn:active {
  transform: scale(0.96);
}
.pip-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  min-width: 0;
}
.pip-vol {
  width: 48px;
  min-width: 0;
  accent-color: rgb(var(--pip-accent));
  cursor: pointer;
}
.pip-chip {
  appearance: none;
  border: 1px solid var(--pip-border);
  background: var(--pip-surface);
  color: var(--pip-muted);
  border-radius: 999px;
  padding: 4px 8px;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.pip-chip:hover {
  background: var(--pip-surface-hover);
  color: var(--pip-text);
}
.pip-chip.is-active {
  background: rgb(var(--pip-accent) / 0.24);
  border-color: rgb(var(--pip-accent) / 0.5);
  color: #fff;
}
@media (max-width: 330px) {
  .pip-vol,
  .pip-left {
    display: none;
  }
  .pip-controls {
    grid-template-columns: 1fr auto;
  }
}
@media (min-height: 290px) {
  .pip-shell {
    padding: 16px;
    gap: 12px;
  }
  .pip-top {
    flex-direction: column;
    align-items: stretch;
    gap: 12px;
    flex: 1 1 auto;
    min-height: 0;
  }
  .pip-art-btn {
    flex: 1 1 auto;
    width: 100%;
    height: auto;
    min-height: 110px;
    border-radius: 14px;
    font-size: 42px;
  }
  .pip-top-actions {
    position: absolute;
    top: 22px;
    right: 22px;
    background: rgba(9, 9, 16, 0.62);
    backdrop-filter: blur(12px);
    padding: 3px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
  }
}
`;
