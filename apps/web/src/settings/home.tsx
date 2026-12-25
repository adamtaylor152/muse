import { useEffect, useRef, useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { FROM_OUTSIDE, homeLayout, type HomeLayout, type HomeSection } from '../pages.tsx';
import { LoadError, Panel } from '../settings-primitives.tsx';

// Named as Home heads them, so it is plain which row each switch is for.
const ROWS: Record<HomeSection, [string, string]> = {
  continue: ['Continue watching', 'Films and episodes you stopped part way through.'],
  upnext: ['Up next', 'The next episode of each show you follow, with the day it airs.'],
  foryou: ['Picked for you', 'Titles chosen from what you have watched and rated.'],
  downloading: ['Downloading', 'What is on its way into the library now.'],
  watchlist: ['Your watchlist', 'What you saved to watch later.'],
  recommended: ['Not watched yet', 'Titles in the library you have not seen, closest to your taste first.'],
  collections: ['Collections', 'The collections on this server, each opening its own page.'],
  discover: ['Trending and popular', 'Lists you follow, and what is trending outside the library.'],
  recent: ['Recently added', 'The newest films, shows and music in the library.'],
  films: ['Films', 'Twenty films from the library, newest first.'],
  shows: ['Shows', 'Twenty shows from the library, newest first.'],
  top: ['Top rated films', 'The best rated films outside the library.'],
  genres: ['Browse by genre', 'The genres in the library, each opening a filtered list.'],
  coming: ['Coming soon', 'Films out soon, and more lists to explore.'],
};

/** Settings → Home: which rows this person's Home shows, and in what order. Saved on the server, so every device agrees. */
export function HomeRows() {
  const { data: saved, error, reload, setData } = useApi<HomeLayout | null>('/me/home');
  const { data: home } = useApi<{ libraryOnly: boolean }>('/settings/home');
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const focus = useRef<string | null>(null);
  // Every control is off while a change saves, which drops focus. It goes back once they are on again: to the control
  // that was used, or to the other arrow when the row has reached an end of the list.
  useEffect(() => {
    if (busy || !focus.current) return;
    const at = list.current?.querySelector<HTMLElement>(focus.current);
    focus.current = null;
    (at?.matches(':disabled') ? at.closest('li')?.querySelector<HTMLElement>('button[data-move]:not(:disabled)') : at)?.focus();
  }, [busy]);
  if (saved === undefined || !home) return error ? <Panel title="Rows on Home" bare><LoadError what="your Home" error={error} retry={reload} /></Panel> : null;
  const { order, isOn } = homeLayout(saved, home.libraryOnly);
  const shown = order.filter((id) => !(home.libraryOnly && FROM_OUTSIDE.includes(id)));
  const save = async (next: HomeLayout | null, said: string, then: string) => {
    focus.current = then;
    setBusy(true);
    try {
      await api('/me/home', next ? { method: 'PUT', json: next } : { method: 'DELETE' });
      setData(next);
      toast(said);
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  const hidden = saved?.hidden ?? [];
  const on = saved?.shown ?? [];
  const move = (id: HomeSection, by: -1 | 1) => {
    const next = [...order];
    const from = next.indexOf(id);
    const to = next.indexOf(shown[shown.indexOf(id) + by]!);
    next.splice(to, 0, ...next.splice(from, 1));
    void save({ order: next, hidden, shown: on }, `${ROWS[id][0]} moved ${by < 0 ? 'up' : 'down'}.`, `[data-row="${id}"] [data-move="${by < 0 ? 'up' : 'down'}"]`);
  };
  const turn = (id: HomeSection, show: boolean) => {
    const without = (ids: HomeSection[]) => ids.filter((x) => x !== id);
    void save({ order, hidden: show ? without(hidden) : [...without(hidden), id], shown: show ? [...without(on), id] : without(on) },
      show ? `${ROWS[id][0]} is on Home.` : `${ROWS[id][0]} is off Home.`, `[data-row="${id}"] input`);
  };
  return (
    <Panel title="Rows on Home" bare
      actions={saved ? <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void save(null, 'Home is back to the usual rows.', 'input')}>Use the usual rows</button> : undefined}>
      <p className="settings-note">A row with nothing in it is left off Home until it has something to show.</p>
      <ol className="home-rows" ref={list}>
        {shown.map((id, i) => {
          const [name, what] = ROWS[id];
          return (
            <li key={id} data-row={id} className={isOn(id) ? undefined : 'is-off'}>
              <span className="home-rows-n" aria-hidden="true">{i + 1}</span>
              <span className="home-rows-main"><span className="setting-row-title">{name}</span><small>{what}</small></span>
              <span className="row-actions">
                <button type="button" data-move="up" className="pill pill-glass pill-sm" aria-label={`Move ${name} up`} disabled={busy || i === 0} onClick={() => move(id, -1)}>Up</button>
                <button type="button" data-move="down" className="pill pill-glass pill-sm" aria-label={`Move ${name} down`} disabled={busy || i === shown.length - 1} onClick={() => move(id, 1)}>Down</button>
              </span>
              <span className="switch"><input type="checkbox" role="switch" aria-label={`Show ${name} on Home`} checked={isOn(id)} disabled={busy} onChange={(e) => turn(id, e.target.checked)} /></span>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}
