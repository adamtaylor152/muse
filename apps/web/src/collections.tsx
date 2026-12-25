// Collections (shared by the household) and playlists (each person's own), browsed and played in Muse.
// The server decides which titles a person may see inside them; these pages show what it returns.
import './collections.css';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { tmdbImg, type Item } from './data.ts';
import { toast, type Entry } from './library.ts';
import { playLink, setQueue, shuffled, type QueueItem } from './play-queue.tsx';
import { Icon, PosterCard, useFocusBack } from './ui.tsx';

type Member = { id: string; kind: 'movie' | 'series'; title: string; year: number | null; posterPath: string | null; tmdbId: string | null; playable: boolean };
type Summary = { id: string; source: 'manual' | 'rules' | 'list'; name: string; description: string | null; count: number; posters: string[]; editable: boolean; sort: string };
type Collection = Summary & { items: Member[] };
type PlaylistSummary = { id: string; name: string; updatedAt: string; count: number; posters: string[] };
type PlaylistItem = Member & { itemId: string; unit: { id: string; season: number; episode: number; title: string | null } | null };
type Playlist = PlaylistSummary & { items: PlaylistItem[] };

const titles = (n: number) => (n === 1 ? '1 title' : `${n} titles`);
const SOURCE: Record<Summary['source'], string> = { manual: '', rules: 'Filled by rules', list: 'From a list you follow' };
const SORTS = [['manual', 'The order I set'], ['title', 'Title'], ['year', 'Year'], ['added', 'Newest addition first']] as const;
const episodeLabel = (u: NonNullable<PlaylistItem['unit']>) => `S${u.season} E${u.episode}${u.title ? ` ${u.title}` : ''}`;

const toItem = (m: Member): Item => ({
  id: `${m.kind === 'movie' ? 'movie' : 'tv'}-${m.tmdbId ?? m.id}`, workId: m.id, type: m.kind === 'movie' ? 'movie' : 'tv', title: m.title, overview: '', status: 'none',
  ...(m.tmdbId ? { tmdbId: Number(m.tmdbId) } : {}), ...(m.year ? { year: m.year } : {}), ...(m.posterPath ? { poster: tmdbImg('w500', m.posterPath) } : {}),
});

/** Starts the player on a run of titles; the ones Muse has no file for are left out. */
function usePlayAll() {
  const navigate = useNavigate();
  return (name: string, items: (QueueItem & { playable: boolean })[], from = 0) => {
    const ready = items.filter((i) => i.playable).map(({ playable: _playable, ...i }) => i);
    const start = items.slice(0, from).filter((i) => i.playable).length;
    if (!ready[start]) return toast('Muse has no file to play for these yet.');
    setQueue({ name, items: ready, index: start });
    void navigate(playLink(ready[start]));
  };
}

/** Up to four of a collection's own posters, side by side: its artwork comes from what is in it. */
function Thumbs({ posters, name }: { posters: string[]; name: string }) {
  return (
    <span className="col-thumbs" aria-hidden="true">
      {posters.length ? posters.map((p) => <img key={p} src={tmdbImg('w154', p)} alt="" loading="lazy" />) : <span className="col-thumbs-none">{name.slice(0, 1).toUpperCase()}</span>}
    </span>
  );
}

function Tabs() {
  return (
    <nav className="col-tabs" aria-label="Collections and playlists">
      <Link to="/collections" activeOptions={{ exact: true }} activeProps={{ 'aria-current': 'page' }}>Collections</Link>
      <Link to="/playlists" activeOptions={{ exact: true }} activeProps={{ 'aria-current': 'page' }}>Playlists</Link>
    </nav>
  );
}

