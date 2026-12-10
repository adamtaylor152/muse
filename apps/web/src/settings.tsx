// Settings: every connection is set up once and shared by movies, TV and music.
import { Link } from '@tanstack/react-router';
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { absolute, announce, api, bytes, useApi } from './api.ts';
import { plexPopup, signOut, useMe } from './auth.tsx';
import { reloadLibrary, toast } from './library.ts';
import { Import } from './import.tsx';
import { Face } from './history.tsx';
import { OnboardingGuide } from './plex-panel.tsx';
import { QualityTargets } from './quality.tsx';
import { MODES, type Subscription } from './lists.tsx';
import { SystemHealthPanel } from './system-panel.tsx';

const GROUPS = [
  ['Library', [['folders', 'Folders'], ['servers', 'Plex and Jellyfin'], ['quality', 'Quality'], ['files', 'Naming and files']]],
  ['Downloads', [['indexers', 'Indexers'], ['clients', 'Download clients'], ['lists', 'Lists']]],
  ['People', [['people', 'People'], ['signin', 'Sign-in'], ['notifications', 'Notifications']]],
  ['System', [['health', 'Health and tasks'], ['cleanup', 'Backup and clean-up'], ['keys', 'Metadata keys'], ['import', 'Move from another app']]],
  ['You', [['account', 'Your account']]],
] as const;
type SectionId = (typeof GROUPS)[number][1][number][0];
const SECTIONS = GROUPS.flatMap<readonly [SectionId, string]>(([, items]) => items);
const SECTION_LABEL = Object.fromEntries(SECTIONS) as Record<SectionId, string>;
const SECTION_ICON: Record<SectionId, ReactNode> = {
  folders: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />,
  servers: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>,
  quality: <><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3" /><path d="M1 14h6M9 8h6M17 16h6" /></>,
  files: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6M8 13h8M8 17h5" /></>,
  indexers: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  clients: <><path d="M12 4v11M7 10l5 5 5-5" /><path d="M5 20h14" /></>,
  lists: <><path d="M8 6h13M8 12h13M8 18h13" /><path d="M3 6h.01M3 12h.01M3 18h.01" /></>,
  people: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>,
  signin: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  notifications: <><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></>,
  health: <><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></>,
  cleanup: <><path d="M3 6h18M8 6V4h8v2" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /></>,
  keys: <><circle cx="7.5" cy="15.5" r="4.5" /><path d="m11 12 9-9M16 7l3 3M19 4l2 2" /></>,
  import: <><path d="M4 12h12M12 8l4 4-4 4" /><path d="M20 5v14" /></>,
  account: <><circle cx="12" cy="8" r="4" /><path d="M5 20a7 7 0 0 1 14 0" /></>,
};

function NavIcon({ id }: { id: SectionId }) {
  return (
    <svg className="settings-ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {SECTION_ICON[id]}
    </svg>
  );
}

