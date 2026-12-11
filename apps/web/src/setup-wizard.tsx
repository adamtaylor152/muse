// First-time guided setup wizard (#/setup): adapts to fresh installs, existing libraries, *arr migrations, and Desktop vs Docker.
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { absolute, api, useApi } from './api.ts';
import { canDo, plexPopup, useMe } from './auth.tsx';
import { desktopBridge, type MuseDesktopInfo } from './desktop.ts';
import { reloadLibrary, toast } from './library.ts';
import { Logo } from './logo.tsx';
import { CopyBox, KindTag, StatusPill } from './settings.tsx';

export type WizardStatus = 'in_progress' | 'completed' | 'skipped';
export type WizardPath = 'fresh' | 'migrate';
export type WizardMedia = 'movie' | 'tv' | 'music';

export type WizardState = {
  status: WizardStatus;
  path: WizardPath | null;
  step: string;
  media: WizardMedia[];
  updatedAt: string;
};

export type OnboardingState = {
  dismissed: boolean;
  complete: boolean;
  doneCount: number;
  totalRequired: number;
  steps: { id: string; title: string; detail: string; done: boolean; to: string; optional?: boolean }[];
  wizard?: WizardState | null;
  environment?: {
    inContainer: boolean;
    isDesktop: boolean;
    platform: string;
    hasTmdb: boolean;
    hasAggregator: boolean;
    hasPlexToken: boolean;
  };
  counts?: {
    folders: number;
    servers: number;
    indexers: number;
    clients: number;
    works: number;
    targets: number;
    users: number;
  };
  summary?: {
    folders: { id: string; path: string; kind: string; works: number }[];
    servers: { id: string; kind: string; name: string }[];
    targets: { id: string; name: string; isDefault: boolean; kind: string | null }[];
    indexers: { id: string; name: string; implementation: string; enabled: boolean }[];
    clients: { id: string; name: string; implementation: string; enabled: boolean }[];
  };
};

type DetectedLocalService = {
  id: string;
  kind: string;
  category: 'server' | 'indexer' | 'client' | 'import';
  name: string;
  url: string;
  detail?: string;
};

type PlexServerInfo = {
  name: string;
  machineId: string;
  owned: boolean;
  connections: { uri: string; local: boolean; relay: boolean }[];
};

type PlexServersRes = {
  connected: boolean;
  user: { username: string; email?: string; thumb?: string } | null;
  servers: PlexServerInfo[];
  error?: string;
};

type ServerFoldersRes = {
  libraries: { name: string; locations: string[] }[];
  mappings: { from: string; to: string }[];
  suggestions: { from: string; to: string }[];
  roots: { path: string; seenAs: string; covered: boolean }[];
};

type DetectedSubfolder = {
  path: string;
  name: string;
  kind: 'movie' | 'series' | 'music';
  estimatedItems: number;
  reason: string;
};

type BrowseResult = {
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
  quick: { path: string; label: string; kind?: string }[];
};

type Preset = {
  id: string;
  name: string;
  kind?: 'video' | 'music';
  criteriaOrder: string[];
  [key: string]: unknown;
};

type ImportPreview = {
  id: string;
  app?: string;
  counts: Record<string, number>;
  maskedSecrets: number;
  existing: number;
  unsupported: string[];
  matchedPct?: number;
  span?: { from: string; to: string };
};

type HardlinkReport = {
  roots: { id: string; path: string; kind: string; exists: boolean; dev: number | null }[];
  mappings: { id: string; clientName: string; remote: string; local: string; exists: boolean; dev: number | null }[];
  checks: {
    mappingId: string;
    clientName: string;
    remotePath: string;
    localPath: string;
    rootId: string;
    rootPath: string;
    rootKind: string;
    sameFilesystem: boolean;
    status: 'hardlink-ready' | 'copy-warning' | 'missing-path';
    message: string;
  }[];
  allRootsSameFilesystem: boolean;
};

type StepId = 'start' | 'import' | 'server' | 'library' | 'downloads' | 'ready';

const STEP_LABELS: Record<StepId, string> = {
  start: 'Start',
  import: 'Import',
  server: 'Media server',
  library: 'Folders & quality',
  downloads: 'Downloads',
  ready: 'Ready',
};

const PRESET_DESC: Record<string, string> = {
  best4kHdr: 'Prioritizes 4K Dolby Vision / HDR10 with Atmos or TrueHD, falling back cleanly to 1080p.',
  balanced1080p: 'Crisp 1080p WEB-DL and Blu-ray releases with sensible file sizes. Great for most setups.',
  smallFast: 'Compact H.265/AV1 encodes that save storage and direct-play easily over any connection.',
  archiveRemux: 'Untouched 4K & 1080p Blu-ray Remux discs with lossless audio for dedicated home theaters.',
  anime: 'Dual-audio & original Japanese releases from trusted Blu-ray and WEB-DL encoders.',
  losslessMusic: 'Requires FLAC (24-bit or 16-bit), ALAC, or WAV and skips lossy transcodes.',
  portableMusic: 'Compact MP3 320 / V0, AAC, or Opus files tuned for phones and modest storage.',
};

const IMPORT_APPS = [
  ['sonarr', 'Sonarr', 'http://127.0.0.1:8989'],
  ['radarr', 'Radarr', 'http://127.0.0.1:7878'],
  ['lidarr', 'Lidarr', 'http://127.0.0.1:8686'],
  ['seerr', 'Seerr / Overseerr', ''],
  ['tautulli', 'Tautulli', ''],
] as const;

const COUNT_LABEL: Record<string, string> = {
  movies: 'movies',
  series: 'shows',
  artists: 'artists',
  albums: 'albums',
  files: 'files',
  rootFolders: 'folders',
  indexers: 'indexers',
  downloadClients: 'download clients',
  qualityProfiles: 'quality targets',
  users: 'people',
  requests: 'requests',
  plays: 'plays',
};

const DOWNLOAD_CLIENTS: { id: string; name: string; auth: 'user' | 'key' | 'password'; placeholder: string; musicOnly?: boolean }[] = [
  { id: 'qbittorrent', name: 'qBittorrent', auth: 'user', placeholder: 'http://127.0.0.1:8080' },
  { id: 'sabnzbd', name: 'SABnzbd', auth: 'key', placeholder: 'http://127.0.0.1:8080' },
  { id: 'nzbget', name: 'NZBGet', auth: 'user', placeholder: 'http://127.0.0.1:6789' },
  { id: 'transmission', name: 'Transmission', auth: 'user', placeholder: 'http://127.0.0.1:9091' },
  { id: 'deluge', name: 'Deluge', auth: 'password', placeholder: 'http://127.0.0.1:8112' },
  { id: 'rtorrent', name: 'rTorrent', auth: 'user', placeholder: 'http://127.0.0.1:8000/RPC2' },
  { id: 'slskd', name: 'Soulseek (slskd)', auth: 'key', placeholder: 'http://127.0.0.1:5030', musicOnly: true },
];

const MEDIA_OPTIONS: { id: WizardMedia; label: string; hint: string }[] = [
  { id: 'movie', label: 'Movies', hint: 'Films, 4K HDR & franchises' },
  { id: 'tv', label: 'TV Shows', hint: 'Series, seasons & calendars' },
  { id: 'music', label: 'Music', hint: 'Artists, albums & lossless audio' },
];

function stepsFor(path: WizardPath | null): StepId[] {
  return path === 'migrate'
    ? ['start', 'import', 'server', 'library', 'downloads', 'ready']
    : ['start', 'server', 'library', 'downloads', 'ready'];
}

function guessKindFromName(name: string): 'movie' | 'series' | 'music' {
  const n = name.toLowerCase();
  if (/\b(music|audio|flac|mp3|albums?|artists?|soundtracks?)\b/.test(n)) return 'music';
  if (/\b(tv|shows?|series|anime|kdrama|television)\b/.test(n)) return 'series';
  return 'movie';
}

