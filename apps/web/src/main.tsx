import './app.css';
import { createHashHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { Component, lazy, StrictMode, Suspense, type ComponentType, type JSX, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, Attention, Calendar } from './activity.tsx';
import { AuthGate, canDo, useMe } from './auth.tsx';
import { desktopBridge } from './desktop.ts';
import { History } from './history.tsx';
import { StatsPage } from './stats.tsx';
import { Home, Library, Title } from './pages.tsx';
import { PersonPage } from './person.tsx';
import { Requests } from './requests.tsx';
import { SeasonPage, WorkFilesPage, WorkPage } from './work.tsx';
import { Blocklist, ImportFiles, Wanted } from './wanted.tsx';
import { ActivityHub, Credits, Shell } from './shell.tsx';
import { WatchlistPage } from './watchlist.tsx';
import { ListPage, ListsPage } from './lists.tsx';
import { CollectionPage, CollectionsPage, PlaylistPage } from './collections.tsx';
import { setOfflineSwStatus } from './music-offline.ts';
import { MovieNightPage } from './movie-night.tsx';
import { claimLocalHttpsHandoff, upgradeToLocalHttps } from './local-https.ts';

// Route-level code splitting for the heaviest sub-apps (Music Studio, Settings, Setup Wizard, Downloads, Library Import).
const Settings = lazy(() => import('./settings.tsx').then((m) => ({ default: m.Settings })));
const SetupWizard = lazy(() => import('./setup-wizard.tsx').then((m) => ({ default: m.SetupWizard })));
const LibraryImportPage = lazy(() => import('./library-import.tsx').then((m) => ({ default: m.LibraryImportPage })));
const Queue = lazy(() => import('./downloads-center.tsx').then((m) => ({ default: m.DownloadsCenter })));
const SeedingPage = lazy(() => import('./ecosystem-panels.tsx').then((m) => ({ default: m.SeedingPage })));
const MusicManagePage = lazy(() => import('./music.tsx').then((m) => ({ default: m.MusicManagePage })));
const MusicHub = lazy(() => import('./music.tsx').then((m) => ({ default: m.MusicHub })));
const MusicArtistPage = lazy(() => import('./music.tsx').then((m) => ({ default: m.MusicArtistPage })));
const MusicAlbumPage = lazy(() => import('./music.tsx').then((m) => ({ default: m.MusicAlbumPage })));
const MusicSongPage = lazy(() => import('./music.tsx').then((m) => ({ default: m.MusicSongPage })));
const MusicListPage = lazy(() => import('./music.tsx').then((m) => ({ default: m.MusicListPage })));

class RouteErrorBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) { return { error }; }
  override render() {
    if (this.state.error) {
      return (
        <div className="page">
          <div className="callout callout-bad">
            <strong>Couldn’t load this view</strong>
            <p className="muted">{this.state.error.message || 'An unexpected error occurred while loading this screen.'}</p>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => window.location.reload()}>
              Reload page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function LazyRoute({ Component }: { Component: ComponentType }) {
  return (
    <RouteErrorBoundary>
      <Suspense fallback={<div className="page"><p className="muted">Loading…</p></div>}>
        <Component />
      </Suspense>
    </RouteErrorBoundary>
  );
}

try {
  document.documentElement.dataset.palette = localStorage.getItem('muse.palette') ?? '';
} catch {
  document.documentElement.dataset.palette = '';
}
// Muse 360 Desktop: switch to the app layout before first paint (see `html.desktop` in app.css).
if (desktopBridge()) document.documentElement.classList.add('desktop');

// Register the PWA service worker and report readiness only once the page is controlled.
if (typeof window !== 'undefined') {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    setOfflineSwStatus('unsupported');
  } else {
    const syncController = () => {
      if (navigator.serviceWorker.controller) setOfflineSwStatus('ready');
    };
    navigator.serviceWorker.addEventListener('controllerchange', syncController);
    syncController();
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').then(
        async () => {
          await navigator.serviceWorker.ready;
          if (navigator.serviceWorker.controller) setOfflineSwStatus('ready');
          else setOfflineSwStatus('needs-reload');
        },
        (err: unknown) => {
          setOfflineSwStatus('failed', err instanceof Error ? err.message : 'Service worker registration failed');
        },
      );
    });
  }
}

