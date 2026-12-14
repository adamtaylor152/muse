// Settings: every connection is set up once and shared by movies, TV and music.
import { Link } from '@tanstack/react-router';
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { absolute, announce, api, bytes, useApi } from './api.ts';
import { canDo, plexPopup, signOut, useMe } from './auth.tsx';
import { desktopBridge } from './desktop.ts';
import { reloadLibrary, toast } from './library.ts';
import { Import } from './import.tsx';
import { Face } from './history.tsx';
import { OnboardingGuide } from './plex-panel.tsx';
import { QualityTargets } from './quality.tsx';
import { MODES, type Subscription } from './lists.tsx';
import { SystemHealthPanel } from './system-panel.tsx';
import { AutomationHooksPanel, ExternalAppsBridgePanel, HouseholdVotingPanel, MediaOptimizerPanel, PosterOverlaysPanel } from './ecosystem-panels.tsx';
import { NamingStudio, ReleasePushPanel } from './naming-studio.tsx';
import { QualityPacksAndDebuggerPanel, StorageIntelPanel } from './power-intelligence-panels.tsx';
import { BacklogHunterPanel, Companion4kPanel, IndexerDiagnosticSearchPanel, IndexerManagersPanel, NewsletterStudioPanel } from './autonomy-ops-panels.tsx';
import { RequestRulesAndSeasonPackPanel, StorageAutopilotAndAlertsPanel } from './movies-tv-power.tsx';
import { SmartHomePanel } from './smart-home-panel.tsx';
import { AlexaSkillCard } from './music-alexa.tsx';

function QualitySection() {
  return (
    <>
      <QualityTargets />
      <QualityPacksAndDebuggerPanel />
      <Companion4kPanel />
    </>
  );
}