/** Panels on pages that have more than one, for the jump chips. Each is a Panel title. */
const PANELS: Partial<Record<SectionId, string[]>> = {
  files: ['Naming', 'Automatic subtitles', 'Importing files'], indexers: ['Indexers', 'Release searching'], clients: ['Download clients', 'Folder names', 'Download handling'],
  people: ['People', 'Request routing rules'],
  health: ['Storage and system health', 'Hardlink and atomic-move check', 'Recycle bin', 'Background tasks'],
  cleanup: ['Clean-up', 'Backup'], lists: ['Your subscriptions', 'Excluded titles'],
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** Settings forms (a Form with no submit button) report here while they have unsaved changes; the page shows one bar for all of them. */
type Saver = { save: () => Promise<string | undefined>; reset: () => void };
const SaveContext = createContext<((id: string, s?: Saver) => void) | null>(null);

/** Scrolls to a panel or a setting once it has loaded, and flashes it. */
function reveal(selector: string) {
  let tries = 0;
  const t = setInterval(() => {
    const el = document.querySelector(`.settings-body ${selector}`);
    if (!el && ++tries < 20) return;
    clearInterval(t);
    el?.scrollIntoView({ block: selector.startsWith('#') ? 'start' : 'center', behavior: 'smooth' });
    el?.classList.add('flash');
    setTimeout(() => el?.classList.remove('flash'), 1600);
  }, 100);
}

type Status = { text: string; tone?: 'available' | 'wanted' | 'problem' };
/** The word beside each section in the list: how many, and whether anything needs you. */
function useNavStatus(refresh: unknown): Partial<Record<SectionId, Status>> {
  const me = useMe();
  const folders = useApi<unknown[]>('/root-folders');
  const servers = useApi<ServerCounts[]>('/media-servers');
  const indexers = useApi<Integration[]>('/indexers');
  const clients = useApi<Integration[]>('/download-clients');
  const users = useApi<unknown[]>('/users');
  const channels = useApi<unknown[]>('/notifications');
  const subs = useApi<unknown[]>(me ? '/lists/subscriptions' : null);
  const reloads = [folders, servers, indexers, clients, users, channels, subs].map((a) => a.reload);
  const first = useRef(true);
  // ponytail: counts refresh when you change section, not the moment you add something. Share the sections' own fetches if that lag matters.
  useEffect(() => { if (first.current) first.current = false; else reloads.forEach((r) => r()); }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps
  const count = (rows?: unknown[]): Status | undefined => (rows?.length ? { text: String(rows.length) } : undefined);
  const needed = (rows?: unknown[]): Status | undefined => (rows && !rows.length ? { text: 'Not set up', tone: 'wanted' } : count(rows));
  const working = (rows?: Integration[]): Status | undefined => {
    if (!rows?.length) return needed(rows);
    const failing = rows.filter((r) => r.enabled && r.disabledUntil && new Date(r.disabledUntil) > new Date()).length;
    return failing ? { text: `${failing} failing`, tone: 'problem' } : { text: `${rows.filter((r) => r.enabled).length} ok`, tone: 'available' };
  };
  const toAdd = (servers.data ?? []).reduce((n, s) => n + (s.unmatched?.movie ?? 0) + (s.unmatched?.show ?? 0), 0);
  return {
    folders: needed(folders.data), servers: toAdd ? { text: `${toAdd.toLocaleString()} to add`, tone: 'wanted' } : count(servers.data),
    indexers: working(indexers.data), clients: working(clients.data), lists: count(subs.data), people: count(users.data),
    notifications: channels.data && !channels.data.length ? { text: 'None yet' } : count(channels.data),
  };
}

export function Settings() {
  const fromHash = () => { const s = location.hash.split('?s=')[1] as SectionId; return s in SECTION_LABEL ? s : undefined; };
  // No section in the address: the first one on a wide screen, the list of sections on a phone.
  const [picked, setPicked] = useState<SectionId | undefined>(fromHash);
  const section = picked ?? 'folders';
  const [q, setQ] = useState('');
  const [savers, setSavers] = useState<Record<string, Saver>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const register = useCallback((id: string, s?: Saver) => setSavers(({ [id]: _old, ...rest }) => (s ? { ...rest, [id]: s } : rest)), []);
  const unsaved = Object.values(savers);
  const status = useNavStatus(picked);
  useEffect(() => {
    const on = () => setPicked(fromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const go = (s?: SectionId, show?: string) => {
    if (s !== picked && unsaved.length && !confirm('Leave without saving your changes?')) return;
    if (s !== picked) { setSaveError(undefined); window.scrollTo(0, 0); }
    setPicked(s);
    setQ('');
    history.replaceState(null, '', s ? `#/settings?s=${s}` : '#/settings');
    if (show) reveal(show);
  };
  const saveAll = async () => {
    setSaving(true);
    const errors = (await Promise.all(unsaved.map((s) => s.save()))).filter(Boolean);
    setSaveError(errors[0]);
    setSaving(false);
  };
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length ? searchIndex().filter((e) => words.every((w) => e.label.toLowerCase().includes(w))).slice(0, 12) : undefined;
  const Body = { folders: Folders, servers: Servers, indexers: Indexers, clients: Clients, quality: QualityTargets, files: Files, notifications: Notifications, people: People, signin: SignInSettings, health: SystemHealthPanel, cleanup: Cleanup, keys: MetadataKeys, import: Import, lists: ListSettings, account: Account }[section];
  return (
    <div className="page settings" data-open={picked ? '' : undefined}>
      <div className="page-title-block">
        <span className="page-kicker">System · Configuration</span>
        <h1 className="page-title">Settings</h1>
      </div>
      <div className="settings-grid">
        <nav aria-label="Settings sections" className="settings-nav">
          <div className="settings-search-wrap">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
            <input type="search" className="settings-search" placeholder="Search settings" aria-label="Search settings" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {hits ? (
            <>
              {hits.map((h) => (
                <button key={`${h.section}/${h.label}`} onClick={() => go(h.section, h.show)}>
                  <span className="settings-nav-label"><NavIcon id={h.section} />{h.label}</span>{h.label !== SECTION_LABEL[h.section] && <small>{SECTION_LABEL[h.section]}</small>}
                </button>
              ))}
              {!hits.length && <p className="muted">No setting matches “{q.trim()}”.</p>}
            </>
          ) : GROUPS.map(([group, items]) => (
            <div key={group} role="group" aria-label={group}>
              <h2>{group}</h2>
              {items.map(([id, label]) => (
                <button key={id} aria-current={section === id ? 'page' : undefined} onClick={() => go(id)}>
                  <span className="settings-nav-label"><NavIcon id={id} />{label}</span>{status[id] && <small className={status[id]!.tone && `s-${status[id]!.tone}`}>{status[id]!.text}</small>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="settings-body">
          <button className="link-btn settings-back" onClick={() => go()}>‹ All settings</button>
          {PANELS[section] && (
            <div className="settings-jumps" role="group" aria-label="Jump to">
              {PANELS[section].map((p) => <button key={p} onClick={() => reveal(`#${slug(p)}`)}>{p}</button>)}
            </div>
          )}
          <SaveContext.Provider value={register}><Body /></SaveContext.Provider>
          {unsaved.length > 0 && (
            <div className="save-bar" role="region" aria-label="Unsaved changes">
              <span className={saveError ? 'form-error' : undefined} role={saveError ? 'alert' : undefined}>{saveError ? `Couldn’t save: ${saveError}` : 'Unsaved changes'}</span>
              <button className="pill pill-glass" disabled={saving} onClick={() => { setSaveError(undefined); unsaved.forEach((s) => s.reset()); }}>Discard</button>
              <button className="pill pill-white" disabled={saving} onClick={saveAll}>{saving ? 'Saving…' : 'Save changes'}</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- Small building blocks ----------
export function Panel({ title, lede, children }: { title: string; lede?: string; children: ReactNode }) {
  return (
    <section className="panel" id={slug(title)}>
      <div className="panel-head">
        <h2>{title}</h2>
        {lede && <p className="muted">{lede}</p>}
      </div>
      {children}
    </section>
  );
}

/** `size` is a number of MB shown with an MB/GB picker. `zero` is what an empty number box means (0 is saved). `unit` follows the box. `example` shows what the value gives. */
export type Field = { name: string; label: string; type?: 'text' | 'password' | 'number' | 'url' | 'select' | 'checkbox' | 'size'; options?: [string, string][]; placeholder?: string; required?: boolean; hint?: string; unit?: string; zero?: string; example?: (value: string) => string };

function SizeInput({ mb, zero, onChange }: { mb: string; zero?: string; onChange: (mb: string) => void }) {
  const [gb, setGb] = useState(() => Number(mb) >= 1024 && Number(mb) % 1024 === 0);
  const per = gb ? 1024 : 1;
  return (
    <span className="with-unit">
      <input type="number" min={0} step="any" placeholder={zero} value={Number(mb) ? String(Number(mb) / per) : ''} onChange={(e) => onChange(e.target.value ? String(Math.round(Number(e.target.value) * per)) : '')} />
      <select aria-label="Unit" value={gb ? 'GB' : 'MB'} onChange={(e) => { const to = e.target.value === 'GB'; onChange(Number(mb) ? String(Math.round((Number(mb) / per) * (to ? 1024 : 1))) : ''); setGb(to); }}><option>MB</option><option>GB</option></select>
    </span>
  );
}

/**
 * A form from a field list. Values are strings (checkbox: 'true'/''), shaped by onSubmit.
 * With `submit` it is an action with its own button. Without, it is a settings form: it saves from the page's "Unsaved changes" bar.
 */
export function Form({ fields, submit, onSubmit, initial = {} }: { fields: Field[]; submit?: string; onSubmit: (v: Record<string, string>) => Promise<unknown>; initial?: Record<string, string> }) {
  const fill = () => Object.fromEntries(fields.map((f) => [f.name, initial[f.name] ?? (f.type === 'select' ? f.options![0]![0] : '')]));
  const [v, setV] = useState<Record<string, string>>(fill);
  const [saved, setSaved] = useState(v);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const register = useContext(SaveContext);
  const id = useId();
  // What the server holds changed (after a save, usually): show that.
  const initialKey = JSON.stringify(initial);
  const mounted = useRef(false);
  useEffect(() => { if (!mounted.current) { mounted.current = true; return; } const next = fill(); setV(next); setSaved(next); }, [initialKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit(v);
      if (!submit) {
        // Secrets are never shown back: empty their boxes once they're saved.
        const kept = Object.fromEntries(fields.map((f) => [f.name, f.type === 'password' ? '' : v[f.name]!]));
        setV(kept);
        setSaved(kept);
      }
      return undefined;
    } catch (err) {
      setError((err as Error).message);
      return (err as Error).message;
    } finally {
      setBusy(false);
    }
  };
  const dirty = !submit && JSON.stringify(v) !== JSON.stringify(saved);
  const latest = useRef({ save: send, reset: () => setV(saved) });
  latest.current = { save: send, reset: () => { setV(saved); setError(undefined); } };
  useEffect(() => {
    if (!register || !dirty) return;
    register(id, { save: () => latest.current.save(), reset: () => latest.current.reset() });
    return () => register(id);
  }, [register, id, dirty]);
  const set = (name: string, value: string) => setV((old) => ({ ...old, [name]: value }));
  return (
    <form className="form" onSubmit={send}>
      {fields.map((f) => (
        <label key={f.name} data-setting={f.name} className={f.type === 'checkbox' ? 'field field-switch switch' : 'field'}>
          <span className="field-label">{f.label}</span>
          {f.type === 'checkbox' ? <input type="checkbox" checked={v[f.name] === 'true'} onChange={(e) => set(f.name, e.target.checked ? 'true' : '')} />
            : f.type === 'select' ? <select value={v[f.name]} onChange={(e) => set(f.name, e.target.value)}>{f.options!.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            : f.type === 'size' ? <SizeInput mb={v[f.name]!} zero={f.zero} onChange={(mb) => set(f.name, mb)} />
            : f.unit ? <span className="with-unit"><input type={f.type ?? 'text'} min={f.type === 'number' ? 0 : undefined} required={f.required} placeholder={f.zero ?? f.placeholder} value={v[f.name]} onChange={(e) => set(f.name, e.target.value)} autoComplete="off" /><span>{f.unit}</span></span>
            : <input type={f.type ?? 'text'} required={f.required} placeholder={f.zero ?? f.placeholder} value={v[f.name]} onChange={(e) => set(f.name, e.target.value)} autoComplete={f.type === 'password' ? 'new-password' : 'off'} />}
          {(f.hint || f.example) && <small className="muted">{f.example && <code className="example">{f.example(v[f.name]!)}</code>}{f.hint}</small>}
        </label>
      ))}
      {error && <p className="form-error" role="alert">{error}</p>}
      {submit && <button className="pill pill-white" disabled={busy}>{busy ? 'Checking…' : submit}</button>}
    </form>
  );
}

const del = async (path: string, what: string, reload: () => void) => {
  if (!confirm(`Remove ${what}?`)) return;
  try { await api(path, { method: 'DELETE' }); reload(); } catch (e) { toast((e as Error).message); }
};
const clean = (v: Record<string, string | undefined>) => Object.fromEntries(Object.entries(v).filter(([, x]) => x));

// ---------- Library folders ----------
function Folders() {
  const { data, reload } = useApi<{ id: string; path: string; kind: string; works: number }[]>('/root-folders', ['activity']);
  const [adding, setAdding] = useState(false);
  return (
    <Panel title="Library folders" lede="Where your movies, shows and music live. Muse 360 reads what’s there, watches for changes and never deletes your files.">
      <ul className="rows">
        {data?.map((r) => (
          <li key={r.id} className="row">
            <div className="row-main"><span className="row-title">{r.path}</span><small className="muted">{{ movie: 'Movies', series: 'TV', music: 'Music' }[r.kind]}, {r.works} {r.works === 1 ? 'title' : 'titles'}</small></div>
            <div className="row-actions">
              <a className="pill pill-glass" href={`#/library-import?path=${encodeURIComponent(r.path)}&kind=${r.kind}`}>Review &amp; import</a>
              <button className="pill pill-glass" onClick={async () => { await api(`/root-folders/${r.id}/scan`, { method: 'POST' }); toast(`Scanning ${r.path}.`); }}>Scan now</button>
              <button className="pill pill-glass" onClick={() => del(`/root-folders/${r.id}`, r.path, reload)}>Remove</button>
            </div>
          </li>
        ))}
        {data && !data.length && <li className="empty">No folders yet. Import an existing media library or add a folder to begin.</li>}
      </ul>
      {adding ? (
        <Form submit="Add folder" fields={[{ name: 'path', label: 'Folder', placeholder: '/media/movies', required: true }, { name: 'kind', label: 'Holds', type: 'select', options: [['movie', 'Movies'], ['series', 'TV shows'], ['music', 'Music']] }]}
          onSubmit={async (v) => { await api('/root-folders', { json: v }); toast(`Added ${v.path}. Scanning it now.`); setAdding(false); reload(); void reloadLibrary(); }} />
      ) : (
        <div className="toolbar">
          <a className="pill pill-brand" href="#/library-import">Import existing library</a>
          <button className="pill pill-glass" onClick={() => setAdding(true)}>Add a folder</button>
        </div>
      )}
    </Panel>
  );
}

// ---------- Media servers ----------
type ServerCounts = { id: string; name: string; unmatched?: { movie: number; show: number } };
/** "N films on Nickflix aren't in your library": add them, as not wanted. Shown in Settings and on an empty library. */
export function AddFromServers({ kinds }: { kinds: ('movie' | 'show')[] }) {
  const { data } = useApi<ServerCounts[]>('/media-servers');
  const [adding, setAdding] = useState(false);
  const n = (data ?? []).reduce((sum, s) => sum + kinds.reduce((k, kind) => k + (s.unmatched?.[kind] ?? 0), 0), 0);
  if (!n) return null;
  const names = (data ?? []).filter((s) => kinds.some((k) => s.unmatched?.[k])).map((s) => s.name).join(' and ');
  const what = kinds.length > 1 ? (n === 1 ? 'title' : 'titles') : kinds[0] === 'movie' ? (n === 1 ? 'film' : 'films') : (n === 1 ? 'show' : 'shows');
  return (
    <div className="server-offer">
      <p>{adding ? `Adding ${n.toLocaleString()} ${what} from ${names}. They show up in your library as Muse 360 reads each one.`
        : `${n.toLocaleString()} ${what} on ${names} aren’t in your library yet. They come in as not wanted, so nothing downloads until you ask.`}</p>
      {!adding && (
        <button className="pill pill-white" onClick={async () => {
          try { await api('/media-servers/sync', { json: { importMissing: true } }); setAdding(true); } catch (e) { toast((e as Error).message); }
        }}>Add them to the library</button>
      )}
    </div>
  );
}

type PlexServer = { name: string; machineId: string; owned: boolean; connections: { uri: string; local: boolean; relay: boolean }[] };
function Servers() {
  const { data, reload } = useApi<{ id: string; kind: string; name: string; settings: { url: string } }[]>('/media-servers');
  const { data: hook } = useApi<{ path: string }>('/webhooks/url');
  const [plex, setPlex] = useState<{ user: string; servers: PlexServer[] }>();
  const [jelly, setJelly] = useState(false);
  const [manual, setManual] = useState(false);
  const [open, setOpen] = useState<{ id: string; what: 'folders' | 'unmatched' | 'health' }>();
  const toggle = (id: string, what: 'folders' | 'unmatched' | 'health') => setOpen(open?.id === id && open.what === what ? undefined : { id, what });
  const signInPlex = async () => {
    try {
      const r = await plexPopup<{ done: boolean; user?: { username: string }; servers?: PlexServer[] }>('/plex/pin', (id) => `/plex/pin/${id}`);
      setPlex({ user: r.user!.username, servers: r.servers! });
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const addPlex = async (name: string, settings: { machineId: string } | { url: string }) => {
    try {
      await api('/media-servers', { json: { kind: 'plex', name, settings } });
      toast(`Connected ${name}. Muse 360 is reading what’s already there, then you can add it to your library here.`);
      setPlex(undefined);
      setManual(false);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <Panel title="Plex and Jellyfin" lede="Muse 360 tells your media server about new files, knows what’s been watched, and can add titles it finds there.">
      <ul className="rows">
        {data?.map((s) => (
          <li key={s.id} className={`row${open?.id === s.id ? ' row-open' : ''}`}>
            <div className="row-main"><span className="row-title">{s.name}</span><small className="muted">{s.kind === 'plex' ? 'Plex' : s.kind === 'emby' ? 'Emby' : 'Jellyfin'}, {s.settings.url}</small></div>
            <button className="pill pill-glass" aria-expanded={open?.id === s.id && open.what === 'unmatched'} onClick={() => toggle(s.id, 'unmatched')}>Unmatched</button>
            <button className="pill pill-glass" aria-expanded={open?.id === s.id && open.what === 'health'} onClick={() => toggle(s.id, 'health')}>Health</button>
            {s.kind === 'plex' && <button className="pill pill-glass" onClick={async () => { await api(`/media-servers/${s.id}/import-history`, { method: 'POST' }); toast(`Bringing in what people watched on ${s.name} before Muse 360 was watching. It shows up in History.`); }}>Import history</button>}
            <button className="pill pill-glass" aria-expanded={open?.id === s.id && open.what === 'folders'} onClick={() => toggle(s.id, 'folders')}>Folders</button>
            <button className="pill pill-glass" onClick={() => del(`/media-servers/${s.id}`, s.name, reload)}>Disconnect</button>
            {open?.id === s.id && (
              <div className="row-detail">
                {open.what === 'folders' ? <ServerFolders id={s.id} kind={s.kind} /> : open.what === 'health' ? <ServerHealth id={s.id} /> : <ServerUnmatched id={s.id} />}
              </div>
            )}
          </li>
        ))}
      </ul>
      {data && data.length > 0 && <AddFromServers kinds={['movie', 'show']} />}
      {plex ? (
        <div className="choice">
          <p>Signed in to Plex as {plex.user}. Pick a server. Muse 360 tries all its addresses and switches if one stops working.</p>
          {plex.servers.map((s) => (
            <button key={s.machineId} className="pill pill-glass" onClick={() => addPlex(s.name, { machineId: s.machineId })}>{s.name}{s.owned ? '' : ' (shared with you)'}</button>
          ))}
          {plex.servers.length === 0 && <p className="muted">No Plex servers on this account.</p>}
          <button className="pill pill-glass" onClick={() => setManual(!manual)}>Enter an address instead</button>
          {manual && (
            <Form submit="Connect" fields={[{ name: 'name', label: 'Name', placeholder: 'Living room', required: true }, { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:32400', required: true, hint: 'Muse 360 will only use this address.' }]}
              onSubmit={(v) => addPlex(v.name!, { url: v.url! })} />
          )}
        </div>
      ) : (
        <div className="toolbar">
          <button className="pill pill-white" onClick={signInPlex}>Connect Plex</button>
          <button className="pill pill-glass" onClick={() => setJelly(!jelly)}>Connect Jellyfin or Emby</button>
        </div>
      )}
      {jelly && (
        <Form submit="Connect" fields={[
          { name: 'kind', label: 'Server', type: 'select', options: [['jellyfin', 'Jellyfin'], ['emby', 'Emby']] },
          { name: 'name', label: 'Name', placeholder: 'Living room', required: true },
          { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:8096', required: true },
          { name: 'apiKey', label: 'API key', type: 'password', required: true, hint: 'Dashboard → API Keys in Jellyfin.' },
        ]} onSubmit={async (v) => { await api('/media-servers', { json: { kind: v.kind, name: v.name, settings: { url: v.url, apiKey: v.apiKey } } }); setJelly(false); reload(); }} />
      )}
      {hook && (
        <div className="callout">
          <strong>Instant updates</strong>
          <p className="muted">Paste this into Plex (Settings → Webhooks) or the Jellyfin Webhook plugin so Muse 360 hears about plays straight away:</p>
          <code className="copy" onClick={() => { void navigator.clipboard.writeText(absolute(hook.path)); toast('Copied.'); }}>{absolute(hook.path)}</code>
        </div>
      )}
    </Panel>
  );
}

type HealthRes = {
  kind?: 'plex' | 'jellyfin' | 'emby';
  version: string;
  operatingSystem?: string;
  hasPendingRestart?: boolean;
  update: { updateAvailable: boolean; version?: string };
  cpu: { host: number; process: number } | null;
  memory: { host: number; process: number } | null;
  bandwidth: { lanBytes: number; wanBytes: number };
  unavailable: { ratingKey: string; title: string; sectionTitle: string; file?: string }[];
  tasks?: { id: string; name: string; state: string; lastStatus?: string }[];
};

function ServerHealth({ id }: { id: string }) {
  const { data, error, reload } = useApi<HealthRes>(`/media-servers/${id}/health`);
  const [busy, setBusy] = useState<string>();
  const run = async (action: 'empty-trash' | 'clean-bundles' | 'optimize-db' | 'scan-library' | 'clean-cache', taskId?: string) => {
    setBusy(taskId ?? action);
    try {
      const r = await api<{ message: string }>(`/media-servers/${id}/maintenance`, { json: { action, ...(taskId ? { taskId } : {}) } });
      toast(r.message);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  if (error) return <p className="s-problem">{error}</p>;
  if (!data) return <p className="muted">Reading server telemetry…</p>;
  const isPlex = (data.kind ?? 'plex') === 'plex';
  const srvName = data.kind === 'jellyfin' ? 'Jellyfin' : data.kind === 'emby' ? 'Emby' : 'Plex';
  return (
    <div className="form">
      <div className="health-metrics">
        <div>
          <small className="muted">{srvName} version</small>
          <strong>{data.version}</strong>
          {data.update.updateAvailable && <span className="now-tag now-tag-warn">Update{data.update.version ? ` ${data.update.version}` : ' available'}</span>}
          {data.hasPendingRestart && <span className="now-tag now-tag-warn">Restart pending</span>}
        </div>
        {data.operatingSystem && <div><small className="muted">Host OS</small><strong>{data.operatingSystem}</strong></div>}
        {data.cpu && <div><small className="muted">CPU (host / {srvName})</small><strong>{data.cpu.host.toFixed(0)}% / {data.cpu.process.toFixed(0)}%</strong></div>}
        {data.memory && <div><small className="muted">Memory (host / {srvName})</small><strong>{data.memory.host.toFixed(0)}% / {data.memory.process.toFixed(0)}%</strong></div>}
        {isPlex && <div><small className="muted">24h bandwidth</small><strong>{bytes(data.bandwidth.lanBytes)} LAN · {bytes(data.bandwidth.wanBytes)} WAN</strong></div>}
      </div>
      <div className="toolbar">
        {isPlex ? (
          <>
            <button className="pill pill-glass pill-sm" disabled={busy === 'empty-trash'} onClick={() => void run('empty-trash')}>{busy === 'empty-trash' ? 'Emptying…' : 'Empty trash'}</button>
            <button className="pill pill-glass pill-sm" disabled={busy === 'clean-bundles'} onClick={() => void run('clean-bundles')}>{busy === 'clean-bundles' ? 'Cleaning…' : 'Clean bundles'}</button>
            <button className="pill pill-glass pill-sm" disabled={busy === 'optimize-db'} onClick={() => void run('optimize-db')}>{busy === 'optimize-db' ? 'Optimizing…' : 'Optimize database'}</button>
          </>
        ) : (
          <>
            <button className="pill pill-glass pill-sm" disabled={busy === 'scan-library'} onClick={() => void run('scan-library')}>{busy === 'scan-library' ? 'Scanning…' : 'Scan libraries'}</button>
            <button className="pill pill-glass pill-sm" disabled={busy === 'clean-cache'} onClick={() => void run('clean-cache')}>{busy === 'clean-cache' ? 'Cleaning…' : 'Clean cache'}</button>
          </>
        )}
      </div>
      {data.tasks && data.tasks.length > 0 && (
        <div>
          <small className="muted">Scheduled tasks</small>
          <ul className="rows">
            {data.tasks.slice(0, 8).map((t) => (
              <li key={t.id} className="row">
                <div className="row-main"><span className="row-title">{t.name}</span><small className="muted">{t.state}{t.lastStatus ? ` · Last: ${t.lastStatus}` : ''}</small></div>
                <button className="pill pill-glass pill-sm" disabled={busy === t.id} onClick={() => void run('scan-library', t.id)}>{busy === t.id ? 'Starting…' : 'Run now'}</button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.unavailable.length > 0 && (
        <div>
          <p className="s-problem">{data.unavailable.length} unavailable {data.unavailable.length === 1 ? 'item' : 'items'} (missing files on disk):</p>
          <ul className="rows">
            {data.unavailable.slice(0, 10).map((u) => (
              <li key={u.ratingKey} className="row">
                <div className="row-main"><span className="row-title">{u.title}</span><small className="muted">{u.sectionTitle}{u.file ? ` · ${u.file}` : ''}</small></div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

type Unmatched = { key: string; type: 'movie' | 'show'; title: string; year: number | null; file: string | null; match: string };
/** Titles on the server MUSE couldn't match by ID: pick the library title by hand, or ignore them. */
function ServerUnmatched({ id }: { id: string }) {
  const [ignored, setIgnored] = useState(false);
  const { data, reload } = useApi<Unmatched[]>(`/media-servers/${id}/unmatched${ignored ? '?ignored=1' : ''}`);
  const [picking, setPicking] = useState<string>();
  const set = async (key: string, body: object) => {
    try { await api(`/media-servers/${id}/items/${key}`, { json: body }); setPicking(undefined); reload(); } catch (e) { toast((e as Error).message); }
  };
  return (
    <div className="form">
      <div className="chips" role="group" aria-label="Show">
        <button type="button" aria-pressed={!ignored} onClick={() => setIgnored(false)}>Not matched</button>
        <button type="button" aria-pressed={ignored} onClick={() => setIgnored(true)}>Ignored</button>
      </div>
      {data?.length === 0 && <p className="muted">{ignored ? 'Nothing ignored.' : 'Everything on this server is matched to the library.'}</p>}
      <ul className="rows">
        {data?.map((u) => (
          <li key={u.key} className={`row${picking === u.key ? ' row-open' : ''}`}>
            <div className="row-main">
              <span className="row-title">{u.title}{u.year ? ` (${u.year})` : ''}</span>
              <small className="muted row-sub">{u.type === 'movie' ? 'Movie' : 'Show'}{u.file ? `, ${u.file}` : ''}</small>
            </div>
            {ignored
              ? <button className="pill pill-glass" onClick={() => set(u.key, {})}>Stop ignoring</button>
              : <>
                  <button className="pill pill-glass" aria-expanded={picking === u.key} onClick={() => setPicking(picking === u.key ? undefined : u.key)}>Match</button>
                  <button className="pill pill-glass" onClick={() => set(u.key, { ignore: true })}>Ignore</button>
                </>}
            {picking === u.key && <div className="row-detail"><PickTitle kind={u.type === 'movie' ? 'movie' : 'series'} initial={u.title} onPick={(workId) => set(u.key, { workId })} /></div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function PickTitle({ kind, initial, onPick }: { kind: 'movie' | 'series'; initial: string; onPick: (workId: string) => void }) {
  const [q, setQ] = useState(initial);
  const { data } = useApi<{ id: string; kind: string; title: string; year: number | null }[]>(q.trim() ? `/library/search?q=${encodeURIComponent(q.trim())}&limit=20` : null);
  const hits = data?.filter((h) => h.kind === kind) ?? [];
  return (
    <div className="form">
      <label className="field">Find it in your library<input value={q} onChange={(e) => setQ(e.target.value)} autoFocus /></label>
      {data && hits.length === 0 && <p className="muted">No {kind === 'movie' ? 'movie' : 'show'} in the library by that name. Add it first, then match.</p>}
      <div className="toolbar">{hits.map((h) => <button key={h.id} className="pill pill-glass" onClick={() => onPick(h.id)}>{h.title}{h.year ? ` (${h.year})` : ''}</button>)}</div>
    </div>
  );
}

type FolderInfo = { libraries: { name: string; locations: string[] }[]; mappings: { from: string; to: string }[]; suggestions: { from: string; to: string }[]; roots: { path: string; seenAs: string; covered: boolean }[] };
/** Where the media server sees MUSE's library folders, so new downloads get scanned in the right place. */
function ServerFolders({ id, kind }: { id: string; kind: string }) {
  const { data, reload } = useApi<FolderInfo>(`/media-servers/${id}/folders`);
  if (!data) return <p className="muted">Asking the server for its library folders…</p>;
  const save = async (mappings: FolderInfo['mappings']) => {
    try { await api(`/media-servers/${id}/folders`, { method: 'PUT', json: mappings }); reload(); } catch (e) { toast((e as Error).message); }
  };
  const missing = data.roots.filter((r) => !r.covered);
  return (
    <div className="form">
      <p className="muted">When Muse 360 adds a file it asks {kind === 'plex' ? 'Plex' : 'the server'} to scan just that folder. If the server sees your files at a different path (Docker, another machine), say where.</p>
      {data.libraries.length > 0 && <p className="muted">Library folders on the server: {data.libraries.map((l) => `${l.name} (${l.locations.join(', ')})`).join('; ')}</p>}
      {data.roots.length > 0 && (
        <ul className="rows">
          {data.roots.map((r) => (
            <li key={r.path} className="row">
              <div className="row-main">
                <span className="row-title">{r.path}</span>
                <small className={r.covered ? 'muted' : 's-problem'}>{data.libraries.length === 0 ? `Scans are sent as ${r.seenAs}` : r.covered ? (r.seenAs === r.path ? 'The server sees it at the same path' : `The server sees it as ${r.seenAs}`) : `The server has no library folder for ${r.seenAs}`}</small>
              </div>
            </li>
          ))}
        </ul>
      )}
      {data.suggestions.map((m) => (
        <p key={m.from} className="callout">The server probably sees {m.from} as {m.to}. <button className="pill pill-white" onClick={() => save([...data.mappings, m])}>Use this</button></p>
      ))}
      {data.mappings.length > 0 && (
        <ul className="rows">
          {data.mappings.map((m) => (
            <li key={m.from} className="row">
              <div className="row-main"><span className="row-title">{m.from} → {m.to}</span></div>
              <button className="pill pill-glass" onClick={() => save(data.mappings.filter((x) => x !== m))}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {(missing.length > 0 || data.mappings.length > 0 || data.libraries.length === 0) && (
        <Form submit="Add folder mapping" fields={[{ name: 'from', label: 'Folder in Muse 360', placeholder: missing[0]?.path ?? '/mnt/media/movies', required: true }, { name: 'to', label: 'Same folder on the server', placeholder: '/data/movies', required: true }]}
          onSubmit={(v) => save([...data.mappings.filter((x) => x.from !== v.from), { from: v.from!, to: v.to! }])} />
      )}
    </div>
  );
}

// ---------- Indexers and download clients ----------
type Integration = { id: string; name: string; implementation: string; settings: { url: string }; enabled: boolean; lastError?: string | null; latencyMs?: number | null; failures?: number; disabledUntil?: string | null; category?: string; options?: Record<string, unknown> };

/** Form strings ⇄ typed values for checkbox / number / select fields ('' in a select means none). */
const toForm = (fields: Field[], values: Record<string, unknown>) =>
  Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? (values[f.name] ? 'true' : '') : f.zero && !values[f.name] ? '' : String(values[f.name] ?? '')]));
const fromForm = (fields: Field[], v: Record<string, string>) =>
  Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? v[f.name] === 'true' : f.type === 'number' || f.type === 'size' ? Number(v[f.name] || 0) : v[f.name] === '' && f.type === 'select' ? null : v[f.name] ?? '']));

function IntegrationList({ base, rows, reload, label, options }: { base: string; rows?: Integration[]; reload: () => void; label: (r: Integration) => string; options?: Field[] }) {
  const [editing, setEditing] = useState<string>();
  const test = async (r: Integration) => {
    const res = await api<{ ok: boolean; error?: string }>(`${base}/${r.id}/test`, { method: 'POST' });
    toast(res.ok ? `${r.name} is working.` : `${r.name}: ${res.error}`);
    reload();
  };
  const toggle = async (r: Integration) => {
    await api(`${base}/${r.id}`, { method: 'PATCH', json: { enabled: !r.enabled } }).catch((e: Error) => toast(e.message));
    reload();
  };
  return (
    <ul className="rows">
      {rows?.map((r) => (
        <li key={r.id} className={`row${editing === r.id ? ' row-open' : ''}`}>
          <div className="row-main">
            <span className="row-title">{r.name}{!r.enabled && <small className="muted"> (paused)</small>}</span>
            <small className="muted">{label(r)}</small>
            {r.disabledUntil && new Date(r.disabledUntil) > new Date() ? <small className="s-problem">Not responding, retrying {new Date(r.disabledUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{r.lastError ? `: ${r.lastError}` : ''}</small> : r.latencyMs ? <small className="s-available">Answering in {r.latencyMs} ms</small> : null}
          </div>
          <div className="row-actions">
            {options && <button className="pill pill-glass" aria-expanded={editing === r.id} onClick={() => setEditing(editing === r.id ? undefined : r.id)}>Options</button>}
            <button className="pill pill-glass" onClick={() => test(r)}>Test</button>
            <button className="pill pill-glass" onClick={() => toggle(r)}>{r.enabled ? 'Pause' : 'Resume'}</button>
            <button className="pill pill-glass" onClick={() => del(`${base}/${r.id}`, r.name, reload)}>Remove</button>
          </div>
          {options && editing === r.id && (
            <div className="row-detail">
              <Form submit="Save options" fields={options} initial={toForm(options, r.options ?? {})}
                onSubmit={async (v) => { await api(`${base}/${r.id}`, { method: 'PATCH', json: { options: fromForm(options, v) } }); toast(`Saved ${r.name}.`); setEditing(undefined); reload(); }} />
            </div>
          )}
        </li>
      ))}
      {rows && !rows.length && <li className="empty">None yet.</li>}
    </ul>
  );
}

function Indexers() {
  const { data, reload } = useApi<Integration[]>('/indexers');
  const { data: clients } = useApi<Integration[]>('/download-clients');
  const options: Field[] = [
    { name: 'enableRss', label: 'Watch its feed for new releases', type: 'checkbox' },
    { name: 'enableAutomaticSearch', label: 'Use it in automatic searches', type: 'checkbox' },
    { name: 'enableInteractiveSearch', label: 'Use it when you search by hand', type: 'checkbox' },
    { name: 'minimumSeeders', label: 'Minimum seeders', type: 'number', zero: 'Any', hint: 'Torrents with fewer are skipped.' },
    { name: 'downloadClientId', label: 'Send its downloads to', type: 'select', options: [['', 'Any suitable client'], ...(clients ?? []).map((c): [string, string] => [c.id, c.name])] },
  ];
  const [mode, setMode] = useState<'prowlarr' | 'manual'>();
  return (
    <>
    <Panel title="Indexers" lede="The sites Muse 360 searches for releases. One list for movies, TV and music; slow or failing ones are skipped automatically.">
      <IntegrationList base="/indexers" rows={data} reload={reload} options={options} label={(r) => `${r.implementation === 'newznab' ? 'Usenet' : 'Torrent'}, ${new URL(r.settings.url).host}`} />
      <div className="toolbar">
        <button className="pill pill-white" onClick={() => setMode('prowlarr')}>Bring them in from Prowlarr</button>
        <button className="pill pill-glass" onClick={() => setMode('manual')}>Add one by hand</button>
      </div>
      {mode === 'prowlarr' && (
        <Form submit="Bring in indexers" fields={[{ name: 'url', label: 'Prowlarr address', type: 'url', placeholder: 'http://192.168.1.10:9696', required: true }, { name: 'apiKey', label: 'API key', type: 'password', required: true, hint: 'Settings → General in Prowlarr.' }]}
          onSubmit={async (v) => { const r = await api<{ added: number; total: number }>('/indexers/prowlarr', { json: v }); toast(`Added ${r.added} of ${r.total} indexers.`); setMode(undefined); reload(); }} />
      )}
      {mode === 'manual' && (
        <Form submit="Test and add" fields={[
          { name: 'implementation', label: 'Type', type: 'select', options: [['torznab', 'Torznab (torrents)'], ['newznab', 'Newznab (Usenet)']] },
          { name: 'name', label: 'Name', required: true },
          { name: 'url', label: 'Address', type: 'url', required: true, placeholder: 'https://indexer.example/api' },
          { name: 'apiKey', label: 'API key', type: 'password' },
        ]} onSubmit={async (v) => { await api('/indexers', { json: { name: v.name, implementation: v.implementation, settings: clean({ url: v.url, apiKey: v.apiKey }) } }); setMode(undefined); reload(); }} />
      )}
    </Panel>
    <ConfigPanel section="indexing" />
    </>
  );
}

const CLIENT_OPTION_FIELDS: Field[] = [
  { name: 'priority', label: 'Priority', type: 'number', hint: '1 is tried first among clients for the same kind of download (1–50).' },
  { name: 'addPaused', label: 'Add downloads paused', type: 'checkbox' },
  { name: 'removeCompleted', label: 'Remove downloads once imported and done seeding', type: 'checkbox', hint: 'Also deletes the downloaded files; the library copy stays.' },
];

const CLIENTS: [string, string, 'user' | 'key' | 'password'][] = [
  ['qbittorrent', 'qBittorrent', 'user'], ['transmission', 'Transmission', 'user'], ['deluge', 'Deluge', 'password'], ['rtorrent', 'rTorrent', 'user'],
  ['sabnzbd', 'SABnzbd', 'key'], ['nzbget', 'NZBGet', 'user'],
];
function Clients() {
  const { data, reload } = useApi<Integration[]>('/download-clients');
  const [impl, setImpl] = useState<string>();
  const auth = CLIENTS.find((c) => c[0] === impl)?.[2];
  return (
    <>
    <Panel title="Download clients" lede="Where downloads happen. Muse 360 sends torrents and NZBs to the matching client and imports them when they finish.">
      <IntegrationList base="/download-clients" rows={data} reload={reload} options={CLIENT_OPTION_FIELDS} label={(r) => `${CLIENTS.find((c) => c[0] === r.implementation)?.[1] ?? r.implementation}, ${new URL(r.settings.url).host}`} />
      <div className="chips" role="group" aria-label="Add a download client">
        {CLIENTS.map(([id, name]) => <button key={id} aria-pressed={impl === id} onClick={() => setImpl(impl === id ? undefined : id)}>{name}</button>)}
      </div>
      {impl && (
        <Form key={impl} submit="Test and add" initial={{ name: CLIENTS.find((c) => c[0] === impl)![1] }} fields={[
          { name: 'name', label: 'Name', required: true },
          { name: 'url', label: 'Address', type: 'url', required: true, placeholder: 'http://192.168.1.10:8080' },
          ...(auth === 'user' ? [{ name: 'username', label: 'Username' }] : []),
          ...(auth === 'key' ? [{ name: 'apiKey', label: 'API key', type: 'password' as const, required: true }] : [{ name: 'password', label: 'Password', type: 'password' as const }]),
          { name: 'category', label: 'Category', placeholder: 'muse', hint: 'Keeps Muse 360’s downloads apart from everything else.' },
        ]} onSubmit={async (v) => { await api('/download-clients', { json: { name: v.name, implementation: impl, category: v.category || undefined, settings: clean({ url: v.url, username: v.username ?? '', password: v.password ?? '', apiKey: v.apiKey ?? '', category: v.category }) } }); setImpl(undefined); reload(); }} />
      )}
    </Panel>
    <PathMappings clients={data ?? []} />
    <ConfigPanel section="downloads" />
    </>
  );
}

// ---------- Folder names (remote path mappings) ----------
type Mapping = { id: string; clientId: string | null; remote: string; local: string };
function PathMappings({ clients }: { clients: { id: string; name: string }[] }) {
  const { data, reload } = useApi<Mapping[]>('/path-mappings');
  if (!data) return null;
  const name = (id: string | null) => (id ? clients.find((c) => c.id === id)?.name ?? 'A removed client' : 'Every client');
  return (
    <Panel title="Folder names" lede="When a download client runs in Docker or on another computer, it may call a folder something different from what Muse 360 sees. Tell Muse 360 how to read its folder names. Muse 360 also suggests one in Needs attention when a download can’t be found.">
      {data.length > 0 && (
        <ul className="rows">
          {data.map((m) => (
            <li key={m.id} className="row">
              <div className="row-main"><span className="row-title">{name(m.clientId)}: <code>{m.remote}</code> is <code>{m.local}</code> for Muse 360</span></div>
              <button className="pill pill-glass" onClick={async () => { await api(`/path-mappings/${m.id}`, { method: 'DELETE' }); reload(); }}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      <Form submit="Add" fields={[
        { name: 'clientId', label: 'Download client', type: 'select', options: [['', 'Every client'], ...clients.map((c) => [c.id, c.name] as [string, string])] },
        { name: 'remote', label: 'The client calls it', placeholder: '/downloads', required: true },
        { name: 'local', label: 'Muse 360 sees it as', placeholder: '/mnt/data/downloads', required: true },
      ]} onSubmit={async (v) => { await api('/path-mappings', { json: { clientId: v.clientId || null, remote: v.remote, local: v.local } }); toast('Saved.'); reload(); }} />
    </Panel>
  );
}

// ---------- Behaviour settings (Files and import, Download handling, Release searching) ----------
type ConfigField = Field & { name: string };
const CONFIG_FIELDS: Record<'media' | 'downloads' | 'indexing', { title: string; lede: string; fields: ConfigField[] }> = {
  media: {
    title: 'Importing files',
    lede: 'What Muse 360 does with a file once it’s downloaded.',
    fields: [
      { name: 'renameOnImport', label: 'Rename files on import', type: 'checkbox', hint: 'Uses the naming format above. Off keeps the original name, still in the title’s folder.' },
      { name: 'colonReplacement', label: 'Colons in titles become', type: 'select', options: [['delete', 'Nothing (Mission Impossible)'], ['dash', 'A dash (Mission- Impossible)'], ['spaceDash', 'Space and dash (Mission - Impossible)'], ['smart', 'Smart: “ - ” between words, “-” in numbers like 12-30']] },
      { name: 'multiEpisodeStyle', label: 'Files with several episodes are named', type: 'select', options: [['prefixedRange', 'S01E01-E03'], ['range', 'S01E01-03'], ['repeat', 'S01E01E02E03'], ['duplicate', 'S01E01.S01E02.S01E03']] },
      { name: 'importExtraFiles', label: 'Bring extra files along', type: 'checkbox', hint: 'Subtitles and the like.' },
      { name: 'extraFileExtensions', label: 'Extra file types', placeholder: 'srt,ass,nfo', hint: 'Comma separated. Only files named like the video come along.' },
      { name: 'propers', label: 'Propers and repacks', type: 'select', hint: 'Fixed re-releases of the same file.', options: [['preferAndUpgrade', 'Prefer them, and replace a file of the same quality'], ['doNotUpgrade', 'Prefer them, but don’t replace a file I have'], ['doNotPrefer', 'Treat them like any other release']] },
      { name: 'minFreeSpaceMb', label: 'Free space to keep on the library drive', type: 'size', zero: 'No check', hint: 'Only checked when a file has to be copied; hardlinks take no space.' },
      { name: 'deleteEmptyFolders', label: 'Remove empty folders', type: 'checkbox', hint: 'Those left behind after a rename, upgrade or removal.' },
      { name: 'recycleBinPath', label: 'Recycle bin folder', placeholder: 'A .recycle folder in each library folder', hint: 'Replaced and removed files go here, so you can undo.' },
      { name: 'recycleBinDays', label: 'Empty the recycle bin after', type: 'number', unit: 'days', zero: 'Never', hint: 'Leave empty to keep files until you empty it yourself.' },
    ],
  },
  downloads: {
    title: 'Download handling',
    lede: 'What happens when a download finishes, fails or stalls.',
    fields: [
      { name: 'completedHandling', label: 'Import finished downloads automatically', type: 'checkbox', hint: 'Off: they wait for you under Downloads.' },
      { name: 'redownloadFailed', label: 'When a download fails, look for another release', type: 'checkbox' },
      { name: 'removeFailed', label: 'Remove failed downloads from the client', type: 'checkbox', hint: 'Their data goes too.' },
      { name: 'stallMinutes', label: 'Give up on a stalled download after', type: 'number', unit: 'minutes', zero: 'Never' },
    ],
  },
  indexing: {
    title: 'Release searching',
    lede: 'Limits that apply to every indexer.',
    fields: [
      { name: 'rssIntervalMinutes', label: 'Check indexers for new releases every', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Searches still run when you add a title.' },
      { name: 'minimumAgeMinutes', label: 'Usenet: wait until a post is this old', type: 'number', unit: 'minutes', zero: 'No wait', hint: 'Gives new posts time to reach every server.' },
      { name: 'retentionDays', label: 'Usenet: your provider keeps posts for', type: 'number', unit: 'days', zero: 'No limit', hint: 'Older posts are skipped.' },
      { name: 'maximumSizeMb', label: 'Skip releases larger than', type: 'size', zero: 'No limit' },
      { name: 'backgroundSearchesPerRun', label: 'Titles to search in the background every 6 hours', type: 'number', zero: 'Off', hint: 'Missing titles first, then upgrades, longest-unsearched first. Keep it low so indexers don’t limit you.' },
      { name: 'movieAvailability', label: 'Start looking for a movie once it’s', type: 'select', options: [['released', 'Out on disc or streaming'], ['inCinemas', 'In cinemas (expect camcorder copies at first)'], ['announced', 'Announced (searches before anything exists)']] },
      { name: 'availabilityDaysEarly', label: 'Start looking this early', type: 'number', unit: 'days before', zero: '0', hint: 'Good copies often appear a little before the official date.' },
    ],
  },
};

function ConfigPanel({ section }: { section: keyof typeof CONFIG_FIELDS }) {
  const { data, reload } = useApi<{ values: Record<string, string | number | boolean> }>(`/settings/config/${section}`);
  const spec = CONFIG_FIELDS[section];
  if (!data) return null;
  return (
    <Panel title={spec.title} lede={spec.lede}>
      <Form initial={toForm(spec.fields, data.values)} fields={spec.fields} onSubmit={async (v) => {
        await api(`/settings/config/${section}`, { method: 'PUT', json: fromForm(spec.fields, v) });
        toast('Saved.');
        reload();
      }} />
    </Panel>
  );
}

// ---------- Own metadata keys ----------
function MetadataKeys() {
  const { data, reload } = useApi<{ tmdb: boolean; tvdb: boolean; omdb: boolean; opensubtitles: boolean }>('/settings/metadata-keys');
  if (!data) return null;
  const save = async (json: Record<string, string | null>) => {
    await api('/settings/metadata-keys', { method: 'PUT', json });
    toast('Saved. Restart Muse 360 to use it.');
    reload();
  };
  const key = (set: boolean) => (set ? 'Yours is set (leave empty to keep it)' : undefined);
  return (
    <Panel title="Metadata keys" lede="Muse 360 comes with its own TMDB and TheTVDB keys. To use yours instead (or enable SRT subtitle search), add them here.">
      <Form fields={[
        { name: 'tmdb', label: 'TMDB key', type: 'password', placeholder: key(data.tmdb), hint: 'themoviedb.org → Settings → API.' },
        { name: 'tvdb', label: 'TheTVDB key', type: 'password', placeholder: key(data.tvdb), hint: 'thetvdb.com → Dashboard → API keys.' },
        { name: 'omdb', label: 'OMDb key (optional)', type: 'password', placeholder: key(data.omdb), hint: 'Adds IMDb, Rotten Tomatoes and Metacritic scores to title pages. Free at omdbapi.com → API key.' },
        { name: 'opensubtitles', label: 'OpenSubtitles key (optional)', type: 'password', placeholder: key(data.opensubtitles), hint: 'Enables searching and downloading clean SRT subtitles from each title’s Plex tab.' },
      ]} onSubmit={async (v) => save(Object.fromEntries(Object.entries(v).filter(([, x]) => x)))} />
      {(data.tmdb || data.tvdb) && <button className="link-btn" onClick={() => save({ tmdb: null, tvdb: null })}>Go back to Muse 360’s keys</button>}
      {data.omdb && <button className="link-btn" onClick={() => save({ omdb: null })}>Remove the OMDb key</button>}
      {data.opensubtitles && <button className="link-btn" onClick={() => save({ opensubtitles: null })}>Remove the OpenSubtitles key</button>}
    </Panel>
  );
}

// ---------- Naming and files ----------
/** What a naming format gives for a made-up title. Mirrors formatName on the server, without the colon and unsafe-character rules. */
const SAMPLE: Record<string, string | number> = { year: 2023, quality: '1080p Blu-ray', season: 1, episode: 3, episodeTitle: 'In Perpetuity' };
const sampleName = (title: string, ext = '') => (fmt: string) =>
  fmt.replace(/\{(\w+)(?::(0+))?\}/g, (_m, k: string, pad?: string) => {
    const val = k === 'title' ? title : SAMPLE[k];
    return val === undefined ? '' : pad && typeof val === 'number' ? String(val).padStart(pad.length, '0') : String(val);
  }).replace(/\(\s*\)|\[\s*\]/g, '').replace(/(\s+-)+\s*$/, '').trim() + ext;
const NAMING: Field[] = [
  { name: 'movieFolder', label: 'Movie folder', example: sampleName('Oppenheimer') },
  { name: 'movieFile', label: 'Movie file', example: sampleName('Oppenheimer', '.mkv') },
  { name: 'seriesFolder', label: 'Show folder', example: sampleName('Severance') },
  { name: 'seasonFolder', label: 'Season folder', example: sampleName('Severance') },
  { name: 'episodeFile', label: 'Episode file', example: sampleName('Severance', '.mkv') },
];
function Files() {
  const { data, reload } = useApi<{ naming: Record<string, string>; hardlinkOnly: boolean; shareRuleTags: boolean }>('/settings/media');
  if (!data) return null;
  return (
    <>
    <Panel title="Naming" lede="How Muse 360 names what it imports. Available pieces: {title} {year} {season:00} {episode:00} {episodeTitle} {quality}.">
      <Form initial={{ ...data.naming, hardlinkOnly: data.hardlinkOnly ? 'true' : '', shareRuleTags: data.shareRuleTags ? 'true' : '' }}
        fields={[...NAMING, { name: 'hardlinkOnly', label: 'Only hardlink, never copy', type: 'checkbox', hint: 'Keeps seeding without using extra space.' },
          { name: 'shareRuleTags', label: 'Share the patterns of my custom rules', type: 'checkbox', hint: 'So Muse 360 can learn those tags. Only the patterns are sent.' }]}
        onSubmit={async (v) => { const { hardlinkOnly, shareRuleTags, ...naming } = v; await api('/settings/media', { method: 'PUT', json: { naming, hardlinkOnly: hardlinkOnly === 'true', shareRuleTags: shareRuleTags === 'true' } }); toast('Saved.'); reload(); }} />
    </Panel>
    <SubtitlesPanel />
    <ConfigPanel section="media" />
    </>
  );
}

const SUB_LANGS: [string, string][] = [['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['ja', 'Japanese'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ko', 'Korean']];
type SubPolicyRes = { enabled: boolean; languages: string[]; fix4kBurnIn: boolean; hearingImpaired: boolean; configured: boolean };

function SubtitlesPanel() {
  const { data, reload } = useApi<SubPolicyRes>('/settings/subtitles');
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  if (!data) return null;
  const save = async (patch: Partial<SubPolicyRes>) => {
    setBusy(true);
    try {
      await api('/settings/subtitles', { method: 'PUT', json: patch });
      reload();
      toast('Subtitle policy saved.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const toggleLang = (code: string) => {
    const has = data.languages.includes(code);
    const next = has ? data.languages.filter((l) => l !== code) : [...data.languages, code];
    if (!next.length) return;
    void save({ languages: next });
  };
  const runNow = async () => {
    setSyncing(true);
    try {
      const r = await api<{ scanned: number; downloaded: number; skipped: number }>('/subtitles/sync', { json: {} });
      toast(`Scanned ${r.scanned} ${r.scanned === 1 ? 'file' : 'files'}: downloaded ${r.downloaded} SRT ${r.downloaded === 1 ? 'subtitle' : 'subtitles'}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncing(false);
    }
  };
  return (
    <Panel title="Automatic subtitles" lede="Fetch clean SRT sidecar subtitles via OpenSubtitles after imports and on a 6-hour schedule so Plex and Jellyfin direct play instead of burning in image subtitles.">
      {!data.configured && (
        <div className="callout">
          <strong>OpenSubtitles key needed</strong>
          <p className="muted">Add your OpenSubtitles API key in Settings → Metadata keys (or set <code>OPENSUBTITLES_API_KEY</code>) to enable automatic SRT downloads.</p>
        </div>
      )}
      <div className="form">
        <label className="switch">
          <input type="checkbox" checked={data.enabled} disabled={busy} onChange={(e) => void save({ enabled: e.target.checked })} />
          <span>Automatically fetch missing SRT subtitles</span>
        </label>
        <div>
          <small className="muted">Preferred languages</small>
          <div className="chips" role="group" aria-label="Preferred subtitle languages" style={{ marginTop: '0.35rem' }}>
            {SUB_LANGS.map(([code, label]) => (
              <button key={code} type="button" aria-pressed={data.languages.includes(code)} disabled={busy} onClick={() => toggleLang(code)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="switch">
          <input type="checkbox" checked={data.fix4kBurnIn} disabled={busy} onChange={(e) => void save({ fix4kBurnIn: e.target.checked })} />
          <span>Replace 4K PGS/ASS burn-in traps with clean SRT sidecars</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={data.hearingImpaired} disabled={busy} onChange={(e) => void save({ hearingImpaired: e.target.checked })} />
          <span>Prefer SDH (hearing impaired) subtitles</span>
        </label>
        <div className="toolbar">
          <button type="button" className="pill pill-glass" disabled={syncing || !data.configured} onClick={() => void runNow()}>
            {syncing ? 'Scanning library…' : 'Scan for missing subtitles now'}
          </button>
        </div>
      </div>
    </Panel>
  );
}

/** Everything the search box can find: sections, panels and single settings. `show` is what to scroll to. */
type Found = { section: SectionId; label: string; show?: string };
let found: Found[] | undefined;
function searchIndex(): Found[] {
  const fields = (section: SectionId, list: Field[]) => list.map((f): Found => ({ section, label: f.label, show: `[data-setting="${f.name}"]` }));
  const extra = (section: SectionId, ...labels: string[]) => labels.map((label): Found => ({ section, label }));
  return found ??= [
    ...SECTIONS.map(([section, label]): Found => ({ section, label })),
    ...Object.entries(PANELS).flatMap(([section, panels]) => panels.map((label): Found => ({ section: section as SectionId, label, show: `#${slug(label)}` }))),
    ...fields('files', NAMING), ...fields('files', CONFIG_FIELDS.media.fields), ...fields('clients', CONFIG_FIELDS.downloads.fields), ...fields('indexers', CONFIG_FIELDS.indexing.fields),
    { section: 'files', label: 'Only hardlink, never copy', show: '[data-setting="hardlinkOnly"]' },
    ...extra('files', 'Automatic subtitles', 'OpenSubtitles SRT'),
    ...extra('keys', 'TMDB key', 'TheTVDB key', 'OMDb key (IMDb, Rotten Tomatoes scores)', 'OpenSubtitles key'),
    ...extra('servers', 'Emby', 'Webhook for instant updates', 'Import watch history', 'Unmatched titles', 'Server health'),
    ...extra('indexers', 'Prowlarr', 'Torznab and Newznab', 'Minimum seeders'),
    ...extra('clients', 'qBittorrent, Transmission, Deluge, rTorrent', 'SABnzbd, NZBGet', 'Remote path mappings (Docker)'),
    ...extra('people', 'Invites', 'Plex libraries shared with each person', 'Roles and limits', 'Rating limit and request quota', 'Request routing rules'),
    ...extra('signin', 'Single sign-on (OpenID Connect)', 'Muse 360’s address'),
    ...extra('notifications', 'Discord, ntfy, Telegram, Pushover', 'Email, webhook, Apprise', 'Browser notifications'),
    ...extra('cleanup', 'Restore from a backup', 'Daily backups', 'Remove watched titles'),
    ...extra('import', 'Sonarr', 'Radarr', 'Lidarr', 'Seerr and Overseerr', 'Tautulli'),
    ...extra('account', 'Password', 'API key', 'Trakt', 'Watchlist sync', 'Colour-blind friendly colours', 'Sign out', 'Link Plex account', 'Plex Home profiles', 'Switch profile'),
  ];
}

// ---------- Notifications ----------
const CHANNELS: Record<string, { label: string; fields: Field[] }> = {
  discord: { label: 'Discord', fields: [{ name: 'webhookUrl', label: 'Webhook URL', type: 'url', required: true }] },
  ntfy: { label: 'ntfy', fields: [{ name: 'serverUrl', label: 'Server', type: 'url', placeholder: 'https://ntfy.sh' }, { name: 'topic', label: 'Topic', required: true }, { name: 'token', label: 'Access token', type: 'password' }] },
  telegram: { label: 'Telegram', fields: [{ name: 'botToken', label: 'Bot token', type: 'password', required: true }, { name: 'chatId', label: 'Chat ID', required: true }] },
  pushover: { label: 'Pushover', fields: [{ name: 'appToken', label: 'App token', type: 'password', required: true }, { name: 'userKey', label: 'User key', required: true }] },
  email: { label: 'Email', fields: [{ name: 'host', label: 'SMTP server', required: true }, { name: 'port', label: 'Port', type: 'number', placeholder: '587' }, { name: 'username', label: 'Username' }, { name: 'password', label: 'Password', type: 'password' }, { name: 'from', label: 'From', required: true }, { name: 'to', label: 'To (comma separated)', required: true }] },
  webhook: { label: 'Webhook', fields: [{ name: 'url', label: 'URL', type: 'url', required: true }] },
  apprise: { label: 'Apprise', fields: [{ name: 'serverUrl', label: 'Apprise server', type: 'url', required: true }, { name: 'urls', label: 'Notification URLs' }] },
};
const EVENT_LABEL: Record<string, string> = {
  grabbed: 'Download started', imported: 'Ready to watch', upgraded: 'Upgraded to better quality', failed: 'Download failed',
  'request.created': 'New request', 'request.approved': 'Request approved', 'request.declined': 'Request declined', 'request.available': 'Request ready on Plex',
  'issue.created': 'Problem reported', 'issue.resolved': 'Problem fixed', health: 'Something needs attention',
  'playback.started': 'Playback started', 'playback.transcode': 'Video transcoding alert', 'playback.concurrent': 'Too many concurrent streams', 'media.digest': 'Weekly “Recently added” digest',
};

type PlaybackPolicyCfg = {
  concurrentLimit: number; enforceConcurrent: boolean; autoStopPausedMinutes: number; pausedMessage: string;
  guard4kTranscode: 'off' | 'alert' | 'grab1080p' | 'stop'; transcode4kMessage: string; exemptUserIds: string[]; dryRun: boolean;
};

function PlaybackPolicies() {
  const { data, reload } = useApi<PlaybackPolicyCfg>('/settings/playback');
  const { data: users } = useApi<{ id: string; username: string }[]>('/users');
  if (!data) return null;
  const toggleExempt = async (uid: string) => {
    const next = data.exemptUserIds.includes(uid) ? data.exemptUserIds.filter((x) => x !== uid) : [...data.exemptUserIds, uid];
    await api('/settings/playback', { method: 'PUT', json: { exemptUserIds: next } });
    toast('Updated exempt users.');
    reload();
  };
  return (
    <Panel title="Automated stream policies" lede="Automatically handle long-paused streams, 4K transcodes, or concurrent stream limits on Plex. Leave Dry run on to preview actions in Activity before stopping streams.">
      <Form
        key={JSON.stringify(data)}
        submit="Save stream policies"
        initial={{
          dryRun: data.dryRun ? 'true' : '',
          concurrentLimit: String(data.concurrentLimit || ''),
          enforceConcurrent: data.enforceConcurrent ? 'true' : '',
          autoStopPausedMinutes: String(data.autoStopPausedMinutes || ''),
          pausedMessage: data.pausedMessage,
          guard4kTranscode: data.guard4kTranscode,
          transcode4kMessage: data.transcode4kMessage,
        }}
        fields={[
          { name: 'dryRun', label: 'Dry run (log & alert only — don’t actually stop streams)', type: 'checkbox' },
          { name: 'autoStopPausedMinutes', label: 'Auto-stop streams paused longer than', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Frees up transcode slots and server RAM.' },
          { name: 'pausedMessage', label: 'Paused-stream message shown on Plex' },
          {
            name: 'guard4kTranscode',
            label: 'When a remote 4K video transcode starts',
            type: 'select',
            options: [
              ['off', 'Do nothing'],
              ['alert', 'Alert only'],
              ['grab1080p', 'Automatically add a 1080p extra copy & search'],
              ['stop', 'Auto-stop stream with a message'],
            ],
          },
          { name: 'transcode4kMessage', label: '4K transcode message shown on Plex' },
          { name: 'concurrentLimit', label: 'Concurrent streams per person limit', type: 'number', unit: 'streams', zero: 'Off' },
          { name: 'enforceConcurrent', label: 'Auto-stop streams over the concurrent limit', type: 'checkbox' },
        ]}
        onSubmit={async (v) => {
          await api('/settings/playback', {
            method: 'PUT',
            json: {
              dryRun: v.dryRun === 'true',
              concurrentLimit: Math.max(0, Number(v.concurrentLimit) || 0),
              enforceConcurrent: v.enforceConcurrent === 'true',
              autoStopPausedMinutes: Math.max(0, Number(v.autoStopPausedMinutes) || 0),
              pausedMessage: v.pausedMessage,
              guard4kTranscode: v.guard4kTranscode as PlaybackPolicyCfg['guard4kTranscode'],
              transcode4kMessage: v.transcode4kMessage,
            },
          });
          toast('Saved stream policies.');
          reload();
        }}
      />
      {users && users.length > 0 && (
        <div className="form">
          <p className="muted">VIP / exempt from auto-stop:</p>
          <div className="chips" role="group" aria-label="Exempt users">
            {users.map((u) => (
              <button key={u.id} type="button" aria-pressed={data.exemptUserIds.includes(u.id)} onClick={() => void toggleExempt(u.id)}>
                {u.username}
              </button>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}

function Notifications() {
  const { data, reload } = useApi<{ id: string; name: string; kind: string; eventTypes: string[] }[]>('/notifications');
  const [kind, setKind] = useState<string>();
  const [events, setEvents] = useState<string[]>(['imported', 'failed', 'request.created', 'request.available', 'health']);
  const toConfig = (v: Record<string, string>) => ({ type: kind, ...clean(v), ...(v.port ? { port: Number(v.port) } : {}), ...(kind === 'email' ? { to: v.to!.split(',').map((s) => s.trim()) } : {}) });
  return (
    <>
    <Panel title="Notifications" lede="Tell people when something is ready on Plex, transcoding, failed or needs a decision. Muse 360 sends a test message before saving.">
      {data && data.length > 0 && (
        <ul className="rows">
          {data.map((c) => (
            <li key={c.id} className="row">
              <div className="row-main"><span className="row-title">{c.name}</span><small className="muted">{CHANNELS[c.kind]?.label ?? c.kind}: {c.eventTypes.map((e) => EVENT_LABEL[e] ?? e).join(', ')}</small></div>
              <button className="pill pill-glass" onClick={() => del(`/notifications/${c.id}`, c.name, reload)}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      <BrowserPush onDone={reload} />
      <div className="chips" role="group" aria-label="Add a channel">
        {Object.entries(CHANNELS).map(([id, c]) => <button key={id} aria-pressed={kind === id} onClick={() => setKind(kind === id ? undefined : id)}>{c.label}</button>)}
      </div>
      {kind && (
        <>
          <fieldset className="checks">
            <legend>Send a message when</legend>
            {Object.entries(EVENT_LABEL).map(([e, l]) => (
              <label key={e} className="switch"><input type="checkbox" checked={events.includes(e)} onChange={(x) => setEvents(x.target.checked ? [...events, e] : events.filter((y) => y !== e))} /> <span>{l}</span></label>
            ))}
          </fieldset>
          <Form key={kind} submit="Send test and save" initial={{ name: CHANNELS[kind]!.label }} fields={[{ name: 'name', label: 'Name', required: true }, ...CHANNELS[kind]!.fields]}
            onSubmit={async ({ name, ...v }) => { await api('/notifications', { json: { name, config: toConfig(v), eventTypes: events } }); toast('Test sent and saved.'); setKind(undefined); reload(); }} />
        </>
      )}
    </Panel>
    <PlaybackPolicies />
    </>
  );
}

/** Web push for this browser: service worker + VAPID key from the server. */
export function BrowserPush({ onDone }: { onDone?: () => void }) {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window;
  const [state, setState] = useState<'idle' | 'busy' | 'on'>('idle');
  if (!supported) return <p className="muted">This browser can’t show notifications from Muse 360. On iPhone, add Muse 360 to your Home Screen first.</p>;
  const turnOn = async () => {
    setState('busy');
    try {
      if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in your browser’s site settings.');
      const reg = await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      const { publicKey } = await api<{ publicKey: string }>('/push/key');
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      await api('/push/subscribe', { json: { subscription: sub.toJSON() } });
      setState('on');
      toast('Notifications are on for this browser.');
      onDone?.();
    } catch (e) {
      setState('idle');
      toast((e as Error).message);
    }
  };
  return state === 'on' ? <p className="s-available">Notifications are on for this browser.</p>
    : <button className="pill pill-glass" disabled={state === 'busy'} onClick={turnOn}>Turn on notifications in this browser</button>;
}

// ---------- People ----------
const ROLES: [string, string][] = [['admin', 'Full control'], ['request', 'Can ask for titles'], ['auto_approve', 'Requests are added without approval'], ['manage_requests', 'Can approve requests'], ['create_issues', 'Can report problems'], ['manage_issues', 'Can fix reported problems']];
type UserRow = { id: string; username: string; email: string | null; avatar: string | null; roles: string[]; ratingCap: string | null; quota: { movie?: { limit: number; days: number }; tv?: { limit: number; days: number } }; plexId: string | null; jellyfinId: string | null; sso: boolean; password: boolean; requests: number };
type Account = { id: string; name: string; thumb: string | null };
type Accounts = { plex: Account[] | null; jellyfin: Account[] | null; jellyfinKind: 'jellyfin' | 'emby' | null };
type PlexShareRow = { userId: string | null; plexId: string | null; username: string; email: string | null; pending: boolean; libraries: string[] };
type Sharing = { available: false } | { available: true; server: string; libraries: { key: string; title: string; type: string }[]; shares: PlexShareRow[] };

/** Shrinks a picked image to a 160px square (centre crop), small enough to keep with the account. */
function squareImage(file: File): Promise<string> {
  return new Promise((done, fail) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = 160;
      const side = Math.min(img.width, img.height);
      c.getContext('2d')!.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 160, 160);
      URL.revokeObjectURL(img.src);
      done(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => fail(new Error('That file isn’t an image Muse 360 can read.'));
    img.src = URL.createObjectURL(file);
  });
}

function People() {
  const { data, reload } = useApi<UserRow[]>('/users');
  const { data: accounts } = useApi<Accounts>('/users/accounts');
  const { data: sharing, reload: reloadSharing } = useApi<Sharing>('/plex/sharing');
  const me = useMe();
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string>();
  const patch = async (u: UserRow, body: object) => {
    await api(`/users/${u.id}`, { method: 'PATCH', json: body }).catch((e: Error) => toast(e.message));
    reload();
  };
  const jfName = accounts?.jellyfinKind === 'emby' ? 'Emby' : 'Jellyfin';
  const importFrom = async (path: string, from: string) => {
    try {
      const r = await api<{ added: number; linked: number }>(path, { method: 'POST' });
      toast(r.added || r.linked ? `Added ${r.added} and linked ${r.linked} ${r.added + r.linked === 1 ? 'person' : 'people'} from ${from}.` : `Everyone on ${from} is already here.`);
      reload();
    } catch (e) { toast((e as Error).message); }
  };
  return (
    <>
    <Panel title="People" lede="Everyone who can use Muse 360. Link each person to their Plex, Jellyfin or Emby account so their watch history and sign-in follow them. Invite anyone else with a link.">
      <div className="toolbar">
        {accounts?.plex && <button className="pill pill-glass" onClick={() => importFrom('/users/import-plex', 'Plex')}>Add everyone from Plex</button>}
        {accounts?.jellyfin && <button className="pill pill-glass" onClick={() => importFrom('/users/import-jellyfin', jfName)}>Add everyone from {jfName}</button>}
        <button className="pill pill-glass" onClick={() => setAdding((a) => !a)}>Add a person</button>
      </div>
      {adding && (
        <Form submit="Add person" fields={[{ name: 'username', label: 'Username', required: true }, { name: 'email', label: 'Email' }, { name: 'password', label: 'Password', type: 'password', hint: 'At least 8 characters. Leave empty if they’ll sign in with Plex, Jellyfin or Emby.' }]}
          onSubmit={async (v) => { await api('/users', { json: clean(v) }); setAdding(false); reload(); }} />
      )}
      <ul className="members">
        {data?.map((u) => <Person key={u.id} u={u} you={u.id === me?.id} open={open === u.id} toggle={() => setOpen(open === u.id ? undefined : u.id)} people={data} accounts={accounts} jfName={jfName} patch={(b) => patch(u, b)} reload={() => { reload(); reloadSharing(); }}
          sharing={sharing?.available ? sharing : undefined} />)}
      </ul>
      <Invites sharing={sharing?.available ? sharing : undefined} onDone={reloadSharing} />
      <PlexLifecycle onChange={() => { reload(); reloadSharing(); }} />
    </Panel>
    <RequestRulesPanel people={data ?? []} />
    </>
  );
}

type RequestRuleRow = {
  id: string; name: string; priority: number; enabled: boolean; mediaType: 'movie' | 'tv' | 'music' | null;
  is4k: boolean | null; genres: string[]; languages: string[]; userIds: string[];
  targetId: string | null; targetName: string | null; rootFolderId: string | null; rootFolderPath: string | null;
  autoApprove: boolean | null;
};

function RequestRulesPanel({ people }: { people: UserRow[] }) {
  const { data: rules, reload } = useApi<RequestRuleRow[]>('/request-rules');
  const { data: targets } = useApi<{ id: string; name: string }[]>('/quality/targets');
  const { data: roots } = useApi<{ id: string; path: string; kind: string }[]>('/roots');
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [mediaType, setMediaType] = useState<string>('');
  const [is4k, setIs4k] = useState<string>('');
  const [genres, setGenres] = useState('');
  const [languages, setLanguages] = useState('');
  const [targetId, setTargetId] = useState('');
  const [rootFolderId, setRootFolderId] = useState('');
  const [autoApprove, setAutoApprove] = useState('');
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await api('/request-rules', {
        json: {
          name: name.trim(),
          mediaType: mediaType || null,
          is4k: is4k === '' ? null : is4k === 'true',
          genres: genres.split(',').map((s) => s.trim()).filter(Boolean),
          languages: languages.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
          targetId: targetId || null,
          rootFolderId: rootFolderId || null,
          autoApprove: autoApprove === '' ? null : autoApprove === 'true',
        },
      });
      setName(''); setMediaType(''); setIs4k(''); setGenres(''); setLanguages(''); setTargetId(''); setRootFolderId(''); setAutoApprove('');
      setAdding(false);
      reload();
      toast('Request routing rule added.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (r: RequestRuleRow) => {
    await api(`/request-rules/${r.id}`, { method: 'PUT', json: { enabled: !r.enabled } }).catch((e: Error) => toast(e.message));
    reload();
  };

  const summary = (r: RequestRuleRow) => {
    const cond = [
      r.mediaType ? r.mediaType.toUpperCase() : 'Any type',
      r.is4k === true ? '4K' : r.is4k === false ? 'Standard' : null,
      r.genres.length ? `Genres: ${r.genres.join(', ')}` : null,
      r.languages.length ? `Lang: ${r.languages.join(', ')}` : null,
      r.userIds.length ? `Users: ${r.userIds.map((id) => people.find((p) => p.id === id)?.username ?? id.slice(0, 6)).join(', ')}` : null,
    ].filter(Boolean).join(' · ');
    const dest = [
      r.targetName && `Quality: ${r.targetName}`,
      r.rootFolderPath && `Folder: ${r.rootFolderPath}`,
      r.autoApprove === true ? 'Auto-approve' : r.autoApprove === false ? 'Require approval' : null,
    ].filter(Boolean).join(' · ');
    return `${cond} → ${dest || 'Default routing'}`;
  };

  return (
    <Panel title="Request routing rules" lede="Automatically route incoming requests to a Quality Target, root folder, or approval mode based on media type, genre, language, or 4K flag.">
      <div className="toolbar">
        <button type="button" className="pill pill-glass" onClick={() => setAdding((a) => !a)}>{adding ? 'Cancel' : 'Add a routing rule'}</button>
      </div>
      {adding && (
        <div className="form" style={{ marginBottom: '1rem' }}>
          <label>Rule name<input aria-label="Rule name" placeholder="e.g. Anime → 1080p Anime folder" value={name} onChange={(e) => setName(e.target.value)} /></label>
          <div className="member-fields">
            <label className="select-label">Media type
              <select value={mediaType} onChange={(e) => setMediaType(e.target.value)}>
                <option value="">Any media type</option>
                <option value="movie">Movies</option>
                <option value="tv">TV shows</option>
                <option value="music">Music</option>
              </select>
            </label>
            <label className="select-label">Resolution flag
              <select value={is4k} onChange={(e) => setIs4k(e.target.value)}>
                <option value="">Any</option>
                <option value="true">4K requests only</option>
                <option value="false">Standard (non-4K) only</option>
              </select>
            </label>
            <label>Genres (comma separated)<input placeholder="Animation, Documentary" value={genres} onChange={(e) => setGenres(e.target.value)} /></label>
            <label>Original languages (ISO code)<input placeholder="ja, ko" value={languages} onChange={(e) => setLanguages(e.target.value)} /></label>
            <label className="select-label">Quality target
              <select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                <option value="">Default quality target</option>
                {targets?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
            <label className="select-label">Root folder
              <select value={rootFolderId} onChange={(e) => setRootFolderId(e.target.value)}>
                <option value="">Default root folder</option>
                {roots?.map((r) => <option key={r.id} value={r.id}>{r.path} ({r.kind})</option>)}
              </select>
            </label>
            <label className="select-label">Approval override
              <select value={autoApprove} onChange={(e) => setAutoApprove(e.target.value)}>
                <option value="">Use person’s role</option>
                <option value="true">Auto-approve</option>
                <option value="false">Always require approval</option>
              </select>
            </label>
          </div>
          <div className="toolbar">
            <button type="button" className="pill pill-white" disabled={busy || !name.trim()} onClick={() => void create()}>{busy ? 'Saving…' : 'Save rule'}</button>
          </div>
        </div>
      )}
      {rules && rules.length > 0 ? (
        <ul className="rows">
          {rules.map((r) => (
            <li key={r.id} className="row">
              <div className="row-main">
                <span className="row-title">{r.name}{!r.enabled && <small className="muted"> (paused)</small>}</span>
                <small className="muted">{summary(r)}</small>
              </div>
              <div className="row-actions">
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void toggle(r)}>{r.enabled ? 'Pause' : 'Enable'}</button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => del(`/request-rules/${r.id}`, r.name, reload)}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No routing rules yet. All approved requests use your default quality target and root folder.</p>
      )}
    </Panel>
  );
}

function Person({ u, you, open, toggle, people, accounts, jfName, patch, reload, sharing }: { u: UserRow; you: boolean; open: boolean; toggle: () => void; people: UserRow[]; accounts?: Accounts; jfName: string; patch: (b: object) => Promise<void>; reload: () => void; sharing?: Extract<Sharing, { available: true }> }) {
  const share = sharing?.shares.find((s) => s.userId === u.id);
  const setLibraries = async (libraries: string[]) => {
    try { await api(`/users/${u.id}/plex-libraries`, { method: 'PUT', json: { libraries } }); } catch (e) { toast((e as Error).message); }
    reload();
  };
  const remove = async () => {
    if (!share) return del(`/users/${u.id}`, u.username, reload);
    if (!confirm(`Remove ${u.username}? They’ll also lose access to ${sharing!.server} on Plex.`)) return;
    try { await api(`/users/${u.id}?plex=unshare`, { method: 'DELETE' }); reload(); } catch (e) { toast((e as Error).message); }
  };
  const signIns = [u.plexId && 'Plex', u.jellyfinId && jfName, u.sso && 'Single sign-on', u.password && 'Password'].filter(Boolean).join(', ') || 'No way to sign in yet';
  const link = (key: 'plexId' | 'jellyfinId', list: Account[], label: string) => {
    const owner = (id: string) => people.find((p) => p[key] === id && p.id !== u.id);
    const current = u[key];
    return (
      <label className="select-label">{label}
        <select value={current ?? ''} onChange={(e) => {
          const a = list.find((x) => x.id === e.target.value);
          void patch({ [key]: a?.id ?? null, ...(a?.thumb && !u.avatar ? { avatar: a.thumb } : {}) });
        }}>
          <option value="">Not linked</option>
          {current && !list.some((a) => a.id === current) && <option value={current}>Linked (not found on the server)</option>}
          {list.map((a) => <option key={a.id} value={a.id} disabled={!!owner(a.id)}>{a.name}{owner(a.id) ? ` (${owner(a.id)!.username})` : ''}</option>)}
        </select>
      </label>
    );
  };
  return (
    <li className="member">
      <button className="member-toggle" aria-expanded={open} onClick={toggle}>
        <Face name={u.username} avatar={u.avatar} size={40} />
        <span className="member-head">
          <span className="row-title">{u.username}{you && <small className="muted"> (you)</small>}</span>
          <small className="muted">{[u.email, signIns, `${u.requests} ${u.requests === 1 ? 'request' : 'requests'}`].filter(Boolean).join(' · ')}</small>
        </span>
        <small className="muted member-role">{u.roles.includes('admin') ? 'Full control' : u.roles.length ? ROLES.filter(([r]) => u.roles.includes(r)).map(([, l]) => l).join(', ') : 'Can only browse'}</small>
        <span className="member-chevron" aria-hidden>›</span>
      </button>
      {open && <>
      <section className="member-section">
        <h4>Picture</h4>
        <div className="toolbar">
          <label className="pill pill-glass file-pick">Change picture
            <input type="file" accept="image/*" aria-label={`Picture for ${u.username}`} onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) await squareImage(file).then((avatar) => patch({ avatar })).catch((err: Error) => toast(err.message));
            }} />
          </label>
          {u.avatar && <button className="pill pill-glass" onClick={() => patch({ avatar: null })}>Remove picture</button>}
        </div>
      </section>

      <section className="member-section">
        <h4>Linked accounts</h4>
        {accounts && (accounts.plex || accounts.jellyfin) ? (
          <div className="member-fields">
            {accounts.plex && link('plexId', accounts.plex, 'Plex')}
            {accounts.jellyfin && link('jellyfinId', accounts.jellyfin, jfName)}
          </div>
        ) : <small className="muted">Connect Plex, Jellyfin or Emby under Plex and Jellyfin to link accounts.</small>}
      </section>

      {sharing && !you && (
        <section className="member-section">
          <h4>Plex libraries</h4>
          <div className="member-roles">
            {sharing.libraries.map((l) => (
              <label key={l.key} className="switch small"><input type="checkbox" checked={!!share?.libraries.includes(l.key)} disabled={!share && !u.plexId && !u.email}
                onChange={(e) => setLibraries(e.target.checked ? [...(share?.libraries ?? []), l.key] : (share?.libraries ?? []).filter((k) => k !== l.key))} /> <span>{l.title}</span></label>
            ))}
          </div>
          <small className="muted">
            {share?.pending ? `Invited to ${sharing.server}; they haven’t accepted on Plex yet.`
              : share ? `Can see these on ${sharing.server}.`
              : u.plexId || u.email ? `${sharing.server} isn’t shared with them. Tick a library to share it.`
              : 'Link their Plex account or add their email to share your Plex server with them.'}
          </small>
        </section>
      )}

      <section className="member-section">
        <h4>What they can do</h4>
        <div className="member-roles">
          {ROLES.map(([r, l]) => (
            <label key={r} className="switch small"><input type="checkbox" checked={u.roles.includes(r)} disabled={you && r === 'admin'} onChange={(e) => patch({ roles: e.target.checked ? [...u.roles, r] : u.roles.filter((x) => x !== r) })} /> <span>{l}</span></label>
          ))}
        </div>
      </section>

      <section className="member-section">
        <h4>Limits</h4>
        <div className="member-fields">
          <label className="select-label">Highest rating
            <select value={u.ratingCap ?? ''} onChange={(e) => patch({ ratingCap: e.target.value || null })}>
              <option value="">No limit</option>
              {['G', 'PG', 'PG-13', 'R', 'TV-Y7', 'TV-PG', 'TV-14'].map((r) => <option key={r}>{r}</option>)}
            </select>
          </label>
          <label className="select-label">Movies per week
            <input type="number" min={0} placeholder="No limit" defaultValue={u.quota.movie?.limit ?? ''} onBlur={(e) => patch({ quota: { ...u.quota, movie: e.target.value ? { limit: Number(e.target.value), days: 7 } : undefined } })} />
          </label>
          <label className="select-label">Seasons per week
            <input type="number" min={0} placeholder="No limit" defaultValue={u.quota.tv?.limit ?? ''} onBlur={(e) => patch({ quota: { ...u.quota, tv: e.target.value ? { limit: Number(e.target.value), days: 7 } : undefined } })} />
          </label>
        </div>
      </section>

      {!you && <section className="member-section"><div className="toolbar"><button className="pill pill-glass" onClick={remove}>Remove {u.username}</button></div></section>}
      </>}
    </li>
  );
}

type InviteRow = { id: string; email: string | null; note: string | null; accessDays?: number | null; expiresAt: string; usedAt: string | null; usedBy: string | null };
function Invites({ sharing, onDone }: { sharing?: Extract<Sharing, { available: true }>; onDone: () => void }) {
  const { data, reload } = useApi<InviteRow[]>('/invites');
  const [link, setLink] = useState<string>();
  const [making, setMaking] = useState(false);
  const open = data?.filter((i) => !i.usedAt && new Date(i.expiresAt) > new Date()) ?? [];
  return (
    <>
      <h3>Invites</h3>
      {open.length > 0 && (
        <ul className="rows">
          {open.map((i) => (
            <li key={i.id} className="row">
              <div className="row-main">
                <span className="row-title">{i.note || i.email || 'Invite link'}</span>
                <small className="muted">{[i.email, i.accessDays ? `${i.accessDays}-day Plex access` : null, `Expires ${new Date(i.expiresAt).toLocaleDateString()}`].filter(Boolean).join(', ')}</small>
              </div>
              <button className="pill pill-glass" onClick={() => del(`/invites/${i.id}`, 'this invite', reload)}>Cancel</button>
            </li>
          ))}
        </ul>
      )}
      {link && <p className="callout">Send this link to the person you’re inviting. It works once and is shown only now. <code className="copy" onClick={() => { void navigator.clipboard?.writeText(link); toast('Copied.'); }}>{link}</code></p>}
      {making ? (
        <Form submit="Make invite link" fields={[
          { name: 'note', label: 'Who it’s for', placeholder: 'Mum' },
          { name: 'email', label: 'Email', hint: sharing ? 'Optional, unless you share Plex libraries below: Plex sends its invite there.' : 'Optional. Saved on their account.' },
          { name: 'days', label: 'Link works for', type: 'select', options: [['7', '7 days'], ['1', '1 day'], ['30', '30 days']] },
          { name: 'accessDays', label: 'Plex access expires after (optional guest trial)', type: 'number', unit: 'days', zero: 'Never', hint: 'Automatically unshares Plex when the trial ends.' },
          { name: 'send', label: 'Email the link to them', type: 'checkbox', hint: 'Uses the email channel under Notifications.' },
          ...(sharing?.libraries.map((l, i) => ({ name: `plex:${l.key}`, label: `Share ${l.title} on Plex`, type: 'checkbox' as const, ...(i === 0 ? { hint: `${sharing.server} is shared with them now; Plex emails them to accept.` } : {}) })) ?? []),
        ]}
          onSubmit={async (v) => {
            const send = v.send === 'true';
            const plexLibraries = Object.keys(v).filter((k) => k.startsWith('plex:') && v[k] === 'true').map((k) => k.slice(5));
            const accessDays = Number(v.accessDays) || 0;
            const r = await api<{ token?: string }>('/invites', { json: { ...clean({ note: v.note, email: v.email }), days: Number(v.days), ...(accessDays > 0 ? { accessDays } : {}), ...(send ? { send, baseUrl: `${location.origin}${location.pathname}` } : {}), ...(plexLibraries.length ? { plexLibraries } : {}) } });
            if (plexLibraries.length) onDone();
            if (r.token) setLink(`${location.origin}${location.pathname}#/invite/${r.token}`);
            else toast(`Invite emailed to ${v.email}.`);
            setMaking(false);
            reload();
          }} />
      ) : <button className="pill pill-glass" onClick={() => { setLink(undefined); setMaking(true); }}>Invite someone</button>}
    </>
  );
}

type LifecycleRes = {
  inactiveDays: number;
  expiring: { userId: string; username: string; email: string | null; avatar: string | null; expiresAt: string; note: string | null }[];
  inactive: { userId: string; username: string; email: string | null; avatar: string | null; lastWatchedAt: string | null; plays: number }[];
};

function PlexLifecycle({ onChange }: { onChange: () => void }) {
  const { data, reload } = useApi<LifecycleRes>('/plex/lifecycle');
  if (!data || (!data.expiring.length && !data.inactive.length)) return null;
  const extend = async (userId: string, cur: string) => {
    const next = new Date(Math.max(Date.now(), Date.parse(cur)) + 30 * 86_400_000).toISOString();
    await api(`/users/${userId}/plex-expiry`, { method: 'PUT', json: { expiresAt: next } });
    toast('Extended Plex access by 30 days.');
    reload();
  };
  const clearExpiry = async (userId: string) => {
    await api(`/users/${userId}/plex-expiry`, { method: 'PUT', json: { expiresAt: null } });
    toast('Removed access expiration.');
    reload();
  };
  const unshare = async (userId: string, name: string) => {
    if (!confirm(`Stop sharing Plex with ${name}?`)) return;
    try {
      await api(`/users/${userId}/plex-libraries`, { method: 'PUT', json: { libraries: [] } });
      toast(`Unshared Plex from ${name}.`);
      reload();
      onChange();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <div className="form">
      {data.expiring.length > 0 && (
        <>
          <h3>Expiring Plex shares</h3>
          <ul className="rows">
            {data.expiring.map((e) => (
              <li key={e.userId} className="row">
                <Face name={e.username} avatar={e.avatar} size={32} />
                <div className="row-main">
                  <span className="row-title">{e.username}</span>
                  <small className="muted">Expires {new Date(e.expiresAt).toLocaleDateString()}{e.note ? ` · ${e.note}` : ''}</small>
                </div>
                <div className="row-actions">
                  <button className="pill pill-glass pill-sm" onClick={() => void extend(e.userId, e.expiresAt)}>+30 days</button>
                  <button className="pill pill-glass pill-sm" onClick={() => void clearExpiry(e.userId)}>Make permanent</button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {data.inactive.length > 0 && (
        <>
          <h3>Inactive Plex users ({data.inactiveDays}+ days)</h3>
          <ul className="rows">
            {data.inactive.map((u) => (
              <li key={u.userId} className="row">
                <Face name={u.username} avatar={u.avatar} size={32} />
                <div className="row-main">
                  <span className="row-title">{u.username}</span>
                  <small className="muted">{u.lastWatchedAt ? `Last watched ${new Date(u.lastWatchedAt).toLocaleDateString()}` : 'Never watched on Plex'}</small>
                </div>
                <button className="pill pill-glass pill-sm" onClick={() => void unshare(u.userId, u.username)}>Unshare on Plex</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// ---------- Sign-in ----------
function SignInSettings() {
  const { data, reload } = useApi<{ publicUrl: string; oidc: { issuer: string; clientId: string; clientSecret?: { set: boolean }; buttonLabel?: string; autoCreate?: boolean } | null }>('/settings/auth');
  if (!data) return null;
  return (
    <Panel title="Sign-in" lede="Local accounts and Plex always work. Add single sign-on (Authentik, Authelia, Keycloak, Google…) with OpenID Connect.">
      <Form initial={{ publicUrl: data.publicUrl, issuer: data.oidc?.issuer ?? '', clientId: data.oidc?.clientId ?? '', autoCreate: data.oidc?.autoCreate ? 'true' : '' }} fields={[
        { name: 'publicUrl', label: 'Muse 360’s address', type: 'url', placeholder: 'https://muse.example.com', hint: 'Used for sign-in redirects and links in notifications.' },
        { name: 'issuer', label: 'OpenID issuer', type: 'url', placeholder: 'https://auth.example.com/application/o/muse/' },
        { name: 'clientId', label: 'Client ID' },
        { name: 'clientSecret', label: 'Client secret', type: 'password', placeholder: data.oidc?.clientSecret?.set ? 'Saved (leave empty to keep)' : '' },
        { name: 'autoCreate', label: 'Create an account the first time someone signs in', type: 'checkbox' },
      ]} onSubmit={async (v) => {
        await api('/settings/auth', { method: 'PUT', json: { publicUrl: v.publicUrl, oidc: v.issuer ? { issuer: v.issuer, clientId: v.clientId, clientSecret: v.clientSecret || undefined, autoCreate: v.autoCreate === 'true' } : null } });
        toast('Saved.');
        reload();
      }} />
      {data.publicUrl && <p className="muted">Redirect URL for your identity provider: <code>{data.publicUrl}/api/auth/oidc/callback</code></p>}
    </Panel>
  );
}

// ---------- Clean-up and backup ----------
type RetentionCfg = { keepDaysAfterWatched: number; graceDays: number; collectionName: string; pinToHome: boolean; rescueOnPlay: boolean; autoRecycle: boolean };
type RetentionRow = { workId: string; title: string; year: number | null; kind: string; status: 'queued' | 'kept'; queuedAt: string; expiresAt: string; daysLeft: number; reason: string; bytes: number };

function Cleanup() {
  const { data, reload } = useApi<{ config: RetentionCfg; items: RetentionRow[] }>('/retention/queue', ['activity']);
  const [syncing, setSyncing] = useState(false);
  if (!data) return null;
  const c = data.config;
  const queued = data.items.filter((i) => i.status === 'queued');
  const kept = data.items.filter((i) => i.status === 'kept');
  const reclaimBytes = queued.reduce((n, i) => n + i.bytes, 0);

  const act = async (path: string, msg: string) => {
    try {
      await api(path, { method: 'POST' });
      toast(msg);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const syncNow = async () => {
    setSyncing(true);
    try {
      const r = await api<{ queued: number; recycled: number }>('/retention/sync', { method: 'POST' });
      toast(`Synced ${c.collectionName}: ${r.queued} queued${r.recycled ? `, ${r.recycled} recycled` : ''}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <>
      <Panel title="Clean-up & Leaving Soon" lede="Queue watched titles into a Plex Collection for a grace period before recycling. Watching a title or clicking Keep rescues it automatically.">
        <Form
          key={JSON.stringify(c)}
          submit="Save clean-up rules"
          initial={{
            keepDaysAfterWatched: String(c.keepDaysAfterWatched || ''),
            graceDays: String(c.graceDays),
            collectionName: c.collectionName,
            pinToHome: c.pinToHome ? 'true' : '',
            rescueOnPlay: c.rescueOnPlay ? 'true' : '',
            autoRecycle: c.autoRecycle ? 'true' : '',
          }}
          fields={[
            { name: 'keepDaysAfterWatched', label: 'Queue for removal once everyone has watched, after', type: 'number', unit: 'days', zero: 'Off', hint: 'Leave empty to turn clean-up off. Requested titles are kept until the requester watches them.' },
            { name: 'graceDays', label: 'Grace period in Plex Collection', type: 'number', unit: 'days', zero: 'Skip', hint: 'Titles sit in the Plex collection this long before being recycled (0 skips the collection).' },
            { name: 'collectionName', label: 'Plex collection name', placeholder: 'Leaving Soon' },
            { name: 'pinToHome', label: 'Pin collection to Plex Home for everyone', type: 'checkbox' },
            { name: 'rescueOnPlay', label: 'Rescue automatically when someone watches it', type: 'checkbox' },
            { name: 'autoRecycle', label: 'Automatically move to .recycle when the grace period ends', type: 'checkbox' },
          ]}
          onSubmit={async (v) => {
            await api('/settings/retention', {
              method: 'PUT',
              json: {
                keepDaysAfterWatched: Number(v.keepDaysAfterWatched) || 0,
                graceDays: Math.max(0, Number(v.graceDays) || 0),
                collectionName: v.collectionName?.trim() || 'Leaving Soon',
                pinToHome: v.pinToHome === 'true',
                rescueOnPlay: v.rescueOnPlay === 'true',
                autoRecycle: v.autoRecycle === 'true',
              },
            });
            toast('Saved clean-up rules.');
            reload();
          }}
        />
        <div className="toolbar">
          <button className="pill pill-brand" disabled={syncing} onClick={() => void syncNow()}>{syncing ? 'Syncing…' : `Sync “${c.collectionName}” on Plex now`}</button>
        </div>
        {reclaimBytes > 0 && (
          <div className="retention-banner">
            <span><strong>{queued.length} {queued.length === 1 ? 'title' : 'titles'}</strong> queued in <strong>{c.collectionName}</strong> — <strong>{bytes(reclaimBytes)}</strong> ready to reclaim.</span>
          </div>
        )}
        {queued.length > 0 && (
          <div>
            <h3>Currently in {c.collectionName}</h3>
            <ul className="rows">
              {queued.map((it) => (
                <li key={it.workId} className="row">
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: it.workId }} className="row-title">{it.title}{it.year ? ` (${it.year})` : ''}</Link>
                    <small className="muted">
                      {bytes(it.bytes)} · {it.reason} · <span className={it.daysLeft === 0 ? 's-problem' : 's-wanted'}>{it.daysLeft === 0 ? 'Grace period ended' : `Leaves in ${it.daysLeft} ${it.daysLeft === 1 ? 'day' : 'days'}`}</span>
                    </small>
                  </div>
                  <div className="row-actions">
                    <button className="pill pill-white" onClick={() => void act(`/retention/${it.workId}/keep`, `Kept ${it.title} out of ${c.collectionName}.`)}>Keep</button>
                    <button className="pill pill-glass" onClick={() => confirm(`Move ${it.title} to the recycle folder now?`) && void act(`/retention/${it.workId}/recycle`, `Moved ${it.title} to .recycle.`)}>Recycle now</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {kept.length > 0 && (
          <div>
            <h3>Kept out of clean-up</h3>
            <ul className="rows">
              {kept.map((it) => (
                <li key={it.workId} className="row">
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: it.workId }} className="row-title">{it.title}{it.year ? ` (${it.year})` : ''}</Link>
                    <small className="muted">{bytes(it.bytes)} · Protected from {c.collectionName}</small>
                  </div>
                  <button className="pill pill-glass" onClick={() => void act(`/retention/${it.workId}/unkeep`, `${it.title} can enter clean-up again.`)}>Allow clean-up</button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Panel>
      <Backup />
    </>
  );
}

function Backup() {
  const { data, reload } = useApi<{ dir: string; keep: number }>('/settings/backup');
  const [busy, setBusy] = useState(false);
  const restore = async (file: File) => {
    if (!confirm(`Replace everything Muse 360 knows with the backup “${file.name}”? Muse 360 saves a copy of the current state first, so this can be reversed.`)) return;
    setBusy(true);
    try {
      const res = await fetch('api/backup/restore', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
      const r = (await res.json()) as { error?: string; safetyBackup?: string };
      if (!res.ok) throw new Error(r.error);
      toast(`Restored. The previous state was saved to ${r.safetyBackup}.`);
      setTimeout(() => location.reload(), 1500);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!data) return null;
  return (
    <Panel title="Backup" lede="Everything Muse 360 knows (library, history, settings and people) in one file. Your media files aren’t included.">
      <div className="toolbar">
        <a className="pill pill-glass" href="api/backup" download>Download backup</a>
        <label className="pill pill-glass file-pick">
          {busy ? 'Restoring…' : 'Restore from a file'}
          <input type="file" accept=".dump" disabled={busy} onChange={(e) => e.target.files?.[0] && restore(e.target.files[0])} />
        </label>
      </div>
      <Form initial={{ dir: data.dir, keep: String(data.keep) }} fields={[
        { name: 'dir', label: 'Back up every day to this folder', placeholder: '/backups/muse', hint: 'Leave empty to turn daily backups off.' },
        { name: 'keep', label: 'Keep the newest', type: 'number', unit: 'backups' },
      ]} onSubmit={async (v) => { await api('/settings/backup', { method: 'PUT', json: { dir: v.dir, keep: Number(v.keep) || 7 } }); toast('Saved.'); reload(); }} />
    </Panel>
  );
}

// ---------- Account ----------
function WatchlistSync() {
  const { data, setData } = useApi<{ available: boolean; plex: boolean; enabled: boolean }>('/me/watchlist');
  if (!data) return null;
  const toggle = async (enabled: boolean) => {
    setData({ ...data, enabled });
    await api('/me/watchlist', { method: 'PUT', json: { enabled } }).catch((e: Error) => { toast(e.message); setData(data); });
  };
  return (
    <div className="setting-line">
      <label className="switch"><input type="checkbox" checked={data.enabled} disabled={!data.available} onChange={(e) => toggle(e.target.checked)} /> <span>Ask for what I add to my watchlist</span></label>
      <small className="muted">Each title is asked for once, with your usual approval and limits.{data.plex ? ' Your watchlist is kept in step with your Plex watchlist, both ways.' : ' Sign in with Plex once to keep it in step with your Plex watchlist.'}</small>
    </div>
  );
}
type HomeProfile = { id: string; name: string; thumb: string | null; pin: boolean; managed: boolean; ratingCap: string | null; current: boolean };
/** Plex Home: switch this browser to another profile (its own watchlist, history and limits), with its PIN if it has one. */
function HomeProfiles() {
  const { data } = useApi<HomeProfile[]>('/me/plex-home');
  const [asking, setAsking] = useState<HomeProfile>();
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  if (!data?.length) return null;
  const go = async (p: HomeProfile, code?: string) => {
    setBusy(true);
    try {
      await api(`/me/plex-home/${p.id}`, { method: 'POST', json: code ? { pin: code } : {} });
      location.hash = '#/';
      location.reload(); // everything on screen belonged to the last profile
    } catch (e) {
      toast((e as Error).message);
      setPin('');
      setBusy(false);
    }
  };
  return (
    <div className="setting-line home-switch">
      <span>Plex Home profiles</span>
      <div className="home-profiles" role="group" aria-label="Plex Home profiles">
        {data.map((p) => (
          <button key={p.id} type="button" className="home-profile" aria-pressed={p.current} disabled={p.current || busy}
            onClick={() => (p.pin ? (setAsking(p), setPin('')) : void go(p))}>
            <Face name={p.name} avatar={p.thumb} size={48} />
            <span>{p.name}</span>
            {p.ratingCap && <small className="muted">Up to {p.ratingCap}</small>}
          </button>
        ))}
      </div>
      {asking && (
        <form className="toolbar" onSubmit={(e) => { e.preventDefault(); void go(asking, pin); }}>
          <label className="field">{asking.name}’s PIN
            <input type="password" inputMode="numeric" pattern="\d{4}" maxLength={4} autoComplete="off" autoFocus required value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
          </label>
          <button className="pill pill-white" disabled={busy || pin.length !== 4}>Switch</button>
          <button type="button" className="pill pill-glass" onClick={() => setAsking(undefined)}>Cancel</button>
        </form>
      )}
      <small className="muted">Switch this browser to someone else in your Plex Home: their watchlist, history and Continue watching, with the limits set for them on Plex.</small>
    </div>
  );
}
/** Trakt for this person: sign in with a code on trakt.tv (through MUSE's aggregator, which holds the Trakt app). */
function TraktConnect() {
  const { data, reload, setData } = useApi<{ available: boolean; connected: boolean; username: string | null; expired: boolean; history: boolean }>('/me/trakt');
  const [asking, setAsking] = useState(false);
  const [code, setCode] = useState<{ userCode: string; verificationUrl: string; interval: number }>();
  useEffect(() => {
    if (!code) return;
    const t = setInterval(() => void api<{ state: string; username?: string }>('/me/trakt/device/poll', { method: 'POST' }).then((r) => {
      if (r.state === 'pending' || r.state === 'slow_down') return;
      setCode(undefined);
      if (r.state === 'connected') { toast(`Trakt connected as ${r.username}`); reload(); } else toast(r.state === 'denied' ? 'Trakt sign-in was turned down' : 'The Trakt code ran out: try again');
    }, (e: Error) => { setCode(undefined); toast(e.message); }), Math.max(code.interval, 5) * 1000);
    return () => clearInterval(t);
  }, [code, reload]);
  if (!data?.available) return null;
  const setHistory = (enabled: boolean, past = false) => api<{ history: boolean }>('/me/trakt/history', { method: 'PUT', json: { enabled, past } })
    .then((r) => { setAsking(false); setData({ ...data, history: r.history }); if (r.history) toast(past ? 'Sending everything you’ve watched to Trakt' : 'What you watch from now on goes to Trakt'); }, (e: Error) => toast(e.message));
  const start = () => api<{ userCode: string; verificationUrl: string; interval: number }>('/me/trakt/device', { method: 'POST' }).then(setCode, (e: Error) => toast(e.message));
  return (
    <div className="form">
      <h3>Trakt</h3>
      {data.connected && !data.expired ? (
        <>
          <p className="muted">Connected as {data.username}. Your Trakt lists and recommendations show under Lists and on Home, and your watchlist is kept in step with Trakt, both ways.</p>
          <div className="setting-line">
            <label className="switch"><input type="checkbox" checked={data.history || asking} onChange={(e) => e.target.checked ? setAsking(true) : void setHistory(false)} /> <span>Send what I watch to Trakt</span></label>
            <small className="muted">Films and episodes you finish on Plex or Jellyfin are added to your Trakt history, each once.</small>
            {asking && !data.history && (
              <div className="toolbar">
                <button className="pill pill-white" onClick={() => void setHistory(true, false)}>From now on</button>
                <button className="pill pill-glass" onClick={() => void setHistory(true, true)}>Everything I’ve watched too</button>
                <button className="pill pill-glass" onClick={() => setAsking(false)}>Cancel</button>
              </div>
            )}
          </div>
          <div className="toolbar"><button className="pill pill-glass" onClick={() => void api('/me/trakt', { method: 'DELETE' }).then(reload, (e: Error) => toast(e.message))}>Disconnect Trakt</button></div>
        </>
      ) : code ? (
        <p className="callout">Go to <a href={code.verificationUrl} target="_blank" rel="noreferrer">{code.verificationUrl.replace(/^https?:\/\//, '')}</a> and enter <code className="copy">{code.userCode}</code>. This page notices when you’re done.</p>
      ) : (
        <>
          <p className="muted">{data.expired ? 'Trakt signed you out: connect again to keep your lists and watchlist in step.' : 'Connect Trakt to browse and subscribe to your own lists, see what Trakt recommends, and keep your watchlist in step.'}</p>
          <div className="toolbar"><button className="pill pill-glass" onClick={() => void start()}>Connect Trakt</button></div>
        </>
      )}
    </div>
  );
}

// ---------- Lists ----------
function ListSettings() {
  const me = useMe();
  const admin = !me || me.roles.includes('admin');
  const { data: subs, reload } = useApi<Subscription[]>(me ? '/lists/subscriptions' : null);
  const { data: excluded, reload: reloadEx } = useApi<{ type: 'movie' | 'tv'; tmdbId: number; title: string; reason: string | null; createdAt: string }[]>('/lists/exclusions');
  const run = (fn: () => Promise<unknown>, then: () => void) => fn().then(then, (e: Error) => toast(e.message));
  const result = (r: Subscription['result']) => !r ? 'Not checked yet' : r.error ? `Couldn’t check: ${r.error}`
    : (['added', 'requested', 'watchlisted', 'refused', 'left'] as const).filter((k) => Number(r[k])).map((k) => `${r[k]} ${{ added: 'added', requested: 'asked for', watchlisted: 'put on watchlist', refused: 'not allowed', left: 'left the list' }[k]}`).join(', ') || 'Nothing new';
  return (
    <>
      <Panel title="Your subscriptions" lede="Lists you follow. Muse 360 checks each one every few hours. Subscribe from a list’s page.">
        {!me ? <p className="empty">Create an account to subscribe to lists.</p>
          : !subs ? <p className="empty">Loading…</p>
          : !subs.length ? <p className="empty">No subscriptions yet. Open a list under <a href="#/lists">Lists</a> and choose Subscribe.</p>
          : (
            <ul className="rows">
              {subs.map((s) => (
                <li key={s.id} className="row">
                  <div><a href={`#/lists/${s.listId}`}>{s.title}</a><small className="muted"> {MODES[s.mode]}{s.syncedAt ? ` · last checked ${new Date(s.syncedAt).toLocaleString()}: ${result(s.result)}` : ''}</small></div>
                  <div className="toolbar">
                    {s.mode !== 'shelf' && <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/subscriptions/${s.id}/sync`, { method: 'POST' }), reload)}>Check now</button>}
                    <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/subscriptions/${s.id}`, { method: 'DELETE' }), reload)}>Unsubscribe</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
      </Panel>
      <Panel title="Excluded titles" lede="Titles removed from the library after a list added them. No list adds them again.">
        {!excluded ? <p className="empty">Loading…</p> : !excluded.length ? <p className="empty">Nothing excluded.</p> : (
          <ul className="rows">
            {excluded.map((x) => (
              <li key={`${x.type}-${x.tmdbId}`} className="row">
                <div>{x.title}<small className="muted"> {x.type === 'tv' ? 'Show' : 'Film'}{x.reason ? ` · ${x.reason}` : ''}</small></div>
                {admin && <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/exclusions/${x.type}/${x.tmdbId}`, { method: 'DELETE' }), reloadEx)}>Allow again</button>}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </>
  );
}

// ---------- Account ----------
function Logins() {
  const { data, reload } = useApi<{ plex: boolean; password: boolean }>('/me/logins');
  const [pw, setPw] = useState(false);
  if (!data) return null;
  const run = (fn: () => Promise<unknown>) => fn().then(() => { reload(); announce('plex-link'); }, (e: Error) => toast(e.message));
  return (
    <div className="form">
      <h3>Sign-in</h3>
      <p className="muted">{data.plex ? 'Your Plex account is linked: you can sign in with Plex.' : 'Link your Plex account to sign in with Plex and sync your watchlist.'}</p>
      <div className="toolbar">
        {data.plex
          ? <button className="pill pill-glass" onClick={() => run(() => api('/me/plex', { method: 'DELETE' }))}>Unlink Plex</button>
          : <button className="pill pill-glass" onClick={() => run(async () => toast(`Linked Plex account ${(await plexPopup<{ done: boolean; username: string }>('/me/plex', (id) => `/me/plex/${id}`)).username}.`))}>Link Plex account</button>}
        {!pw && <button className="pill pill-glass" onClick={() => setPw(true)}>{data.password ? 'Change password' : 'Set a password'}</button>}
      </div>
      {pw && (
        <Form submit="Save password" fields={[...(data.password ? [{ name: 'current', label: 'Current password', type: 'password' as const, required: true }] : []), { name: 'password', label: 'New password', type: 'password', required: true, hint: 'At least 8 characters.' }]}
          onSubmit={async (v) => { await api('/me/password', { json: clean(v) }); toast('Password saved.'); setPw(false); reload(); }} />
      )}
    </div>
  );
}

function Sharing() {
  const { data, setData } = useApi<{ share: boolean; plex: boolean }>('/me/sharing', ['plex-link']);
  if (!data?.plex) return null;
  const set = (share: boolean) => api('/me/sharing', { method: 'PUT', json: { share } }).then(() => setData({ ...data, share }), (e: Error) => toast(e.message));
  return <label className="switch"><input type="checkbox" checked={data.share} onChange={(e) => void set(e.target.checked)} /> <span>Let other people here see what I watch (admins always can)</span></label>;
}

/** Ratings made on Plex come into MUSE only when you ask: tools like Kometa fill Plex's rating with scores in bulk. */
function PlexRatingsIn() {
  const { data, setData } = useApi<{ in: boolean; plex: boolean }>('/me/plex-ratings', ['plex-link']);
  if (!data?.plex) return null;
  const set = (on: boolean) => api('/me/plex-ratings', { method: 'PUT', json: { in: on } }).then(() => setData({ ...data, in: on }), (e: Error) => toast(e.message));
  return (
    <label className="switch">
      <input type="checkbox" checked={data.in} onChange={(e) => void set(e.target.checked)} />
      <span>Bring my ratings from Plex into Muse 360 <small className="muted">(leave off if a tool like Kometa sets ratings on your Plex; ratings you make in Muse 360 go to Plex either way)</small></span>
    </label>
  );
}

function Account() {
  const me = useMe();
  const [key, setKey] = useState<string>();
  const [guide, setGuide] = useState(false);
  const [cvd, setCvdState] = useState(() => document.documentElement.dataset.palette === 'cvd');
  const setCvd = (on: boolean) => {
    setCvdState(on);
    localStorage.setItem('muse.palette', on ? 'cvd' : '');
    document.documentElement.dataset.palette = on ? 'cvd' : '';
  };
  return (
    <Panel title="Your account" lede={me ? `Signed in as ${me.username}.` : 'No accounts yet: Muse 360 is open to anyone on your network until you create one.'}>
      <BrowserPush />
      <label className="switch"><input type="checkbox" checked={cvd} onChange={(e) => setCvd(e.target.checked)} /> <span>Colour-blind friendly colours on this device</span></label>
      {me && <WatchlistSync />}
      {me && <TraktConnect />}
      {me && <Logins />}
      {me && <HomeProfiles />}
      {me && <Sharing />}
      {me && <PlexRatingsIn />}
      {me && (
        <div className="toolbar">
          <button className="pill pill-glass" onClick={() => setGuide(true)}>Direct Play setup guide</button>
          <button className="pill pill-glass" onClick={async () => setKey((await api<{ apiKey: string }>('/me/api-key', { method: 'POST' })).apiKey)}>Make a new API key</button>
          <button className="pill pill-glass" onClick={() => void signOut()}>Sign out</button>
        </div>
      )}
      <OnboardingGuide open={guide} onClose={() => setGuide(false)} />
      {key && <p className="callout">Your new API key (shown once, send it as the X-Api-Key header): <code className="copy">{key}</code></p>}
      {me && <p className="muted">Building something on Muse 360? The <a href="api/openapi.json" target="_blank" rel="noreferrer">API reference</a> (OpenAPI) lists every endpoint.</p>}
    </Panel>
  );
}
