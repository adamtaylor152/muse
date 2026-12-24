import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { useMe } from '../auth.tsx';
import { toast } from '../library.ts';
import { clean, CopyBox, Empty, Form, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from '../settings-primitives.tsx';
import { Face } from '../history.tsx';
import { del, squareImage } from './shared.ts';
import { PersonAccess, type Playback } from './access.tsx';

// ---------- People ----------
/** A managed profile can only ask for titles and report problems (the server holds it to these). */
const PROFILE_ROLES = ['request', 'create_issues'];
const ROLES: [string, string][] = [['admin', 'Full control'], ['request', 'Can ask for titles'], ['auto_approve', 'Requests are added without approval'], ['manage_requests', 'Can approve requests'], ['delete', 'Can remove titles from the library'], ['create_issues', 'Can report problems'], ['manage_issues', 'Can fix reported problems']];
export type UserRow = { parental?: { allowUnrated?: boolean; blockedTags?: string[]; allowedTags?: string[] }; id: string; username: string; email: string | null; avatar: string | null; roles: string[]; ratingCap: string | null; quota: { movie?: { limit: number; days: number }; tv?: { limit: number; days: number } }; plexId: string | null; jellyfinId: string | null; sso: boolean; password: boolean; requests: number; libraryIds: string[] | null; parentId: string | null; playback: Playback };
type Account = { id: string; name: string; thumb: string | null };
type Accounts = { plex: Account[] | null; jellyfin: Account[] | null; jellyfinKind: 'jellyfin' | 'emby' | null };
type PlexShareRow = { userId: string | null; plexId: string | null; username: string; email: string | null; pending: boolean; libraries: string[] };
type Sharing = { available: false } | { available: true; server: string; libraries: { key: string; title: string; type: string }[]; shares: PlexShareRow[] };

export function People() {
  const { data, error, reload } = useApi<UserRow[]>('/users');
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
      title="People" bare
      lede="Everyone who can use Muse 360, and the Plex, Jellyfin or Emby account each person is linked to."
      actions={<button className="pill pill-white" onClick={() => setAdding((a) => !a)}>Add a person</button>}
    >
      {adding && (
        <div className="settings-subcard">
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
        <Empty>No accounts yet. Add a person, or add everyone from Plex or Jellyfin.</Empty>
      ) : error ? (
        <LoadError what="people" error={error} retry={reload} />
      ) : null}
      {(accounts?.plex || accounts?.jellyfin) && (
        <div className="settings-actions">
          {accounts.plex && <button className="pill pill-glass" onClick={() => importFrom('/users/import-plex', 'Plex')}>Add everyone from Plex</button>}
          {accounts.jellyfin && <button className="pill pill-glass" onClick={() => importFrom('/users/import-jellyfin', jfName)}>Add everyone from {jfName}</button>}
        </div>
      )}
      <PlexLifecycle onChange={() => { reload(); reloadSharing(); }} />
    </Panel>
    <Invites sharing={sharing?.available ? sharing : undefined} onDone={reloadSharing} />
    </>
  );
}

type RequestRuleRow = {
  id: string; name: string; priority: number; enabled: boolean; mediaType: 'movie' | 'tv' | 'music' | null;
  is4k: boolean | null; genres: string[]; languages: string[]; userIds: string[];
  targetId: string | null; targetName: string | null; rootFolderId: string | null; rootFolderPath: string | null;
  autoApprove: boolean | null;
};