const root = createRootRoute({ component: Shell });
const page = (path: string, component: () => JSX.Element) => createRoute({ getParentRoute: () => root, path, component });

const hub = createRoute({ getParentRoute: () => root, id: 'activity-hub', component: ActivityHub });
const hubPage = (path: string, component: () => JSX.Element) => createRoute({ getParentRoute: () => hub, path, component });

function AdminOnly({ children }: { children: JSX.Element }) {
  const me = useMe();
  if (!canDo(me, 'admin')) {
    return (
      <div className="page">
        <div className="page-title-block">
          <h1 className="page-title">Admin access required</h1>
        </div>
        <p className="muted">Only server administrators can view or manage this page.</p>
      </div>
    );
  }
  return children;
}

const adminPage = (path: string, Component: ComponentType) => page(path, () => <AdminOnly><LazyRoute Component={Component} /></AdminOnly>);
const adminHubPage = (path: string, Component: ComponentType) => hubPage(path, () => <AdminOnly><LazyRoute Component={Component} /></AdminOnly>);
const lazyPage = (path: string, Component: ComponentType) => page(path, () => <LazyRoute Component={Component} />);
const lazyHubPage = (path: string, Component: ComponentType) => hubPage(path, () => <LazyRoute Component={Component} />);

const routeTree = root.addChildren([
  page('/', Home),
  page('/movies', () => <Library type="movie" />),
  page('/tv', () => <Library type="tv" />),
  lazyPage('/music', MusicHub),
  lazyPage('/music/manage', MusicManagePage),
  lazyPage('/music/artist/$mbid', MusicArtistPage),
  lazyPage('/music/album/$mbid', MusicAlbumPage),
  lazyPage('/music/song/$mbid', MusicSongPage),
  page('/title/$id', Title),
  page('/person/$id', PersonPage),
  page('/work/$id', WorkPage),
  page('/work/$id/files', WorkFilesPage),
  page('/work/$id/season/$season', SeasonPage),
  page('/requests', Requests),
  page('/movie-night', MovieNightPage),
  page('/watchlist', WatchlistPage),
  page('/collections', () => <CollectionsPage tab="collections" />),
  page('/collections/$id', CollectionPage),
  page('/playlists', () => <CollectionsPage tab="playlists" />),
  page('/playlists/$id', PlaylistPage),
  page('/lists', ListsPage),
  lazyPage('/lists/music/$id', MusicListPage),
  page('/lists/$id', ListPage),
  page('/calendar', Calendar),
  page('/history', History),
  page('/stats', StatsPage),
  lazyPage('/settings', Settings),
  adminPage('/setup', SetupWizard),
  page('/credits', Credits),
  hub.addChildren([
    lazyHubPage('/downloads', Queue),
    adminHubPage('/seeding', SeedingPage),
    adminHubPage('/wanted', Wanted),
    adminHubPage('/attention', Attention),
    adminHubPage('/blocklist', Blocklist),
    adminHubPage('/library-import', LibraryImportPage),
    adminHubPage('/import-files', ImportFiles),
    adminHubPage('/activity', Activity),
  ]),
]);

// Hash history keeps deep links working under any subpath without server rewrites.
const router = createRouter({ routeTree, history: createHashHistory(), scrollRestoration: true });

// Arriving from http://<LAN IP>: sign in with the hand-off code before AuthGate asks who we are.
// ponytail: the move to HTTPS runs once per page load; someone who signs in on HTTP moves over on their next visit.
void claimLocalHttpsHandoff().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <AuthGate>
        <RouterProvider router={router} />
      </AuthGate>
    </StrictMode>,
  );
  void upgradeToLocalHttps();
});
