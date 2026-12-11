import './app.css';
import { createHashHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, Attention, Calendar, Queue } from './activity.tsx';
import { AuthGate } from './auth.tsx';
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
import { MovieNightPage } from './power-intelligence-panels.tsx';
import { SetupWizard } from './setup-wizard.tsx';

document.documentElement.dataset.palette = localStorage.getItem('muse.palette') ?? '';

// Register the PWA service worker so offline audio/lyrics/waveform caching works out of the box.
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof window !== 'undefined' && window.isSecureContext) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('sw.js').catch(() => undefined);
  });
}

const root = createRootRoute({ component: Shell });
const page = (path: string, component: () => JSX.Element) => createRoute({ getParentRoute: () => root, path, component });

const hub = createRoute({ getParentRoute: () => root, id: 'activity-hub', component: ActivityHub });
const hubPage = (path: string, component: () => JSX.Element) => createRoute({ getParentRoute: () => hub, path, component });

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
  page('/setup', SetupWizard),
  page('/credits', Credits),
  hub.addChildren([
    hubPage('/downloads', Queue),
    hubPage('/wanted', Wanted),
    hubPage('/attention', Attention),
    hubPage('/blocklist', Blocklist),
    hubPage('/library-import', LibraryImportPage),
    hubPage('/import-files', ImportFiles),
    hubPage('/activity', Activity),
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
