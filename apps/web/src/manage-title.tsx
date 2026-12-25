// Looking after one film or show from its own page: put a wrong match right, change the details Muse shows and keep
// them through a refresh, pick the poster and backdrop, and send a misfiled file to the title it belongs to.
import { useEffect, useState, type ReactNode } from 'react';
import { api, useApi } from './api.ts';
import { tmdbImg } from './data.ts';
import { reloadLibrary, toast, type CustomDetails, type Entry, type IndexEntry } from './library.ts';
import { Identify } from './work.tsx';

type Art = { url: string; preview: string };
const pathOf = (url: string) => url.slice(url.lastIndexOf('/')); // the catalogue's own name for the picture

/** One of the fields an admin can set. `locked` is whether their value is the one kept. */
function Field({ label, locked, onUnlock, children }: { label: string; locked: boolean; onUnlock: () => void; children: ReactNode }) {
  return (
    <div className="manage-field">
      <label>{label}{children}</label>
      {locked
        ? <p className="manage-kept"><span className="manage-dot" aria-hidden="true" />Yours, kept when the title is refreshed. <button type="button" className="link-btn" onClick={onUnlock}>Use the catalogue’s {label.toLowerCase()}</button></p>
        : <p className="muted">From the catalogue. Change it and yours is kept instead.</p>}
    </div>
  );
}