export function RequestRulesPanel({ people }: { people: UserRow[] }) {
  const { data: rules, error, reload } = useApi<RequestRuleRow[]>('/request-rules');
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
      r.mediaType ? { movie: 'Movies', tv: 'TV shows', music: 'Music' }[r.mediaType] : 'Any type',
      r.is4k === true ? '4K' : r.is4k === false ? 'Standard' : null,
      r.genres.length ? `Genres: ${r.genres.join(', ')}` : null,
      r.languages.length ? `Languages: ${r.languages.join(', ')}` : null,
      r.userIds.length ? `People: ${r.userIds.map((id) => people.find((p) => p.id === id)?.username ?? id.slice(0, 6)).join(', ')}` : null,
    ].filter(Boolean).join(' · ');
    const dest = [
      r.targetName && `Quality: ${r.targetName}`,
      r.rootFolderPath && `Folder: ${r.rootFolderPath}`,
      r.autoApprove === true ? 'Approved automatically' : r.autoApprove === false ? 'Needs approval' : null,
    ].filter(Boolean).join(' · ');
    return `${cond} → ${dest || 'Default quality and folder'}`;
  };

  return (
    <Panel
      title="Request routing rules"
      lede="Send requests to a quality target, root folder or approval mode by media type, genre, language or resolution."
      actions={
        !adding && <button type="button" className="pill pill-glass" onClick={() => setAdding(true)}>Add a routing rule</button>
      }
    >
      {adding && (
        <div className="settings-subcard">
          <div className="settings-list">
            <SettingRow label="Rule name"
              control={(ids) => <input {...ids} placeholder="Anime to the anime folder" value={name} onChange={(e) => setName(e.target.value)} />} />
            <SettingRow label="Media type"
              control={(ids) => (
                <select {...ids} value={mediaType} onChange={(e) => setMediaType(e.target.value)}>
                  <option value="">Any media type</option>
                  <option value="movie">Movies</option>
                  <option value="tv">TV shows</option>
                  <option value="music">Music</option>
                </select>
              )} />
            <SettingRow label="Resolution"
              control={(ids) => (
                <select {...ids} value={is4k} onChange={(e) => setIs4k(e.target.value)}>
                  <option value="">Any</option>
                  <option value="true">4K requests only</option>
                  <option value="false">Standard requests only</option>
                </select>
              )} />
            <SettingRow label="Genres" hint="Separate several with commas."
              control={(ids) => <input {...ids} placeholder="Animation, Documentary" value={genres} onChange={(e) => setGenres(e.target.value)} />} />
            <SettingRow label="Original languages" hint="Two-letter language codes, separated with commas."
              control={(ids) => <input {...ids} placeholder="ja, ko" value={languages} onChange={(e) => setLanguages(e.target.value)} />} />
            <SettingRow label="Quality target"
              control={(ids) => (
                <select {...ids} value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                  <option value="">Default quality target</option>
                  {targets?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              )} />
            <SettingRow label="Root folder"
              control={(ids) => (
                <select {...ids} value={rootFolderId} onChange={(e) => setRootFolderId(e.target.value)}>
                  <option value="">Default root folder</option>
                  {roots?.map((r) => <option key={r.id} value={r.id}>{r.path} ({r.kind})</option>)}
                </select>
              )} />
            <SettingRow label="Approval"
              control={(ids) => (
                <select {...ids} value={autoApprove} onChange={(e) => setAutoApprove(e.target.value)}>
                  <option value="">Use the person’s role</option>
                  <option value="true">Approve automatically</option>
                  <option value="false">Always ask for approval</option>
                </select>
              )} />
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
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void toggle(r)}>{r.enabled ? 'Pause' : 'Turn on'}</button>
                <button type="button" className="pill pill-glass pill-sm pill-danger" onClick={() => del(`/request-rules/${r.id}`, r.name, reload)}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      ) : rules ? (
        <Empty>No routing rules yet. Requests use your default quality target and root folder.</Empty>
      ) : error ? (
        <LoadError what="routing rules" error={error} retry={reload} />
      ) : null}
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
      <SettingRow label={`${label} account`}
        control={(ids) => (
          <select {...ids} value={current ?? ''} onChange={(e) => {
            const a = list.find((x) => x.id === e.target.value);
            void patch({ [key]: a?.id ?? null, ...(a?.thumb && !u.avatar ? { avatar: a.thumb } : {}) });
          }}>
            <option value="">Not linked</option>
            {current && !list.some((a) => a.id === current) && <option value={current}>Linked (not found on the server)</option>}
            {list.map((a) => <option key={a.id} value={a.id} disabled={!!owner(a.id)}>{a.name}{owner(a.id) ? ` (${owner(a.id)!.username})` : ''}</option>)}
          </select>
        )} />
    );
  };
  return (
    <li className="member">
      <button className="member-toggle" aria-expanded={open} onClick={toggle}>
        <Face name={u.username} avatar={u.avatar} size={40} />
        <span className="member-head">
          <span className="row-title">{u.username}{you && <StatusPill tone="info">You</StatusPill>}</span>
          <small className="muted">{[u.parentId && `Profile on ${people.find((p) => p.id === u.parentId)?.username ?? 'another account'}`, u.email, u.parentId ? null : signIns, `${u.requests} ${u.requests === 1 ? 'request' : 'requests'}`].filter(Boolean).join(' · ')}</small>
        </span>
        <small className="muted member-role">{u.roles.includes('admin') ? 'Full control' : u.roles.length ? ROLES.filter(([r]) => u.roles.includes(r)).map(([, l], i) => (i ? l.replace(/^Can /, '').replace(/^./, (c) => c.toLowerCase()) : l)).join(', ') : 'Can only browse'}</small>
        <span className="member-chevron" aria-hidden>›</span>
      </button>
      {open && (
        <div className="settings-stack">
          <div className="settings-list">
            <SettingRow label="Picture" hint="Shown beside their name."
              control={(ids) => (
                <>
                  <label className="pill pill-glass pill-sm file-pick">Change picture
                    <input {...ids} type="file" accept="image/*" aria-label={`Picture for ${u.username}`} onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) await squareImage(file).then((avatar) => patch({ avatar })).catch((err: Error) => toast(err.message));
                    }} />
                  </label>
                  {u.avatar && <button type="button" className="pill pill-glass pill-sm" onClick={() => patch({ avatar: null })}>Remove picture</button>}
                </>
              )} />
            {accounts?.plex && !u.parentId && link('plexId', accounts.plex, 'Plex')}
            {accounts?.jellyfin && !u.parentId && link('jellyfinId', accounts.jellyfin, jfName)}
          </div>
          {!(accounts && (accounts.plex || accounts.jellyfin)) && <p className="settings-note">Connect Plex, Jellyfin or Emby under Plex and Jellyfin to link accounts.</p>}

          {sharing && !you && (
            <>
              <h4 className="settings-subhead">Plex libraries</h4>
              <p className="settings-note">
                {share?.pending ? `Invited to ${sharing.server}; they haven’t accepted on Plex yet.`
                  : share ? `Can see these on ${sharing.server}.`
                  : u.plexId || u.email ? `${sharing.server} isn’t shared with them. Turn on a library to share it.`
                  : 'Link their Plex account or add their email to share your Plex server with them.'}
              </p>
              <div className="settings-list">
                {sharing.libraries.map((l) => (
                  <SettingSwitch key={l.key} label={l.title} checked={!!share?.libraries.includes(l.key)} disabled={!share && !u.plexId && !u.email}
                    onChange={(on) => void setLibraries(on ? [...(share?.libraries ?? []), l.key] : (share?.libraries ?? []).filter((k) => k !== l.key))} />
                ))}
              </div>
            </>
          )}

          <h4 className="settings-subhead">What they can do</h4>
          <div className="settings-list">
            {ROLES.filter(([r]) => !u.parentId || PROFILE_ROLES.includes(r)).map(([r, l]) => (
              <SettingSwitch key={r} label={l} checked={u.roles.includes(r)} disabled={you && r === 'admin'} onChange={(on) => void patch({ roles: on ? [...u.roles, r] : u.roles.filter((x) => x !== r) })} />
            ))}
          </div>

          <PersonAccess u={u} patch={patch} />

          <h4 className="settings-subhead">Request limits</h4>
          <div className="settings-list">
            <SettingRow label="Movie requests"
              control={(ids) => <span className="with-unit"><input {...ids} type="number" min={0} placeholder="No limit" defaultValue={u.quota.movie?.limit ?? ''} onBlur={(e) => patch({ quota: { ...u.quota, movie: e.target.value ? { limit: Number(e.target.value), days: 7 } : undefined } })} /><span>per week</span></span>} />
            <SettingRow label="Season requests"
              control={(ids) => <span className="with-unit"><input {...ids} type="number" min={0} placeholder="No limit" defaultValue={u.quota.tv?.limit ?? ''} onBlur={(e) => patch({ quota: { ...u.quota, tv: e.target.value ? { limit: Number(e.target.value), days: 7 } : undefined } })} /><span>per week</span></span>} />
          </div>

          {!you && <div className="settings-actions"><button type="button" className="pill pill-glass pill-danger" onClick={remove}>Remove {u.username}</button></div>}
        </div>
      )}
    </li>
  );
}

