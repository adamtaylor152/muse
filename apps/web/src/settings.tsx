// Settings: one list of pages on the left, one page on the right. Each page's body lives in ./settings/.
import { Dashboard } from './settings/dashboard.tsx';
import { HomeRows } from './settings/home.tsx';
import { PlayerSettings } from './settings/player.tsx';
import { AudioSubtitleSettings } from './settings/audio-subtitles.tsx';
import { TranscoderSettings } from './settings/transcoder.tsx';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { PageActionsContext, SaveContext, slug, type Saver, type ServerCounts } from './settings-primitives.tsx';
import { Import } from './import.tsx';
import { MoveFromServer } from './settings/move-in.tsx';
import { QualityTargets } from './quality.tsx';
import { SystemHealthPanel } from './system-panel.tsx';
import { AutomationHooksPanel, ExternalAppsBridgePanel, HouseholdVotingPanel, MediaOptimizerPanel } from './ecosystem-panels.tsx';
import { ReleasePushPanel } from './naming-studio.tsx';
import { QualityPacksAndDebuggerPanel } from './power-intelligence-panels.tsx';
import { BacklogHunterPanel, Companion4kPanel, NewsletterStudioPanel } from './autonomy-ops-panels.tsx';
import { HouseholdAlertsPanel, RequestRulesAndSeasonPackPanel } from './movies-tv-power.tsx';
import { SmartHomePanel } from './smart-home-panel.tsx';
import { AlexaSkillCard } from './music-alexa.tsx';
import { GROUPS, isSection, PAGE, type SectionId, type SettingsPage } from './settings/pages.ts';
import { Account } from './settings/account.tsx';
import { Backup } from './settings/backup.tsx';
import { Network } from './settings/network.tsx';
import { Cleanup } from './settings/cleanup.tsx';
import { Clients } from './settings/clients.tsx';
import { ConfigPanel } from './settings/config.tsx';
import { Files } from './settings/files.tsx';
import { Folders } from './settings/folders.tsx';
import { Indexers } from './settings/indexers.tsx';
import { HomeScreen, Libraries } from './settings/libraries.tsx';
import { Watching } from './settings/watching.tsx';
import { ListSettings } from './settings/lists.tsx';
import { MetadataKeys } from './settings/keys.tsx';
import { Notifications } from './settings/notifications.tsx';
import { People } from './settings/people.tsx';
import { PlaybackPolicies } from './settings/notifications.tsx';
import { RequestRulesPanel } from './settings/people.tsx';
import { Servers } from './settings/servers.tsx';
import { SignInSettings } from './settings/signin.tsx';
import { Devices, Profiles } from './settings/access.tsx';
import { SubtitlesPanel } from './settings/subtitles.tsx';
import { type UserRow } from './settings/people.tsx';
import { searchIndex } from './settings/search-index.ts';

/** People for the request rules, which sit on their own page. */
function Requests() {
  const { data } = useApi<UserRow[]>('/users');
  return (
    <>
      <RequestRulesPanel people={data ?? []} />
      <RequestRulesAndSeasonPackPanel />
      <HouseholdVotingPanel />
    </>
  );
}

/** Household alerts and calendar feeds are an admin's to set up; everyone else sees only their own notifications. */
function NotificationsPage() {
  const admin = canDo(useMe(), 'admin');
  return <><Notifications />{admin && <HouseholdAlertsPanel />}</>;
}

const BODY: Record<SectionId, () => ReactNode> = {
  libraries: () => <><Libraries /><HomeScreen /></>,
  folders: Folders,
  servers: Servers,
  files: Files,
  subtitles: SubtitlesPanel,
  cleanup: Cleanup,
  player: PlayerSettings,
  watching: Watching,
  audio: AudioSubtitleSettings,
  transcoder: TranscoderSettings,
  streams: PlaybackPolicies,
  directplay: MediaOptimizerPanel,
  quality: () => <><QualityTargets /><QualityPacksAndDebuggerPanel /><Companion4kPanel /></>,
  indexers: Indexers,
  searching: () => <><BacklogHunterPanel /><ConfigPanel section="indexing" /></>,
  clients: Clients,
  lists: ListSettings,
  people: People,
  requests: Requests,
  devices: Devices,
  signin: SignInSettings,
  notifications: NotificationsPage,
  newsletter: NewsletterStudioPanel,
  integrations: () => <><ExternalAppsBridgePanel /><ReleasePushPanel /><AutomationHooksPanel /></>,
  smarthome: () => <><SmartHomePanel /><AlexaSkillCard /></>,
  keys: MetadataKeys,
  import: () => <><MoveFromServer /><Import /></>,
  dashboard: Dashboard,
  health: SystemHealthPanel,
  backup: Backup,
  network: Network,
  home: HomeRows,
  profiles: Profiles,
  account: Account,
};

