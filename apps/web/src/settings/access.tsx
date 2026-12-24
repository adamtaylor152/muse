// What Muse 360 itself enforces about people: which libraries each person sees, what they may play, the devices
// they are signed in on, and the profiles in a household.
import { useEffect, useState, type FormEvent } from 'react';
import { ago, api, useApi } from '../api.ts';
import { canDo, signOut as signOutHere, useMe } from '../auth.tsx';
import { clearSessionOfflineCaches } from '../music-offline.ts';
import { toast } from '../library.ts';
import { Empty, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from '../settings-primitives.tsx';
import { Face } from '../history.tsx';
import { squareImage } from './shared.ts';

/** Every rating a limit can be set to (the server's list, access.ts). */
export const RATINGS: readonly string[] = ['G', 'PG', 'PG-13', 'R', 'NC-17', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA'];

/** A person's playback rules as stored: a rule that is absent allows. */
export type Playback = { play?: boolean; remote?: boolean; transcode?: boolean; download?: boolean; maxStreams?: number; maxRemoteBitrateKbps?: number };
type Library = { id: string; name: string; kind: string };
type Limited = { id: string; username: string; roles: string[]; ratingCap: string | null; libraryIds: string[] | null; parentId: string | null; playback: Playback };

const QUALITY: [number, string][] = [[20000, '20 Mbps (1080p, high)'], [12000, '12 Mbps'], [8000, '8 Mbps (1080p)'], [4000, '4 Mbps (720p)'], [2000, '2 Mbps']];

/** A rating limit, including one this page does not list (set from an app or the API). */
function RatingOptions({ value }: { value: string | null }) {
  return (
    <>
      <option value="">No limit</option>
      {value && !RATINGS.includes(value) && <option>{value}</option>}
      {RATINGS.map((r) => <option key={r}>{r}</option>)}
    </>
  );
}

/** Inside a person on the People page: the libraries they can see and what they may play. */
export function PersonAccess({ u, patch }: { u: Limited; patch: (body: object) => Promise<void> }) {
  const { data: libraries, error: librariesError } = useApi<Library[]>('/libraries');
  // The switches act on what was last chosen here, not on what the server last sent: two quick changes must not undo each other.
  const [chosen, setChosen] = useState(u.libraryIds);
  useEffect(() => setChosen(u.libraryIds), [u.libraryIds?.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const choose = (ids: string[] | null) => { setChosen(ids); void patch(ids ? { libraryIds: ids } : { libraryAccess: 'all' }); };
  const rules = u.playback ?? {};
  // A rule is stored only when it forbids or limits; null removes it.
  const allow = (key: 'play' | 'remote' | 'transcode' | 'download') => (on: boolean) => void patch({ playback: { [key]: on ? null : false } });
  const rating = (
    <SettingRow label="Highest rating" hint={u.ratingCap ? 'Titles rated above this, or with no rating, are hidden and can’t be opened by link.' : undefined}
      control={(ids) => (
        <select {...ids} value={u.ratingCap ?? ''} onChange={(e) => void patch({ ratingCap: e.target.value || null })}>
          <RatingOptions value={u.ratingCap} />
        </select>
      )} />
  );
  if (u.roles.includes('admin')) {
    return (
      <>
        <h4 className="settings-subhead">What they can see</h4>
        <p className="settings-note">Someone with full control sees every library and title, and has no playback limits.</p>
      </>
    );
  }
  if (u.parentId) {
    return (
      <>
        <h4 className="settings-subhead">What they can see</h4>
        <div className="settings-list">{rating}</div>
        <p className="settings-note">A profile sees the libraries its account sees and plays under its account’s rules. Change those on the account.</p>
      </>
    );
  }
  const setStreams = (box: HTMLInputElement) => {
    const text = box.value.trim();
    const n = Number(text);
    const next = text === '' ? undefined : n;
    box.value = String(rules.maxStreams ?? ''); // shows what is stored; a saved change comes back with the reload
    if (next === rules.maxStreams) return;
    if (next !== undefined && !(Number.isInteger(n) && n >= 1 && n <= 10)) return toast('Choose 1 to 10 streams, or leave it empty for no limit.');
    void patch({ playback: { maxStreams: next ?? null } });
  };
  return (
    <>
      <h4 className="settings-subhead">What they can see</h4>
      <div className="settings-list">
        <SettingRow label="Libraries" hint={chosen ? 'Titles in other libraries are hidden everywhere: browsing, search, links and playback.' : undefined}
          control={(ids) => (
            <select {...ids} value={chosen ? 'selected' : 'all'} disabled={!libraries} onChange={(e) => choose(e.target.value === 'all' ? null : libraries!.map((l) => l.id))}>
              <option value="all">Every library, and new ones</option>
              <option value="selected">Only the libraries turned on</option>
            </select>
          )} />
        {chosen && !!libraries?.length && (
          <div className="setting-nested" role="group" aria-label={`Libraries ${u.username} can see`}>
            {libraries.map((l) => (
              <SettingSwitch key={l.id} label={l.name} checked={chosen.includes(l.id)}
                onChange={(on) => choose(on ? [...chosen, l.id] : chosen.filter((id) => id !== l.id))} />
            ))}
          </div>
        )}
        {rating}
      </div>
      {librariesError && !libraries && <p className="settings-note">Couldn’t load the libraries, so this can’t be changed right now.</p>}
      {chosen && libraries && !libraries.length && <p className="settings-note">There are no libraries yet. Add one under Libraries.</p>}

      <h4 className="settings-subhead">Playback</h4>
      <div className="settings-list">
        <SettingSwitch label="Play movies, shows and music" checked={rules.play !== false} onChange={allow('play')} />
        <SettingSwitch label="Play away from home" hint="Away is anywhere outside your home network." checked={rules.remote !== false} disabled={rules.play === false} onChange={allow('remote')} />
        <SettingSwitch label="Convert files their device can’t play" hint="Converting uses this server’s processor. When off, they can only play files as they are." checked={rules.transcode !== false} disabled={rules.play === false} onChange={allow('transcode')} />
        <SettingSwitch label="Download music to play offline" checked={rules.download !== false} disabled={rules.play === false} onChange={allow('download')} />
        <SettingRow label="Streams at once" hint="Up to 10. Counted across their profiles."
          control={(ids) => (
            <input {...ids} type="number" min={1} max={10} step={1} placeholder="No limit" defaultValue={rules.maxStreams ?? ''} key={rules.maxStreams ?? 'none'}
              onBlur={(e) => setStreams(e.target)} />
          )} />
        <SettingRow label="Best quality away from home" hint={rules.maxRemoteBitrateKbps && rules.transcode === false ? 'With converting off, titles above this can’t be played away from home.' : undefined}
          control={(ids) => (
            <select {...ids} value={rules.maxRemoteBitrateKbps ?? ''} disabled={rules.play === false || rules.remote === false}
              onChange={(e) => void patch({ playback: { maxRemoteBitrateKbps: Number(e.target.value) || null } })}>
              <option value="">No limit</option>
              {rules.maxRemoteBitrateKbps && !QUALITY.some(([k]) => k === rules.maxRemoteBitrateKbps) && <option value={rules.maxRemoteBitrateKbps}>{rules.maxRemoteBitrateKbps / 1000} Mbps</option>}
              {QUALITY.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          )} />
      </div>
    </>
  );
}

// ---------- Devices ----------
type Device = { id: string; kind: 'browser' | 'app'; name: string; platform: string | null; version: string | null; userId: string; username: string; address: string | null; createdAt: string; lastSeenAt: string; current: boolean };
type SignIn = { id: string; at: string; kind: 'sign-in' | 'sign-in-failed' | 'sign-out' | 'signed-out'; device: string | null; address: string | null; userId: string | null; username: string | null };

const PLATFORM: Record<string, string> = { ios: 'iPhone or iPad app', android: 'Android app', tvos: 'Apple TV app', androidtv: 'Android TV app' };
const SIGN_IN: Record<SignIn['kind'], [string, 'ok' | 'bad' | 'muted' | 'warn']> = {
  'sign-in': ['Signed in', 'ok'], 'sign-in-failed': ['Sign-in failed', 'bad'], 'sign-out': ['Signed out', 'muted'], 'signed-out': ['Signed out from Devices', 'warn'],
};

function DeviceRow({ d, owner, reload }: { d: Device; owner?: string; reload: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const rename = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get('name') ?? '').trim();
    if (name && name !== d.name) await api(`/devices/${d.id}`, { method: 'PATCH', json: { name } }).catch((err: Error) => toast(err.message));
    setRenaming(false);
    reload();
  };
  const signOut = async () => {
    if (!confirm(d.current ? 'Sign out of this device? You’ll need to sign in again.' : `Sign out ${d.name}? It will need to sign in again.`)) return;
    try {
      // This device: the usual sign-out, which also clears what this browser kept for the person.
      if (d.current) return await signOutHere();
      await api(`/devices/${d.id}`, { method: 'DELETE' });
      reload();
    } catch (e) { toast((e as Error).message); }
  };
  return (
    <li className="row">
      <div className="row-main">
        {renaming ? (
          <form className="device-rename" onSubmit={rename}>
            <input name="name" defaultValue={d.name} maxLength={60} aria-label={`Name for ${d.name}`} autoFocus />
            <button className="pill pill-white pill-sm">Save</button>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => setRenaming(false)}>Cancel</button>
          </form>
        ) : (
          <span className="row-title">{d.name}{d.current && <StatusPill tone="info">This device</StatusPill>}</span>
        )}
        <small className="muted">
          {[owner, d.kind === 'browser' ? 'Web browser' : PLATFORM[d.platform ?? ''] ?? 'App', `Last used ${ago(d.lastSeenAt)}`, d.address, `Signed in ${new Date(d.createdAt).toLocaleDateString()}`].filter(Boolean).join(' · ')}
        </small>
      </div>
      {!renaming && (
        <div className="row-actions">
          <button type="button" className="pill pill-glass pill-sm" onClick={() => setRenaming(true)} aria-label={`Rename ${d.name}`}>Rename</button>
          <button type="button" className="pill pill-glass pill-sm pill-danger" onClick={signOut} aria-label={`Sign out ${d.name}`}>Sign out</button>
        </div>
      )}
    </li>
  );
}

export function Devices() {
  const me = useMe();
  const admin = !!me && canDo(me, 'admin');
  const { data, error, reload } = useApi<Device[]>(admin ? '/devices?all=true' : '/devices');
  const { data: log } = useApi<SignIn[]>(admin ? '/activity/sign-ins?limit=50' : null);
  if (!me) return <Panel title="Devices" bare><Empty>Devices are listed once Muse 360 has accounts. Add yourself under People first.</Empty></Panel>;
  const mine = data?.filter((d) => d.userId === me.id) ?? [];
  // Everyone else's, a person at a time, in the order they were last here.
  const others = new Map<string, Device[]>();
  for (const d of data ?? []) if (d.userId !== me.id) others.set(d.userId, [...(others.get(d.userId) ?? []), d]);
  const signOutEverywhere = async (userId: string, name: string) => {
    if (!confirm(`Sign ${name} out of every device, on every profile of theirs? Anything they are playing stops, and they’ll need to sign in again.`)) return;
    try { await api(`/users/${userId}/sign-out`, { method: 'POST' }); reload(); } catch (e) { toast((e as Error).message); }
  };
  return (
    <>
      <Panel title="Your devices" bare lede="Every browser and app signed in as you. If you don’t recognise one, sign it out and change your password.">
        {mine.length ? <ul className="rows">{mine.map((d) => <DeviceRow key={d.id} d={d} reload={reload} />)}</ul>
          : error && !data ? <LoadError what="devices" error={error} retry={reload} />
            : data ? <Empty>You’re using a key or an app sign-in that isn’t listed as a device.</Empty> : null}
        {mine.length > 0 && <p className="settings-note">If you don’t recognise one, sign it out and change your password.</p>}
      </Panel>
      {others.size > 0 && (
        <Panel title={admin ? 'Everyone else' : 'Your profiles'} lede={admin ? 'Devices other people are signed in on.' : 'Devices signed in to the profiles on your account.'}>
          {[...others].map(([userId, list]) => (
            <section key={userId} className="device-group">
              <header>
                <Face name={list[0]!.username} avatar={null} size={24} />
                <h4>{list[0]!.username}</h4>
                {admin && <button type="button" className="pill pill-glass pill-sm pill-danger" onClick={() => signOutEverywhere(userId, list[0]!.username)}>Sign out everywhere</button>}
              </header>
              <ul className="rows">{list.map((d) => <DeviceRow key={d.id} d={d} reload={reload} />)}</ul>
            </section>
          ))}
        </Panel>
      )}
      {admin && log && (
        <Panel title="Sign-in history" lede="The last 50 sign-ins, sign-outs and wrong passwords. Kept for 90 days.">
          {log.length ? (
            <ul className="rows sign-ins">
              {log.map((e) => (
                <li key={e.id} className="row">
                  <div className="row-main">
                    <span className="row-title">{e.username ?? 'No such account'}<StatusPill tone={SIGN_IN[e.kind][1]}>{SIGN_IN[e.kind][0]}</StatusPill></span>
                    <small className="muted">{[e.device, e.address].filter(Boolean).join(' · ') || 'No details'}</small>
                  </div>
                  <time className="muted" dateTime={e.at} title={new Date(e.at).toLocaleString()}>{ago(e.at)}</time>
                </li>
              ))}
            </ul>
          ) : <Empty>Nothing yet. Sign-ins show here from now on.</Empty>}
        </Panel>
      )}
    </>
  );
}

// ---------- Profiles ----------
type Profile = { id: string; name: string; avatar: string | null; hasPin: boolean; managed: boolean; ratingCap: string | null; current: boolean };

/** Asks for digits only, hidden as they are typed. */
/** `one-time-code` keeps password managers from offering to save a PIN as the account's password. */
const pinInput = { type: 'password', inputMode: 'numeric', pattern: '\\d{4,8}', maxLength: 8, autoComplete: 'one-time-code', title: '4 to 8 digits' } as const;

export function Profiles() {
  const { data, error, reload } = useApi<Profile[]>('/profiles');
  const [asking, setAsking] = useState<Profile>();
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [tries, setTries] = useState(0);
  const me = useMe();
  if (!me) return <Panel title="Profiles" bare><Empty>Profiles are available once Muse 360 has accounts. Add yourself under People first.</Empty></Panel>;
  if (!data) return error ? <Panel title="Who’s watching?" bare><LoadError what="profiles" error={error} retry={reload} /></Panel> : null;
  const current = data.find((p) => p.current);
  const holder = !current?.managed; // only the account holder manages profiles
  // Leaving a managed profile for the account's own needs its PIN, or the account password when it has none.
  const needs = (p: Profile) => (p.hasPin ? 'pin' : current?.managed && !p.managed ? 'password' : undefined);
  const enter = async (p: Profile, proof?: { pin?: string; password?: string }) => {
    setBusy(true);
    try {
      await api(`/profiles/${p.id}/switch`, { method: 'POST', json: proof ?? {} });
      await clearSessionOfflineCaches().catch(() => undefined); // what this browser kept belonged to the last profile
      location.hash = '#/';
      location.reload(); // and so did everything on screen
    } catch (e) {
      toast((e as Error).message);
      setTries((n) => n + 1); // empties the box for another try
      setBusy(false);
    }
  };
  const patch = async (p: Profile, body: object) => {
    const ok = await api(`/profiles/${p.id}`, { method: 'PATCH', json: body }).then(() => true, (e: Error) => { toast(e.message); return false; });
    reload();
    return ok;
  };
  const remove = async (p: Profile) => {
    if (!confirm(`Remove ${p.name}? Their watch history and watchlist go with them.`)) return;
    try { await api(`/profiles/${p.id}`, { method: 'DELETE' }); reload(); } catch (e) { toast((e as Error).message); }
  };
  return (
    <>
      {data.length > 1 && (
      <Panel title="Who’s watching?" bare lede="Choose a profile to use this device as that person.">
        <ul className="profile-tiles">
          {data.map((p) => (
            <li key={p.id}>
              <button type="button" className="profile-tile" aria-current={p.current || undefined} disabled={busy || p.current}
                aria-label={[p.name, p.current ? 'in use' : null, !p.current && p.ratingCap ? `up to ${p.ratingCap}` : null, !p.current && p.hasPin ? 'needs a PIN' : null].filter(Boolean).join(', ')}
                onClick={() => (needs(p) ? setAsking(p) : void enter(p))}>
                <Face name={p.name} avatar={p.avatar} size={72} />
                <span className="profile-name">{p.name}</span>
                <small className="muted">{p.current ? 'In use' : [p.ratingCap && `Up to ${p.ratingCap}`, p.hasPin && 'PIN'].filter(Boolean).join(' · ') || ' '}</small>
              </button>
            </li>
          ))}
        </ul>
        {asking && (
          <form key={`${asking.id}:${tries}`} className="settings-subcard profile-proof" aria-live="polite" onSubmit={(e) => { e.preventDefault(); const v = String(new FormData(e.currentTarget).get('proof') ?? ''); void enter(asking, needs(asking) === 'pin' ? { pin: v } : { password: v }); }}>
            <label htmlFor="profile-proof">{needs(asking) === 'pin' ? `PIN for ${asking.name}` : `Account password, to leave ${current?.name ?? 'this profile'}`}</label>
            <div className="profile-proof-row">
              <input id="profile-proof" name="proof" required autoFocus {...(needs(asking) === 'pin' ? pinInput : { type: 'password', autoComplete: 'current-password' })} />
              <button className="pill pill-white" disabled={busy}>Continue</button>
              <button type="button" className="pill pill-glass" onClick={() => setAsking(undefined)}>Cancel</button>
            </div>
          </form>
        )}
      </Panel>
      )}

      {holder && (
        <Panel title="Manage profiles" bare={data.length === 1} lede="Add a profile for each person in your home. A profile signs in through your account, so it needs no password of its own."
          actions={!adding && <button className="pill pill-glass" onClick={() => setAdding(true)}>Add a profile</button>}>
          {adding && (
            <div className="settings-subcard">
              <form className="settings-stack" onSubmit={async (e) => {
                e.preventDefault();
                const v = new FormData(e.currentTarget);
                const pin = String(v.get('pin') ?? '');
                const ratingCap = String(v.get('ratingCap') ?? '');
                try {
                  await api('/profiles', { json: { name: String(v.get('name')).trim(), ...(ratingCap ? { ratingCap } : {}), ...(pin ? { pin } : {}) } });
                  setAdding(false);
                  reload();
                } catch (err) { toast((err as Error).message); }
              }}>
                <div className="settings-list">
                  <SettingRow label="Name" control={(ids) => <input {...ids} name="name" required maxLength={40} autoFocus autoComplete="off" />} />
                  <SettingRow label="Highest rating" hint="Titles rated above this, or with no rating, are hidden from the profile."
                    control={(ids) => <select {...ids} name="ratingCap" defaultValue=""><RatingOptions value={null} /></select>} />
                  <SettingRow label="PIN" hint="Optional. Asked for when someone switches to this profile."
                    control={(ids) => <input {...ids} name="pin" placeholder="4 to 8 digits" {...pinInput} />} />
                </div>
                <div className="settings-actions">
                  <button className="pill pill-white">Add profile</button>
                  <button type="button" className="pill pill-glass" onClick={() => setAdding(false)}>Cancel</button>
                </div>
              </form>
            </div>
          )}
          <ul className="members">
            {data.map((p) => (
              <li key={p.id} className="member">
                <button className="member-toggle" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? undefined : p.id)}>
                  <Face name={p.name} avatar={p.avatar} size={40} />
                  <span className="member-head">
                    <span className="row-title">{p.name}{!p.managed && <StatusPill tone="info">Your account</StatusPill>}</span>
                    <small className="muted">{[p.ratingCap ? `Up to ${p.ratingCap}` : 'No rating limit', p.hasPin ? 'Has a PIN' : 'No PIN'].join(' · ')}</small>
                  </span>
                  <span className="member-chevron" aria-hidden>›</span>
                </button>
                {open === p.id && (
                  <div className="settings-stack">
                    <div className="settings-list">
                      {p.managed && (
                        <>
                          <SettingRow label="Name" control={(ids) => (
                            <input {...ids} key={p.name} defaultValue={p.name} maxLength={40} onBlur={(e) => {
                              const box = e.target;
                              const name = box.value.trim();
                              if (name && name !== p.name) void patch(p, { name }).then((ok) => { if (!ok) box.value = p.name; });
                              else box.value = p.name;
                            }} />
                          )} />
                          <SettingRow label="Picture" control={(ids) => (
                            <>
                              <label className="pill pill-glass pill-sm file-pick">Change picture
                                <input {...ids} type="file" accept="image/*" aria-label={`Picture for ${p.name}`} onChange={async (e) => {
                                  const file = e.target.files?.[0];
                                  e.target.value = '';
                                  if (file) await squareImage(file).then((avatar) => patch(p, { avatar })).catch((err: Error) => toast(err.message));
                                }} />
                              </label>
                              {p.avatar && <button type="button" className="pill pill-glass pill-sm" onClick={() => patch(p, { avatar: null })}>Remove picture</button>}
                            </>
                          )} />
                          <SettingRow label="Highest rating" hint="Titles rated above this are hidden from the profile, and can’t be opened by link."
                            control={(ids) => (
                              <select {...ids} value={p.ratingCap ?? ''} onChange={(e) => void patch(p, { ratingCap: e.target.value || null })}>
                                <RatingOptions value={p.ratingCap} />
                              </select>
                            )} />
                        </>
                      )}
                      <SettingRow label="PIN" hint={p.managed ? 'Asked for when someone switches to this profile.' : 'Asked for when someone on another profile switches to yours. Without one, your account password is asked for.'}
                        control={(ids) => (
                          <form className="profile-pin" onSubmit={(e) => { e.preventDefault(); const form = e.currentTarget; void patch(p, { pin: String(new FormData(form).get('pin')) }).then(() => form.reset()); }}>
                            <input {...ids} name="pin" required placeholder={p.hasPin ? 'New PIN' : '4 to 8 digits'} {...pinInput} />
                            <button className="pill pill-glass pill-sm">{p.hasPin ? 'Change PIN' : 'Set PIN'}</button>
                            {p.hasPin && <button type="button" className="pill pill-glass pill-sm" onClick={() => patch(p, { pin: null })}>Remove PIN</button>}
                          </form>
                        )} />
                    </div>
                    {p.managed && <div className="settings-actions"><button type="button" className="pill pill-glass pill-danger" onClick={() => remove(p)}>Remove {p.name}</button></div>}
                  </div>
                )}
              </li>
            ))}
          </ul>
          {data.length === 1 && !adding && <p className="settings-note">Only you so far. Add a profile for a child with a rating limit, or for anyone who wants their own watch history.</p>}
        </Panel>
      )}
    </>
  );
}
