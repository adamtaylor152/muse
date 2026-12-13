// Muse Music Studio — Spotify Library & Playlist Importer (OAuth PKCE + Data Export / Exportify CSV).
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { toast } from './library.ts';

/**
 * Official Spotify Icon mark adhering to Spotify Design Guidelines:
 * - Minimum digital icon size: 21px
 * - Official colors only: #1ED760 (Spotify Green on dark/black) or #FFFFFF (monochrome white)
 * - Always surrounded by clearspace >= half the icon height via .spotify-mark / link padding.
 */
export function SpotifyMark({ size = 22, tone = 'green' }: { size?: number; tone?: 'green' | 'white' }) {
  const px = Math.max(21, size);
  const fill = tone === 'white' ? '#FFFFFF' : '#1ED760';
  return (
    <svg
      className="spotify-mark"
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill={fill}
      aria-hidden="true"
    >
      <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.72 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z" />
    </svg>
  );
}

/** Builds a canonical open.spotify.com link for Spotify attribution link-backs. */
export function spotifyOpenUrl(
  kind: 'track' | 'album' | 'artist' | 'playlist' | 'user',
  id: string | null | undefined,
): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (!trimmed || trimmed.includes(':') || trimmed.length > 128) return null;
  if (kind === 'user') {
    return /^[A-Za-z0-9._-]+$/.test(trimmed) ? `https://open.spotify.com/user/${encodeURIComponent(trimmed)}` : null;
  }
  return /^[A-Za-z0-9_-]{4,64}$/.test(trimmed) ? `https://open.spotify.com/${kind}/${encodeURIComponent(trimmed)}` : null;
}

/** Extracts an open.spotify.com/track/<id> link from a music_like targetId when it holds a real Spotify ID (not a 20-char fallback hash). */
export function spotifyTrackUrlFromTargetId(targetId: string | null | undefined): string | null {
  if (!targetId || !targetId.startsWith('spotify:track:')) return null;
  const id = targetId.slice('spotify:track:'.length);
  if (/^[0-9a-f]{20}$/.test(id)) return null;
  return spotifyOpenUrl('track', id);
}

type ImportPolicy = 'match_only' | 'wantlist' | 'acquire';

type SpotifyImportStats = {
  likedTotal?: number;
  likedMatchedLocal?: number;
  likedMatchedMb?: number;
  albumsTotal?: number;
  albumsMatchedLocal?: number;
  albumsMatchedMb?: number;
  artistsTotal?: number;
  artistsMatchedLocal?: number;
  artistsMatchedMb?: number;
  playlistsTotal?: number;
  playlistsImported?: number;
  playlistsSkippedUnchanged?: number;
  playlistTracksTotal?: number;
  playlistTracksMatchedLocal?: number;
  playlistTracksMatchedMb?: number;
  historyImported?: number;
  wantlistAdded?: number;
  acquiredQueued?: number;
  acquiredRequested?: number;
  acquiredSkipped?: number;
  mbLookupsPerformed?: number;
  unmatchedCount?: number;
  stage?: string;
};

type ImportJobSummary = {
  id: string;
  source: 'oauth' | 'file';
  status: 'queued' | 'running' | 'done' | 'error';
  policy: ImportPolicy;
  stats: SpotifyImportStats;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
};

type ImportJobDetail = ImportJobSummary & {
  unmatched: {
    kind: 'track' | 'album' | 'artist';
    source: string;
    title: string;
    artistName?: string | null;
    albumTitle?: string | null;
    isrc?: string | null;
    spotifyId?: string | null;
    explicit?: boolean;
    reason: string;
  }[];
};

type SpotifyStatusResponse = {
  app: {
    configured: boolean;
    source: 'settings' | 'env' | 'aggregator' | 'none';
    clientId: string | null;
    redirectUri: string;
    recommendedRedirectUri: string;
  };
  account: {
    connected: boolean;
    spotifyUserId?: string;
    displayName?: string;
    avatarUrl?: string | null;
    spotifyUrl?: string | null;
    expiresAt?: string;
  };
  recentImports: ImportJobSummary[];
};

type OAuthPreviewResponse = {
  likedCount: number;
  savedAlbumsCount: number;
  followedArtistsCount: number;
  playlists: {
    spotifyId: string;
    spotifyUrl?: string | null;
    name: string;
    description: string | null;
    coverUrl: string | null;
    snapshotId: string | null;
    ownerName: string | null;
    trackCount: number;
    musePlaylistId: string | null;
    alreadyImported: boolean;
    changedSinceSync: boolean;
    lastSyncedAt: string | null;
  }[];
};

type UploadedFilePayload = { name: string; content: string; encoding: 'utf8' | 'base64' };

type FilePreviewSummary = {
  likedCount: number;
  savedAlbumsCount: number;
  followedArtistsCount: number;
  historyCount: number;
  playlists: { spotifyId: string | null; name: string; description: string | null; trackCount: number }[];
};