/** Scrolls to a panel or a setting once it has loaded, opening any "Advanced" block around it, and flashes it. */
function reveal(selector: string) {
  let tries = 0;
  const t = setInterval(() => {
    const el = document.querySelector(`.settings-body ${selector}`);
    if (!el && ++tries < 20) return;
    clearInterval(t);
    if (!el) return;
    for (let d = el.closest('details'); d; d = d.parentElement?.closest('details') ?? null) d.open = true;
    el.scrollIntoView({ block: selector.startsWith('#') ? 'start' : 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1600);
    // Focus follows: the setting's own control, or the panel itself.
    const target = el.querySelector<HTMLElement>('input, select, textarea') ?? (el as HTMLElement);
    if (target === el && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  }, 100);
}

type Status = { text: string; tone?: 'wanted' | 'problem' };
/** What the list says beside a page: how many there are, or in a few words what needs attention. Never colour alone. */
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
  const needed = (rows?: unknown[]): Status | undefined => (rows && !rows.length ? { text: 'None yet', tone: 'wanted' } : count(rows));
  const indexerStatus = (): Status | undefined => {
    const s = indexersOverview.data?.summary;
    if (!s) return undefined;
    if (!s.total) return { text: 'None yet', tone: 'wanted' };
    if (s.cooldown > 0) return { text: `${s.cooldown} backing off`, tone: 'problem' };
    if (s.budgetExceeded > 0) return { text: `${s.budgetExceeded} at limit`, tone: 'wanted' };
    return { text: String(s.enabled) };
  };
  const clientStatus = (): Status | undefined => {
    const list = downloadsOverview.data?.clients;
    if (!list) return undefined;
    if (!list.length) return { text: 'None yet', tone: 'wanted' };
    const offline = list.filter((c) => !c.reachable).length;
    if (offline > 0) return { text: `${offline} offline`, tone: 'problem' };
    const pathIssues = list.filter((c) => c.hasPathIssue).length;
    if (pathIssues > 0) return { text: `${pathIssues} folder ${pathIssues === 1 ? 'problem' : 'problems'}`, tone: 'wanted' };
    return { text: String(list.length) };
  };
  const toAdd = (servers.data ?? []).reduce((n, s) => n + (s.unmatched?.movie ?? 0) + (s.unmatched?.show ?? 0), 0);
  return {
    folders: needed(folders.data),
    servers: toAdd ? { text: `${toAdd.toLocaleString()} to add`, tone: 'wanted' } : count(servers.data),
    indexers: indexerStatus(),
    clients: clientStatus(),
    lists: count(subs.data),
    people: count(users.data),
    notifications: count(channels.data),
  };
}

export function Settings() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const allowedSection = (s: string | null | undefined): SectionId | undefined =>
    isSection(s) && (admin || PAGE[s].member) ? s : undefined;
  const fromHash = () => {
    const query = location.hash.split('?')[1];
    return allowedSection(query ? new URLSearchParams(query).get('s') : null);
  };
  // No section in the address: the first one on a wide screen, the list of sections on a phone.
  const [picked, setPicked] = useState<SectionId | undefined>(fromHash);
  const section = allowedSection(picked) ?? (admin ? 'folders' : 'account');
  const page = PAGE[section];
  const [q, setQ] = useState('');
  const [savers, setSavers] = useState<Record<string, Saver>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const register = useCallback((id: string, s?: Saver) => setSavers(({ [id]: _old, ...rest }) => (s ? { ...rest, [id]: s } : rest)), []);
  const unsaved = Object.values(savers);
  const status = useNavStatus(picked);
  const heading = useRef<HTMLHeadingElement>(null);
  const nav = useRef<HTMLElement>(null);
  const [pageActions, setPageActions] = useState<HTMLElement | null>(null);
  // The page you are on is always in view in the list, however far down it is. Only the list moves: scrollIntoView
  // would scroll the window too, and leave the page title under the top bar.
  useEffect(() => {
    const list = nav.current;
    const item = list?.querySelector<HTMLElement>('[aria-current]');
    if (!list || !item) return;
    const box = list.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    // The list can reach below the window before it sticks, and its last 32px fade out.
    const over = row.bottom - (Math.min(box.bottom, window.innerHeight) - 32);
    if (row.top < box.top) list.scrollTop -= box.top - row.top + 4;
    else if (over > 0) list.scrollTop += over;
  }, [section]);
  useEffect(() => {
    const on = () => setPicked(fromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, [admin]); // eslint-disable-line react-hooks/exhaustive-deps
  const go = (s?: SectionId, show?: string) => {
    const next = allowedSection(s);
    if (next !== picked && unsaved.length && !confirm('Leave without saving your changes?')) return;
    if (next !== picked) { setSaveError(undefined); window.scrollTo(0, 0); }
    setPicked(next);
    setQ('');
    history.replaceState(null, '', next ? `#/settings?s=${next}` : '#/settings');
    if (show) reveal(show);
    // Keyboard and screen-reader users land on the page they chose, not back at the top of the list.
    else if (next) requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
    // Back to the list on a phone: focus returns to the page you came from.
    else requestAnimationFrame(() => nav.current?.querySelector<HTMLElement>('[aria-current]')?.focus());
  };
  const saveAll = async () => {
    setSaving(true);
    const errors = (await Promise.all(unsaved.map((s) => s.save()))).filter(Boolean);
    setSaveError(errors[0]);
    setSaving(false);
  };
  // A row's "More" menu closes like any menu: on Escape, on a click elsewhere, and once you pick something from it.
  useEffect(() => {
    const close = (e: Event) => {
      const inside = e.target instanceof Element ? e.target.closest('.row-more') : null;
      const picked = e.target instanceof Element && e.target.closest('.row-more-menu button');
      for (const d of document.querySelectorAll<HTMLDetailsElement>('.row-more[open]')) {
        if (e.type === 'keydown' ? (e as KeyboardEvent).key === 'Escape' : d !== inside || picked) {
          d.open = false;
          if (e.type === 'keydown' && d === inside) d.querySelector('summary')?.focus();
        }
      }
    };
    document.addEventListener('click', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('click', close); document.removeEventListener('keydown', close); };
  }, []);
  const visibleGroups = GROUPS.map(([group, pages]) => [group, pages.filter((p: SettingsPage) => admin || p.member)] as const).filter(([, pages]) => pages.length > 0);
  // Only the admin's Notifications page has more than the one panel, and members see no admin panels anywhere.
  const jumps = admin && page.panels && page.panels.length > 2 ? page.panels : undefined;
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length
    ? searchIndex().filter((e) => (admin || (PAGE[e.section].member && !e.admin)) && words.every((w) => e.label.toLowerCase().includes(w))).slice(0, 12)
    : undefined;
  const Body = BODY[section];
  return (
    <div className="page settings" data-open={picked ? '' : undefined}>
      <div className="settings-grid">
        <h1 className="settings-title">Settings</h1>
        <nav ref={nav} aria-label="Settings sections" className="settings-nav">
          <input type="search" className="settings-search" placeholder="Search settings" aria-label="Search settings" value={q} onChange={(e) => setQ(e.target.value)} />
          <p className="settings-search-count" role="status">{hits ? (hits.length ? `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}` : `Nothing in Settings matches “${q.trim()}”.`) : ''}</p>
          {hits ? (
            <div role="group" aria-label="Search results">
              {hits.map((h) => (
                <button key={`${h.section}/${h.label}`} onClick={() => go(h.section, h.show)}>
                  <span>{h.label}</span>{h.label !== PAGE[h.section].label && <small>{PAGE[h.section].label}</small>}
                </button>
              ))}
            </div>
          ) : visibleGroups.map(([group, pages]) => (
            <div key={group} role="group" aria-label={group}>
              <h2>{group}</h2>
              {pages.map(({ id, label }) => {
                const st = status[id];
                return (
                  <button key={id} aria-current={section === id ? 'page' : undefined} onClick={() => go(id)}>
                    <span>{label}</span>
                    {st && <small className={st.tone ? `s-${st.tone}` : undefined}>{st.text}</small>}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="settings-body">
          <button className="settings-back" onClick={() => go()}>All settings</button>
          <header className="settings-head">
            <div className="settings-head-top">
              <h2 ref={heading} tabIndex={-1}>{page.label}</h2>
              <div className="settings-head-actions" ref={setPageActions} />
            </div>
            <p>{!me && section === 'account' ? 'No accounts yet: Muse 360 is open to anyone on your network until you create one.' : (!admin && page.memberDescription) || page.description}</p>
            {jumps && (
              <nav className="settings-jumps" aria-label="On this page">
                {jumps.map((p) => <button key={p} onClick={() => reveal(`#${slug(p)}`)}>{p}</button>)}
              </nav>
            )}
          </header>
          <SaveContext.Provider value={register}><PageActionsContext.Provider value={pageActions}><Body /></PageActionsContext.Provider></SaveContext.Provider>
          {unsaved.length > 0 && (
            <div className="save-bar" role="region" aria-label="Unsaved changes">
              <span className={saveError ? 'form-error' : undefined} role={saveError ? 'alert' : 'status'}>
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
