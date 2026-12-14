import './app.css';
import { createHashHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, Attention, Calendar, Queue } from './activity.tsx';
import { SeedingPage } from './ecosystem-panels.tsx';
import { AuthGate, canDo, useMe } from './auth.tsx';
import { desktopBridge } from './desktop.ts';
import { History } from './history.tsx';
import { StatsPage } from './stats.tsx';
import { Home, Library, Title } from './pages.tsx';
import { PersonPage } from './person.tsx';
import { Requests } from './requests.tsx';
import { Settings } from './settings.tsx';
import { SeasonPage, WorkPage } from './work.tsx';
import { Blocklist, ImportFiles, Wanted } from './wanted.tsx';
import { LibraryImportPage } from './library-import.tsx';
import { ActivityHub, Credits, Shell } from './shell.tsx';
import { WatchlistPage } from './watchlist.tsx';
import { ListPage, ListsPage } from './lists.tsx';
import { MusicAlbumPage, MusicArtistPage, MusicHub, MusicListPage, MusicSongPage } from './music.tsx';
import { setOfflineSwStatus } from './music-offline.ts';
import { MovieNightPage } from './movie-night.tsx';
import { SetupWizard } from './setup-wizard.tsx';

document.documentElement.dataset.palette = localStorage.getItem('muse.palette') ?? '';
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

const adminPage = (path: string, Component: () => JSX.Element) => page(path, () => <AdminOnly><Component /></AdminOnly>);
const adminHubPage = (path: string, Component: () => JSX.Element) => hubPage(path, () => <AdminOnly><Component /></AdminOnly>);

const routeTree = root.addChildren([
  page('/', Home),
  page('/movies', () => <Library type="movie" />),
  page('/tv', () => <Library type="tv" />),
  page('/music', MusicHub),
  page('/music/artist/$mbid', MusicArtistPage),
  page('/music/album/$mbid', MusicAlbumPage),
  page('/music/song/$mbid', MusicSongPage),
  page('/title/$id', Title),
  page('/person/$id', PersonPage),
  page('/work/$id', WorkPage),
  page('/work/$id/season/$season', SeasonPage),
  page('/requests', Requests),
  page('/movie-night', MovieNightPage),
  page('/watchlist', WatchlistPage),
  page('/lists', ListsPage),
  page('/lists/music/$id', MusicListPage),
  page('/lists/$id', ListPage),
  page('/calendar', Calendar),
  page('/history', History),
  page('/stats', StatsPage),
  page('/settings', Settings),
  adminPage('/setup', SetupWizard),
  page('/credits', Credits),
  hub.addChildren([
    hubPage('/downloads', Queue),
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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>
      <RouterProvider router={router} />
    </AuthGate>
  </StrictMode>,
);