type InviteRow = { id: string; email: string | null; note: string | null; accessDays?: number | null; expiresAt: string; usedAt: string | null; usedBy: string | null; libraryIds?: string[] | null; playback?: Playback };
function Invites({ sharing, onDone }: { sharing?: Extract<Sharing, { available: true }>; onDone: () => void }) {
  const { data, error, reload } = useApi<InviteRow[]>('/invites');
  const { data: libraries } = useApi<{ id: string; name: string }[]>('/libraries');
  const [link, setLink] = useState<string>();
  const [making, setMaking] = useState(false);
  const open = data?.filter((i) => !i.usedAt && new Date(i.expiresAt) > new Date()) ?? [];
  return (
    <Panel
      title="Invites"
      lede="One-time links that let someone create their own account, limited to the libraries and playback you choose."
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
          <Form submit="Make invite link" onCancel={() => setMaking(false)} fields={[
            { name: 'note', label: 'Who it’s for', placeholder: 'Mum' },
            { name: 'email', label: 'Email', hint: sharing ? 'Optional, unless you share Plex libraries below: Plex sends its invite there.' : 'Optional. Saved on their account.' },
            { name: 'days', label: 'Link works for', type: 'select', options: [['7', '7 days'], ['1', '1 day'], ['30', '30 days']] },
            { name: 'accessDays', label: 'Plex access ends after', type: 'number', unit: 'days', zero: 'Never', hint: 'Leave empty to keep sharing; otherwise Plex is unshared when the time is up.' },
            { name: 'send', label: 'Email the link to them', type: 'checkbox', hint: 'Uses the email channel under Notifications.' },
            ...((libraries?.length ?? 0) > 1 ? libraries!.map((l, i) => ({ name: `lib:${l.id}`, label: l.name, type: 'checkbox' as const, ...(i === 0 ? { group: 'Libraries they can see', hint: 'Leave all off and they see every library.' } : {}) })) : []),
            { name: 'maxStreams', label: 'Streams at once', type: 'number', zero: 'No limit', group: 'Playback' },
            { name: 'homeOnly', label: 'Only play at home', type: 'checkbox', hint: 'They can’t play from outside your home network.' },
            ...(sharing?.libraries.map((l, i) => ({ name: `plex:${l.key}`, label: `Share ${l.title} on Plex`, type: 'checkbox' as const, ...(i === 0 ? { group: `Share libraries on ${sharing.server}`, hint: `${sharing.server} is shared with them now; Plex emails them to accept.` } : {}) })) ?? []),
          ]}
            onSubmit={async (v) => {
              const send = v.send === 'true';
              const plexLibraries = Object.keys(v).filter((k) => k.startsWith('plex:') && v[k] === 'true').map((k) => k.slice(5));
              const accessDays = Number(v.accessDays) || 0;
              const libraryIds = Object.keys(v).filter((k) => k.startsWith('lib:') && v[k] === 'true').map((k) => k.slice(4));
              const maxStreams = Math.floor(Number(v.maxStreams)) || 0;
              const playback = { ...(maxStreams > 0 ? { maxStreams } : {}), ...(v.homeOnly === 'true' ? { remote: false } : {}) };
              const r = await api<{ token?: string }>('/invites', { json: { ...clean({ note: v.note, email: v.email }), days: Number(v.days), ...(accessDays > 0 ? { accessDays } : {}), ...(libraryIds.length ? { libraryIds } : {}), ...(Object.keys(playback).length ? { playback } : {}), ...(send ? { send, baseUrl: `${location.origin}${location.pathname}` } : {}), ...(plexLibraries.length ? { plexLibraries } : {}) } });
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
                <small className="muted">{[i.email, i.accessDays ? `${i.accessDays}-day Plex access` : null, i.libraryIds?.length ? `${i.libraryIds.length} ${i.libraryIds.length === 1 ? 'library' : 'libraries'}` : null, i.playback?.maxStreams ? `${i.playback.maxStreams} at once` : null, i.playback?.remote === false ? 'At home only' : null, `Expires ${new Date(i.expiresAt).toLocaleDateString()}`].filter(Boolean).join(' · ')}</small>
              </div>
              <div className="row-actions">
                <button type="button" className="pill pill-glass pill-sm pill-danger" onClick={() => del(`/invites/${i.id}`, 'this invite', reload)}>Cancel invite</button>
              </div>
            </li>
          ))}
        </ul>
      ) : error && !data ? (
        <LoadError what="invites" error={error} retry={reload} />
      ) : data && !making && !link ? (
        <Empty>No open invites. Choose Invite someone to make a link.</Empty>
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
        <>
          <h4 className="settings-subhead">Plex access that ends soon</h4>
          <ul className="rows">
            {data.expiring.map((e) => (
              <li key={e.userId} className="row">
                <Face name={e.username} avatar={e.avatar} size={32} />
                <div className="row-main">
                  <span className="row-title">{e.username}</span>
                  <small className="muted">Expires {new Date(e.expiresAt).toLocaleDateString()}{e.note ? ` · ${e.note}` : ''}</small>
                </div>
                <div className="row-actions">
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => void extend(e.userId, e.expiresAt)}>Add 30 days</button>
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => void clearExpiry(e.userId)}>Never end</button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {data.inactive.length > 0 && (
        <>
          <h4 className="settings-subhead">Nothing watched on Plex in {data.inactiveDays} days</h4>
          <ul className="rows">
            {data.inactive.map((u) => (
              <li key={u.userId} className="row">
                <Face name={u.username} avatar={u.avatar} size={32} />
                <div className="row-main">
                  <span className="row-title">{u.username}</span>
                  <small className="muted">{u.lastWatchedAt ? `Last watched ${new Date(u.lastWatchedAt).toLocaleDateString()}` : 'Never watched on Plex'}</small>
                </div>
                <div className="row-actions">
                  <button type="button" className="pill pill-glass pill-sm pill-danger" onClick={() => void unshare(u.userId, u.username)}>Unshare on Plex</button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