export function SetupWizard() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const navigate = useNavigate();
  const desktop = desktopBridge();
  const { data: onboarding, reload: reloadOnboarding } = useApi<OnboardingState>(admin ? '/system/onboarding' : null, ['activity']);
  const { data: presets } = useApi<Preset[]>(admin ? '/quality/presets' : null);

  const [hydrated, setHydrated] = useState(false);
  const [path, setPath] = useState<WizardPath>('fresh');
  const [step, setStep] = useState<StepId>('start');
  const [media, setMedia] = useState<WizardMedia[]>(['movie', 'tv', 'music']);
  const [openInteractiveImport, setOpenInteractiveImport] = useState(false);
  const [detected, setDetected] = useState<DetectedLocalService[]>([]);
  const [probing, setProbing] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [desktopInfo, setDesktopInfo] = useState<MuseDesktopInfo | null>(null);
  const [desktopRestartNeeded, setDesktopRestartNeeded] = useState(false);

  // Redirect non-admins away cleanly.
  useEffect(() => {
    if (me && !admin) void navigate({ to: '/' });
  }, [me, admin, navigate]);

  // Hydrate initial step/path/media once from persisted wizard state.
  useEffect(() => {
    if (hydrated || !onboarding) return;
    const w = onboarding.wizard;
    if (w) {
      const nextPath: WizardPath = w.path === 'migrate' ? 'migrate' : 'fresh';
      setPath(nextPath);
      if (w.media?.length) setMedia(w.media);
      const allowed = stepsFor(nextPath);
      if (w.status === 'in_progress' && allowed.includes(w.step as StepId)) {
        setStep(w.step as StepId);
      }
    }
    setHydrated(true);
  }, [onboarding, hydrated]);

  // Load Desktop runtime info if running inside Muse 360 Desktop.
  useEffect(() => {
    if (!desktop) return;
    void desktop.getInfo().then(setDesktopInfo, () => undefined);
  }, [desktop]);

  // Probe common local loopback ports once to highlight running apps.
  const runProbe = useCallback(async () => {
    setProbing(true);
    try {
      const r = await api<{ services: DetectedLocalService[] }>('/system/probe-local');
      setDetected(r.services ?? []);
    } catch {
      setDetected([]);
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    if (admin) void runProbe();
  }, [admin, runProbe]);

  const steps = useMemo(() => stepsFor(path), [path]);
  const stepIdx = Math.max(0, steps.indexOf(step));

  const persistWizard = useCallback((patch: Partial<{ status: WizardStatus; path: WizardPath | null; step: string; media: WizardMedia[] }>) => {
    void api('/system/onboarding/wizard', { method: 'PUT', json: patch }).catch(() => undefined);
  }, []);

  const goStep = (next: StepId, nextPath: WizardPath = path) => {
    setStep(next);
    persistWizard({ status: 'in_progress', path: nextPath, step: next, media });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const skipWizard = async () => {
    setFinishing(true);
    try {
      await api('/system/onboarding/wizard', { method: 'PUT', json: { status: 'skipped', path, step, media } });
    } catch { /* ignore */ }
    setFinishing(false);
    void navigate({ to: '/' });
  };

  const finishWizard = async () => {
    setFinishing(true);
    try {
      await api('/system/onboarding/wizard', { method: 'PUT', json: { status: 'completed', path, step: 'ready', media } });
      await reloadLibrary();
    } catch { /* ignore */ }
    if (desktop && desktopRestartNeeded) {
      toast('Applying Desktop LAN setting and restarting Muse 360…');
      await desktop.restartServer().catch(() => undefined);
      return;
    }
    setFinishing(false);
    if (openInteractiveImport) {
      const firstFolder = onboarding?.summary?.folders[0];
      location.hash = firstFolder
        ? `#/library-import?path=${encodeURIComponent(firstFolder.path)}&kind=${firstFolder.kind}`
        : '#/library-import';
    } else {
      void navigate({ to: '/' });
    }
  };

  const toggleMedia = (m: WizardMedia) => {
    setMedia((cur) => {
      const next = cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m];
      if (!next.length) return cur; // keep at least one media type active
      persistWizard({ media: next });
      return next;
    });
  };

  const choosePathAndContinue = (chosen: WizardPath) => {
    setPath(chosen);
    const nextStep: StepId = chosen === 'migrate' ? 'import' : 'server';
    goStep(nextStep, chosen);
  };

  const env = onboarding?.environment;
  const counts = onboarding?.counts;
  const summary = onboarding?.summary;

  const detectedImports = detected.filter((d) => d.category === 'import');
  const detectedServers = detected.filter((d) => d.category === 'server');
  const detectedIndexers = detected.filter((d) => d.category === 'indexer');
  const detectedClients = detected.filter((d) => d.category === 'client');

  return (
    <div className="wizard-shell">
      <header className="wizard-topbar">
        <div className="wizard-brand">
          <Logo height={26} />
          <span className="wizard-pill-tag">Setup</span>
        </div>

        <nav className="wizard-rail" aria-label="Setup steps">
          {steps.map((id, i) => {
            const current = id === step;
            const past = i < stepIdx;
            return (
              <button
                key={id}
                type="button"
                className={`wizard-rail-step${current ? ' is-current' : ''}${past ? ' is-done' : ''}`}
                aria-current={current ? 'step' : undefined}
                onClick={() => goStep(id)}
              >
                <span className="wizard-rail-num">{past ? '✓' : i + 1}</span>
                <span className="wizard-rail-label">{STEP_LABELS[id]}</span>
              </button>
            );
          })}
        </nav>

        <button type="button" className="pill pill-glass pill-sm" disabled={finishing} onClick={() => void skipWizard()}>
          Skip to Muse 360
        </button>
      </header>

      <div className="wizard-stage">
        {step === 'start' && (
          <StartStep
            media={media}
            path={path}
            onToggleMedia={toggleMedia}
            onPickPath={choosePathAndContinue}
            detectedImports={detectedImports}
            detectedServers={detectedServers}
            detectedClients={detectedClients}
            detectedIndexers={detectedIndexers}
            probing={probing}
            onReprobe={() => void runProbe()}
            inContainer={Boolean(env?.inContainer)}
            isDesktop={Boolean(desktop || env?.isDesktop)}
          />
        )}

        {step === 'import' && (
          <ImportStep
            detected={detectedImports}
            servers={summary?.servers ?? []}
            onChanged={reloadOnboarding}
            onBack={() => goStep('start')}
            onNext={() => goStep('server')}
          />
        )}

        {step === 'server' && (
          <MediaServerStep
            media={media}
            hasPlexToken={Boolean(env?.hasPlexToken)}
            servers={summary?.servers ?? []}
            detected={detectedServers}
            onChanged={reloadOnboarding}
            onBack={() => goStep(path === 'migrate' ? 'import' : 'start')}
            onNext={() => goStep('library')}
          />
        )}

        {step === 'library' && (
          <LibraryAndQualityStep
            media={media}
            folders={summary?.folders ?? []}
            servers={summary?.servers ?? []}
            targets={summary?.targets ?? []}
            presets={presets ?? []}
            inContainer={Boolean(env?.inContainer)}
            openInteractiveImport={openInteractiveImport}
            onToggleInteractiveImport={setOpenInteractiveImport}
            onChanged={() => { reloadOnboarding(); void reloadLibrary(); }}
            onBack={() => goStep('server')}
            onNext={() => goStep('downloads')}
          />
        )}

        {step === 'downloads' && (
          <DownloadsStep
            media={media}
            indexers={summary?.indexers ?? []}
            clients={summary?.clients ?? []}
            folderCount={counts?.folders ?? 0}
            detectedIndexers={detectedIndexers}
            detectedClients={detectedClients}
            inContainer={Boolean(env?.inContainer)}
            onChanged={reloadOnboarding}
            onBack={() => goStep('library')}
            onNext={() => goStep('ready')}
          />
        )}

        {step === 'ready' && (
          <ReadyStep
            media={media}
            onboarding={onboarding}
            desktopInfo={desktopInfo}
            desktopRestartNeeded={desktopRestartNeeded}
            onDesktopUpdated={(info, restartNeeded) => {
              setDesktopInfo(info);
              if (restartNeeded) setDesktopRestartNeeded(true);
            }}
            openInteractiveImport={openInteractiveImport}
            finishing={finishing}
            onJumpStep={goStep}
            onBack={() => goStep('downloads')}
            onFinish={() => void finishWizard()}
            onChanged={reloadOnboarding}
          />
        )}
      </div>
    </div>
  );
}

// ---------- Step 1: Starting point & media focus ----------