/** A name field that makes a collection or a playlist and opens it. */
function NewForm({ kind, onDone }: { kind: 'collection' | 'playlist'; onDone: () => void }) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const made = await api<{ id: string }>(kind === 'collection' ? '/collections' : '/playlists', { json: { name: name.trim() } });
      void navigate(kind === 'collection' ? { to: '/collections/$id', params: { id: made.id }, search: { edit: 1 } as never } : { to: '/playlists/$id', params: { id: made.id } });
    } catch (err) {
      toast((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <form className="inline-form col-new" onSubmit={submit}>
      <label className="field">Name<input autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder={kind === 'collection' ? 'Open films' : 'Friday night'} /></label>
      <button className="pill pill-white" disabled={!name.trim() || busy}>Make {kind}</button>
      <button type="button" className="pill pill-glass" onClick={onDone}>Cancel</button>
    </form>
  );
}

export function CollectionsPage({ tab }: { tab: 'collections' | 'playlists' }) {
  const admin = canDo(useMe(), 'admin');
  const cols = useApi<Summary[]>(tab === 'collections' ? '/collections' : null);
  const lists = useApi<PlaylistSummary[]>(tab === 'playlists' ? '/playlists' : null);
  const [adding, setAdding] = useState(false);
  useFocusBack(adding);
  const playAll = usePlayAll();
  const one = tab === 'collections' ? 'collection' : 'playlist';
  const { data, error } = tab === 'collections' ? cols : lists;
  const mayAdd = tab === 'playlists' || admin;
  const play = async (id: string, name: string) => {
    try {
      if (tab === 'collections') playAll(name, (await api<Collection>(`/collections/${id}`)).items.map((m) => ({ workId: m.id, title: m.title, playable: m.playable })));
      else playAll(name, (await api<Playlist>(`/playlists/${id}`)).items.map(queueItem));
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <div className="page col-page">
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">{tab === 'collections' ? 'Collections' : 'Playlists'}</h1>
          <p className="lede">{tab === 'collections' ? 'Films and shows grouped for everyone in the household.' : 'Your own running order of films and episodes. Only you see these.'}</p>
        </div>
        {mayAdd && !adding && <button className="pill pill-white" onClick={() => setAdding(true)}><Icon.plus /> New {one}</button>}
      </div>
      <Tabs />
      {adding && <NewForm kind={one} onDone={() => setAdding(false)} />}
      {error ? <p className="callout callout-bad" role="alert">{error}</p>
        : !data ? <p className="empty">Loading…</p>
        : !data.length ? (
          <p className="empty">
            {tab === 'collections'
              ? admin ? 'No collections yet. Make one to group a series of films, a director’s work or a marathon.' : 'No collections yet. An admin can make them.'
              : 'No playlists yet. Make one, then add films and episodes from their pages.'}
          </p>
        ) : (
          <ul className="rows col-rows">
            {data.map((c) => (
              <li key={c.id} className="row">
                <Thumbs posters={c.posters} name={c.name} />
                <div className="row-main">
                  <Link className="row-title" to={tab === 'collections' ? '/collections/$id' : '/playlists/$id'} params={{ id: c.id }}>{c.name}</Link>
                  <span className="muted row-sub">{[titles(c.count), 'source' in c && SOURCE[c.source]].filter(Boolean).join(', ')}</span>
                </div>
                {c.count > 0 && <button className="pill pill-glass" aria-label={`Play ${c.name}`} onClick={() => void play(c.id, c.name)}><Icon.play /> Play</button>}
              </li>
            ))}
          </ul>
        )}
      {tab === 'collections' && admin && (
        <p className="muted col-foot">
          A collection can also fill itself from rules, or follow a list. Set either up on <Link to="/lists">Lists</Link>. They show here too, and keep syncing to Plex, Jellyfin and Emby.
        </p>
      )}
    </div>
  );
}

const queueItem = (i: PlaylistItem) => ({ workId: i.id, unitId: i.unit?.id ?? null, title: i.title, sub: i.unit ? episodeLabel(i.unit) : null, playable: i.playable });

/** Find a film or show in the library to add. */
function TitlePicker({ has, onPick, hint }: { has: (workId: string) => boolean; onPick: (e: Entry) => Promise<void>; hint?: ReactNode }) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => { const t = setTimeout(() => setDebounced(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const { data } = useApi<Entry[]>(debounced.length >= 2 ? `/library/search?q=${encodeURIComponent(debounced)}&limit=8` : null);
  const found = data?.filter((e) => e.kind === 'movie' || e.kind === 'series');
  return (
    <div className="col-picker">
      <label className="field">Add a film or show<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search your library" /></label>
      {hint && <p className="muted">{hint}</p>}
      <p className="sr-only" role="status">{found ? (found.length ? `${found.length} ${found.length === 1 ? 'title' : 'titles'} found` : 'Nothing found') : ''}</p>
      {found && (found.length ? (
        <ul className="col-found" tabIndex={-1}>
          {found.map((e) => (
            <li key={e.id}>
              <span>{e.title}{e.year ? <small className="muted"> {e.year}</small> : null}</span>
              {has(e.id) ? <small className="muted">Already here</small> : <button className="link-btn" onClick={(ev) => {
                const b = ev.currentTarget, list = b.closest<HTMLElement>('.col-found');
                // On a collection the button gives way to "Already here": focus stays on the list, not lost and not on the search field (which would bring a phone's keyboard back).
                void Promise.resolve(onPick(e)).then(() => { if (!b.isConnected) list?.focus(); });
              }}>Add<span className="sr-only"> {e.title}</span></button>}
            </li>
          ))}
        </ul>
      ) : <p className="muted">Nothing in your library matches “{debounced}”.</p>)}
    </div>
  );
}

/** The page for one that cannot be shown: gone (or hidden from this person), or a load that failed for another reason. */
function NotThere({ what, error }: { what: 'collection' | 'playlist'; error: string }) {
  const gone = /not found/i.test(error);
  return (
    <div className="page">
      <h1 className="page-title">{gone ? `${what === 'collection' ? 'Collection' : 'Playlist'} not found` : `This ${what} could not be opened`}</h1>
      <p className="muted">
        {gone ? (what === 'collection' ? 'It may have been removed, or nothing in it is available to you. ' : 'It may have been removed. ') : `${error} `}
        {what === 'collection' ? <Link to="/collections">All collections</Link> : <Link to="/playlists">Your playlists</Link>}
      </p>
    </div>
  );
}

/** One row of an ordered list being edited. */
function OrderRow({ title, sub, poster, index, last, movable, busy = false, onMove, onRemove, children }: {
  title: string; sub?: string | null; poster: string | null; index: number; last: boolean; movable: boolean; busy?: boolean;
  onMove: (by: -1 | 1) => void; onRemove: () => void; children?: ReactNode;
}) {
  // The row is drawn in its new place once the move is saved: focus goes back to the button that moved it, or to the
  // other one when that button has reached the end of the list.
  const moved = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const b = moved.current;
    moved.current = null;
    if (!b) return;
    // Only while focus is still here or was dropped by the redraw: a move that failed must not pull focus back later.
    if (document.activeElement !== document.body && !b.parentElement?.contains(document.activeElement)) return;
    (b.disabled ? b.parentElement?.querySelector<HTMLButtonElement>('button[aria-label^="Move"]:not(:disabled)') : b)?.focus();
  }, [index]);
  return (
    <li className="row col-order-row">
      <span className="col-order-n" aria-hidden="true">{index + 1}</span>
      {poster ? <img className="row-poster" src={tmdbImg('w154', poster)} alt="" loading="lazy" /> : <span className="row-poster" aria-hidden="true" />}
      <div className="row-main">
        <span className="row-title">{title}</span>
        {sub && <span className="muted row-sub">{sub}</span>}
      </div>
      <div className="row-actions">
        {children}
        {movable && <>
          <button className="pill pill-glass" aria-label={`Move ${title} up`} disabled={index === 0} onClick={(ev) => { moved.current = ev.currentTarget; onMove(-1); }}>↑</button>
          <button className="pill pill-glass" aria-label={`Move ${title} down`} disabled={last} onClick={(ev) => { moved.current = ev.currentTarget; onMove(1); }}>↓</button>
        </>}
        <button className="pill pill-glass" disabled={busy} onClick={onRemove}>Remove<span className="sr-only"> {title}</span></button>
      </div>
    </li>
  );
}

const moved = <T,>(list: T[], i: number, by: -1 | 1) => {
  const next = [...list];
  [next[i], next[i + by]] = [next[i + by]!, next[i]!];
  return next;
};

export function CollectionPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { data: c, error, reload } = useApi<Collection>(`/collections/${id}`);
  const navigate = useNavigate();
  const playAll = usePlayAll();
  const [editing, setEditing] = useState(() => /[?&]edit=1/.test(location.hash));
  const [form, setForm] = useState<{ name: string; description: string; sort: string }>();
  // Filled once per collection and again after a save: adding or moving a title must not wipe what is being typed.
  const loaded = c?.id;
  useEffect(() => { if (c) setForm({ name: c.name, description: c.description ?? '', sort: c.sort }); }, [loaded]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false);
  if (error) return <NotThere what="collection" error={error} />;
  if (!c || !form) return <div className="page"><p className="empty">Loading…</p></div>;

  // One change at a time: the next one is worked out from the order this one leaves behind.
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); await reload(); } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  const editingNow = editing && c.editable;
  const toggleEdit = () => {
    setEditing(!editing);
    if (editing) void navigate({ to: '/collections/$id', params: { id }, replace: true }); // drops ?edit=1, so a refresh stays out of the editor
  };
  const setOrder = (ids: string[]) => run(() => api(`/collections/${id}/items`, { method: 'PUT', json: { workIds: ids } }));
  const ids = c.items.map((m) => m.id);
  const dirty = form.name.trim() !== c.name || form.description.trim() !== (c.description ?? '') || form.sort !== c.sort;
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (form.name.trim()) void run(() => api(`/collections/${id}`, { method: 'PATCH', json: { name: form.name.trim(), description: form.description.trim() || null, sort: form.sort } }));
    // What was saved is what the form holds, so it stays as typed.
  };
  const remove = async () => {
    if (!window.confirm(`Remove the collection “${c.name}”? The films and shows in it stay in your library.`)) return;
    try { await api(`/collections/${id}`, { method: 'DELETE' }); void navigate({ to: '/collections' }); } catch (e) { toast((e as Error).message); }
  };
  return (
    <div className="page col-page">
      <p className="col-crumb"><Link to="/collections">Collections</Link></p>
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">{c.name}</h1>
          {c.description && <p className="col-description">{c.description}</p>}
          <p className="muted">{[titles(c.count), SOURCE[c.source]].filter(Boolean).join(', ')}</p>
        </div>
        <div className="col-actions">
          {c.items.some((m) => m.playable) && (
            <button className="pill pill-white" onClick={() => playAll(c.name, c.items.map((m) => ({ workId: m.id, title: m.title, playable: m.playable })))}><Icon.play /> Play all</button>
          )}
          {c.items.filter((m) => m.playable).length > 1 && <button className="pill pill-glass" onClick={() => playAll(c.name, shuffled(c.items.map((m) => ({ workId: m.id, title: m.title, playable: m.playable }))))}>Shuffle</button>}
          {c.editable && <button className="pill pill-glass" onClick={toggleEdit}>{editingNow ? 'Done' : 'Edit'}</button>}
        </div>
      </div>

      {!editingNow ? (
        c.items.length ? <div className="grid">{c.items.map((m) => <PosterCard key={m.id} item={toItem(m)} />)}</div>
          : <p className="empty">{c.editable ? 'Nothing in this collection yet. Choose Edit to add films and shows.' : 'Nothing in this collection yet.'}</p>
      ) : (
        <div className="col-edit">
          <form className="col-details" onSubmit={save}>
            <label className="field">Name<input value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
            <label className="field">Description<textarea rows={2} maxLength={1000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            <label className="field">Order
              <select value={form.sort} onChange={(e) => setForm({ ...form, sort: e.target.value })}>{SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            </label>
            <button className="pill pill-white" disabled={!dirty || !form.name.trim()}>Save</button>
          </form>
          <TitlePicker has={(w) => ids.includes(w)} onPick={(e) => run(() => api(`/collections/${id}/items`, { json: { workId: e.id } }))} />
          {c.items.length > 0 && (
            <ol className="rows col-order">
              {c.items.map((m, i) => (
                <OrderRow key={m.id} title={m.title} sub={m.year ? String(m.year) : null} poster={m.posterPath} index={i} last={i === c.items.length - 1} movable={c.sort === 'manual'} busy={busy}
                  onMove={(by) => void setOrder(moved(ids, i, by))} onRemove={() => void run(() => api(`/collections/${id}/items/${m.id}`, { method: 'DELETE' }))} />
              ))}
            </ol>
          )}
          {c.sort !== 'manual' && c.items.length > 1 && <p className="muted">To arrange these by hand, set Order to “The order I set” and save.</p>}
          <p><button className="link-btn col-danger" onClick={() => void remove()}>Remove this collection</button></p>
        </div>
      )}
    </div>
  );
}

export function PlaylistPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const { data: p, error, reload } = useApi<Playlist>(`/playlists/${id}`);
  const navigate = useNavigate();
  const playAll = usePlayAll();
  const [name, setName] = useState<string>();
  useFocusBack(name !== undefined);
  const [busy, setBusy] = useState(false);
  if (error) return <NotThere what="playlist" error={error} />;
  if (!p) return <div className="page"><p className="empty">Loading…</p></div>;

  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); await reload(); } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  const itemIds = p.items.map((i) => i.itemId);
  const setOrder = (order: string[]) => run(() => api(`/playlists/${id}/items`, { method: 'PUT', json: { itemIds: order } }));
  const rename = (e: FormEvent) => {
    e.preventDefault();
    if (name?.trim()) void run(async () => { await api(`/playlists/${id}`, { method: 'PATCH', json: { name: name.trim() } }); setName(undefined); });
  };
  const remove = async () => {
    if (!window.confirm(`Remove the playlist “${p.name}”?`)) return;
    try { await api(`/playlists/${id}`, { method: 'DELETE' }); void navigate({ to: '/playlists' }); } catch (e) { toast((e as Error).message); }
  };
  return (
    <div className="page col-page">
      <p className="col-crumb"><Link to="/playlists">Playlists</Link></p>
      <div className="page-head">
        <div className="page-title-block">
          {name === undefined ? <h1 className="page-title">{p.name}</h1> : (
            <form className="inline-form" onSubmit={rename}>
              <label className="field">Name<input autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
              <button className="pill pill-white" disabled={!name.trim()}>Save</button>
              <button type="button" className="pill pill-glass" onClick={() => setName(undefined)}>Cancel</button>
            </form>
          )}
          <p className="muted">{titles(p.count)}, in the order they play. Only you see this.</p>
        </div>
        <div className="col-actions">
          {p.items.some((i) => i.playable) && <button className="pill pill-white" onClick={() => playAll(p.name, p.items.map(queueItem))}><Icon.play /> Play</button>}
          {p.items.filter((i) => i.playable).length > 1 && <button className="pill pill-glass" onClick={() => playAll(p.name, shuffled(p.items.map(queueItem)))}>Shuffle</button>}
          {name === undefined && <button className="pill pill-glass" onClick={() => setName(p.name)}>Rename</button>}
        </div>
      </div>
      {p.items.length ? (
        <ol className="rows col-order">
          {p.items.map((it, i) => (
            <OrderRow key={it.itemId} title={it.title} sub={it.unit ? episodeLabel(it.unit) : it.kind === 'series' ? 'Your next episode' : it.year ? String(it.year) : null}
              poster={it.posterPath} index={i} last={i === p.items.length - 1} movable
              onMove={(by) => void setOrder(moved(itemIds, i, by))} onRemove={() => void setOrder(itemIds.filter((x) => x !== it.itemId))}>
              {it.playable
                ? <button className="pill pill-glass" aria-label={`Play from ${it.title}`} onClick={() => playAll(p.name, p.items.map(queueItem), i)}><Icon.play /></button>
                : <small className="muted">No file yet</small>}
            </OrderRow>
          ))}
        </ol>
      ) : <p className="empty">Nothing in this playlist yet. Add a film or show below, or use Add to on any film, show or episode.</p>}
      <TitlePicker has={() => false} onPick={(e) => run(() => api(`/playlists/${id}/items`, { json: { workId: e.id } }))}
        hint="A show added here plays your next episode of it. To add one particular episode, use Add to on that episode." />
      <p><button className="link-btn col-danger" onClick={() => void remove()}>Remove this playlist</button></p>
    </div>
  );
}

