import { useId, useState } from 'react';
import { api, useApi } from '../api.ts';
import { reloadLibrary, toast } from '../library.ts';
import { useFocusBack } from '../ui.tsx';
import { Empty, Form, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from '../settings-primitives.tsx';

// ---------- Libraries: named groups of folders of one kind ----------
type Kind = 'movie' | 'series' | 'music';
type Analysis = 'never' | 'scheduled' | 'added';
type Options = { showOnHome?: boolean; showInSearch?: boolean; scan?: 'live' | 'periodic' | 'manual'; previews?: Analysis; markers?: Analysis };
type Library = { id: string; name: string; kind: Kind; isDefault: boolean; works: number; options?: Options; folders?: { id: string; path: string }[] };
const KINDS: [Kind, string][] = [['movie', 'Movies'], ['series', 'TV shows'], ['music', 'Music']];
const NOUN: Record<Kind, string> = { movie: 'movies', series: 'TV shows', music: 'music' };
const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** One folder of a library, with the libraries it could move to. */
function FolderLine({ folder, library, others, done }: { folder: { id: string; path: string }; library: Library; others: Library[]; done: () => void }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [to, setTo] = useState('');
  const move = async (libraryId: string) => {
    const to = others.find((l) => l.id === libraryId);
    if (!to) return;
    setBusy(true);
    try {
      await api(`/root-folders/${folder.id}`, { method: 'PATCH', json: { libraryId } });
      toast(`Moved ${folder.path} to ${to.name}.`);
      done();
    } catch (e) {
      toast((e as Error).message);
      done(); // the list may be out of date: a library removed elsewhere, say
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="library-folder">
      <code>{folder.path}</code>
      {others.length > 0 && (
        <>
          <label className="sr-only" htmlFor={id}>Move {folder.path} from {library.name} to another library</label>
          <span className="library-move">
            <select id={id} value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">Move to…</option>
              {others.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
            <button type="button" className="pill pill-glass pill-sm" disabled={!to || busy} onClick={() => void move(to)}>{busy ? 'Moving…' : 'Move'}</button>
          </span>
        </>
      )}
    </li>
  );
}

const SCAN: [NonNullable<Options['scan']>, string][] = [['live', 'As soon as files change'], ['periodic', 'Only with the regular scan'], ['manual', 'Only when I scan it']];

const ANALYSIS: [Analysis, string][] = [['scheduled', 'With the regular task'], ['added', 'With the task, and when added'], ['never', 'Never']];
const isAnalysis = (v: unknown): v is Analysis => ANALYSIS.some(([a]) => a === v);

/** How one library behaves. Each choice is saved as it is made. */
function LibraryOptions({ library, done }: { library: Library; done: () => void }) {
  const options = library.options ?? {};
  const [busy, setBusy] = useState(false);
  const save = async (change: Options, said: string) => {
    // The whole object is replaced, so send what is there now; a value from before these were checked is left behind.
    const { showOnHome, showInSearch, scan, previews, markers, ...rest } = options;
    const kept = { ...(typeof showOnHome === 'boolean' && { showOnHome }), ...(typeof showInSearch === 'boolean' && { showInSearch }), ...(SCAN.some(([v]) => v === scan) && { scan }), ...(isAnalysis(previews) && { previews }), ...(isAnalysis(markers) && { markers }) };
    setBusy(true);
    try {
      await api(`/libraries/${library.id}`, { method: 'PATCH', json: { options: { ...rest, ...kept, ...change } } });
      toast(said);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
      done();
    }
  };
  const analysis = (key: 'previews' | 'markers', label: string, hint: string, noun: string) => (
    <SettingRow label={label} hint={`${hint} The task’s hours are under Health and tasks.`}
      control={(ids) => (
        <select {...ids} value={options[key] ?? 'scheduled'} disabled={busy} onChange={(e) => void save({ [key]: e.target.value }, {
          never: `${library.name} gets no new ${noun}.`, scheduled: `${library.name} gets its ${noun} with the regular task.`, added: `${library.name} gets its ${noun} as titles are added.`,
        }[e.target.value as Analysis])}>
          {ANALYSIS.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
        </select>
      )} />
  );
  return (
    <div className="settings-list">
      <SettingSwitch label="Show on Home" hint="Its titles appear in Recently added, in the Films and Shows rows and among suggestions. What someone is part way through, episodes coming up and collections stay on Home either way."
        checked={options.showOnHome !== false} disabled={busy} onChange={(on) => void save({ showOnHome: on }, on ? `${library.name} is on Home.` : `${library.name} is off Home.`)} />
      <SettingSwitch label="Show in search" hint="When off, the search box and Muse’s own apps leave its titles out. They are still there when you browse the library. To keep someone out of a library altogether, set what they can see under People."
        checked={options.showInSearch !== false} disabled={busy} onChange={(on) => void save({ showInSearch: on }, on ? `${library.name} is in search.` : `${library.name} is left out of search.`)} />
      <SettingRow label="Look for new files" hint="The regular scan is under Health and tasks. Scanning by hand always works, whatever is chosen here."
        control={(ids) => (
          <select {...ids} value={options.scan ?? 'live'} disabled={busy} onChange={(e) => void save({ scan: e.target.value as Options['scan'] }, { live: `${library.name} is scanned as soon as files change.`, periodic: `${library.name} is scanned with the regular scan only.`, manual: `${library.name} is scanned only when you scan it.` }[e.target.value as NonNullable<Options['scan']>])}>
            {SCAN.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        )} />
      {library.kind !== 'music' && analysis('previews', 'Seek and chapter pictures', 'The small pictures over the seek bar and beside each chapter. Making them reads every file once. Those already made stay.', 'pictures')}
      {library.kind === 'series' && analysis('markers', 'Find intros and credits', 'Listens to each season’s episodes for the parts they share, for Skip intro and the next episode. Those already found stay.', 'intros and credits')}
    </div>
  );
}

export function Libraries() {
  const { data, error, reload } = useApi<Library[]>('/libraries', ['activity']);
  // Titles with no folder belong to no library; the count comes from the same filter the library pages use.
  const noFolder = (type: string) => `/library/page?type=${type}&rootFolderId=none&limit=1`;
  const movies = useApi<{ total: number }>(noFolder('movie'), ['activity']);
  const shows = useApi<{ total: number }>(noFolder('tv'), ['activity']);
  const music = useApi<{ total: number }>(noFolder('music'), ['activity']);
  const loose = [{ label: 'Movies', href: '#/movies', n: movies.data?.total ?? 0 }, { label: 'TV', href: '#/tv', n: shows.data?.total ?? 0 }, { label: 'Music', href: '#/music', n: music.data?.total ?? 0 }].filter((x) => x.n > 0);
  const looseTotal = loose.reduce((n, x) => n + x.n, 0);
  const [open, setOpen] = useState<{ form: 'new' } | { form: 'rename' | 'folder' | 'options'; id: string }>();
  useFocusBack(open ? `${open.form}:${'id' in open ? open.id : ''}` : false);
  const refresh = () => { reload(); void reloadLibrary(); };
  const done = () => { setOpen(undefined); refresh(); };
  const toggle = (form: 'rename' | 'folder' | 'options', id: string) => setOpen(open && open.form === form && open.id === id ? undefined : { form, id });

  const remove = async (l: Library) => {
    if (!confirm(`Remove the library “${l.name}”? Its titles and files are not touched.`)) return;
    try {
      await api(`/libraries/${l.id}`, { method: 'DELETE' });
      toast(`Removed ${l.name}.`);
      done();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <Panel
      title="Libraries" bare
      actions={open?.form !== 'new' && <button className="pill pill-white" onClick={() => setOpen({ form: 'new' })}>Add a library</button>}
    >
      {open?.form === 'new' && (
        <div className="settings-subcard">
          <strong>Add a library</strong>
          <Form
            submit="Add library"
            onCancel={() => setOpen(undefined)}
            fields={[
              { name: 'name', label: 'Name', placeholder: 'Family films', required: true },
              { name: 'kind', label: 'Holds', type: 'select', options: KINDS, hint: 'This cannot be changed later: a library’s folders are scanned as this kind.' },
            ]}
            onSubmit={async (v) => { await api('/libraries', { json: { name: v.name!.trim(), kind: v.kind || 'movie' } }); toast(`Added ${v.name!.trim()}. Add a folder to it next.`); done(); }}
          />
        </div>
      )}
      {!data ? (error ? <LoadError what="your libraries" error={error} retry={reload} /> : null) : KINDS.map(([kind, label]) => {
        const libs = data.filter((l) => l.kind === kind);
        // Kind headings are all there or all gone: they group nothing when every kind has at most its one library of that name.
        const headings = KINDS.some(([k, name]) => data.some((l) => l.kind === k && l.name !== name));
        return (
          <div key={kind} className="settings-stack">
            {headings && <h4 className="settings-subhead">{label}</h4>}
            {libs.length === 0 ? <Empty>No {NOUN[kind]} library yet. One is made when you add a folder of this kind.</Empty> : (
              <ul className="rows" aria-label={`${label} libraries`}>
                {libs.map((l) => {
                  const folders = l.folders ?? [];
                  const others = libs.filter((o) => o.id !== l.id);
                  return (
                    <li key={l.id} className="row library-row">
                      <div className="row-main">
                        <span className="row-title">
                          {l.name}
                          {l.isDefault && <StatusPill tone="info">Default</StatusPill>}
                        </span>
                        <small className="muted">
                          {count(l.works, 'title', 'titles')} in {count(folders.length, 'folder', 'folders')}
                          {l.isDefault && '. Folders added without choosing a library go here.'}
                          {(l.options?.showOnHome === false || l.options?.showInSearch === false) && `${l.isDefault ? '' : '.'} Left out of ${[l.options.showOnHome === false && 'Home', l.options.showInSearch === false && 'search'].filter(Boolean).join(' and ')}.`}
                        </small>
                      </div>
                      <div className="row-actions">
                        <button className="pill pill-glass pill-sm" aria-expanded={open?.form === 'folder' && open.id === l.id} onClick={() => toggle('folder', l.id)}>Add a folder</button>
                        <button className="pill pill-glass pill-sm" aria-expanded={open?.form === 'options' && open.id === l.id} onClick={() => toggle('options', l.id)}>Options</button>
                        <button className="pill pill-glass pill-sm" aria-expanded={open?.form === 'rename' && open.id === l.id} onClick={() => toggle('rename', l.id)}>Rename</button>
                        {/* The server refuses to remove a library that still has folders, so say so instead of offering it. */}
                        {folders.length === 0 && <button className="pill pill-glass pill-sm pill-danger" onClick={() => void remove(l)}>Remove</button>}
                      </div>
                      {folders.length > 0 ? (
                        <ul className="library-folders" aria-label={`Folders in ${l.name}`}>
                          {folders.map((f) => <FolderLine key={f.id} folder={f} library={l} others={others} done={refresh} />)}
                        </ul>
                      ) : (
                        <p className="settings-note library-wide">No folders yet, so nothing is scanned into this library.</p>
                      )}
                      {folders.length > 0 && !l.isDefault && <p className="settings-note library-wide">To remove this library, move its folders to another one first.</p>}
                      {open && open.form !== 'new' && open.id === l.id && (
                        <div className="settings-subcard library-wide">
                          {open.form === 'options' ? <LibraryOptions key={l.id} library={l} done={refresh} /> : open.form === 'rename' ? (
                            <Form
                              key="rename"
                              submit="Rename"
                              onCancel={() => setOpen(undefined)}
                              initial={{ name: l.name }}
                              fields={[{ name: 'name', label: 'Name', required: true }]}
                              onSubmit={async (v) => { await api(`/libraries/${l.id}`, { method: 'PATCH', json: { name: v.name!.trim() } }); toast(`Renamed to ${v.name!.trim()}.`); done(); }}
                            />
                          ) : (
                            <Form
                              key="folder"
                              submit="Add folder"
                              onCancel={() => setOpen(undefined)}
                              fields={[{ name: 'path', label: 'Folder', placeholder: '/media/family-films', required: true, mono: true, hint: `The full path as Muse 360 sees it. It is scanned as ${NOUN[kind]} straight away.` }]}
                              onSubmit={async (v) => { await api('/root-folders', { json: { path: v.path, kind, libraryId: l.id } }); toast(`Added ${v.path} to ${l.name}. Scanning it now.`); done(); }}
                            />
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
      {looseTotal > 0 && (
        <div className="callout callout-warn">
          <p>
            <strong>{count(looseTotal, 'title is', 'titles are')} in no library.</strong> A title joins a library through its folder, and {looseTotal === 1 ? 'this one has' : 'these have'} none yet.
            Open {loose.map((x, i) => <span key={x.href}>{i > 0 && (i === loose.length - 1 ? ' or ' : ', ')}<a href={x.href}>{x.label}</a> ({x.n.toLocaleString()})</span>)}, filter by “No root folder”, select the titles and choose a folder for them.
          </p>
        </div>
      )}
    </Panel>
  );
}

/** Whether Home is built from the household's own titles or from what is trending elsewhere. */
export function HomeScreen() {
  const { data, error, reload, setData } = useApi<{ libraryOnly: boolean }>('/settings/home');
  const [saving, setSaving] = useState(false);
  const set = async (libraryOnly: boolean) => {
    setSaving(true);
    try {
      setData(await api<{ libraryOnly: boolean }>('/settings/home', { method: 'PUT', json: { libraryOnly } }));
      toast(libraryOnly ? 'Home now shows titles from your libraries.' : 'Home now shows what is trending too.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Panel title="Home screen">
      {!data ? (error ? <LoadError what="the Home screen setting" error={error} retry={reload} /> : null) : (
        <div className="settings-list">
          <SettingSwitch
            name="homeLibraryOnly" label="Build Home from your libraries"
            hint="The featured titles and the rows on Home come from films and shows you have. When off, Home also shows what is trending, popular and coming soon elsewhere."
            checked={data.libraryOnly} disabled={saving} onChange={(on) => void set(on)}
          />
        </div>
      )}
    </Panel>
  );
}