const GROUPS = [
  ['Library', [['folders', 'Folders'], ['servers', 'Plex and Jellyfin'], ['quality', 'Quality'], ['files', 'Naming and files']]],
  ['Downloads', [['indexers', 'Indexers'], ['clients', 'Download clients'], ['lists', 'Lists']]],
  ['People', [['people', 'People'], ['signin', 'Sign-in'], ['notifications', 'Notifications']]],
  ['System', [['integrations', 'External apps & smart home'], ['health', 'Health and tasks'], ['cleanup', 'Backup and clean-up'], ['keys', 'Metadata keys'], ['import', 'Move from another app']]],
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
  integrations: <><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" /></>,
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
  servers: ['Plex, Jellyfin & Navidrome', 'Poster overlays'],
  files: ['Naming', 'Automatic subtitles', 'Importing files'],
  indexers: ['Indexer managers', 'Synced indexers', 'Multi-indexer diagnostic search', 'Smart Backlog Hunter', 'Release searching'],
  clients: ['Download clients', 'Folder names', 'Download handling'],
  people: ['People', 'Invites', 'Request routing rules', 'Automated request rules & season-pack upgrades', 'Household request voting'],
  notifications: ['Notifications', 'Household newsletter & digest studio', 'Automated stream policies'],
  integrations: ['External app bridge (*arr v3)', 'Release push', 'Home Assistant, MQTT & Room Presets'],
  health: ['Storage and system health', 'Hardlink and atomic-move check', 'Recycle bin', 'Background tasks', 'Live logs'],
  cleanup: ['Clean-up & Leaving Soon', 'Storage intelligence & disk runway', 'Storage reclaim autopilot & 4K→1080p downgrade', 'Backup'],
  quality: ['Quality targets', 'TRaSH Guides quality packs', 'Release decision debugger', 'Dual-version 4K + 1080p companion manager'],
  lists: ['Your subscriptions', 'Excluded titles'],
  account: ['Your account', 'Connected services', 'Sign-in & security'],
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** Settings forms (a Form with no submit button) report here while they have unsaved changes; the page shows one bar for all of them. */
type Saver = { save: () => Promise<string | undefined>; reset: () => void };
const SaveContext = createContext<((id: string, s?: Saver) => void) | null>(null);

export function useRegisterSave(dirty: boolean, save: () => Promise<string | undefined>, reset: () => void) {
  const register = useContext(SaveContext);
  const id = useId();
  const latest = useRef({ save, reset });
  latest.current = { save, reset };
  useEffect(() => {
    if (!register || !dirty) return;
    register(id, { save: () => latest.current.save(), reset: () => latest.current.reset() });
    return () => register(id);
  }, [register, id, dirty]);
  return Boolean(register);
}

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

type Status = { text?: string; tone?: 'available' | 'wanted' | 'problem'; dot?: 'warn' | 'bad' };
/** The quiet status beside each section in the rail: tabular count, or a calm dot only when attention is needed. */
function useNavStatus(refresh: unknown): Partial<Record<SectionId, Status>> {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const folders = useApi<unknown[]>(admin ? '/root-folders' : null);
  const servers = useApi<ServerCounts[]>(admin ? '/media-servers' : null);
  const indexersOverview = useApi<{ summary: { total: number; enabled: number; cooldown: number; budgetExceeded: number } }>(admin ? '/indexers/overview' : null);
  const downloadsOverview = useApi<{ clients: { reachable: boolean; hasPathIssue: boolean; paused: boolean }[] }>(admin ? '/downloads/overview' : null);
  const users = useApi<unknown[]>(admin ? '/users' : null);
  const channels = useApi<unknown[]>('/notifications');
  const subs = useApi<unknown[]>(me ? '/lists/subscriptions' : null);
  const reloads = [folders, servers, indexersOverview, downloadsOverview, users, channels, subs].map((a) => a.reload);
  const first = useRef(true);
  // ponytail: counts refresh when you change section, not the moment you add something. Share the sections' own fetches if that lag matters.
  useEffect(() => { if (first.current) first.current = false; else reloads.forEach((r) => r()); }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps
  const count = (rows?: unknown[]): Status | undefined => (rows?.length ? { text: String(rows.length) } : undefined);
  const needed = (rows?: unknown[]): Status | undefined => (rows && !rows.length ? { dot: 'warn' } : count(rows));
  const indexerStatus = (): Status | undefined => {
    const s = indexersOverview.data?.summary;
    if (!s) return undefined;
    if (!s.total) return { dot: 'warn' };
    if (s.cooldown > 0) return { text: String(s.cooldown), tone: 'problem', dot: 'bad' };
    if (s.budgetExceeded > 0) return { text: String(s.budgetExceeded), tone: 'wanted', dot: 'warn' };
    return { text: String(s.enabled) };
  };
  const clientStatus = (): Status | undefined => {
    const list = downloadsOverview.data?.clients;
    if (!list) return undefined;
    if (!list.length) return { dot: 'warn' };
    const offline = list.filter((c) => !c.reachable).length;
    if (offline > 0) return { text: String(offline), tone: 'problem', dot: 'bad' };
    const pathIssues = list.filter((c) => c.hasPathIssue).length;
    if (pathIssues > 0) return { text: String(pathIssues), tone: 'wanted', dot: 'warn' };
    return { text: String(list.length) };
  };
  const toAdd = (servers.data ?? []).reduce((n, s) => n + (s.unmatched?.movie ?? 0) + (s.unmatched?.show ?? 0), 0);
  return {
    folders: needed(folders.data),
    servers: toAdd ? { text: toAdd.toLocaleString(), tone: 'wanted', dot: 'warn' } : count(servers.data),
    indexers: indexerStatus(),
    clients: clientStatus(),
    lists: count(subs.data),
    people: count(users.data),
    notifications: count(channels.data),
  };
}

const MEMBER_SECTIONS = new Set<SectionId>(['account', 'lists', 'notifications']);

export function Settings() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const allowedSection = (s: SectionId | undefined): SectionId | undefined =>
    s && s in SECTION_LABEL && (admin || MEMBER_SECTIONS.has(s)) ? s : undefined;
  const fromHash = () => {
    const query = location.hash.split('?')[1];
    const s = (query ? new URLSearchParams(query).get('s') : null) as SectionId | null;
    return allowedSection(s ?? undefined);
  };
  // No section in the address: the first one on a wide screen, the list of sections on a phone.
  const [picked, setPicked] = useState<SectionId | undefined>(fromHash);
  const section = allowedSection(picked) ?? (admin ? 'folders' : 'account');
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
  }, [admin]);
  const go = (s?: SectionId, show?: string) => {
    const next = allowedSection(s);
    if (next !== picked && unsaved.length && !confirm('Leave without saving your changes?')) return;
    if (next !== picked) { setSaveError(undefined); window.scrollTo(0, 0); }
    setPicked(next);
    setQ('');
    history.replaceState(null, '', next ? `#/settings?s=${next}` : '#/settings');
    if (show) reveal(show);
  };
  const saveAll = async () => {
    setSaving(true);
    const errors = (await Promise.all(unsaved.map((s) => s.save()))).filter(Boolean);
    setSaveError(errors[0]);
    setSaving(false);
  };
  const visibleGroups = admin
    ? GROUPS
    : GROUPS.map(([group, items]) => [group, items.filter(([id]) => MEMBER_SECTIONS.has(id))] as const).filter(([, items]) => items.length > 0);
  const sectionPanels = section === 'notifications' && !admin ? undefined : PANELS[section];
  const [activeJump, setActiveJump] = useState<string>('');
  useEffect(() => {
    setActiveJump(sectionPanels?.[0] ?? '');
  }, [section, admin]);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length
    ? searchIndex().filter((e) => (admin || MEMBER_SECTIONS.has(e.section)) && words.every((w) => e.label.toLowerCase().includes(w))).slice(0, 12)
    : undefined;
  const Body = { folders: Folders, servers: Servers, indexers: Indexers, clients: Clients, quality: QualitySection, files: Files, notifications: Notifications, people: People, signin: SignInSettings, integrations: ExternalIntegrations, health: SystemHealthPanel, cleanup: Cleanup, keys: MetadataKeys, import: Import, lists: ListSettings, account: Account }[section];
  return (
    <div className="page settings" data-open={picked ? '' : undefined}>
      <div className="page-title-block">
        <h1 className="page-title">Settings</h1>
      </div>
      <div className="settings-grid">
        <nav aria-label="Settings sections" className="settings-nav">
          <div className="settings-search-wrap">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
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
          ) : visibleGroups.map(([group, items]) => (
            <div key={group} role="group" aria-label={group}>
              <h2>{group}</h2>
              {items.map(([id, label]) => {
                const st = status[id];
                return (
                  <button key={id} aria-current={section === id ? 'page' : undefined} onClick={() => go(id)}>
                    <span className="settings-nav-label"><NavIcon id={id} />{label}</span>
                    {st && (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {st.dot && <span className={`settings-nav-dot is-${st.dot}`} aria-hidden="true" />}
                        {st.text && <small className={st.tone ? `s-${st.tone}` : undefined}>{st.text}</small>}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="settings-body">
          <button className="link-btn settings-back" onClick={() => go()}>‹ All settings</button>
          {sectionPanels && (section !== 'account' || me) && (
            <div className="settings-jumps" role="group" aria-label="Jump to">
              {sectionPanels.map((p) => (
                <button
                  key={p}
                  className={activeJump === p ? 'is-active' : undefined}
                  onClick={() => { setActiveJump(p); reveal(`#${slug(p)}`); }}
                >
                  {p}
                </button>
              ))}
            </div>
          )}
          <SaveContext.Provider value={register}><Body /></SaveContext.Provider>
          {unsaved.length > 0 && (
            <div className="save-bar" role="region" aria-label="Unsaved changes">
              <span className={saveError ? 'form-error' : undefined} role={saveError ? 'alert' : undefined}>
                <i className={`save-dot${saveError ? ' is-error' : ''}`} aria-hidden="true" />
                {saveError ? `Couldn’t save: ${saveError}` : 'Unsaved changes'}
              </span>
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
export function Panel({ title, lede, actions, badge, id, children }: { title: string; lede?: string; actions?: ReactNode; badge?: ReactNode; id?: string; children: ReactNode }) {
  return (
    <section className="panel" id={id ?? slug(title)}>
      <div className="panel-head">
        <div className="panel-head-main">
          <div className="panel-head-title">
            <h2>{title}</h2>
            {badge}
          </div>
          {lede && <p className="muted">{lede}</p>}
        </div>
        {actions && <div className="panel-head-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function KindTag({ kind }: { kind: string }) {
  const cls = kind === 'movie' ? 'kind-movie' : kind === 'series' || kind === 'tv' || kind === 'show' ? 'kind-series' : kind === 'music' || kind === 'artist' || kind === 'album' || kind === 'track' ? 'kind-music' : '';
  const label = kind === 'movie' ? 'Movies' : kind === 'series' || kind === 'tv' || kind === 'show' ? 'TV' : kind === 'artist' ? 'Artist' : kind === 'album' ? 'Album' : kind === 'track' ? 'Song' : kind === 'music' ? 'Music' : kind;
  return <span className={`kind-tag ${cls}`}>{label}</span>;
}

export function StatusPill({ tone = 'muted', children }: { tone?: 'ok' | 'warn' | 'bad' | 'info' | 'muted'; children: ReactNode }) {
  return <span className={`status-pill${tone !== 'muted' ? ` status-${tone}` : ''}`}>{children}</span>;
}

export function CopyBox({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(value);
    setCopied(true);
    toast(label ? `Copied ${label}.` : 'Copied.');
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <div className="copy-box">
      <code title="Click Copy to copy">{value}</code>
      <button type="button" className="pill pill-glass pill-sm" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

/** `size` is a number of MB shown with an MB/GB picker. `zero` is what an empty number box means (0 is saved). `unit` follows the box. `example` shows what the value gives. */
export type Field = { name: string; label: string; type?: 'text' | 'password' | 'number' | 'url' | 'select' | 'checkbox' | 'size'; options?: [string, string][]; datalist?: string[]; placeholder?: string; required?: boolean; hint?: string; unit?: string; zero?: string; group?: string; mono?: boolean; example?: (value: string) => string };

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
export function Form({
  fields,
  submit,
  onCancel,
  onSubmit,
  initial = {},
  patch,
  extraAction,
}: {
  fields: Field[];
  submit?: string;
  onCancel?: () => void;
  onSubmit: (v: Record<string, string>) => Promise<unknown>;
  initial?: Record<string, string>;
  patch?: { seq: number; values: Record<string, string> };
  extraAction?: (v: Record<string, string>, applyPatch: (values: Record<string, string>) => void) => ReactNode;
}) {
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
  useEffect(() => {
    if (!patch) return;
    setV((old) => ({ ...old, ...patch.values }));
  }, [patch?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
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
  let lastGroup: string | undefined;
  return (
    <form className="form settings-form" onSubmit={send}>
      {fields.map((f) => {
        const showGroup = f.group && f.group !== lastGroup;
        if (f.group) lastGroup = f.group;
        return (
          <FragmentGroup key={f.name} group={showGroup ? f.group : undefined}>
            <label data-setting={f.name} className={f.type === 'checkbox' ? 'field field-switch switch' : 'field'}>
              <span className="field-label">{f.label}</span>
              {f.type === 'checkbox' ? <input type="checkbox" checked={v[f.name] === 'true'} onChange={(e) => set(f.name, e.target.checked ? 'true' : '')} />
                : f.type === 'select' ? <select value={v[f.name]} onChange={(e) => set(f.name, e.target.value)}>{f.options!.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                : f.type === 'size' ? <SizeInput mb={v[f.name]!} zero={f.zero} onChange={(mb) => set(f.name, mb)} />
                : f.unit ? <span className="with-unit"><input className={f.mono ? 'input-mono' : undefined} type={f.type ?? 'text'} min={f.type === 'number' ? 0 : undefined} required={f.required} placeholder={f.zero ?? f.placeholder} value={v[f.name]} onChange={(e) => set(f.name, e.target.value)} autoComplete="off" /><span>{f.unit}</span></span>
                : <>
                    <input className={f.mono ? 'input-mono' : undefined} type={f.type ?? 'text'} list={f.datalist?.length ? `${id}-${f.name}-dl` : undefined} required={f.required} placeholder={f.zero ?? f.placeholder} value={v[f.name]} onChange={(e) => set(f.name, e.target.value)} autoComplete={f.type === 'password' ? 'new-password' : 'off'} />
                    {f.datalist?.length ? (
                      <datalist id={`${id}-${f.name}-dl`}>
                        {f.datalist.map((opt) => <option key={opt} value={opt} />)}
                      </datalist>
                    ) : null}
                  </>}
              {(f.hint || f.example) && <small className="muted">{f.example && <code className="example">{f.example(v[f.name]!)}</code>}{f.hint}</small>}
            </label>
          </FragmentGroup>
        );
      })}
      {error && <p className="form-error" role="alert">{error}</p>}
      {(submit || onCancel || extraAction) && (
        <div className="form-actions">
          {submit && <button className="pill pill-white" disabled={busy}>{busy ? 'Checking…' : submit}</button>}
          {extraAction?.(v, (values) => setV((old) => ({ ...old, ...values })))}
          {onCancel && <button type="button" className="pill pill-glass" disabled={busy} onClick={onCancel}>Cancel</button>}
        </div>
      )}
    </form>
  );
}

function FragmentGroup({ group, children }: { group?: string; children: ReactNode }) {
  return (
    <>
      {group && <div className="field-group-label">{group}</div>}
      {children}
    </>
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
  const { data: storage } = useApi<{
    summary: { totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number };
    roots: { id: string; kind: string; trackedBytes: number; totalBytes: number; freeBytes: number; accessible: boolean }[];
  }>('/storage/overview', ['activity']);
  const [adding, setAdding] = useState(false);
  const [pathPatch, setPathPatch] = useState<{ seq: number; values: Record<string, string> }>();
  const desktop = desktopBridge();

  const lensStats = (() => {
    const roots = storage?.roots ?? [];
    if (!roots.length) return null;
    const movieBytes = roots.filter((r) => r.kind === 'movie').reduce((s, r) => s + r.trackedBytes, 0);
    const tvBytes = roots.filter((r) => r.kind === 'series').reduce((s, r) => s + r.trackedBytes, 0);
    const musicBytes = roots.filter((r) => r.kind === 'music').reduce((s, r) => s + r.trackedBytes, 0);
    const totalTracked = movieBytes + tvBytes + musicBytes;
    const totalVol = storage?.summary.totalBytes ?? 0;
    const denom = Math.max(totalVol, totalTracked, 1);
    return {
      movieBytes,
      tvBytes,
      musicBytes,
      freeBytes: storage?.summary.freeBytes ?? 0,
      totalVol,
      moviePct: (movieBytes / denom) * 100,
      tvPct: (tvBytes / denom) * 100,
      musicPct: (musicBytes / denom) * 100,
    };
  })();

  return (
    <Panel
      title="Library folders"
      lede="Where your movies, shows and music live. Muse 360 reads what’s there, watches for changes and never deletes your files."
      actions={
        <>
          <a className="pill pill-white" href="#/library-import">Import existing library</a>
          {!adding && <button className="pill pill-glass" onClick={() => { setPathPatch(undefined); setAdding(true); }}>Add a folder</button>}
        </>
      }
    >
      {lensStats && lensStats.totalVol > 0 && (
        <div className="st-lens-wrap" aria-label="Library storage breakdown">
          <div className="st-lens-top">
            <strong>Storage across library volumes</strong>
            <span className="muted tabular">{bytes(lensStats.freeBytes)} free of {bytes(lensStats.totalVol)}</span>
          </div>
          <div className="st-lens-bar" role="presentation">
            {lensStats.moviePct > 0 && <div className="st-lens-seg-movie" style={{ width: `${Math.max(1.5, lensStats.moviePct)}%` }} />}
            {lensStats.tvPct > 0 && <div className="st-lens-seg-tv" style={{ width: `${Math.max(1.5, lensStats.tvPct)}%` }} />}
            {lensStats.musicPct > 0 && <div className="st-lens-seg-music" style={{ width: `${Math.max(1.5, lensStats.musicPct)}%` }} />}
          </div>
          <div className="st-lens-legend tabular">
            <span><i style={{ background: 'var(--brand-cyan)' }} />Movies · {bytes(lensStats.movieBytes)}</span>
            <span><i style={{ background: 'var(--brand-indigo)' }} />TV · {bytes(lensStats.tvBytes)}</span>
            <span><i style={{ background: 'var(--brand-violet)' }} />Music · {bytes(lensStats.musicBytes)}</span>
          </div>
        </div>
      )}
      {data && data.length > 0 ? (
        <ul className="rows">
          {data.map((r) => (
            <li key={r.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  <KindTag kind={r.kind} />
                  <code>{r.path}</code>
                </span>
                <small className="muted">{{ movie: 'Movies', series: 'TV', music: 'Music' }[r.kind]}, {r.works} {r.works === 1 ? 'title' : 'titles'}</small>
              </div>
              <div className="row-actions">
                {desktop && <button className="pill pill-glass" onClick={() => void desktop.openPath(r.path)}>Show folder</button>}
                <a className="pill pill-glass" href={`#/library-import?path=${encodeURIComponent(r.path)}&kind=${r.kind}`}>Review &amp; import</a>
                <button className="pill pill-glass" onClick={async () => { await api(`/root-folders/${r.id}/scan`, { method: 'POST' }); toast(`Scanning ${r.path}.`); }}>Scan now</button>
                <button className="pill pill-glass pill-danger" onClick={() => del(`/root-folders/${r.id}`, r.path, reload)}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      ) : data ? (
        <div className="settings-empty">
          <p>No folders yet. Import an existing media library or add a folder to begin.</p>
        </div>
      ) : null}
      {adding && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Add a library folder</strong>
            {desktop && (
              <button
                type="button"
                className="pill pill-glass pill-sm"
                onClick={async () => {
                  const chosen = await desktop.pickFolder(pathPatch?.values.path || undefined);
                  if (chosen) setPathPatch((prev) => ({ seq: (prev?.seq ?? 0) + 1, values: { path: chosen } }));
                }}
              >
                Choose folder…
              </button>
            )}
          </div>
          <Form
            submit="Add folder"
            onCancel={() => { setAdding(false); setPathPatch(undefined); }}
            patch={pathPatch}
            fields={[
              { name: 'path', label: 'Folder', placeholder: desktop ? 'Click “Choose folder…” or enter a full path' : '/media/movies', required: true, mono: true },
              { name: 'kind', label: 'Holds', type: 'select', options: [['movie', 'Movies'], ['series', 'TV shows'], ['music', 'Music']] },
            ]}
            onSubmit={async (v) => { await api('/root-folders', { json: v }); toast(`Added ${v.path}. Scanning it now.`); setAdding(false); setPathPatch(undefined); reload(); void reloadLibrary(); }}
          />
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
  const [subsonic, setSubsonic] = useState(false);
  const [manual, setManual] = useState(false);
  const [open, setOpen] = useState<{ id: string; what: 'folders' | 'unmatched' | 'health' }>();
  const toggle = (id: string, what: 'folders' | 'unmatched' | 'health') => setOpen(open?.id === id && open.what === what ? undefined : { id, what });
  const signInPlex = async () => {
    try {
      const r = await plexPopup<{ done: boolean; user?: { username: string }; servers?: PlexServer[] }>('/plex/pin', (id) => `/plex/pin/${id}`);
      setPlex({ user: r.user!.username, servers: r.servers! });
      setJelly(false);
      setSubsonic(false);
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
  const srvLabel = (k: string) => (k === 'plex' ? 'Plex' : k === 'emby' ? 'Emby' : k === 'subsonic' ? 'Navidrome' : 'Jellyfin');
  return (
    <>
    <Panel
      title="Plex, Jellyfin & Navidrome"
      lede="Muse 360 tells your media server about new files, syncs playlists, knows what’s been watched or played, and can add titles it finds there."
      actions={!plex && (
        <>
          <button className="pill pill-white" onClick={signInPlex}>Connect Plex</button>
          <button className="pill pill-glass" onClick={() => { setJelly((j) => !j); setSubsonic(false); }}>Connect Jellyfin or Emby</button>
          <button className="pill pill-glass" onClick={() => { setSubsonic((s) => !s); setJelly(false); }}>Connect Navidrome</button>
        </>
      )}
    >
      {data && data.length > 0 ? (
        <ul className="rows">
          {data.map((s) => (
            <li key={s.id} className={`row${open?.id === s.id ? ' row-open' : ''}`}>
              <div className="row-main">
                <span className="row-title">
                  {s.name}
                  <StatusPill tone="info">{srvLabel(s.kind)}</StatusPill>
                </span>
                <small className="muted">{srvLabel(s.kind)}, {s.settings.url}</small>
              </div>
              <div className="row-actions">
                <button className="pill pill-glass" aria-expanded={open?.id === s.id && open.what === 'unmatched'} onClick={() => toggle(s.id, 'unmatched')}>Unmatched</button>
                {s.kind !== 'subsonic' && <button className="pill pill-glass" aria-expanded={open?.id === s.id && open.what === 'health'} onClick={() => toggle(s.id, 'health')}>Health</button>}
                {s.kind !== 'subsonic' && <button className="pill pill-glass" onClick={async () => { await api(`/media-servers/${s.id}/import-history`, { method: 'POST' }); toast(`Bringing in what people watched on ${s.name} before Muse 360 was watching. It shows up in History.`); }}>Import history</button>}
                <button className="pill pill-glass" aria-expanded={open?.id === s.id && open.what === 'folders'} onClick={() => toggle(s.id, 'folders')}>Folders</button>
                <button className="pill pill-glass pill-danger" onClick={() => del(`/media-servers/${s.id}`, s.name, reload)}>Disconnect</button>
              </div>
              {open?.id === s.id && (
                <div className="row-detail">
                  {open.what === 'folders' ? <ServerFolders id={s.id} kind={s.kind} /> : open.what === 'health' && s.kind !== 'subsonic' ? <ServerHealth id={s.id} /> : <ServerUnmatched id={s.id} />}
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : data ? (
        <div className="settings-empty">
          <p>No media servers connected yet. Connect Plex, Jellyfin or Emby to sync watch history and trigger instant library scans.</p>
        </div>
      ) : null}
      {data && data.length > 0 && <AddFromServers kinds={['movie', 'show']} />}
      {plex && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Choose a Plex server ({plex.user})</strong>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => { setPlex(undefined); setManual(false); }}>Cancel</button>
          </div>
          <p className="muted">Pick a server below. Muse 360 tries all its addresses and switches automatically if one stops working.</p>
          <div className="toolbar">
            {plex.servers.map((s) => (
              <button key={s.machineId} className="pill pill-white" onClick={() => addPlex(s.name, { machineId: s.machineId })}>{s.name}{s.owned ? '' : ' (shared with you)'}</button>
            ))}
            {plex.servers.length === 0 && <p className="muted">No Plex servers on this account.</p>}
            <button className="pill pill-glass" onClick={() => setManual(!manual)}>{manual ? 'Hide manual address' : 'Enter an address instead'}</button>
          </div>
          {manual && (
            <Form submit="Connect" onCancel={() => setManual(false)} fields={[{ name: 'name', label: 'Name', placeholder: 'Living room', required: true }, { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:32400', required: true, hint: 'Muse 360 will only use this address.' }]}
              onSubmit={(v) => addPlex(v.name!, { url: v.url! })} />
          )}
        </div>
      )}
      {jelly && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Connect Jellyfin or Emby</strong>
          </div>
          <Form submit="Connect" onCancel={() => setJelly(false)} fields={[
            { name: 'kind', label: 'Server', type: 'select', options: [['jellyfin', 'Jellyfin'], ['emby', 'Emby']] },
            { name: 'name', label: 'Name', placeholder: 'Living room', required: true },
            { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:8096', required: true },
            { name: 'apiKey', label: 'API key', type: 'password', required: true, hint: 'Dashboard → API Keys in Jellyfin.' },
          ]} onSubmit={async (v) => { await api('/media-servers', { json: { kind: v.kind, name: v.name, settings: { url: v.url, apiKey: v.apiKey } } }); setJelly(false); reload(); }} />
        </div>
      )}
      {subsonic && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Connect Navidrome / OpenSubsonic</strong>
          </div>
          <Form submit="Connect" onCancel={() => setSubsonic(false)} fields={[
            { name: 'name', label: 'Name', placeholder: 'Navidrome', required: true },
            { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:4533', required: true },
            { name: 'username', label: 'Username', required: true },
            { name: 'password', label: 'Password', type: 'password', required: true },
          ]} onSubmit={async (v) => { await api('/media-servers', { json: { kind: 'subsonic', name: v.name, settings: { url: v.url, username: v.username, password: v.password } } }); setSubsonic(false); reload(); }} />
        </div>
      )}
      {hook && (
        <div className="callout">
          <strong>Instant updates (webhook)</strong>
          <p className="muted">Paste this into Plex (Settings → Webhooks) or the Jellyfin Webhook plugin so Muse 360 hears about plays straight away:</p>
          <CopyBox value={absolute(hook.path)} label="webhook URL" />
        </div>
      )}
    </Panel>
    <PosterOverlaysPanel />
    </>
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
    <div className="settings-stack">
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
        <div className="settings-stack">
          <h4 className="sub-label">Scheduled tasks</h4>
          <ul className="rows">
            {data.tasks.slice(0, 8).map((t) => (
              <li key={t.id} className="row">
                <div className="row-main"><span className="row-title">{t.name}</span><small className="muted">{t.state}{t.lastStatus ? ` · Last: ${t.lastStatus}` : ''}</small></div>
                <div className="row-actions">
                  <button className="pill pill-glass pill-sm" disabled={busy === t.id} onClick={() => void run('scan-library', t.id)}>{busy === t.id ? 'Starting…' : 'Run now'}</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.unavailable.length > 0 && (
        <div className="settings-stack">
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

type Unmatched = { key: string; type: string; title: string; year: number | null; parentTitle?: string | null; file: string | null; match: string };
type PickKind = 'movie' | 'series' | 'artist' | 'album';
const pickKindFor = (type: string): PickKind | null =>
  type === 'movie' ? 'movie' : type === 'show' ? 'series' : type === 'artist' ? 'artist' : type === 'album' ? 'album' : null;
const unmatchedLabel = (type: string) =>
  type === 'movie' ? 'Movie' : type === 'show' ? 'Show' : type === 'artist' ? 'Artist' : type === 'album' ? 'Album' : type;
/** Titles on the server MUSE couldn't match by ID: pick the library title by hand, or ignore them. */
function ServerUnmatched({ id }: { id: string }) {
  const [ignored, setIgnored] = useState(false);
  const { data, reload } = useApi<Unmatched[]>(`/media-servers/${id}/unmatched${ignored ? '?ignored=1' : ''}`);
  const [picking, setPicking] = useState<string>();
  const set = async (key: string, body: object) => {
    try { await api(`/media-servers/${id}/items/${key}`, { json: body }); setPicking(undefined); reload(); } catch (e) { toast((e as Error).message); }
  };
  return (
    <div className="settings-stack">
      <div className="chips" role="group" aria-label="Show">
        <button type="button" aria-pressed={!ignored} onClick={() => setIgnored(false)}>Not matched</button>
        <button type="button" aria-pressed={ignored} onClick={() => setIgnored(true)}>Ignored</button>
      </div>
      {data?.length === 0 ? (
        <p className="muted">{ignored ? 'Nothing ignored.' : 'Everything on this server is matched to the library.'}</p>
      ) : data && (
        <ul className="rows">
          {data.map((u) => {
            const pickKind = pickKindFor(u.type);
            return (
              <li key={u.key} className={`row${picking === u.key ? ' row-open' : ''}`}>
                <div className="row-main">
                  <span className="row-title">
                    <KindTag kind={u.type} />
                    {u.title}{u.year ? ` (${u.year})` : ''}
                  </span>
                  <small className="muted row-sub">{[unmatchedLabel(u.type), u.parentTitle, u.file].filter(Boolean).join(', ')}</small>
                </div>
                <div className="row-actions">
                  {ignored
                    ? <button className="pill pill-glass" onClick={() => set(u.key, {})}>Stop ignoring</button>
                    : <>
                        {pickKind && <button className="pill pill-glass" aria-expanded={picking === u.key} onClick={() => setPicking(picking === u.key ? undefined : u.key)}>Match</button>}
                        <button className="pill pill-glass" onClick={() => set(u.key, { ignore: true })}>Ignore</button>
                      </>}
                </div>
                {picking === u.key && pickKind && <div className="row-detail"><PickTitle kind={pickKind} initial={u.title} onPick={(workId) => set(u.key, { workId })} /></div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function PickTitle({ kind, initial, onPick }: { kind: PickKind; initial: string; onPick: (workId: string) => void }) {
  const [q, setQ] = useState(initial);
  const { data } = useApi<{ id: string; kind: string; title: string; artistName?: string | null; year: number | null }[]>(q.trim() ? `/library/search?q=${encodeURIComponent(q.trim())}&limit=20` : null);
  const hits = data?.filter((h) => h.kind === kind) ?? [];
  const noun = kind === 'movie' ? 'movie' : kind === 'series' ? 'show' : kind;
  return (
    <div className="settings-stack">
      <label className="stacked-field">Find it in your library<input value={q} onChange={(e) => setQ(e.target.value)} autoFocus /></label>
      {data && hits.length === 0 && <p className="muted">No {noun} in the library by that name. Add it first, then match.</p>}
      {hits.length > 0 && <div className="toolbar">{hits.map((h) => <button key={h.id} className="pill pill-glass pill-sm" onClick={() => onPick(h.id)}>{h.title}{h.artistName ? ` · ${h.artistName}` : ''}{h.year ? ` (${h.year})` : ''}</button>)}</div>}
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
    <div className="settings-stack">
      <p className="muted">When Muse 360 adds a file it asks {kind === 'plex' ? 'Plex' : 'the server'} to scan just that folder. If the server sees your files at a different path (Docker, another machine), say where.</p>
      {data.libraries.length > 0 && <p className="muted">Library folders on the server: {data.libraries.map((l) => `${l.name} (${l.locations.join(', ')})`).join('; ')}</p>}
      {data.roots.length > 0 && (
        <ul className="rows">
          {data.roots.map((r) => (
            <li key={r.path} className="row">
              <div className="row-main">
                <span className="row-title"><code>{r.path}</code></span>
                <small className={r.covered ? 'muted' : 's-problem'}>{data.libraries.length === 0 ? `Scans are sent as ${r.seenAs}` : r.covered ? (r.seenAs === r.path ? 'The server sees it at the same path' : `The server sees it as ${r.seenAs}`) : `The server has no library folder for ${r.seenAs}`}</small>
              </div>
              <StatusPill tone={r.covered ? 'ok' : 'bad'}>{r.covered ? 'Matched' : 'Unmapped'}</StatusPill>
            </li>
          ))}
        </ul>
      )}
      {data.suggestions.map((m) => (
        <div key={m.from} className="callout">
          <span>The server probably sees <code>{m.from}</code> as <code>{m.to}</code>.</span>
          <div className="toolbar"><button className="pill pill-white pill-sm" onClick={() => save([...data.mappings, m])}>Use this mapping</button></div>
        </div>
      ))}
      {data.mappings.length > 0 && (
        <ul className="rows">
          {data.mappings.map((m) => (
            <li key={m.from} className="row">
              <div className="row-main"><span className="row-title"><code>{m.from}</code> → <code>{m.to}</code></span></div>
              <div className="row-actions">
                <button className="pill pill-glass pill-danger" onClick={() => save(data.mappings.filter((x) => x !== m))}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {(missing.length > 0 || data.mappings.length > 0 || data.libraries.length === 0) && (
        <Form submit="Add folder mapping" fields={[{ name: 'from', label: 'Folder in Muse 360', placeholder: missing[0]?.path ?? '/mnt/media/movies', required: true, mono: true }, { name: 'to', label: 'Same folder on the server', placeholder: '/data/movies', required: true, mono: true }]}
          onSubmit={(v) => save([...data.mappings.filter((x) => x.from !== v.from), { from: v.from!, to: v.to! }])} />
      )}
    </div>
  );
}

// ---------- Indexers and download clients ----------
export type ClientDiagnostic = {
  code: string;
  severity: 'error' | 'warning' | 'info';
  title: string;
  detail: string;
  suggestion?: string;
};

type DirectoryCheck = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  status: 'readable' | 'unreadable' | 'permission-denied' | 'not-a-directory';
  errorCode?: string;
  hardlinkStatus: 'same-filesystem' | 'different-filesystem' | 'unknown';
  insideLibraryRoot?: string;
  suggestedMapping?: { remote: string; local: string };
};

type IntegrationTestRes = {
  ok: boolean;
  error?: string;
  version?: string;
  warnings?: ClientDiagnostic[];
  info?: {
    version?: string;
    apiVersion?: string;
    defaultDownloadDir?: string;
    categoryDownloadDir?: string;
    freeSpaceBytes?: number;
    paused?: boolean;
    categories?: { movie?: string; series?: string; music?: string };
    availableCategories?: string[];
    categoryDirs?: Record<string, string>;
    directories?: DirectoryCheck[];
  };
};

type IntegrationHealthItem = {
  id: string;
  reachable?: boolean;
  version?: string | null;
  freeSpaceBytes?: number | null;
  paused?: boolean;
  categories?: { movie?: string; series?: string; music?: string };
  availableCategories?: string[];
  categoryDirs?: Record<string, string>;
  directories?: DirectoryCheck[];
  diagnostics: ClientDiagnostic[];
};

type IntegrationHealthRes = {
  checkedAt: string;
  summary: { status: 'healthy' | 'warning' | 'error'; errors: number; warnings: number; infos: number; clientsReachable: number; clientsTotal: number; indexersHealthy: number; indexersTotal: number };
  clients: IntegrationHealthItem[];
  indexers: IntegrationHealthItem[];
  globalDiagnostics: ClientDiagnostic[];
};

type Integration = {
  id: string;
  name: string;
  implementation: string;
  settings: { url: string; username?: string };
  enabled: boolean;
  priority?: number;
  lastError?: string | null;
  latencyMs?: number | null;
  failures?: number;
  disabledUntil?: string | null;
  category?: string;
  options?: Record<string, unknown>;
};

const safeHost = (url?: string): string => {
  if (!url) return 'not configured';
  try { return new URL(url).host || url; } catch { return url; }
};

const formatClientCategories = (r: Integration): string => {
  const cats = (r.options?.categories && typeof r.options.categories === 'object')
    ? (r.options.categories as { movie?: string; series?: string; music?: string })
    : {};
  const parts: string[] = [];
  if (cats.movie) parts.push(`Movies: ${cats.movie}`);
  if (cats.series) parts.push(`TV: ${cats.series}`);
  if (cats.music) parts.push(`Music: ${cats.music}`);
  const allThree = Boolean(cats.movie && cats.series && cats.music);
  if (r.category && !allThree) parts.push(parts.length ? `Default: ${r.category}` : `category: ${r.category}`);
  return parts.join(' · ');
};

function DiagnosticCallouts({
  diagnostics,
  directories,
  clientId,
  onMapped,
}: {
  diagnostics: ClientDiagnostic[];
  directories?: DirectoryCheck[];
  clientId?: string;
  onMapped?: () => void;
}) {
  const [mappingBusy, setMappingBusy] = useState<string | null>(null);
  if (!diagnostics.length) return null;
  const suggestedDir = directories?.find((d) => d.suggestedMapping);
  const applySuggested = async (suggested: { remote: string; local: string }) => {
    setMappingBusy(suggested.remote);
    try {
      await api('/path-mappings', { json: { clientId: clientId ?? null, remote: suggested.remote, local: suggested.local } });
      toast(`Mapped ${suggested.remote} → ${suggested.local}.`);
      onMapped?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setMappingBusy(null);
    }
  };
  return (
    <div style={{ display: 'grid', gap: '0.45rem', marginTop: '0.55rem' }}>
      {diagnostics.map((d, idx) => (
        <div
          key={`${d.code}-${idx}`}
          className={`callout${d.severity === 'error' ? ' callout-bad' : d.severity === 'warning' ? ' callout-warn' : ''}`}
          style={{ display: 'grid', gap: '0.25rem' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
            <StatusPill tone={d.severity === 'error' ? 'bad' : d.severity === 'warning' ? 'warn' : 'info'}>
              {d.severity === 'error' ? 'Error' : d.severity === 'warning' ? 'Warning' : 'Note'}
            </StatusPill>
            <strong>{d.title}</strong>
          </div>
          <small className="muted">{d.detail}</small>
          {d.suggestion && <small>{d.suggestion}</small>}
          {d.code === 'download-dir-unreadable' && suggestedDir?.suggestedMapping && (
            <div style={{ marginTop: '0.2rem' }}>
              <button
                type="button"
                className="pill pill-white pill-sm"
                disabled={mappingBusy === suggestedDir.suggestedMapping.remote}
                onClick={() => void applySuggested(suggestedDir.suggestedMapping!)}
              >
                Use {suggestedDir.suggestedMapping.local} for {suggestedDir.suggestedMapping.remote}
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Form strings ⇄ typed values for checkbox / number / select fields ('' in a select means none). */
const toForm = (fields: Field[], values: Record<string, unknown>) =>
  Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? (values[f.name] ? 'true' : '') : f.zero && !values[f.name] ? '' : String(values[f.name] ?? '')]));
const fromForm = (fields: Field[], v: Record<string, string>) =>
  Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? v[f.name] === 'true' : f.type === 'number' || f.type === 'size' ? Number(v[f.name] || 0) : v[f.name] === '' && f.type === 'select' ? null : v[f.name] ?? '']));

function IntegrationList({
  base,
  rows,
  reload,
  label,
  options,
  optionsToForm,
  optionsFromForm,
  editFields,
  healthById,
  renderRowMeta,
  renderExtraActions,
  onMapped,
  resetCacheKey,
  emptyText,
}: {
  base: string;
  rows?: Integration[];
  reload: () => void;
  label: (r: Integration) => string;
  options?: Field[] | ((r: Integration) => Field[]);
  optionsToForm?: (fields: Field[], values: Record<string, unknown>) => Record<string, string>;
  optionsFromForm?: (fields: Field[], v: Record<string, string>) => Record<string, unknown>;
  editFields?: (r: Integration) => { fields: Field[]; initial: Record<string, string>; buildPatch: (v: Record<string, string>) => Record<string, unknown> };
  healthById?: Map<string, IntegrationHealthItem>;
  renderRowMeta?: (r: Integration) => ReactNode;
  renderExtraActions?: (r: Integration) => ReactNode;
  onMapped?: () => void;
  resetCacheKey?: number;
  emptyText?: string;
}) {
  const [editing, setEditing] = useState<{ id: string; tab: 'options' | 'connection' } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, IntegrationTestRes>>({});
  useEffect(() => {
    if (resetCacheKey && resetCacheKey > 0) setTestResults({});
  }, [resetCacheKey]);

  const test = async (r: Integration) => {
    setTestingId(r.id);
    try {
      const res = await api<IntegrationTestRes>(`${base}/${r.id}/test`, { method: 'POST' });
      setTestResults((prev) => ({ ...prev, [r.id]: res }));
      const warnCount = res.warnings?.filter((w) => w.severity !== 'info').length ?? 0;
      if (!res.ok) toast(`${r.name}: ${res.error}`);
      else if (warnCount > 0) toast(`${r.name} connected${res.version ? ` (${res.version})` : ''} with ${warnCount} warning${warnCount === 1 ? '' : 's'}.`);
      else toast(`${r.name} is working${res.version ? ` (${res.version})` : ''}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setTestingId(null);
    }
  };
  const toggle = async (r: Integration) => {
    await api(`${base}/${r.id}`, { method: 'PATCH', json: { enabled: !r.enabled } }).catch((e: Error) => toast(e.message));
    reload();
  };
  if (rows && !rows.length) {
    return <div className="settings-empty"><p>{emptyText ?? 'None yet.'}</p></div>;
  }
  return (
    <ul className="rows">
      {rows?.map((r) => {
        const failing = Boolean(r.disabledUntil && new Date(r.disabledUntil) > new Date());
        const rowOptions = typeof options === 'function' ? options(r) : options;
        const connEdit = editFields?.(r);
        const liveHealth = healthById?.get(r.id);
        const testRes = testResults[r.id];
        const diags = testRes?.warnings ?? liveHealth?.diagnostics ?? [];
        const dirs = testRes?.info?.directories ?? liveHealth?.directories;
        const errCount = diags.filter((d) => d.severity === 'error').length;
        const warnCount = diags.filter((d) => d.severity === 'warning').length;
        const isOpen = editing?.id === r.id;
        return (
          <li key={r.id} className={`row${isOpen ? ' row-open' : ''}`}>
            <div className="row-main">
              <span className="row-title">
                {r.name}
                {!r.enabled ? <StatusPill tone="muted">Paused</StatusPill>
                  : failing || (liveHealth && liveHealth.reachable === false) ? <StatusPill tone="bad">Unreachable</StatusPill>
                  : errCount > 0 ? <StatusPill tone="bad">{errCount} {errCount === 1 ? 'issue' : 'issues'}</StatusPill>
                  : warnCount > 0 ? <StatusPill tone="warn">{warnCount} {warnCount === 1 ? 'warning' : 'warnings'}</StatusPill>
                  : (testRes?.version || liveHealth?.version) ? <StatusPill tone="ok">{testRes?.version || liveHealth?.version}</StatusPill>
                  : r.latencyMs ? <StatusPill tone="ok">{r.latencyMs} ms</StatusPill> : null}
              </span>
              <small className="muted">
                {label(r)}
                {(() => {
                  const catText = formatClientCategories(r);
                  return catText ? ` · ${catText}` : '';
                })()}
                {liveHealth?.freeSpaceBytes != null ? ` · ${bytes(liveHealth.freeSpaceBytes)} free` : ''}
              </small>
              {renderRowMeta?.(r)}
              {failing && (
                <small className="s-problem">
                  Not responding, retrying {new Date(r.disabledUntil!).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{r.lastError ? `: ${r.lastError}` : ''}
                </small>
              )}
              {testRes && !testRes.ok && (
                <div className="callout callout-bad" style={{ marginTop: '0.45rem' }}>
                  <span className="s-problem">{testRes.error}</span>
                </div>
              )}
              {diags.length > 0 && (
                <DiagnosticCallouts
                  diagnostics={diags}
                  directories={dirs}
                  clientId={base === '/download-clients' ? r.id : undefined}
                  onMapped={() => { onMapped?.(); reload(); }}
                />
              )}
            </div>
            <div className="row-actions">
              {connEdit && (
                <button
                  className="pill pill-glass"
                  aria-expanded={editing?.id === r.id && editing.tab === 'connection'}
                  onClick={() => setEditing(editing?.id === r.id && editing.tab === 'connection' ? null : { id: r.id, tab: 'connection' })}
                >
                  Edit
                </button>
              )}
              {rowOptions && rowOptions.length > 0 && (
                <button
                  className="pill pill-glass"
                  aria-expanded={editing?.id === r.id && editing.tab === 'options'}
                  onClick={() => setEditing(editing?.id === r.id && editing.tab === 'options' ? null : { id: r.id, tab: 'options' })}
                >
                  Options
                </button>
              )}
              {renderExtraActions?.(r)}
              <button className="pill pill-glass" disabled={testingId === r.id} onClick={() => void test(r)}>
                {testingId === r.id ? 'Testing…' : 'Test'}
              </button>
              <button className="pill pill-glass" onClick={() => void toggle(r)}>{r.enabled ? 'Pause' : 'Resume'}</button>
              <button className="pill pill-glass pill-danger" onClick={() => del(`${base}/${r.id}`, r.name, reload)}>Remove</button>
            </div>
            {connEdit && editing?.id === r.id && editing.tab === 'connection' && (
              <div className="row-detail">
                <Form
                  submit="Test and save"
                  onCancel={() => setEditing(null)}
                  fields={connEdit.fields}
                  initial={connEdit.initial}
                  onSubmit={async (v) => {
                    const res = await api<IntegrationTestRes>(`${base}/${r.id}`, { method: 'PATCH', json: connEdit.buildPatch(v) });
                    if (res.warnings?.length || res.info) setTestResults((prev) => ({ ...prev, [r.id]: { ...res, ok: true } }));
                    toast(`Saved ${v.name || r.name}.`);
                    setEditing(null);
                    onMapped?.();
                    reload();
                  }}
                />
              </div>
            )}
            {rowOptions && rowOptions.length > 0 && editing?.id === r.id && editing.tab === 'options' && (
              <div className="row-detail">
                <Form
                  submit="Save options"
                  onCancel={() => setEditing(null)}
                  fields={rowOptions}
                  initial={(optionsToForm ?? toForm)(rowOptions, r.options ?? {})}
                  onSubmit={async (v) => {
                    await api(`${base}/${r.id}`, { method: 'PATCH', json: { options: (optionsFromForm ?? fromForm)(rowOptions, v) } });
                    toast(`Saved ${r.name}.`);
                    setEditing(null);
                    reload();
                  }}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

type IndexerOverviewRow = {
  id: string;
  health: {
    requestsToday: number;
    dailyApiLimit: number;
    grabsToday: number;
    dailyGrabLimit: number;
    avgLatencyMs: number;
    consecutiveFailures: number;
    cooldownUntil: string | null;
    status: 'healthy' | 'cooldown' | 'budget-exceeded' | 'disabled';
  } | null;
  caps: { modes: string[]; categoryCount: number; fetchedAt: string | null } | null;
  rssCursorPubDate: string | null;
};

function Indexers() {
  const { data, reload } = useApi<Integration[]>('/indexers');
  const { data: overview, reload: reloadOverview } = useApi<{ indexers: IndexerOverviewRow[] }>('/indexers/overview');
  const { data: clients } = useApi<Integration[]>('/download-clients');
  const { data: health, reload: reloadHealth } = useApi<IntegrationHealthRes>('/system/integrations/health');
  const [recentWarnings, setRecentWarnings] = useState<ClientDiagnostic[]>([]);
  const [showAdvancedDirect, setShowAdvancedDirect] = useState(false);
  const [testingAll, setTestingAll] = useState(false);
  const [capsBusyId, setCapsBusyId] = useState<string | null>(null);

  const options: Field[] = [
    { name: 'enableRss', label: 'Watch its feed for new releases', type: 'checkbox' },
    { name: 'enableAutomaticSearch', label: 'Use it in automatic searches', type: 'checkbox' },
    { name: 'enableInteractiveSearch', label: 'Use it when you search by hand', type: 'checkbox' },
    { name: 'categories', label: 'Categories (comma-separated IDs)', placeholder: 'Auto by media type (e.g. 2000, 5000, 3000)', mono: true, hint: 'Leave blank to use default Movie/TV/Music category ranges.' },
    { name: 'minimumSeeders', label: 'Minimum seeders', type: 'number', zero: 'Any', hint: 'Torrents with fewer are skipped.' },
    { group: 'Seeding & Hit-and-Run', name: 'seedRatioLimit', label: 'Seed ratio goal', type: 'number', zero: 'Keep seeding', hint: 'Remove imported torrents from the client once upload ratio reaches this (e.g. 2).' },
    { name: 'seedTimeMinutes', label: 'Seed time goal', type: 'number', unit: 'minutes', zero: 'Keep seeding', hint: 'Remove imported torrents once seeded this many minutes (e.g. 10080 for 7 days).' },
    { name: 'minSeedRatio', label: 'Hit-and-Run min ratio', type: 'number', zero: 'Off', hint: 'Protect active torrents from auto-removal or retention until upload ratio reaches this floor.' },
    { name: 'minSeedTimeMinutes', label: 'Hit-and-Run min seed time', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Protect active torrents from removal/retention until seeded at least this many minutes.' },
    { group: 'Budgets & Routing', name: 'dailyApiLimit', label: 'Daily API search budget', type: 'number', zero: 'Unlimited', hint: 'Pause automatic searches on this indexer after this many UTC daily requests.' },
    { name: 'dailyGrabLimit', label: 'Daily grab limit', type: 'number', zero: 'Unlimited', hint: 'Maximum downloads grabbed per UTC day from this indexer.' },
    { name: 'downloadClientId', label: 'Send its downloads to', type: 'select', options: [['', 'Any suitable client'], ...(clients ?? []).map((c): [string, string] => [c.id, c.name])] },
    { group: 'Proxy & Cloudflare bypass', name: 'proxyUrl', label: 'HTTP/HTTPS proxy URL', type: 'url', placeholder: 'http://proxy:8080', mono: true, hint: 'Optional outbound proxy for this indexer.' },
    { name: 'flaresolverrUrl', label: 'FlareSolverr URL', type: 'url', placeholder: 'http://flaresolverr:8191/v1', mono: true, hint: 'Optional FlareSolverr v1 endpoint used on Cloudflare challenges.' },
  ];

  const overviewById = new Map((overview?.indexers ?? []).map((i) => [i.id, i]));
  const healthById = new Map((health?.indexers ?? []).map((i) => [i.id, i]));
  const refreshAll = () => { reload(); reloadOverview(); reloadHealth(); };

  const testAllIndexers = async () => {
    setTestingAll(true);
    try {
      const r = await api<{ tested: number; passed: number; failed: number }>('/indexers/test-all', { method: 'POST' });
      toast(`Tested ${r.tested} indexers: ${r.passed} passed${r.failed ? `, ${r.failed} failed` : ''}.`);
      refreshAll();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setTestingAll(false);
    }
  };

  const refreshCaps = async (id: string, name: string) => {
    setCapsBusyId(id);
    try {
      await api(`/indexers/${id}/refresh-caps`, { method: 'POST' });
      toast(`Refreshed capabilities for ${name}.`);
      reloadOverview();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setCapsBusyId(null);
    }
  };

  const resetCooldown = async (id: string, name: string) => {
    try {
      await api(`/indexers/${id}/reset-health`, { method: 'POST' });
      toast(`Cleared cooldown for ${name}.`);
      refreshAll();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <>
    <IndexerManagersPanel indexers={data} onIndexersChanged={refreshAll} />
    <Panel
      title="Synced indexers"
      lede="Search sources synced from Prowlarr or Jackett, with live daily API budgets, cached capabilities, and automatic backoff."
      actions={data && data.length > 0 ? (
        <button type="button" className="pill pill-glass" disabled={testingAll} onClick={() => void testAllIndexers()}>
          {testingAll ? 'Testing all…' : 'Test all'}
        </button>
      ) : undefined}
    >
      {recentWarnings.length > 0 && <DiagnosticCallouts diagnostics={recentWarnings} />}
      <IntegrationList
        base="/indexers"
        rows={data}
        reload={refreshAll}
        options={options}
        optionsToForm={(fields, values) => ({
          ...toForm(fields, values),
          categories: Array.isArray(values.categories) ? values.categories.join(', ') : '',
        })}
        optionsFromForm={(fields, v) => {
          const baseObj = fromForm(fields, v);
          const cats = (v.categories ?? '')
            .split(/[\s,]+/)
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n > 0);
          return {
            ...baseObj,
            categories: cats,
            proxyUrl: (v.proxyUrl ?? '').trim(),
            flaresolverrUrl: (v.flaresolverrUrl ?? '').trim(),
          };
        }}
        healthById={healthById}
        onMapped={refreshAll}
        renderRowMeta={(r) => {
          const ov = overviewById.get(r.id);
          if (!ov) return null;
          const h = ov.health;
          const pct = h && h.dailyApiLimit > 0 ? Math.min(100, Math.round((h.requestsToday / h.dailyApiLimit) * 100)) : 0;
          const barCls = pct >= 95 ? 'is-bad' : pct >= 75 ? 'is-warn' : '';
          return (
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', marginTop: 4 }}>
              {h && h.dailyApiLimit > 0 && (
                <span className="st-budget-wrap">
                  <span>API {h.requestsToday}/{h.dailyApiLimit}</span>
                  <span className={`st-budget-bar ${barCls}`}><span style={{ width: `${pct}%` }} /></span>
                </span>
              )}
              {h && h.dailyGrabLimit > 0 && (
                <span className="st-budget-wrap">Grabs {h.grabsToday}/{h.dailyGrabLimit}</span>
              )}
              {ov.caps && (
                <small className="muted">
                  Caps: {ov.caps.modes.join(', ') || 'search'} · {ov.caps.categoryCount} categories
                </small>
              )}
              {(h?.status === 'cooldown' || (r.disabledUntil && new Date(r.disabledUntil) > new Date())) && (
                <button type="button" className="link-btn" onClick={() => void resetCooldown(r.id, r.name)}>
                  Clear cooldown
                </button>
              )}
            </div>
          );
        }}
        renderExtraActions={(r) => r.implementation !== 'slskd' ? (
          <button type="button" className="pill pill-glass" disabled={capsBusyId === r.id} onClick={() => void refreshCaps(r.id, r.name)}>
            {capsBusyId === r.id ? 'Caps…' : 'Refresh caps'}
          </button>
        ) : null}
        editFields={(r) => {
          const manager = r.options?.managedBy === 'prowlarr'
            ? 'Prowlarr'
            : r.options?.managedBy === 'jackett'
              ? 'Jackett'
              : null;
          if (manager) {
            const initial: Record<string, string> = { name: r.name, priority: String(r.priority ?? 25) };
            return {
              fields: [
                { name: 'name', label: 'Display name', required: true },
                { name: 'priority', label: 'Priority', type: 'number', hint: `Lower numbers are preferred (default 25). URL and API key are managed by ${manager} — update them there and click Sync now.` },
              ],
              initial,
              buildPatch: (v) => ({
                name: v.name,
                priority: Number(v.priority || 25),
              }),
            };
          }
          const initial: Record<string, string> = { name: r.name, url: r.settings.url ?? '', apiKey: '', priority: String(r.priority ?? 25), allowOffline: '' };
          return {
            fields: [
              { name: 'name', label: 'Name', required: true },
              { name: 'url', label: 'Endpoint URL', type: 'url', required: true },
              { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'Leave blank to keep saved key' },
              { name: 'priority', label: 'Priority', type: 'number', hint: 'Lower numbers are preferred (default 25).' },
              { name: 'allowOffline', label: 'Save without testing connection (for offline indexers)', type: 'checkbox' },
            ],
            initial,
            buildPatch: (v) => ({
              name: v.name,
              priority: Number(v.priority || 25),
              ...(v.allowOffline === 'true' ? { allowOffline: true } : {}),
              settings: clean({ url: v.url, ...(v.apiKey ? { apiKey: v.apiKey } : {}) }),
            }),
          };
        }}
        emptyText="No indexers synced yet. Connect Prowlarr or Jackett above to bring in your configured trackers and Usenet indexers."
        label={(r) => {
          const source = r.options?.managedBy === 'prowlarr'
            ? 'Prowlarr'
            : r.options?.managedBy === 'jackett'
              ? 'Jackett'
              : 'Direct';
          const proto = r.implementation === 'newznab' ? 'Usenet' : r.implementation === 'slskd' ? 'Soulseek' : 'Torrent';
          return `${source} · ${proto} · ${safeHost(r.settings.url)}`;
        }}
      />
      <div className="panel-sub">
        <button
          type="button"
          className="link-btn"
          aria-expanded={showAdvancedDirect}
          onClick={() => setShowAdvancedDirect((v) => !v)}
        >
          {showAdvancedDirect ? '▾' : '▸'} Advanced: add a direct Newznab, Torznab, or Soulseek (slskd) endpoint
        </button>
        {showAdvancedDirect && (
          <div className="settings-subcard">
            <div className="subcard-head">
              <strong>Add direct endpoint</strong>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Most setups connect Prowlarr or Jackett above. Only add a direct endpoint if you use a standalone Usenet (Newznab) provider or Soulseek (<code>slskd</code>) without an indexer manager.
            </p>
            <Form submit="Test and add" onCancel={() => setShowAdvancedDirect(false)} fields={[
              { name: 'implementation', label: 'Protocol', type: 'select', options: [['newznab', 'Newznab (Usenet)'], ['slskd', 'Soulseek (slskd — music)'], ['torznab', 'Torznab (custom)']] },
              { name: 'name', label: 'Name', required: true },
              { name: 'url', label: 'Endpoint URL', type: 'url', required: true, placeholder: 'http://localhost:9696/1/api' },
              { name: 'apiKey', label: 'API key', type: 'password' },
            ]} onSubmit={async (v) => {
              const res = await api<IntegrationTestRes>('/indexers', { json: { name: v.name, implementation: v.implementation, settings: clean({ url: v.url, apiKey: v.apiKey }) } });
              setRecentWarnings(res.warnings ?? []);
              setShowAdvancedDirect(false);
              refreshAll();
            }} />
          </div>
        )}
      </div>
    </Panel>
    <IndexerDiagnosticSearchPanel />
    <BacklogHunterPanel />
    <ConfigPanel section="indexing" />
    </>
  );
}

function ExternalIntegrations() {
  return (
    <>
      <ExternalAppsBridgePanel />
      <ReleasePushPanel />
      <SmartHomePanel />
      <AlexaSkillCard />
    </>
  );
}

const CLIENT_OPTION_FIELDS: Field[] = [
  { name: 'priority', label: 'Priority', type: 'number', hint: '1 is tried first among clients for the same kind of download (1–50).' },
  { name: 'addPaused', label: 'Add downloads paused', type: 'checkbox' },
  { name: 'removeCompleted', label: 'Remove downloads once imported and done seeding', type: 'checkbox', hint: 'Also deletes the downloaded files; the library copy stays.' },
];

const CLIENTS: [string, string, 'user' | 'key' | 'password', string][] = [
  ['qbittorrent', 'qBittorrent', 'user', 'http://192.168.1.10:8080'],
  ['transmission', 'Transmission', 'user', 'http://192.168.1.10:9091'],
  ['deluge', 'Deluge', 'password', 'http://192.168.1.10:8112'],
  ['rtorrent', 'rTorrent', 'user', 'http://192.168.1.10:8080/RPC2'],
  ['sabnzbd', 'SABnzbd', 'key', 'http://192.168.1.10:8080'],
  ['nzbget', 'NZBGet', 'user', 'http://192.168.1.10:6789'],
  ['slskd', 'Soulseek (slskd)', 'key', 'http://192.168.1.10:5030'],
];
type InspectPreviewRes = {
  ok: boolean;
  version: string | null;
  categories: string[];
  suggested: { movie?: string; series?: string; music?: string };
  defaultDownloadDir: string | null;
  diagnostics: ClientDiagnostic[];
};
function Clients() {
  const { data, reload } = useApi<Integration[]>('/download-clients');
  const { data: health, reload: reloadHealth } = useApi<IntegrationHealthRes>('/system/integrations/health');
  const [impl, setImpl] = useState<string>();
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectPreview, setInspectPreview] = useState<InspectPreviewRes | null>(null);
  const [mappingRefreshKey, setMappingRefreshKey] = useState(0);
  const [recentWarnings, setRecentWarnings] = useState<{ clientId?: string; warnings: ClientDiagnostic[]; directories?: DirectoryCheck[] } | null>(null);
  const clientSpec = CLIENTS.find((c) => c[0] === impl);
  const auth = clientSpec?.[2];
  const defaultPlaceholder = clientSpec?.[3] ?? 'http://192.168.1.10:8080';
  const healthById = new Map((health?.clients ?? []).map((c) => [c.id, c]));
  const refreshHealthAndMappings = () => {
    reloadHealth();
    setMappingRefreshKey((n) => n + 1);
  };
  return (
    <>
    <Panel
      title="Download clients"
      lede="Where downloads happen. Muse 360 sends torrents and NZBs to the matching client, checks for auto-remove and download folder visibility issues, auto-heals mismatched paths, and imports finished files."
      actions={
        <button className="pill pill-glass" onClick={() => void api('/system/integrations/health/run', { method: 'POST' }).then(() => { refreshHealthAndMappings(); toast('Checked download clients and folders.'); }).catch((e: Error) => toast(e.message))}>
          Check client health
        </button>
      }
    >
      {health?.globalDiagnostics && health.globalDiagnostics.length > 0 && (
        <DiagnosticCallouts diagnostics={health.globalDiagnostics} />
      )}
      {recentWarnings && recentWarnings.warnings.length > 0 && (
        <DiagnosticCallouts
          diagnostics={recentWarnings.warnings}
          directories={recentWarnings.directories}
          clientId={recentWarnings.clientId}
          onMapped={() => { setRecentWarnings(null); refreshHealthAndMappings(); reload(); }}
        />
      )}
      <IntegrationList
        base="/download-clients"
        rows={data}
        reload={() => { reload(); refreshHealthAndMappings(); }}
        healthById={healthById}
        onMapped={refreshHealthAndMappings}
        resetCacheKey={mappingRefreshKey}
        options={(r) => (r.implementation === 'slskd' ? CLIENT_OPTION_FIELDS.filter((f) => f.name !== 'addPaused') : CLIENT_OPTION_FIELDS)}
        editFields={(r) => {
          const mode = CLIENTS.find((c) => c[0] === r.implementation)?.[2] ?? 'user';
          const curCats = (r.options?.categories && typeof r.options.categories === 'object')
            ? (r.options.categories as { movie?: string; series?: string; music?: string })
            : {};
          const availCats = healthById.get(r.id)?.availableCategories ?? [];
          const availHint = availCats.length
            ? `Available in ${r.name}: ${availCats.slice(0, 10).join(', ')}${availCats.length > 10 ? '…' : ''}.`
            : 'Match the categories configured in your download client.';
          return {
            fields: [
              { name: 'name', label: 'Name', required: true },
              { name: 'url', label: 'Address', type: 'url', required: true },
              ...(mode === 'user' ? [{ name: 'username', label: 'Username' }] : []),
              ...(mode === 'key'
                ? [{ name: 'apiKey', label: 'API key', type: 'password' as const, placeholder: 'Leave blank to keep saved key' }]
                : [{ name: 'password', label: 'Password', type: 'password' as const, placeholder: 'Leave blank to keep saved password' }]),
              { group: 'Categories by media type', name: 'catMovie', label: 'Movies category', placeholder: 'e.g. movies or radarr', datalist: availCats, hint: availHint },
              { name: 'catSeries', label: 'TV shows category', placeholder: 'e.g. tv or sonarr', datalist: availCats },
              { name: 'catMusic', label: 'Music category', placeholder: 'e.g. music or lidarr', datalist: availCats },
              { name: 'category', label: 'Default fallback category', placeholder: 'Optional fallback (e.g. muse)', datalist: availCats, hint: 'Used only for media types left blank above.' },
              { name: 'allowOffline', label: 'Save without testing connection (for offline clients)', type: 'checkbox' },
            ],
            initial: {
              name: r.name,
              url: r.settings.url ?? '',
              username: r.settings.username ?? '',
              password: '',
              apiKey: '',
              catMovie: curCats.movie ?? '',
              catSeries: curCats.series ?? '',
              catMusic: curCats.music ?? '',
              category: r.category ?? '',
              allowOffline: '',
            },
            buildPatch: (v) => {
              const categories: { movie?: string; series?: string; music?: string } = {};
              if (v.catMovie?.trim()) categories.movie = v.catMovie.trim();
              if (v.catSeries?.trim()) categories.series = v.catSeries.trim();
              if (v.catMusic?.trim()) categories.music = v.catMusic.trim();
              return {
                name: v.name,
                category: (v.category ?? '').trim(),
                ...(v.allowOffline === 'true' ? { allowOffline: true } : {}),
                options: { categories },
                settings: clean({
                  url: v.url,
                  ...(mode === 'user' ? { username: v.username ?? '' } : {}),
                  ...(v.password ? { password: v.password } : {}),
                  ...(v.apiKey ? { apiKey: v.apiKey } : {}),
                }),
              };
            },
          };
        }}
        emptyText="No download clients connected yet. Pick a torrent or Usenet client below to add one."
        label={(r) => `${CLIENTS.find((c) => c[0] === r.implementation)?.[1] ?? r.implementation}, ${safeHost(r.settings.url)}`}
      />
      <div className="panel-sub">
        <h3 className="sub-label">Add a download client</h3>
        <div className="chips" role="group" aria-label="Add a download client">
          {CLIENTS.map(([id, name]) => (
            <button
              key={id}
              aria-pressed={impl === id}
              onClick={() => { setImpl(impl === id ? undefined : id); setInspectPreview(null); }}
            >
              {name}
            </button>
          ))}
        </div>
        {impl && (
          <div className="settings-subcard">
            <div className="subcard-head">
              <strong>Connect {CLIENTS.find((c) => c[0] === impl)![1]}</strong>
            </div>
            <Form
              key={impl}
              submit="Test and add"
              onCancel={() => { setImpl(undefined); setInspectPreview(null); }}
              initial={{ name: CLIENTS.find((c) => c[0] === impl)![1] }}
              extraAction={(v, applyPatch) => (
                <button
                  type="button"
                  className="pill pill-glass"
                  disabled={inspectBusy || !v.url?.trim()}
                  onClick={async () => {
                    setInspectBusy(true);
                    try {
                      const res = await api<InspectPreviewRes>('/download-clients/inspect', {
                        method: 'POST',
                        json: {
                          implementation: impl,
                          settings: clean({ url: v.url, username: v.username ?? '', password: v.password ?? '', apiKey: v.apiKey ?? '' }),
                        },
                      });
                      setInspectPreview(res);
                      const patchVals: Record<string, string> = {};
                      if (res.suggested.movie && !v.catMovie) patchVals.catMovie = res.suggested.movie;
                      if (res.suggested.series && !v.catSeries) patchVals.catSeries = res.suggested.series;
                      if (res.suggested.music && !v.catMusic) patchVals.catMusic = res.suggested.music;
                      if (Object.keys(patchVals).length) applyPatch(patchVals);
                      toast(res.version ? `Inspected ${clientSpec?.[1]} ${res.version}.` : 'Inspected client configuration.');
                    } catch (e) {
                      toast((e as Error).message);
                    } finally {
                      setInspectBusy(false);
                    }
                  }}
                >
                  {inspectBusy ? 'Inspecting…' : 'Auto-inspect categories'}
                </button>
              )}
              fields={[
                { name: 'name', label: 'Name', required: true },
                { name: 'url', label: 'Address', type: 'url', required: true, placeholder: defaultPlaceholder },
                ...(auth === 'user' ? [{ name: 'username', label: 'Username' }] : []),
                ...(auth === 'key' ? [{ name: 'apiKey', label: 'API key', type: 'password' as const, required: true }] : [{ name: 'password', label: 'Password', type: 'password' as const }]),
                { group: 'Categories by media type', name: 'catMovie', label: 'Movies category', placeholder: 'e.g. movies or radarr', datalist: inspectPreview?.categories },
                { name: 'catSeries', label: 'TV shows category', placeholder: 'e.g. tv or sonarr', datalist: inspectPreview?.categories },
                { name: 'catMusic', label: 'Music category', placeholder: 'e.g. music or lidarr', datalist: inspectPreview?.categories },
                { name: 'category', label: 'Default fallback category', placeholder: 'Optional fallback (e.g. muse)', datalist: inspectPreview?.categories, hint: 'Leave blank if you set categories by media type above.' },
              ]}
              onSubmit={async (v) => {
                const categories: { movie?: string; series?: string; music?: string } = {};
                if (v.catMovie?.trim()) categories.movie = v.catMovie.trim();
                if (v.catSeries?.trim()) categories.series = v.catSeries.trim();
                if (v.catMusic?.trim()) categories.music = v.catMusic.trim();
                const hasPerMedia = Object.keys(categories).length > 0;
                const res = await api<IntegrationTestRes & { id?: string }>('/download-clients', {
                  json: {
                    name: v.name,
                    implementation: impl,
                    category: v.category?.trim() || (hasPerMedia ? '' : undefined),
                    ...(hasPerMedia ? { options: { categories } } : {}),
                    settings: clean({ url: v.url, username: v.username ?? '', password: v.password ?? '', apiKey: v.apiKey ?? '' }),
                  },
                });
                if (res.warnings?.length) {
                  setRecentWarnings({ clientId: res.id, warnings: res.warnings, directories: res.info?.directories });
                  toast(`Connected ${v.name} with ${res.warnings.length} configuration note${res.warnings.length === 1 ? '' : 's'}.`);
                } else {
                  setRecentWarnings(null);
                  toast(`Connected ${v.name}${res.version ? ` (${res.version})` : ''}.`);
                }
                setImpl(undefined);
                setInspectPreview(null);
                reload();
                refreshHealthAndMappings();
              }}
            />
            {inspectPreview && (
              <div className="st-inspect-box">
                <div>
                  <strong>Live inspection{inspectPreview.version ? ` · ${inspectPreview.version}` : ''}</strong>
                  {inspectPreview.defaultDownloadDir && <span className="muted"> · Default folder: <code>{inspectPreview.defaultDownloadDir}</code></span>}
                </div>
                {inspectPreview.categories.length > 0 && (
                  <span className="muted">Detected categories: {inspectPreview.categories.join(', ')}</span>
                )}
                {inspectPreview.diagnostics.length > 0 && (
                  <DiagnosticCallouts diagnostics={inspectPreview.diagnostics} />
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Panel>
    <div className="st-seeding-link-row">
      <div>
        <strong style={{ display: 'block', fontSize: 14.5 }}>Seeding &amp; cross-seed manager</strong>
        <small className="muted">Audit active torrent seeds, hit-and-run protection, orphaned torrents, and cross-seed matches in Activity.</small>
      </div>
      <Link to="/seeding" className="pill pill-glass">Open Seeding</Link>
    </div>
    <PathMappings clients={data ?? []} refreshKey={mappingRefreshKey} onChanged={refreshHealthAndMappings} />
    <ConfigPanel section="downloads" />
    </>
  );
}

// ---------- Folder names (remote path mappings) ----------
type Mapping = { id: string; clientId: string | null; remote: string; local: string };
type AutoDetectPathRes = {
  checkedClients: number;
  unreachableClients: number;
  unresolvedClients: number;
  retriedGrabs: number;
  healed: { clientName: string; mapping: Mapping; matchedFiles: number }[];
  mappings: Mapping[];
};
function PathMappings({ clients, refreshKey, onChanged }: { clients: { id: string; name: string }[]; refreshKey?: number; onChanged?: () => void }) {
  const { data, reload } = useApi<Mapping[]>('/path-mappings');
  const [detecting, setDetecting] = useState(false);
  useEffect(() => {
    if (refreshKey && refreshKey > 0) reload();
  }, [refreshKey, reload]);
  if (!data) return null;
  const name = (id: string | null) => (id ? clients.find((c) => c.id === id)?.name ?? 'A removed client' : 'Every client');
  const runAutoDetect = async () => {
    setDetecting(true);
    try {
      const res = await api<AutoDetectPathRes>('/path-mappings/auto-detect', { method: 'POST' });
      reload();
      onChanged?.();
      const retryNote = res.retriedGrabs > 0 ? `retried ${res.retriedGrabs} ${res.retriedGrabs === 1 ? 'download' : 'downloads'}` : '';
      if (res.healed.length > 0) {
        const summary = res.healed.map((h) => `${h.clientName}: ${h.mapping.remote} → ${h.mapping.local}`).join(', ');
        toast(`Auto-mapped ${summary}${retryNote ? ` and ${retryNote}` : ''}.`);
      } else if (retryNote) {
        toast(`Re-checked ${res.checkedClients} download ${res.checkedClients === 1 ? 'client' : 'clients'} and ${retryNote}.`);
      } else if (res.unreachableClients > 0) {
        toast(`Could not reach ${res.unreachableClients} download ${res.unreachableClients === 1 ? 'client' : 'clients'} (${res.checkedClients} checked). Check connection details above.`);
      } else if (res.unresolvedClients > 0) {
        toast(`Checked ${res.checkedClients} download ${res.checkedClients === 1 ? 'client' : 'clients'} — ${res.unresolvedClients} still ${res.unresolvedClients === 1 ? 'has' : 'have'} an unresolved folder mismatch. Add a mapping below.`);
      } else {
        toast(`Checked ${res.checkedClients} download ${res.checkedClients === 1 ? 'client' : 'clients'} — no path mappings needed.`);
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setDetecting(false);
    }
  };
  return (
    <Panel
      title="Folder names"
      lede="Remote path mappings for download clients in Docker or on another machine. Muse 360 automatically discovers and self-heals mismatched folders by matching files your clients report against local mounts, or you can add a mapping manually below."
      actions={
        <button className="pill pill-glass" disabled={detecting} onClick={() => void runAutoDetect()}>
          {detecting ? 'Scanning…' : 'Auto-detect & repair'}
        </button>
      }
    >
      {data.length > 0 && (
        <ul className="rows">
          {data.map((m) => (
            <li key={m.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  <StatusPill tone="muted">{name(m.clientId)}</StatusPill>
                  <code>{m.remote}</code> <span className="muted">→</span> <code>{m.local}</code>
                </span>
              </div>
              <div className="row-actions">
                <button className="pill pill-glass pill-danger" onClick={async () => { await api(`/path-mappings/${m.id}`, { method: 'DELETE' }); reload(); onChanged?.(); }}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className={data.length > 0 ? 'panel-sub' : undefined}>
        {data.length > 0 && <h3 className="sub-label">Add a mapping</h3>}
        <Form submit="Add" fields={[
          { name: 'clientId', label: 'Download client', type: 'select', options: [['', 'Every client'], ...clients.map((c) => [c.id, c.name] as [string, string])] },
          { name: 'remote', label: 'The client calls it', placeholder: '/downloads', required: true, mono: true },
          { name: 'local', label: 'Muse 360 sees it as', placeholder: '/mnt/data/downloads', required: true, mono: true },
        ]} onSubmit={async (v) => { await api('/path-mappings', { json: { clientId: v.clientId || null, remote: v.remote, local: v.local } }); toast('Saved.'); reload(); onChanged?.(); }} />
      </div>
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
      { group: 'Renaming & formatting', name: 'renameOnImport', label: 'Rename files on import', type: 'checkbox', hint: 'Uses the naming format above. Off keeps the original name, still in the title’s folder.' },
      { name: 'colonReplacement', label: 'Colons in titles become', type: 'select', options: [['delete', 'Nothing (Mission Impossible)'], ['dash', 'A dash (Mission- Impossible)'], ['spaceDash', 'Space and dash (Mission - Impossible)'], ['smart', 'Smart: “ - ” between words, “-” in numbers like 12-30']] },
      { name: 'multiEpisodeStyle', label: 'Files with several episodes are named', type: 'select', options: [['prefixedRange', 'S01E01-E03'], ['range', 'S01E01-03'], ['repeat', 'S01E01E02E03'], ['duplicate', 'S01E01.S01E02.S01E03']] },
      { group: 'Extra files & upgrades', name: 'importExtraFiles', label: 'Bring extra files along', type: 'checkbox', hint: 'Subtitles and the like.' },
      { name: 'extraFileExtensions', label: 'Extra file types', placeholder: 'srt,ass,nfo', mono: true, hint: 'Comma separated. Only files named like the video come along.' },
      { name: 'propers', label: 'Propers and repacks', type: 'select', hint: 'Fixed re-releases of the same file.', options: [['preferAndUpgrade', 'Prefer them, and replace a file of the same quality'], ['doNotUpgrade', 'Prefer them, but don’t replace a file I have'], ['doNotPrefer', 'Treat them like any other release']] },
      { group: 'Disk safety & recycle bin', name: 'minFreeSpaceMb', label: 'Free space to keep on the library drive', type: 'size', zero: 'No check', hint: 'Only checked when a file has to be copied; hardlinks take no space.' },
      { name: 'deleteEmptyFolders', label: 'Remove empty folders', type: 'checkbox', hint: 'Those left behind after a rename, upgrade or removal.' },
      { name: 'recycleBinPath', label: 'Recycle bin folder', placeholder: 'A .recycle folder in each library folder', mono: true, hint: 'Replaced and removed files go here, so you can undo.' },
      { name: 'recycleBinDays', label: 'Empty the recycle bin after', type: 'number', unit: 'days', zero: 'Never', hint: 'Leave empty to keep files until you empty it yourself.' },
    ],
  },
  downloads: {
    title: 'Download handling',
    lede: 'What happens when a download finishes, fails or stalls.',
    fields: [
      { group: 'Completed & failed downloads', name: 'completedHandling', label: 'Import finished downloads automatically', type: 'checkbox', hint: 'Off: they wait for you under Downloads.' },
      { name: 'autoUnpack', label: 'Automatically unpack .zip, .rar, and .7z scene archives on import', type: 'checkbox', hint: 'Extracts safely into a temporary staging folder and cleans up after import.' },
      { name: 'redownloadFailed', label: 'When a download fails, look for another release', type: 'checkbox' },
      { name: 'removeFailed', label: 'Remove failed downloads from the client', type: 'checkbox', hint: 'Their data goes too.' },
      { name: 'stallMinutes', label: 'Give up on a stalled download after', type: 'number', unit: 'minutes', zero: 'Never' },
      { group: 'Streaming-aware throttling', name: 'throttleWhileStreaming', label: 'Slow down downloads while someone is streaming', type: 'checkbox', hint: 'Automatically engages alt-speed / bandwidth cap on qBittorrent, SABnzbd, NZBGet, and Transmission while playback is active.' },
      { name: 'throttleRemoteOnly', label: 'Only throttle for remote streams (leave LAN playback at full speed)', type: 'checkbox' },
      { name: 'throttleLimitKbps', label: 'Throttled speed cap', type: 'number', unit: 'KB/s', zero: 'Alt-Speed / 25%', hint: 'Leave at 0 to toggle your client’s built-in Alt-Speed limit (or 25% on SABnzbd).' },
    ],
  },
  indexing: {
    title: 'Release searching',
    lede: 'Limits that apply to every indexer.',
    fields: [
      { group: 'Feeds & scheduling', name: 'rssIntervalMinutes', label: 'Check indexers for new releases every', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Searches still run when you add a title.' },
      { name: 'backgroundSearchesPerRun', label: 'Titles to search in the background every 6 hours', type: 'number', zero: 'Off', hint: 'Missing titles first, then upgrades, longest-unsearched first. Keep it low so indexers don’t limit you.' },
      { name: 'movieAvailability', label: 'Start looking for a movie once it’s', type: 'select', options: [['released', 'Out on disc or streaming'], ['inCinemas', 'In cinemas (expect camcorder copies at first)'], ['announced', 'Announced (searches before anything exists)']] },
      { name: 'availabilityDaysEarly', label: 'Start looking this early', type: 'number', unit: 'days before', zero: '0', hint: 'Good copies often appear a little before the official date.' },
      { group: 'Usenet & size limits', name: 'minimumAgeMinutes', label: 'Usenet: wait until a post is this old', type: 'number', unit: 'minutes', zero: 'No wait', hint: 'Gives new posts time to reach every server.' },
      { name: 'retentionDays', label: 'Usenet: your provider keeps posts for', type: 'number', unit: 'days', zero: 'No limit', hint: 'Older posts are skipped.' },
      { name: 'maximumSizeMb', label: 'Skip releases larger than', type: 'size', zero: 'No limit' },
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
  const hasAnyCustom = data.tmdb || data.tvdb || data.omdb || data.opensubtitles;
  return (
    <Panel title="Metadata keys" lede="Muse 360 comes with its own TMDB and TheTVDB keys. Add your own below to override them or unlock OMDb scores and OpenSubtitles SRT search.">
      <div className="keys-strip">
        <div className="key-card"><span>TMDB</span><StatusPill tone={data.tmdb ? 'ok' : 'info'}>{data.tmdb ? 'Custom' : 'Built-in'}</StatusPill></div>
        <div className="key-card"><span>TheTVDB</span><StatusPill tone={data.tvdb ? 'ok' : 'info'}>{data.tvdb ? 'Custom' : 'Built-in'}</StatusPill></div>
        <div className="key-card"><span>OMDb</span><StatusPill tone={data.omdb ? 'ok' : 'muted'}>{data.omdb ? 'Active' : 'Optional'}</StatusPill></div>
        <div className="key-card"><span>OpenSubtitles</span><StatusPill tone={data.opensubtitles ? 'ok' : 'muted'}>{data.opensubtitles ? 'Active' : 'Optional'}</StatusPill></div>
      </div>
      <Form fields={[
        { name: 'tmdb', label: 'TMDB key', type: 'password', placeholder: key(data.tmdb), hint: 'themoviedb.org → Settings → API.' },
        { name: 'tvdb', label: 'TheTVDB key', type: 'password', placeholder: key(data.tvdb), hint: 'thetvdb.com → Dashboard → API keys.' },
        { name: 'omdb', label: 'OMDb key (optional)', type: 'password', placeholder: key(data.omdb), hint: 'Adds IMDb, Rotten Tomatoes and Metacritic scores to title pages. Free at omdbapi.com → API key.' },
        { name: 'opensubtitles', label: 'OpenSubtitles key (optional)', type: 'password', placeholder: key(data.opensubtitles), hint: 'Enables searching and downloading clean SRT subtitles automatically and from each title’s Plex tab.' },
      ]} onSubmit={async (v) => save(Object.fromEntries(Object.entries(v).filter(([, x]) => x)))} />
      {hasAnyCustom && (
        <div className="panel-sub">
          <div className="toolbar">
            {(data.tmdb || data.tvdb) && <button className="pill pill-glass pill-sm" onClick={() => save({ tmdb: null, tvdb: null })}>Reset to Muse 360’s TMDB/TVDB keys</button>}
            {data.omdb && <button className="pill pill-glass pill-sm pill-danger" onClick={() => save({ omdb: null })}>Remove OMDb key</button>}
            {data.opensubtitles && <button className="pill pill-glass pill-sm pill-danger" onClick={() => save({ opensubtitles: null })}>Remove OpenSubtitles key</button>}
          </div>
        </div>
      )}
    </Panel>
  );
}

// ---------- Naming and files ----------
const NAMING: Field[] = [
  { name: 'movieFolder', label: 'Movie folder' },
  { name: 'movieFile', label: 'Movie file' },
  { name: 'seriesFolder', label: 'Show folder' },
  { name: 'seasonFolder', label: 'Season folder' },
  { name: 'episodeFile', label: 'Episode file' },
  { name: 'artistFolder', label: 'Artist folder' },
  { name: 'albumFolder', label: 'Album folder' },
  { name: 'trackFile', label: 'Track file' },
];
function Files() {
  return (
    <>
      <NamingStudio />
      <MediaOptimizerPanel />
      <SubtitlesPanel />
      <ConfigPanel section="media" />
      <MusicPostProcessPanel />
      <AutomationHooksPanel />
    </>
  );
}

const SUB_LANGS: [string, string][] = [['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['ja', 'Japanese'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ko', 'Korean']];
type SubPolicyRes = { enabled: boolean; languages: string[]; fix4kBurnIn: boolean; hearingImpaired: boolean; autoClean?: boolean; configured: boolean; source?: 'aggregator' | 'direct' | 'none'; providers?: { name: string; available: boolean }[] };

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
    <Panel
      title="Automatic subtitles"
      lede="Fetch clean SRT sidecar subtitles through the Muse Aggregator (multi-provider, zero local keys required) or your own OpenSubtitles key after imports and on a 6-hour schedule."
      badge={<StatusPill tone={data.configured ? (data.enabled ? 'ok' : 'muted') : 'warn'}>{data.source === 'aggregator' ? (data.enabled ? 'Aggregator · Active' : 'Aggregator · Ready') : data.configured ? (data.enabled ? 'Active' : 'Off') : 'Key needed'}</StatusPill>}
      actions={
        <button type="button" className="pill pill-glass" disabled={syncing || !data.configured} onClick={() => void runNow()}>
          {syncing ? 'Scanning library…' : 'Scan for missing subtitles now'}
        </button>
      }
    >
      {!data.configured && (
        <div className="callout callout-warn">
          <strong>OpenSubtitles key needed</strong>
          <p className="muted">Add your OpenSubtitles API key in <a href="#/settings?s=keys" className="link-btn">Settings → Metadata keys</a> (or set <code>OPENSUBTITLES_API_KEY</code>) to enable automatic SRT downloads.</p>
        </div>
      )}
      <div className="settings-list">
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Automatically fetch missing SRT subtitles</span>
            <small className="muted">Runs right after each import and checks the library every 6 hours.</small>
          </span>
          <input type="checkbox" checked={data.enabled} disabled={busy} onChange={(e) => void save({ enabled: e.target.checked })} />
        </label>
        <div className="setting-row setting-row-block">
          <div className="setting-row-main">
            <span className="setting-row-title">Preferred languages</span>
            <small className="muted">Pick one or more languages to download as sidecar <code>.srt</code> files.</small>
          </div>
          <div className="chips" role="group" aria-label="Preferred subtitle languages">
            {SUB_LANGS.map(([code, label]) => (
              <button key={code} type="button" aria-pressed={data.languages.includes(code)} disabled={busy} onClick={() => toggleLang(code)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Replace 4K PGS/ASS burn-in traps with clean SRT sidecars</span>
            <small className="muted">Prevents image subtitles from forcing expensive 4K HDR video transcodes.</small>
          </span>
          <input type="checkbox" checked={data.fix4kBurnIn} disabled={busy} onChange={(e) => void save({ fix4kBurnIn: e.target.checked })} />
        </label>
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Automatically strip HI cues &amp; ad watermarks on download</span>
            <small className="muted">Cleans bracketed sound tags like [music playing] and uploader ads from downloaded SRTs.</small>
          </span>
          <input type="checkbox" checked={Boolean(data.autoClean)} disabled={busy} onChange={(e) => void save({ autoClean: e.target.checked })} />
        </label>
        <label className="setting-row is-switch switch">
          <span className="setting-row-main">
            <span className="setting-row-title">Prefer SDH (hearing impaired) subtitles</span>
            <small className="muted">Include speaker labels and sound descriptions when available.</small>
          </span>
          <input type="checkbox" checked={data.hearingImpaired} disabled={busy} onChange={(e) => void save({ hearingImpaired: e.target.checked })} />
        </label>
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
    ...extra('indexers', 'Prowlarr', 'Jackett', 'Torznab and Newznab', 'Minimum seeders'),
    ...extra('integrations', 'External app bridge (*arr v3)', 'nzb360, LunaSea, Homarr, autobrr', 'Release push', 'Home Assistant & MQTT', 'Amazon Alexa skill'),
    ...extra('clients', 'qBittorrent, Transmission, Deluge, rTorrent', 'SABnzbd, NZBGet', 'Remote path mappings (Docker)'),
    ...extra('people', 'Invites', 'Plex libraries shared with each person', 'Roles and limits', 'Rating limit and request quota', 'Request routing rules', 'Season-pack upgrades'),
    ...extra('signin', 'Single sign-on (OpenID Connect)', 'Muse 360’s address'),
    ...extra('notifications', 'Discord, ntfy, Telegram, Pushover', 'Email, webhook, Apprise', 'Browser notifications'),
    ...extra('cleanup', 'Restore from a backup', 'Daily backups', 'Remove watched titles', 'Storage reclaim autopilot', '4K to 1080p downgrade'),
    ...extra('import', 'Sonarr', 'Radarr', 'Lidarr', 'Seerr and Overseerr', 'Tautulli'),
    ...extra('account', 'Password', 'API key', 'Trakt', 'ListenBrainz', 'Watchlist sync', 'Colour-blind friendly colours', 'Sign out', 'Link Plex account', 'Plex Home profiles', 'Switch profile'),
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

const ESSENTIAL_EVENTS = ['imported', 'failed', 'request.created', 'request.available', 'health'];

type PlaybackPolicyCfg = {
  concurrentLimit: number; enforceConcurrent: boolean; autoStopPausedMinutes: number; pausedMessage: string;
  guard4kTranscode: 'off' | 'alert' | 'grab1080p' | 'stop'; transcode4kMessage: string; exemptUserIds: string[]; dryRun: boolean;
};

function PlaybackPolicies() {
  const { data, reload } = useApi<PlaybackPolicyCfg>('/settings/playback');
  const { data: users } = useApi<{ id: string; username: string }[]>('/users');
  const [exemptBusy, setExemptBusy] = useState(false);
  if (!data) return null;
  const { exemptUserIds: _exemptUserIds, ...policyFields } = data;
  const toggleExempt = async (uid: string) => {
    if (exemptBusy) return;
    setExemptBusy(true);
    try {
      const next = data.exemptUserIds.includes(uid) ? data.exemptUserIds.filter((x) => x !== uid) : [...data.exemptUserIds, uid];
      await api('/settings/playback', { method: 'PUT', json: { exemptUserIds: next } });
      await reload();
      toast('Updated exempt users.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setExemptBusy(false);
    }
  };
  return (
    <Panel
      title="Automated stream policies"
      lede="Automatically handle long-paused streams, 4K transcodes, or concurrent stream limits on Plex. Leave Dry run on to preview actions in Activity before stopping streams."
      badge={data.dryRun ? <StatusPill tone="warn">Dry run</StatusPill> : <StatusPill tone="ok">Enforcing</StatusPill>}
    >
      <Form
        key={JSON.stringify(policyFields)}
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
          { group: 'Safety', name: 'dryRun', label: 'Dry run (log & alert only — don’t actually stop streams)', type: 'checkbox', hint: 'Recommended while tuning thresholds.' },
          { group: 'Paused streams', name: 'autoStopPausedMinutes', label: 'Auto-stop streams paused longer than', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Frees up transcode slots and server RAM.' },
          { name: 'pausedMessage', label: 'Paused-stream message shown on Plex' },
          {
            group: '4K transcode guard',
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
          { group: 'Concurrent streams', name: 'concurrentLimit', label: 'Concurrent streams per person limit', type: 'number', unit: 'streams', zero: 'Off' },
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
        <div className="panel-sub">
          <div className="setting-row-main">
            <h3 className="sub-label">VIP / exempt from auto-stop</h3>
            <small className="muted">Selected people are never automatically stopped by stream policies.</small>
          </div>
          <div className="chips" role="group" aria-label="Exempt users">
            {users.map((u) => (
              <button key={u.id} type="button" disabled={exemptBusy} aria-pressed={data.exemptUserIds.includes(u.id)} onClick={() => void toggleExempt(u.id)}>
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
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, reload } = useApi<{ id: string; name: string; kind: string; eventTypes: string[] }[]>('/notifications');
  const [kind, setKind] = useState<string>();
  const [events, setEvents] = useState<string[]>(ESSENTIAL_EVENTS);
  const allEventKeys = Object.keys(EVENT_LABEL);
  const toConfig = (v: Record<string, string>) => ({ type: kind, ...clean(v), ...(v.port ? { port: Number(v.port) } : {}), ...(kind === 'email' ? { to: v.to!.split(',').map((s) => s.trim()) } : {}) });
  return (
    <>
    <Panel title="Notifications" lede={admin ? 'Tell people when something is ready on Plex, transcoding, failed or needs a decision. Muse 360 sends a test message before saving.' : 'Turn on browser notifications for your requests and ready titles.'}>
      {data && data.length > 0 ? (
        <ul className="rows">
          {data.map((c) => (
            <li key={c.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  {c.name}
                  <StatusPill tone="info">{CHANNELS[c.kind]?.label ?? c.kind}</StatusPill>
                </span>
                <small className="muted">{c.eventTypes.map((e) => EVENT_LABEL[e] ?? e).join(', ')}</small>
              </div>
              {admin && (
                <div className="row-actions">
                  <button className="pill pill-glass pill-danger" onClick={() => del(`/notifications/${c.id}`, c.name, reload)}>Remove</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : data && admin ? (
        <div className="settings-empty">
          <p>No notification channels configured yet. Turn on browser push alerts or add Discord, ntfy, Telegram, Pushover, Email, Webhook, or Apprise below.</p>
        </div>
      ) : null}

      <div className="settings-list">
        <div className="setting-row">
          <div className="setting-row-main">
            <span className="setting-row-title">Browser notifications</span>
            <small className="muted">Receive native desktop or mobile notifications on this device.</small>
          </div>
          <BrowserPush onDone={reload} />
        </div>
      </div>

      {admin && (
      <div className="panel-sub">
        <h3 className="sub-label">Add a notification channel</h3>
        <div className="chips" role="group" aria-label="Add a channel">
          {Object.entries(CHANNELS).map(([id, c]) => <button key={id} aria-pressed={kind === id} onClick={() => setKind(kind === id ? undefined : id)}>{c.label}</button>)}
        </div>
        {kind && (
          <div className="settings-subcard">
            <div className="subcard-head">
              <strong>Add {CHANNELS[kind]!.label}</strong>
            </div>
            <div className="settings-stack">
              <div className="checks-head">
                <span className="sub-label">Send a message when ({events.length} selected)</span>
                <div className="checks-quick">
                  <button type="button" onClick={() => setEvents(allEventKeys)}>All</button>
                  <button type="button" onClick={() => setEvents(ESSENTIAL_EVENTS)}>Essential</button>
                  <button type="button" onClick={() => setEvents([])}>None</button>
                </div>
              </div>
              <fieldset className="checks-grid">
                <legend className="sr-only">Send a message when</legend>
                {Object.entries(EVENT_LABEL).map(([e, l]) => (
                  <label key={e} className="switch small"><input type="checkbox" checked={events.includes(e)} onChange={(x) => setEvents(x.target.checked ? [...events, e] : events.filter((y) => y !== e))} /> <span>{l}</span></label>
                ))}
              </fieldset>
            </div>
            <Form key={kind} submit="Send test and save" onCancel={() => setKind(undefined)} initial={{ name: CHANNELS[kind]!.label }} fields={[{ name: 'name', label: 'Name', required: true }, ...CHANNELS[kind]!.fields]}
              onSubmit={async ({ name, ...v }) => { await api('/notifications', { json: { name, config: toConfig(v), eventTypes: events } }); toast('Test sent and saved.'); setKind(undefined); reload(); }} />
          </div>
        )}
      </div>
      )}
    </Panel>
    {admin && <NewsletterStudioPanel />}
    {admin && <PlaybackPolicies />}
    </>
  );
}

/** Web push for this browser: service worker + VAPID key from the server. */
export function BrowserPush({ onDone }: { onDone?: () => void }) {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window;
  const [state, setState] = useState<'idle' | 'busy' | 'on'>('idle');
  if (!supported) return <StatusPill tone="muted">Unavailable in this browser</StatusPill>;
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
  return state === 'on' ? <StatusPill tone="ok">Enabled on this browser</StatusPill>
    : <button className="pill pill-glass pill-sm" disabled={state === 'busy'} onClick={turnOn}>{state === 'busy' ? 'Enabling…' : 'Turn on notifications in this browser'}</button>;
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
    <Panel
      title="People"
      lede="Everyone who can use Muse 360. Link each person to their Plex, Jellyfin or Emby account so their watch history and sign-in follow them."
      actions={
        <>
          {accounts?.plex && <button className="pill pill-glass" onClick={() => importFrom('/users/import-plex', 'Plex')}>Add everyone from Plex</button>}
          {accounts?.jellyfin && <button className="pill pill-glass" onClick={() => importFrom('/users/import-jellyfin', jfName)}>Add everyone from {jfName}</button>}
          <button className="pill pill-white" onClick={() => setAdding((a) => !a)}>Add a person</button>
        </>
      }
    >
      {adding && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Add a person</strong>
          </div>
          <Form submit="Add person" onCancel={() => setAdding(false)} fields={[{ name: 'username', label: 'Username', required: true }, { name: 'email', label: 'Email' }, { name: 'password', label: 'Password', type: 'password', hint: 'At least 8 characters. Leave empty if they’ll sign in with Plex, Jellyfin or Emby.' }]}
            onSubmit={async (v) => { await api('/users', { json: clean(v) }); setAdding(false); reload(); }} />
        </div>
      )}
      {data && data.length > 0 ? (
        <ul className="members">
          {data.map((u) => <Person key={u.id} u={u} you={u.id === me?.id} open={open === u.id} toggle={() => setOpen(open === u.id ? undefined : u.id)} people={data} accounts={accounts} jfName={jfName} patch={(b) => patch(u, b)} reload={() => { reload(); reloadSharing(); }}
            sharing={sharing?.available ? sharing : undefined} />)}
        </ul>
      ) : data ? (
        <div className="settings-empty">
          <p>No user accounts yet. Add a person or import everyone from Plex or Jellyfin.</p>
        </div>
      ) : null}
      <PlexLifecycle onChange={() => { reload(); reloadSharing(); }} />
    </Panel>
    <Invites sharing={sharing?.available ? sharing : undefined} onDone={reloadSharing} />
    <RequestRulesPanel people={data ?? []} />
    <RequestRulesAndSeasonPackPanel />
    <HouseholdVotingPanel />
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
  const { data: roots } = useApi<{ id: string; path: string; kind: string }[]>('/root-folders');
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
    <Panel
      title="Request routing rules"
      lede="Automatically route incoming requests to a Quality Target, root folder, or approval mode based on media type, genre, language, or 4K flag."
      actions={
        !adding && <button type="button" className="pill pill-glass" onClick={() => setAdding(true)}>Add a routing rule</button>
      }
    >
      {adding && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>New routing rule</strong>
          </div>
          <label className="stacked-field">
            Rule name
            <input aria-label="Rule name" placeholder="e.g. Anime → 1080p Anime folder" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="field-grid">
            <label className="stacked-field">Media type
              <select value={mediaType} onChange={(e) => setMediaType(e.target.value)}>
                <option value="">Any media type</option>
                <option value="movie">Movies</option>
                <option value="tv">TV shows</option>
                <option value="music">Music</option>
              </select>
            </label>
            <label className="stacked-field">Resolution flag
              <select value={is4k} onChange={(e) => setIs4k(e.target.value)}>
                <option value="">Any</option>
                <option value="true">4K requests only</option>
                <option value="false">Standard (non-4K) only</option>
              </select>
            </label>
            <label className="stacked-field">Genres (comma separated)
              <input placeholder="Animation, Documentary" value={genres} onChange={(e) => setGenres(e.target.value)} />
            </label>
            <label className="stacked-field">Original languages (ISO code)
              <input placeholder="ja, ko" value={languages} onChange={(e) => setLanguages(e.target.value)} />
            </label>
            <label className="stacked-field">Quality target
              <select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                <option value="">Default quality target</option>
                {targets?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
            <label className="stacked-field">Root folder
              <select value={rootFolderId} onChange={(e) => setRootFolderId(e.target.value)}>
                <option value="">Default root folder</option>
                {roots?.map((r) => <option key={r.id} value={r.id}>{r.path} ({r.kind})</option>)}
              </select>
            </label>
            <label className="stacked-field">Approval override
              <select value={autoApprove} onChange={(e) => setAutoApprove(e.target.value)}>
                <option value="">Use person’s role</option>
                <option value="true">Auto-approve</option>
                <option value="false">Always require approval</option>
              </select>
            </label>
          </div>
          <div className="form-actions">
            <button type="button" className="pill pill-white" disabled={busy || !name.trim()} onClick={() => void create()}>{busy ? 'Saving…' : 'Save rule'}</button>
            <button type="button" className="pill pill-glass" disabled={busy} onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </div>
      )}
      {rules && rules.length > 0 ? (
        <ul className="rows">
          {rules.map((r) => (
            <li key={r.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  {r.name}
                  {!r.enabled && <StatusPill tone="muted">Paused</StatusPill>}
                </span>
                <small className="muted">{summary(r)}</small>
              </div>
              <div className="row-actions">
                <button type="button" className="pill pill-glass" onClick={() => void toggle(r)}>{r.enabled ? 'Pause' : 'Enable'}</button>
                <button type="button" className="pill pill-glass pill-danger" onClick={() => del(`/request-rules/${r.id}`, r.name, reload)}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="settings-empty">
          <p>No routing rules yet. All approved requests use your default quality target and root folder.</p>
        </div>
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
          <span className="row-title">{u.username}{you && <StatusPill tone="info">You</StatusPill>}</span>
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

      {!you && <section className="member-section"><div className="toolbar"><button className="pill pill-glass pill-danger" onClick={remove}>Remove {u.username}</button></div></section>}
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
    <Panel
      title="Invites"
      lede="Send one-time invite links to friends or family — optionally pre-sharing Plex libraries and setting a guest trial expiration."
      actions={
        !making && <button className="pill pill-glass" onClick={() => { setLink(undefined); setMaking(true); }}>Invite someone</button>
      }
    >
      {link && (
        <div className="callout callout-ok">
          <strong>Invite link ready</strong>
          <p className="muted">Send this link to the person you’re inviting. It works once and is shown only now.</p>
          <CopyBox value={link} label="invite link" />
        </div>
      )}
      {making && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Create an invite</strong>
          </div>
          <Form submit="Make invite link" onCancel={() => setMaking(false)} fields={[
            { name: 'note', label: 'Who it’s for', placeholder: 'Mum' },
            { name: 'email', label: 'Email', hint: sharing ? 'Optional, unless you share Plex libraries below: Plex sends its invite there.' : 'Optional. Saved on their account.' },
            { name: 'days', label: 'Link works for', type: 'select', options: [['7', '7 days'], ['1', '1 day'], ['30', '30 days']] },
            { name: 'accessDays', label: 'Plex access expires after (optional guest trial)', type: 'number', unit: 'days', zero: 'Never', hint: 'Automatically unshares Plex when the trial ends.' },
            { name: 'send', label: 'Email the link to them', type: 'checkbox', hint: 'Uses the email channel under Notifications.' },
            ...(sharing?.libraries.map((l, i) => ({ name: `plex:${l.key}`, label: `Share ${l.title} on Plex`, type: 'checkbox' as const, ...(i === 0 ? { group: `Share libraries on ${sharing.server}`, hint: `${sharing.server} is shared with them now; Plex emails them to accept.` } : {}) })) ?? []),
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
        </div>
      )}
      {open.length > 0 ? (
        <ul className="rows">
          {open.map((i) => (
            <li key={i.id} className="row">
              <div className="row-main">
                <span className="row-title">{i.note || i.email || 'Invite link'}</span>
                <small className="muted">{[i.email, i.accessDays ? `${i.accessDays}-day Plex access` : null, `Expires ${new Date(i.expiresAt).toLocaleDateString()}`].filter(Boolean).join(' · ')}</small>
              </div>
              <div className="row-actions">
                <button className="pill pill-glass pill-danger" onClick={() => del(`/invites/${i.id}`, 'this invite', reload)}>Cancel</button>
              </div>
            </li>
          ))}
        </ul>
      ) : !making && !link ? (
        <div className="settings-empty">
          <p>No active invite links right now.</p>
        </div>
      ) : null}
    </Panel>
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
    try {
      const next = new Date(Math.max(Date.now(), Date.parse(cur)) + 30 * 86_400_000).toISOString();
      await api(`/users/${userId}/plex-expiry`, { method: 'PUT', json: { expiresAt: next } });
      toast('Extended Plex access by 30 days.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const clearExpiry = async (userId: string) => {
    try {
      await api(`/users/${userId}/plex-expiry`, { method: 'PUT', json: { expiresAt: null } });
      toast('Removed access expiration.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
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
    <>
      {data.expiring.length > 0 && (
        <div className="panel-sub">
          <h3 className="sub-label">Expiring Plex shares</h3>
          <ul className="rows">
            {data.expiring.map((e) => (
              <li key={e.userId} className="row">
                <Face name={e.username} avatar={e.avatar} size={32} />
                <div className="row-main">
                  <span className="row-title">{e.username}</span>
                  <small className="muted">Expires {new Date(e.expiresAt).toLocaleDateString()}{e.note ? ` · ${e.note}` : ''}</small>
                </div>
                <div className="row-actions">
                  <button className="pill pill-glass" onClick={() => void extend(e.userId, e.expiresAt)}>+30 days</button>
                  <button className="pill pill-glass" onClick={() => void clearExpiry(e.userId)}>Make permanent</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.inactive.length > 0 && (
        <div className="panel-sub">
          <h3 className="sub-label">Inactive Plex users ({data.inactiveDays}+ days)</h3>
          <ul className="rows">
            {data.inactive.map((u) => (
              <li key={u.userId} className="row">
                <Face name={u.username} avatar={u.avatar} size={32} />
                <div className="row-main">
                  <span className="row-title">{u.username}</span>
                  <small className="muted">{u.lastWatchedAt ? `Last watched ${new Date(u.lastWatchedAt).toLocaleDateString()}` : 'Never watched on Plex'}</small>
                </div>
                <div className="row-actions">
                  <button className="pill pill-glass pill-danger" onClick={() => void unshare(u.userId, u.username)}>Unshare on Plex</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

// ---------- Sign-in ----------
function SignInSettings() {
  const { data, reload } = useApi<{ publicUrl: string; oidc: { issuer: string; clientId: string; clientSecret?: { set: boolean }; buttonLabel?: string; autoCreate?: boolean } | null }>('/settings/auth');
  if (!data) return null;
  return (
    <Panel
      title="Sign-in"
      lede="Local accounts and Plex always work. Add single sign-on (Authentik, Authelia, Keycloak, Google…) with OpenID Connect."
      badge={data.oidc?.issuer ? <StatusPill tone="ok">SSO enabled</StatusPill> : <StatusPill tone="muted">Local &amp; Plex</StatusPill>}
    >
      <Form initial={{ publicUrl: data.publicUrl, issuer: data.oidc?.issuer ?? '', clientId: data.oidc?.clientId ?? '', autoCreate: data.oidc?.autoCreate ? 'true' : '' }} fields={[
        { group: 'Site address', name: 'publicUrl', label: 'Muse 360’s address', type: 'url', placeholder: 'https://muse.example.com', hint: 'Used for sign-in redirects and links in notifications.' },
        { group: 'OpenID Connect (SSO)', name: 'issuer', label: 'OpenID issuer', type: 'url', placeholder: 'https://auth.example.com/application/o/muse/' },
        { name: 'clientId', label: 'Client ID' },
        { name: 'clientSecret', label: 'Client secret', type: 'password', placeholder: data.oidc?.clientSecret?.set ? 'Saved (leave empty to keep)' : '' },
        { name: 'autoCreate', label: 'Create an account the first time someone signs in', type: 'checkbox' },
      ]} onSubmit={async (v) => {
        await api('/settings/auth', { method: 'PUT', json: { publicUrl: v.publicUrl, oidc: v.issuer ? { issuer: v.issuer, clientId: v.clientId, clientSecret: v.clientSecret || undefined, autoCreate: v.autoCreate === 'true' } : null } });
        toast('Saved.');
        reload();
      }} />
      {data.publicUrl && (
        <div className="callout">
          <strong>Redirect URL for your identity provider</strong>
          <CopyBox value={`${data.publicUrl.replace(/\/+$/, '')}/api/auth/oidc/callback`} label="redirect URL" />
        </div>
      )}
    </Panel>
  );
}

// ---------- Clean-up and backup ----------
type RetentionCfg = { keepDaysAfterWatched: number; graceDays: number; collectionName: string; pinToHome: boolean; rescueOnPlay: boolean; autoRecycle: boolean; excludeTags?: string[] };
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
      <Panel
        title="Clean-up & Leaving Soon"
        lede="Queue watched titles into a Plex Collection for a grace period before recycling. Watching a title or clicking Keep rescues it automatically."
        badge={c.keepDaysAfterWatched > 0 ? <StatusPill tone="ok">Active</StatusPill> : <StatusPill tone="muted">Off</StatusPill>}
        actions={
          <button className="pill pill-brand" disabled={syncing} onClick={() => void syncNow()}>{syncing ? 'Syncing…' : `Sync “${c.collectionName}” on Plex now`}</button>
        }
      >
        {reclaimBytes > 0 && (
          <div className="retention-banner">
            <span><strong>{queued.length} {queued.length === 1 ? 'title' : 'titles'}</strong> queued in <strong>{c.collectionName}</strong> — <strong>{bytes(reclaimBytes)}</strong> ready to reclaim.</span>
          </div>
        )}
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
            excludeTags: (c.excludeTags ?? ['keep-forever']).join(', '),
          }}
          fields={[
            { group: 'Schedule & grace period', name: 'keepDaysAfterWatched', label: 'Queue for removal once everyone has watched, after', type: 'number', unit: 'days', zero: 'Off', hint: 'Leave empty to turn clean-up off. Requested titles are kept until the requester watches them.' },
            { name: 'graceDays', label: 'Grace period in Plex Collection', type: 'number', unit: 'days', zero: 'Skip', hint: 'Titles sit in the Plex collection this long before being recycled (0 skips the collection).' },
            { group: 'Plex collection & behavior', name: 'collectionName', label: 'Plex collection name', placeholder: 'Leaving Soon' },
            { name: 'excludeTags', label: 'Never queue titles with these tags', placeholder: 'keep-forever, kids', hint: 'Comma-separated library tags exempt from Leaving Soon and auto-recycling.' },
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
                excludeTags: (v.excludeTags ?? '').split(',').map((t) => t.trim().toLowerCase().replace(/^#/, '')).filter(Boolean),
                pinToHome: v.pinToHome === 'true',
                rescueOnPlay: v.rescueOnPlay === 'true',
                autoRecycle: v.autoRecycle === 'true',
              },
            });
            toast('Saved clean-up rules.');
            reload();
          }}
        />
        {queued.length > 0 && (
          <div className="panel-sub">
            <h3 className="sub-label">Currently in {c.collectionName} ({queued.length})</h3>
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
                    <button className="pill pill-glass pill-danger" onClick={() => confirm(`Move ${it.title} to the recycle folder now?`) && void act(`/retention/${it.workId}/recycle`, `Moved ${it.title} to .recycle.`)}>Recycle now</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {kept.length > 0 && (
          <div className="panel-sub">
            <h3 className="sub-label">Kept out of clean-up ({kept.length})</h3>
            <ul className="rows">
              {kept.map((it) => (
                <li key={it.workId} className="row">
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: it.workId }} className="row-title">{it.title}{it.year ? ` (${it.year})` : ''}</Link>
                    <small className="muted">{bytes(it.bytes)} · Protected from {c.collectionName}</small>
                  </div>
                  <div className="row-actions">
                    <button className="pill pill-glass" onClick={() => void act(`/retention/${it.workId}/unkeep`, `${it.title} can enter clean-up again.`)}>Allow clean-up</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Panel>
      <StorageIntelPanel />
      <StorageAutopilotAndAlertsPanel />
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
      const r = (await res.json().catch(() => ({}))) as { error?: string; safetyBackup?: string };
      if (!res.ok) throw new Error(r.error || `Restore failed (${res.status})`);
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
    <Panel
      title="Backup"
      lede="Everything Muse 360 knows (library, history, settings and people) in one file. Your media files aren’t included."
      actions={
        <>
          <a className="pill pill-white" href="api/backup" download>Download backup</a>
          <label className="pill pill-glass file-pick">
            {busy ? 'Restoring…' : 'Restore from a file'}
            <input type="file" accept=".dump" disabled={busy} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void restore(file); }} />
          </label>
        </>
      }
    >
      <Form initial={{ dir: data.dir, keep: String(data.keep) }} fields={[
        { group: 'Scheduled daily backups', name: 'dir', label: 'Back up every day to this folder', placeholder: '/backups/muse', mono: true, hint: 'Leave empty to turn daily backups off.' },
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
    <label className="setting-row is-switch switch">
      <span className="setting-row-main">
        <span className="setting-row-title">Ask for what I add to my watchlist</span>
        <small className="muted">Each title is asked for once, with your usual approval and limits.{data.plex ? ' Your watchlist is kept in step with your Plex watchlist, both ways.' : ' Sign in with Plex once to keep it in step with your Plex watchlist.'}</small>
      </span>
      <input type="checkbox" checked={data.enabled} disabled={!data.available} onChange={(e) => toggle(e.target.checked)} />
    </label>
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
    <div className="panel-sub">
      <div className="setting-row-main">
        <h3 className="sub-label">Plex Home profiles</h3>
        <small className="muted">Switch this browser to someone else in your Plex Home: their watchlist, history and Continue watching, with the limits set for them on Plex.</small>
      </div>
      <div className="home-profiles" role="group" aria-label="Plex Home profiles">
        {data.map((p) => (
          <button key={p.id} type="button" className="home-profile" aria-pressed={p.current} disabled={p.current || busy}
            onClick={() => (p.pin ? (setAsking(p), setPin('')) : void go(p))}>
            <Face name={p.name} avatar={p.thumb} size={44} />
            <span>{p.name}</span>
            {p.ratingCap && <small className="muted">Up to {p.ratingCap}</small>}
          </button>
        ))}
      </div>
      {asking && (
        <form className="settings-subcard" onSubmit={(e) => { e.preventDefault(); void go(asking, pin); }}>
          <div className="inline-form">
            <label className="stacked-field grow">{asking.name}’s 4-digit PIN
              <input type="password" inputMode="numeric" pattern="\d{4}" maxLength={4} autoComplete="off" autoFocus required value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
            </label>
            <button className="pill pill-white" disabled={busy || pin.length !== 4}>Switch</button>
            <button type="button" className="pill pill-glass" onClick={() => setAsking(undefined)}>Cancel</button>
          </div>
        </form>
      )}
    </div>
  );
}
type TraktAuthPending =
  | { mode: 'pkce'; authUrl: string; interval: number }
  | { mode: 'device'; userCode: string; verificationUrl: string; interval: number };

/** Trakt for this person: OAuth 2.0 + PKCE sign-in via the aggregator callback relay (with device-code fallback). */
function TraktConnect() {
  const { data, reload, setData } = useApi<{ available: boolean; connected: boolean; username: string | null; expired: boolean; history: boolean }>('/me/trakt');
  const [asking, setAsking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [pending, setPending] = useState<TraktAuthPending>();
  const popupRef = useRef<Window | null>(null);
  const closePopup = useCallback(() => {
    try { popupRef.current?.close(); } catch { /* cross-origin or already closed */ }
    popupRef.current = null;
  }, []);
  useEffect(() => {
    if (!pending) return;
    let active = true;
    let inFlight = false;
    const poll = () => {
      if (!active || inFlight) return;
      inFlight = true;
      void api<{ state: string; username?: string }>('/me/trakt/auth/poll', { method: 'POST' }).then((r) => {
        if (!active) return;
        if (r.state === 'pending' || r.state === 'slow_down') return;
        closePopup();
        setPending(undefined);
        if (r.state === 'connected') {
          toast(`Trakt connected as ${r.username}`);
          reload();
        } else if (r.state === 'denied') {
          toast('Trakt sign-in was turned down');
        } else if (r.state === 'expired') {
          toast('Trakt sign-in expired: try again');
        } else {
          toast('Trakt sign-in failed: try again');
        }
      }, (e: Error) => {
        if (!active) return;
        closePopup();
        setPending(undefined);
        toast(e.message);
      }).finally(() => { inFlight = false; });
    };
    const ms = Math.max(pending.interval, pending.mode === 'pkce' ? 2 : 5) * 1000;
    const t = setInterval(poll, ms);
    const onFocus = () => { if (pending.mode === 'pkce') poll(); };
    const onVis = () => { if (pending.mode === 'pkce' && document.visibilityState === 'visible') poll(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      clearInterval(t);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [pending, reload, closePopup]);
  useEffect(() => () => closePopup(), [closePopup]);
  if (!data?.available) return null;
  const setHistory = (enabled: boolean, past = false) => api<{ history: boolean }>('/me/trakt/history', { method: 'PUT', json: { enabled, past } })
    .then((r) => { setAsking(false); setData({ ...data, history: r.history }); if (r.history) toast(past ? 'Sending everything you’ve watched to Trakt' : 'What you watch from now on goes to Trakt'); }, (e: Error) => toast(e.message));
  const start = async () => {
    if (starting) return;
    setStarting(true);
    try {
      const r = await api<TraktAuthPending>('/me/trakt/auth', { method: 'POST' });
      setPending(r);
      if (r.mode === 'pkce') {
        popupRef.current = window.open(r.authUrl, 'trakt', 'width=600,height=720');
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setStarting(false);
    }
  };
  const cancel = () => {
    closePopup();
    setPending(undefined);
    void api('/me/trakt/auth', { method: 'DELETE' }).catch(() => undefined);
  };
  return (
    <div className="settings-subcard">
      <div className="subcard-head">
        <span className="row-title">
          <strong>Trakt</strong>
          {data.connected && !data.expired ? <StatusPill tone="ok">Connected as {data.username}</StatusPill>
            : data.expired ? <StatusPill tone="warn">Expired</StatusPill>
            : <StatusPill tone="muted">Not connected</StatusPill>}
        </span>
        {data.connected && !data.expired ? (
          <button className="pill pill-glass pill-sm pill-danger" onClick={() => void api('/me/trakt', { method: 'DELETE' }).then(reload, (e: Error) => toast(e.message))}>Disconnect Trakt</button>
        ) : !pending && (
          <button className="pill pill-white pill-sm" disabled={starting} onClick={() => void start()}>{starting ? 'Starting…' : 'Connect Trakt'}</button>
        )}
      </div>
      {data.connected && !data.expired ? (
        <>
          <p className="muted">Your Trakt lists and recommendations show under Lists and on Home, and your watchlist is kept in step with Trakt, both ways.</p>
          <div className="settings-list">
            <label className="setting-row is-switch switch">
              <span className="setting-row-main">
                <span className="setting-row-title">Send what I watch to Trakt</span>
                <small className="muted">Films and episodes you finish on Plex or Jellyfin are added to your Trakt history, each once.</small>
              </span>
              <input type="checkbox" checked={data.history || asking} onChange={(e) => e.target.checked ? setAsking(true) : void setHistory(false)} />
            </label>
          </div>
          {asking && !data.history && (
            <div className="toolbar">
              <button className="pill pill-white pill-sm" onClick={() => void setHistory(true, false)}>From now on</button>
              <button className="pill pill-glass pill-sm" onClick={() => void setHistory(true, true)}>Everything I’ve watched too</button>
              <button className="pill pill-glass pill-sm" onClick={() => setAsking(false)}>Cancel</button>
            </div>
          )}
        </>
      ) : pending?.mode === 'pkce' ? (
        <div className="callout">
          <p>Finish signing in on Trakt in the window that opened. This page connects automatically once you approve.</p>
          <div className="toolbar">
            <a href={pending.authUrl} target="_blank" rel="noreferrer" className="pill pill-white pill-sm">Open Trakt sign-in</a>
            <button type="button" className="pill pill-glass pill-sm" onClick={cancel}>Cancel</button>
          </div>
        </div>
      ) : pending?.mode === 'device' ? (
        <div className="callout">
          <p>Go to <a href={pending.verificationUrl} target="_blank" rel="noreferrer" className="link-btn">{pending.verificationUrl.replace(/^https?:\/\//, '')}</a> and enter this code. This page notices when you’re done.</p>
          <CopyBox value={pending.userCode} label="Trakt code" />
          <div className="toolbar">
            <button type="button" className="pill pill-glass pill-sm" onClick={cancel}>Cancel</button>
          </div>
        </div>
      ) : (
        <p className="muted">{data.expired ? 'Trakt signed you out: connect again to keep your lists and watchlist in step.' : 'Connect Trakt to browse and subscribe to your own lists, see what Trakt recommends, and keep your watchlist in step.'}</p>
      )}
    </div>
  );
}

type MusicPostProcessConfig = { writeTags: boolean; fetchCoverArt: boolean; fetchLyrics: boolean };
const POST_PROCESS_KEYS: (keyof MusicPostProcessConfig)[] = ['writeTags', 'fetchCoverArt', 'fetchLyrics'];

function MusicPostProcessPanel() {
  const { data, setData } = useApi<MusicPostProcessConfig>('/settings/music-postprocess');
  const fieldSeq = useRef<Record<keyof MusicPostProcessConfig, number>>({ writeTags: 0, fetchCoverArt: 0, fetchLyrics: 0 });
  const pending = useRef<Record<keyof MusicPostProcessConfig, number>>({ writeTags: 0, fetchCoverArt: 0, fetchLyrics: 0 });
  const confirmed = useRef<MusicPostProcessConfig | undefined>(undefined);
  if (data && !confirmed.current) confirmed.current = data;
  if (!data) return null;
  const save = async (patch: Partial<MusicPostProcessConfig>) => {
    const keys = Object.keys(patch) as (keyof MusicPostProcessConfig)[];
    const seqs = {} as Partial<Record<keyof MusicPostProcessConfig, number>>;
    const prev: Partial<MusicPostProcessConfig> = {};
    for (const k of keys) {
      fieldSeq.current[k] += 1;
      pending.current[k] += 1;
      seqs[k] = fieldSeq.current[k];
      prev[k] = data[k];
    }
    setData((cur) => (cur ? { ...cur, ...patch } : cur));
    try {
      const saved = await api<MusicPostProcessConfig>('/settings/music-postprocess', { method: 'PUT', json: patch });
      for (const k of keys) pending.current[k] = Math.max(0, pending.current[k] - 1);
      const reconciled: Partial<MusicPostProcessConfig> = {};
      for (const k of POST_PROCESS_KEYS) {
        if (pending.current[k] === 0 && typeof saved?.[k] === 'boolean') reconciled[k] = saved[k];
      }
      if (Object.keys(reconciled).length) {
        confirmed.current = { ...(confirmed.current ?? saved), ...reconciled };
        setData((cur) => (cur ? { ...cur, ...reconciled } : cur));
      }
      toast('Saved music import settings.');
    } catch (e) {
      for (const k of keys) pending.current[k] = Math.max(0, pending.current[k] - 1);
      const rollback: Partial<MusicPostProcessConfig> = {};
      for (const k of keys) {
        if (seqs[k] === fieldSeq.current[k]) {
          const fallback = confirmed.current?.[k] ?? prev[k];
          if (typeof fallback === 'boolean') rollback[k] = fallback;
        }
      }
      if (Object.keys(rollback).length) {
        setData((cur) => (cur ? { ...cur, ...rollback } : cur));
      }
      toast((e as Error).message);
    }
  };
  return (
    <Panel title="Music import post-processing" lede="Automatically enrich newly imported albums and individual songs with artwork, synced lyrics, and clean MusicBrainz metadata tags.">
      <div className="settings-stack">
        <label className="switch">
          <input type="checkbox" checked={data.fetchCoverArt} onChange={(e) => void save({ fetchCoverArt: e.target.checked })} />
          <span>Save <code>cover.jpg</code> from Cover Art Archive into the album folder</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={data.fetchLyrics} onChange={(e) => void save({ fetchLyrics: e.target.checked })} />
          <span>Download synced <code>.lrc</code> lyrics alongside imported tracks (LRCLIB, keyless)</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={data.writeTags} onChange={(e) => void save({ writeTags: e.target.checked })} />
          <span>Write canonical MusicBrainz metadata tags on import (requires <code>ffmpeg</code>)</span>
        </label>
      </div>
    </Panel>
  );
}

function ListenBrainzConnect() {
  const { data, reload } = useApi<{ connected: boolean; username: string | null; hasToken: boolean; scrobble?: boolean }>('/me/listenbrainz');
  const [username, setUsername] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [scrobbleBusy, setScrobbleBusy] = useState(false);
  if (!data) return null;
  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim()) return;
    setBusy(true);
    try {
      await api('/me/listenbrainz', { method: 'PUT', json: { username: username.trim(), token: token.trim() || null } });
      toast(`Connected ListenBrainz as ${username.trim()}.`);
      setUsername('');
      setToken('');
      reload();
    } catch (err) { toast((err as Error).message); } finally { setBusy(false); }
  };
  const toggleScrobble = async (on: boolean) => {
    try {
      await api('/me/listenbrainz', { method: 'PUT', json: { scrobble: on, ...(token.trim() ? { token: token.trim() } : {}) } });
      setToken('');
      toast(on ? 'ListenBrainz scrobbling enabled.' : 'ListenBrainz scrobbling paused.');
      reload();
    } catch (err) { toast((err as Error).message); }
  };
  const syncScrobbles = async () => {
    setScrobbleBusy(true);
    try {
      const r = await api<{ scrobbled: number; errors: number }>('/me/listenbrainz/scrobble', { method: 'POST' });
      toast(
        r.scrobbled && r.errors
          ? `Scrobbled ${r.scrobbled} track ${r.scrobbled === 1 ? 'play' : 'plays'} to ListenBrainz (${r.errors} ${r.errors === 1 ? 'batch' : 'batches'} failed).`
          : r.errors
            ? `Couldn’t scrobble track plays to ListenBrainz (${r.errors} ${r.errors === 1 ? 'error' : 'errors'}).`
            : r.scrobbled
              ? `Scrobbled ${r.scrobbled} track ${r.scrobbled === 1 ? 'play' : 'plays'} to ListenBrainz.`
              : 'All track plays are already synced to ListenBrainz.',
      );
    } catch (err) { toast((err as Error).message); } finally { setScrobbleBusy(false); }
  };
  return (
    <div className="settings-subcard">
      <div className="subcard-head">
        <span className="row-title">
          <strong>ListenBrainz</strong>
          {data.connected ? <StatusPill tone="ok">Connected as {data.username}</StatusPill> : <StatusPill tone="muted">Not connected</StatusPill>}
        </span>
        {data.connected && (
          <button className="pill pill-glass pill-sm pill-danger" onClick={() => void api('/me/listenbrainz', { method: 'DELETE' }).then(() => { toast('Disconnected ListenBrainz.'); reload(); }, (e: Error) => toast(e.message))}>Disconnect ListenBrainz</button>
        )}
      </div>
      {data.connected ? (
        <div className="settings-stack">
          <p className="muted">Your ListenBrainz Weekly Exploration, Weekly Jams, playlists and top charts appear under Music and Lists.</p>
          {!data.hasToken && (
            <div className="inline-form">
              <input aria-label="ListenBrainz user token" type="password" placeholder="Paste ListenBrainz user token to enable scrobbling" value={token} onChange={(e) => setToken(e.target.value)} />
              <button className="pill pill-glass pill-sm" disabled={!token.trim()} onClick={() => void toggleScrobble(true)}>Save token &amp; enable scrobbling</button>
            </div>
          )}
          {data.hasToken && (
            <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <label className="switch">
                <input type="checkbox" checked={Boolean(data.scrobble)} onChange={(e) => void toggleScrobble(e.target.checked)} />
                <span>Scrobble finished Plexamp &amp; Jellyfin track plays to ListenBrainz</span>
              </label>
              {data.scrobble && (
                <button className="pill pill-glass pill-sm" disabled={scrobbleBusy} onClick={() => void syncScrobbles()}>
                  {scrobbleBusy ? 'Scrobbling…' : 'Sync plays now'}
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <form onSubmit={(e) => void connect(e)} className="settings-stack">
          <p className="muted">Enter your ListenBrainz username to pull Weekly Exploration, Weekly Jams, and your playlists into Music &amp; Lists. You can also save your user token now, then turn on the scrobbling switch after connecting to scrobble track plays.</p>
          <div className="inline-form">
            <input aria-label="ListenBrainz username" placeholder="ListenBrainz username" value={username} onChange={(e) => setUsername(e.target.value)} />
            <input aria-label="User token (optional)" type="password" placeholder="User token (optional, for scrobbling)" value={token} onChange={(e) => setToken(e.target.value)} />
            <button className="pill pill-white" disabled={busy || !username.trim()}>{busy ? 'Checking…' : 'Connect'}</button>
          </div>
        </form>
      )}
    </div>
  );
}

// ---------- Lists ----------
function ListSettings() {
  const me = useMe();
  const admin = !me || me.roles.includes('admin');
  const { data: subs, error: subsError, reload } = useApi<Subscription[]>(me ? '/lists/subscriptions' : null);
  const { data: musicSubs, error: musicSubsError, reload: reloadMusicSubs } = useApi<{ id: string; listId: string; title: string; mode: 'shelf' | 'watchlist' | 'add'; syncedAt: string | null; result: Record<string, number | string> | null }[]>(me ? '/music/lists/subscriptions' : null);
  const { data: excluded, error: excludedError, reload: reloadEx } = useApi<{ type: 'movie' | 'tv'; tmdbId: number; title: string; reason: string | null; createdAt: string }[]>('/lists/exclusions');
  const { data: musicExcluded, error: musicExcludedError, reload: reloadMusicEx } = useApi<{ kind: 'artist' | 'album'; mbid: string; title: string; artistName: string | null; reason: string | null; createdAt: string }[]>('/music/lists/exclusions');
  const run = (fn: () => Promise<unknown>, then: () => void) => fn().then(then, (e: Error) => toast(e.message));
  const result = (r: Subscription['result']) => !r ? 'Not checked yet' : r.error ? `Couldn’t check: ${r.error}`
    : (['added', 'requested', 'watchlisted', 'refused', 'left'] as const).filter((k) => Number(r[k])).map((k) => `${r[k]} ${{ added: 'added', requested: 'asked for', watchlisted: 'saved', refused: 'not allowed', left: 'left the list' }[k]}`).join(', ') || 'Nothing new';
  const totalSubs = (subs?.length ?? 0) + (musicSubs?.length ?? 0);
  const totalExcluded = (excluded?.length ?? 0) + (musicExcluded?.length ?? 0);
  const subsPending = (subs === undefined && !subsError) || (musicSubs === undefined && !musicSubsError);
  const bothSubsReady = subs !== undefined && !subsError && musicSubs !== undefined && !musicSubsError;
  const excludedPending = (excluded === undefined && !excludedError) || (musicExcluded === undefined && !musicExcludedError);
  const bothExcludedReady = excluded !== undefined && !excludedError && musicExcluded !== undefined && !musicExcludedError;
  return (
    <>
      <Panel
        title="Your subscriptions"
        lede="Movie, TV and music lists you follow. Muse 360 checks each one every few hours. Subscribe from any list’s page."
        actions={<a className="pill pill-glass" href="#/lists">Browse lists</a>}
      >
        {!me ? <div className="settings-empty"><p>Create an account to subscribe to lists.</p></div>
          : bothSubsReady && totalSubs === 0 ? <div className="settings-empty"><p>No subscriptions yet. Open any list under <a href="#/lists" className="link-btn">Lists</a> and choose Subscribe.</p></div>
          : (
            <div className="settings-stack">
              {subsError && (
                <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                  <p className="s-problem" style={{ margin: 0 }}>Couldn’t load movie and TV subscriptions: {subsError}</p>
                  <button type="button" className="pill pill-glass pill-sm" onClick={reload}>Retry</button>
                </div>
              )}
              {musicSubsError && (
                <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                  <p className="s-problem" style={{ margin: 0 }}>Couldn’t load music subscriptions: {musicSubsError}</p>
                  <button type="button" className="pill pill-glass pill-sm" onClick={reloadMusicSubs}>Retry</button>
                </div>
              )}
              {totalSubs > 0 && (
                <ul className="rows">
                  {(subs ?? []).map((s) => (
                    <li key={s.id} className="row">
                      <div className="row-main">
                        <span className="row-title">
                          <a href={`#/lists/${s.listId}`}>{s.title}</a>
                          <StatusPill tone="info">{MODES[s.mode]}</StatusPill>
                        </span>
                        <small className="muted">{s.syncedAt ? `Last checked ${new Date(s.syncedAt).toLocaleString()} · ${result(s.result)}` : 'Not checked yet'}</small>
                      </div>
                      <div className="row-actions">
                        {s.mode !== 'shelf' && <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/subscriptions/${s.id}/sync`, { method: 'POST' }), reload)}>Check now</button>}
                        <button className="pill pill-glass pill-danger" onClick={() => void run(() => api(`/lists/subscriptions/${s.id}`, { method: 'DELETE' }), reload)}>Unsubscribe</button>
                      </div>
                    </li>
                  ))}
                  {(musicSubs ?? []).map((s) => (
                    <li key={s.id} className="row">
                      <div className="row-main">
                        <span className="row-title">
                          <KindTag kind="music" />
                          <a href={`#/lists/music/${s.listId}`}>{s.title}</a>
                          <StatusPill tone="info">{MODES[s.mode]}</StatusPill>
                        </span>
                        <small className="muted">{s.syncedAt ? `Last checked ${new Date(s.syncedAt).toLocaleString()} · ${result(s.result)}` : 'Not checked yet'}</small>
                      </div>
                      <div className="row-actions">
                        {s.mode !== 'shelf' && <button className="pill pill-glass" onClick={() => void run(() => api(`/music/lists/subscriptions/${s.id}/sync`, { method: 'POST' }), reloadMusicSubs)}>Check now</button>}
                        <button className="pill pill-glass pill-danger" onClick={() => void run(() => api(`/music/lists/subscriptions/${s.id}`, { method: 'DELETE' }), reloadMusicSubs)}>Unsubscribe</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {subsPending && <p className="muted">Loading…</p>}
            </div>
          )}
      </Panel>
      <Panel title="Excluded titles" lede="Titles removed from the library after a list added them. No list adds them again.">
        {bothExcludedReady && totalExcluded === 0 ? <div className="settings-empty"><p>Nothing excluded.</p></div> : (
          <div className="settings-stack">
            {excludedError && (
              <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                <p className="s-problem" style={{ margin: 0 }}>Couldn’t load movie and TV exclusions: {excludedError}</p>
                <button type="button" className="pill pill-glass pill-sm" onClick={reloadEx}>Retry</button>
              </div>
            )}
            {musicExcludedError && (
              <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                <p className="s-problem" style={{ margin: 0 }}>Couldn’t load music exclusions: {musicExcludedError}</p>
                <button type="button" className="pill pill-glass pill-sm" onClick={reloadMusicEx}>Retry</button>
              </div>
            )}
            {totalExcluded > 0 && (
              <ul className="rows">
                {(excluded ?? []).map((x) => (
                  <li key={`${x.type}-${x.tmdbId}`} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        <KindTag kind={x.type} />
                        {x.title}
                      </span>
                      <small className="muted">{x.type === 'tv' ? 'Show' : 'Film'}{x.reason ? ` · ${x.reason}` : ''}</small>
                    </div>
                    {admin && (
                      <div className="row-actions">
                        <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/exclusions/${x.type}/${x.tmdbId}`, { method: 'DELETE' }), reloadEx)}>Allow again</button>
                      </div>
                    )}
                  </li>
                ))}
                {(musicExcluded ?? []).map((x) => (
                  <li key={`${x.kind}-${x.mbid}`} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        <KindTag kind="music" />
                        {x.title}{x.artistName ? ` · ${x.artistName}` : ''}
                      </span>
                      <small className="muted">{x.kind === 'artist' ? 'Artist' : 'Album'}{x.reason ? ` · ${x.reason}` : ''}</small>
                    </div>
                    {admin && (
                      <div className="row-actions">
                        <button className="pill pill-glass" onClick={() => void run(() => api(`/music/lists/exclusions/${x.kind}/${x.mbid}`, { method: 'DELETE' }), reloadMusicEx)}>Allow again</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {excludedPending && <p className="muted">Loading…</p>}
          </div>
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
    <div className="settings-stack">
      <div className="settings-list">
        <div className="setting-row">
          <div className="setting-row-main">
            <span className="setting-row-title">Plex account</span>
            <small className="muted">{data.plex ? 'Linked — you can sign in with Plex and sync your watchlist.' : 'Link your Plex account to sign in with Plex and sync your watchlist.'}</small>
          </div>
          {data.plex
            ? <button className="pill pill-glass pill-sm pill-danger" onClick={() => run(() => api('/me/plex', { method: 'DELETE' }))}>Unlink Plex</button>
            : <button className="pill pill-white pill-sm" onClick={() => run(async () => toast(`Linked Plex account ${(await plexPopup<{ done: boolean; username: string }>('/me/plex', (id) => `/me/plex/${id}`, { checkMethod: 'POST' })).username}.`))}>Link Plex account</button>}
        </div>
        <div className="setting-row">
          <div className="setting-row-main">
            <span className="setting-row-title">Local password</span>
            <small className="muted">{data.password ? 'A password is set on your account.' : 'No local password set yet.'}</small>
          </div>
          {!pw && <button className="pill pill-glass pill-sm" onClick={() => setPw(true)}>{data.password ? 'Change password' : 'Set a password'}</button>}
        </div>
      </div>
      {pw && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>{data.password ? 'Change password' : 'Set a password'}</strong>
          </div>
          <Form submit="Save password" onCancel={() => setPw(false)} fields={[...(data.password ? [{ name: 'current', label: 'Current password', type: 'password' as const, required: true }] : []), { name: 'password', label: 'New password', type: 'password', required: true, hint: 'At least 8 characters.' }]}
            onSubmit={async (v) => { await api('/me/password', { json: clean(v) }); toast('Password saved.'); setPw(false); reload(); }} />
        </div>
      )}
    </div>
  );
}

function Sharing() {
  const { data, setData } = useApi<{ share: boolean; plex: boolean }>('/me/sharing', ['plex-link']);
  if (!data?.plex) return null;
  const set = (share: boolean) => api('/me/sharing', { method: 'PUT', json: { share } }).then(() => setData({ ...data, share }), (e: Error) => toast(e.message));
  return (
    <label className="setting-row is-switch switch">
      <span className="setting-row-main">
        <span className="setting-row-title">Let other people here see what I watch</span>
        <small className="muted">Admins can always see server watch activity.</small>
      </span>
      <input type="checkbox" checked={data.share} onChange={(e) => void set(e.target.checked)} />
    </label>
  );
}

/** Ratings/favorites made on Plex or Jellyfin/Emby come into MUSE only when you ask. */
function PlexRatingsIn() {
  const { data, setData } = useApi<{ in: boolean; plex: boolean; jellyfin?: boolean }>('/me/plex-ratings', ['plex-link']);
  if (!data?.plex && !data?.jellyfin) return null;
  const target = data.plex && data.jellyfin ? 'Plex & Jellyfin/Emby' : data.jellyfin ? 'Jellyfin/Emby' : 'Plex';
  const set = (on: boolean) => api('/me/plex-ratings', { method: 'PUT', json: { in: on } }).then(() => setData({ ...data, in: on }), (e: Error) => toast(e.message));
  return (
    <label className="setting-row is-switch switch">
      <span className="setting-row-main">
        <span className="setting-row-title">Bring my ratings & favorites from {target} into Muse 360</span>
        <small className="muted">Leave off if a tool like Kometa sets ratings on Plex; ratings you make in Muse 360 sync to {target} either way.</small>
      </span>
      <input type="checkbox" checked={data.in} onChange={(e) => void set(e.target.checked)} />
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
    <>
      <Panel
        title="Your account"
        lede={me ? 'Personal preferences, display accessibility, and Plex Home profile switching.' : 'No accounts yet: Muse 360 is open to anyone on your network until you create one.'}
        actions={me && <button className="pill pill-glass pill-danger" onClick={() => void signOut()}>Sign out</button>}
      >
        {me && (
          <div className="account-banner">
            <Face name={me.username} avatar={me.avatar} size={48} />
            <div className="account-banner-info">
              <strong>{me.username}</strong>
              <small className="muted">{[me.email, me.roles.includes('admin') ? 'Administrator' : 'Member'].filter(Boolean).join(' · ')}</small>
            </div>
            <button className="pill pill-glass pill-sm" onClick={() => setGuide(true)}>Direct Play setup guide</button>
          </div>
        )}
        <div className="settings-list">
          <div className="setting-row">
            <div className="setting-row-main">
              <span className="setting-row-title">Browser notifications</span>
              <small className="muted">Show alerts for requests and finished downloads on this device.</small>
            </div>
            <BrowserPush />
          </div>
          <label className="setting-row is-switch switch">
            <span className="setting-row-main">
              <span className="setting-row-title">Colour-blind friendly colours on this device</span>
              <small className="muted">Uses an Okabe-Ito status palette designed to stay distinct with red-green colour vision deficiency.</small>
            </span>
            <input type="checkbox" checked={cvd} onChange={(e) => setCvd(e.target.checked)} />
          </label>
          {me && <WatchlistSync />}
          {me && <Sharing />}
          {me && <PlexRatingsIn />}
        </div>
        {me && <HomeProfiles />}
        <OnboardingGuide open={guide} onClose={() => setGuide(false)} />
      </Panel>

      {me && (
        <Panel title="Connected services" lede="Sync watchlists, scrobble history, and pull personalized lists from Trakt and ListenBrainz.">
          <TraktConnect />
          <ListenBrainzConnect />
        </Panel>
      )}

      {me && (
        <Panel title="Sign-in & security" lede="Manage how you sign in, generate an API key for automation tools, or explore the OpenAPI reference.">
          <Logins />
          <div className="panel-sub">
            <div className="setting-row">
              <div className="setting-row-main">
                <span className="setting-row-title">Personal API key</span>
                <small className="muted">Authenticate scripts, autobrr, or cross-seed using the <code>X-Api-Key</code> header.</small>
              </div>
              <button className="pill pill-glass pill-sm" onClick={() => void api<{ apiKey: string }>('/me/api-key', { method: 'POST' }).then((r) => setKey(r.apiKey), (e) => toast((e as Error).message))}>Make a new API key</button>
            </div>
            {key && (
              <div className="callout callout-ok">
                <strong>New API key (shown once)</strong>
                <CopyBox value={key} label="API key" />
              </div>
            )}
            <p className="muted">Building something on Muse 360? The <a href="api/openapi.json" target="_blank" rel="noreferrer" className="link-btn">API reference</a> (OpenAPI) lists every endpoint.</p>
          </div>
        </Panel>
      )}
    </>
  );
}