/** "Add to": puts a film, show or episode into one of your playlists, or (admins, whole titles) into a collection. */
export function AddToButton({ workId, unitId, small = false }: { workId: string; unitId?: string; small?: boolean }) {
  const admin = canDo(useMe(), 'admin');
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const box = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The menu hangs from the button's left edge; from its right edge when that would run off the screen; and across
  // the bottom of a screen too narrow for either.
  const rect = open ? box.current?.getBoundingClientRect() : undefined;
  const place = !rect || rect.left + 268 <= window.innerWidth ? '' : rect.right - 268 >= 0 ? ' addto-end' : ' addto-sheet';
  const close = (refocus = true) => { setOpen(false); if (refocus) box.current?.querySelector('button')?.focus(); };
  useEffect(() => { if (open) panel.current?.focus(); }, [open]);
  const lists = useApi<PlaylistSummary[]>(open ? '/playlists' : null);
  const cols = useApi<Summary[]>(open && admin && !unitId ? '/collections' : null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const done = (where: string) => { toast(`Added to ${where}`); close(); setName(''); };
  const add = async (path: string, where: string) => {
    try { await api(path, { json: path.startsWith('/collections') ? { workId } : { workId, ...(unitId ? { unitId } : {}) } }); done(where); } catch (e) { toast((e as Error).message); }
  };
  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    try { await api('/playlists', { json: { name: name.trim(), items: [{ workId, ...(unitId ? { unitId } : {}) }] } }); done(name.trim()); } catch (err) { toast((err as Error).message); }
  };
  const manual = cols.data?.filter((c) => c.editable) ?? [];
  return (
    <span className="addto" ref={box} onBlur={(e) => { if (open && e.relatedTarget && !box.current?.contains(e.relatedTarget as Node)) close(false); }}>
      <button className={small ? 'link-btn small' : 'pill pill-glass pill-lg'} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
        {!small && <Icon.plus />} Add to
      </button>
      {open && (
        <div className={`addto-panel${place}`} role="dialog" aria-label="Add to a playlist or collection" tabIndex={-1} ref={panel}>
          <p className="addto-head">Your playlists</p>
          {lists.error ? <p className="muted">Your playlists could not be loaded. {lists.error}</p> : !lists.data ? <p className="muted">Loading…</p> : lists.data.map((l) => <button key={l.id} onClick={() => void add(`/playlists/${l.id}/items`, l.name)}>{l.name}</button>)}
          <form className="addto-new" onSubmit={create}>
            <input aria-label="New playlist name" placeholder="New playlist" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
            <button className="link-btn" disabled={!name.trim()}>Make</button>
          </form>
          {manual.length > 0 && <>
            <p className="addto-head">Collections</p>
            {manual.map((c) => <button key={c.id} onClick={() => void add(`/collections/${c.id}/items`, c.name)}>{c.name}</button>)}
          </>}
        </div>
      )}
    </span>
  );
}
