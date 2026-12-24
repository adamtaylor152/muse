// First-time guided setup wizard (#/setup): adapts to fresh installs, existing libraries, *arr migrations, and Desktop vs Docker.
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { absolute, announce, api, ApiError, bytes, useApi } from './api.ts';
import { canDo, plexPopup, useMe } from './auth.tsx';
import { desktopBridge, type MuseDesktopInfo } from './desktop.ts';
import {
  enqueueAllStagedServices,
  ImportCelebrationHost,
  ImportQueueBanner,
  ImportQueuePanel,
  ServiceQueueCollector,
  useImportQueue,
  usePersistedStagedImports,
  type ImportQueueSnapshot,
  type StagedImportService,
} from './import-queue.tsx';
import { reloadLibrary, toast } from './library.ts';
import { Logo } from './logo.tsx';
import { ScanStatus, scanText, useScans } from './scan-status.tsx';
import { CopyBox, KindTag, StatusPill } from './settings-primitives.tsx';

export type WizardStatus = 'in_progress' | 'completed' | 'skipped';
export type WizardPath = 'fresh' | 'migrate';
export type WizardMedia = 'movie' | 'tv' | 'music';

export type WizardState = {
  status: WizardStatus;
  path: WizardPath | null;
  step: string;
  media: WizardMedia[];
  openInteractiveImport?: boolean;
  revision?: number;
  updatedAt: string;
};

export type OnboardingFolder = {
  id: string;
  path: string;
  kind: string;
  works: number;
  exists?: boolean;
  readable?: boolean;
  status?: string;
  errorCode?: string;
  suggestedPath?: string;
};

export type ClientCategories = {
  movie?: string;
  series?: string;
  music?: string;
};

export type OnboardingClient = {
  id: string;
  name: string;
  implementation: string;
  enabled: boolean;
  category?: string | null;
  categories?: ClientCategories;
  url?: string | null;
  needsAuth?: boolean;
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
    dockerSocketMounted?: boolean;
    dockerViaProxy?: boolean;
    dockerAvailable?: boolean;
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
    folders: OnboardingFolder[];
    servers: { id: string; kind: string; name: string; machineId?: string | null }[];
    targets: { id: string; name: string; isDefault: boolean; isMusicDefault?: boolean; kind: string | null }[];
    indexers: { id: string; name: string; implementation: string; enabled: boolean }[];
    clients: OnboardingClient[];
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

type DockerMountMapping = {
  peerPath: string;
  musePath: string | null;
  hostSource: string;
  mappingNeeded: boolean;
  sameHostVolume: boolean;
};

type DiscoveredDockerApp = {
  containerId: string;
  containerName: string;
  image: string;
  kind: string;
  category: 'import' | 'indexer' | 'server' | 'client';
  name: string;
  url: string | null;
  networkStatus: 'shared-network' | 'same-host' | 'published-port' | 'separate-network';
  sharedNetworks: string[];
  peerNetworks: string[];
  authStatus: 'key-extracted' | 'no-auth-needed' | 'needs-password' | 'needs-api-key' | 'config-path';
  authHint: string;
  extractedUsername?: string;
  mounts: DockerMountMapping[];
  missingMounts: { hostSource: string; peerPath: string; recommendedMusePath: string }[];
  alreadyConfigured: boolean;
  readyForAutoConfig: boolean;
};

type DockerComposeFix = {
  title: string;
  detail: string;
  composeSnippet: string;
  unraidHint: string;
};

type DockerDiscoveryReport = {
  available: boolean;
  socketMounted: boolean;
  viaProxy: boolean;
  reason?: 'not-mounted' | 'permission-denied' | 'unreachable';
  error?: string;
  hint?: string;
  selfContainer: {
    id: string;
    name: string;
    networks: string[];
    mounts: { source: string; destination: string; rw: boolean }[];
  } | null;
  apps: DiscoveredDockerApp[];
  dockerComposeFixes: DockerComposeFix[];
};

type DockerAutoConfigResultItem = {
  containerId: string;
  name: string;
  kind: string;
  category: 'import' | 'indexer' | 'server' | 'client';
  status: 'configured' | 'staged' | 'already-configured' | 'needs-credentials' | 'failed';
  detail: string;
  pathMappingsAdded?: number;
  rootFoldersMapped?: number;
};

type DockerAutoConfigRes = {
  results: DockerAutoConfigResultItem[];
  summary: {
    configured: number;
    staged: number;
    pathMappingsAdded: number;
    indexersAdded: number;
    failed: number;
  };
  dockerComposeFixes: DockerComposeFix[];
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

type LocalPathProbe = {
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  isDirectory: boolean;
  dev: number | null;
  status: 'readable' | 'permission-denied' | 'broken-symlink' | 'not-a-directory' | 'missing';
  errorCode?: string;
  symlinkTarget?: string;
  caseMatch?: string;
  visibleParent?: string;
  visibleSiblings?: string[];
};

type ClientDiagnostic = {
  code: string;
  severity: 'error' | 'warning' | 'info';
  title: string;
  detail: string;
  suggestion?: string;
};

type StorageAuditDirectory = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  status: 'readable' | 'unreadable' | 'permission-denied' | 'not-a-directory';
  writable?: boolean;
  errorCode?: string;
  hardlinkStatus: 'same-filesystem' | 'different-filesystem' | 'unknown';
  insideLibraryRoot?: string;
  overlappingMapping?: {
    id: string;
    remote: string;
    local: string;
    fallbackLocal?: string;
  };
  suggestedMapping?: { remote: string; local: string };
};

type IncompleteDirCheck = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  visibleInMuse: boolean;
  readable: boolean;
  writable: boolean;
  sameFsAsComplete: boolean | null;
  insideLibraryRoot?: string;
};

type StorageAuditClient = {
  id: string;
  name: string;
  implementation: string;
  protocol: string;
  enabled: boolean;
  category: string | null;
  categories?: ClientCategories;
  availableCategories?: string[];
  categoryDirs?: Record<string, string>;
  url: string | null;
  needsCredentials: boolean;
  hasSecret: boolean;
  reachable: boolean;
  version: string | null;
  error: string | null;
  paused: boolean;
  freeSpaceBytes: number | null;
  defaultDownloadDir: string | null;
  categoryDownloadDir: string | null;
  incompleteDownloadDir?: string | null;
  incompleteDirCheck?: IncompleteDirCheck | null;
  directories: StorageAuditDirectory[];
  diagnostics: ClientDiagnostic[];
};

type VerifiedMediaLocation = {
  id: string;
  displayName: string;
  kind: 'movie' | 'series' | 'music';
  musePath: string | null;
  alreadyRootFolder: boolean;
  isCustomLibrary: boolean;
  readWriteStatus: 'read-write' | 'read-only' | 'permission-denied' | 'missing';
  readable: boolean;
  writable: boolean;
  dev: number | null;
  hardlinkReady: boolean | null;
  confidence: 'file-verified' | 'folder-verified' | 'docker-mount' | 'exact-path' | 'unmatched';
  matchedFiles: number;
  matchedTitles: string[];
  mediaServers: {
    serverId: string;
    serverName: string;
    serverKind: string;
    libraryName: string;
    libraryKind: 'movie' | 'series' | 'music' | null;
    remotePath: string;
    mapped: boolean;
    confidence: string;
    matchedFiles: number;
    matchedTitles: string[];
    sampleCount: number;
  }[];
  arrApps: {
    stagedId: string;
    app: 'sonarr' | 'radarr' | 'lidarr';
    label: string;
    remotePath: string;
    mapped: boolean;
    confidence: string;
    matchedFiles: number;
    matchedTitles: string[];
    sampleCount: number;
  }[];
};

type VerifiedDownloadClient = StorageAuditClient & {
  readWriteStatus: 'read-write' | 'read-only' | 'unreadable' | 'overlap' | 'paused' | 'unreachable';
  hardlinkReady: boolean | null;
};

type StackVerificationReport = {
  checkedAt: string;
  environment: { inContainer: boolean; uid: number | null; gid: number | null; mounts: string[] };
  summary: {
    status: 'ready' | 'needs-review' | 'action-required';
    mediaVerified: number;
    mediaUnmatched: number;
    mediaReadOnly: number;
    customLibrariesFound: number;
    clientsReachable: number;
    clientsTotal: number;
    clientsReadOnly: number;
    clientsUnreadable: number;
    pendingMappings: number;
    stagedImportsWaiting: number;
  };
  mediaLocations: VerifiedMediaLocation[];
  downloadClients: VerifiedDownloadClient[];
  warnings: string[];
};

type ClientInspectRes = {
  ok: boolean;
  version?: string | null;
  categories: string[];
  categoryDirs?: Record<string, string>;
  suggested: ClientCategories;
  defaultDownloadDir?: string | null;
};

type StorageRequiredFixAction =
  | { kind: 'remove-mapping'; mappingId: string; label: string }
  | { kind: 'apply-mapping'; clientId: string | null; remote: string; local: string; label: string }
  | { kind: 'open-map-form'; clientId: string; remote: string; label: string }
  | { kind: 'edit-client'; clientId: string; label: string }
  | { kind: 'manual' };

type StorageRequiredFix = {
  id: string;
  severity: 'error' | 'warning';
  category: 'bad-mapping' | 'missing-mapping' | 'missing-mount' | 'client-config' | 'permissions' | 'credentials' | 'root-folder';
  title: string;
  instruction: string;
  detail?: string;
  action?: StorageRequiredFixAction;
};

type StorageOptionalNote = {
  id: string;
  code: string;
  title: string;
  detail: string;
  unraidHint?: string;
};

type StorageAuditReport = {
  checkedAt: string;
  environment: {
    inContainer: boolean;
    isDesktop: boolean;
    platform: string;
    uid: number | null;
    gid: number | null;
    mounts: { mountPoint: string; dev: number | null; readOnly: boolean }[];
  };
  summary: {
    status: 'ready' | 'warnings' | 'action-required';
    errors: number;
    warnings: number;
    passed: number;
    unreachableRoots: number;
    clientsNeedingAuth: number;
    unreachableDownloadDirs: number;
    crossFsPairs: number;
  };
  roots: {
    id: string;
    path: string;
    kind: string;
    works: number;
    probe: LocalPathProbe;
    suggestedPath?: string;
  }[];
  clients: StorageAuditClient[];
  mappings: {
    id: string;
    clientId: string | null;
    clientName: string;
    remote: string;
    local: string;
    probe: LocalPathProbe;
    hardlinkStatus: 'hardlink-ready' | 'copy-warning' | 'missing-path' | 'no-roots' | 'overlaps-library';
    overlapsLibraryRoot?: string;
  }[];
  requiredFixes?: StorageRequiredFix[];
  optionalOptimizations?: StorageOptionalNote[];
  dockerRecommendations: {
    id: string;
    severity: 'error' | 'warning' | 'info';
    code: string;
    title: string;
    detail: string;
    composeSnippet?: string;
    unraidHint?: string;
    canFixInApp?: boolean;
  }[];
};

type StepId = 'start' | 'import' | 'server' | 'library' | 'downloads' | 'ready';

const STEP_LABELS: Record<StepId, string> = {
  start: 'Start',
  import: 'Import',
  server: 'Plex or Jellyfin',
  library: 'Folders',
  downloads: 'Downloads',
  ready: 'Ready',
};

const PRESET_DESC: Record<string, string> = {
  best4kHdr: 'Prioritizes 4K Dolby Vision / HDR10 with Atmos or TrueHD, falling back cleanly to 1080p.',
  balanced1080p: 'Crisp 1080p WEB-DL and Blu-ray releases with sensible file sizes. Great for most setups.',
  smallFast: 'Compact H.265/AV1 encodes that save storage and direct-play easily over any connection.',
  archiveRemux: 'Untouched 4K and 1080p Blu-ray Remux discs with lossless audio for dedicated home theaters.',
  anime: 'Dual-audio and original Japanese releases from Blu-ray and WEB-DL sources.',
  losslessMusic: 'Requires FLAC (24-bit or 16-bit), ALAC, or WAV and skips lossy transcodes.',
  portableMusic: 'Compact MP3 320 / V0, AAC, or Opus files tuned for phones and modest storage.',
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
  { id: 'movie', label: 'Movies', hint: 'Films, 4K HDR and franchises' },
  { id: 'tv', label: 'TV Shows', hint: 'Series, seasons and calendars' },
  { id: 'music', label: 'Music', hint: 'Artists, albums and lossless audio' },
];

