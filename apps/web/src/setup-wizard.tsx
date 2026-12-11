// First-time guided setup wizard (#/setup): adapts to fresh installs, existing libraries, *arr migrations, and Desktop vs Docker.
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { absolute, api, ApiError, useApi } from './api.ts';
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
  revision?: number;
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
    publicUrl?: string | null;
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
    servers: { id: string; kind: string; name: string; machineId?: string | null }[];
    targets: { id: string; name: string; isDefault: boolean; isMusicDefault?: boolean; kind: string | null }[];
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
  libraries: { name: string; kind?: 'movie' | 'series' | 'music' | null; locations: string[] }[];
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

type TautulliUser = { userId: string; username: string; friendlyName?: string; plays: number };

type ImportPreview = {
  id: string;
  app?: string;
  counts: Record<string, number>;
  maskedSecrets: number;
  existing: number;
  unsupported: string[];
  matchedPct?: number;
  span?: { from: string; to: string };
  unmatchedUsers?: TautulliUser[];
};

type HardlinkReport = {
  roots: { id: string; path: string; kind: string; exists: boolean; dev: number | null }[];
  mappings: { id: string; clientId: string | null; clientName: string; remote: string; local: string; exists: boolean; dev: number | null }[];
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

type ImportAppId = (typeof IMPORT_APPS)[number][0];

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
  const { data: onboarding, error: onboardingError, reload: reloadOnboarding } = useApi<OnboardingState>(admin ? '/system/onboarding' : null, ['activity']);
  const { data: presets } = useApi<Preset[]>(admin ? '/quality/presets' : null);

  const [hydrated, setHydrated] = useState(false);
  const [path, setPath] = useState<WizardPath>('fresh');
  const [step, setStep] = useState<StepId>('start');
  const [media, setMedia] = useState<WizardMedia[]>(['movie', 'tv', 'music']);
  const [openInteractiveImport, setOpenInteractiveImport] = useState(false);
  const [detected, setDetected] = useState<DetectedLocalService[]>([]);
  const [probing, setProbing] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [exitError, setExitError] = useState<string>();
  const [syncNotice, setSyncNotice] = useState<string>();
  const [lanExitPrompt, setLanExitPrompt] = useState(false);

  const [desktopInfo, setDesktopInfo] = useState<MuseDesktopInfo | null>(null);
  const [desktopSaving, setDesktopSaving] = useState(false);
  const desktopWriteRef = useRef<Promise<unknown>>(Promise.resolve());
  const desktopInfoRef = useRef<MuseDesktopInfo | null>(null);

  // Serialize wizard progress and terminal writes so an older progress PUT can never overwrite Finish/Skip.
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const terminatingRef = useRef(false);
  const revisionRef = useRef<number | undefined>(undefined);

  // Redirect non-admins away cleanly.
  useEffect(() => {
    if (me && !admin) void navigate({ to: '/' });
  }, [me, admin, navigate]);

  // Hydrate initial step/path/media once from persisted wizard state before accepting user input.
  useEffect(() => {
    if (hydrated || !onboarding) return;
    const w = onboarding.wizard;
    if (w) {
      revisionRef.current = w.revision;
      const nextPath: WizardPath = w.path === 'migrate' ? 'migrate' : 'fresh';
      setPath(nextPath);
      if (w.media?.length) setMedia(w.media);
      const allowed = stepsFor(nextPath);
      if ((w.status === 'in_progress' || w.status === 'skipped') && allowed.includes(w.step as StepId)) {
        setStep(w.step as StepId);
      }
    }
    setHydrated(true);
  }, [onboarding, hydrated]);

  // Load Desktop runtime info (including any persisted pending LAN restart state).
  useEffect(() => {
    if (!desktop) return;
    void desktop.getInfo().then((info) => {
      desktopInfoRef.current = info;
      setDesktopInfo(info);
    }, () => undefined);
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

  const saveWizardPatch = useCallback(
    (patch: Partial<{ status: WizardStatus; path: WizardPath | null; step: string; media: WizardMedia[]; reopen: boolean }>, isTerminal = false): Promise<WizardState | null> => {
      const run = async (): Promise<WizardState | null> => {
        if (!isTerminal && terminatingRef.current) return null;
        const body = {
          ...patch,
          ...(revisionRef.current !== undefined ? { expectedRevision: revisionRef.current } : {}),
        };
        try {
          const saved = await api<WizardState>('/system/onboarding/wizard', { method: 'PUT', json: body });
          if (saved?.revision !== undefined) revisionRef.current = saved.revision;
          return saved;
        } catch (err) {
          const isConflict = err instanceof ApiError && err.status === 409;
          if (isTerminal) {
            // Re-sync revision once and retry terminal write if a concurrent tab caused a revision bump.
            const fresh = await api<OnboardingState>('/system/onboarding').catch(() => null);
            if (fresh?.wizard?.revision !== undefined && fresh.wizard.revision !== revisionRef.current) {
              revisionRef.current = fresh.wizard.revision;
              const retried = await api<WizardState>('/system/onboarding/wizard', {
                method: 'PUT',
                json: { ...patch, expectedRevision: revisionRef.current },
              });
              if (retried?.revision !== undefined) revisionRef.current = retried.revision;
              return retried;
            }
            throw err;
          }
          if (isConflict) {
            // Another tab updated setup state: refresh revision and reconcile displayed state instead of blindly replaying.
            const fresh = await api<OnboardingState>('/system/onboarding').catch(() => null);
            if (fresh?.wizard) {
              const fw = fresh.wizard;
              if (fw.revision !== undefined) revisionRef.current = fw.revision;
              const nextPath: WizardPath = fw.path === 'migrate' ? 'migrate' : 'fresh';
              setPath(nextPath);
              if (fw.media?.length) setMedia(fw.media);
              const allowed = stepsFor(nextPath);
              const syncedStep: StepId = allowed.includes(fw.step as StepId) ? (fw.step as StepId) : 'start';
              setStep(syncedStep);
              const msg = fw.status === 'completed'
                ? 'Setup was completed in another tab. Your view has been synced to the latest state.'
                : fw.status === 'skipped'
                  ? 'Setup was skipped in another tab. Your view has been synced to the latest step.'
                  : `Setup was updated in another tab — synced to “${STEP_LABELS[syncedStep]}”.`;
              setSyncNotice(msg);
              toast(msg);
              void reloadOnboarding();
            }
          }
          return null;
        }
      };
      const chained = writeChainRef.current.then(run, run);
      writeChainRef.current = chained.then(() => undefined, () => undefined);
      return chained;
    },
    [reloadOnboarding],
  );

  const persistProgress = useCallback(
    (patch: Partial<{ path: WizardPath | null; step: string; media: WizardMedia[] }>) => {
      if (terminatingRef.current) return;
      void saveWizardPatch(patch, false).catch(() => undefined);
    },
    [saveWizardPatch],
  );

  const updateDesktopSetting = useCallback(async (patch: { lanAccess?: boolean; startAtLogin?: boolean }) => {
    if (!desktop?.updateSettings) return;
    setDesktopSaving(true);
    setExitError(undefined);
    const task = desktop.updateSettings(patch).then((res) => {
      desktopInfoRef.current = res.info;
      setDesktopInfo(res.info);
      if (!res.info.lanRestartRequired) setLanExitPrompt(false);
      return res;
    });
    desktopWriteRef.current = task.catch(() => undefined);
    try {
      await task;
    } catch (err) {
      toast((err as Error).message || 'Could not update Desktop setting.');
      // Refresh desktop info so UI reflects actual persisted state.
      void desktop.getInfo().then((info) => {
        desktopInfoRef.current = info;
        setDesktopInfo(info);
      }, () => undefined);
    } finally {
      setDesktopSaving(false);
    }
  }, [desktop]);

  const goStep = (next: StepId, nextPath: WizardPath = path) => {
    if (finishing || desktopSaving) return;
    setStep(next);
    setExitError(undefined);
    setSyncNotice(undefined);
    persistProgress({ path: nextPath, step: next, media });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const computeFinishHash = (): string => {
    if (!openInteractiveImport) return '#/';
    const firstFolder = onboarding?.summary?.folders[0];
    return firstFolder
      ? `#/library-import?path=${encodeURIComponent(firstFolder.path)}&kind=${firstFolder.kind}`
      : '#/library-import';
  };

  const runTerminalExit = async (mode: 'skipped' | 'completed', lanResolution?: 'apply' | 'discard') => {
    if (finishing || desktopSaving) return;
    setFinishing(true);
    setExitError(undefined);
    terminatingRef.current = true;
    try {
      // Wait for any in-flight Desktop settings write before inspecting pending LAN restart state.
      await desktopWriteRef.current;
      const latestInfo = desktop ? await desktop.getInfo().catch(() => desktopInfoRef.current) : null;
      if (latestInfo) {
        desktopInfoRef.current = latestInfo;
        setDesktopInfo(latestInfo);
      }

      const pendingLan = Boolean(desktop && latestInfo?.lanRestartRequired);
      if (mode === 'skipped' && pendingLan && !lanResolution) {
        terminatingRef.current = false;
        setFinishing(false);
        setLanExitPrompt(true);
        return;
      }

      if (pendingLan && lanResolution === 'discard' && desktop?.updateSettings && latestInfo) {
        const reverted = await desktop.updateSettings({ lanAccess: Boolean(latestInfo.lanAccessActive) });
        desktopInfoRef.current = reverted.info;
        setDesktopInfo(reverted.info);
      }

      await saveWizardPatch(
        { status: mode, path, step: mode === 'completed' ? 'ready' : step, media },
        true,
      );
      setLanExitPrompt(false);

      // Keep library refresh separate from the terminal save so a refresh hiccup never blocks exiting setup.
      if (mode === 'completed') {
        void reloadLibrary().catch(() => undefined);
      }

      const targetHash = mode === 'completed' ? computeFinishHash() : '#/';
      const shouldRestart = Boolean(desktop && (lanResolution === 'apply' || (mode === 'completed' && latestInfo?.lanRestartRequired)));
      if (shouldRestart && desktop) {
        toast('Applying Desktop LAN setting and restarting Muse 360…');
        await desktop.restartServer(targetHash);
        return;
      }

      setFinishing(false);
      if (mode === 'completed' && openInteractiveImport) {
        location.hash = targetHash;
      } else {
        void navigate({ to: '/' });
      }
    } catch (err) {
      terminatingRef.current = false;
      setFinishing(false);
      const msg = (err as Error).message || 'Could not save setup state. Please try again.';
      setExitError(msg);
      toast(msg);
    }
  };

  const toggleMedia = (m: WizardMedia) => {
    if (finishing || desktopSaving) return;
    setMedia((cur) => {
      const next = cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m];
      if (!next.length) return cur;
      persistProgress({ media: next });
      return next;
    });
  };

  const choosePathAndContinue = (chosen: WizardPath) => {
    if (finishing || desktopSaving) return;
    setPath(chosen);
    const nextStep: StepId = chosen === 'migrate' ? 'import' : 'server';
    goStep(nextStep, chosen);
  };

  const env = onboarding?.environment;
  const counts = onboarding?.counts;
  const summary = onboarding?.summary;
  const desktopRestartNeeded = Boolean(desktop && desktopInfo?.lanRestartRequired);
  const exitDisabled = finishing || desktopSaving || !hydrated;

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
                aria-label={STEP_LABELS[id]}
                aria-current={current ? 'step' : undefined}
                disabled={exitDisabled}
                onClick={() => goStep(id)}
              >
                <span className="wizard-rail-num" aria-hidden="true">{past ? '✓' : i + 1}</span>
                <span className="wizard-rail-label">{STEP_LABELS[id]}</span>
              </button>
            );
          })}
        </nav>

        <button type="button" className="pill pill-glass pill-sm" disabled={exitDisabled} onClick={() => void runTerminalExit('skipped')}>
          {finishing ? 'Saving…' : 'Skip to Muse 360'}
        </button>
      </header>

      <div className="wizard-stage">
        {exitError && (
          <div className="wizard-card" role="alert">
            <div className="callout callout-bad">
              <strong>Couldn’t save setup progress</strong>
              <small>{exitError}</small>
            </div>
          </div>
        )}

        {syncNotice && (
          <div className="wizard-card" role="status">
            <div className="callout callout-warn">
              <strong>Synced with another tab</strong>
              <small>{syncNotice}</small>
              <div className="toolbar">
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setSyncNotice(undefined)}>Dismiss</button>
              </div>
            </div>
          </div>
        )}

        {lanExitPrompt && desktopInfo && (
          <div className="wizard-card" role="region" aria-label="Pending LAN change">
            <div className="callout callout-warn">
              <strong>Pending Desktop LAN change</strong>
              <small>
                You changed Wi-Fi / LAN access to <strong>{desktopInfo.lanAccess ? 'enabled' : 'disabled'}</strong>, but Muse 360 is still running with LAN <strong>{desktopInfo.lanAccessActive ? 'enabled' : 'disabled'}</strong>. Apply and restart now, or discard the change before leaving setup.
              </small>
              <div className="toolbar">
                <button type="button" className="pill pill-brand pill-sm" disabled={finishing || desktopSaving} onClick={() => void runTerminalExit('skipped', 'apply')}>
                  Apply &amp; restart
                </button>
                <button type="button" className="pill pill-glass pill-sm" disabled={finishing || desktopSaving} onClick={() => void runTerminalExit('skipped', 'discard')}>
                  Discard change &amp; skip
                </button>
                <button type="button" className="pill pill-glass pill-sm" disabled={finishing || desktopSaving} onClick={() => setLanExitPrompt(false)}>
                  Stay in setup
                </button>
              </div>
            </div>
          </div>
        )}

        {!hydrated ? (
          <section className="wizard-card" aria-busy={!onboardingError}>
            {onboardingError ? (
              <div className="settings-stack">
                <h1>Couldn’t load setup state</h1>
                <p className="muted">{onboardingError}</p>
                <div className="toolbar">
                  <button type="button" className="pill pill-white" onClick={reloadOnboarding}>Retry</button>
                </div>
              </div>
            ) : (
              <div className="settings-stack">
                <span className="page-kicker">First-time setup</span>
                <h1>Loading your setup…</h1>
                <p className="muted">Checking saved progress and connected services.</p>
              </div>
            )}
          </section>
        ) : (
          <>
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
                desktopSaving={desktopSaving}
                onUpdateDesktop={updateDesktopSetting}
                openInteractiveImport={openInteractiveImport}
                finishing={finishing}
                onJumpStep={goStep}
                onBack={() => goStep('downloads')}
                onFinish={() => void runTerminalExit('completed')}
                onChanged={reloadOnboarding}
              />
            )}
          </>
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
  const [app, setApp] = useState<ImportAppId>(() => {
    const first = detected[0]?.kind;
    return IMPORT_APPS.some(([id]) => id === first) ? (first as ImportAppId) : 'sonarr';
  });
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [configDir, setConfigDir] = useState('');
  const [databaseUrl, setDatabaseUrl] = useState('');
  const [dbPath, setDbPath] = useState('');
  const plexServers = useMemo(() => servers.filter((s) => s.kind === 'plex'), [servers]);
  const [serverId, setServerId] = useState(() => plexServers[0]?.id ?? '');
  const [userMap, setUserMap] = useState<Record<string, string>>({});
  const [customUserMap, setCustomUserMap] = useState<Record<string, boolean>>({});
  const [keepSyncing, setKeepSyncing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string>();
  const [previewState, setPreviewState] = useState<{ sourceApp: ImportAppId; data: ImportPreview } | null>(null);
  const [queued, setQueued] = useState<{ app: string; summary: string }[]>([]);
  const previewReqRef = useRef(0);
  const urlTouchedRef = useRef(false);

  const { data: users } = useApi<{ id: string; username: string; plexId?: string | null }[]>(app === 'tautulli' ? '/users' : null);

  // Keep the selected Tautulli Plex server synchronized to an explicit server ID so preview/upload match what is shown.
  useEffect(() => {
    if (plexServers.length === 0) {
      if (serverId) setServerId('');
    } else if (!plexServers.some((s) => s.id === serverId)) {
      setServerId(plexServers[0]!.id);
    }
  }, [plexServers, serverId]);

  const effectiveServerId = serverId || plexServers[0]?.id || '';

  const detectedForApp = detected.find((d) => d.kind === app);

  const selectApp = (next: ImportAppId) => {
    if (applying) return;
    previewReqRef.current += 1;
    urlTouchedRef.current = false;
    setApp(next);
    setError(undefined);
    setPreviewState(null);
    setUserMap({});
    setCustomUserMap({});
    setBusy(false);
    setApiKey('');
    setDatabaseUrl('');
    const hit = detected.find((d) => d.kind === next);
    setUrl(hit?.url ?? '');
  };

  // Prefill untouched URL if loopback detection finishes after mount.
  useEffect(() => {
    if (!urlTouchedRef.current && !url && detectedForApp?.url) {
      setUrl(detectedForApp.url);
    }
  }, [detectedForApp?.url, url]);

  const runPreview = async (e: FormEvent) => {
    e.preventDefault();
    const reqId = ++previewReqRef.current;
    const sourceApp = app;
    setBusy(true);
    setError(undefined);
    try {
      const body = sourceApp === 'seerr'
        ? { app: sourceApp, configDir: configDir.trim(), ...(databaseUrl.trim() ? { databaseUrl: databaseUrl.trim() } : {}) }
        : sourceApp === 'tautulli'
          ? { app: sourceApp, dbPath: dbPath.trim(), ...(effectiveServerId ? { serverId: effectiveServerId } : {}) }
          : { app: sourceApp, url: url.trim(), apiKey: apiKey.trim() };
      const res = await api<ImportPreview>('/import/preview', { json: body });
      if (previewReqRef.current !== reqId) return;
      setUserMap({});
      setCustomUserMap({});
      setPreviewState({ sourceApp, data: res });
    } catch (err) {
      if (previewReqRef.current !== reqId) return;
      setError((err as Error).message);
    } finally {
      if (previewReqRef.current === reqId) setBusy(false);
    }
  };

  const uploadTautulli = async (file: File) => {
    const reqId = ++previewReqRef.current;
    setBusy(true);
    setError(undefined);
    try {
      const qs = effectiveServerId ? `?serverId=${encodeURIComponent(effectiveServerId)}` : '';
      const res = await fetch(`api/import/tautulli/upload${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
      });
      const data = await res.json();
      if (previewReqRef.current !== reqId) return;
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      setUserMap({});
      setCustomUserMap({});
      setPreviewState({ sourceApp: 'tautulli', data: data as ImportPreview });
    } catch (err) {
      if (previewReqRef.current !== reqId) return;
      setError((err as Error).message);
    } finally {
      if (previewReqRef.current === reqId) setBusy(false);
    }
  };

  const applyImport = async () => {
    if (!previewState) return;
    const opGen = previewReqRef.current;
    const { sourceApp, data: preview } = previewState;
    const isTautulli = preview.app === 'tautulli' || sourceApp === 'tautulli';
    const cleanUserMap = Object.fromEntries(
      Object.entries(userMap)
        .map(([k, v]): [string, string] => [k, v.trim()])
        .filter(([, v]) => v.length > 0),
    );
    setBusy(true);
    setApplying(true);
    setError(undefined);
    try {
      await api(`/import/${preview.id}/apply`, {
        json: isTautulli ? { userMap: cleanUserMap } : { keepSyncing },
      });
      const label = IMPORT_APPS.find(([id]) => id === sourceApp)?.[1] ?? sourceApp;
      const topCounts = Object.entries(preview.counts)
        .filter(([, n]) => n > 0)
        .slice(0, 3)
        .map(([k, n]) => `${n.toLocaleString()} ${COUNT_LABEL[k] ?? k}`)
        .join(', ');
      setQueued((q) => [...q, { app: label, summary: topCounts || 'Queued in background' }]);
      toast(`Started importing from ${label}.`);
      onChanged();
      if (previewReqRef.current === opGen) {
        setPreviewState(null);
        setUserMap({});
        setCustomUserMap({});
        setApiKey('');
      }
    } catch (err) {
      if (previewReqRef.current === opGen) setError((err as Error).message);
    } finally {
      setApplying(false);
      if (previewReqRef.current === opGen) setBusy(false);
    }
  };

  const preview = previewState?.data ?? null;
  const previewLabel = previewState ? (IMPORT_APPS.find(([id]) => id === previewState.sourceApp)?.[1] ?? previewState.sourceApp) : '';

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
            <button key={id} type="button" aria-pressed={app === id} disabled={applying} onClick={() => selectApp(id)}>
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
              {plexServers.length > 1 && (
                <label className="field">
                  <span className="field-label">Plex server for imported plays</span>
                  <select value={effectiveServerId} onChange={(e) => setServerId(e.target.value)}>
                    {plexServers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
              )}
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
              <label className="field">
                <span className="field-label">Postgres URL (only if Seerr uses Postgres)</span>
                <input type="password" value={databaseUrl} onChange={(e) => setDatabaseUrl(e.target.value)} placeholder="postgres://user:pass@host:5432/seerr" />
                <small className="muted">Leave empty for standard SQLite Seerr / Overseerr installs.</small>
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
                  <input
                    type="url"
                    value={url}
                    onChange={(e) => { urlTouchedRef.current = true; setUrl(e.target.value); }}
                    placeholder={IMPORT_APPS.find(([id]) => id === app)![2]}
                    required
                  />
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
            <strong>Ready to bring over from {previewLabel}</strong>
            <StatusPill tone="info">Dry run</StatusPill>
          </div>
          <ul className="counts">
            {Object.entries(preview.counts)
              .filter(([, n]) => n > 0)
              .map(([k, n]) => (
                <li key={k}><strong>{n.toLocaleString()}</strong> {COUNT_LABEL[k] ?? k}</li>
              ))}
          </ul>
          {preview.unmatchedUsers && preview.unmatchedUsers.length > 0 && (
            <div className="panel-sub">
              <p className="muted">Unmatched Tautulli accounts (optional — leave blank to keep as their own Plex account):</p>
              <div className="field-grid">
                {preview.unmatchedUsers.map((u) => {
                  const isCustom = Boolean(customUserMap[u.userId]);
                  const currentVal = userMap[u.userId] ?? '';
                  const selectVal = isCustom ? '__custom__' : currentVal;
                  return (
                    <label key={u.userId} className="stacked-field">
                      {u.friendlyName || u.username} ({u.plays.toLocaleString()} plays)
                      <select
                        value={selectVal}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === '__custom__') {
                            setCustomUserMap((prev) => ({ ...prev, [u.userId]: true }));
                            setUserMap((prev) => ({ ...prev, [u.userId]: '' }));
                          } else {
                            setCustomUserMap((prev) => ({ ...prev, [u.userId]: false }));
                            setUserMap((prev) => ({ ...prev, [u.userId]: v }));
                          }
                        }}
                      >
                        <option value="">Keep as separate Plex account</option>
                        {(users ?? []).map((mu) => {
                          const accountId = mu.plexId || `muse:${mu.id}`;
                          return (
                            <option key={mu.id} value={accountId}>
                              {mu.username}{mu.plexId ? ` (Plex ${mu.plexId})` : ''}
                            </option>
                          );
                        })}
                        <option value="__custom__">Enter Plex ID manually…</option>
                      </select>
                      {isCustom && (
                        <input
                          className="input-mono"
                          placeholder="Explicit Plex account ID"
                          value={currentVal}
                          onChange={(e) => setUserMap((prev) => ({ ...prev, [u.userId]: e.target.value }))}
                        />
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          {preview.maskedSecrets > 0 && (
            <div className="callout callout-warn">
              {preview.maskedSecrets} indexer{preview.maskedSecrets === 1 ? '' : 's'} or download client{preview.maskedSecrets === 1 ? '' : 's'} have masked passwords that the old app won’t export. They’ll be added paused so you can re-enter passwords in Settings or the Downloads step.
            </div>
          )}
          {preview.app !== 'tautulli' && previewState?.sourceApp !== 'tautulli' && (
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
            <button type="button" className="pill pill-glass" disabled={busy} onClick={() => { previewReqRef.current += 1; setPreviewState(null); setUserMap({}); setCustomUserMap({}); }}>Back</button>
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
  servers: { id: string; kind: string; name: string; machineId?: string | null }[];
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

  // Track untouched fields so late localhost discovery prefills defaults without overwriting user input.
  const touchedRef = useRef({ jfKind: false, jfName: false, jfUrl: false, navUrl: false, plexUrl: false });

  useEffect(() => {
    if (detectedJf) {
      if (!touchedRef.current.jfKind) setJfKind(detectedJf.kind === 'emby' ? 'emby' : 'jellyfin');
      if (!touchedRef.current.jfName) setJfName(detectedJf.name || (detectedJf.kind === 'emby' ? 'Emby' : 'Jellyfin'));
      if (!touchedRef.current.jfUrl) setJfUrl(detectedJf.url);
    }
  }, [detectedJf]);

  useEffect(() => {
    if (detectedNav && !touchedRef.current.navUrl) setNavUrl(detectedNav.url);
  }, [detectedNav]);

  useEffect(() => {
    const detPlex = detected.find((d) => d.kind === 'plex');
    if (detPlex && !touchedRef.current.plexUrl) setPlexManualUrl(detPlex.url);
  }, [detected]);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [plexDiscoveryError, setPlexDiscoveryError] = useState<string>();
  const [peopleDone, setPeopleDone] = useState<string>();
  const [historyDone, setHistoryDone] = useState<string>();

  const fetchPlexServers = useCallback(async () => {
    setLoadingPlex(true);
    setPlexDiscoveryError(undefined);
    try {
      const res = await api<PlexServersRes>('/plex/servers');
      setPlexData(res);
      if (!res.connected && res.error) {
        setPlexDiscoveryError(res.error);
      }
    } catch (err) {
      setPlexData(null);
      setPlexDiscoveryError((err as Error).message || 'Could not reach Plex.tv to list your servers.');
    } finally {
      setLoadingPlex(false);
    }
  }, []);

  // If the owner already signed in with Plex on Step 0, fetch their Plex servers immediately with zero second OAuth.
  useEffect(() => {
    if (!hasPlexToken) return;
    void fetchPlexServers();
  }, [hasPlexToken, fetchPlexServers]);

  useEffect(() => () => { plexAbort.current?.abort(); }, []);

  const signInPlex = async () => {
    plexAbort.current?.abort();
    const ctrl = new AbortController();
    plexAbort.current = ctrl;
    setBusy('plex-pin');
    setError(undefined);
    setPlexDiscoveryError(undefined);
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
    setBusy(`connect:${'machineId' in settings ? settings.machineId : name}`);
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
            {plexAuthUrl ? (
              <div className="callout">
                <strong>Waiting for Plex approval…</strong>
                <small className="muted">Approve Muse 360 in the Plex window that opened, then return here to pick your server.</small>
                <div className="toolbar">
                  <a className="pill pill-glass pill-sm" href={plexAuthUrl} target="_blank" rel="noreferrer">Open Plex again</a>
                  <button type="button" className="pill pill-glass pill-sm" onClick={cancelPlex}>Cancel</button>
                </div>
              </div>
            ) : loadingPlex ? (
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
                      const already = servers.some((x) => x.kind === 'plex' && (x.machineId ? x.machineId === s.machineId : x.name === s.name));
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
                            {already ? 'Connected' : busy === `connect:${s.machineId}` ? 'Connecting…' : 'Connect'}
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
            ) : (
              <>
                {plexDiscoveryError ? (
                  <p className="form-error" role="alert">{plexDiscoveryError}</p>
                ) : (
                  <p className="muted">Sign in with Plex once and Muse 360 automatically discovers your local &amp; remote server addresses.</p>
                )}
                <div className="toolbar">
                  {hasPlexToken && plexDiscoveryError && (
                    <button type="button" className="pill pill-white" disabled={busy !== null || loadingPlex} onClick={() => void fetchPlexServers()}>
                      Retry with saved Plex account
                    </button>
                  )}
                  <button type="button" className={hasPlexToken && plexDiscoveryError ? 'pill pill-glass' : 'pill pill-white'} disabled={busy !== null} onClick={() => void signInPlex()}>
                    Sign in with Plex
                  </button>
                  <button type="button" className="pill pill-glass" onClick={() => setManualPlex((m) => !m)}>
                    {manualPlex ? 'Hide manual address' : 'Use manual URL'}
                  </button>
                </div>
              </>
            )}

            {manualPlex && !plexAuthUrl && (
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
                    <input
                      type="url"
                      value={plexManualUrl}
                      onChange={(e) => { touchedRef.current.plexUrl = true; setPlexManualUrl(e.target.value); }}
                      placeholder="http://192.168.1.10:32400"
                      required
                    />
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
                <select
                  value={jfKind}
                  onChange={(e) => {
                    touchedRef.current.jfKind = true;
                    setJfKind(e.target.value as 'jellyfin' | 'emby');
                  }}
                >
                  <option value="jellyfin">Jellyfin</option>
                  <option value="emby">Emby</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">Name</span>
                <input
                  value={jfName}
                  onChange={(e) => { touchedRef.current.jfName = true; setJfName(e.target.value); }}
                  placeholder="Living room"
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">Address</span>
                <input
                  type="url"
                  value={jfUrl}
                  onChange={(e) => { touchedRef.current.jfUrl = true; setJfUrl(e.target.value); }}
                  placeholder="http://192.168.1.10:8096"
                  required
                />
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
                <input
                  type="url"
                  value={navUrl}
                  onChange={(e) => { touchedRef.current.navUrl = true; setNavUrl(e.target.value); }}
                  placeholder="http://192.168.1.10:4533"
                  required
                />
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
  targets: { id: string; name: string; isDefault: boolean; isMusicDefault?: boolean; kind: string | null }[];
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
  const [folderHint, setFolderHint] = useState<string>();
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browseData, setBrowseData] = useState<BrowseResult | null>(null);
  const [showAllDirs, setShowAllDirs] = useState(false);
  const [detectedSubs, setDetectedSubs] = useState<DetectedSubfolder[] | null>(null);
  const [selectedSubs, setSelectedSubs] = useState<Record<string, boolean>>({});
  const [serverFolders, setServerFolders] = useState<{ serverId: string; serverName: string; data: ServerFoldersRes } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const browseReqRef = useRef(0);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const primaryServer = servers.find((s) => s.kind !== 'subsonic');

  // Inspect connected media server's library locations to offer folder prefill or Docker path mappings.
  useEffect(() => {
    if (!primaryServer) { setServerFolders(null); return; }
    let live = true;
    void api<ServerFoldersRes>(`/media-servers/${primaryServer.id}/folders`)
      .then((data) => { if (live) setServerFolders({ serverId: primaryServer.id, serverName: primaryServer.name, data }); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [primaryServer?.id, primaryServer?.name, folders.length]);

  const loadBrowse = async (target?: string) => {
    const reqId = ++browseReqRef.current;
    setBusy('browse');
    setError(undefined);
    try {
      const qs = target ? `?path=${encodeURIComponent(target)}` : '';
      const res = await api<BrowseResult>(`/library-import/browse${qs}`);
      if (browseReqRef.current !== reqId) return;
      setBrowseData(res);
      setShowAllDirs(false);
      setBrowserOpen(true);
    } catch (err) {
      if (browseReqRef.current !== reqId) return;
      setError((err as Error).message);
    } finally {
      if (browseReqRef.current === reqId) setBusy(null);
    }
  };

  const closeBrowser = () => {
    browseReqRef.current += 1;
    setBrowserOpen(false);
    setBusy((b) => (b === 'browse' ? null : b));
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
      setFolderHint(undefined);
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
    const succeeded = new Set<string>();
    const errors: string[] = [];
    for (const f of picks) {
      try {
        await api('/root-folders', { json: { path: f.path, kind: f.kind } });
        succeeded.add(f.path);
      } catch (err) {
        errors.push(`${f.path}: ${(err as Error).message}`);
      }
    }
    if (succeeded.size > 0) {
      toast(`Added ${succeeded.size} library folder${succeeded.size === 1 ? '' : 's'}.`);
      onChanged();
    }
    if (errors.length > 0) {
      // Retain only the failed/unadded rows so the user can fix or retry them without re-detecting.
      const remaining = detectedSubs.filter((f) => !succeeded.has(f.path));
      setDetectedSubs(remaining.length ? remaining : null);
      setSelectedSubs((cur) => {
        const next: Record<string, boolean> = {};
        for (const f of remaining) next[f.path] = Boolean(cur[f.path]);
        return next;
      });
      setError(errors[0]);
    } else if (succeeded.size > 0) {
      const remaining = detectedSubs.filter((f) => !succeeded.has(f.path));
      setDetectedSubs(remaining.length ? remaining : null);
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

  const createdTargetsRef = useRef<Map<string, string>>(new Map());

  const pickPreset = async (p: Preset) => {
    setBusy(`preset:${p.id}`);
    const isMusic = p.kind === 'music';
    const cacheKey = `${isMusic ? 'music' : 'video'}:${p.name}`;
    try {
      const existingId = targets.find((t) => t.name === p.name && (isMusic ? t.kind === 'music' : t.kind !== 'music'))?.id
        ?? createdTargetsRef.current.get(cacheKey);
      if (existingId) {
        // Preserve any custom edits the owner already made to this target; only update the default pointer.
        await api(`/quality/targets/${existingId}/make-default`, { method: 'POST' });
      } else {
        const { id: _pid, ...config } = p;
        const created = await api<{ id: string }>('/quality/targets', {
          method: 'POST',
          json: { name: p.name, config, isDefault: !isMusic },
        });
        if (created?.id) {
          createdTargetsRef.current.set(cacheKey, created.id);
          // Refresh targets immediately so a subsequent retry sees the created target even if make-default fails.
          onChanged();
          if (isMusic) {
            await api(`/quality/targets/${created.id}/make-default`, { method: 'POST' });
          }
        }
      }
      toast(`Set “${p.name}” as your ${isMusic ? 'music' : 'video'} default.`);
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
  const defaultVideoTarget = targets.find((t) => t.isDefault && t.kind !== 'music');
  const defaultMusicTarget = targets.find((t) => t.isMusicDefault);

  const existingPaths = new Set(folders.map((f) => f.path.toLowerCase()));
  const serverPathSuggestions = (serverFolders?.data.libraries ?? [])
    .flatMap((lib) => lib.locations.map((loc) => ({
      libName: lib.name,
      path: loc,
      kind: lib.kind ?? null,
    })))
    .filter((x) => x.path && !existingPaths.has(x.path.toLowerCase()));

  const visibleDirEntries = browseData ? (showAllDirs ? browseData.entries : browseData.entries.slice(0, 48)) : [];
  const hiddenDirCount = browseData ? Math.max(0, browseData.entries.length - visibleDirEntries.length) : 0;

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
                    setFolderHint(undefined);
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
              <small className="muted">Click one to prefill below, confirm its media type, and add</small>
            </div>
            <div className="wizard-suggest-chips">
              {serverPathSuggestions.slice(0, 8).map((s) => (
                <button
                  key={s.path}
                  type="button"
                  className="pill pill-glass pill-sm"
                  disabled={busy !== null}
                  onClick={() => {
                    const pickedKind = s.kind ?? guessKindFromName(s.libName);
                    setFolderPath(s.path);
                    setFolderKind(pickedKind);
                    setFolderHint(
                      s.kind
                        ? `Prefilled from ${serverFolders?.serverName} (${s.libName}). Click Add folder to scan.`
                        : `Prefilled from ${serverFolders?.serverName} (${s.libName}) — please confirm whether it holds Movies, TV, or Music before adding.`,
                    );
                    folderInputRef.current?.focus();
                  }}
                >
                  {s.kind && <KindTag kind={s.kind} />}
                  <span>{s.libName} (<code>{s.path}</code>)</span>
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
                  <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'browse'} onClick={() => void loadBrowse(browseData.parent!)}>↑ Up</button>
                )}
                <code>{browseData.path || 'Drives'}</code>
              </div>
              <div className="toolbar">
                {browseData.path && (
                  <>
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={busy === 'detect'}
                      onClick={() => { setFolderPath(browseData.path); void detectUnder(browseData.path); closeBrowser(); }}
                    >
                      Auto-detect subfolders
                    </button>
                    <button
                      type="button"
                      className="pill pill-brand pill-sm"
                      onClick={() => { setFolderPath(browseData.path); setFolderHint(undefined); closeBrowser(); }}
                    >
                      Use this folder
                    </button>
                  </>
                )}
                <button type="button" className="pill pill-glass pill-sm" onClick={closeBrowser}>Close</button>
              </div>
            </div>
            {browseData.quick.length > 0 && (
              <div className="chips" role="group" aria-label="Quick locations">
                {browseData.quick.map((q) => (
                  <button key={q.path} type="button" disabled={busy === 'browse'} aria-pressed={q.path === browseData.path} onClick={() => void loadBrowse(q.path)}>{q.label}</button>
                ))}
              </div>
            )}
            {visibleDirEntries.length > 0 && (
              <>
                <ul className="libimp-dir-grid">
                  {visibleDirEntries.map((e) => (
                    <li key={e.path}>
                      <button type="button" className="libimp-dir-btn" disabled={busy === 'browse'} onClick={() => void loadBrowse(e.path)}>
                        <span className="libimp-dir-icon" aria-hidden="true">▸</span>
                        <span className="libimp-dir-name">{e.name}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                {hiddenDirCount > 0 && (
                  <div className="toolbar">
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setShowAllDirs(true)}>
                      Show {hiddenDirCount} more folder{hiddenDirCount === 1 ? '' : 's'}
                    </button>
                  </div>
                )}
              </>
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
            ref={folderInputRef}
            className="input-mono"
            value={folderPath}
            onChange={(e) => { setFolderPath(e.target.value); setFolderHint(undefined); }}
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

        {folderHint && <small className="muted">{folderHint}</small>}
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
          Pick a starting point — no custom format spreadsheets or regex needed. Existing customized targets keep their rules when selected as default.
        </p>

        {showVideo && videoPresets.length > 0 && (
          <div className="wizard-preset-grid">
            {videoPresets.map((p) => {
              const isSelected = defaultVideoTarget ? defaultVideoTarget.name === p.name : p.id === 'balanced1080p';
              const isSaved = targets.some((t) => t.name === p.name && t.kind !== 'music');
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`wizard-preset-card${isSelected ? ' is-selected' : ''}`}
                  disabled={busy === `preset:${p.id}`}
                  onClick={() => void pickPreset(p)}
                >
                  <div className="wizard-preset-top">
                    <strong>{p.name}</strong>
                    {defaultVideoTarget?.name === p.name ? (
                      <StatusPill tone="ok">Default</StatusPill>
                    ) : isSaved ? (
                      <StatusPill tone="info">Saved</StatusPill>
                    ) : !defaultVideoTarget && p.id === 'balanced1080p' ? (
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
                const isSelected = defaultMusicTarget ? defaultMusicTarget.name === p.name : p.id === 'losslessMusic';
                const isSaved = targets.some((t) => t.name === p.name && t.kind === 'music');
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`wizard-preset-card${isSelected ? ' is-selected' : ''}`}
                    disabled={busy === `preset:${p.id}`}
                    onClick={() => void pickPreset(p)}
                  >
                    <div className="wizard-preset-top">
                      <strong>{p.name}</strong>
                      {defaultMusicTarget?.name === p.name ? (
                        <StatusPill tone="ok">Default</StatusPill>
                      ) : isSaved ? (
                        <StatusPill tone="info">Saved</StatusPill>
                      ) : !defaultMusicTarget && p.id === 'losslessMusic' ? (
                        <StatusPill tone="muted">Built-in default</StatusPill>
                      ) : null}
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
  const [idxMode, setIdxMode] = useState<'prowlarr' | 'jackett' | 'manual' | null>(() => (
    detectedIndexers.some((d) => d.kind === 'prowlarr') ? 'prowlarr' : detectedIndexers.some((d) => d.kind === 'jackett') ? 'jackett' : null
  ));
  const [prowUrl, setProwUrl] = useState(() => detectedIndexers.find((d) => d.kind === 'prowlarr')?.url ?? '');
  const [prowKey, setProwKey] = useState('');
  const [jackUrl, setJackUrl] = useState(() => detectedIndexers.find((d) => d.kind === 'jackett')?.url ?? '');
  const [jackKey, setJackKey] = useState('');
  const prowUrlTouchedRef = useRef(false);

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
  const cliUrlTouchedRef = useRef(false);

  const [hardlinks, setHardlinks] = useState<HardlinkReport | null>(null);
  const [hardlinkError, setHardlinkError] = useState<string>();
  const [hardlinkLoading, setHardlinkLoading] = useState(false);
  const hardlinkReqRef = useRef(0);

  const [mapRemote, setMapRemote] = useState('');
  const [mapLocal, setMapLocal] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  // Prefill Prowlarr URL if local detection completes after mount.
  useEffect(() => {
    const detProw = detectedIndexers.find((d) => d.kind === 'prowlarr');
    if (detProw && !prowUrlTouchedRef.current && !prowUrl) {
      setProwUrl(detProw.url);
    }
  }, [detectedIndexers, prowUrl]);

  const detectedClientsRef = useRef(detectedClients);
  detectedClientsRef.current = detectedClients;

  // Reset the client form only when the owner picks a different download client implementation.
  useEffect(() => {
    const selected = DOWNLOAD_CLIENTS.find((c) => c.id === clientImpl) ?? null;
    if (!selected) return;
    cliUrlTouchedRef.current = false;
    const match = detectedClientsRef.current.find((d) => d.kind === clientImpl);
    setCliName(selected.name);
    setCliUrl(match?.url ?? '');
    setCliUser('');
    setCliPass('');
    setCliKey('');
    setError(undefined);
  }, [clientImpl]);

  // If loopback discovery resolves after the owner already selected a client, fill only an untouched URL.
  useEffect(() => {
    if (clientImpl && detectedClientMatch?.url && !cliUrlTouchedRef.current) {
      setCliUrl(detectedClientMatch.url);
    }
  }, [clientImpl, detectedClientMatch?.url]);

  const refreshHardlinks = useCallback(async () => {
    if (!folderCount || !clients.length) {
      hardlinkReqRef.current += 1;
      setHardlinks(null);
      setHardlinkError(undefined);
      setHardlinkLoading(false);
      return;
    }
    const reqId = ++hardlinkReqRef.current;
    // Clear stale report immediately so an outdated green verdict never persists on failure.
    setHardlinks(null);
    setHardlinkError(undefined);
    setHardlinkLoading(true);
    try {
      const r = await api<HardlinkReport>('/system/hardlinks');
      if (hardlinkReqRef.current !== reqId) return;
      setHardlinks(r);
    } catch (err) {
      if (hardlinkReqRef.current !== reqId) return;
      setHardlinkError((err as Error).message || 'Could not verify hardlinks.');
    } finally {
      if (hardlinkReqRef.current === reqId) setHardlinkLoading(false);
    }
  }, [folderCount, clients.length]);

  useEffect(() => {
    void refreshHardlinks();
  }, [refreshHardlinks]);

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

  const importJackett = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('jackett');
    setError(undefined);
    try {
      const r = await api<{ added: number; total: number }>('/indexers/jackett', { json: { url: jackUrl.trim(), apiKey: jackKey.trim() } });
      toast(`Imported ${r.added} of ${r.total} Jackett trackers.`);
      setJackKey('');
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
      const res = await api<{ version?: string; warnings?: { title: string }[] }>('/download-clients', {
        json: { name: cliName.trim(), implementation: activeClient.id, category: cliCat.trim() || undefined, settings },
      });
      toast(res.warnings?.length ? `Connected ${cliName} (${res.warnings.length} configuration warning${res.warnings.length === 1 ? '' : 's'} — review in Settings).` : `Connected ${cliName}.`);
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
      void refreshHardlinks();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const removePathMapping = async (id: string) => {
    setBusy(`mapping:${id}`);
    try {
      await api(`/path-mappings/${id}`, { method: 'DELETE' });
      toast('Removed path mapping.');
      void refreshHardlinks();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const enabledClients = clients.filter((c) => c.enabled);
  const hardlinkMappings = hardlinks?.mappings ?? [];
  const hasGlobalMapping = hardlinkMappings.some((m) => m.clientId === null);
  const mappedClientIds = new Set(hardlinkMappings.map((m) => m.clientId).filter((id): id is string => Boolean(id)));
  const uncheckedClients = enabledClients.filter((c) => !hasGlobalMapping && !mappedClientIds.has(c.id));

  const badChecks = (hardlinks?.checks ?? []).filter((c) => c.status !== 'hardlink-ready');
  const goodChecks = (hardlinks?.checks ?? []).filter((c) => c.status === 'hardlink-ready');
  const showPathMappingEditor = Boolean(
    hardlinks && clients.length > 0 && (inContainer || badChecks.length > 0 || hardlinkMappings.length > 0),
  );
  const showHardlinkBlock = Boolean(
    hardlinkError
    || hardlinkLoading
    || (hardlinks && (goodChecks.length > 0 || badChecks.length > 0 || showPathMappingEditor)),
  );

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
            <button type="button" className="pill pill-glass pill-sm" onClick={() => { setIdxMode(idxMode === 'jackett' ? null : 'jackett'); setError(undefined); }}>
              Import from Jackett{detectedIndexers.some((d) => d.kind === 'jackett') ? ' ●' : ''}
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

        {idxMode === 'jackett' && (
          <form className="wizard-subpanel form" onSubmit={importJackett}>
            <div className="subcard-head">
              <strong>Import individual trackers from Jackett</strong>
              {detectedIndexers.some((d) => d.kind === 'jackett') && <StatusPill tone="ok">Detected on port 9117</StatusPill>}
            </div>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Jackett address</span>
                <input
                  type="url"
                  value={jackUrl}
                  onChange={(e) => setJackUrl(e.target.value)}
                  placeholder="http://127.0.0.1:9117"
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">API key</span>
                <input type="password" value={jackKey} onChange={(e) => setJackKey(e.target.value)} placeholder="Top-right of Jackett dashboard" required />
              </label>
            </div>
            <div className="form-actions">
              <button type="submit" className="pill pill-white" disabled={busy !== null}>
                {busy === 'jackett' ? 'Importing…' : 'Bring in Jackett trackers'}
              </button>
              <button type="button" className="pill pill-glass" onClick={() => setIdxMode(null)}>Cancel</button>
            </div>
          </form>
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
                <input
                  type="url"
                  value={prowUrl}
                  onChange={(e) => { prowUrlTouchedRef.current = true; setProwUrl(e.target.value); }}
                  placeholder="http://127.0.0.1:9696"
                  required
                />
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
                <input
                  type="url"
                  value={cliUrl}
                  onChange={(e) => { cliUrlTouchedRef.current = true; setCliUrl(e.target.value); }}
                  placeholder={activeClient.placeholder}
                  required
                />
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
      {showHardlinkBlock && (
        <div className="wizard-block">
          <h2 className="wizard-subhead">Hardlink &amp; path check</h2>
          {hardlinkLoading ? (
            <p className="muted">Checking filesystems between downloads and library folders…</p>
          ) : hardlinkError ? (
            <div className="callout callout-warn">
              <strong>Couldn’t verify hardlinks</strong>
              <small>{hardlinkError}</small>
              <div className="toolbar">
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void refreshHardlinks()}>Retry check</button>
              </div>
            </div>
          ) : (
            <>
              {badChecks.length > 0 ? (
                <div className="callout callout-warn">
                  <strong>{badChecks[0]!.status === 'missing-path' ? 'Path not reachable' : 'Different filesystems detected'}</strong>
                  <small>{badChecks[0]!.message}</small>
                </div>
              ) : goodChecks.length > 0 ? (
                <div className="callout">
                  <strong>{uncheckedClients.length === 0 ? 'Instant hardlinks ready ✓' : 'Mapped folders are hardlink-ready'}</strong>
                  <small className="muted">
                    {uncheckedClients.length === 0
                      ? 'Your download folder and media library share the same filesystem — imports won’t double disk usage while seeding.'
                      : `Your mapped download folders share a filesystem with your media library. ${uncheckedClients.map((c) => c.name).join(', ')} ${uncheckedClients.length === 1 ? 'has' : 'have'} no path mapping yet and ${uncheckedClients.length === 1 ? 'was' : 'were'} not checked.`}
                  </small>
                </div>
              ) : null}

              {showPathMappingEditor && (
                <div className="wizard-subpanel">
                  {hardlinkMappings.length > 0 && (
                    <div className="wizard-done-list" style={{ marginBottom: '0.75rem' }}>
                      {hardlinkMappings.map((m) => (
                        <div key={m.id} className="wizard-done-item">
                          <StatusPill tone={m.exists ? 'info' : 'warn'}>{m.clientName}</StatusPill>
                          <code>{m.remote} → {m.local}</code>
                          <button
                            type="button"
                            className="link-btn"
                            disabled={busy !== null}
                            onClick={() => void removePathMapping(m.id)}
                          >
                            {busy === `mapping:${m.id}` ? 'Removing…' : 'Remove'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="muted" style={{ marginBottom: '0.6rem' }}>
                    {inContainer
                      ? <>Running in Docker? If your download client uses a different folder path than Muse 360 (for example <code>/downloads</code> vs <code>/data/downloads</code>), map or update it here:</>
                      : <>Map a download client folder to the path Muse 360 sees, then re-check hardlinks:</>}
                  </p>
                  <form className="wizard-inline-add" onSubmit={addPathMapping}>
                    <input className="input-mono" value={mapRemote} onChange={(e) => setMapRemote(e.target.value)} placeholder="Client path (e.g. /downloads)" />
                    <input className="input-mono" value={mapLocal} onChange={(e) => setMapLocal(e.target.value)} placeholder="Muse path (e.g. /data/downloads)" />
                    <button className="pill pill-glass" disabled={!mapRemote.trim() || !mapLocal.trim() || busy !== null}>
                      {busy === 'mapping' ? 'Saving…' : 'Save mapping'}
                    </button>
                  </form>
                </div>
              )}
            </>
          )}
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
  desktopSaving,
  onUpdateDesktop,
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
  desktopSaving: boolean;
  onUpdateDesktop: (patch: { lanAccess?: boolean; startAtLogin?: boolean }) => Promise<void>;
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

  // Determine a reachable share origin for household invite links (never generate a useless 127.0.0.1 link on Desktop).
  const publicUrl = env?.publicUrl?.replace(/\/+$/, '') || null;
  const shareableBase = desktop
    ? (publicUrl ?? (desktopInfo?.lanAccessActive && desktopInfo?.activeLanUrl ? desktopInfo.activeLanUrl.replace(/\/+$/, '') : null))
    : (publicUrl ?? absolute('/').replace(/\/+$/, ''));

  const createQuickInvite = async () => {
    if (!shareableBase) return;
    setMakingInvite(true);
    try {
      const r = await api<{ token?: string }>('/invites', { json: { days: 7 } });
      if (r.token) {
        const link = `${shareableBase}/#/invite/${r.token}`;
        setInviteLink(link);
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(link);
            copied = true;
          } catch {
            copied = false;
          }
        }
        toast(copied ? 'Invite link created and copied.' : 'Invite link created — copy it below.');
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

  const metadataLive = Boolean(env?.hasTmdb || env?.hasAggregator);
  const defaultVideo = onboarding?.summary?.targets.find((t) => t.isDefault && t.kind !== 'music')?.name;
  const defaultMusic = onboarding?.summary?.targets.find((t) => t.isMusicDefault)?.name;
  const qualitySummary = [
    (media.includes('movie') || media.includes('tv')) ? (defaultVideo ?? '1080p Balanced') : null,
    media.includes('music') ? (defaultMusic ?? 'Lossless Music') : null,
  ].filter(Boolean).join(' · ');

  const summaryRows: { label: string; ok: boolean; value: string; jump: StepId }[] = [
    { label: 'Media focus', ok: true, value: media.map((m) => (m === 'movie' ? 'Movies' : m === 'tv' ? 'TV' : 'Music')).join(' · '), jump: 'start' },
    { label: 'Media servers', ok: (counts?.servers ?? 0) > 0, value: counts?.servers ? `${counts.servers} connected` : 'Skipped (connect anytime)', jump: 'server' },
    { label: 'Library folders', ok: (counts?.folders ?? 0) > 0, value: counts?.folders ? `${counts.folders} folder${counts.folders === 1 ? '' : 's'}` : 'Skipped (add anytime)', jump: 'library' },
    { label: 'Quality defaults', ok: true, value: qualitySummary || '1080p Balanced', jump: 'library' },
    {
      label: 'Automation',
      ok: (counts?.indexers ?? 0) > 0 && (counts?.clients ?? 0) > 0,
      value: (counts?.indexers ?? 0) || (counts?.clients ?? 0)
        ? `${counts?.indexers ?? 0} indexer${counts?.indexers === 1 ? '' : 's'} · ${counts?.clients ?? 0} client${counts?.clients === 1 ? '' : 's'}`
        : 'Skipped (optional)',
      jump: 'downloads',
    },
  ];

  const disableActions = finishing || desktopSaving;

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
          <button key={r.label} type="button" className="wizard-summary-tile" disabled={disableActions} onClick={() => onJumpStep(r.jump)}>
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
                disabled={disableActions || !desktop.updateSettings}
                onChange={(e) => void onUpdateDesktop({ startAtLogin: e.target.checked })}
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
                disabled={disableActions || !desktop.updateSettings}
                onChange={(e) => void onUpdateDesktop({ lanAccess: e.target.checked })}
              />
            </label>
            {desktopInfo.lanAccess && desktopInfo.lanUrl && (
              <div className="wizard-lan-box">
                <small className="muted">Open on your phone’s browser (Add to Home Screen for the PWA):</small>
                <CopyBox value={desktopInfo.lanUrl} label="LAN address" />
              </div>
            )}
            {desktopRestartNeeded && (
              <div className="callout callout-warn">
                <strong>Restart pending</strong>
                <small>
                  Muse 360 Desktop will restart its local server when you click Finish so LAN access becomes <strong>{desktopInfo.lanAccess ? 'enabled' : 'disabled'}</strong>.
                </small>
              </div>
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
            <small className="muted">
              {shareableBase
                ? 'Create a 7-day single-use invite link so family or friends can request movies, shows, and music.'
                : 'Enable Wi-Fi / LAN access above (and finish setup to restart) or configure a Public URL in Settings → Sign-in before creating shareable invite links.'}
            </small>
          </div>
          {!inviteLink && shareableBase && (
            <button type="button" className="pill pill-glass pill-sm" disabled={makingInvite || disableActions} onClick={() => void createQuickInvite()}>
              {makingInvite ? 'Creating…' : 'Create invite link'}
            </button>
          )}
        </div>
        {inviteLink && <CopyBox value={inviteLink} label="invite link" />}
      </div>

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" disabled={disableActions} onClick={onBack}>← Back</button>
        <div className="wizard-foot-right">
          <button type="button" className="pill pill-brand pill-lg" disabled={disableActions} onClick={onFinish}>
            {desktopSaving
              ? 'Saving Desktop setting…'
              : finishing
                ? 'Finishing…'
                : openInteractiveImport && desktopRestartNeeded
                  ? 'Apply & review library →'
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
