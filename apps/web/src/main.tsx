import './app.css';
import { createHashHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { Attention, Empty, Home, Library, Title } from './pages.tsx';
import { Shell } from './shell.tsx';

const root = createRootRoute({ component: Shell });
const page = (path: string, component: () => JSX.Element) => createRoute({ getParentRoute: () => root, path, component });

const routeTree = root.addChildren([
  page('/', Home),
  page('/movies', () => <Library type="movie" />),
  page('/tv', () => <Library type="tv" />),
  page('/music', () => <Library type="music" />),
  page('/title/$id', Title),
  page('/attention', Attention),
  page('/requests', () => <Empty title="Requests" body="No requests yet. When someone in your household asks for a title, it shows up here for you to approve." />),
  page('/calendar', () => <Empty title="Calendar" body="Episodes, film releases and albums you follow will be laid out here by day." />),
  page('/activity', () => <Empty title="Activity" body="Every search, grab and import will be listed here, with the reason each release was picked or skipped." />),
  page('/settings', () => <Empty title="Settings" body="Connect your Plex server, download clients and indexers here. Each one is set up once for movies, TV and music." />),
]);

// Hash history keeps deep links working under any subpath without server rewrites.
const router = createRouter({ routeTree, history: createHashHistory(), scrollRestoration: true });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