function stepsFor(path: WizardPath | null, hasImports = false): StepId[] {
  // Folders come first: they are all Muse needs to play a library. Another server and downloads are optional steps after.
  return path === 'migrate' || hasImports
    ? ['start', 'import', 'library', 'server', 'downloads', 'ready']
    : ['start', 'library', 'server', 'downloads', 'ready'];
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
  const { data: storageAudit, reload: reloadAudit } = useApi<StorageAuditReport>(admin ? '/system/storage-audit' : null);
  // The Downloads step also checks files across apps; once it has run, its count replaces the lighter one above.
  const [reportedPathIssues, setReportedPathIssues] = useState<number>();
  // The step lives in the URL (#/setup?step=downloads) so the browser's Back button and links work.
  const urlStep = useLocation({ select: (l): string => String((l.search as { step?: unknown }).step ?? '') });
  const showStepInUrl = useCallback((next: StepId, replace = false) => {
    void navigate({ to: '/setup', search: { step: next } as never, replace });
  }, [navigate]);
  const { queue: importQueue, setQueue: setImportQueue, reload: reloadImportQueue } = useImportQueue(admin);
  const { staged: stagedImports, setStaged: setStagedImports, reload: reloadStagedImports } = usePersistedStagedImports(admin);

  const [hydrated, setHydrated] = useState(false);
  const [path, setPath] = useState<WizardPath>('fresh');
  const [step, setStep] = useState<StepId>('start');
  const [media, setMedia] = useState<WizardMedia[]>(['movie', 'tv', 'music']);
  const [openInteractiveImport, setOpenInteractiveImport] = useState(false);
  const [savingProgress, setSavingProgress] = useState(false);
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
      if (typeof w.openInteractiveImport === 'boolean') setOpenInteractiveImport(w.openInteractiveImport);
      const allowed = stepsFor(nextPath, true);
      const saved = (w.status === 'in_progress' || w.status === 'skipped') && allowed.includes(w.step as StepId) ? (w.step as StepId) : 'start';
      const first = allowed.includes(urlStep as StepId) ? (urlStep as StepId) : saved;
      setStep(first);
      if (urlStep !== first) showStepInUrl(first, true);
    } else if (urlStep !== 'start') {
      showStepInUrl('start', true);
    }
    setHydrated(true);
  }, [onboarding, hydrated, urlStep, showStepInUrl]);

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

  const hasImports = (importQueue?.items.length ?? 0) > 0 || stagedImports.length > 0;
  const steps = useMemo(() => stepsFor(path, hasImports), [path, hasImports]);
  const stepIdx = Math.max(0, steps.indexOf(step));
  // Only once the queue has loaded: an Import step with nothing in it on the fresh path has nowhere to live.
  useEffect(() => {
    if (hydrated && importQueue && !steps.includes(step)) {
      setStep('start');
      showStepInUrl('start', true);
    }
  }, [hydrated, importQueue, steps, step, showStepInUrl]);
  // Browser Back / Forward (or an edited link) changed the URL: follow it and save, as a click on the step would.
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    if (!hydrated || terminatingRef.current || urlStep === stepRef.current) return;
    if (!stepsFor('migrate').includes(urlStep as StepId)) return;
    setStep(urlStep as StepId);
    persistProgress({ step: urlStep as StepId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlStep, hydrated]);

  const saveWizardPatch = useCallback(
    (patch: Partial<{ status: WizardStatus; path: WizardPath | null; step: string; media: WizardMedia[]; openInteractiveImport: boolean; reopen: boolean }>, isTerminal = false): Promise<WizardState | null> => {
      const run = async (): Promise<WizardState | null> => {
        if (!isTerminal && terminatingRef.current) return null;
        setSavingProgress(true);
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
              if (typeof fw.openInteractiveImport === 'boolean') setOpenInteractiveImport(fw.openInteractiveImport);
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
        } finally {
          setSavingProgress(false);
        }
      };
      const chained = writeChainRef.current.then(run, run);
      writeChainRef.current = chained.then(() => undefined, () => undefined);
      return chained;
    },
    [reloadOnboarding],
  );

  const persistProgress = useCallback(
    (patch: Partial<{ path: WizardPath | null; step: string; media: WizardMedia[]; openInteractiveImport: boolean }>) => {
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
    if (urlStep !== next) showStepInUrl(next);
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
    const nextStep: StepId = chosen === 'migrate' ? 'import' : 'library';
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

  // Live one-line status per step for the sidebar, so the list doubles as a checklist of what is connected.
  const badRoots = (summary?.folders ?? []).filter((f) => f.readable === false).length;
  const iq = importQueue?.summary;
  const iqLive = (iq?.running ?? 0) + (iq?.queued ?? 0) + (iq?.paused ?? 0);
  const pathIssues = reportedPathIssues ?? storageAudit?.requiredFixes?.length ?? 0;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const stepStatus: Record<StepId, { state: 'done' | 'attention' | 'todo'; note: string }> = {
    start: {
      state: stepIdx > 0 ? 'done' : 'todo',
      note: MEDIA_OPTIONS.filter((m) => media.includes(m.id)).map((m) => m.label).join(', '),
    },
    import: {
      state: (iq?.failed ?? 0) > 0 ? 'attention' : (iq?.completed ?? 0) > 0 && iqLive === 0 ? 'done' : 'todo',
      note: (iq?.failed ?? 0) > 0
        ? `${plural(iq!.failed, 'import')} failed`
        : iqLive > 0
          ? `Importing, ${iq!.completed} of ${iq!.total - iq!.cancelled} done`
          : (iq?.completed ?? 0) > 0
            ? `${plural(iq!.completed, 'app')} imported`
            : stagedImports.length > 0
              ? `${plural(stagedImports.length, 'app')} waiting to start`
              : 'Nothing queued',
    },
    server: {
      state: (summary?.servers.length ?? 0) > 0 ? 'done' : 'todo',
      note: summary?.servers.length
        ? `${summary.servers[0]!.name}${summary.servers.length > 1 ? ` and ${summary.servers.length - 1} more` : ''}`
        : 'Optional',
    },
    library: {
      state: badRoots > 0 ? 'attention' : (counts?.folders ?? 0) > 0 ? 'done' : 'todo',
      note: badRoots > 0
        ? `${plural(badRoots, 'folder')} unreachable`
        : counts?.folders ? plural(counts.folders, 'folder') : 'No folders yet',
    },
    downloads: {
      state: pathIssues > 0 ? 'attention' : (counts?.indexers ?? 0) > 0 && (counts?.clients ?? 0) > 0 ? 'done' : 'todo',
      note: pathIssues > 0
        ? `${pathIssues} folder ${pathIssues === 1 ? 'problem' : 'problems'} to fix`
        : (counts?.indexers ?? 0) || (counts?.clients ?? 0)
        ? `${plural(counts?.indexers ?? 0, 'indexer')}, ${plural(counts?.clients ?? 0, 'client')}`
        : 'Optional',
    },
    ready: { state: 'todo', note: 'Review and finish' },
  };
  const connectSteps = steps.filter((id) => id !== 'start' && id !== 'ready');

  // Arrow keys move between steps when focus isn't in a field; the ref keeps the listener on the latest goStep.
  const navRef = useRef<(delta: number) => void>(() => undefined);
  navRef.current = (delta) => {
    const next = steps[stepIdx + delta];
    if (next && hydrated) goStep(next);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.closest('[role="dialog"], dialog, [role="tablist"]'))) return;
      navRef.current(e.key === 'ArrowRight' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Move focus to the new step's heading so keyboard and screen-reader users land at its top.
  const mainRef = useRef<HTMLDivElement>(null);
  const firstStepRef = useRef(true);
  useEffect(() => {
    if (!hydrated) return;
    if (firstStepRef.current) { firstStepRef.current = false; return; }
    const h = mainRef.current?.querySelector<HTMLElement>('.wizard-head h1');
    if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
  }, [step, hydrated]);

  return (
    <div className="wizard-shell">
      <aside className="wizard-side">
        <div className="wizard-brand">
          <Logo height={24} />
          <span className="wizard-brand-tag">Setup</span>
        </div>

        <nav className="wizard-rail" aria-label="Setup steps">
          <ol>
            {steps.map((id, i) => {
              const current = id === step;
              const st = stepStatus[id];
              return (
                <li key={id}>
                  <button
                    type="button"
                    className={`wizard-rail-step is-${st.state}${current ? ' is-current' : ''}`}
                    aria-label={`${STEP_LABELS[id]}: ${st.note}`}
                    aria-current={current ? 'step' : undefined}
                    disabled={exitDisabled}
                    onClick={() => goStep(id)}
                  >
                    <span className="wizard-rail-num" aria-hidden="true">{st.state === 'done' ? '✓' : st.state === 'attention' ? '!' : i + 1}</span>
                    <span className="wizard-rail-text">
                      <span className="wizard-rail-label">{STEP_LABELS[id]}</span>
                      <span className="wizard-rail-note">{hydrated ? st.note : ''}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        <div className="wizard-side-foot">
          {hydrated && connectSteps.length > 0 && (
            <div className="wizard-meter">
              <small>{(counts?.folders ?? 0) > 0 ? 'Muse can play what is in your folders now. The other steps are optional.' : 'A folder of films, shows or music is all Muse needs. The other steps are optional.'}</small>
            </div>
          )}
          <div className="wizard-side-actions">
            {hydrated && (
              <span
                role="status"
                className={`wizard-save-dot${savingProgress ? ' is-saving' : ''}`}
                title="Every step saves automatically. You can edit Docker volumes, restart the container, and refresh to resume right here."
              >
                {savingProgress ? 'Saving…' : 'Progress saved'}
              </span>
            )}
            <button type="button" className="link-btn" disabled={exitDisabled} onClick={() => void runTerminalExit('skipped')}>
              {finishing ? 'Saving…' : 'Skip setup'}
            </button>
          </div>
          <small className="wizard-key-hint"><kbd>←</kbd> <kbd>→</kbd> move between steps</small>
        </div>
      </aside>

      <div className="wizard-main" ref={mainRef}>
        <ImportQueueBanner
          mode="wizard"
          queue={importQueue}
          onQueueChange={setImportQueue}
          currentStep={step}
          onJumpStep={(target) => {
            if (target === 'import' && path !== 'migrate') {
              setPath('migrate');
              goStep('import', 'migrate');
            } else {
              goStep(target);
            }
          }}
        />

        <ImportCelebrationHost
          autoOpen={false}
          queue={importQueue}
          onQueueChange={setImportQueue}
        />

        {exitError && (
          <div className="callout callout-bad" role="alert">
            <strong>Couldn’t save setup progress</strong>
            <small>{exitError}</small>
          </div>
        )}

        {syncNotice && (
          <div className="callout callout-warn" role="status">
            <strong>Synced with another tab</strong>
            <small>{syncNotice}</small>
            <div className="toolbar">
              <button type="button" className="pill pill-glass pill-sm" onClick={() => setSyncNotice(undefined)}>Dismiss</button>
            </div>
          </div>
        )}

        {lanExitPrompt && desktopInfo && (
          <div className="callout callout-warn" role="region" aria-label="Pending LAN change">
            <strong>Pending Desktop LAN change</strong>
            <small>
              You changed Wi-Fi / LAN access to <strong>{desktopInfo.lanAccess ? 'enabled' : 'disabled'}</strong>, but Muse 360 is still running with LAN <strong>{desktopInfo.lanAccessActive ? 'enabled' : 'disabled'}</strong>. Apply and restart now, or discard the change before leaving setup.
            </small>
            <div className="toolbar">
              <button type="button" className="pill pill-brand pill-sm" disabled={finishing || desktopSaving} onClick={() => void runTerminalExit('skipped', 'apply')}>
                Apply and restart
              </button>
              <button type="button" className="pill pill-glass pill-sm" disabled={finishing || desktopSaving} onClick={() => void runTerminalExit('skipped', 'discard')}>
                Discard change and skip
              </button>
              <button type="button" className="pill pill-glass pill-sm" disabled={finishing || desktopSaving} onClick={() => setLanExitPrompt(false)}>
                Stay in setup
              </button>
            </div>
          </div>
        )}

        {!hydrated ? (
          onboardingError ? (
            <section className="wizard-step">
              <div className="wizard-head">
                <h1>Couldn’t load setup</h1>
                <p className="muted">{onboardingError}</p>
              </div>
              <div className="toolbar">
                <button type="button" className="pill pill-white" onClick={reloadOnboarding}>Try again</button>
              </div>
            </section>
          ) : (
            <section className="wizard-step wizard-skeleton" aria-busy="true" aria-label="Loading setup">
              <span style={{ width: '46%', height: 34 }} />
              <span style={{ width: '72%' }} />
              <span style={{ width: '100%', height: 64 }} />
              <span style={{ width: '100%', height: 64 }} />
              <span style={{ width: '100%', height: 64 }} />
            </section>
          )
        ) : (
          <div key={step} className="wizard-step-in">
            {step === 'start' && (
              <StartStep
                media={media}
                path={path}
                onToggleMedia={toggleMedia}
                onPickPath={choosePathAndContinue}
                onJumpStep={goStep}
                onAutoConfigured={() => {
                  reloadOnboarding();
                  void reloadStagedImports();
                  void reloadImportQueue();
                }}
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
                media={media}
                detected={detectedImports}
                servers={summary?.servers ?? []}
                staged={stagedImports}
                onStagedChange={setStagedImports}
                queue={importQueue}
                onQueueChange={(next) => {
                  setImportQueue(next);
                  reloadOnboarding();
                }}
                onBack={() => goStep('start')}
                onNext={() => goStep('library')}
              />
            )}

            {step === 'server' && (
              <MediaServerStep
                media={media}
                hasPlexToken={Boolean(env?.hasPlexToken)}
                servers={summary?.servers ?? []}
                detected={detectedServers}
                onChanged={reloadOnboarding}
                onBack={() => goStep('library')}
                onNext={() => goStep('downloads')}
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
                onChanged={() => { reloadOnboarding(); void reloadLibrary(); }}
                onBack={() => goStep(steps.includes('import') ? 'import' : 'start')}
                onNext={() => goStep('server')}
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
                onPathIssues={setReportedPathIssues}
                onChanged={() => { reloadOnboarding(); void reloadAudit(); }}
                onBack={() => goStep('server')}
                onNext={() => goStep('ready')}
              />
            )}

            {step === 'ready' && (
              <ReadyStep
                media={media}
                path={path}
                onboarding={onboarding}
                importQueue={importQueue}
                onImportQueueChange={setImportQueue}
                desktopInfo={desktopInfo}
                desktopRestartNeeded={desktopRestartNeeded}
                desktopSaving={desktopSaving}
                onUpdateDesktop={updateDesktopSetting}
                openInteractiveImport={openInteractiveImport}
                onToggleInteractiveImport={(on) => {
                  setOpenInteractiveImport(on);
                  persistProgress({ openInteractiveImport: on });
                }}
                storageAudit={storageAudit}
                pathIssues={pathIssues}
                finishing={finishing}
                onJumpStep={goStep}
                onBack={() => goStep('downloads')}
                onFinish={() => void runTerminalExit('completed')}
                onChanged={reloadOnboarding}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- Step 1: Starting point, 1-Click Docker Auto-Setup & media focus ----------

const DOCKER_CATEGORY_LABEL: Record<DiscoveredDockerApp['category'], string> = {
  import: 'Library import',
  indexer: 'Indexer',
  client: 'Download client',
  server: 'Media server',
};

function CrossAppVerifierCard({
  autoRun = false,
  onApplied,
}: {
  autoRun?: boolean;
  onApplied?: () => void;
}) {
  const [report, setReport] = useState<StackVerificationReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string>();
  const [selectedRoots, setSelectedRoots] = useState<Record<string, boolean>>({});
  const [manualPaths, setManualPaths] = useState<Record<string, string>>({});
  const autoRanRef = useRef(false);

  const runVerify = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const res = await api<StackVerificationReport>('/system/verify-stack', { method: 'POST' });
      setReport(res);
      setSelectedRoots((prev) => {
        const next = { ...prev };
        for (const loc of res.mediaLocations) {
          if (loc.musePath && !loc.alreadyRootFolder && next[loc.id] === undefined) {
            next[loc.id] = true;
          }
        }
        return next;
      });
    } catch (err) {
      setError((err as Error).message || 'Could not verify connected directories.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (autoRun && !autoRanRef.current) {
      autoRanRef.current = true;
      void runVerify();
    }
  }, [autoRun, runVerify]);

  const applyAll = async (startStagedImports: boolean) => {
    if (!report || applying) return;
    setApplying(true);
    setError(undefined);
    try {
      const addRootFolders: { path: string; kind: 'movie' | 'series' | 'music' }[] = [];
      const mediaServerMappings: { serverId: string; from: string; to: string }[] = [];
      const arrRootFolderMaps: { stagedId: string; remotePath: string; musePath: string }[] = [];
      const downloadPathMappings: { clientId: string | null; remote: string; local: string }[] = [];

      for (const loc of report.mediaLocations) {
        const effectiveMuse = (manualPaths[loc.id]?.trim() || loc.musePath || '').trim();
        if (!effectiveMuse) continue;
        if (!loc.alreadyRootFolder && selectedRoots[loc.id] !== false) {
          addRootFolders.push({ path: effectiveMuse, kind: loc.kind });
        }
        for (const ms of loc.mediaServers) {
          if (effectiveMuse !== ms.remotePath && !ms.mapped) {
            mediaServerMappings.push({ serverId: ms.serverId, from: effectiveMuse, to: ms.remotePath });
          }
        }
        for (const arr of loc.arrApps) {
          if (effectiveMuse !== arr.remotePath && !arr.mapped) {
            arrRootFolderMaps.push({ stagedId: arr.stagedId, remotePath: arr.remotePath, musePath: effectiveMuse });
          }
        }
      }
      for (const cli of report.downloadClients) {
        for (const d of cli.directories) {
          if (d.status !== 'readable' && d.suggestedMapping) {
            downloadPathMappings.push({ clientId: cli.id, remote: d.suggestedMapping.remote, local: d.suggestedMapping.local });
          }
        }
      }

      const res = await api<{
        rootsAdded: number;
        serverMappingsSaved: number;
        arrMapsUpdated: number;
        downloadMappingsSaved: number;
        stagedImportsStarted: number;
      }>('/system/verify-stack/apply', {
        json: {
          addRootFolders,
          mediaServerMappings,
          arrRootFolderMaps,
          downloadPathMappings,
          startStagedImports,
        },
      });
      const parts: string[] = [];
      if (res.rootsAdded > 0) parts.push(`${res.rootsAdded} library folder${res.rootsAdded === 1 ? '' : 's'} added`);
      if (res.serverMappingsSaved > 0) parts.push(`${res.serverMappingsSaved} media server mapping${res.serverMappingsSaved === 1 ? '' : 's'}`);
      if (res.arrMapsUpdated > 0) parts.push(`${res.arrMapsUpdated} Sonarr/Radarr folder match${res.arrMapsUpdated === 1 ? '' : 'es'}`);
      if (res.downloadMappingsSaved > 0) parts.push(`${res.downloadMappingsSaved} download mapping${res.downloadMappingsSaved === 1 ? '' : 's'}`);
      if (res.stagedImportsStarted > 0) parts.push(`${res.stagedImportsStarted} import${res.stagedImportsStarted === 1 ? '' : 's'} started`);
      toast(parts.length ? `Applied verified paths: ${parts.join(' · ')}.` : 'All verified mappings are already applied.');
      onApplied?.();
      await runVerify();
    } catch (err) {
      setError((err as Error).message || 'Could not apply verified mappings.');
    } finally {
      setApplying(false);
    }
  };

  const hasOverrides = Object.values(manualPaths).some((v) => v.trim().length > 0);
  const canApply = Boolean(report && (report.summary.pendingMappings > 0 || hasOverrides));

  return (
    <div className="wizard-verify-card">
      <div className="wizard-block-head">
        <div>
          <h3 className="wizard-subhead">
            Check files and permissions across your apps
            {report && (
              <StatusPill tone={report.summary.status === 'ready' ? 'ok' : report.summary.status === 'needs-review' ? 'info' : 'bad'}>
                {report.summary.status === 'ready'
                  ? 'All verified'
                  : report.summary.status === 'needs-review'
                    ? `${report.summary.pendingMappings} mapping${report.summary.pendingMappings === 1 ? '' : 's'} ready to apply`
                    : 'Action needed'}
              </StatusPill>
            )}
          </h3>
        </div>
        <button type="button" className="pill pill-white pill-sm" disabled={loading || applying} onClick={() => void runVerify()}>
          {loading ? 'Checking…' : report ? 'Check again' : 'Check folders'}
        </button>
      </div>

      <small className="muted">
        Looks at real files in your media server, Sonarr, Radarr, Lidarr and download folders to confirm Muse 360 sees the same ones and can read and write to each.
      </small>

      {error && <p className="form-error" role="alert">{error}</p>}

      {report && report.warnings.length > 0 && (
        <div className="callout callout-warn">
          <strong>Some apps couldn’t be sampled</strong>
          <small>{report.warnings.join(' · ')}</small>
        </div>
      )}

      {report && report.mediaLocations.length > 0 && (
        <div className="wizard-verify-list">
          {report.mediaLocations.map((loc) => {
            const bad = loc.readWriteStatus === 'missing' || loc.readWriteStatus === 'permission-denied';
            const ro = loc.readWriteStatus === 'read-only';
            const confLabel = loc.confidence === 'file-verified'
              ? `${loc.matchedFiles} file${loc.matchedFiles === 1 ? '' : 's'} matched`
              : loc.confidence === 'folder-verified'
                ? `${loc.matchedTitles.length} title${loc.matchedTitles.length === 1 ? '' : 's'} matched`
                : loc.confidence === 'docker-mount'
                  ? 'Docker mount match'
                  : loc.confidence === 'exact-path'
                    ? 'Direct path'
                    : 'Unmatched';

            return (
              <div key={loc.id} className={`wizard-verify-row${bad ? ' is-bad' : ro ? ' is-warn' : ''}`}>
                <div className="wizard-verify-row-head">
                  <div className="wizard-verify-row-title">
                    {loc.musePath && !loc.alreadyRootFolder && (
                      <input
                        type="checkbox"
                        checked={selectedRoots[loc.id] !== false}
                        onChange={(e) => setSelectedRoots((cur) => ({ ...cur, [loc.id]: e.target.checked }))}
                        aria-label={`Add ${loc.displayName} as a library folder`}
                        title="Add this folder as a Muse 360 library root"
                      />
                    )}
                    <KindTag kind={loc.kind} />
                    <strong>{loc.displayName}</strong>
                    {loc.isCustomLibrary && !loc.alreadyRootFolder && (
                      <StatusPill tone="info">Custom library</StatusPill>
                    )}
                    {loc.musePath ? <code>{loc.musePath}</code> : <small className="muted">Not matched inside Muse yet</small>}
                  </div>
                  <div className="wizard-verify-badges">
                    <StatusPill tone={loc.confidence === 'unmatched' ? 'bad' : 'ok'}>{confLabel}</StatusPill>
                    <StatusPill tone={loc.readWriteStatus === 'read-write' ? 'ok' : ro ? 'warn' : 'bad'}>
                      {loc.readWriteStatus === 'read-write'
                        ? 'Can read and write'
                        : ro
                          ? 'Read-only'
                          : loc.readWriteStatus === 'permission-denied'
                            ? 'No permission'
                            : 'Missing'}
                    </StatusPill>
                    {loc.hardlinkReady !== null && (
                      <StatusPill tone={loc.hardlinkReady ? 'ok' : 'warn'}>
                        {loc.hardlinkReady ? 'Instant moves' : 'Copies between drives'}
                      </StatusPill>
                    )}
                  </div>
                </div>

                {(loc.mediaServers.length > 0 || loc.arrApps.length > 0 || loc.matchedTitles.length > 0) && (
                  <div className="wizard-verify-links">
                    {loc.mediaServers.map((ms) => (
                      <div key={`${ms.serverId}:${ms.remotePath}`} className="wizard-verify-link-line">
                        <strong>{ms.serverName} ({ms.libraryName}):</strong>
                        <code>{ms.remotePath}</code>
                        {loc.musePath && ms.remotePath !== loc.musePath && (
                          <span>→ <code>{loc.musePath}</code> {ms.mapped ? '(matched)' : '(will be matched)'}</span>
                        )}
                      </div>
                    ))}
                    {loc.arrApps.map((arr) => (
                      <div key={`${arr.stagedId}:${arr.remotePath}`} className="wizard-verify-link-line">
                        <strong>{arr.label}:</strong>
                        <code>{arr.remotePath}</code>
                        {loc.musePath && arr.remotePath !== loc.musePath && (
                          <span>→ <code>{loc.musePath}</code> {arr.mapped ? '(matched)' : '(will be matched)'}</span>
                        )}
                      </div>
                    ))}
                    {loc.matchedTitles.length > 0 && (
                      <div className="wizard-verify-link-line">
                        <span>Matched samples: {loc.matchedTitles.slice(0, 4).join(', ')}</span>
                      </div>
                    )}
                  </div>
                )}

                {!loc.musePath && (
                  <div className="wizard-inline-add">
                    <input
                      className="input-mono"
                      value={manualPaths[loc.id] ?? ''}
                      aria-label={`Muse path for ${loc.displayName}`}
                      onChange={(e) => setManualPaths((cur) => ({ ...cur, [loc.id]: e.target.value }))}
                      placeholder="Enter Muse container path (e.g. /media/cartoons) or mount it in Docker"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {report && report.downloadClients.filter((c) => c.enabled).length > 0 && (
        <div className="wizard-verify-list">
          {report.downloadClients.filter((c) => c.enabled).map((cli) => (
            <div
              key={cli.id}
              className={`wizard-verify-row${cli.readWriteStatus === 'unreadable' || cli.readWriteStatus === 'unreachable' || cli.readWriteStatus === 'overlap' ? ' is-bad' : cli.readWriteStatus === 'read-only' ? ' is-warn' : ''}`}
            >
              <div className="wizard-verify-row-head">
                <div className="wizard-verify-row-title">
                  <strong>{cli.name}</strong>
                  <small className="muted">{cli.implementation}</small>
                  <ClientCategoryTags categories={cli.categories} fallback={cli.category} />
                </div>
                <div className="wizard-verify-badges">
                  <StatusPill tone={cli.readWriteStatus === 'read-write' ? 'ok' : cli.readWriteStatus === 'read-only' ? 'warn' : 'bad'}>
                    {cli.readWriteStatus === 'read-write'
                      ? 'Can read and write'
                      : cli.readWriteStatus === 'overlap'
                        ? 'Overlaps library'
                        : cli.readWriteStatus === 'read-only'
                          ? 'Read-only'
                          : cli.readWriteStatus === 'unreachable'
                            ? 'Unreachable'
                            : 'Path missing'}
                  </StatusPill>
                  {cli.hardlinkReady !== null && (
                    <StatusPill tone={cli.hardlinkReady ? 'ok' : 'warn'}>
                      {cli.hardlinkReady ? 'Instant moves' : 'Copies between drives'}
                    </StatusPill>
                  )}
                </div>
              </div>
              <div className="wizard-verify-links">
                {cli.directories.map((d) => (
                  <div key={`${d.remotePath}:${d.localPath}`} className="wizard-verify-link-line">
                    <strong>Completed:</strong>
                    <code>{d.remotePath}</code>
                    {d.mapped && <span>→ <code>{d.localPath}</code></span>}
                    <StatusPill tone={d.status !== 'readable' || d.insideLibraryRoot ? 'bad' : d.writable === false ? 'warn' : 'ok'}>
                      {d.insideLibraryRoot
                        ? `Overlaps ${d.insideLibraryRoot}`
                        : d.status !== 'readable'
                          ? 'Not found in Muse'
                          : d.writable === false
                            ? 'Read-only'
                            : 'Can read and write'}
                    </StatusPill>
                  </div>
                ))}
                {cli.incompleteDirCheck && (
                  <div className="wizard-verify-link-line">
                    <strong>Temp / Incomplete:</strong>
                    <code>{cli.incompleteDirCheck.remotePath}</code>
                    {cli.incompleteDirCheck.mapped && <span>→ <code>{cli.incompleteDirCheck.localPath}</code></span>}
                    <StatusPill
                      tone={
                        cli.incompleteDirCheck.insideLibraryRoot
                          ? 'bad'
                          : cli.incompleteDirCheck.sameFsAsComplete === false
                            ? 'warn'
                            : 'info'
                      }
                    >
                      {cli.incompleteDirCheck.insideLibraryRoot
                        ? `Overlaps ${cli.incompleteDirCheck.insideLibraryRoot}!`
                        : cli.incompleteDirCheck.sameFsAsComplete === true
                          ? 'Same drive as finished downloads'
                          : cli.incompleteDirCheck.sameFsAsComplete === false
                            ? 'Different drive from complete (copies on finish)'
                            : cli.incompleteDirCheck.visibleInMuse
                              ? (cli.incompleteDirCheck.writable ? 'Can read and write' : 'Read-only')
                              : 'Client-only temp dir'}
                    </StatusPill>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {report && (canApply || report.summary.stagedImportsWaiting > 0) && (
        <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
          {canApply && (
            <button
              type="button"
              className="pill pill-white pill-sm"
              disabled={applying || loading}
              onClick={() => void applyAll(false)}
            >
              {applying ? 'Applying…' : 'Apply verified mappings'}
            </button>
          )}
          {report.summary.stagedImportsWaiting > 0 && (
            <button
              type="button"
              className="pill pill-brand pill-sm"
              disabled={applying || loading}
              onClick={() => void applyAll(true)}
            >
              {applying
                ? 'Applying and starting…'
                : canApply
                  ? `Apply mappings and start ${report.summary.stagedImportsWaiting} staged import${report.summary.stagedImportsWaiting === 1 ? '' : 's'} →`
                  : `Start ${report.summary.stagedImportsWaiting} verified import${report.summary.stagedImportsWaiting === 1 ? '' : 's'} →`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DockerAutoSetupPanel({
  onAutoConfigured,
  onJumpStep,
  onAppsDetected,
}: {
  onAutoConfigured: () => void;
  onJumpStep: (step: StepId, nextPath?: WizardPath) => void;
  onAppsDetected?: (count: number) => void;
}) {
  const [report, setReport] = useState<DockerDiscoveryReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [overrides, setOverrides] = useState<Record<string, { username?: string; password?: string; apiKey?: string; url?: string }>>({});
  const [enqueueImports, setEnqueueImports] = useState(false);
  const [showMounts, setShowMounts] = useState(false);
  const [showFixSnippets, setShowFixSnippets] = useState(true);
  const enqueueTouchedRef = useRef(false);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string>();
  const [runResult, setRunResult] = useState<DockerAutoConfigRes | null>(null);

  const scan = useCallback(async () => {
    setLoading(true);
    setRunError(undefined);
    try {
      const res = await api<DockerDiscoveryReport>('/system/docker-discover');
      setReport(res);
      onAppsDetected?.(res.available ? res.apps.length : 0);
      if (res.available && res.apps.length > 0) {
        setSelected((prev) => {
          const next: Record<string, boolean> = {};
          for (const a of res.apps) {
            if (prev[a.containerId] !== undefined) {
              next[a.containerId] = prev[a.containerId]!;
            } else {
              next[a.containerId] = !a.alreadyConfigured && (a.readyForAutoConfig || a.authStatus === 'needs-password');
            }
          }
          return next;
        });
      }
    } catch {
      setReport(null);
      onAppsDetected?.(0);
    } finally {
      setLoading(false);
    }
  }, [onAppsDetected]);

  useEffect(() => {
    void scan();
  }, [scan]);

  if (loading && !report) return null;
  if (!report) return null;

  // Silent when Docker socket isn't mounted (Desktop, bare-metal, or already hardened post-setup).
  if (!report.available && report.reason === 'not-mounted') return null;

  if (!report.available) {
    return (
      <div className="wizard-block">
        <div className="callout callout-warn">
          <div className="subcard-head">
            <strong>
              {report.reason === 'permission-denied'
                ? 'Muse 360 can see the Docker socket but isn’t allowed to use it'
                : 'Docker auto-setup could not reach Docker Engine'}
            </strong>
            <button type="button" className="pill pill-glass pill-sm" disabled={loading} onClick={() => void scan()}>
              {loading ? 'Checking…' : 'Retry scan'}
            </button>
          </div>
          <small>{report.error}</small>
          {report.hint && <small className="muted">{report.hint}</small>}
          {report.reason === 'permission-denied' && (
            <CopyBox
              label="compose.yaml permission snippet"
              value={`# Find your host docker GID with: stat -c '%g' /var/run/docker.sock\nservices:\n  app:\n    group_add:\n      - "999"   # replace with your host docker GID`}
            />
          )}
        </div>
      </div>
    );
  }

  if (report.apps.length === 0) {
    return (
      <div className="wizard-block">
        <div className="wizard-meta-ok">
          <StatusPill tone="info">Docker connected</StatusPill>
          <small className="muted">
            No other media apps are running in Docker yet. Carry on below, or scan again once they’re started.
          </small>
          <button type="button" className="link-btn" disabled={loading} onClick={() => void scan()}>
            {loading ? 'Scanning…' : 'Rescan Docker'}
          </button>
        </div>
      </div>
    );
  }

  const chosenApps = report.apps.filter((a) => selected[a.containerId]);
  const hasSelectedImport = chosenApps.some((a) => a.category === 'import');
  const chosenMissingMountCount = chosenApps.reduce((n, a) => n + a.missingMounts.length, 0);
  const effectiveEnqueueImports = hasSelectedImport && enqueueImports;

  const updateOverride = (containerId: string, patch: { username?: string; password?: string; apiKey?: string; url?: string }) => {
    setOverrides((cur) => ({ ...cur, [containerId]: { ...(cur[containerId] ?? {}), ...patch } }));
    // Auto-select the container as soon as the user types a credential into it.
    if (patch.password || patch.apiKey) {
      setSelected((cur) => ({ ...cur, [containerId]: true }));
    }
  };

  const runAutoConfig = async () => {
    if (running || chosenApps.length === 0) return;
    setRunning(true);
    setRunError(undefined);
    try {
      const cleanOverrides: Record<string, { username?: string; password?: string; apiKey?: string; url?: string }> = {};
      for (const a of chosenApps) {
        const ov = overrides[a.containerId];
        if (!ov) continue;
        const entry: { username?: string; password?: string; apiKey?: string; url?: string } = {};
        if (ov.url?.trim()) entry.url = ov.url.trim();
        if (ov.username?.trim()) entry.username = ov.username.trim();
        if (ov.password) entry.password = ov.password;
        if (ov.apiKey?.trim()) entry.apiKey = ov.apiKey.trim();
        if (Object.keys(entry).length) cleanOverrides[a.containerId] = entry;
      }
      const res = await api<DockerAutoConfigRes>('/system/docker-autoconfig', {
        method: 'POST',
        json: {
          containerIds: chosenApps.map((a) => a.containerId),
          ...(Object.keys(cleanOverrides).length ? { overrides: cleanOverrides } : {}),
          enqueueImports: effectiveEnqueueImports,
        },
      });
      setRunResult(res);
      onAutoConfigured();
      await scan();
      const parts: string[] = [];
      if (res.summary.configured > 0) parts.push(`${res.summary.configured} connected`);
      if (res.summary.staged > 0) parts.push(`${res.summary.staged} ${effectiveEnqueueImports ? 'queued for import' : 'staged'}`);
      if (res.summary.pathMappingsAdded > 0) parts.push(`${res.summary.pathMappingsAdded} path mapping${res.summary.pathMappingsAdded === 1 ? '' : 's'} added`);
      toast(parts.length ? `Docker auto-setup complete: ${parts.join(' · ')}.` : 'Docker auto-setup finished.');
    } catch (err) {
      setRunError((err as Error).message || 'Auto-configuration failed.');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="wizard-docker-hero">
      <div className="wizard-block-head">
        <div className="wizard-path-text">
          <strong>Set up automatically from Docker</strong>
          <span className="muted">
            Found {report.apps.length} app{report.apps.length === 1 ? '' : 's'} running next to Muse 360. Connect them in one go, or pick a manual route below.
          </span>
        </div>
        <div className="toolbar">
          <button type="button" className="link-btn" onClick={() => setShowMounts((v) => !v)}>
            {showMounts ? 'Hide volume mounts' : 'Show volume mounts'}
          </button>
          <button type="button" className="pill pill-glass pill-sm" disabled={loading || running} onClick={() => void scan()}>
            {loading ? 'Scanning…' : 'Rescan'}
          </button>
        </div>
      </div>

      <p className="muted wizard-block-note">
        Tick the apps to connect. Their API keys stay on the server, and folder paths are matched up for you.
      </p>

      <div className="wizard-docker-list">
        {report.apps.map((app) => {
          const isChecked = Boolean(selected[app.containerId]);
          const ov = overrides[app.containerId] ?? {};
          const needsInput = !app.alreadyConfigured && (app.authStatus === 'needs-password' || app.authStatus === 'needs-api-key');
          const authBadge = app.alreadyConfigured
            ? { tone: 'ok' as const, label: 'Connected' }
            : app.networkStatus === 'separate-network'
              ? { tone: 'bad' as const, label: 'Separate network' }
              : app.missingMounts.length > 0
                ? { tone: 'warn' as const, label: `${app.missingMounts.length} missing mount${app.missingMounts.length === 1 ? '' : 's'}` }
                : app.authStatus === 'key-extracted'
                  ? { tone: 'ok' as const, label: 'Ready · key found' }
                  : app.authStatus === 'no-auth-needed'
                    ? { tone: 'ok' as const, label: 'Ready' }
                    : app.authStatus === 'config-path'
                      ? { tone: 'ok' as const, label: 'Config ready' }
                      : app.authStatus === 'needs-password'
                        ? { tone: 'warn' as const, label: 'Enter password' }
                        : { tone: 'warn' as const, label: app.kind === 'plex' ? 'Sign in on next step' : 'Enter API key' };

          return (
            <div key={app.containerId} className={`wizard-docker-app-row${isChecked ? ' is-selected' : ''}`}>
              <label className="wizard-docker-app-main">
                <input
                  type="checkbox"
                  checked={isChecked}
                  disabled={running}
                  onChange={(e) => setSelected((cur) => ({ ...cur, [app.containerId]: e.target.checked }))}
                />
                <div className="wizard-docker-app-info">
                  <div className="wizard-docker-app-top">
                    <strong>{app.name}</strong>
                    <small className="muted">{DOCKER_CATEGORY_LABEL[app.category]}</small>
                    <span style={{ marginLeft: 'auto' }}>
                      <StatusPill tone={authBadge.tone}>{authBadge.label}</StatusPill>
                    </span>
                  </div>
                  <small className="muted">
                    <code>{app.containerName}</code>
                    {app.url ? <> · <code>{app.url}</code></> : ' · No shared network or published port'}
                  </small>

                  {(showMounts || app.missingMounts.length > 0) && (app.mounts.some((m) => m.musePath) || app.missingMounts.length > 0) && (
                    <div className="wizard-docker-mounts">
                      {showMounts && app.mounts
                        .filter((m) => Boolean(m.musePath))
                        .map((m) => (
                          <span key={`${m.peerPath}->${m.musePath}`} className={`wizard-docker-mount-chip${m.mappingNeeded ? ' is-mapped' : ' is-exact'}`}>
                            <code>{m.peerPath}</code> → <code>{m.musePath}</code>
                            <small>{m.mappingNeeded ? 'Will be matched' : 'Same path'}</small>
                          </span>
                        ))}
                      {app.missingMounts.map((mm) => (
                        <span key={`${mm.hostSource}:${mm.peerPath}`} className="wizard-docker-mount-chip is-missing">
                          Mount missing: <code>{mm.hostSource}</code>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </label>

              {needsInput && (isChecked || app.authStatus === 'needs-password') && (
                <div className="wizard-docker-cred-row">
                  {app.authStatus === 'needs-password' ? (
                    <>
                      <input
                        type="text"
                        value={ov.username ?? app.extractedUsername ?? ''}
                        disabled={running}
                        onChange={(e) => updateOverride(app.containerId, { username: e.target.value })}
                        placeholder="Username (e.g. admin)"
                        aria-label={`${app.name} username`}
                      />
                      <input
                        type="password"
                        value={ov.password ?? ''}
                        disabled={running}
                        onChange={(e) => updateOverride(app.containerId, { password: e.target.value })}
                        placeholder={`Enter ${app.name} password`}
                        aria-label={`${app.name} password`}
                      />
                    </>
                  ) : (
                    <input
                      type="password"
                      value={ov.apiKey ?? ''}
                      disabled={running}
                      onChange={(e) => updateOverride(app.containerId, { apiKey: e.target.value })}
                      placeholder={app.kind === 'plex' ? 'Optional Plex token (or sign in on Media server step)' : `Paste ${app.name} API key`}
                      aria-label={`${app.name} API key`}
                    />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {report.dockerComposeFixes.length > 0 && (
        <div className="wizard-docker-fixes">
          <div className="callout callout-warn">
            <div className="subcard-head">
              <strong>
                {report.dockerComposeFixes.length} Docker volume/network fix{report.dockerComposeFixes.length === 1 ? '' : 'es'} recommended
              </strong>
              <div className="toolbar">
                <button type="button" className="link-btn" onClick={() => setShowFixSnippets((v) => !v)}>
                  {showFixSnippets ? 'Hide details' : 'Show fix'}
                </button>
                <button type="button" className="pill pill-white pill-sm" disabled={loading || running} onClick={() => void scan()}>
                  {loading ? 'Rescanning…' : 'Rescan after restart'}
                </button>
              </div>
            </div>
            <small>
              Apply the change{report.dockerComposeFixes.length === 1 ? '' : 's'} below, recreate Muse 360 (your setup progress stays saved), then click <em>Rescan</em>.
            </small>
            {showFixSnippets && (
              <div className="wizard-docker-fixes" style={{ marginTop: 8 }}>
                {report.dockerComposeFixes.map((fix, idx) => (
                  <div key={`${fix.title}-${idx}`} className="wizard-subpanel" style={{ padding: 12 }}>
                    <strong style={{ fontSize: 13.5 }}>{fix.title}</strong>
                    <small className="muted">{fix.detail}</small>
                    <CopyBox value={fix.composeSnippet} label="Docker Compose fix" />
                    <small className="muted">{fix.unraidHint}</small>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {runError && <p className="form-error" role="alert">{runError}</p>}

      <div className="wizard-docker-actions">
        {hasSelectedImport ? (
          <div className="wizard-docker-toggle-wrap">
            <label className="wizard-docker-toggle">
              <input
                type="checkbox"
                checked={enqueueImports}
                disabled={running}
                onChange={(e) => {
                  enqueueTouchedRef.current = true;
                  setEnqueueImports(e.target.checked);
                }}
              />
              <span>Skip the folder check and start importing straight away</span>
            </label>
            {!enqueueImports && (
              <small className="muted">
                Leave this off to connect everything first and check your folders before anything is imported.
              </small>
            )}
          </div>
        ) : <span />}
        <button
          type="button"
          className="pill pill-brand"
          disabled={running || chosenApps.length === 0}
          onClick={() => void runAutoConfig()}
        >
          {running
            ? 'Auto-configuring…'
            : !enqueueImports && hasSelectedImport
              ? `Connect ${chosenApps.length} app${chosenApps.length === 1 ? '' : 's'} and check folders`
              : chosenMissingMountCount > 0 && hasSelectedImport
                ? `Stage ${chosenApps.length} app${chosenApps.length === 1 ? '' : 's'}`
                : `Connect ${chosenApps.length} app${chosenApps.length === 1 ? '' : 's'}`}
        </button>
      </div>

      {runResult && (
        <div className="wizard-docker-results" role="status">
          <div className="wizard-docker-results-list">
            {runResult.results.map((r) => (
              <div key={r.containerId} className="wizard-docker-result-row">
                <StatusPill
                  tone={
                    r.status === 'configured' || r.status === 'staged' || r.status === 'already-configured'
                      ? 'ok'
                      : r.status === 'needs-credentials'
                        ? 'warn'
                        : 'bad'
                  }
                >
                  {r.status === 'configured'
                    ? 'Connected'
                    : r.status === 'staged'
                      ? 'Staged'
                      : r.status === 'already-configured'
                        ? 'Already set'
                        : r.status === 'needs-credentials'
                          ? 'Needs login'
                          : 'Failed'}
                </StatusPill>
                <strong>{r.name}</strong>
                <small className="muted">{r.detail}</small>
              </div>
            ))}
          </div>
          <CrossAppVerifierCard autoRun onApplied={onAutoConfigured} />
          <div className="toolbar">
            {runResult.results.some((r) => r.category === 'import' && (r.status === 'staged' || r.status === 'already-configured')) && (
              <button type="button" className="pill pill-white pill-sm" onClick={() => onJumpStep('import', 'migrate')}>
                Review imports →
              </button>
            )}
            <button type="button" className="pill pill-glass pill-sm" onClick={() => onJumpStep('downloads')}>
              Review downloads →
            </button>
            <button type="button" className="pill pill-brand pill-sm" onClick={() => onJumpStep('ready')}>
              Go to review →
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function StartStep({
  media,
  path,
  onToggleMedia,
  onPickPath,
  onJumpStep,
  onAutoConfigured,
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
  onJumpStep: (step: StepId, nextPath?: WizardPath) => void;
  onAutoConfigured: () => void;
  detectedImports: DetectedLocalService[];
  detectedServers: DetectedLocalService[];
  detectedClients: DetectedLocalService[];
  detectedIndexers: DetectedLocalService[];
  probing: boolean;
  onReprobe: () => void;
  inContainer: boolean;
  isDesktop: boolean;
}) {
  const [dockerAppCount, setDockerAppCount] = useState(0);
  const totalLocal = detectedImports.length + detectedServers.length + detectedClients.length + detectedIndexers.length;
  const handleDockerApps = useCallback((count: number) => setDockerAppCount(count), []);

  return (
    <section className="wizard-step" aria-labelledby="wiz-start-title">
      <div className="wizard-head">
        <h1 id="wiz-start-title">Set up Muse 360</h1>
        <p className="muted">
          Pick what you collect, then how you want to begin. Every step is optional and saves as you go
          {isDesktop ? ', so you can quit and pick up later.' : inContainer ? ', so you can restart the container and pick up where you left off.' : '.'}
        </p>
      </div>

      <fieldset className="wizard-choices">
        <legend className="wizard-subhead">What do you collect?</legend>
        {MEDIA_OPTIONS.map((m) => {
          const on = media.includes(m.id);
          const last = on && media.length === 1;
          return (
            <label key={m.id} className={`wizard-choice${on ? ' is-on' : ''}`} title={last ? 'Keep at least one' : undefined}>
              <input type="checkbox" checked={on} disabled={last} onChange={() => onToggleMedia(m.id)} />
              <span className="wizard-choice-text">
                <strong>{m.label}</strong>
                <small className="muted">{m.hint}</small>
              </span>
            </label>
          );
        })}
      </fieldset>

      <div className="wizard-block">
        <div className="wizard-block-head">
          <h2 className="wizard-subhead">How do you want to begin?</h2>
          <button type="button" className="link-btn" onClick={onReprobe} disabled={probing}>
            {probing ? 'Scanning…' : totalLocal > 0 ? `${totalLocal} local app${totalLocal === 1 ? '' : 's'} detected · Rescan` : 'Scan this machine'}
          </button>
        </div>

        <div className={`wizard-begin${dockerAppCount > 0 ? ' has-docker' : ''}`}>
          <div className="wizard-docker-slot">
            <DockerAutoSetupPanel onAutoConfigured={onAutoConfigured} onJumpStep={onJumpStep} onAppsDetected={handleDockerApps} />
          </div>

          <div className="wizard-path-list">
            {([
              {
                id: 'fresh' as const,
                title: 'Start with your folders of films, shows and music',
                body: 'Point Muse at the folders and it scans them, matches each title and plays the files itself. Connecting Plex or Jellyfin and setting up downloads come after, and both are optional.',
                found: detectedServers,
              },
              {
                id: 'migrate' as const,
                title: 'Move over from Sonarr, Radarr, Lidarr, Seerr or Tautulli',
                body: 'Brings in libraries, quality profiles, indexers, download clients, requests and watch history. Imports run in the background while you finish setup.',
                found: detectedImports,
              },
            ]).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`wizard-path-row${(opt.id === 'migrate') === (detectedImports.length > 0) ? ' is-suggested' : ''}`}
                onClick={() => onPickPath(opt.id)}
              >
                <span className="wizard-path-text">
                  <strong>{opt.title}</strong>
                  <span className="muted">{opt.body}</span>
                  {opt.found.length > 0 && (
                    <small className="wizard-path-found">Found on this machine: {opt.found.map((f) => f.name).join(', ')}</small>
                  )}
                </span>
                <span className="wizard-path-go" aria-hidden="true">→</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------- Step 2 (Migrator): Multi-Service API Key Collector & Sequential Background Import Queue ----------

function ImportStep({
  media,
  detected,
  servers,
  staged,
  onStagedChange,
  queue,
  onQueueChange,
  onBack,
  onNext,
}: {
  media: WizardMedia[];
  detected: DetectedLocalService[];
  servers: { id: string; kind: string; name: string }[];
  staged: StagedImportService[];
  onStagedChange: (next: StagedImportService[]) => void;
  queue: ImportQueueSnapshot | null;
  onQueueChange: (next: ImportQueueSnapshot) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const [launchingNext, setLaunchingNext] = useState(false);
  const [launchError, setLaunchError] = useState<string>();
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  const hasLiveWork = (queue?.summary.running ?? 0) + (queue?.summary.queued ?? 0) + (queue?.summary.paused ?? 0) > 0;
  const hasAnyQueued = (queue?.items.length ?? 0) > 0;

  const handleContinue = async () => {
    if (launchingNext) return;
    if (staged.length === 0) {
      onNext();
      return;
    }
    const snapshot = staged;
    setLaunchingNext(true);
    setLaunchError(undefined);
    try {
      const shouldStartNow = !(hasLiveWork && queue?.paused);
      const res = await enqueueAllStagedServices(snapshot, shouldStartNow);
      onStagedChange(res.remaining);
      onQueueChange(res.queue);
      toast(
        shouldStartNow
          ? `Queued ${res.added.length} service${res.added.length === 1 ? '' : 's'} — importing one after another in the background.`
          : `Appended ${res.added.length} service${res.added.length === 1 ? '' : 's'} to the paused queue.`,
      );
      if (mountedRef.current) onNext();
    } catch (err) {
      if (mountedRef.current) setLaunchError((err as Error).message);
    } finally {
      if (mountedRef.current) setLaunchingNext(false);
    }
  };

  return (
    <section className="wizard-step" aria-labelledby="wiz-import-title">
      <div className="wizard-head">
        <h1 id="wiz-import-title">Bring over your existing apps</h1>
        <p className="muted">
          Add the address and API key for each app. Each connection is checked first, then the imports run one at a time in the background, so you can carry on with setup while a large library comes across.
        </p>
      </div>

      <ServiceQueueCollector
        detected={detected}
        servers={servers}
        mediaFocus={media}
        liveQueue={queue}
        staged={staged}
        onStagedChange={onStagedChange}
        onEnqueued={onQueueChange}
        busyExternal={launchingNext}
      />

      <ImportQueuePanel
        queue={queue}
        onChanged={onQueueChange}
        showLeaveHint
      />

      {launchError && <p className="form-error" role="alert">{launchError}</p>}

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" disabled={launchingNext} onClick={onBack}>← Back</button>
        <div className="wizard-foot-right">
          <button type="button" className={staged.length > 0 ? 'pill pill-brand' : 'pill pill-white'} disabled={launchingNext} onClick={() => void handleContinue()}>
            {launchingNext
              ? 'Queuing imports…'
              : staged.length > 0
                ? `Start ${staged.length} queued import${staged.length === 1 ? '' : 's'} and continue →`
                : hasLiveWork
                  ? 'Continue while importing →'
                  : hasAnyQueued
                    ? 'Continue →'
                    : 'Skip for now →'}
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
        { signal: ctrl.signal, onOpen: (url) => setPlexAuthUrl(url), checkMethod: 'POST' },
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
      const msg = r.added || r.linked ? `Added ${r.added}, linked ${r.linked} Plex accounts.` : 'All Plex friends and Home members are already added.';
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
    <section className="wizard-step" aria-labelledby="wiz-server-title">
      <div className="wizard-head">
        <h1 id="wiz-server-title">Connect Plex or Jellyfin, if you run one</h1>
        <p className="muted">
          This step is optional. Muse 360 plays your files and keeps what each person has watched on its own. If you also run Plex, Jellyfin or Emby,
          connect it and the two work side by side: watch history and collections stay in step, and titles can open in either.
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
                  {busy === 'import-people' ? 'Importing…' : 'Import Plex friends and Home'}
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
        <button type="button" role="tab" aria-selected={tab === 'plex'} onClick={() => { setTab('plex'); setError(undefined); }}>
          Plex{detected.some((d) => d.kind === 'plex') && <><span aria-hidden="true"> ●</span><span className="sr-only"> (found)</span></>}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'jellyfin'} onClick={() => { setTab('jellyfin'); setError(undefined); }}>
          Jellyfin / Emby{detectedJf && <><span aria-hidden="true"> ●</span><span className="sr-only"> (found)</span></>}
        </button>
        {showMusic && (
          <button type="button" role="tab" aria-selected={tab === 'subsonic'} onClick={() => { setTab('subsonic'); setError(undefined); }}>
            Navidrome{detectedNav && <><span aria-hidden="true"> ●</span><span className="sr-only"> (found)</span></>}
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
                  <p className="muted">Sign in with Plex once and Muse 360 automatically discovers your local and remote server addresses.</p>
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
              <button className="pill pill-white" disabled={busy !== null}>{busy === 'jf' ? 'Testing…' : 'Test and connect'}</button>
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
              <button className="pill pill-white" disabled={busy !== null}>{busy === 'nav' ? 'Testing…' : 'Test and connect'}</button>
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
  onChanged,
  onBack,
  onNext,
}: {
  media: WizardMedia[];
  folders: OnboardingFolder[];
  servers: { id: string; kind: string; name: string }[];
  targets: { id: string; name: string; isDefault: boolean; isMusicDefault?: boolean; kind: string | null }[];
  presets: Preset[];
  inContainer: boolean;
  onChanged: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const desktop = desktopBridge();
  const [subTab, setSubTab] = useState<'folders' | 'quality'>('folders');
  const [folderPath, setFolderPath] = useState('');
  const [folderKind, setFolderKind] = useState<'movie' | 'series' | 'music'>(() => (media.includes('movie') ? 'movie' : media.includes('tv') ? 'series' : 'music'));
  const [folderHint, setFolderHint] = useState<string>();
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserMode, setBrowserMode] = useState<'add' | { remapId: string }>('add');
  const [browseData, setBrowseData] = useState<BrowseResult | null>(null);
  const [showAllDirs, setShowAllDirs] = useState(false);
  const [detectedSubs, setDetectedSubs] = useState<DetectedSubfolder[] | null>(null);
  const [selectedSubs, setSelectedSubs] = useState<Record<string, boolean>>({});
  const [serverFolders, setServerFolders] = useState<{ serverId: string; serverName: string; data: ServerFoldersRes } | null>(null);
  const [remappingId, setRemappingId] = useState<string | null>(null);
  const [remapPath, setRemapPath] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const browseReqRef = useRef(0);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const scans = useScans();
  const scanOf = (id: string) => scans?.folders.find((f) => f.rootId === id);

  const remapRootFolder = async (folderId: string, targetPath: string) => {
    if (!targetPath.trim()) return;
    setBusy(`remap:${folderId}`);
    setError(undefined);
    try {
      const res = await api<{ path: string; worksUpdated: number; filesUpdated: number; merged: boolean }>(
        `/root-folders/${folderId}/remap`,
        { json: { path: targetPath.trim() } },
      );
      toast(
        res.merged
          ? `Merged into ${res.path} (${res.worksUpdated} titles, ${res.filesUpdated} files updated).`
          : `Remapped to ${res.path} (${res.worksUpdated} titles, ${res.filesUpdated} files updated).`,
      );
      setRemappingId(null);
      setRemapPath('');
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const removeRootFolder = async (folderId: string, pathLabel: string) => {
    setBusy(`del:${folderId}`);
    setError(undefined);
    try {
      await api(`/root-folders/${folderId}`, { method: 'DELETE' });
      toast(`Removed ${pathLabel}.`);
      if (remappingId === folderId) setRemappingId(null);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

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

  const loadBrowse = async (target?: string, mode: 'add' | { remapId: string } = browserMode) => {
    const reqId = ++browseReqRef.current;
    setBrowserMode(mode);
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
      if (target) {
        const fallback = await api<BrowseResult>('/library-import/browse').catch(() => null);
        if (browseReqRef.current !== reqId) return;
        if (fallback) {
          setBrowseData(fallback);
          setShowAllDirs(false);
          setBrowserOpen(true);
          return;
        }
      }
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

  /** True when the folder was added; false leaves the reason on screen. */
  const addRootFolder = async (p: string, k: 'movie' | 'series' | 'music') => {
    setBusy(`add:${p}`);
    setError(undefined);
    try {
      await api('/root-folders', { json: { path: p.trim(), kind: k } });
      toast(`Added ${p}. Scanning it now.`);
      setFolderPath('');
      setFolderHint(undefined);
      onChanged();
      announce('activity');
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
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
  const badFolderCount = folders.filter((f) => f.readable === false).length;
  const activeQualityLabel = [
    showVideo ? (defaultVideoTarget?.name ?? '1080p Balanced') : null,
    showMusic ? (defaultMusicTarget?.name ?? 'Lossless Music') : null,
  ].filter(Boolean).join(' · ');

  return (
    <section className="wizard-step" aria-labelledby="wiz-lib-title">
      <div className="wizard-head">
        <h1 id="wiz-lib-title">Add your folders</h1>
        <p className="muted">
          Point Muse 360 at the folders your films, shows and music are in. It scans each one, matches the titles, fetches artwork and plays the files.
          Nothing in the folders is moved or changed.
        </p>
      </div>

      <div className="wizard-seg-tabs" role="tablist" aria-label="Library configuration">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'folders'}
          className={`wizard-seg-tab${subTab === 'folders' ? ' is-active' : ''}`}
          onClick={() => setSubTab('folders')}
        >
          <span>Media folders</span>
          <span className={`wizard-seg-badge${badFolderCount > 0 ? ' is-bad' : folders.length > 0 ? ' is-ok' : ''}`}>
            {badFolderCount > 0 ? `${badFolderCount} need remap` : folders.length > 0 ? `${folders.length} ready` : 'Add'}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'quality'}
          className={`wizard-seg-tab${subTab === 'quality' ? ' is-active' : ''}`}
          onClick={() => setSubTab('quality')}
        >
          <span>Quality for downloads</span>
          <span className="wizard-seg-badge is-ok">{activeQualityLabel || 'Default'}</span>
        </button>
      </div>

      {/* Part A: Library Folders */}
      {subTab === 'folders' && (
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
            <button type="button" className="pill pill-glass pill-sm" disabled={busy === 'browse'} onClick={() => void loadBrowse(folderPath || undefined, 'add')}>
              {browserOpen ? 'Refresh browser' : 'Browse folders'}
            </button>
          </div>
        </div>

        {folders.length === 0 && (
          <p className="wizard-empty">
            No folders yet. Add the folders where your films, shows and music already live, or where you want new ones to go. Type a path below or browse for it.
          </p>
        )}

        {folders.length > 0 && (
          <div className="wizard-folder-list">
            {folders.map((f) => {
              const bad = f.readable === false;
              const isRemapping = remappingId === f.id;
              return (
                <div key={f.id} className={`wizard-folder-row${bad ? ' is-bad' : ''}`}>
                  <div className="wizard-folder-main">
                    <KindTag kind={f.kind} />
                    <code>{f.path}</code>
                    <StatusPill tone={bad ? 'bad' : 'ok'}>
                      {bad ? (f.status === 'permission-denied' ? 'Permission denied' : 'Not found in Muse') : 'Reachable'}
                    </StatusPill>
                    {scanOf(f.id)
                      ? <small className="muted"><span className="sr-only" role="status">Scanning.</span> {scanText(scanOf(f.id)!)}</small>
                      : <small className="muted">{f.works} {f.works === 1 ? 'title' : 'titles'}</small>}
                  </div>
                  <div className="toolbar">
                    {bad && f.suggestedPath && !isRemapping && (
                      <button
                        type="button"
                        className="pill pill-brand pill-sm"
                        disabled={busy !== null}
                        onClick={() => void remapRootFolder(f.id, f.suggestedPath!)}
                      >
                        {busy === `remap:${f.id}` ? 'Remapping…' : `Use ${f.suggestedPath}`}
                      </button>
                    )}
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={busy !== null}
                      onClick={() => {
                        if (isRemapping) {
                          setRemappingId(null);
                        } else {
                          setRemappingId(f.id);
                          setRemapPath(f.suggestedPath ?? '');
                        }
                      }}
                    >
                      {isRemapping ? 'Cancel' : 'Remap path'}
                    </button>
                    <button
                      type="button"
                      className="link-btn"
                      disabled={busy !== null}
                      onClick={() => void removeRootFolder(f.id, f.path)}
                    >
                      {busy === `del:${f.id}` ? 'Removing…' : 'Remove'}
                    </button>
                  </div>
                  {bad && !isRemapping && (
                    <small className="muted" style={{ gridColumn: '1 / -1' }}>
                      {f.suggestedPath
                        ? `Radarr/Sonarr uses ${f.path}, while Muse 360 sees ${f.suggestedPath}. Click “Use ${f.suggestedPath}” to rewrite imported paths cleanly, or align your Docker volume mount.`
                        : `Muse 360 cannot see ${f.path}${inContainer ? ' inside this container' : ''}. Remap it to a folder Muse can see, or mount it in Docker and restart (your progress is saved).`}
                    </small>
                  )}
                  {isRemapping && (
                    <form
                      className="wizard-inline-add"
                      style={{ gridColumn: '1 / -1', marginTop: 4 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void remapRootFolder(f.id, remapPath);
                      }}
                    >
                      <input
                        className="input-mono"
                        value={remapPath}
                        onChange={(e) => setRemapPath(e.target.value)}
                        placeholder={f.suggestedPath ?? (inContainer ? '/media/movies' : '/path/to/movies')}
                        aria-label={`New Muse path for ${f.path}`}
                      />
                      <button
                        type="button"
                        className="pill pill-glass pill-sm"
                        disabled={busy === 'browse'}
                        onClick={() => void loadBrowse(remapPath || f.suggestedPath || undefined, { remapId: f.id })}
                      >
                        Browse…
                      </button>
                      <button className="pill pill-brand pill-sm" disabled={!remapPath.trim() || busy !== null}>
                        {busy === `remap:${f.id}` ? 'Remapping…' : 'Save and remap'}
                      </button>
                    </form>
                  )}
                </div>
              );
            })}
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

        {serverPathSuggestions.length > 0 && (
          <div className="wizard-subpanel">
            <div className="subcard-head">
              <strong>Folders found on {serverFolders?.serverName}</strong>
              <small className="muted">
                {inContainer
                  ? 'Click one to prefill below (if Muse uses a different Docker mount like /media, use Browse folders instead)'
                  : 'Click one to prefill below, confirm its media type, and add'}
              </small>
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
                    {browserMode === 'add' && (
                      <button
                        type="button"
                        className="pill pill-glass pill-sm"
                        disabled={busy === 'detect'}
                        onClick={() => { setFolderPath(browseData.path); void detectUnder(browseData.path); closeBrowser(); }}
                      >
                        Auto-detect subfolders
                      </button>
                    )}
                    <button
                      type="button"
                      className="pill pill-brand pill-sm"
                      onClick={() => {
                        if (browserMode !== 'add') {
                          setRemappingId(browserMode.remapId);
                          setRemapPath(browseData.path);
                        } else {
                          setFolderPath(browseData.path);
                          setFolderHint(undefined);
                        }
                        closeBrowser();
                      }}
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

      </div>
      )}

      {/* Part B: Quality Targets */}
      {subTab === 'quality' && (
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
      )}

      <footer className="wizard-foot">
        <button type="button" className="pill pill-glass" onClick={() => (subTab === 'quality' ? setSubTab('folders') : onBack())}>← Back</button>
        <div className="wizard-foot-right">
          <button
            type="button"
            className="pill pill-white"
            disabled={busy !== null}
            onClick={async () => {
              // A path typed but not added yet is added now, so pressing on never drops it.
              if (subTab === 'folders' && folderPath.trim() && !(await addRootFolder(folderPath, folderKind))) return;
              onNext();
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          >
            {folders.length > 0 || folderPath.trim() ? 'Continue →' : 'Skip for now →'}
          </button>
        </div>
      </footer>
    </section>
  );
}

// ---------- Step 4: Automation (Indexers, Download Clients & Multi-Category Setup, Path & Hardlink Audit) ----------

type CategoryFormState = {
  movie: string;
  series: string;
  music: string;
  fallback: string;
};

function ClientCategoryTags({ categories, fallback }: { categories?: ClientCategories; fallback?: string | null }) {
  const tags: { label: string; value: string }[] = [];
  if (categories?.movie) tags.push({ label: 'Movies', value: categories.movie });
  if (categories?.series) tags.push({ label: 'TV', value: categories.series });
  if (categories?.music) tags.push({ label: 'Music', value: categories.music });
  const allThree = Boolean(categories?.movie && categories?.series && categories?.music);
  if (fallback && !allThree) tags.push({ label: tags.length ? 'Default' : 'Category', value: fallback });
  if (!tags.length) return null;
  return (
    <span className="wizard-cat-tags">
      {tags.map((t) => (
        <span key={`${t.label}:${t.value}`} className="wizard-cat-tag">
          <span>{t.label}:</span>
          <code>{t.value}</code>
        </span>
      ))}
    </span>
  );
}

function ClientCategoryFields({
  values,
  onChange,
  availableCategories,
  detecting,
  canDetect,
  onDetect,
  showMusic,
  musicOnly,
  datalistId,
}: {
  values: CategoryFormState;
  onChange: (next: CategoryFormState) => void;
  availableCategories: string[];
  detecting: boolean;
  canDetect: boolean;
  onDetect: () => void;
  showMusic: boolean;
  musicOnly?: boolean;
  datalistId: string;
}) {
  const [focusedSlot, setFocusedSlot] = useState<keyof CategoryFormState>(musicOnly ? 'music' : 'movie');
  const usedLower = new Set(
    [values.movie, values.series, values.music, values.fallback]
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean),
  );

  const assignChip = (cat: string) => {
    const slot = focusedSlot;
    onChange({ ...values, [slot]: cat });
  };

  return (
    <div className="wizard-cat-box">
      <div className="wizard-cat-head">
        <div className="wizard-cat-head-title">
          <strong>Categories by media type</strong>
          <small className="muted">Route Movies, TV shows, and Music to separate categories in your client.</small>
        </div>
        <button
          type="button"
          className="pill pill-glass pill-sm"
          disabled={detecting || !canDetect}
          onClick={onDetect}
          title={canDetect ? 'Query your download client API to list its real categories and auto-fill' : 'Enter the client address first'}
        >
          {detecting ? 'Detecting…' : availableCategories.length ? 'Refresh categories' : 'Detect from client'}
        </button>
      </div>

      {availableCategories.length > 0 && (
        <datalist id={datalistId}>
          {availableCategories.map((c) => <option key={c} value={c} />)}
        </datalist>
      )}

      <div className="wizard-cat-grid">
        {!musicOnly && (
          <label className="field">
            <span className="field-label">Movies</span>
            <input
              list={availableCategories.length ? datalistId : undefined}
              value={values.movie}
              onFocus={() => setFocusedSlot('movie')}
              onChange={(e) => onChange({ ...values, movie: e.target.value })}
              placeholder="e.g. movies or radarr"
            />
          </label>
        )}
        {!musicOnly && (
          <label className="field">
            <span className="field-label">TV shows</span>
            <input
              list={availableCategories.length ? datalistId : undefined}
              value={values.series}
              onFocus={() => setFocusedSlot('series')}
              onChange={(e) => onChange({ ...values, series: e.target.value })}
              placeholder="e.g. tv or sonarr"
            />
          </label>
        )}
        {(showMusic || musicOnly || values.music) && (
          <label className="field">
            <span className="field-label">Music</span>
            <input
              list={availableCategories.length ? datalistId : undefined}
              value={values.music}
              onFocus={() => setFocusedSlot('music')}
              onChange={(e) => onChange({ ...values, music: e.target.value })}
              placeholder="e.g. music or lidarr"
            />
          </label>
        )}
        <label className="field">
          <span className="field-label">Default fallback</span>
          <input
            list={availableCategories.length ? datalistId : undefined}
            value={values.fallback}
            onFocus={() => setFocusedSlot('fallback')}
            onChange={(e) => onChange({ ...values, fallback: e.target.value })}
            placeholder="Optional (used if blank above)"
          />
        </label>
      </div>

      {availableCategories.length > 0 && (
        <div className="wizard-cat-avail">
          <small className="muted">
            In client (click to fill {focusedSlot === 'movie' ? 'Movies' : focusedSlot === 'series' ? 'TV shows' : focusedSlot === 'music' ? 'Music' : 'Default'}):
          </small>
          {availableCategories.slice(0, 14).map((cat) => {
            const isUsed = usedLower.has(cat.toLowerCase());
            return (
              <button
                key={cat}
                type="button"
                className={`wizard-cat-chip${isUsed ? ' is-used' : ''}`}
                onClick={() => assignChip(cat)}
              >
                {isUsed ? '✓ ' : '+ '}{cat}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function buildCategoryPayload(cats: CategoryFormState): { categories: ClientCategories; fallbackCategory: string } {
  const categories: ClientCategories = {};
  if (cats.movie.trim()) categories.movie = cats.movie.trim();
  if (cats.series.trim()) categories.series = cats.series.trim();
  if (cats.music.trim()) categories.music = cats.music.trim();
  const hasPerMedia = Object.keys(categories).length > 0;
  const fallbackCategory = cats.fallback.trim() || (hasPerMedia ? '' : 'muse');
  return { categories, fallbackCategory };
}

function DownloadsStep({
  media,
  indexers,
  clients,
  folderCount,
  detectedIndexers,
  detectedClients,
  inContainer,
  onPathIssues,
  onChanged,
  onBack,
  onNext,
}: {
  media: WizardMedia[];
  indexers: { id: string; name: string; implementation: string; enabled: boolean }[];
  clients: OnboardingClient[];
  folderCount: number;
  detectedIndexers: DetectedLocalService[];
  detectedClients: DetectedLocalService[];
  inContainer: boolean;
  onPathIssues: (count: number) => void;
  onChanged: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const showMusic = media.includes('music');
  const [dlTab, setDlTab] = useState<'indexers' | 'clients' | 'audit'>(() => {
    if (clients.some((c) => !c.enabled)) return 'clients';
    if (indexers.length > 0 && clients.length === 0) return 'clients';
    return 'indexers';
  });

  const [idxMode, setIdxMode] = useState<'prowlarr' | 'jackett' | 'manual' | null>(() => (
    detectedIndexers.some((d) => d.kind === 'prowlarr') ? 'prowlarr' : detectedIndexers.some((d) => d.kind === 'jackett') ? 'jackett' : indexers.length === 0 ? 'prowlarr' : null
  ));
  const [prowUrl, setProwUrl] = useState(() => detectedIndexers.find((d) => d.kind === 'prowlarr')?.url ?? '');
  const [prowKey, setProwKey] = useState('');
  const [jackUrl, setJackUrl] = useState(() => detectedIndexers.find((d) => d.kind === 'jackett')?.url ?? '');
  const [jackKey, setJackKey] = useState('');
  const prowUrlTouchedRef = useRef(false);

  const [manImpl, setManImpl] = useState('newznab');
  const [manName, setManName] = useState('');
  const [manUrl, setManUrl] = useState('');
  const [manKey, setManKey] = useState('');

  const visibleClients = DOWNLOAD_CLIENTS.filter((c) => !c.musicOnly || showMusic);
  const [clientImpl, setClientImpl] = useState<string | null>(() => (clients.length === 0 ? (detectedClients[0]?.kind ?? null) : null));
  const activeClient = visibleClients.find((c) => c.id === clientImpl) ?? null;
  const detectedClientMatch = detectedClients.find((d) => d.kind === clientImpl);

  // Inline credential & multi-category drawer for existing (or *arr-imported paused/masked) download clients
  const [editingClient, setEditingClient] = useState<OnboardingClient | null>(null);
  const [editUrl, setEditUrl] = useState('');
  const [editUser, setEditUser] = useState('');
  const [editPass, setEditPass] = useState('');
  const [editKey, setEditKey] = useState('');
  const [editCats, setEditCats] = useState<CategoryFormState>({ movie: '', series: '', music: '', fallback: '' });
  const [editAvailCats, setEditAvailCats] = useState<string[]>([]);

  const [cliName, setCliName] = useState('');
  const [cliUrl, setCliUrl] = useState('');
  const [cliUser, setCliUser] = useState('');
  const [cliPass, setCliPass] = useState('');
  const [cliKey, setCliKey] = useState('');
  const [cliCats, setCliCats] = useState<CategoryFormState>({ movie: '', series: '', music: '', fallback: '' });
  const [cliAvailCats, setCliAvailCats] = useState<string[]>([]);
  const cliUrlTouchedRef = useRef(false);

  const [audit, setAudit] = useState<StorageAuditReport | null>(null);
  const [stackReport, setStackReport] = useState<StackVerificationReport | null>(null);
  const [selectedStackRoots, setSelectedStackRoots] = useState<Record<string, boolean>>({});
  const [manualMediaPaths, setManualMediaPaths] = useState<Record<string, string>>({});
  const [auditError, setAuditError] = useState<string>();
  const [auditLoading, setAuditLoading] = useState(false);
  const auditReqRef = useRef(0);

  const [mapClientId, setMapClientId] = useState<string>('');
  const [mapRemote, setMapRemote] = useState('');
  const [mapLocal, setMapLocal] = useState('');
  const [mappingError, setMappingError] = useState<{ message: string; swapped?: boolean; caseMatch?: string } | null>(null);
  const [mapBrowseOpen, setMapBrowseOpen] = useState(false);
  const [mapBrowseData, setMapBrowseData] = useState<BrowseResult | null>(null);
  const [showManualMapForm, setShowManualMapForm] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const mapRemoteInputRef = useRef<HTMLInputElement>(null);

  // Prefill Prowlarr URL if local detection completes after mount.
  useEffect(() => {
    const detProw = detectedIndexers.find((d) => d.kind === 'prowlarr');
    if (detProw && !prowUrlTouchedRef.current && !prowUrl) {
      setProwUrl(detProw.url);
    }
  }, [detectedIndexers, prowUrl]);

  const detectedClientsRef = useRef(detectedClients);
  detectedClientsRef.current = detectedClients;

  // Reset the new-client form only when the owner picks a different download client implementation.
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
    setCliCats({ movie: '', series: '', music: '', fallback: '' });
    setCliAvailCats([]);
    setError(undefined);
  }, [clientImpl]);

  // If loopback discovery resolves after the owner already selected a client, fill only an untouched URL.
  useEffect(() => {
    if (clientImpl && detectedClientMatch?.url && !cliUrlTouchedRef.current) {
      setCliUrl(detectedClientMatch.url);
    }
  }, [clientImpl, detectedClientMatch?.url]);

  const clientsKey = clients
    .map((c) => `${c.id}:${c.enabled ? 1 : 0}:${c.category ?? ''}:${c.categories?.movie ?? ''}:${c.categories?.series ?? ''}:${c.categories?.music ?? ''}`)
    .join(',');

  const refreshAudit = useCallback(async () => {
    if (!folderCount && !clients.length) {
      auditReqRef.current += 1;
      setAudit(null);
      setStackReport(null);
      setAuditError(undefined);
      setAuditLoading(false);
      return;
    }
    const reqId = ++auditReqRef.current;
    setAuditError(undefined);
    setAuditLoading(true);
    try {
      const [auditRes, stackRes] = await Promise.all([
        api<StorageAuditReport>('/system/storage-audit'),
        api<StackVerificationReport>('/system/verify-stack', { method: 'POST' }).catch(() => null),
      ]);
      if (auditReqRef.current !== reqId) return;
      setAudit(auditRes);
      if (stackRes) {
        setStackReport(stackRes);
        setSelectedStackRoots((prev) => {
          const next = { ...prev };
          for (const loc of stackRes.mediaLocations) {
            if (loc.musePath && !loc.alreadyRootFolder && next[loc.id] === undefined) {
              next[loc.id] = true;
            }
          }
          return next;
        });
      }
    } catch (err) {
      if (auditReqRef.current !== reqId) return;
      setAuditError((err as Error).message || 'Could not audit download clients and storage paths.');
    } finally {
      if (auditReqRef.current === reqId) setAuditLoading(false);
    }
  }, [folderCount, clientsKey]);

  useEffect(() => {
    void refreshAudit();
  }, [refreshAudit]);

  const openEditClient = (c: OnboardingClient) => {
    setClientImpl(null);
    setEditingClient(c);
    setEditUrl(c.url ?? '');
    setEditUser('');
    setEditPass('');
    setEditKey('');
    const auditClient = audit?.clients.find((ac) => ac.id === c.id);
    const cats = c.categories ?? auditClient?.categories ?? {};
    setEditCats({
      movie: cats.movie ?? '',
      series: cats.series ?? '',
      music: cats.music ?? '',
      fallback: c.category ?? '',
    });
    setEditAvailCats(auditClient?.availableCategories ?? []);
    setError(undefined);
  };

  const detectCategoriesForEdit = async () => {
    if (!editingClient) return;
    setBusy('detect-edit-cats');
    setError(undefined);
    try {
      const settings: Record<string, string> = {};
      if (editUrl.trim()) settings.url = editUrl.trim();
      if (editUser.trim()) settings.username = editUser.trim();
      if (editPass) settings.password = editPass;
      if (editKey.trim()) settings.apiKey = editKey.trim();
      const res = await api<ClientInspectRes>('/download-clients/inspect', {
        json: { id: editingClient.id, implementation: editingClient.implementation, settings },
      });
      setEditAvailCats(res.categories ?? []);
      if (res.suggested && Object.keys(res.suggested).length > 0) {
        setEditCats((cur) => ({
          movie: cur.movie || res.suggested.movie || '',
          series: cur.series || res.suggested.series || '',
          music: cur.music || res.suggested.music || '',
          fallback: cur.fallback === 'muse' && (res.suggested.movie || res.suggested.series || res.suggested.music) ? '' : cur.fallback,
        }));
      }
      toast(
        res.categories.length
          ? `Found ${res.categories.length} categor${res.categories.length === 1 ? 'y' : 'ies'} in ${editingClient.name}.`
          : `Connected to ${editingClient.name} (no custom categories defined yet).`,
      );
    } catch (err) {
      setError((err as Error).message || `Could not fetch categories from ${editingClient.name}.`);
    } finally {
      setBusy(null);
    }
  };

  const detectCategoriesForNew = async () => {
    if (!activeClient || !cliUrl.trim()) return;
    setBusy('detect-new-cats');
    setError(undefined);
    try {
      const settings: Record<string, string> = { url: cliUrl.trim() };
      if (cliUser.trim()) settings.username = cliUser.trim();
      if (cliPass) settings.password = cliPass;
      if (cliKey.trim()) settings.apiKey = cliKey.trim();
      const res = await api<ClientInspectRes>('/download-clients/inspect', {
        json: { implementation: activeClient.id, settings },
      });
      setCliAvailCats(res.categories ?? []);
      if (res.suggested && Object.keys(res.suggested).length > 0) {
        setCliCats((cur) => ({
          movie: cur.movie || res.suggested.movie || '',
          series: cur.series || res.suggested.series || '',
          music: cur.music || res.suggested.music || '',
          fallback: cur.fallback,
        }));
      }
      toast(
        res.categories.length
          ? `Found ${res.categories.length} categor${res.categories.length === 1 ? 'y' : 'ies'} in ${activeClient.name}.`
          : `Connected to ${activeClient.name} (no custom categories defined yet).`,
      );
    } catch (err) {
      setError((err as Error).message || `Could not fetch categories from ${activeClient.name}.`);
    } finally {
      setBusy(null);
    }
  };

  const saveEditClient = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingClient) return;
    setBusy(`edit-client:${editingClient.id}`);
    setError(undefined);
    try {
      const settings: Record<string, string> = {};
      if (editUrl.trim()) settings.url = editUrl.trim();
      if (editUser.trim()) settings.username = editUser.trim();
      if (editPass) settings.password = editPass;
      if (editKey.trim()) settings.apiKey = editKey.trim();
      const { categories, fallbackCategory } = buildCategoryPayload(editCats);
      await api(`/download-clients/${editingClient.id}`, {
        method: 'PATCH',
        json: {
          enabled: true,
          category: fallbackCategory,
          options: { categories },
          ...(Object.keys(settings).length ? { settings } : {}),
        },
      });
      toast(`Saved and checked ${editingClient.name}.`);
      setEditingClient(null);
      onChanged();
      void refreshAudit();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const importProwlarr = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('prowlarr');
    setError(undefined);
    try {
      const r = await api<{ added: number; total: number }>('/indexers/prowlarr', { json: { url: prowUrl.trim(), apiKey: prowKey.trim() } });
      toast(`Connected Prowlarr and synced ${r.total} indexer${r.total === 1 ? '' : 's'}.`);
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
      toast(`Connected Jackett and synced ${r.total} tracker${r.total === 1 ? '' : 's'}.`);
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
      const { categories, fallbackCategory } = buildCategoryPayload(cliCats);
      const hasPerMedia = Object.keys(categories).length > 0;
      const res = await api<{ version?: string; warnings?: { title: string }[] }>('/download-clients', {
        json: {
          name: cliName.trim(),
          implementation: activeClient.id,
          category: fallbackCategory,
          ...(hasPerMedia ? { options: { categories } } : {}),
          settings,
        },
      });
      toast(
        res.warnings?.length
          ? `Connected ${cliName} — check ${res.warnings.length} item${res.warnings.length === 1 ? '' : 's'} in Folder check.`
          : `Connected ${cliName}. Checking folders…`,
      );
      setClientImpl(null);
      onChanged();
      void refreshAudit();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const loadMapBrowser = async (target?: string) => {
    setBusy('map-browse');
    setMappingError(null);
    try {
      const qs = target ? `?path=${encodeURIComponent(target)}` : '';
      const res = await api<BrowseResult>(`/library-import/browse${qs}`);
      setMapBrowseData(res);
      setMapBrowseOpen(true);
    } catch {
      const fallback = await api<BrowseResult>('/library-import/browse').catch(() => null);
      if (fallback) {
        setMapBrowseData(fallback);
        setMapBrowseOpen(true);
      }
    } finally {
      setBusy(null);
    }
  };

  const savePathMapping = async (clientId: string | null, remote: string, local: string) => {
    setBusy('mapping');
    setMappingError(null);
    try {
      await api('/path-mappings', { json: { clientId, remote: remote.trim(), local: local.trim() } });
      toast(`Saved path mapping (${remote.trim()} → ${local.trim()}).`);
      setMapRemote('');
      setMapLocal('');
      setMapClientId('');
      setMapBrowseOpen(false);
      setShowManualMapForm(false);
      await refreshAudit();
    } catch (err) {
      const apiErr = err instanceof ApiError ? err : null;
      const body = (apiErr?.body ?? null) as { swapped?: boolean; probe?: { caseMatch?: string } } | null;
      setMappingError({
        message: (err as Error).message || 'Could not save path mapping.',
        swapped: Boolean(body?.swapped),
        caseMatch: body?.probe?.caseMatch,
      });
    } finally {
      setBusy(null);
    }
  };

  const addPathMapping = async (e: FormEvent) => {
    e.preventDefault();
    if (!mapRemote.trim() || !mapLocal.trim()) return;
    await savePathMapping(mapClientId || null, mapRemote, mapLocal);
  };

  const removePathMapping = async (id: string) => {
    setBusy(`mapping:${id}`);
    setMappingError(null);
    try {
      await api(`/path-mappings/${id}`, { method: 'DELETE' });
      toast('Removed path mapping.');
      await refreshAudit();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const applyVerifiedMediaMappings = async (startStagedImports: boolean) => {
    if (!stackReport || busy !== null) return;
    setBusy('apply-stack');
    try {
      const addRootFolders: { path: string; kind: 'movie' | 'series' | 'music' }[] = [];
      const mediaServerMappings: { serverId: string; from: string; to: string }[] = [];
      const arrRootFolderMaps: { stagedId: string; remotePath: string; musePath: string }[] = [];
      const downloadPathMappings: { clientId: string | null; remote: string; local: string }[] = [];

      for (const loc of stackReport.mediaLocations) {
        const effectiveMuse = (manualMediaPaths[loc.id]?.trim() || loc.musePath || '').trim();
        if (!effectiveMuse) continue;
        if (!loc.alreadyRootFolder && selectedStackRoots[loc.id] !== false) {
          addRootFolders.push({ path: effectiveMuse, kind: loc.kind });
        }
        for (const ms of loc.mediaServers) {
          if (effectiveMuse !== ms.remotePath && !ms.mapped) {
            mediaServerMappings.push({ serverId: ms.serverId, from: effectiveMuse, to: ms.remotePath });
          }
        }
        for (const arr of loc.arrApps) {
          if (effectiveMuse !== arr.remotePath && !arr.mapped) {
            arrRootFolderMaps.push({ stagedId: arr.stagedId, remotePath: arr.remotePath, musePath: effectiveMuse });
          }
        }
      }
      for (const cli of stackReport.downloadClients) {
        for (const d of cli.directories) {
          if (d.status !== 'readable' && d.suggestedMapping) {
            downloadPathMappings.push({ clientId: cli.id, remote: d.suggestedMapping.remote, local: d.suggestedMapping.local });
          }
        }
      }
      const res = await api<{
        rootsAdded: number;
        serverMappingsSaved: number;
        arrMapsUpdated: number;
        downloadMappingsSaved: number;
        stagedImportsStarted: number;
      }>('/system/verify-stack/apply', {
        json: { addRootFolders, mediaServerMappings, arrRootFolderMaps, downloadPathMappings, startStagedImports },
      });
      const parts: string[] = [];
      if (res.rootsAdded > 0) parts.push(`${res.rootsAdded} library folder${res.rootsAdded === 1 ? '' : 's'} added`);
      if (res.serverMappingsSaved > 0) parts.push(`${res.serverMappingsSaved} media server mapping${res.serverMappingsSaved === 1 ? '' : 's'}`);
      if (res.arrMapsUpdated > 0) parts.push(`${res.arrMapsUpdated} Sonarr/Radarr folder match${res.arrMapsUpdated === 1 ? '' : 'es'}`);
      if (res.downloadMappingsSaved > 0) parts.push(`${res.downloadMappingsSaved} download mapping${res.downloadMappingsSaved === 1 ? '' : 's'}`);
      if (res.stagedImportsStarted > 0) parts.push(`${res.stagedImportsStarted} import${res.stagedImportsStarted === 1 ? '' : 's'} started`);
      toast(parts.length ? `Applied verified paths: ${parts.join(' · ')}.` : 'All verified mappings are already applied.');
      onChanged();
      await refreshAudit();
    } catch (err) {
      toast((err as Error).message || 'Could not apply verified mappings.');
    } finally {
      setBusy(null);
    }
  };

  const editClientMeta = editingClient
    ? DOWNLOAD_CLIENTS.find((c) => c.id === editingClient.implementation.toLowerCase()) ?? { id: editingClient.implementation, name: editingClient.name, auth: 'user' as const, placeholder: 'http://127.0.0.1:8080' }
    : null;

  const requiredFixes = audit?.requiredFixes ?? [];
  const optionalOptimizations = audit?.optionalOptimizations ?? [];
  const unmatchedMediaLocs = (stackReport?.mediaLocations ?? []).filter((l) => !l.musePath || !l.readable);
  const readOnlyMediaLocs = (stackReport?.mediaLocations ?? []).filter((l) => l.readWriteStatus === 'read-only' || l.readWriteStatus === 'permission-denied');
  const pendingMediaApply = Boolean(
    stackReport && (
      stackReport.mediaLocations.some((loc) => {
        const eff = (manualMediaPaths[loc.id]?.trim() || loc.musePath || '').trim();
        if (!eff) return false;
        return (!loc.alreadyRootFolder && selectedStackRoots[loc.id] !== false)
          || loc.mediaServers.some((ms) => eff !== ms.remotePath && !ms.mapped)
          || loc.arrApps.some((a) => eff !== a.remotePath && !a.mapped);
      })
    ),
  );
  const totalRequiredCount = requiredFixes.length + unmatchedMediaLocs.length + readOnlyMediaLocs.length;
  const hasBlockingErrors = requiredFixes.some((f) => f.severity === 'error') || unmatchedMediaLocs.length > 0 || readOnlyMediaLocs.length > 0;
  const pausedClientsCount = clients.filter((c) => !c.enabled).length;
  useEffect(() => {
    if (audit) onPathIssues(totalRequiredCount);
  }, [audit, totalRequiredCount, onPathIssues]);
  const auditBadgeText = auditLoading && !audit
    ? 'Checking…'
    : totalRequiredCount > 0
      ? `${totalRequiredCount} fix${totalRequiredCount === 1 ? '' : 'es'}`
      : pendingMediaApply
        ? 'Apply'
        : audit && (clients.length > 0 || audit.mappings.length > 0 || (stackReport?.mediaLocations.length ?? 0) > 0)
          ? 'Verified'
          : 'Not checked';
  const auditBadgeClass = hasBlockingErrors
    ? ' is-bad'
    : totalRequiredCount > 0 || pendingMediaApply
      ? ' is-warn'
      : audit && (clients.length > 0 || audit.mappings.length > 0 || (stackReport?.mediaLocations.length ?? 0) > 0)
        ? ' is-ok'
        : '';

  return (
    <section className="wizard-step" aria-labelledby="wiz-dl-title">
      <div className="wizard-head">
        <h1 id="wiz-dl-title">Set up downloads</h1>
        <p className="muted">
          This step is optional: Muse 360 plays what is already in your folders without it. To have Muse add new titles for you, add where it
          searches (indexers) and what does the downloading (clients), then check it can reach the folders they save to.
        </p>
      </div>

      {/* Clean 3-tab segmented workspace */}
      <div className="wizard-seg-tabs" role="tablist" aria-label="Downloads setup sections">
        <button
          type="button"
          role="tab"
          aria-selected={dlTab === 'indexers'}
          className={`wizard-seg-tab${dlTab === 'indexers' ? ' is-active' : ''}`}
          onClick={() => { setDlTab('indexers'); setError(undefined); }}
        >
          <span>1. Indexers</span>
          <span className={`wizard-seg-badge${indexers.length > 0 ? ' is-ok' : ''}`}>
            {indexers.length > 0 ? `${indexers.length} ready` : 'Optional'}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={dlTab === 'clients'}
          className={`wizard-seg-tab${dlTab === 'clients' ? ' is-active' : ''}`}
          onClick={() => { setDlTab('clients'); setError(undefined); }}
        >
          <span>2. Download clients</span>
          <span className={`wizard-seg-badge${pausedClientsCount > 0 ? ' is-warn' : clients.length > 0 ? ' is-ok' : ''}`}>
            {pausedClientsCount > 0 ? `${pausedClientsCount} needs auth` : clients.length > 0 ? `${clients.length} active` : 'Add'}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={dlTab === 'audit'}
          className={`wizard-seg-tab${dlTab === 'audit' ? ' is-active' : ''}`}
          onClick={() => { setDlTab('audit'); setError(undefined); }}
        >
          <span>3. Folder check</span>
          <span className={`wizard-seg-badge${auditBadgeClass}`}>{auditBadgeText}</span>
        </button>
      </div>

      {/* TAB 1: Indexers */}
      {dlTab === 'indexers' && (
        <div className="wizard-block">
          {indexers.length > 0 && (
            <div className="wizard-done-list">
              {indexers.slice(0, 8).map((i) => (
                <div key={i.id} className="wizard-done-item">
                  <StatusPill tone={i.enabled ? 'ok' : 'warn'}>{i.enabled ? 'Active' : 'Paused'}</StatusPill>
                  <strong>{i.name}</strong>
                  <small className="muted">{i.implementation}</small>
                </div>
              ))}
              {indexers.length > 8 && <small className="muted" style={{ alignSelf: 'center' }}>+{indexers.length - 8} more</small>}
            </div>
          )}

          <p className="muted" style={{ margin: '0 0 0.5rem', fontSize: 13 }}>
            Connect Prowlarr or Jackett and Muse 360 brings in the indexers you manage there and keeps them in step.
          </p>

          <div className="chips" role="group" aria-label="Indexer manager">
            <button type="button" aria-pressed={idxMode === 'prowlarr'} onClick={() => { setIdxMode(idxMode === 'prowlarr' ? null : 'prowlarr'); setError(undefined); }}>
              Connect Prowlarr{detectedIndexers.some((d) => d.kind === 'prowlarr') ? ' ●' : ''}
            </button>
            <button type="button" aria-pressed={idxMode === 'jackett'} onClick={() => { setIdxMode(idxMode === 'jackett' ? null : 'jackett'); setError(undefined); }}>
              Connect Jackett{detectedIndexers.some((d) => d.kind === 'jackett') ? ' ●' : ''}
            </button>
          </div>

          {idxMode === 'prowlarr' && (
            <form className="wizard-subpanel form" onSubmit={importProwlarr}>
              <div className="subcard-head">
                <strong>Connect Prowlarr</strong>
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
                  <span className="field-label">Prowlarr API key</span>
                  <input type="password" value={prowKey} onChange={(e) => setProwKey(e.target.value)} placeholder="Settings → General in Prowlarr" required />
                </label>
              </div>
              <div className="form-actions">
                <button className="pill pill-brand" disabled={busy === 'prowlarr'}>{busy === 'prowlarr' ? 'Connecting…' : 'Connect and sync indexers'}</button>
                <button type="button" className="pill pill-glass" onClick={() => setIdxMode(null)}>Cancel</button>
              </div>
            </form>
          )}

          {idxMode === 'jackett' && (
            <form className="wizard-subpanel form" onSubmit={importJackett}>
              <div className="subcard-head">
                <strong>Connect Jackett</strong>
                {detectedIndexers.some((d) => d.kind === 'jackett') && <StatusPill tone="ok">Detected on port 9117</StatusPill>}
              </div>
              <div className="field-grid">
                <label className="field">
                  <span className="field-label">Jackett address</span>
                  <input type="url" value={jackUrl} onChange={(e) => setJackUrl(e.target.value)} placeholder="http://127.0.0.1:9117" required />
                </label>
                <label className="field">
                  <span className="field-label">Jackett API key</span>
                  <input type="password" value={jackKey} onChange={(e) => setJackKey(e.target.value)} placeholder="Top-right of Jackett dashboard" required />
                </label>
              </div>
              <div className="form-actions">
                <button type="submit" className="pill pill-brand" disabled={busy !== null}>{busy === 'jackett' ? 'Connecting…' : 'Connect and sync trackers'}</button>
                <button type="button" className="pill pill-glass" onClick={() => setIdxMode(null)}>Cancel</button>
              </div>
            </form>
          )}

          <div style={{ marginTop: '0.5rem' }}>
            <button
              type="button"
              className="link-btn"
              aria-expanded={idxMode === 'manual'}
              onClick={() => { setIdxMode(idxMode === 'manual' ? null : 'manual'); setError(undefined); }}
            >
              {idxMode === 'manual' ? '▾' : '▸'} Advanced: add a direct Newznab, Torznab, or Soulseek (slskd) endpoint
            </button>
          </div>

          {idxMode === 'manual' && (
            <form className="wizard-subpanel form" onSubmit={addManualIndexer}>
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                Only needed if you use a standalone Usenet (Newznab) provider or Soulseek (<code>slskd</code>) without Prowlarr or Jackett.
              </p>
              <div className="field-grid">
                <label className="field">
                  <span className="field-label">Protocol</span>
                  <select value={manImpl} onChange={(e) => setManImpl(e.target.value)}>
                    <option value="newznab">Newznab (Usenet)</option>
                    {showMusic && <option value="slskd">Soulseek (slskd — music)</option>}
                    <option value="torznab">Torznab (custom)</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Name</span>
                  <input value={manName} onChange={(e) => setManName(e.target.value)} required />
                </label>
                <label className="field">
                  <span className="field-label">Endpoint URL</span>
                  <input type="url" value={manUrl} onChange={(e) => setManUrl(e.target.value)} placeholder="http://127.0.0.1:9696/1/api" required />
                </label>
                <label className="field">
                  <span className="field-label">API key</span>
                  <input type="password" value={manKey} onChange={(e) => setManKey(e.target.value)} />
                </label>
              </div>
              <div className="form-actions">
                <button className="pill pill-brand" disabled={busy === 'indexer'}>{busy === 'indexer' ? 'Testing…' : 'Test and add'}</button>
                <button type="button" className="pill pill-glass" onClick={() => setIdxMode(null)}>Cancel</button>
              </div>
            </form>
          )}

          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
      )}

      {/* TAB 2: Download Clients & Multi-Category Setup */}
      {dlTab === 'clients' && (
        <div className="wizard-block">
          {clients.length > 0 && (
            <div className="wizard-folder-list">
              {clients.map((c) => {
                const auditClient = audit?.clients.find((ac) => ac.id === c.id);
                const mergedCats = c.categories ?? auditClient?.categories;
                return (
                  <div key={c.id} className={`wizard-folder-row${!c.enabled ? ' is-warn' : ''}`}>
                    <div className="wizard-folder-main">
                      <StatusPill tone={c.enabled ? 'ok' : 'warn'}>
                        {c.enabled ? 'Connected' : c.needsAuth ? 'Needs auth' : 'Paused'}
                      </StatusPill>
                      <strong>{c.name}</strong>
                      <small className="muted">{c.implementation}{c.url ? ` · ${c.url}` : ''}</small>
                      <ClientCategoryTags categories={mergedCats} fallback={c.category} />
                    </div>
                    <div className="toolbar">
                      <button
                        type="button"
                        className={!c.enabled ? 'pill pill-brand pill-sm' : 'pill pill-glass pill-sm'}
                        disabled={busy !== null}
                        onClick={() => openEditClient(c)}
                      >
                        {!c.enabled ? 'Unlock and configure' : 'Edit and categories'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {editingClient && editClientMeta && (
            <form className="wizard-subpanel form" onSubmit={saveEditClient}>
              <div className="subcard-head">
                <strong>{editingClient.enabled ? `Configure ${editingClient.name}` : `Unlock and configure ${editingClient.name}`}</strong>
                <StatusPill tone="info">{editingClient.implementation}</StatusPill>
              </div>
              {!editingClient.enabled && (
                <small className="muted">
                  Imported from Sonarr or Radarr without its sign-in details. Enter your {editClientMeta.auth === 'key' ? 'API key' : 'username/password'} so Muse 360 can read its categories and verify download paths.
                </small>
              )}
              <div className="field-grid">
                <label className="field">
                  <span className="field-label">Address</span>
                  <input type="url" value={editUrl} onChange={(e) => setEditUrl(e.target.value)} placeholder={editClientMeta.placeholder} required />
                </label>
                {editClientMeta.auth === 'user' && (
                  <label className="field">
                    <span className="field-label">Username</span>
                    <input value={editUser} onChange={(e) => setEditUser(e.target.value)} placeholder="Leave blank to keep saved" />
                  </label>
                )}
                {editClientMeta.auth === 'key' ? (
                  <label className="field">
                    <span className="field-label">API key</span>
                    <input type="password" value={editKey} onChange={(e) => setEditKey(e.target.value)} placeholder={editingClient.enabled ? 'Leave blank to keep saved' : ''} required={Boolean(editingClient.needsAuth)} />
                  </label>
                ) : (
                  <label className="field">
                    <span className="field-label">Password</span>
                    <input type="password" value={editPass} onChange={(e) => setEditPass(e.target.value)} placeholder={editingClient.enabled ? 'Leave blank to keep saved' : ''} />
                  </label>
                )}
              </div>

              <ClientCategoryFields
                values={editCats}
                onChange={setEditCats}
                availableCategories={editAvailCats}
                detecting={busy === 'detect-edit-cats'}
                canDetect={Boolean(editUrl.trim())}
                onDetect={() => void detectCategoriesForEdit()}
                showMusic={showMusic}
                musicOnly={editClientMeta.musicOnly}
                datalistId={`wiz-edit-cats-${editingClient.id}`}
              />

              <div className="form-actions">
                <button className="pill pill-brand" disabled={busy !== null}>
                  {busy === `edit-client:${editingClient.id}` ? 'Saving and checking…' : 'Test, save and check'}
                </button>
                <button type="button" className="pill pill-glass" onClick={() => setEditingClient(null)}>Cancel</button>
              </div>
            </form>
          )}

          <div className="wizard-block" style={{ paddingTop: clients.length > 0 ? 14 : 0, borderTop: clients.length > 0 ? '1px solid var(--hairline)' : 'none' }}>
            <strong style={{ fontSize: 13.5 }}>{clients.length > 0 ? 'Add another download client' : 'Choose your download client'}</strong>
            <div className="chips" role="group" aria-label="Add download client">
              {visibleClients.map((c) => {
                const hit = detectedClients.some((d) => d.kind === c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={clientImpl === c.id}
                    onClick={() => {
                      setEditingClient(null);
                      setClientImpl(clientImpl === c.id ? null : c.id);
                    }}
                  >
                    + {c.name}{hit ? ' ●' : ''}
                  </button>
                );
              })}
            </div>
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
              </div>

              <ClientCategoryFields
                values={cliCats}
                onChange={setCliCats}
                availableCategories={cliAvailCats}
                detecting={busy === 'detect-new-cats'}
                canDetect={Boolean(cliUrl.trim() && (activeClient.auth !== 'key' || cliKey.trim()))}
                onDetect={() => void detectCategoriesForNew()}
                showMusic={showMusic}
                musicOnly={activeClient.musicOnly}
                datalistId={`wiz-new-cats-${activeClient.id}`}
              />

              <div className="form-actions">
                <button className="pill pill-brand" disabled={busy === 'client'}>{busy === 'client' ? 'Testing API…' : 'Test API and connect'}</button>
                <button type="button" className="pill pill-glass" onClick={() => setClientImpl(null)}>Cancel</button>
              </div>
            </form>
          )}

          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
      )}

      {/* TAB 3: Unified Required Fixes, Verified Paths, Path Mappings & Optional Optimizations */}
      {dlTab === 'audit' && (
        <div className="wizard-block">
          <div className="wizard-block-head">
            <div className="toolbar">
              <strong style={{ fontSize: 15 }}>Folder check</strong>
              {audit && (
                <StatusPill tone={hasBlockingErrors ? 'bad' : totalRequiredCount > 0 || pendingMediaApply ? 'warn' : 'ok'}>
                  {totalRequiredCount > 0
                    ? `${totalRequiredCount} required fix${totalRequiredCount === 1 ? '' : 'es'}`
                    : pendingMediaApply
                      ? 'Mappings ready to apply'
                      : 'All good'}
                </StatusPill>
              )}
            </div>
            <button type="button" className="pill pill-white pill-sm" disabled={auditLoading || busy !== null} onClick={() => void refreshAudit()}>
              {auditLoading ? 'Checking…' : 'Check again'}
            </button>
          </div>

          {!clients.length && !folderCount ? (
            <div className="wizard-subpanel">
              <p className="muted" style={{ margin: 0 }}>
                There’s nothing to check yet. Add a download client first, then Muse 360 can confirm it can reach and write to the folders that client saves to.
              </p>
              <div className="toolbar">
                <button type="button" className="pill pill-white pill-sm" onClick={() => setDlTab('clients')}>
                  Add a download client →
                </button>
              </div>
            </div>
          ) : auditLoading && !audit ? (
            <p className="muted">Verifying media files across apps, querying download client APIs, and checking Read/Write permissions…</p>
          ) : auditError ? (
            <div className="callout callout-warn">
              <strong>Couldn’t verify paths and download clients</strong>
              <small>{auditError}</small>
              <div className="toolbar">
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void refreshAudit()}>Check again</button>
              </div>
            </div>
          ) : audit ? (
            <>
              {/* 1. REQUIRED FIXES checklist (top of tab — exact full paths + 1-click fixes) */}
              {totalRequiredCount > 0 ? (
                <div className={`wizard-required-fixes${hasBlockingErrors ? ' is-bad' : ' is-warn'}`}>
                  <div className="wizard-required-fixes-head">
                    <div>
                      <span className="wizard-required-kicker">REQUIRED FIXES ({totalRequiredCount})</span>
                      <small className="muted">
                        Complete these items so imports work reliably. Setup progress is saved automatically if you restart Docker.
                      </small>
                    </div>
                  </div>
                  <ol className="wizard-required-list">
                    {requiredFixes.map((fix) => (
                      <li key={fix.id} className={`wizard-required-item${fix.severity === 'error' ? ' is-bad' : ' is-warn'}`}>
                        <div className="wizard-required-body">
                          <div className="wizard-required-title">
                            <span className="wizard-required-tag">REQUIRED FIX:</span>{' '}
                            <strong>{fix.title}</strong>
                          </div>
                          <small className="wizard-required-instruction">{fix.instruction}</small>
                          {fix.detail && <small className="muted">{fix.detail}</small>}
                        </div>
                        {fix.action && fix.action.kind !== 'manual' && (
                          <div className="wizard-required-action">
                            {fix.action.kind === 'remove-mapping' && (
                              <button
                                type="button"
                                className="pill pill-brand pill-sm"
                                disabled={busy !== null}
                                onClick={() => void removePathMapping(fix.action!.kind === 'remove-mapping' ? fix.action!.mappingId : '')}
                              >
                                {busy === `mapping:${fix.action.mappingId}` ? 'Removing…' : fix.action.label}
                              </button>
                            )}
                            {fix.action.kind === 'apply-mapping' && (
                              <button
                                type="button"
                                className="pill pill-brand pill-sm"
                                disabled={busy !== null}
                                onClick={() => {
                                  if (fix.action?.kind === 'apply-mapping') {
                                    void savePathMapping(fix.action.clientId, fix.action.remote, fix.action.local);
                                  }
                                }}
                              >
                                {busy === 'mapping' ? 'Applying…' : fix.action.label}
                              </button>
                            )}
                            {fix.action.kind === 'open-map-form' && (
                              <button
                                type="button"
                                className="pill pill-white pill-sm"
                                onClick={() => {
                                  if (fix.action?.kind !== 'open-map-form') return;
                                  setShowManualMapForm(true);
                                  setMapClientId(fix.action.clientId);
                                  setMapRemote(fix.action.remote);
                                  setMappingError(null);
                                  void loadMapBrowser();
                                  setTimeout(() => mapRemoteInputRef.current?.focus(), 0);
                                }}
                              >
                                {fix.action.label}
                              </button>
                            )}
                            {fix.action.kind === 'edit-client' && (
                              <button
                                type="button"
                                className="pill pill-brand pill-sm"
                                onClick={() => {
                                  const act = fix.action;
                                  if (act?.kind !== 'edit-client') return;
                                  const target = clients.find((c) => c.id === act.clientId);
                                  setDlTab('clients');
                                  if (target) openEditClient(target);
                                }}
                              >
                                {fix.action.label}
                              </button>
                            )}
                          </div>
                        )}
                      </li>
                    ))}

                    {unmatchedMediaLocs.map((loc) => (
                      <li key={`media-unmatched:${loc.id}`} className="wizard-required-item is-bad">
                        <div className="wizard-required-body">
                          <div className="wizard-required-title">
                            <span className="wizard-required-tag">REQUIRED FIX:</span>{' '}
                            <strong>Mount or map library “{loc.displayName}”</strong>
                          </div>
                          <small className="wizard-required-instruction">
                            Muse could not find a local folder matching{' '}
                            {[...loc.mediaServers.map((m) => m.remotePath), ...loc.arrApps.map((a) => a.remotePath)].join(', ')}.
                            Enter its Muse container path in Media Libraries below, or mount it in Docker / Unraid.
                          </small>
                        </div>
                      </li>
                    ))}

                    {readOnlyMediaLocs.map((loc) => (
                      <li key={`media-ro:${loc.id}`} className="wizard-required-item is-bad">
                        <div className="wizard-required-body">
                          <div className="wizard-required-title">
                            <span className="wizard-required-tag">REQUIRED FIX:</span>{' '}
                            <strong>Grant Read/Write access to {loc.musePath ?? loc.displayName}</strong>
                          </div>
                          <small className="wizard-required-instruction">
                            {loc.readWriteStatus === 'permission-denied'
                              ? 'Muse was denied access to this library folder. Check PUID/PGID and folder permissions.'
                              : 'This library folder is currently Read-only. Change the Docker / Unraid Access Mode to Read/Write.'}
                          </small>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : (
                <div className="wizard-verified-banner">
                  <strong>Every folder is reachable and writable</strong>
                  <small className="muted">
                    Muse 360 has Read/Write access to every verified media library and download folder.
                  </small>
                </div>
              )}

              {stackReport && stackReport.warnings.length > 0 && (
                <div className="callout callout-warn">
                  <strong>Some apps couldn’t be sampled</strong>
                  <small>{stackReport.warnings.join(' · ')}</small>
                </div>
              )}

              {/* 2. Unified Media Libraries (from live file-signature verification) */}
              {stackReport && stackReport.mediaLocations.length > 0 && (
                <div className="wizard-verify-list">
                  {stackReport.mediaLocations.map((loc) => {
                    const bad = loc.readWriteStatus === 'missing' || loc.readWriteStatus === 'permission-denied';
                    const ro = loc.readWriteStatus === 'read-only';
                    const confLabel = loc.confidence === 'file-verified'
                      ? `${loc.matchedFiles} file${loc.matchedFiles === 1 ? '' : 's'} matched`
                      : loc.confidence === 'folder-verified'
                        ? `${loc.matchedTitles.length} title${loc.matchedTitles.length === 1 ? '' : 's'} matched`
                        : loc.confidence === 'docker-mount'
                          ? 'Docker mount match'
                          : loc.confidence === 'exact-path'
                            ? 'Direct path'
                            : 'Unmatched';
                    return (
                      <div key={loc.id} className={`wizard-verify-row${bad ? ' is-bad' : ro ? ' is-warn' : ''}`}>
                        <div className="wizard-verify-row-head">
                          <div className="wizard-verify-row-title">
                            {loc.musePath && !loc.alreadyRootFolder && (
                              <input
                                type="checkbox"
                                checked={selectedStackRoots[loc.id] !== false}
                                onChange={(e) => setSelectedStackRoots((cur) => ({ ...cur, [loc.id]: e.target.checked }))}
                                aria-label={`Add ${loc.displayName} as a library folder`}
                                title="Add this folder as a Muse 360 library root"
                              />
                            )}
                            <KindTag kind={loc.kind} />
                            <strong>{loc.displayName}</strong>
                            {loc.isCustomLibrary && !loc.alreadyRootFolder && (
                              <StatusPill tone="info">Custom library</StatusPill>
                            )}
                            {loc.musePath ? <code>{loc.musePath}</code> : <small className="muted">Not matched inside Muse yet</small>}
                          </div>
                          <div className="wizard-verify-badges">
                            <StatusPill tone={loc.confidence === 'unmatched' ? 'bad' : 'ok'}>{confLabel}</StatusPill>
                            <StatusPill tone={loc.readWriteStatus === 'read-write' ? 'ok' : ro ? 'warn' : 'bad'}>
                              {loc.readWriteStatus === 'read-write'
                                ? 'Can read and write'
                                : ro
                                  ? 'Read-only'
                                  : loc.readWriteStatus === 'permission-denied'
                                    ? 'No permission'
                                    : 'Missing'}
                            </StatusPill>
                          </div>
                        </div>
                        {(loc.mediaServers.length > 0 || loc.arrApps.length > 0 || loc.matchedTitles.length > 0) && (
                          <div className="wizard-verify-links">
                            {loc.mediaServers.map((ms) => (
                              <div key={`${ms.serverId}:${ms.remotePath}`} className="wizard-verify-link-line">
                                <strong>{ms.serverName} ({ms.libraryName}):</strong>
                                <code>{ms.remotePath}</code>
                                {loc.musePath && ms.remotePath !== loc.musePath && (
                                  <span>→ <code>{loc.musePath}</code> {ms.mapped ? '(matched)' : '(will be matched)'}</span>
                                )}
                              </div>
                            ))}
                            {loc.arrApps.map((arr) => (
                              <div key={`${arr.stagedId}:${arr.remotePath}`} className="wizard-verify-link-line">
                                <strong>{arr.label}:</strong>
                                <code>{arr.remotePath}</code>
                                {loc.musePath && arr.remotePath !== loc.musePath && (
                                  <span>→ <code>{loc.musePath}</code> {arr.mapped ? '(matched)' : '(will be matched)'}</span>
                                )}
                              </div>
                            ))}
                            {loc.matchedTitles.length > 0 && (
                              <div className="wizard-verify-link-line">
                                <span>Matched samples: {loc.matchedTitles.slice(0, 4).join(', ')}</span>
                              </div>
                            )}
                          </div>
                        )}
                        {!loc.musePath && (
                          <div className="wizard-inline-add">
                            <input
                              className="input-mono"
                              value={manualMediaPaths[loc.id] ?? ''}
                              aria-label={`Muse path for ${loc.displayName}`}
                              onChange={(e) => setManualMediaPaths((cur) => ({ ...cur, [loc.id]: e.target.value }))}
                              placeholder="Enter Muse container path (e.g. /data/media/cartoons)"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {(pendingMediaApply || (stackReport.summary.stagedImportsWaiting ?? 0) > 0) && (
                    <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
                      {pendingMediaApply && (
                        <button
                          type="button"
                          className="pill pill-white pill-sm"
                          disabled={busy !== null || auditLoading}
                          onClick={() => void applyVerifiedMediaMappings(false)}
                        >
                          {busy === 'apply-stack' ? 'Applying…' : 'Apply verified media mappings'}
                        </button>
                      )}
                      {stackReport.summary.stagedImportsWaiting > 0 && (
                        <button
                          type="button"
                          className="pill pill-brand pill-sm"
                          disabled={busy !== null || auditLoading}
                          onClick={() => void applyVerifiedMediaMappings(true)}
                        >
                          {busy === 'apply-stack'
                            ? 'Applying and starting…'
                            : `Start ${stackReport.summary.stagedImportsWaiting} staged import${stackReport.summary.stagedImportsWaiting === 1 ? '' : 's'} →`}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 3. Unified Download Clients (ONE compact card per client — no duplicates!) */}
              {audit.clients.filter((c) => c.enabled).length > 0 && (
                <div className="wizard-verify-list">
                  {audit.clients.filter((c) => c.enabled).map((c) => {
                    const hasBadDir = c.directories.some((d) => d.status !== 'readable' || Boolean(d.insideLibraryRoot));
                    const hasRoDir = c.directories.some((d) => d.status === 'readable' && d.writable === false);
                    const hasClientErr = !c.reachable || c.diagnostics.some((d) => d.severity === 'error');
                    const clientTone = !c.reachable || hasBadDir || hasClientErr ? 'bad' : hasRoDir ? 'warn' : 'ok';
                    const clientStatusText = !c.reachable
                      ? 'Unreachable'
                      : c.directories.some((d) => Boolean(d.insideLibraryRoot))
                        ? 'Overlaps library'
                        : c.directories.some((d) => d.status !== 'readable')
                          ? 'Path missing'
                          : hasRoDir
                            ? 'Read-only'
                            : hasClientErr
                              ? 'Config fix needed'
                              : 'Can read and write';
                    return (
                      <div key={c.id} className={`wizard-verify-row${clientTone === 'bad' ? ' is-bad' : clientTone === 'warn' ? ' is-warn' : ''}`}>
                        <div className="wizard-verify-row-head">
                          <div className="wizard-verify-row-title">
                            <strong>{c.name}</strong>
                            <small className="muted">
                              {c.implementation}
                              {c.version ? ` · ${c.version}` : ''}
                              {c.freeSpaceBytes !== null ? ` · ${bytes(c.freeSpaceBytes)} free` : ''}
                            </small>
                            <ClientCategoryTags categories={c.categories} fallback={c.category} />
                          </div>
                          <div className="wizard-verify-badges">
                            <StatusPill tone={clientTone}>{clientStatusText}</StatusPill>
                          </div>
                        </div>

                        <div className="wizard-verify-links">
                          {c.directories.map((d) => {
                            const okDir = d.status === 'readable' && !d.insideLibraryRoot;
                            const pillTone = !okDir ? 'bad' : d.writable === false ? 'warn' : 'ok';
                            const pillText = d.insideLibraryRoot
                              ? `Overlaps ${d.insideLibraryRoot}`
                              : d.status === 'permission-denied'
                                ? 'Permission denied'
                                : d.status !== 'readable'
                                  ? 'Not found in Muse'
                                  : d.writable === false
                                    ? 'Read-only'
                                    : d.hardlinkStatus === 'same-filesystem'
                                      ? 'Can read and write · instant moves'
                                      : 'Can read and write';
                            return (
                              <div key={`${d.remotePath}:${d.localPath}`} className="wizard-verify-link-line">
                                <strong>Completed:</strong>
                                <code>{d.remotePath}</code>
                                {d.mapped && <span>→ <code>{d.localPath}</code></span>}
                                <StatusPill tone={pillTone}>{pillText}</StatusPill>
                                {d.overlappingMapping && (
                                  <button
                                    type="button"
                                    className="link-btn"
                                    disabled={busy !== null}
                                    onClick={() => void removePathMapping(d.overlappingMapping!.id)}
                                  >
                                    Remove bad mapping
                                  </button>
                                )}
                                {d.status !== 'readable' && d.suggestedMapping && (
                                  <button
                                    type="button"
                                    className="link-btn"
                                    disabled={busy !== null}
                                    onClick={() => void savePathMapping(c.id, d.suggestedMapping!.remote, d.suggestedMapping!.local)}
                                  >
                                    Apply ({d.suggestedMapping.remote} → {d.suggestedMapping.local})
                                  </button>
                                )}
                              </div>
                            );
                          })}
                          {c.incompleteDirCheck && (
                            <div className="wizard-verify-link-line">
                              <strong>Temp / Incomplete:</strong>
                              <code>{c.incompleteDirCheck.remotePath}</code>
                              {c.incompleteDirCheck.mapped && <span>→ <code>{c.incompleteDirCheck.localPath}</code></span>}
                              <StatusPill
                                tone={
                                  c.incompleteDirCheck.insideLibraryRoot
                                    ? 'bad'
                                    : c.incompleteDirCheck.sameFsAsComplete === false
                                      ? 'warn'
                                      : 'info'
                                }
                              >
                                {c.incompleteDirCheck.insideLibraryRoot
                                  ? `Overlaps ${c.incompleteDirCheck.insideLibraryRoot}!`
                                  : c.incompleteDirCheck.sameFsAsComplete === true
                                    ? 'Same drive as finished downloads'
                                    : c.incompleteDirCheck.sameFsAsComplete === false
                                      ? 'Different drive from complete'
                                      : c.incompleteDirCheck.visibleInMuse
                                        ? (c.incompleteDirCheck.writable ? 'Can read and write' : 'Read-only')
                                        : 'Client-only temp dir'}
                              </StatusPill>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* 4. Path Mappings (compact strip + inline Add form) */}
              <div className="wizard-subpanel settings-stack">
                <div className="subcard-head">
                  <strong>Path mappings{audit.mappings.length > 0 ? ` (${audit.mappings.length})` : ''}</strong>
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    onClick={() => setShowManualMapForm((v) => !v)}
                  >
                    {showManualMapForm ? 'Hide mapping form' : '+ Add path mapping'}
                  </button>
                </div>

                {audit.mappings.length > 0 && (
                  <div className="wizard-folder-list">
                    {audit.mappings.map((m) => {
                      const isBad = !m.probe.readable || Boolean(m.overlapsLibraryRoot);
                      return (
                        <div key={m.id} className={`wizard-folder-row${isBad ? ' is-bad' : ''}`}>
                          <div className="wizard-folder-main">
                            <StatusPill tone={isBad ? 'bad' : m.hardlinkStatus === 'hardlink-ready' ? 'ok' : 'info'}>
                              {m.overlapsLibraryRoot
                                ? 'Overlaps library'
                                : !m.probe.readable
                                  ? (m.probe.status === 'permission-denied' ? 'Permission denied' : 'Not found')
                                  : m.hardlinkStatus === 'hardlink-ready'
                                    ? 'Instant moves'
                                    : m.hardlinkStatus === 'copy-warning'
                                      ? 'Readable (copy)'
                                      : 'Readable'}
                            </StatusPill>
                            <small className="muted">{m.clientName}</small>
                            <code>{m.remote} → {m.local}</code>
                          </div>
                          <button
                            type="button"
                            className="link-btn"
                            disabled={busy !== null}
                            onClick={() => void removePathMapping(m.id)}
                          >
                            {busy === `mapping:${m.id}` ? 'Removing…' : 'Remove'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {showManualMapForm && (
                  <>
                    <form className="form" onSubmit={addPathMapping}>
                      <div className="field-grid">
                        {clients.length > 0 && (
                          <label className="field">
                            <span className="field-label">Download client</span>
                            <select value={mapClientId} onChange={(e) => setMapClientId(e.target.value)}>
                              <option value="">All download clients</option>
                              {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                            </select>
                          </label>
                        )}
                        <label className="field">
                          <span className="field-label">Client path (what downloader reports)</span>
                          <input
                            ref={mapRemoteInputRef}
                            className="input-mono"
                            value={mapRemote}
                            onChange={(e) => { setMapRemote(e.target.value); setMappingError(null); }}
                            placeholder="e.g. /downloads"
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Muse path (inside Muse container)</span>
                          <div className="toolbar">
                            <input
                              className="input-mono"
                              style={{ flex: 1 }}
                              value={mapLocal}
                              onChange={(e) => { setMapLocal(e.target.value); setMappingError(null); }}
                              placeholder={inContainer ? 'e.g. /media/downloads' : 'e.g. /data/downloads'}
                            />
                            <button
                              type="button"
                              className="pill pill-glass pill-sm"
                              disabled={busy === 'map-browse'}
                              onClick={() => void loadMapBrowser(mapLocal || undefined)}
                            >
                              {busy === 'map-browse' ? 'Loading…' : 'Browse…'}
                            </button>
                          </div>
                        </label>
                      </div>
                      <div className="form-actions">
                        <button className="pill pill-brand" disabled={!mapRemote.trim() || !mapLocal.trim() || busy !== null}>
                          {busy === 'mapping' ? 'Checking and saving…' : 'Save path mapping'}
                        </button>
                      </div>
                    </form>

                    {mappingError && (
                      <div className="callout callout-bad" role="alert">
                        <strong>Couldn’t save path mapping</strong>
                        <small>{mappingError.message}</small>
                        {(mappingError.swapped || mappingError.caseMatch) && (
                          <div className="toolbar" style={{ marginTop: 6 }}>
                            {mappingError.swapped && (
                              <button
                                type="button"
                                className="pill pill-brand pill-sm"
                                onClick={() => {
                                  const prevRemote = mapRemote;
                                  setMapRemote(mapLocal);
                                  setMapLocal(prevRemote);
                                  setMappingError(null);
                                }}
                              >
                                Swap paths ({mapLocal} → {mapRemote})
                              </button>
                            )}
                            {mappingError.caseMatch && (
                              <button
                                type="button"
                                className="pill pill-brand pill-sm"
                                onClick={() => {
                                  setMapLocal(mappingError.caseMatch!);
                                  setMappingError(null);
                                }}
                              >
                                Use {mappingError.caseMatch}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {mapBrowseOpen && mapBrowseData && (
                      <div className="wizard-subpanel">
                        <div className="subcard-head">
                          <div className="toolbar">
                            {mapBrowseData.parent && (
                              <button type="button" className="pill pill-glass pill-sm" onClick={() => void loadMapBrowser(mapBrowseData.parent!)}>↑ Up</button>
                            )}
                            <code>{mapBrowseData.path || 'Drives'}</code>
                          </div>
                          <div className="toolbar">
                            {mapBrowseData.path && (
                              <button
                                type="button"
                                className="pill pill-brand pill-sm"
                                onClick={() => {
                                  setMapLocal(mapBrowseData.path);
                                  setMappingError(null);
                                  setMapBrowseOpen(false);
                                }}
                              >
                                Use this folder
                              </button>
                            )}
                            <button type="button" className="pill pill-glass pill-sm" onClick={() => setMapBrowseOpen(false)}>Close</button>
                          </div>
                        </div>
                        {mapBrowseData.quick.length > 0 && (
                          <div className="chips" style={{ marginTop: 6 }}>
                            {mapBrowseData.quick.map((q) => (
                              <button key={q.path} type="button" onClick={() => void loadMapBrowser(q.path)}>{q.label}</button>
                            ))}
                          </div>
                        )}
                        {mapBrowseData.entries.length > 0 && (
                          <ul className="libimp-dir-grid" style={{ marginTop: 6 }}>
                            {mapBrowseData.entries.slice(0, 48).map((e) => (
                              <li key={e.path}>
                                <button type="button" className="libimp-dir-btn" onClick={() => void loadMapBrowser(e.path)}>
                                  <span className="libimp-dir-icon" aria-hidden="true">▸</span>
                                  <span className="libimp-dir-name">{e.name}</span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* 5. Optional optimizations (collapsed by default so non-blocking notes never clutter the screen) */}
              {optionalOptimizations.length > 0 && (
                <details className="wizard-optional-details">
                  <summary>
                    <span>Optional optimizations and notes ({optionalOptimizations.length})</span>
                    <small className="muted">Non-blocking — your setup works as-is</small>
                  </summary>
                  <div className="wizard-optional-body">
                    {optionalOptimizations.map((opt) => (
                      <div key={opt.id} className="wizard-optional-item">
                        <strong>{opt.title}</strong>
                        <small className="muted">{opt.detail}</small>
                        {opt.unraidHint && <small className="muted">{opt.unraidHint}</small>}
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </>
          ) : null}
        </div>
      )}

      <footer className="wizard-foot">
        <button
          type="button"
          className="pill pill-glass"
          onClick={() => {
            setError(undefined);
            if (dlTab === 'audit') setDlTab('clients');
            else if (dlTab === 'clients') setDlTab('indexers');
            else onBack();
          }}
        >
          ← Back
        </button>
        <div className="wizard-foot-right">
          {indexers.length + clients.length === 0 && dlTab !== 'audit' && (
            <button type="button" className="link-btn" onClick={() => { setError(undefined); onNext(); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>Skip downloads</button>
          )}
          <button
            type="button"
            className="pill pill-white"
            onClick={() => {
              setError(undefined);
              if (dlTab === 'indexers') setDlTab('clients');
              else if (dlTab === 'clients') setDlTab('audit');
              else onNext();
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          >
            {dlTab === 'indexers' ? 'Next: download clients →' : dlTab === 'clients' ? 'Next: check paths →' : 'Continue →'}
          </button>
        </div>
      </footer>
    </section>
  );
}

// ---------- Step 5: Finish, Desktop Controls & Quick Invite ----------

function ReadyStep({
  media,
  path,
  onboarding,
  importQueue,
  onImportQueueChange,
  desktopInfo,
  desktopRestartNeeded,
  desktopSaving,
  onUpdateDesktop,
  openInteractiveImport,
  onToggleInteractiveImport,
  storageAudit,
  pathIssues,
  finishing,
  onJumpStep,
  onBack,
  onFinish,
  onChanged,
}: {
  media: WizardMedia[];
  path: WizardPath;
  onboarding?: OnboardingState;
  importQueue: ImportQueueSnapshot | null;
  onImportQueueChange: (next: ImportQueueSnapshot) => void;
  desktopInfo: MuseDesktopInfo | null;
  desktopRestartNeeded: boolean;
  desktopSaving: boolean;
  onUpdateDesktop: (patch: { lanAccess?: boolean; startAtLogin?: boolean }) => Promise<void>;
  openInteractiveImport: boolean;
  onToggleInteractiveImport: (on: boolean) => void;
  storageAudit?: StorageAuditReport;
  pathIssues: number;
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

  const iqSummary = importQueue?.summary;
  const iqActive = (iqSummary?.running ?? 0) + (iqSummary?.queued ?? 0) + (iqSummary?.paused ?? 0);
  const badRoots = (onboarding?.summary?.folders ?? []).filter((f) => f.readable === false).length;
  const storageIssues = Math.max(storageAudit ? storageAudit.summary.errors : badRoots, pathIssues);
  const storageWarnings = storageAudit ? storageAudit.summary.warnings : 0;
  const summaryRows: { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted'; badge: string; value: string; jump?: StepId }[] = [
    { label: 'Media focus', tone: 'ok', badge: 'Ready', value: media.map((m) => (m === 'movie' ? 'Movies' : m === 'tv' ? 'TV' : 'Music')).join(' · '), jump: 'start' },
    ...(path === 'migrate' || (iqSummary?.total ?? 0) > 0
      ? [{
          label: 'Background imports',
          tone: ((iqSummary?.failed ?? 0) > 0 ? 'bad' : (iqSummary?.total ?? 0) > 0 ? 'ok' : 'muted') as 'ok' | 'bad' | 'muted',
          badge: (iqSummary?.failed ?? 0) > 0 ? 'Check' : (iqSummary?.total ?? 0) > 0 ? 'Ready' : 'Later',
          value: iqActive > 0
            ? `${iqSummary!.completed}/${iqSummary!.total - iqSummary!.cancelled} done · ${iqSummary!.pct}%`
            : (iqSummary?.completed ?? 0) > 0
              ? `${iqSummary!.completed} service${iqSummary!.completed === 1 ? '' : 's'} imported`
              : 'None queued',
          jump: 'import' as StepId,
        }]
      : []),
    {
      label: 'Library folders',
      tone: badRoots > 0 ? 'bad' : (counts?.folders ?? 0) > 0 ? 'ok' : 'muted',
      badge: badRoots > 0 ? `${badRoots} unreachable` : (counts?.folders ?? 0) > 0 ? 'Ready' : 'Later',
      value: counts?.folders
        ? `${counts.folders} folder${counts.folders === 1 ? '' : 's'}${badRoots > 0 ? ` · ${badRoots} need remapping` : ''}`
        : 'None yet. Add them any time.',
      jump: 'library',
    },
    {
      label: 'Plex or Jellyfin',
      tone: (counts?.servers ?? 0) > 0 ? 'ok' : 'muted',
      badge: (counts?.servers ?? 0) > 0 ? 'Ready' : 'Optional',
      value: counts?.servers ? `${counts.servers} connected` : 'Not connected. Muse plays your files without one.',
      jump: 'server',
    },
    { label: 'Quality for downloads', tone: 'ok', badge: 'Ready', value: qualitySummary || '1080p Balanced', jump: 'library' },
    {
      label: 'Automation and storage',
      tone: storageIssues > 0 ? 'bad' : storageWarnings > 0 ? 'warn' : (counts?.indexers ?? 0) > 0 && (counts?.clients ?? 0) > 0 ? 'ok' : 'muted',
      badge: storageIssues > 0 ? `${storageIssues} fix${storageIssues === 1 ? '' : 'es'} needed` : storageWarnings > 0 ? `${storageWarnings} warning${storageWarnings === 1 ? '' : 's'}` : (counts?.indexers ?? 0) > 0 && (counts?.clients ?? 0) > 0 ? 'Verified' : 'Later',
      value: storageIssues > 0
        ? 'Path or Docker mount fixes needed'
        : (counts?.indexers ?? 0) || (counts?.clients ?? 0)
          ? `${counts?.indexers ?? 0} indexer${counts?.indexers === 1 ? '' : 's'} · ${counts?.clients ?? 0} client${counts?.clients === 1 ? '' : 's'}`
          : 'Not set up. Optional.',
      jump: badRoots > 0 && (counts?.clients ?? 0) === 0 ? 'library' : 'downloads',
    },
    {
      label: 'Artwork and details',
      tone: metadataLive ? 'ok' : 'warn',
      badge: metadataLive ? 'Ready' : 'Needs a key',
      value: metadataLive ? 'TMDB, TheTVDB and MusicBrainz' : 'Sample titles until you add a TMDB key',
    },
  ];

  const disableActions = finishing || desktopSaving;

  return (
    <section className="wizard-step" aria-labelledby="wiz-ready-title">
      <div className="wizard-head">
        <h1 id="wiz-ready-title">Review and finish</h1>
        <p className="muted">
          {(counts?.servers ?? 0) + (counts?.folders ?? 0) + (counts?.indexers ?? 0) + (counts?.clients ?? 0) + (iqSummary?.total ?? 0) === 0
            ? 'Nothing is set up yet, and that’s fine. You can finish now and add a folder later from Settings, Folders.'
            : (counts?.folders ?? 0) > 0
              ? 'Muse scans your folders now, and again whenever files in them change. Titles appear on Home, Movies and TV as each one is matched, and you can press Play as soon as one shows.'
              : 'What you connected is already at work. Add a folder of films, shows or music whenever you want Muse to play them.'}
        </p>
        <ScanStatus />
      </div>

      {importQueue && importQueue.items.length > 0 && (
        <ImportQueuePanel queue={importQueue} onChanged={onImportQueueChange} compact />
      )}

      {storageAudit && storageAudit.summary.status === 'action-required' && (
        <div className="callout callout-bad">
          <strong>Fix storage or Docker mappings before finishing</strong>
          <small>
            {storageAudit.dockerRecommendations[0]?.title ?? `${storageAudit.summary.errors} path issue${storageAudit.summary.errors === 1 ? '' : 's'} found.`} Click below to resolve or review Docker volume instructions — your progress stays saved across restarts.
          </small>
          <div className="toolbar">
            <button type="button" className="pill pill-brand pill-sm" onClick={() => onJumpStep(badRoots > 0 ? 'library' : 'downloads')}>
              Review folder problems →
            </button>
          </div>
        </div>
      )}

      {env?.dockerSocketMounted && !env?.dockerViaProxy && (
        <div className="callout callout-warn">
          <strong>Security step: remove <code>/var/run/docker.sock</code> now that setup is complete</strong>
          <small>
            Muse 360 only uses <code>/var/run/docker.sock</code> during first-time auto-setup. Now that your apps and volume mappings are configured, delete that single volume line and recreate the container so Muse 360 runs with zero Docker socket access.
          </small>
          <CopyBox
            label="Remove docker.sock and restart"
            value={`# In compose.yaml, delete the line:\n#   - /var/run/docker.sock:/var/run/docker.sock:ro\n# Then recreate Muse 360:\ndocker compose --profile app up -d`}
          />
          <small className="muted">
            On Unraid: edit the Muse360 container, delete the <code>/var/run/docker.sock</code> Path entry, and click Apply. This reminder disappears automatically once removed.
          </small>
        </div>
      )}

      <ul className="wizard-review" aria-label="What you set up">
        {summaryRows.map((r) => (
          <li key={r.label}>
            {r.jump ? (
              <button type="button" className="wizard-review-row" disabled={disableActions} onClick={() => onJumpStep(r.jump!)}>
                <span className="wizard-review-label">{r.label}</span>
                <strong>{r.value}</strong>
                <StatusPill tone={r.tone}>{r.badge}</StatusPill>
                <span className="wizard-review-edit">Change</span>
              </button>
            ) : (
              <div className="wizard-review-row">
                <span className="wizard-review-label">{r.label}</span>
                <strong>{r.value}</strong>
                <StatusPill tone={r.tone}>{r.badge}</StatusPill>
              </div>
            )}
          </li>
        ))}
      </ul>

      {!metadataLive && (
        <form className="wizard-subpanel form" onSubmit={saveTmdbKey}>
          <div className="subcard-head">
            <strong>Live discovery needs a TMDB key</strong>
            <StatusPill tone="warn">Offline mode</StatusPill>
          </div>
          <p className="muted">
            The built-in metadata cache is disabled and no <code>TMDB_API_KEY</code> is set, so Muse 360 will show sample titles until you add a free TMDB API key.
          </p>
          <div className="wizard-inline-add">
            <input type="password" aria-label="TMDB API key" value={tmdbKey} onChange={(e) => setTmdbKey(e.target.value)} placeholder="Paste TMDB API key" />
            <button className="pill pill-white" disabled={!tmdbKey.trim() || savingKey}>{savingKey ? 'Saving…' : 'Save key'}</button>
          </div>
        </form>
      )}

      <div className="wizard-block">
        <h2 className="wizard-subhead">Optional extras</h2>
        <div className="settings-stack">
          {(onboarding?.counts?.folders ?? 0) > 0 && (
            <label className="setting-row is-switch switch">
              <span className="setting-row-main">
                <span className="setting-row-title">Check the matches for my existing files after I finish</span>
                <small className="muted">Opens the library import next, so you can confirm each title with its cover art. Worth it if your filenames are messy.</small>
              </span>
              <input type="checkbox" checked={openInteractiveImport} disabled={disableActions} onChange={(e) => onToggleInteractiveImport(e.target.checked)} />
            </label>
          )}
          {desktop && desktopInfo && (
            <>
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
                <span className="setting-row-title">Allow phones and tablets on Wi-Fi (Mobile PWA)</span>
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
            </>
          )}
          <div className="setting-row">
            <span className="setting-row-main">
              <span className="setting-row-title">Invite your household</span>
              <small className="muted">
                {shareableBase
                  ? 'Creates a link that works once, for 7 days, so family or friends can request films, shows and music.'
                  : 'Turn on Wi-Fi access above and finish setup, or set a public address in Settings → Sign-in, before creating invite links.'}
              </small>
            </span>
            {!inviteLink && shareableBase && (
              <button type="button" className="pill pill-glass pill-sm" disabled={makingInvite || disableActions} onClick={() => void createQuickInvite()}>
                {makingInvite ? 'Creating…' : 'Create invite link'}
              </button>
            )}
          </div>
          {inviteLink && <CopyBox value={inviteLink} label="invite link" />}
        </div>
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
                  ? 'Apply and review library →'
                  : openInteractiveImport
                    ? 'Review and match library →'
                    : desktopRestartNeeded
                      ? 'Apply and open Muse 360 →'
                      : 'Open Muse 360 →'}
          </button>
        </div>
      </footer>
    </section>
  );
}
