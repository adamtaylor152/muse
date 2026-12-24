import { useRef, useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { homeLayout, type HomeLayout, type HomeSection } from '../pages.tsx';
import { LoadError, Panel } from '../settings-primitives.tsx';

const ROWS: Record<HomeSection, [string, string]> = {
  continue: ['Continue watching', 'Films and episodes you stopped part way through.'],
  upnext: ['Up next', 'The next episode of each show you follow, with the day it airs.'],
  foryou: ['For you', 'Titles picked from what you have watched and rated.'],
  downloading: ['Downloading', 'What is on its way into the library now.'],
  watchlist: ['Watchlist', 'What you saved to watch later.'],
  recommended: ['Recommended', 'Titles in the library close to the ones you rated highly.'],
  collections: ['Collections', 'The collections on this server, each opening its own page.'],
  recent: ['Recently added', 'The newest films, shows and music in the library.'],
  films: ['Films', 'Twenty films from the library, newest first.'],
  shows: ['Shows', 'Twenty shows from the library, newest first.'],
  discover: ['Trending and coming soon', 'Lists you follow, and what is trending, popular and coming soon outside the library.'],
};

/** Settings → Home: which rows this person's Home shows, and in what order. Saved on the server, so every device agrees. */
export function HomeRows() {
  const { data: saved, error, reload } = useApi<HomeLayout | null>('/me/home');
  const { data: home } = useApi<{ libraryOnly: boolean }>('/settings/home');
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  if (saved === undefined || !home) return error ? <Panel title="Rows on Home" bare><LoadError what="your Home" error={error} retry={reload} /></Panel> : null;
  const layout = homeLayout(saved, home.libraryOnly);
  // With Home built from the library alone (an admin's choice), the row from outside it is never drawn, so it is not offered.
  const shown = layout.order.filter((id) => id !== 'discover' || !home.libraryOnly);
  const save = async (next: HomeLayout | null, said: string, focus?: [HomeSection, 'up' | 'down']) => {
    setBusy(true);
    try {
      await api('/me/home', next ? { method: 'PUT', json: next } : { method: 'DELETE' });
      await reload();
      toast(said);
      // The row is redrawn in its new place: focus follows the button that moved it, or its neighbour at either end.
      if (focus) requestAnimationFrame(() => {
        const row = list.current?.querySelector(`[data-row="${focus[0]}"]`);
        (row?.querySelector<HTMLButtonElement>(`button[data-move="${focus[1]}"]:not(:disabled)`) ?? row?.querySelector<HTMLButtonElement>('button[data-move]:not(:disabled)'))?.focus();
      });
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  const move = (id: HomeSection, by: -1 | 1) => {
    const order = [...layout.order];
    const from = order.indexOf(id);
    const to = order.indexOf(shown[shown.indexOf(id) + by]!);
    order.splice(to, 0, ...order.splice(from, 1));
    void save({ order, hidden: layout.hidden }, `${ROWS[id][0]} moved ${by < 0 ? 'up' : 'down'}.`, [id, by < 0 ? 'up' : 'down']);
  };
  return (
    <Panel title="Rows on Home" bare
      actions={saved ? <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void save(null, 'Home is back to the usual rows.')}>Use the usual rows</button> : undefined}>
      <p className="settings-note">A row with nothing in it is left off Home until it has something to show. Needs attention and the genre links stay where they are.</p>
      <ol className="home-rows" ref={list}>
        {shown.map((id, i) => {
          const [name, what] = ROWS[id];
          const on = !layout.hidden.includes(id);
          return (
            <li key={id} data-row={id} className={on ? undefined : 'is-off'}>
              <span className="home-rows-n" aria-hidden="true">{i + 1}</span>
              <span className="home-rows-main"><span className="setting-row-title">{name}</span><small>{what}</small></span>
              <span className="row-actions">
              <button type="button" data-move="up" className="pill pill-glass pill-sm" aria-label={`Move ${name} up`} disabled={busy || i === 0} onClick={() => move(id, -1)}>Up</button>
              <button type="button" data-move="down" className="pill pill-glass pill-sm" aria-label={`Move ${name} down`} disabled={busy || i === shown.length - 1} onClick={() => move(id, 1)}>Down</button>
              </span>
              <span className="switch"><input type="checkbox" role="switch" aria-label={`Show ${name} on Home`} checked={on} disabled={busy}
                onChange={(e) => void save({ order: layout.order, hidden: e.target.checked ? layout.hidden.filter((h) => h !== id) : [...layout.hidden, id] }, e.target.checked ? `${name} is on Home.` : `${name} is off Home.`)} /></span>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}