export function EditDetails({ entry, onChanged }: { entry: Entry; onChanged: () => void }) {
  const own = entry.custom ?? {};
  const [title, setTitle] = useState(entry.title);
  const [year, setYear] = useState(entry.year ? String(entry.year) : '');
  const [overview, setOverview] = useState(entry.overview ?? '');
  // A field that changed on the server (saved, or back to the catalogue's) is shown as it is now; the others keep what is being typed.
  useEffect(() => setTitle(entry.title), [entry.title]);
  useEffect(() => setYear(entry.year ? String(entry.year) : ''), [entry.year]);
  useEffect(() => setOverview(entry.overview ?? ''), [entry.overview]);
  const [busy, setBusy] = useState(false);
  const { data: art } = useApi<{ tmdb: { posters: Art[]; arts: Art[] } }>(`/works/${entry.id}/plex-artwork`);

  const send = async (custom: { [K in keyof CustomDetails]?: CustomDetails[K] | null }, done: string) => {
    setBusy(true);
    try {
      await api(`/works/${entry.id}`, { method: 'PATCH', json: { custom } });
      toast(done);
      onChanged();
      void reloadLibrary();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const changed: CustomDetails = {
    ...(title.trim() && title.trim() !== entry.title ? { title: title.trim() } : {}),
    ...(Number(year) && Number(year) !== entry.year ? { year: Number(year) } : {}),
    ...(overview.trim() && overview.trim() !== (entry.overview ?? '') ? { overview: overview.trim() } : {}),
  };
  const refresh = async () => {
    setBusy(true);
    try {
      await api(`/works/${entry.id}/refresh`, { method: 'POST' });
      toast(`Refreshed ${entry.title} from the catalogue.`);
      onChanged();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const pictures = (label: string, key: 'poster_path' | 'backdrop_path', list: Art[] | undefined, current: string | null | undefined) => (
    <div className="manage-field">
      <h4>{label}</h4>
      {!art ? <p className="muted">Looking for pictures…</p> : !list?.length ? <p className="muted">The catalogue has no other {label.toLowerCase()} for this title.</p> : (
        <ul className={`manage-art manage-art-${key === 'poster_path' ? 'poster' : 'backdrop'}`}>
          {list.map((a, i) => {
            const chosen = current === pathOf(a.url);
            return (
              <li key={a.url}>
                <button type="button" aria-pressed={chosen} aria-label={`${label} ${i + 1}${chosen ? ', in use' : ''}`} disabled={busy} onClick={() => void send({ [key]: pathOf(a.url) }, `${label} changed. It is kept when the title is refreshed.`)}>
                  <img src={key === 'poster_path' ? a.preview : tmdbImg('w500', pathOf(a.url))} alt="" loading="lazy" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {own[key] && <p className="manage-kept"><span className="manage-dot" aria-hidden="true" />Your choice, kept when the title is refreshed. <button type="button" className="link-btn" onClick={() => void send({ [key]: null }, `${label} is the catalogue’s again.`)}>Use the catalogue’s</button></p>}
    </div>
  );

  return (
    <div className="manage">
      <section>
        <h3>Catalogue match</h3>
        <p className="muted">{entry.tmdbId ? 'Details, artwork and episodes come from the catalogue entry this title is matched to. If that is the wrong film or show, search for the right one and pick it.' : 'This title has no catalogue match yet. Search for it and pick the right one.'}</p>
        <Identify workId={entry.id} title={entry.title} kind={entry.kind} />
        {entry.tmdbId && <p><button type="button" className="pill pill-glass" disabled={busy} onClick={() => void refresh()}>Refresh from the catalogue</button></p>}
      </section>
      <section>
        <h3>Details</h3>
        <form onSubmit={(ev) => { ev.preventDefault(); if (Object.keys(changed).length) void send(changed, 'Saved. Your details are kept when the title is refreshed.'); }}>
          <Field label="Title" locked={'title' in own} onUnlock={() => void send({ title: null }, 'The title is the catalogue’s again.')}>
            <input value={title} maxLength={300} onChange={(ev) => setTitle(ev.target.value)} />
          </Field>
          <Field label="Year" locked={'year' in own} onUnlock={() => void send({ year: null }, 'The year is the catalogue’s again.')}>
            <input className="manage-year" inputMode="numeric" pattern="\d{4}" value={year} onChange={(ev) => setYear(ev.target.value)} />
          </Field>
          <Field label="Overview" locked={'overview' in own} onUnlock={() => void send({ overview: null }, 'The overview is the catalogue’s again.')}>
            <textarea rows={5} maxLength={4000} value={overview} onChange={(ev) => setOverview(ev.target.value)} />
          </Field>
          <p className="muted">The title and year are also used for the names of folders and files Muse 360 adds or renames from now on. Releases are still searched for by the catalogue’s title.</p>
          <p><button className="pill pill-white" disabled={busy || !Object.keys(changed).length}>Save details</button></p>
        </form>
      </section>
      <section>
        <h3>Artwork</h3>
        {pictures('Poster', 'poster_path', art?.tmdb.posters, own.poster_path)}
        {pictures('Backdrop', 'backdrop_path', art?.tmdb.arts, own.backdrop_path)}
      </section>
    </div>
  );
}

/** A file filed under the wrong title: say which film or show it is, and Muse moves it there. */
export function MoveFile({ fileId, name, from, onMoved }: { fileId: string; name: string; from: string; onMoved: () => void }) {
  const { data: index } = useApi<IndexEntry[]>('/library/index');
  const titles = (index ?? []).filter((t) => (t.kind === 'movie' || t.kind === 'series') && t.id !== from);
  const label = (t: IndexEntry) => `${t.title}${t.year ? ` (${t.year})` : ''}${t.kind === 'series' ? ', show' : ''}`;
  const [text, setText] = useState('');
  const [season, setSeason] = useState('1');
  const [episode, setEpisode] = useState('');
  const to = titles.find((t) => label(t) === text);
  const ready = to && (to.kind === 'movie' || Number(episode) > 0);
  const move = async () => {
    if (!to) return;
    try {
      await api(`/files/${fileId}/move`, { json: { workId: to.id, ...(to.kind === 'series' ? { season: Number(season) || 0, episodes: [Number(episode)] } : {}) } });
      toast(`Moving ${name} to ${to.title}.`);
      onMoved();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <form className="manage" onSubmit={(ev) => { ev.preventDefault(); void move(); }}>
      <p className="muted">{name} is moved into the other title’s folder and named like its other files. A title that already has a copy keeps it: the move is refused, and nothing is replaced.</p>
      <div className="manage-field">
        <label>Film or show it belongs to
          <input list="move-file-titles" value={text} onChange={(ev) => setText(ev.target.value)} placeholder="Start typing a title in your library" autoFocus />
        </label>
        <datalist id="move-file-titles">{titles.map((t) => <option key={t.id} value={label(t)} />)}</datalist>
        {text && !to && <p className="muted">Pick a title from the list. One that is not in your library yet has to be added first.</p>}
      </div>
      {to?.kind === 'series' && (
        <div className="manage-pair">
          <label>Season<input className="manage-year" inputMode="numeric" value={season} onChange={(ev) => setSeason(ev.target.value)} /></label>
          <label>Episode<input className="manage-year" inputMode="numeric" value={episode} onChange={(ev) => setEpisode(ev.target.value)} /></label>
        </div>
      )}
      <p><button className="pill pill-white" disabled={!ready}>Move the file</button></p>
    </form>
  );
}
