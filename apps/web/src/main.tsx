import '@fontsource-variable/atkinson-hyperlegible-next';
import '@fontsource-variable/bricolage-grotesque/standard.css';
import './app.css';
import type { JSX } from 'react';
import { createRootRoute, createRoute, createRouter, createHashHistory, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Attention, Empty, Home, Library } from './pages.tsx';
import { Shell } from './shell.tsx';

const root = createRootRoute({ component: Shell });
const page = (path: string, component: () => JSX.Element) => createRoute({ getParentRoute: () => root, path, component });

const routeTree = root.addChildren([
  page('/', Home),
  page('/movies', () => <Library kind="movie" />),
  page('/tv', () => <Library kind="series" />),
  page('/music', () => <Library kind="album" />),
  page('/attention', Attention),
  page('/requests', () => <Empty title="Requests" body="No requests yet. When someone in your household asks for a title, it shows up here for you to approve." />),
  page('/calendar', () => <Empty title="Calendar" body="Episodes, film releases and albums you follow will be laid out here by day." />),
  page('/activity', () => <Empty title="Activity" body="Every search, grab and import will be listed here, with the reason each release was picked or skipped." />),
  page('/settings', () => <Empty title="Settings" body="Connect your Plex server, download clients and indexers here. Each one only needs setting up once for movies, TV and music." />),
]);

// Hash history keeps deep links working under any subpath without server rewrites.
const router = createRouter({ routeTree, history: createHashHistory() });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