const STAGE_LABELS: Record<string, string> = {
  queued: 'Queued…',
  fetching: 'Fetching library from Spotify…',
  matching_local: 'Matching against your local library…',
  enriching_mb: 'Resolving MusicBrainz & ISRC metadata…',
  materializing: 'Saving playlists and Liked Songs…',
  acquiring: 'Applying wantlist / acquisition policy…',
  done: 'Complete',
  error: 'Failed',
};

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function SpotifyImportView({ onImported }: { onImported?: () => void }) {
  const me = useMe();
  const isAdmin = canDo(me, 'admin');
  const canRequest = canDo(me, 'admin') || canDo(me, 'request');

  const { data: status, error: statusErr, reload: reloadStatus } = useApi<SpotifyStatusResponse>('/music/spotify/status', ['activity']);

  const [mode, setMode] = useState<'oauth' | 'file'>('oauth');
  const [setupOpen, setSetupOpen] = useState(false);
  const [clientIdInput, setClientIdInput] = useState('');
  const [redirectInput, setRedirectInput] = useState('');
  const [savingCfg, setSavingCfg] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [relayAuth, setRelayAuth] = useState<{ authUrl: string; intervalMs: number } | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);

  // OAuth preview state
  const [oauthPreview, setOAuthPreview] = useState<OAuthPreviewResponse | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [selectedOAuthPl, setSelectedOAuthPl] = useState<Set<string>>(new Set());

  // File upload state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFilePayload[]>([]);
  const [fileSummary, setFileSummary] = useState<FilePreviewSummary | null>(null);
  const [parsingFiles, setParsingFiles] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [selectedFilePl, setSelectedFilePl] = useState<Set<string>>(new Set());

  // Shared import options
  const [importLiked, setImportLiked] = useState(true);
  const [importAlbums, setImportAlbums] = useState(true);
  const [importArtists, setImportArtists] = useState(true);
  const [importPlaylists, setImportPlaylists] = useState(true);
  const [importHistory, setImportHistory] = useState(true);
  const [skipUnchanged, setSkipUnchanged] = useState(true);
  const [resolveMb, setResolveMb] = useState(true);
  const [policy, setPolicy] = useState<ImportPolicy>('match_only');
  const [foldThreshold, setFoldThreshold] = useState(5);
  const [maxAcquire, setMaxAcquire] = useState(50);
  const [followArtistsInLibrary, setFollowArtistsInLibrary] = useState(false);
  const [startingImport, setStartingImport] = useState(false);

  // Active job detail & polling
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [jobDetail, setJobDetail] = useState<ImportJobDetail | null>(null);
  const [showUnmatched, setShowUnmatched] = useState(false);

  // Handle OAuth callback query params once (hash router: /#/music?tab=spotify&spotify=connected)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const rawHash = window.location.hash || '';
    const qIdx = rawHash.indexOf('?');
    const fromHash = qIdx >= 0;
    const params = new URLSearchParams(fromHash ? rawHash.slice(qIdx + 1) : window.location.search);
    const sp = params.get('spotify');
    const reason = params.get('reason');
    if (!sp) return;
    if (sp === 'connected') {
      toast('Connected your Spotify account');
      setMode('oauth');
      reloadStatus();
    } else if (sp === 'error') {
      toast(reason ? `Spotify sign-in failed: ${reason}` : 'Spotify sign-in failed');
    }
    params.delete('spotify');
    params.delete('reason');
    const nextQs = params.toString();
    if (fromHash) {
      const baseHash = rawHash.slice(0, qIdx);
      const nextUrl = `${window.location.pathname}${window.location.search}${baseHash}${nextQs ? `?${nextQs}` : ''}`;
      window.history.replaceState({}, '', nextUrl);
    } else {
      const nextUrl = `${window.location.pathname}${nextQs ? `?${nextQs}` : ''}${rawHash}`;
      window.history.replaceState({}, '', nextUrl);
    }
  }, [reloadStatus]);

  // Sync admin config fields once when status first loads (preserving custom redirectUri and user edits)
  const didInitCfgRef = useRef(false);
  useEffect(() => {
    if (!status || didInitCfgRef.current) return;
    didInitCfgRef.current = true;
    if (status.app.clientId) setClientIdInput(status.app.clientId);
    if (status.app.redirectUri && status.app.redirectUri !== status.app.recommendedRedirectUri) {
      setRedirectInput(status.app.redirectUri);
    }
    if (!status.app.configured && isAdmin) setSetupOpen(true);
  }, [status, isAdmin]);

  // Auto-load OAuth preview when connected
  useEffect(() => {
    if (!status?.account.connected || mode !== 'oauth' || oauthPreview || loadingPreview || previewError) return;
    void loadOAuthPreview();
  }, [status?.account.connected, mode, oauthPreview, loadingPreview, previewError]);

  // Auto-select latest import job
  const activeJobId = selectedJobId ?? status?.recentImports[0]?.id ?? null;

  useEffect(() => {
    if (!activeJobId) { setJobDetail(null); return; }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveErrors = 0;

    const poll = async () => {
      try {
        const detail = await api<ImportJobDetail>(`/music/spotify/imports/${activeJobId}`);
        if (cancelled) return;
        consecutiveErrors = 0;
        setJobDetail(detail);
        if (detail.status === 'queued' || detail.status === 'running') {
          timer = setTimeout(() => void poll(), 1500);
        } else if (detail.status === 'done') {
          reloadStatus();
          onImported?.();
        }
      } catch {
        if (cancelled) return;
        consecutiveErrors++;
        if (consecutiveErrors <= 5) {
          timer = setTimeout(() => void poll(), 3000);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeJobId, reloadStatus, onImported]);

  async function saveAppConfig(e: FormEvent) {
    e.preventDefault();
    setSavingCfg(true);
    try {
      await api('/music/spotify/config', {
        method: 'PUT',
        json: { clientId: clientIdInput.trim(), redirectUri: redirectInput.trim() || null },
      });
      toast(clientIdInput.trim() ? 'Saved Spotify Client ID' : 'Cleared Spotify Client ID');
      setSetupOpen(false);
      reloadStatus();
    } catch (err) {
      toast((err as Error).message || 'Could not save Spotify configuration');
    } finally {
      setSavingCfg(false);
    }
  }

  // Poll aggregator PKCE relay when user opens Spotify sign-in in a new tab
  useEffect(() => {
    if (!relayAuth) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let consecutiveErrors = 0;

    const tick = async () => {
      try {
        const r = await api<{ state: 'pending' | 'connected' | 'denied' | 'expired' | 'failed'; displayName?: string; error?: string }>(
          '/music/spotify/auth/poll',
          { method: 'POST', json: {} },
        );
        if (cancelled) return;
        consecutiveErrors = 0;
        if (r.state === 'connected') {
          setRelayAuth(null);
          setConnecting(false);
          toast(r.displayName ? `Connected Spotify as ${r.displayName}` : 'Connected your Spotify account');
          reloadStatus();
          return;
        }
        if (r.state === 'denied') {
          setRelayAuth(null);
          setConnecting(false);
          toast('Spotify sign-in was cancelled');
          return;
        }
        if (r.state === 'expired' || r.state === 'failed') {
          setRelayAuth(null);
          setConnecting(false);
          toast(r.error || (r.state === 'expired' ? 'Spotify sign-in expired — please try again' : 'Could not complete Spotify sign-in'));
          return;
        }
        timer = setTimeout(() => void tick(), relayAuth.intervalMs);
      } catch {
        if (cancelled) return;
        consecutiveErrors++;
        if (consecutiveErrors <= 5) {
          timer = setTimeout(() => void tick(), Math.max(relayAuth.intervalMs, 3000));
        } else {
          setRelayAuth(null);
          setConnecting(false);
          toast('Lost contact while waiting for Spotify sign-in');
        }
      }
    };

    const onFocus = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      void tick();
    };
    window.addEventListener('focus', onFocus);
    timer = setTimeout(() => void tick(), relayAuth.intervalMs);

    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      if (timer) clearTimeout(timer);
    };
  }, [relayAuth, reloadStatus]);

  async function startSpotifyOAuth() {
    setConnecting(true);
    try {
      const res = await api<{ mode?: 'redirect' | 'pkce_relay'; authUrl: string; interval?: number }>(
        '/music/spotify/auth/start',
        { method: 'POST', json: {} },
      );
      if (res.mode === 'pkce_relay') {
        setRelayAuth({ authUrl: res.authUrl, intervalMs: Math.max(1500, (res.interval ?? 2) * 1000) });
        window.open(res.authUrl, '_blank', 'noopener,noreferrer');
      } else {
        window.location.href = res.authUrl;
      }
    } catch (err) {
      toast((err as Error).message || 'Could not start Spotify sign-in');
      setConnecting(false);
    }
  }

  async function disconnectSpotify() {
    setDisconnecting(true);
    try {
      await api('/music/spotify/account', { method: 'DELETE' });
      setOAuthPreview(null);
      setPreviewError(null);
      toast('Disconnected Spotify account');
      reloadStatus();
    } catch (err) {
      toast((err as Error).message || 'Could not disconnect Spotify');
    } finally {
      setDisconnecting(false);
    }
  }

  async function loadOAuthPreview() {
    setLoadingPreview(true);
    setPreviewError(null);
    try {
      const res = await api<OAuthPreviewResponse>('/music/spotify/preview');
      setOAuthPreview(res);
      setSelectedOAuthPl(new Set(res.playlists.map((p) => p.spotifyId)));
    } catch (err) {
      setPreviewError((err as Error).message || 'Could not load Spotify library');
    } finally {
      setLoadingPreview(false);
    }
  }

  async function ingestBrowserFiles(fileList: FileList | File[]) {
    const arr = [...fileList];
    if (!arr.length) return;
    setParsingFiles(true);
    setFileError(null);
    try {
      const payloads: UploadedFilePayload[] = [];
      let totalEncodedBytes = 0;
      for (const file of arr) {
        const isZip = /\.zip$/i.test(file.name);
        const maxSingleBytes = isZip ? 18 * 1024 * 1024 : 22 * 1024 * 1024;
        if (file.size > maxSingleBytes) {
          throw new Error(`${file.name} exceeds the ${isZip ? '18 MB ZIP' : '22 MB'} upload limit`);
        }
        if (isZip) {
          const buf = await file.arrayBuffer();
          const b64 = arrayBufferToBase64(buf);
          totalEncodedBytes += b64.length;
          if (totalEncodedBytes > 28 * 1024 * 1024) {
            throw new Error('Combined uploaded files exceed the 28 MB request limit');
          }
          payloads.push({ name: file.name, content: b64, encoding: 'base64' });
        } else {
          const text = await file.text();
          totalEncodedBytes += text.length;
          if (totalEncodedBytes > 28 * 1024 * 1024) {
            throw new Error('Combined uploaded files exceed the 28 MB request limit');
          }
          payloads.push({ name: file.name, content: text, encoding: 'utf8' });
        }
      }
      const res = await api<{ dryRun: true; summary: FilePreviewSummary }>('/music/spotify/import/files', {
        method: 'POST',
        json: { files: payloads, dryRun: true },
      });
      setUploadedFiles(payloads);
      setFileSummary(res.summary);
      setSelectedFilePl(new Set(res.summary.playlists.map((p) => p.spotifyId ?? p.name)));
      toast(`Parsed ${arr.length} ${arr.length === 1 ? 'file' : 'files'} — ready to import`);
    } catch (err) {
      setFileError((err as Error).message || 'Could not parse uploaded files');
      setFileSummary(null);
      setUploadedFiles([]);
    } finally {
      setParsingFiles(false);
    }
  }

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    if (e.target.files?.length) void ingestBrowserFiles(e.target.files);
    e.target.value = '';
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files?.length) void ingestBrowserFiles(e.dataTransfer.files);
  }

  async function startImport() {
    setStartingImport(true);
    try {
      if (mode === 'oauth') {
        const res = await api<{ importId: string }>('/music/spotify/import/oauth', {
          method: 'POST',
          json: {
            policy,
            options: {
              importLiked,
              importAlbums,
              importArtists,
              importPlaylists,
              selectedPlaylistIds: [...selectedOAuthPl],
              skipUnchangedPlaylists: skipUnchanged,
              resolveMusicBrainz: resolveMb,
              foldAlbumsThreshold: foldThreshold,
              maxAcquire,
              followArtistsInLibrary,
            },
          },
        });
        setSelectedJobId(res.importId);
        setShowUnmatched(false);
        toast('Started Spotify library import');
      } else {
        if (!uploadedFiles.length) return;
        const res = await api<{ importId: string }>('/music/spotify/import/files', {
          method: 'POST',
          json: {
            files: uploadedFiles,
            policy,
            options: {
              importLiked,
              importAlbums,
              importArtists,
              importPlaylists,
              importHistory,
              selectedPlaylistIds: [...selectedFilePl],
              resolveMusicBrainz: resolveMb,
              foldAlbumsThreshold: foldThreshold,
              maxAcquire,
              followArtistsInLibrary,
            },
          },
        });
        setSelectedJobId(res.importId);
        setShowUnmatched(false);
        toast('Started Spotify export import');
      }
      reloadStatus();
    } catch (err) {
      toast((err as Error).message || 'Could not start import');
    } finally {
      setStartingImport(false);
    }
  }

  const canStartImport = useMemo(() => {
    if (startingImport) return false;
    if (mode === 'oauth') return Boolean(status?.account.connected && oauthPreview);
    return Boolean(fileSummary && uploadedFiles.length > 0);
  }, [startingImport, mode, status?.account.connected, oauthPreview, fileSummary, uploadedFiles.length]);

  const copyRedirectUri = () => {
    const uri = status?.app.redirectUri || status?.app.recommendedRedirectUri;
    if (!uri || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(uri).then(() => toast('Copied Redirect URI'));
  };

  return (
    <div className="studio-section">
      <div className="studio-section-head">
        <div>
          <span className="page-kicker kicker-music">Library Migration · Spotify</span>
          <h1 className="studio-h1">Import from Spotify</h1>
          <p className="muted" style={{ fontSize: 13, marginTop: 4 }}>
            Bring over your Liked Songs, Saved Albums, Followed Artists, Playlists, and Listening History via live Spotify OAuth or a zero-API Export ZIP / Exportify CSV.
          </p>
          <div className="spotify-attribution-bar" style={{ marginTop: 10 }}>
            <SpotifyMark size={22} tone="green" />
            <span className="muted" style={{ fontSize: 12.5 }}>Spotify library data supplied by Spotify</span>
            <a
              className="spotify-open-link"
              href="https://open.spotify.com"
              target="_blank"
              rel="noopener noreferrer"
            >
              Open Spotify ↗
            </a>
          </div>
        </div>
        <div className="toolbar" style={{ gap: 8 }}>
          <button
            type="button"
            className={`pill pill-sm ${mode === 'oauth' ? 'pill-brand' : 'pill-glass'}`}
            onClick={() => setMode('oauth')}
          >
            Connect with Spotify (OAuth)
          </button>
          <button
            type="button"
            className={`pill pill-sm ${mode === 'file' ? 'pill-brand' : 'pill-glass'}`}
            onClick={() => setMode('file')}
          >
            Upload Export / CSV
          </button>
        </div>
      </div>

      {statusErr && (
        <div className="panel" style={{ padding: '1rem', marginBottom: '1rem' }}>
          <span className="s-problem">{statusErr}</span>
        </div>
      )}

      {/* MODE 1: SPOTIFY OAUTH PKCE */}
      {mode === 'oauth' && (
        <div className="panel" style={{ padding: '1.15rem', marginBottom: '1.15rem' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 16 }}>Spotify Account Connection</h2>
              <p className="muted" style={{ margin: '3px 0 0', fontSize: 12.5 }}>
                Uses OAuth 2.0 + PKCE (read-only library &amp; playlist scopes; tokens stay encrypted on your server).
                {status?.app.source === 'aggregator' && ' Ready for one-click sign-in via Muse Cloud.'}
              </p>
            </div>
            <div className="toolbar" style={{ gap: 8 }}>
              {isAdmin && (
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setSetupOpen((v) => !v)}>
                  {setupOpen ? 'Hide app setup' : status?.app.source === 'aggregator' ? 'Custom Client ID' : status?.app.configured ? 'Edit Client ID' : 'Configure Client ID'}
                </button>
              )}
              {status?.account.connected ? (
                <>
                  <button type="button" className="pill pill-glass pill-sm" disabled={loadingPreview} onClick={() => void loadOAuthPreview()}>
                    {loadingPreview ? 'Refreshing…' : '↻ Refresh library'}
                  </button>
                  <button type="button" className="pill pill-glass pill-sm" disabled={disconnecting} onClick={() => void disconnectSpotify()}>
                    {disconnecting ? 'Disconnecting…' : 'Disconnect'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="pill pill-brand pill-sm"
                  disabled={connecting || !status?.app.configured}
                  onClick={() => void startSpotifyOAuth()}
                >
                  {relayAuth ? 'Waiting for Spotify…' : connecting ? 'Redirecting…' : 'Connect with Spotify'}
                </button>
              )}
            </div>
          </div>

          {relayAuth && !status?.account.connected && (
            <div className="spotify-setup-box" style={{ marginTop: '0.9rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13 }}>
                Approve Spotify access in the tab that opened — this page will connect automatically.
              </span>
              <div className="toolbar" style={{ gap: 8 }}>
                <a className="pill pill-brand pill-sm" href={relayAuth.authUrl} target="_blank" rel="noopener noreferrer">
                  Open Spotify ↗
                </a>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => { setRelayAuth(null); setConnecting(false); }}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {status?.account.connected && (() => {
            const profileUrl = status.account.spotifyUrl ?? spotifyOpenUrl('user', status.account.spotifyUserId) ?? 'https://open.spotify.com';
            return (
              <div className="spotify-account-bar" style={{ marginTop: '0.9rem' }}>
                {status.account.avatarUrl ? (
                  <img className="spotify-avatar" src={status.account.avatarUrl} alt="" referrerPolicy="no-referrer" />
                ) : (
                  <span className="spotify-avatar spotify-avatar-ph" aria-hidden="true">♪</span>
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <strong>{status.account.displayName}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>Spotify ID: {status.account.spotifyUserId}</div>
                </div>
                <a
                  className="spotify-open-link"
                  href={profileUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <SpotifyMark size={21} tone="green" />
                  <span>Open Spotify ↗</span>
                </a>
              </div>
            );
          })()}

          {isAdmin && setupOpen && (
            <form className="spotify-setup-box" onSubmit={(e) => void saveAppConfig(e)} style={{ marginTop: '1rem' }}>
              <div style={{ fontSize: 12.5, marginBottom: '0.75rem' }}>
                <strong>Spotify Developer App Setup (PKCE — no Client Secret needed):</strong>
                <ol style={{ margin: '6px 0 0', paddingLeft: '1.25rem', lineHeight: 1.55 }} className="muted">
                  <li>Open the <strong>Spotify Developer Dashboard</strong> and create an app (note: Spotify Personal Tier requires a Premium account and allows up to 5 users added under <em>User Management</em>).</li>
                  <li>Add this exact Redirect URI (Spotify requires <code>127.0.0.1</code> instead of <code>localhost</code> for local HTTP):</li>
                </ol>
                <div className="spotify-redirect-row" style={{ marginTop: 8 }}>
                  <code>{status?.app.redirectUri || status?.app.recommendedRedirectUri}</code>
                  <button type="button" className="pill pill-glass pill-sm" onClick={copyRedirectUri}>Copy URI</button>
                </div>
              </div>
              <div className="spotify-form-grid">
                <label>
                  <span className="muted" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>Spotify Client ID</span>
                  <input
                    type="text"
                    value={clientIdInput}
                    onChange={(e) => setClientIdInput(e.target.value)}
                    placeholder="32-character Spotify Client ID…"
                  />
                </label>
                <label>
                  <span className="muted" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>Custom Redirect URI (optional)</span>
                  <input
                    type="url"
                    value={redirectInput}
                    onChange={(e) => setRedirectInput(e.target.value)}
                    placeholder={status?.app.recommendedRedirectUri ?? 'http://127.0.0.1:3000/api/music/spotify/callback'}
                  />
                </label>
              </div>
              <div className="toolbar" style={{ gap: 8, marginTop: '0.75rem' }}>
                <button type="submit" className="pill pill-brand pill-sm" disabled={savingCfg}>
                  {savingCfg ? 'Saving…' : 'Save Client ID'}
                </button>
                <span className="muted" style={{ fontSize: 12 }}>
                  Don’t want to create a Spotify Developer app? Switch to <strong>Upload Export / CSV</strong> above — works with any Spotify Free or Premium account.
                </span>
              </div>
            </form>
          )}

          {!status?.app.configured && !isAdmin && (
            <p className="muted" style={{ marginTop: '0.85rem', fontSize: 13 }}>
              Spotify OAuth isn’t configured by your server admin yet. You can still import immediately using <strong>Upload Export / CSV</strong>.
            </p>
          )}

          {previewError && (
            <div style={{ marginTop: '0.9rem' }}>
              <p className="s-problem" style={{ margin: 0, fontSize: 13 }}>{previewError}</p>
            </div>
          )}

          {loadingPreview && <p className="muted" style={{ marginTop: '0.9rem' }}>Reading your Spotify library &amp; playlists…</p>}

          {oauthPreview && (
            <div style={{ marginTop: '1rem' }}>
              <div className="studio-stat-pills" style={{ marginBottom: '0.9rem', alignItems: 'center' }}>
                <a className="studio-q-pill spotify-stat-link" href="https://open.spotify.com/collection/tracks" target="_blank" rel="noopener noreferrer">
                  ♥ {oauthPreview.likedCount.toLocaleString()} Liked Songs ↗
                </a>
                <a className="studio-q-pill spotify-stat-link" href="https://open.spotify.com/collection/albums" target="_blank" rel="noopener noreferrer">
                  ◉ {oauthPreview.savedAlbumsCount.toLocaleString()} Saved Albums ↗
                </a>
                <a className="studio-q-pill spotify-stat-link" href="https://open.spotify.com/collection/artists" target="_blank" rel="noopener noreferrer">
                  🎤 {oauthPreview.followedArtistsCount.toLocaleString()} Followed Artists ↗
                </a>
                <a className="studio-q-pill spotify-stat-link" href="https://open.spotify.com/collection/playlists" target="_blank" rel="noopener noreferrer">
                  ☰ {oauthPreview.playlists.length} Playlists ↗
                </a>
              </div>

              {oauthPreview.playlists.length > 0 && (
                <div>
                  <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                    <strong style={{ fontSize: 13 }}>Select playlists to import ({selectedOAuthPl.size} / {oauthPreview.playlists.length})</strong>
                    <div className="toolbar" style={{ gap: 6 }}>
                      <button type="button" className="link-btn" onClick={() => setSelectedOAuthPl(new Set(oauthPreview.playlists.map((p) => p.spotifyId)))}>Select all</button>
                      <button type="button" className="link-btn" onClick={() => setSelectedOAuthPl(new Set())}>Select none</button>
                    </div>
                  </div>
                  <div className="spotify-playlist-grid">
                    {oauthPreview.playlists.map((p) => {
                      const checked = selectedOAuthPl.has(p.spotifyId);
                      const plUrl = p.spotifyUrl ?? spotifyOpenUrl('playlist', p.spotifyId);
                      return (
                        <label key={p.spotifyId} className={`spotify-pl-card${checked ? ' is-selected' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setSelectedOAuthPl((prev) => {
                                const next = new Set(prev);
                                if (next.has(p.spotifyId)) next.delete(p.spotifyId);
                                else next.add(p.spotifyId);
                                return next;
                              });
                            }}
                          />
                          {p.coverUrl ? (
                            plUrl ? (
                              <a
                                href={plUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                title={`Open ${p.name} on Spotify`}
                                style={{ flexShrink: 0, lineHeight: 0 }}
                              >
                                <img className="spotify-live-cover" src={p.coverUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />
                              </a>
                            ) : (
                              <img className="spotify-live-cover" src={p.coverUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />
                            )
                          ) : (
                            <span className="studio-pl-thumb studio-track-art-ph" aria-hidden="true">♪</span>
                          )}
                          <span className="spotify-pl-info">
                            <strong>{p.name}</strong>
                            <small className="muted">
                              {p.ownerName ? `By ${p.ownerName} · ` : ''}
                              {p.trackCount} {p.trackCount === 1 ? 'track' : 'tracks'}
                              {p.alreadyImported ? (p.changedSinceSync ? ' · Updated' : ' · Synced') : ''}
                            </small>
                            {plUrl && (
                              <a
                                className="spotify-card-link"
                                href={plUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                              >
                                Open on Spotify ↗
                              </a>
                            )}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* MODE 2: ZERO-API FILE IMPORT */}
      {mode === 'file' && (
        <div className="panel" style={{ padding: '1.15rem', marginBottom: '1.15rem' }}>
          <h2 style={{ margin: '0 0 4px', fontSize: 16 }}>Upload Spotify Data Export or Exportify CSV</h2>
          <p className="muted" style={{ margin: '0 0 0.9rem', fontSize: 12.5 }}>
            Works for any Spotify account (Free or Premium, no Developer app needed). Drop your <code>my_spotify_data.zip</code>, individual <code>YourLibrary.json</code> / <code>Playlist1.json</code> / <code>StreamingHistory_music_*.json</code> files, or one or more Exportify / Soundiiz <code>.csv</code> playlist files.
          </p>

          <div
            className={`spotify-dropzone${dragging ? ' is-dragging' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInputRef.current?.click(); } }}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".zip,.json,.csv"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />
            <strong>{parsingFiles ? 'Parsing files…' : 'Drop Spotify .zip, .json, or .csv files here — or click to browse'}</strong>
            <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              Supports Liked Songs, Saved Albums, Followed Artists, Playlists (with ISRC), and Streaming History (max 18 MB per ZIP, 22 MB per JSON/CSV)
            </span>
          </div>

          {fileError && <p className="s-problem" style={{ marginTop: '0.75rem', fontSize: 13 }}>{fileError}</p>}

          {fileSummary && (
            <div style={{ marginTop: '1rem' }}>
              <div className="studio-stat-pills" style={{ marginBottom: '0.85rem' }}>
                <span className="studio-q-pill is-lossless">✓ {uploadedFiles.length} {uploadedFiles.length === 1 ? 'file' : 'files'} parsed</span>
                <span className="studio-q-pill">♥ {fileSummary.likedCount.toLocaleString()} Liked Songs</span>
                <span className="studio-q-pill">◉ {fileSummary.savedAlbumsCount.toLocaleString()} Saved Albums</span>
                <span className="studio-q-pill">🎤 {fileSummary.followedArtistsCount.toLocaleString()} Followed Artists</span>
                <span className="studio-q-pill">☰ {fileSummary.playlists.length} Playlists</span>
                {fileSummary.historyCount > 0 && (
                  <span className="studio-q-pill">↺ {fileSummary.historyCount.toLocaleString()} Plays</span>
                )}
              </div>

              {fileSummary.playlists.length > 0 && (
                <div>
                  <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                    <strong style={{ fontSize: 13 }}>Playlists found ({selectedFilePl.size} / {fileSummary.playlists.length})</strong>
                    <div className="toolbar" style={{ gap: 6 }}>
                      <button type="button" className="link-btn" onClick={() => setSelectedFilePl(new Set(fileSummary.playlists.map((p) => p.spotifyId ?? p.name)))}>Select all</button>
                      <button type="button" className="link-btn" onClick={() => setSelectedFilePl(new Set())}>Select none</button>
                    </div>
                  </div>
                  <div className="spotify-playlist-grid">
                    {fileSummary.playlists.map((p, idx) => {
                      const plKey = p.spotifyId ?? p.name;
                      const checked = selectedFilePl.has(plKey);
                      return (
                        <label key={`${plKey}-${idx}`} className={`spotify-pl-card${checked ? ' is-selected' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setSelectedFilePl((prev) => {
                                const next = new Set(prev);
                                if (next.has(plKey)) next.delete(plKey);
                                else next.add(plKey);
                                return next;
                              });
                            }}
                          />
                          <span className="studio-pl-thumb studio-track-art-ph" aria-hidden="true">♪</span>
                          <span className="spotify-pl-info">
                            <strong>{p.name}</strong>
                            <small className="muted">{p.trackCount} {p.trackCount === 1 ? 'track' : 'tracks'}</small>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* SHARED IMPORT OPTIONS & POLICY */}
      <div className="panel" style={{ padding: '1.15rem', marginBottom: '1.15rem' }}>
        <h2 style={{ margin: '0 0 0.75rem', fontSize: 16 }}>Import Options</h2>

        <div className="spotify-checks-row" style={{ marginBottom: '0.9rem' }}>
          <label><input type="checkbox" checked={importLiked} onChange={(e) => setImportLiked(e.target.checked)} /> Liked Songs</label>
          <label><input type="checkbox" checked={importAlbums} onChange={(e) => setImportAlbums(e.target.checked)} /> Saved Albums</label>
          <label><input type="checkbox" checked={importArtists} onChange={(e) => setImportArtists(e.target.checked)} /> Followed Artists</label>
          <label><input type="checkbox" checked={importPlaylists} onChange={(e) => setImportPlaylists(e.target.checked)} /> Playlists</label>
          {mode === 'file' && (
            <label><input type="checkbox" checked={importHistory} onChange={(e) => setImportHistory(e.target.checked)} /> Streaming History</label>
          )}
          {mode === 'oauth' && (
            <label><input type="checkbox" checked={skipUnchanged} onChange={(e) => setSkipUnchanged(e.target.checked)} /> Skip unchanged playlists</label>
          )}
          <label><input type="checkbox" checked={resolveMb} onChange={(e) => setResolveMb(e.target.checked)} /> Resolve MusicBrainz &amp; ISRC IDs</label>
        </div>

        <div className="spotify-policy-grid" role="radiogroup" aria-label="Missing track policy">
          <label className={`spotify-policy-card${policy === 'match_only' ? ' is-selected' : ''}`}>
            <input type="radio" name="sp-policy" checked={policy === 'match_only'} onChange={() => setPolicy('match_only')} />
            <span>
              <strong>Match local library only</strong>
              <small className="muted">Safe default. Links owned tracks immediately and keeps unowned items visible so you can acquire them later.</small>
            </span>
          </label>
          <label className={`spotify-policy-card${policy === 'wantlist' ? ' is-selected' : ''}`}>
            <input type="radio" name="sp-policy" checked={policy === 'wantlist'} onChange={() => setPolicy('wantlist')} />
            <span>
              <strong>Match + add missing to Wantlist</strong>
              <small className="muted">Adds unmatched local items that resolve on MusicBrainz into your Music Wantlist.</small>
            </span>
          </label>
          <label className={`spotify-policy-card${policy === 'acquire' ? ' is-selected' : ''}${!canRequest ? ' is-disabled' : ''}`}>
            <input type="radio" name="sp-policy" disabled={!canRequest} checked={policy === 'acquire'} onChange={() => setPolicy('acquire')} />
            <span>
              <strong>Match + acquire missing</strong>
              <small className="muted">
                {isAdmin
                  ? 'Queues missing tracks & albums for download (respects your Quality Target and folds multi-track albums).'
                  : 'Submits missing tracks & albums through your household’s request & approval policy.'}
              </small>
            </span>
          </label>
        </div>

        {policy === 'acquire' && (
          <div className="toolbar" style={{ gap: 16, marginTop: '0.85rem', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <span className="muted">Fold full album at</span>
              <input
                type="number"
                min={2}
                max={20}
                value={foldThreshold}
                onChange={(e) => setFoldThreshold(Number(e.target.value) || 5)}
                style={{ width: 64 }}
              />
              <span className="muted">tracks</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <span className="muted">Max items to queue</span>
              <input
                type="number"
                min={1}
                max={200}
                value={maxAcquire}
                onChange={(e) => setMaxAcquire(Number(e.target.value) || 50)}
                style={{ width: 72 }}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={followArtistsInLibrary}
                onChange={(e) => setFollowArtistsInLibrary(e.target.checked)}
              />
              <span>Also add Followed Artists to library</span>
            </label>
          </div>
        )}

        <div className="toolbar" style={{ justifyContent: 'flex-end', marginTop: '1rem' }}>
          <button type="button" className="pill pill-brand" disabled={!canStartImport} onClick={() => void startImport()}>
            {startingImport ? 'Starting import…' : 'Start Spotify Import'}
          </button>
        </div>
      </div>

      {/* LIVE PROGRESS & RECENT RUNS */}
      {jobDetail && (
        <div className="panel" style={{ padding: '1.15rem', marginBottom: '1.15rem' }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div>
              <strong>Import {jobDetail.status === 'done' ? 'Complete' : jobDetail.status === 'error' ? 'Failed' : 'In Progress'}</strong>
              <span className="muted" style={{ fontSize: 12.5, marginLeft: 8 }}>
                {STAGE_LABELS[jobDetail.stats.stage ?? jobDetail.status] ?? jobDetail.status} · {jobDetail.source === 'oauth' ? 'Spotify OAuth' : 'File Upload'}
              </span>
            </div>
            <span className={`studio-q-pill ${jobDetail.status === 'done' ? 'is-lossless' : jobDetail.status === 'error' ? 'is-preview' : ''}`}>
              {jobDetail.status}
            </span>
          </div>

          {jobDetail.error && <p className="s-problem" style={{ marginTop: 8, fontSize: 13 }}>{jobDetail.error}</p>}

          <div className="studio-stat-pills" style={{ marginTop: '0.85rem', flexWrap: 'wrap' }}>
            {(jobDetail.stats.likedTotal ?? 0) > 0 && (
              <span className="studio-q-pill">
                ♥ Liked: {jobDetail.stats.likedMatchedLocal ?? 0} owned · {jobDetail.stats.likedMatchedMb ?? 0} MB matched / {jobDetail.stats.likedTotal}
              </span>
            )}
            {(jobDetail.stats.playlistsTotal ?? 0) > 0 && (
              <span className="studio-q-pill">
                ☰ Playlists: {jobDetail.stats.playlistsImported ?? 0} imported ({jobDetail.stats.playlistTracksMatchedLocal ?? 0} owned · {jobDetail.stats.playlistTracksMatchedMb ?? 0} MB / {jobDetail.stats.playlistTracksTotal ?? 0} tracks)
              </span>
            )}
            {(jobDetail.stats.albumsTotal ?? 0) > 0 && (
              <span className="studio-q-pill">
                ◉ Albums: {(jobDetail.stats.albumsMatchedLocal ?? 0) + (jobDetail.stats.albumsMatchedMb ?? 0)} / {jobDetail.stats.albumsTotal}
              </span>
            )}
            {(jobDetail.stats.artistsTotal ?? 0) > 0 && (
              <span className="studio-q-pill">
                🎤 Artists: {(jobDetail.stats.artistsMatchedLocal ?? 0) + (jobDetail.stats.artistsMatchedMb ?? 0)} / {jobDetail.stats.artistsTotal}
              </span>
            )}
            {(jobDetail.stats.historyImported ?? 0) > 0 && (
              <span className="studio-q-pill is-lossless">↺ {jobDetail.stats.historyImported} plays imported</span>
            )}
            {(jobDetail.stats.wantlistAdded ?? 0) > 0 && (
              <span className="studio-q-pill">+ {jobDetail.stats.wantlistAdded} added to Wantlist</span>
            )}
            {((jobDetail.stats.acquiredQueued ?? 0) > 0 || (jobDetail.stats.acquiredRequested ?? 0) > 0) && (
              <span className="studio-q-pill is-hires">
                ↓ {jobDetail.stats.acquiredQueued ?? 0} queued · {jobDetail.stats.acquiredRequested ?? 0} requested
              </span>
            )}
          </div>

          {jobDetail.unmatched.length > 0 && (
            <div style={{ marginTop: '0.9rem' }}>
              <button type="button" className="link-btn" onClick={() => setShowUnmatched((v) => !v)}>
                {showUnmatched ? 'Hide' : 'Review'} unmatched items ({jobDetail.stats.unmatchedCount ?? jobDetail.unmatched.length})
              </button>
              {showUnmatched && (
                <div className="studio-table-wrap" style={{ marginTop: '0.6rem', maxHeight: 280, overflowY: 'auto' }}>
                  <table className="studio-table">
                    <thead>
                      <tr>
                        <th>Source</th>
                        <th>Item</th>
                        <th>Artist</th>
                        <th>ISRC</th>
                        <th>Spotify</th>
                      </tr>
                    </thead>
                    <tbody>
                      {jobDetail.unmatched.map((u, idx) => {
                        const spUrl = spotifyOpenUrl(u.kind, u.spotifyId);
                        return (
                          <tr key={`${u.source}-${u.title}-${idx}`}>
                            <td className="muted" style={{ fontSize: 12 }}>{u.source}</td>
                            <td>
                              {u.title}
                              {u.explicit && (
                                <span className="spotify-explicit-badge" title="Explicit content" aria-label="Explicit">E</span>
                              )}
                            </td>
                            <td className="muted">{u.artistName ?? '—'}</td>
                            <td className="muted" style={{ fontSize: 12 }}>{u.isrc ?? '—'}</td>
                            <td>
                              {spUrl ? (
                                <a className="spotify-card-link" href={spUrl} target="_blank" rel="noopener noreferrer">
                                  Open on Spotify ↗
                                </a>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {status && status.recentImports.length > 1 && (
        <div className="panel" style={{ padding: '1rem' }}>
          <h3 style={{ margin: '0 0 0.6rem', fontSize: 14 }}>Recent Spotify Imports</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {status.recentImports.map((run) => (
              <button
                key={run.id}
                type="button"
                className={`spotify-run-row${activeJobId === run.id ? ' is-active' : ''}`}
                onClick={() => { setSelectedJobId(run.id); setShowUnmatched(false); }}
              >
                <span>
                  <strong>{run.source === 'oauth' ? 'Spotify OAuth' : 'File Upload'}</strong>
                  <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
                    {new Date(run.createdAt).toLocaleString()} · {run.policy.replace('_', ' ')}
                  </span>
                </span>
                <span className="studio-q-pill">{run.status}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <footer className="spotify-disclaimer" aria-label="Spotify attribution and trademark notice">
        <SpotifyMark size={21} tone="white" />
        <span>
          Muse 360 is an independent self-hosted application and is not affiliated with, endorsed, or sponsored by Spotify. Spotify and the Spotify logo are trademarks of Spotify AB.
        </span>
      </footer>
    </div>
  );
}