function StartStep({
  media,
  path,
  onToggleMedia,
  onPickPath,
  detectedImports,
  detectedServers,
  detectedClients,
  detectedIndexers,
  probing,
  onReprobe,
  inContainer,
  isDesktop,
}: {
  media: WizardMedia[];
  path: WizardPath;
  onToggleMedia: (m: WizardMedia) => void;
  onPickPath: (p: WizardPath) => void;
  detectedImports: DetectedLocalService[];
  detectedServers: DetectedLocalService[];
  detectedClients: DetectedLocalService[];
  detectedIndexers: DetectedLocalService[];
  probing: boolean;
  onReprobe: () => void;
  inContainer: boolean;
  isDesktop: boolean;
}) {
  const totalLocal = detectedImports.length + detectedServers.length + detectedClients.length + detectedIndexers.length;
  return (
    <section className="wizard-card wizard-card-wide" aria-labelledby="wiz-start-title">
      <div className="wizard-head">
        <span className="page-kicker">
          {isDesktop ? 'Muse 360 Desktop · First-time setup' : inContainer ? 'Docker / Server · First-time setup' : 'First-time setup'}
        </span>
        <h1 id="wiz-start-title">Let’s tailor Muse 360 to your home</h1>
        <p className="muted">
          Tell us what you collect and how you’re starting out. Every step after this is optional, and you can skip straight into Muse 360 at any time.
        </p>
      </div>

      <div className="wizard-block">
        <h2 className="wizard-subhead">1. What do you collect?</h2>
        <div className="wizard-media-grid" role="group" aria-label="Media types">
          {MEDIA_OPTIONS.map((m) => {
            const on = media.includes(m.id);
            return (
              <button
                key={m.id}
                type="button"
                className={`wizard-choice-pill${on ? ' is-on' : ''}`}
                aria-pressed={on}
                onClick={() => onToggleMedia(m.id)}
              >
                <span className="wizard-choice-check" aria-hidden="true">{on ? '✓' : '+'}</span>
                <span className="wizard-choice-text">
                  <strong>{m.label}</strong>
                  <small className="muted">{m.hint}</small>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="wizard-block">
        <div className="wizard-block-head">
          <h2 className="wizard-subhead">2. How are you starting out?</h2>
          <button type="button" className="link-btn" onClick={onReprobe} disabled={probing}>
            {probing ? 'Scanning localhost…' : totalLocal > 0 ? `Detected ${totalLocal} local app${totalLocal === 1 ? '' : 's'} · Rescan` : 'Scan this machine for apps'}
          </button>
        </div>

        <div className="wizard-path-grid">
          <button
            type="button"
            className={`wizard-path-card${path === 'fresh' && detectedImports.length === 0 ? ' is-featured' : ''}`}
            onClick={() => onPickPath('fresh')}
          >
            <div className="wizard-path-top">
              <strong>Start fresh or connect existing folders</strong>
              <StatusPill tone="info">Fastest · 4 steps</StatusPill>
            </div>
            <p className="muted">
              Connect Plex, Jellyfin, Emby, or Navidrome, point Muse 360 at your media folders, choose quality presets, and optionally hook up downloads.
            </p>
            {detectedServers.length > 0 && (
              <div className="wizard-detect-row">
                {detectedServers.map((s) => (
                  <StatusPill key={s.id} tone="ok">Detected {s.name}</StatusPill>
                ))}
              </div>
            )}
            <span className="wizard-path-cta">Continue with fresh setup →</span>
          </button>

          <button
            type="button"
            className={`wizard-path-card${detectedImports.length > 0 ? ' is-featured' : ''}`}
            onClick={() => onPickPath('migrate')}
          >
            <div className="wizard-path-top">
              <strong>Move from Sonarr, Radarr, Lidarr, Seerr or Tautulli</strong>
              <StatusPill tone={detectedImports.length > 0 ? 'ok' : 'muted'}>
                {detectedImports.length > 0 ? 'Apps detected' : 'Migration'}
              </StatusPill>
            </div>
            <p className="muted">
              Bring over your libraries, quality profiles, indexers, download clients, requests, and watch history first — with optional 30-minute read-only side-by-side sync.
            </p>
            {detectedImports.length > 0 && (
              <div className="wizard-detect-row">
                {detectedImports.map((s) => (
                  <StatusPill key={s.id} tone="ok">Detected {s.name}</StatusPill>
                ))}
              </div>
            )}
            <span className="wizard-path-cta">Import from existing apps →</span>
          </button>
        </div>
      </div>
    </section>
  );
}

// ---------- Step 2 (Migrator): Import from *arr / Seerr / Tautulli ----------

function ImportStep({
  detected,
  servers,
  onChanged,
  onBack,
  onNext,
}: {
  detected: DetectedLocalService[];
  servers: { id: string; kind: string; name: string }[];
  onChanged: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const [app, setApp] = useState<(typeof IMPORT_APPS)[number][0]>(() => {
    const first = detected[0]?.kind;
    return IMPORT_APPS.some(([id]) => id === first) ? (first as (typeof IMPORT_APPS)[number][0]) : 'sonarr';
  });
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [configDir, setConfigDir] = useState('');
  const [dbPath, setDbPath] = useState('');
  const [keepSyncing, setKeepSyncing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [queued, setQueued] = useState<{ app: string; summary: string }[]>([]);

  const detectedForApp = detected.find((d) => d.kind === app);
  useEffect(() => {
    setError(undefined);
    setPreview(null);
    if (detectedForApp?.url) setUrl(detectedForApp.url);
    else setUrl('');
    setApiKey('');
  }, [app, detectedForApp?.url]);

  const plexServers = servers.filter((s) => s.kind === 'plex');

  const runPreview = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const body = app === 'seerr'
        ? { app, configDir: configDir.trim() }
        : app === 'tautulli'
          ? { app, dbPath: dbPath.trim() }
          : { app, url: url.trim(), apiKey: apiKey.trim() };
      const res = await api<ImportPreview>('/import/preview', { json: body });
      setPreview(res);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const uploadTautulli = async (file: File) => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch('api/import/tautulli/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      setPreview(data as ImportPreview);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const applyImport = async () => {
    if (!preview) return;
    setBusy(true);
    setError(undefined);
    try {
      await api(`/import/${preview.id}/apply`, {
        json: preview.app === 'tautulli' ? { userMap: {} } : { keepSyncing },
      });
      const label = IMPORT_APPS.find(([id]) => id === app)?.[1] ?? app;
      const topCounts = Object.entries(preview.counts)
        .filter(([, n]) => n > 0)
        .slice(0, 3)
        .map(([k, n]) => `${n.toLocaleString()} ${COUNT_LABEL[k] ?? k}`)
        .join(', ');
      setQueued((q) => [...q, { app: label, summary: topCounts || 'Queued in background' }]);
      setPreview(null);
      setApiKey('');
      toast(`Started importing from ${label}.`);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wizard-card" aria-labelledby="wiz-import-title">
      <div className="wizard-head">
        <span className="page-kicker">Migration · Read-only dry run</span>
        <h1 id="wiz-import-title">Bring over your existing apps</h1>
        <p className="muted">
          Muse 360 reads your existing apps without modifying them, previews everything first, and imports libraries, folders, quality rules, indexers, and clients automatically.
        </p>
      </div>

      {queued.length > 0 && (
        <div className="wizard-done-list">
          {queued.map((q, idx) => (
            <div key={`${q.app}-${idx}`} className="wizard-done-item">
              <StatusPill tone="ok">Importing</StatusPill>
              <strong>{q.app}</strong>
              <small className="muted">{q.summary}</small>
            </div>
          ))}
        </div>
      )}

      <div className="chips" role="group" aria-label="Source app">
        {IMPORT_APPS.map(([id, label]) => {
          const hit = detected.find((d) => d.kind === id);
          return (
            <button key={id} type="button" aria-pressed={app === id} onClick={() => setApp(id)}>
              {label}{hit ? ' ●' : ''}
            </button>
          );
        })}
      </div>

      {!preview ? (
        <div className="wizard-subpanel">
          {app === 'tautulli' && plexServers.length === 0 ? (
            <div className="callout">
              <strong>Connect Plex first for Tautulli history</strong>
              <small className="muted">Tautulli plays attach to your Plex server. Connect Plex in the next step, then you can upload <code>tautulli.db</code> anytime in Settings → Move from another app.</small>
            </div>
          ) : app === 'tautulli' ? (
            <div className="settings-stack">
              <form className="form" onSubmit={runPreview}>
                <label className="field">
                  <span className="field-label">Path to tautulli.db</span>
                  <input className="input-mono" value={dbPath} onChange={(e) => setDbPath(e.target.value)} placeholder="/config/tautulli/tautulli.db" required />
                </label>
                {error && <p className="form-error" role="alert">{error}</p>}
                <div className="toolbar">
                  <button className="pill pill-white" disabled={busy}>{busy ? 'Reading…' : 'Preview import'}</button>
                  <label className="pill pill-glass file-pick">
                    Upload tautulli.db instead
                    <input type="file" accept=".db,.sqlite,.sqlite3" disabled={busy} onChange={(e) => e.target.files?.[0] && void uploadTautulli(e.target.files[0])} />
                  </label>
                </div>
              </form>
            </div>
          ) : app === 'seerr' ? (
            <form className="form" onSubmit={runPreview}>
              <label className="field">
                <span className="field-label">Seerr / Overseerr config folder</span>
                <input className="input-mono" value={configDir} onChange={(e) => setConfigDir(e.target.value)} placeholder="/config/seerr" required />
                <small className="muted">The folder containing <code>settings.json</code> and <code>db/db.sqlite3</code>.</small>
              </label>
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="form-actions">
                <button className="pill pill-white" disabled={busy}>{busy ? 'Reading…' : 'Preview import'}</button>
              </div>
            </form>
          ) : (
            <form className="form" onSubmit={runPreview}>
              {detectedForApp && (
                <div className="wizard-detect-inline">
                  <StatusPill tone="ok">Detected locally</StatusPill>
                  <small className="muted">{detectedForApp.detail ?? detectedForApp.url}</small>
                </div>
              )}
              <div className="field-grid">
                <label className="field">
                  <span className="field-label">{IMPORT_APPS.find(([id]) => id === app)![1]} address</span>
                  <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={IMPORT_APPS.find(([id]) => id === app)![2]} required />
                </label>
                <label className="field">
                  <span className="field-label">API key</span>
                  <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="Settings → General in the old app" required />
                </label>
              </div>
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="form-actions">
                <button className="pill pill-white" disabled={busy}>{busy ? 'Connecting…' : 'Preview import'}</button>
              </div>
            </form>
          )}
        </div>
      ) : (
        <div className="wizard-subpanel">
          <div className="subcard-head">
            <strong>Ready to bring over from {IMPORT_APPS.find(([id]) => id === app)?.[1]}</strong>
            <StatusPill tone="info">Dry run</StatusPill>
          </div>
          <ul className="counts">
            {Object.entries(preview.counts)
              .filter(([, n]) => n > 0)
              .map(([k, n]) => (
                <li key={k}><strong>{n.toLocaleString()}</strong> {COUNT_LABEL[k] ?? k}</li>
              ))}
          </ul>
          {preview.maskedSecrets > 0 && (
            <div className="callout callout-warn">
              {preview.maskedSecrets} indexer{preview.maskedSecrets === 1 ? '' : 's'} or download client{preview.maskedSecrets === 1 ? '' : 's'} have masked passwords that the old app won’t export. They’ll be added paused so you can re-enter passwords in Settings or the Downloads step.
            </div>
          )}
          {preview.app !== 'tautulli' && (
            <label className="setting-row is-switch switch">
              <span className="setting-row-main">
                <span className="setting-row-title">Keep syncing every 30 minutes</span>
                <small className="muted">Run Muse 360 safely side by side with your old app until you’re ready to switch over.</small>
              </span>
              <input type="checkbox" checked={keepSyncing} onChange={(e) => setKeepSyncing(e.target.checked)} />
            </label>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="form-actions">
            <button type="button" className="pill pill-brand" disabled={busy} onClick={() => void applyImport()}>
              {busy ? 'Starting import…' : 'Start import'}
            </button>
            <button type="button" className="pill pill-glass" disabled={busy} onClick={() => setPreview(null)}>Back</button>
          </div>
        </div>
      )}

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" onClick={onBack}>← Back</button>
        <div className="wizard-foot-right">
          <button type="button" className="pill pill-white" onClick={onNext}>
            {queued.length > 0 ? 'Continue →' : 'Skip for now →'}
          </button>
        </div>
      </footer>
    </section>
  );
}

// ---------- Step 2/3: Connect Media Server (Plex / Jellyfin / Emby / Navidrome) ----------

function MediaServerStep({
  media,
  hasPlexToken,
  servers,
  detected,
  onChanged,
  onBack,
  onNext,
}: {
  media: WizardMedia[];
  hasPlexToken: boolean;
  servers: { id: string; kind: string; name: string }[];
  detected: DetectedLocalService[];
  onChanged: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const showMusic = media.includes('music');
  const [tab, setTab] = useState<'plex' | 'jellyfin' | 'subsonic'>(() => {
    if (hasPlexToken || detected.some((d) => d.kind === 'plex')) return 'plex';
    if (detected.some((d) => d.kind === 'jellyfin' || d.kind === 'emby')) return 'jellyfin';
    if (showMusic && detected.some((d) => d.kind === 'subsonic')) return 'subsonic';
    return 'plex';
  });

  const [plexData, setPlexData] = useState<PlexServersRes | null>(null);
  const [loadingPlex, setLoadingPlex] = useState(false);
  const [plexAuthUrl, setPlexAuthUrl] = useState<string | null>(null);
  const plexAbort = useRef<AbortController | null>(null);
  const [manualPlex, setManualPlex] = useState(false);
  const [plexManualName, setPlexManualName] = useState('Plex');
  const [plexManualUrl, setPlexManualUrl] = useState(() => detected.find((d) => d.kind === 'plex')?.url ?? 'http://127.0.0.1:32400');

  const detectedJf = detected.find((d) => d.kind === 'jellyfin' || d.kind === 'emby');
  const [jfKind, setJfKind] = useState<'jellyfin' | 'emby'>(detectedJf?.kind === 'emby' ? 'emby' : 'jellyfin');
  const [jfName, setJfName] = useState(detectedJf?.name ?? 'Jellyfin');
  const [jfUrl, setJfUrl] = useState(detectedJf?.url ?? '');
  const [jfKey, setJfKey] = useState('');

  const detectedNav = detected.find((d) => d.kind === 'subsonic');
  const [navName, setNavName] = useState('Navidrome');
  const [navUrl, setNavUrl] = useState(detectedNav?.url ?? '');
  const [navUser, setNavUser] = useState('');
  const [navPass, setNavPass] = useState('');

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [peopleDone, setPeopleDone] = useState<string>();
  const [historyDone, setHistoryDone] = useState<string>();

  // If the owner already signed in with Plex on Step 0, fetch their Plex servers immediately with zero second OAuth!
  useEffect(() => {
    if (!hasPlexToken) return;
    setLoadingPlex(true);
    void api<PlexServersRes>('/plex/servers')
      .then((res) => setPlexData(res))
      .catch(() => undefined)
      .finally(() => setLoadingPlex(false));
  }, [hasPlexToken]);

  useEffect(() => () => { plexAbort.current?.abort(); }, []);

  const signInPlex = async () => {
    plexAbort.current?.abort();
    const ctrl = new AbortController();
    plexAbort.current = ctrl;
    setBusy('plex-pin');
    setError(undefined);
    try {
      const r = await plexPopup<{ done: boolean; user?: { username: string }; servers?: PlexServerInfo[] }>(
        '/plex/pin',
        (id) => `/plex/pin/${id}`,
        { signal: ctrl.signal, onOpen: (url) => setPlexAuthUrl(url) },
      );
      setPlexData({ connected: true, user: r.user ?? null, servers: r.servers ?? [] });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') setError((err as Error).message);
    } finally {
      setBusy(null);
      setPlexAuthUrl(null);
      plexAbort.current = null;
    }
  };

  const cancelPlex = () => {
    plexAbort.current?.abort();
    plexAbort.current = null;
    setPlexAuthUrl(null);
    setBusy(null);
  };

  const connectPlexServer = async (name: string, settings: { machineId: string } | { url: string }) => {
    setBusy(`connect:${name}`);
    setError(undefined);
    try {
      await api('/media-servers', { json: { kind: 'plex', name, settings } });
      toast(`Connected ${name}. Syncing library in the background.`);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connectJellyfin = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('jf');
    setError(undefined);
    try {
      await api('/media-servers', { json: { kind: jfKind, name: jfName.trim(), settings: { url: jfUrl.trim(), apiKey: jfKey.trim() } } });
      toast(`Connected ${jfName}.`);
      setJfKey('');
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connectNavidrome = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('nav');
    setError(undefined);
    try {
      await api('/media-servers', { json: { kind: 'subsonic', name: navName.trim(), settings: { url: navUrl.trim(), username: navUser.trim(), password: navPass } } });
      toast(`Connected ${navName}.`);
      setNavPass('');
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const importPlexPeople = async () => {
    setBusy('import-people');
    try {
      const r = await api<{ added: number; linked: number }>('/users/import-plex', { method: 'POST' });
      const msg = r.added || r.linked ? `Added ${r.added}, linked ${r.linked} Plex accounts.` : 'All Plex friends & Home members are already added.';
      setPeopleDone(msg);
      toast(msg);
      onChanged();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const importJellyfinPeople = async () => {
    setBusy('import-jf-people');
    try {
      const r = await api<{ added: number; linked: number; kind: string }>('/users/import-jellyfin', { method: 'POST' });
      const msg = r.added || r.linked ? `Added ${r.added}, linked ${r.linked} ${r.kind} accounts.` : 'All server users are already added.';
      setPeopleDone(msg);
      toast(msg);
      onChanged();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const importPlexHistory = async (serverId: string, name: string) => {
    setBusy('import-history');
    try {
      await api(`/media-servers/${serverId}/import-history`, { method: 'POST' });
      const msg = `Importing watch history from ${name} in the background.`;
      setHistoryDone(msg);
      toast(msg);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connectedPlex = servers.find((s) => s.kind === 'plex');
  const connectedJf = servers.find((s) => s.kind === 'jellyfin' || s.kind === 'emby');

  return (
    <section className="wizard-card" aria-labelledby="wiz-server-title">
      <div className="wizard-head">
        <span className="page-kicker">Playback &amp; watch history</span>
        <h1 id="wiz-server-title">Connect your media server</h1>
        <p className="muted">
          Muse 360 triggers instant library scans when new files land, tracks what your household watches, and puts <strong>Play</strong> links on every title.
        </p>
      </div>

      {servers.length > 0 && (
        <div className="wizard-done-list">
          {servers.map((s) => (
            <div key={s.id} className="wizard-done-item">
              <StatusPill tone="ok">Connected</StatusPill>
              <strong>{s.name}</strong>
              <small className="muted">{s.kind === 'subsonic' ? 'Navidrome' : s.kind[0]!.toUpperCase() + s.kind.slice(1)}</small>
            </div>
          ))}
        </div>
      )}

      {(connectedPlex || connectedJf) && (
        <div className="wizard-quick-extras">
          <strong>Quick household sync</strong>
          <div className="toolbar">
            {connectedPlex && (
              <>
                <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'import-people'} onClick={() => void importPlexPeople()}>
                  {busy === 'import-people' ? 'Importing…' : 'Import Plex friends & Home'}
                </button>
                <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'import-history'} onClick={() => void importPlexHistory(connectedPlex.id, connectedPlex.name)}>
                  {busy === 'import-history' ? 'Starting…' : 'Import past watch history'}
                </button>
              </>
            )}
            {connectedJf && (
              <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'import-jf-people'} onClick={() => void importJellyfinPeople()}>
                {busy === 'import-jf-people' ? 'Importing…' : `Import ${connectedJf.kind === 'emby' ? 'Emby' : 'Jellyfin'} users`}
              </button>
            )}
          </div>
          {(peopleDone || historyDone) && (
            <small className="muted">{[peopleDone, historyDone].filter(Boolean).join(' · ')}</small>
          )}
        </div>
      )}

      <div className="chips" role="tablist" aria-label="Media server type">
        <button type="button" role="tab" aria-selected={tab === 'plex'} aria-pressed={tab === 'plex'} onClick={() => { setTab('plex'); setError(undefined); }}>
          Plex{detected.some((d) => d.kind === 'plex') ? ' ●' : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'jellyfin'} aria-pressed={tab === 'jellyfin'} onClick={() => { setTab('jellyfin'); setError(undefined); }}>
          Jellyfin / Emby{detectedJf ? ' ●' : ''}
        </button>
        {showMusic && (
          <button type="button" role="tab" aria-selected={tab === 'subsonic'} aria-pressed={tab === 'subsonic'} onClick={() => { setTab('subsonic'); setError(undefined); }}>
            Navidrome{detectedNav ? ' ●' : ''}
          </button>
        )}
      </div>

      <div className="wizard-subpanel">
        {tab === 'plex' && (
          <div className="settings-stack">
            {loadingPlex ? (
              <p className="muted">Checking your Plex account for servers…</p>
            ) : plexData?.connected ? (
              <>
                <div className="subcard-head">
                  <strong>Choose a Plex server{plexData.user?.username ? ` (${plexData.user.username})` : ''}</strong>
                  <button type="button" className="link-btn" onClick={() => void signInPlex()} disabled={busy !== null}>Switch Plex account</button>
                </div>
                {plexData.servers.length > 0 ? (
                  <div className="wizard-server-list">
                    {plexData.servers.map((s) => {
                      const already = servers.some((x) => x.kind === 'plex' && x.name === s.name);
                      return (
                        <button
                          key={s.machineId}
                          type="button"
                          className={`wizard-server-pick${already ? ' is-connected' : ''}`}
                          disabled={busy !== null || already}
                          onClick={() => void connectPlexServer(s.name, { machineId: s.machineId })}
                        >
                          <span>
                            <strong>{s.name}</strong>
                            <small className="muted">{s.owned ? 'Owned by you' : 'Shared with you'} · {s.connections.length} address{s.connections.length === 1 ? '' : 'es'}</small>
                          </span>
                          <StatusPill tone={already ? 'ok' : 'info'}>
                            {already ? 'Connected' : busy === `connect:${s.name}` ? 'Connecting…' : 'Connect'}
                          </StatusPill>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="muted">No Plex servers were returned for this account. You can enter a local address below instead.</p>
                )}
                <button type="button" className="link-btn" onClick={() => setManualPlex((m) => !m)}>
                  {manualPlex ? 'Hide manual address' : 'Enter a Plex address manually instead'}
                </button>
              </>
            ) : plexAuthUrl ? (
              <div className="callout">
                <strong>Waiting for Plex approval…</strong>
                <small className="muted">Approve Muse 360 in the Plex window that opened, then return here to pick your server.</small>
                <div className="toolbar">
                  <a className="pill pill-glass pill-sm" href={plexAuthUrl} target="_blank" rel="noreferrer">Open Plex again</a>
                  <button type="button" className="pill pill-glass pill-sm" onClick={cancelPlex}>Cancel</button>
                </div>
              </div>
            ) : (
              <>
                <p className="muted">Sign in with Plex once and Muse 360 automatically discovers your local &amp; remote server addresses.</p>
                <div className="toolbar">
                  <button type="button" className="pill pill-white" disabled={busy !== null} onClick={() => void signInPlex()}>
                    Sign in with Plex
                  </button>
                  <button type="button" className="pill pill-glass" onClick={() => setManualPlex((m) => !m)}>
                    {manualPlex ? 'Hide manual address' : 'Use manual URL'}
                  </button>
                </div>
              </>
            )}

            {manualPlex && (
              <form
                className="form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void connectPlexServer(plexManualName.trim() || 'Plex', { url: plexManualUrl.trim() });
                }}
              >
                <div className="field-grid">
                  <label className="field">
                    <span className="field-label">Name</span>
                    <input value={plexManualName} onChange={(e) => setPlexManualName(e.target.value)} required />
                  </label>
                  <label className="field">
                    <span className="field-label">Plex address</span>
                    <input type="url" value={plexManualUrl} onChange={(e) => setPlexManualUrl(e.target.value)} placeholder="http://192.168.1.10:32400" required />
                  </label>
                </div>
                <div className="form-actions">
                  <button className="pill pill-white" disabled={busy !== null}>Connect Plex</button>
                </div>
              </form>
            )}
          </div>
        )}

        {tab === 'jellyfin' && (
          <form className="form" onSubmit={connectJellyfin}>
            {detectedJf && (
              <div className="wizard-detect-inline">
                <StatusPill tone="ok">Detected locally</StatusPill>
                <small className="muted">{detectedJf.detail ?? detectedJf.url}</small>
              </div>
            )}
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Server</span>
                <select value={jfKind} onChange={(e) => setJfKind(e.target.value as 'jellyfin' | 'emby')}>
                  <option value="jellyfin">Jellyfin</option>
                  <option value="emby">Emby</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">Name</span>
                <input value={jfName} onChange={(e) => setJfName(e.target.value)} placeholder="Living room" required />
              </label>
              <label className="field">
                <span className="field-label">Address</span>
                <input type="url" value={jfUrl} onChange={(e) => setJfUrl(e.target.value)} placeholder="http://192.168.1.10:8096" required />
              </label>
              <label className="field">
                <span className="field-label">API key</span>
                <input type="password" value={jfKey} onChange={(e) => setJfKey(e.target.value)} placeholder="Dashboard → API Keys" required />
              </label>
            </div>
            <div className="form-actions">
              <button className="pill pill-white" disabled={busy !== null}>{busy === 'jf' ? 'Testing…' : 'Test & connect'}</button>
            </div>
          </form>
        )}

        {tab === 'subsonic' && (
          <form className="form" onSubmit={connectNavidrome}>
            {detectedNav && (
              <div className="wizard-detect-inline">
                <StatusPill tone="ok">Detected locally</StatusPill>
                <small className="muted">{detectedNav.detail ?? detectedNav.url}</small>
              </div>
            )}
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Name</span>
                <input value={navName} onChange={(e) => setNavName(e.target.value)} required />
              </label>
              <label className="field">
                <span className="field-label">Address</span>
                <input type="url" value={navUrl} onChange={(e) => setNavUrl(e.target.value)} placeholder="http://192.168.1.10:4533" required />
              </label>
              <label className="field">
                <span className="field-label">Username</span>
                <input value={navUser} onChange={(e) => setNavUser(e.target.value)} required />
              </label>
              <label className="field">
                <span className="field-label">Password</span>
                <input type="password" value={navPass} onChange={(e) => setNavPass(e.target.value)} required />
              </label>
            </div>
            <div className="form-actions">
              <button className="pill pill-white" disabled={busy !== null}>{busy === 'nav' ? 'Testing…' : 'Test & connect'}</button>
            </div>
          </form>
        )}

        {error && <p className="form-error" role="alert">{error}</p>}
      </div>

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" onClick={onBack}>← Back</button>
        <div className="wizard-foot-right">
          <button type="button" className="pill pill-white" onClick={onNext}>
            {servers.length > 0 ? 'Continue →' : 'Skip for now →'}
          </button>
        </div>
      </footer>
    </section>
  );
}

// ---------- Step 3/4: Library Folders & Quality Preferences ----------

function LibraryAndQualityStep({
  media,
  folders,
  servers,
  targets,
  presets,
  inContainer,
  openInteractiveImport,
  onToggleInteractiveImport,
  onChanged,
  onBack,
  onNext,
}: {
  media: WizardMedia[];
  folders: { id: string; path: string; kind: string; works: number }[];
  servers: { id: string; kind: string; name: string }[];
  targets: { id: string; name: string; isDefault: boolean; kind: string | null }[];
  presets: Preset[];
  inContainer: boolean;
  openInteractiveImport: boolean;
  onToggleInteractiveImport: (on: boolean) => void;
  onChanged: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const desktop = desktopBridge();
  const [folderPath, setFolderPath] = useState('');
  const [folderKind, setFolderKind] = useState<'movie' | 'series' | 'music'>(() => (media.includes('movie') ? 'movie' : media.includes('tv') ? 'series' : 'music'));
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browseData, setBrowseData] = useState<BrowseResult | null>(null);
  const [detectedSubs, setDetectedSubs] = useState<DetectedSubfolder[] | null>(null);
  const [selectedSubs, setSelectedSubs] = useState<Record<string, boolean>>({});
  const [serverFolders, setServerFolders] = useState<{ serverId: string; serverName: string; data: ServerFoldersRes } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  const primaryServer = servers.find((s) => s.kind !== 'subsonic');

  // Inspect connected media server's library locations to offer 1-click folder adds or Docker path mappings.
  useEffect(() => {
    if (!primaryServer) { setServerFolders(null); return; }
    let live = true;
    void api<ServerFoldersRes>(`/media-servers/${primaryServer.id}/folders`)
      .then((data) => { if (live) setServerFolders({ serverId: primaryServer.id, serverName: primaryServer.name, data }); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [primaryServer?.id, primaryServer?.name, folders.length]);

  const loadBrowse = async (target?: string) => {
    setBusy('browse');
    setError(undefined);
    try {
      const qs = target ? `?path=${encodeURIComponent(target)}` : '';
      const res = await api<BrowseResult>(`/library-import/browse${qs}`);
      setBrowseData(res);
      setBrowserOpen(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const detectUnder = async (parentPath: string) => {
    setBusy('detect');
    setError(undefined);
    try {
      const res = await api<{ folders: DetectedSubfolder[] }>(`/library-import/detect?path=${encodeURIComponent(parentPath)}`);
      const list = res.folders ?? [];
      setDetectedSubs(list);
      setSelectedSubs(Object.fromEntries(list.map((f) => [f.path, true])));
      if (!list.length) toast(`No media subfolders detected inside ${parentPath} — you can still add it directly below.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addRootFolder = async (p: string, k: 'movie' | 'series' | 'music') => {
    setBusy(`add:${p}`);
    setError(undefined);
    try {
      await api('/root-folders', { json: { path: p.trim(), kind: k } });
      toast(`Added ${p}. Scanning in the background.`);
      setFolderPath('');
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addSelectedSubfolders = async () => {
    if (!detectedSubs) return;
    const picks = detectedSubs.filter((f) => selectedSubs[f.path]);
    if (!picks.length) return;
    setBusy('add-batch');
    setError(undefined);
    let added = 0;
    for (const f of picks) {
      try {
        await api('/root-folders', { json: { path: f.path, kind: f.kind } });
        added++;
      } catch (err) {
        setError((err as Error).message);
      }
    }
    if (added) {
      toast(`Added ${added} library folder${added === 1 ? '' : 's'}.`);
      setDetectedSubs(null);
      onChanged();
    }
    setBusy(null);
  };

  const applyServerMappings = async () => {
    if (!serverFolders || !serverFolders.data.suggestions.length) return;
    setBusy('map-server');
    try {
      const merged = [...serverFolders.data.mappings, ...serverFolders.data.suggestions];
      await api(`/media-servers/${serverFolders.serverId}/folders`, { method: 'PUT', json: merged });
      toast(`Saved ${serverFolders.data.suggestions.length} folder mapping${serverFolders.data.suggestions.length === 1 ? '' : 's'} for ${serverFolders.serverName}.`);
      const fresh = await api<ServerFoldersRes>(`/media-servers/${serverFolders.serverId}/folders`);
      setServerFolders({ ...serverFolders, data: fresh });
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const pickPreset = async (p: Preset, makeDefault: boolean) => {
    setBusy(`preset:${p.id}`);
    try {
      const existing = targets.find((t) => t.name === p.name);
      const { id: _pid, ...config } = p;
      if (existing) {
        await api(`/quality/targets/${existing.id}`, { method: 'PUT', json: { name: p.name, config, isDefault: makeDefault || existing.isDefault } });
      } else {
        await api('/quality/targets', { method: 'POST', json: { name: p.name, config, isDefault: makeDefault } });
      }
      toast(`Saved “${p.name}”${makeDefault ? ' as your default Quality Target' : ''}.`);
      onChanged();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const showVideo = media.includes('movie') || media.includes('tv');
  const showMusic = media.includes('music');
  const videoPresets = presets.filter((p) => p.kind !== 'music');
  const musicPresets = presets.filter((p) => p.kind === 'music');
  const defaultTargetName = targets.find((t) => t.isDefault)?.name;

  // Candidate paths reported by Plex/Jellyfin that aren't already configured as Muse root folders.
  const existingPaths = new Set(folders.map((f) => f.path.toLowerCase()));
  const serverPathSuggestions = (serverFolders?.data.libraries ?? [])
    .flatMap((lib) => lib.locations.map((loc) => ({ libName: lib.name, path: loc, kind: guessKindFromName(lib.name) })))
    .filter((x) => x.path && !existingPaths.has(x.path.toLowerCase()));

  return (
    <section className="wizard-card wizard-card-wide" aria-labelledby="wiz-lib-title">
      <div className="wizard-head">
        <span className="page-kicker">Your collection</span>
        <h1 id="wiz-lib-title">Library folders &amp; quality</h1>
        <p className="muted">
          Point Muse 360 at where your media lives (it never deletes files without asking), and pick a plain-language quality goal.
        </p>
      </div>

      {/* Part A: Library Folders */}
      <div className="wizard-block">
        <div className="wizard-block-head">
          <h2 className="wizard-subhead">Library folders</h2>
          <div className="toolbar">
            {desktop && (
              <button
                type="button"
                className="pill pill-glass pill-sm"
                onClick={async () => {
                  const chosen = await desktop.pickFolder(folderPath || undefined);
                  if (chosen) {
                    setFolderPath(chosen);
                    void detectUnder(chosen);
                  }
                }}
              >
                Choose folder…
              </button>
            )}
            <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'browse'} onClick={() => void loadBrowse(folderPath || undefined)}>
              {browserOpen ? 'Refresh browser' : 'Browse folders'}
            </button>
          </div>
        </div>

        {folders.length > 0 && (
          <div className="wizard-done-list">
            {folders.map((f) => (
              <div key={f.id} className="wizard-done-item">
                <KindTag kind={f.kind} />
                <code>{f.path}</code>
                <small className="muted">{f.works} {f.works === 1 ? 'title' : 'titles'}</small>
              </div>
            ))}
          </div>
        )}

        {serverFolders && serverFolders.data.suggestions.length > 0 && (
          <div className="callout">
            <strong>Suggested path mapping for {serverFolders.serverName}</strong>
            <small className="muted">
              {serverFolders.data.suggestions.map((m) => `${m.from} → ${m.to}`).join(' · ')}
            </small>
            <div className="toolbar">
              <button type="button" className="pill pill-brand pill-sm" disabled={busy === 'map-server'} onClick={() => void applyServerMappings()}>
                {busy === 'map-server' ? 'Saving…' : 'Apply suggested mapping'}
              </button>
            </div>
          </div>
        )}

        {!inContainer && serverPathSuggestions.length > 0 && (
          <div className="wizard-subpanel">
            <div className="subcard-head">
              <strong>Folders found on {serverFolders?.serverName}</strong>
              <small className="muted">Click any to add to Muse 360</small>
            </div>
            <div className="wizard-suggest-chips">
              {serverPathSuggestions.slice(0, 6).map((s) => (
                <button
                  key={s.path}
                  type="button"
                  className="pill pill-glass pill-sm"
                  disabled={busy !== null}
                  onClick={() => void addRootFolder(s.path, s.kind)}
                >
                  + {s.libName} (<code>{s.path}</code>)
                </button>
              ))}
            </div>
          </div>
        )}

        {browserOpen && browseData && (
          <div className="wizard-subpanel">
            <div className="subcard-head">
              <div className="toolbar">
                {browseData.parent && (
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => void loadBrowse(browseData.parent!)}>↑ Up</button>
                )}
                <code>{browseData.path || 'Drives'}</code>
              </div>
              <div className="toolbar">
                {browseData.path && (
                  <>
                    <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'detect'} onClick={() => { setFolderPath(browseData.path); void detectUnder(browseData.path); setBrowserOpen(false); }}>
                      Auto-detect subfolders
                    </button>
                    <button type="button" className="pill pill-brand pill-sm" onClick={() => { setFolderPath(browseData.path); setBrowserOpen(false); }}>
                      Use this folder
                    </button>
                  </>
                )}
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setBrowserOpen(false)}>Close</button>
              </div>
            </div>
            {browseData.quick.length > 0 && (
              <div className="chips" role="group" aria-label="Quick locations">
                {browseData.quick.map((q) => (
                  <button key={q.path} type="button" aria-pressed={q.path === browseData.path} onClick={() => void loadBrowse(q.path)}>{q.label}</button>
                ))}
              </div>
            )}
            {browseData.entries.length > 0 && (
              <ul className="libimp-dir-grid">
                {browseData.entries.slice(0, 48).map((e) => (
                  <li key={e.path}>
                    <button type="button" className="libimp-dir-btn" onClick={() => void loadBrowse(e.path)}>
                      <span className="libimp-dir-icon" aria-hidden="true">▸</span>
                      <span className="libimp-dir-name">{e.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {detectedSubs && detectedSubs.length > 0 && (
          <div className="wizard-subpanel">
            <div className="subcard-head">
              <strong>Auto-detected media folders</strong>
              <button type="button" className="link-btn" onClick={() => setDetectedSubs(null)}>Dismiss</button>
            </div>
            <ul className="rows">
              {detectedSubs.map((f) => (
                <li key={f.path} className="row">
                  <label className="wizard-check-row">
                    <input
                      type="checkbox"
                      checked={Boolean(selectedSubs[f.path])}
                      onChange={(e) => setSelectedSubs((s) => ({ ...s, [f.path]: e.target.checked }))}
                    />
                    <KindTag kind={f.kind} />
                    <span className="row-main">
                      <code>{f.path}</code>
                      <small className="muted">{f.reason} · ~{f.estimatedItems} items</small>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="form-actions">
              <button type="button" className="pill pill-brand" disabled={busy === 'add-batch'} onClick={() => void addSelectedSubfolders()}>
                {busy === 'add-batch' ? 'Adding…' : 'Add selected folders'}
              </button>
            </div>
          </div>
        )}

        <form
          className="wizard-inline-add"
          onSubmit={(e) => {
            e.preventDefault();
            if (folderPath.trim()) void addRootFolder(folderPath, folderKind);
          }}
        >
          <input
            className="input-mono"
            value={folderPath}
            onChange={(e) => setFolderPath(e.target.value)}
            placeholder={desktop ? 'Pick a folder or enter a full path' : inContainer ? '/media/movies' : '/path/to/movies'}
            aria-label="Library folder path"
          />
          <select value={folderKind} onChange={(e) => setFolderKind(e.target.value as 'movie' | 'series' | 'music')} aria-label="Folder media type">
            <option value="movie">Movies</option>
            <option value="series">TV shows</option>
            <option value="music">Music</option>
          </select>
          <button className="pill pill-white" disabled={!folderPath.trim() || busy !== null}>Add folder</button>
        </form>

        {error && <p className="form-error" role="alert">{error}</p>}

        {folders.length > 0 && (
          <label className="setting-row is-switch switch wizard-switch-card">
            <span className="setting-row-main">
              <span className="setting-row-title">Open interactive cover-art Library Import when setup finishes</span>
              <small className="muted">Recommended if your existing folders have messy filenames or you want to confirm matches before importing.</small>
            </span>
            <input type="checkbox" checked={openInteractiveImport} onChange={(e) => onToggleInteractiveImport(e.target.checked)} />
          </label>
        )}
      </div>

      {/* Part B: Quality Targets */}
      <div className="wizard-block">
        <h2 className="wizard-subhead">Quality preference</h2>
        <p className="muted wizard-block-note">
          Pick a starting point — no custom format spreadsheets or regex needed. You can fine-tune or create multi-version targets later in Settings → Quality.
        </p>

        {showVideo && videoPresets.length > 0 && (
          <div className="wizard-preset-grid">
            {videoPresets.map((p) => {
              const isSelected = defaultTargetName === p.name || (!defaultTargetName && p.id === 'balanced1080p');
              const isSaved = targets.some((t) => t.name === p.name);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`wizard-preset-card${isSelected ? ' is-selected' : ''}`}
                  disabled={busy === `preset:${p.id}`}
                  onClick={() => void pickPreset(p, true)}
                >
                  <div className="wizard-preset-top">
                    <strong>{p.name}</strong>
                    {defaultTargetName === p.name ? (
                      <StatusPill tone="ok">Default</StatusPill>
                    ) : isSaved ? (
                      <StatusPill tone="info">Added</StatusPill>
                    ) : !defaultTargetName && p.id === 'balanced1080p' ? (
                      <StatusPill tone="muted">Built-in default</StatusPill>
                    ) : null}
                  </div>
                  <small className="muted">{PRESET_DESC[p.id] ?? 'Balanced preset.'}</small>
                </button>
              );
            })}
          </div>
        )}

        {showMusic && musicPresets.length > 0 && (
          <>
            <h3 className="sub-label" style={{ marginTop: '0.85rem' }}>Music quality</h3>
            <div className="wizard-preset-grid">
              {musicPresets.map((p) => {
                const isSaved = targets.some((t) => t.name === p.name);
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`wizard-preset-card${isSaved ? ' is-selected' : ''}`}
                    disabled={busy === `preset:${p.id}`}
                    onClick={() => void pickPreset(p, !showVideo)}
                  >
                    <div className="wizard-preset-top">
                      <strong>{p.name}</strong>
                      {isSaved && <StatusPill tone="ok">Active</StatusPill>}
                    </div>
                    <small className="muted">{PRESET_DESC[p.id] ?? 'Music preset.'}</small>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" onClick={onBack}>← Back</button>
        <div className="wizard-foot-right">
          <button type="button" className="pill pill-white" onClick={onNext}>Continue →</button>
        </div>
      </footer>
    </section>
  );
}

// ---------- Step 4: Automation (Indexers, Download Clients & Hardlink Check) ----------

function DownloadsStep({
  media,
  indexers,
  clients,
  folderCount,
  detectedIndexers,
  detectedClients,
  inContainer,
  onChanged,
  onBack,
  onNext,
}: {
  media: WizardMedia[];
  indexers: { id: string; name: string; implementation: string; enabled: boolean }[];
  clients: { id: string; name: string; implementation: string; enabled: boolean }[];
  folderCount: number;
  detectedIndexers: DetectedLocalService[];
  detectedClients: DetectedLocalService[];
  inContainer: boolean;
  onChanged: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const showMusic = media.includes('music');
  const [idxMode, setIdxMode] = useState<'prowlarr' | 'manual' | null>(() => (detectedIndexers.length > 0 ? 'prowlarr' : null));
  const [prowUrl, setProwUrl] = useState(() => detectedIndexers.find((d) => d.kind === 'prowlarr')?.url ?? '');
  const [prowKey, setProwKey] = useState('');

  const [manImpl, setManImpl] = useState('torznab');
  const [manName, setManName] = useState('');
  const [manUrl, setManUrl] = useState('');
  const [manKey, setManKey] = useState('');

  const visibleClients = DOWNLOAD_CLIENTS.filter((c) => !c.musicOnly || showMusic);
  const [clientImpl, setClientImpl] = useState<string | null>(() => detectedClients[0]?.kind ?? null);
  const activeClient = visibleClients.find((c) => c.id === clientImpl) ?? null;
  const detectedClientMatch = detectedClients.find((d) => d.kind === clientImpl);

  const [cliName, setCliName] = useState('');
  const [cliUrl, setCliUrl] = useState('');
  const [cliUser, setCliUser] = useState('');
  const [cliPass, setCliPass] = useState('');
  const [cliKey, setCliKey] = useState('');
  const [cliCat, setCliCat] = useState('muse');

  const [hardlinks, setHardlinks] = useState<HardlinkReport | null>(null);
  const [mapRemote, setMapRemote] = useState('');
  const [mapLocal, setMapLocal] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!activeClient) return;
    setCliName(activeClient.name);
    setCliUrl(detectedClientMatch?.url ?? '');
    setCliUser('');
    setCliPass('');
    setCliKey('');
    setError(undefined);
  }, [clientImpl, activeClient, detectedClientMatch?.url]);

  // Run automatic hardlink / filesystem check once folders + download clients exist.
  useEffect(() => {
    if (!folderCount || !clients.length) { setHardlinks(null); return; }
    let live = true;
    void api<HardlinkReport>('/system/hardlinks')
      .then((r) => { if (live) setHardlinks(r); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [folderCount, clients.length]);

  const importProwlarr = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('prowlarr');
    setError(undefined);
    try {
      const r = await api<{ added: number; total: number }>('/indexers/prowlarr', { json: { url: prowUrl.trim(), apiKey: prowKey.trim() } });
      toast(`Imported ${r.added} of ${r.total} indexers from Prowlarr.`);
      setProwKey('');
      setIdxMode(null);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addManualIndexer = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('indexer');
    setError(undefined);
    try {
      await api('/indexers', {
        json: {
          name: manName.trim(),
          implementation: manImpl,
          settings: { url: manUrl.trim(), ...(manKey.trim() ? { apiKey: manKey.trim() } : {}) },
        },
      });
      toast(`Added indexer ${manName}.`);
      setManName('');
      setManUrl('');
      setManKey('');
      setIdxMode(null);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addClient = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeClient) return;
    setBusy('client');
    setError(undefined);
    try {
      const settings: Record<string, string> = { url: cliUrl.trim() };
      if (cliUser.trim()) settings.username = cliUser.trim();
      if (cliPass) settings.password = cliPass;
      if (cliKey.trim()) settings.apiKey = cliKey.trim();
      if (cliCat.trim()) settings.category = cliCat.trim();
      await api('/download-clients', {
        json: { name: cliName.trim(), implementation: activeClient.id, category: cliCat.trim() || undefined, settings },
      });
      toast(`Connected ${cliName}.`);
      setClientImpl(null);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addPathMapping = async (e: FormEvent) => {
    e.preventDefault();
    if (!mapRemote.trim() || !mapLocal.trim()) return;
    setBusy('mapping');
    try {
      await api('/path-mappings', { json: { clientId: null, remote: mapRemote.trim(), local: mapLocal.trim() } });
      toast('Saved path mapping.');
      setMapRemote('');
      setMapLocal('');
      const r = await api<HardlinkReport>('/system/hardlinks').catch(() => null);
      if (r) setHardlinks(r);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const badChecks = (hardlinks?.checks ?? []).filter((c) => c.status !== 'hardlink-ready');
  const goodChecks = (hardlinks?.checks ?? []).filter((c) => c.status === 'hardlink-ready');

  return (
    <section className="wizard-card wizard-card-wide" aria-labelledby="wiz-dl-title">
      <div className="wizard-head">
        <span className="page-kicker">Automation · Optional</span>
        <h1 id="wiz-dl-title">Indexers &amp; download clients</h1>
        <p className="muted">
          Hook these up if you want Muse 360 to search and grab missing titles automatically. If you’re only managing an existing library for now, feel free to skip this step.
        </p>
      </div>

      {/* Indexers */}
      <div className="wizard-block">
        <div className="wizard-block-head">
          <h2 className="wizard-subhead">
            Indexers {indexers.length > 0 && <StatusPill tone="ok">{indexers.length} ready</StatusPill>}
          </h2>
          <div className="toolbar">
            <button type="button" className="pill pill-white pill-sm" onClick={() => { setIdxMode(idxMode === 'prowlarr' ? null : 'prowlarr'); setError(undefined); }}>
              Import from Prowlarr{detectedIndexers.some((d) => d.kind === 'prowlarr') ? ' ●' : ''}
            </button>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => { setIdxMode(idxMode === 'manual' ? null : 'manual'); setError(undefined); }}>
              Add manually
            </button>
          </div>
        </div>

        {indexers.length > 0 && (
          <div className="wizard-done-list">
            {indexers.slice(0, 6).map((i) => (
              <div key={i.id} className="wizard-done-item">
                <StatusPill tone={i.enabled ? 'ok' : 'warn'}>{i.enabled ? 'Active' : 'Paused'}</StatusPill>
                <strong>{i.name}</strong>
                <small className="muted">{i.implementation}</small>
              </div>
            ))}
            {indexers.length > 6 && <small className="muted">+{indexers.length - 6} more</small>}
          </div>
        )}

        {idxMode === 'prowlarr' && (
          <form className="wizard-subpanel form" onSubmit={importProwlarr}>
            <div className="subcard-head">
              <strong>Import all indexers from Prowlarr</strong>
              {detectedIndexers.some((d) => d.kind === 'prowlarr') && <StatusPill tone="ok">Detected on port 9696</StatusPill>}
            </div>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Prowlarr address</span>
                <input type="url" value={prowUrl} onChange={(e) => setProwUrl(e.target.value)} placeholder="http://127.0.0.1:9696" required />
              </label>
              <label className="field">
                <span className="field-label">API key</span>
                <input type="password" value={prowKey} onChange={(e) => setProwKey(e.target.value)} placeholder="Settings → General in Prowlarr" required />
              </label>
            </div>
            <div className="form-actions">
              <button className="pill pill-white" disabled={busy === 'prowlarr'}>{busy === 'prowlarr' ? 'Importing…' : 'Bring in indexers'}</button>
              <button type="button" className="pill pill-glass" onClick={() => setIdxMode(null)}>Cancel</button>
            </div>
          </form>
        )}

        {idxMode === 'manual' && (
          <form className="wizard-subpanel form" onSubmit={addManualIndexer}>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Type</span>
                <select value={manImpl} onChange={(e) => setManImpl(e.target.value)}>
                  <option value="torznab">Torznab (torrents)</option>
                  <option value="newznab">Newznab (Usenet)</option>
                  {showMusic && <option value="slskd">Soulseek (slskd — music)</option>}
                </select>
              </label>
              <label className="field">
                <span className="field-label">Name</span>
                <input value={manName} onChange={(e) => setManName(e.target.value)} required />
              </label>
              <label className="field">
                <span className="field-label">Address</span>
                <input type="url" value={manUrl} onChange={(e) => setManUrl(e.target.value)} placeholder="https://indexer.example/api" required />
              </label>
              <label className="field">
                <span className="field-label">API key</span>
                <input type="password" value={manKey} onChange={(e) => setManKey(e.target.value)} />
              </label>
            </div>
            <div className="form-actions">
              <button className="pill pill-white" disabled={busy === 'indexer'}>{busy === 'indexer' ? 'Testing…' : 'Test & add'}</button>
              <button type="button" className="pill pill-glass" onClick={() => setIdxMode(null)}>Cancel</button>
            </div>
          </form>
        )}
      </div>

      {/* Download Clients */}
      <div className="wizard-block">
        <h2 className="wizard-subhead">
          Download clients {clients.length > 0 && <StatusPill tone="ok">{clients.length} ready</StatusPill>}
        </h2>

        {clients.length > 0 && (
          <div className="wizard-done-list">
            {clients.map((c) => (
              <div key={c.id} className="wizard-done-item">
                <StatusPill tone={c.enabled ? 'ok' : 'warn'}>{c.enabled ? 'Connected' : 'Paused'}</StatusPill>
                <strong>{c.name}</strong>
                <small className="muted">{c.implementation}</small>
              </div>
            ))}
          </div>
        )}

        <div className="chips" role="group" aria-label="Download client">
          {visibleClients.map((c) => {
            const hit = detectedClients.some((d) => d.kind === c.id);
            return (
              <button key={c.id} type="button" aria-pressed={clientImpl === c.id} onClick={() => setClientImpl(clientImpl === c.id ? null : c.id)}>
                {c.name}{hit ? ' ●' : ''}
              </button>
            );
          })}
        </div>

        {activeClient && (
          <form className="wizard-subpanel form" onSubmit={addClient}>
            <div className="subcard-head">
              <strong>Connect {activeClient.name}</strong>
              {detectedClientMatch && <StatusPill tone="ok">{detectedClientMatch.detail ?? 'Detected locally'}</StatusPill>}
            </div>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Name</span>
                <input value={cliName} onChange={(e) => setCliName(e.target.value)} required />
              </label>
              <label className="field">
                <span className="field-label">Address</span>
                <input type="url" value={cliUrl} onChange={(e) => setCliUrl(e.target.value)} placeholder={activeClient.placeholder} required />
              </label>
              {activeClient.auth === 'user' && (
                <label className="field">
                  <span className="field-label">Username</span>
                  <input value={cliUser} onChange={(e) => setCliUser(e.target.value)} />
                </label>
              )}
              {activeClient.auth === 'key' ? (
                <label className="field">
                  <span className="field-label">API key</span>
                  <input type="password" value={cliKey} onChange={(e) => setCliKey(e.target.value)} required />
                </label>
              ) : (
                <label className="field">
                  <span className="field-label">Password</span>
                  <input type="password" value={cliPass} onChange={(e) => setCliPass(e.target.value)} />
                </label>
              )}
              <label className="field">
                <span className="field-label">Category</span>
                <input value={cliCat} onChange={(e) => setCliCat(e.target.value)} placeholder="muse" />
              </label>
            </div>
            <div className="form-actions">
              <button className="pill pill-white" disabled={busy === 'client'}>{busy === 'client' ? 'Testing…' : 'Test & connect'}</button>
              <button type="button" className="pill pill-glass" onClick={() => setClientImpl(null)}>Cancel</button>
            </div>
          </form>
        )}

        {error && <p className="form-error" role="alert">{error}</p>}
      </div>

      {/* Automatic Hardlink & Path Sanity Check */}
      {hardlinks && (goodChecks.length > 0 || badChecks.length > 0 || (inContainer && clients.length > 0 && hardlinks.mappings.length === 0)) && (
        <div className="wizard-block">
          <h2 className="wizard-subhead">Hardlink &amp; path check</h2>
          {badChecks.length > 0 ? (
            <div className="callout callout-warn">
              <strong>{badChecks[0]!.status === 'missing-path' ? 'Path not reachable' : 'Different filesystems detected'}</strong>
              <small>{badChecks[0]!.message}</small>
            </div>
          ) : goodChecks.length > 0 ? (
            <div className="callout">
              <strong>Instant hardlinks ready ✓</strong>
              <small className="muted">Your download folder and media library share the same filesystem — imports won’t double disk usage while seeding.</small>
            </div>
          ) : inContainer ? (
            <div className="wizard-subpanel">
              <p className="muted" style={{ marginBottom: '0.6rem' }}>
                Running in Docker? If your download client uses a different folder path than Muse 360 (for example <code>/downloads</code> vs <code>/data/downloads</code>), map it here:
              </p>
              <form className="wizard-inline-add" onSubmit={addPathMapping}>
                <input className="input-mono" value={mapRemote} onChange={(e) => setMapRemote(e.target.value)} placeholder="Client path (e.g. /downloads)" />
                <input className="input-mono" value={mapLocal} onChange={(e) => setMapLocal(e.target.value)} placeholder="Muse path (e.g. /data/downloads)" />
                <button className="pill pill-glass" disabled={!mapRemote.trim() || !mapLocal.trim() || busy === 'mapping'}>Add mapping</button>
              </form>
            </div>
          ) : null}
        </div>
      )}

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" onClick={onBack}>← Back</button>
        <div className="wizard-foot-right">
          <button type="button" className="pill pill-white" onClick={onNext}>
            {indexers.length > 0 || clients.length > 0 ? 'Continue →' : 'Skip for now →'}
          </button>
        </div>
      </footer>
    </section>
  );
}

// ---------- Step 5: Finish, Desktop Controls & Quick Invite ----------

function ReadyStep({
  media,
  onboarding,
  desktopInfo,
  desktopRestartNeeded,
  onDesktopUpdated,
  openInteractiveImport,
  finishing,
  onJumpStep,
  onBack,
  onFinish,
  onChanged,
}: {
  media: WizardMedia[];
  onboarding?: OnboardingState;
  desktopInfo: MuseDesktopInfo | null;
  desktopRestartNeeded: boolean;
  onDesktopUpdated: (info: MuseDesktopInfo, restartNeeded: boolean) => void;
  openInteractiveImport: boolean;
  finishing: boolean;
  onJumpStep: (step: StepId) => void;
  onBack: () => void;
  onFinish: () => void;
  onChanged: () => void;
}) {
  const desktop = desktopBridge();
  const counts = onboarding?.counts;
  const env = onboarding?.environment;
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [makingInvite, setMakingInvite] = useState(false);
  const [tmdbKey, setTmdbKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [updatingDesktop, setUpdatingDesktop] = useState(false);

  const createQuickInvite = async () => {
    setMakingInvite(true);
    try {
      const r = await api<{ token?: string }>('/invites', { json: { days: 7 } });
      if (r.token) {
        const link = `${absolute('/')}#/invite/${r.token}`;
        setInviteLink(link);
        void navigator.clipboard?.writeText(link).catch(() => undefined);
        toast('Invite link created and copied.');
      }
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setMakingInvite(false);
    }
  };

  const saveTmdbKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!tmdbKey.trim()) return;
    setSavingKey(true);
    try {
      await api('/settings/metadata-keys', { method: 'PUT', json: { tmdb: tmdbKey.trim() } });
      setTmdbKey('');
      toast(desktop ? 'Saved TMDB key. Restart Muse 360 to activate live discovery.' : 'Saved TMDB key. Restart the Muse 360 server to activate live discovery.');
      onChanged();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSavingKey(false);
    }
  };

  const toggleDesktop = async (patch: { lanAccess?: boolean; startAtLogin?: boolean }) => {
    if (!desktop?.updateSettings) return;
    setUpdatingDesktop(true);
    try {
      const res = await desktop.updateSettings(patch);
      onDesktopUpdated(res.info, res.restartRequired);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setUpdatingDesktop(false);
    }
  };

  const metadataLive = Boolean(env?.hasTmdb || env?.hasAggregator);
  const summaryRows: { label: string; ok: boolean; value: string; jump: StepId }[] = [
    { label: 'Media focus', ok: true, value: media.map((m) => (m === 'movie' ? 'Movies' : m === 'tv' ? 'TV' : 'Music')).join(' · '), jump: 'start' },
    { label: 'Media servers', ok: (counts?.servers ?? 0) > 0, value: counts?.servers ? `${counts.servers} connected` : 'Skipped (connect anytime)', jump: 'server' },
    { label: 'Library folders', ok: (counts?.folders ?? 0) > 0, value: counts?.folders ? `${counts.folders} folder${counts.folders === 1 ? '' : 's'}` : 'Skipped (add anytime)', jump: 'library' },
    { label: 'Quality target', ok: true, value: onboarding?.summary?.targets.find((t) => t.isDefault)?.name ?? '1080p Balanced (default)', jump: 'library' },
    {
      label: 'Automation',
      ok: (counts?.indexers ?? 0) > 0 && (counts?.clients ?? 0) > 0,
      value: (counts?.indexers ?? 0) || (counts?.clients ?? 0)
        ? `${counts?.indexers ?? 0} indexer${counts?.indexers === 1 ? '' : 's'} · ${counts?.clients ?? 0} client${counts?.clients === 1 ? '' : 's'}`
        : 'Skipped (optional)',
      jump: 'downloads',
    },
  ];

  return (
    <section className="wizard-card wizard-card-wide" aria-labelledby="wiz-ready-title">
      <div className="wizard-head">
        <span className="page-kicker">All set</span>
        <h1 id="wiz-ready-title">Muse 360 is ready</h1>
        <p className="muted">
          Any folder scans, media server syncs, or imports you kicked off are already running in the background. You can always adjust or resume anything from Settings.
        </p>
      </div>

      <div className="wizard-summary-grid">
        {summaryRows.map((r) => (
          <button key={r.label} type="button" className="wizard-summary-tile" onClick={() => onJumpStep(r.jump)}>
            <span className="wizard-summary-head">
              <small className="muted">{r.label}</small>
              <StatusPill tone={r.ok ? 'ok' : 'muted'}>{r.ok ? 'Ready' : 'Later'}</StatusPill>
            </span>
            <strong>{r.value}</strong>
          </button>
        ))}
      </div>

      {/* Desktop-only native controls (LAN Mobile PWA + Launch at Login) */}
      {desktop && desktopInfo && (
        <div className="wizard-block">
          <h2 className="wizard-subhead">Muse 360 Desktop</h2>
          <div className="wizard-subpanel settings-stack">
            <label className="setting-row is-switch switch">
              <span className="setting-row-main">
                <span className="setting-row-title">Start Muse 360 at login</span>
                <small className="muted">Keep background RSS syncs, imports, and Plex tracking running quietly in your menu bar / tray.</small>
              </span>
              <input
                type="checkbox"
                checked={desktopInfo.startAtLogin}
                disabled={updatingDesktop || !desktop.updateSettings}
                onChange={(e) => void toggleDesktop({ startAtLogin: e.target.checked })}
              />
            </label>
            <label className="setting-row is-switch switch">
              <span className="setting-row-main">
                <span className="setting-row-title">Allow phones &amp; tablets on Wi-Fi (Mobile PWA)</span>
                <small className="muted">Reach Muse 360 from iOS, Android, or other computers on your home network.</small>
              </span>
              <input
                type="checkbox"
                checked={desktopInfo.lanAccess}
                disabled={updatingDesktop || !desktop.updateSettings}
                onChange={(e) => void toggleDesktop({ lanAccess: e.target.checked })}
              />
            </label>
            {desktopInfo.lanAccess && desktopInfo.lanUrl && (
              <div className="wizard-lan-box">
                <small className="muted">Open on your phone’s browser (Add to Home Screen for the PWA):</small>
                <CopyBox value={desktopInfo.lanUrl} label="LAN address" />
              </div>
            )}
            {desktopRestartNeeded && (
              <small className="muted">Muse 360 Desktop will restart its local server automatically when you click Finish to apply the network change.</small>
            )}
          </div>
        </div>
      )}

      {/* Metadata status (only prompts for a TMDB key if running offline without aggregator or env key) */}
      <div className="wizard-block">
        {metadataLive ? (
          <div className="wizard-meta-ok">
            <StatusPill tone="ok">Metadata active</StatusPill>
            <small className="muted">
              TMDB, TheTVDB, and MusicBrainz discovery &amp; artwork are ready out of the box. Optional OMDb ratings &amp; OpenSubtitles keys live in Settings → Metadata keys.
            </small>
          </div>
        ) : (
          <form className="wizard-subpanel form" onSubmit={saveTmdbKey}>
            <div className="subcard-head">
              <strong>Live discovery needs a TMDB key</strong>
              <StatusPill tone="warn">Offline mode</StatusPill>
            </div>
            <p className="muted">
              The built-in metadata cache is disabled and no <code>TMDB_API_KEY</code> is set, so Muse 360 will show sample titles until you add a free TMDB API key.
            </p>
            <div className="wizard-inline-add">
              <input type="password" value={tmdbKey} onChange={(e) => setTmdbKey(e.target.value)} placeholder="Paste TMDB API key" />
              <button className="pill pill-white" disabled={!tmdbKey.trim() || savingKey}>{savingKey ? 'Saving…' : 'Save key'}</button>
            </div>
          </form>
        )}
      </div>

      {/* Quick Household Invite */}
      <div className="wizard-block">
        <div className="wizard-block-head">
          <div>
            <h2 className="wizard-subhead">Invite your household</h2>
            <small className="muted">Create a 7-day single-use invite link so family or friends can request movies, shows, and music.</small>
          </div>
          {!inviteLink && (
            <button type="button" className="pill pill-glass pill-sm" disabled={makingInvite} onClick={() => void createQuickInvite()}>
              {makingInvite ? 'Creating…' : 'Create invite link'}
            </button>
          )}
        </div>
        {inviteLink && <CopyBox value={inviteLink} label="invite link" />}
      </div>

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" onClick={onBack}>← Back</button>
        <div className="wizard-foot-right">
          <button type="button" className="pill pill-brand pill-lg" disabled={finishing} onClick={onFinish}>
            {finishing
              ? 'Finishing…'
              : openInteractiveImport
                ? 'Review & match library →'
                : desktopRestartNeeded
                  ? 'Apply & open Muse 360 →'
                  : 'Open Muse 360 →'}
          </button>
        </div>
      </footer>
    </section>
  );
}
