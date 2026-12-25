// What Muse 360 itself enforces about people: which libraries each person sees, what they may play, the devices
// they are signed in on, and the profiles in a household.
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type SelectHTMLAttributes } from 'react';
import { ago, api, useApi } from '../api.ts';
import { canDo, signOut as signOutHere, useMe } from '../auth.tsx';
import { clearSessionOfflineCaches } from '../music-offline.ts';
import { toast } from '../library.ts';
import { useFocusBack } from '../ui.tsx';
import { Empty, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from '../settings-primitives.tsx';
import { Face } from '../history.tsx';
import { squareImage } from './shared.ts';

/** Every rating a limit can be set to (the server's list, access.ts). */
export const RATINGS: readonly string[] = ['G', 'PG', 'PG-13', 'R', 'NC-17', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA'];

/** A person's playback rules as stored: a rule that is absent allows. */
export type Playback = { play?: boolean; remote?: boolean; transcode?: boolean; download?: boolean; maxStreams?: number; maxRemoteBitrateKbps?: number; schedule?: { days: number[]; from: string; to: string }[] };
type Library = { id: string; name: string; kind: string };
type Limited = { id: string; username: string; roles: string[]; ratingCap: string | null; libraryIds: string[] | null; parentId: string | null; playback: Playback; parental?: Parental };

const QUALITY: [number, string][] = [[20000, '20 Mbps (1080p, high)'], [12000, '12 Mbps'], [8000, '8 Mbps (1080p)'], [4000, '4 Mbps (720p)'], [2000, '2 Mbps']];

type Parental = { allowUnrated?: boolean; blockedTags?: string[]; allowedTags?: string[] };
type Hours = { days: number[]; from: string; to: string };
type RatingSystems = { us: string[]; systems: { country: string; name: string; ratings: string[] }[] };

/** How a limit reads: "PG-13", or "12 (GB)" for one in another country's system (stored as "GB:12"). */
const capText = (cap: string) => (cap[2] === ':' ? `${cap.slice(3)} (${cap.slice(0, 2)})` : cap);

/**
 * Every rating a limit can be set to: US ones, then each other country's. A stored one this list lacks is still shown.
 * `within` is the limit of the person setting it: nothing looser is offered, since the server would refuse it.
 */
function RatingSelect({ within, ...select }: { within?: string | null } & SelectHTMLAttributes<HTMLSelectElement>) {
  const { data } = useApi<RatingSystems>(within ? `/ratings?within=${encodeURIComponent(within)}` : '/ratings');
  const value = typeof select.value === 'string' && select.value ? select.value : null;
  const us = within ? RATINGS.filter((r) => data?.us.includes(r)) : RATINGS;
  const known = value && (us.includes(value) || data?.systems.some((s) => s.ratings.some((r) => `${s.country}:${r}` === value)));
  return (
    // Keyed on the list arriving: the choices change then, and a select keeps showing the right one only if it starts again.
    <select key={data ? 'ready' : 'loading'} {...select}>
      {/* Under a limited holder a profile with nothing stored is held to the holder's limit; say so, not the first rating in the list. */}
      {(!within || select.value === '') && <option value="">{within ? `Same as your account (${capText(within)})` : 'No limit'}</option>}
      {value && !known && <option value={value}>{capText(value)}</option>}
      {us.length > 0 && <optgroup label="United States">{us.map((r) => <option key={r}>{r}</option>)}</optgroup>}
      {data?.systems.map((s) => (
        <optgroup key={s.country} label={s.name}>
          {[...new Set(s.ratings)].map((r) => <option key={r} value={`${s.country}:${r}`}>{capText(`${s.country}:${r}`)}</option>)}
        </optgroup>
      ))}
    </select>
  );
}

const tagList = (text: string) => [...new Set(text.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean))];

/** The rows that decide which titles someone sees: a rating limit, unrated titles, and tags. */
function SeeRows({ cap, parental, account, save }: {
  cap: string | null; parental: Parental | undefined;
  /** For a managed profile: its account holder's own limit and whether the holder sees unrated titles. Both bind the profile. */
  account?: { cap: string | null; allowUnrated: boolean };
  save: (change: { ratingCap?: string | null; parental?: object }) => void;
}) {
  // The holder's limit hides unrated titles for the whole account unless the holder lets them through.
  const unratedHidden = !!account?.cap && !account.allowUnrated;
  const tags = (key: 'blockedTags' | 'allowedTags', label: string, hint: string) => {
    const now = (parental?.[key] ?? []).join(', ');
    return (
      <SettingRow label={label} hint={hint}
        control={(ids) => (
          <input {...ids} key={now} defaultValue={now} placeholder="None" autoComplete="off" maxLength={600}
            onBlur={(e) => { const next = tagList(e.target.value); if (next.join(', ') !== now) save({ parental: { [key]: next.length ? next : null } }); else e.target.value = now; }} />
        )} />
    );
  };
  return (
    <>
      <SettingRow label="Highest rating" hint={cap ? 'Titles rated above this are hidden, and can’t be opened by link. A title is judged by its rating in the country you pick, or its US rating when that country hasn’t rated it.' : undefined}
        control={(ids) => (
          <RatingSelect {...ids} within={account?.cap} value={cap ?? ''} onChange={(e) => save({ ratingCap: e.target.value || null })} />
        )} />
      {cap && <SettingSwitch label="Show titles with no rating"
        hint={unratedHidden ? 'Your own account hides titles with no rating, so this profile does too. To change it, turn this on for your own profile first.' : 'When off, a film or show that has no rating is hidden.'}
        checked={!unratedHidden && !!parental?.allowUnrated} disabled={unratedHidden} onChange={(on) => save({ parental: { allowUnrated: on || null } })} />}
      {tags('blockedTags', 'Hide titles tagged', 'Tags you put on films and shows in your library, separated by commas. While a tag is set here or below, requests, suggestions and movie night are turned off for them, because those pages can’t check tags.')}
      {tags('allowedTags', 'Only show titles tagged', 'Leave empty to show everything the rules above allow. With a tag here, music is turned off too.')}
    </>
  );
}

const DAYS: [number, string, string][] = [[1, 'Mo', 'Monday'], [2, 'Tu', 'Tuesday'], [3, 'We', 'Wednesday'], [4, 'Th', 'Thursday'], [5, 'Fr', 'Friday'], [6, 'Sa', 'Saturday'], [0, 'Su', 'Sunday']];
// An end before the start runs past midnight into the next day (the server reads it the same way).
const hoursOk = (w: Hours) => w.days.length > 0 && !!w.from && !!w.to && w.from !== w.to;

/** The hours someone may play in. Saved as soon as every row makes sense; a half-edited row waits. */
function HoursEditor({ who, value, save }: { who: string; value: Hours[] | null | undefined; save: (schedule: Hours[] | null) => void }) {
  const stored = JSON.stringify(value ?? null);
  const [rows, setRows] = useState<Hours[] | null>(value ?? null);
  useEffect(() => setRows(JSON.parse(stored) as Hours[] | null), [stored]);
  const change = (next: Hours[] | null) => {
    const kept = next?.length ? next : null;
    setRows(kept);
    if (!kept || kept.every(hoursOk)) save(kept);
  };
  const withPart = (i: number, part: Partial<Hours>) => rows!.map((w, n) => (n === i ? { ...w, ...part } : w));
  const edit = (i: number, part: Partial<Hours>) => change(withPart(i, part));
  // A time is typed a part at a time: keep it here, and save when the box is left.
  const typing = (i: number, part: Partial<Hours>) => setRows(withPart(i, part));
  return (
    <>
      <SettingRow label="Hours" hint={rows ? 'Nothing plays outside these hours, by this server’s clock. An end earlier than the start runs past midnight into the next morning.' : undefined}
        control={(ids) => (
          <select {...ids} value={rows ? 'set' : 'any'} onChange={(e) => change(e.target.value === 'any' ? null : [{ days: [0, 1, 2, 3, 4, 5, 6], from: '07:00', to: '20:00' }])}>
            <option value="any">Any time</option>
            <option value="set">Only at set hours</option>
          </select>
        )} />
      {rows && (
        <div className="setting-nested" role="group" aria-label={`Hours ${who} can play`}>
          {rows.map((w, i) => (
            <div className="hours-row" key={i}>
              <div className="chips hours-days" role="group" aria-label="Days">
                {DAYS.map(([d, short, long]) => (
                  <button type="button" key={d} aria-pressed={w.days.includes(d)} aria-label={long} title={long}
                    onClick={() => edit(i, { days: w.days.includes(d) ? w.days.filter((x) => x !== d) : [...w.days, d] })}>{short}</button>
                ))}
              </div>
              <input type="time" aria-label="From" value={w.from} onChange={(e) => typing(i, { from: e.target.value })} onBlur={() => change(rows)} />
              <span className="muted">to</span>
              <input type="time" aria-label="Until" value={w.to === '24:00' ? '00:00' : w.to} onChange={(e) => typing(i, { to: e.target.value })} onBlur={() => change(rows)} />
              <button type="button" className="pill pill-glass pill-sm" aria-label="Remove these hours" onClick={() => change(rows.filter((_, n) => n !== i))}>Remove</button>
            </div>
          ))}
          {!rows.every(hoursOk) && <p className="settings-note" role="status">Pick at least one day, and an end that is not the same as the start. Not saved yet.</p>}
          {rows.length < 14 && <div><button type="button" className="pill pill-glass pill-sm" onClick={() => change([...rows, { days: [6, 0], from: '08:00', to: '21:00' }])}>Add more hours</button></div>}
        </div>
      )}
    </>
  );
}

/** Inside a person on the People page: the libraries they can see and what they may play. */
export function PersonAccess({ u, patch }: { u: Limited; patch: (body: object) => Promise<void> }) {
  const rules = u.playback ?? {};
  const see = <SeeRows cap={u.ratingCap} parental={u.parental} save={(change) => void patch(change)} />;
  const hours = <HoursEditor who={u.username} value={rules.schedule} save={(schedule) => void patch({ playback: { schedule } })} />;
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
        <div className="settings-list">{see}{hours}</div>
        <p className="settings-note">A profile also sees only the libraries its account sees, and plays under its account’s rules. Change those on the account.</p>
      </>
    );
  }
  return <AccessRows who={u.username} libraryIds={u.libraryIds} rules={rules} see={see} hours={hours} patch={patch} />;
}

/** The libraries and playback rules of a person, or of whoever signs in uninvited (`DefaultAccess`). `patch` takes what changed. */
function AccessRows({ who, libraryIds, rules, see, hours, patch }: {
  who: string; libraryIds: string[] | null; rules: Playback; see?: ReactNode; hours: ReactNode; patch: (body: object) => Promise<void>;
}) {
  const { data: libraries, error: librariesError } = useApi<Library[]>('/libraries');
  // The switches act on what was last chosen here, not on what the server last sent: two quick changes must not undo each other.
  const [chosen, setChosen] = useState(libraryIds);
  useEffect(() => setChosen(libraryIds), [libraryIds?.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const choose = (ids: string[] | null) => { setChosen(ids); void patch(ids ? { libraryIds: ids } : { libraryAccess: 'all' }); };
  // A rule is stored only when it forbids or limits; null removes it.
  const allow = (key: 'play' | 'remote' | 'transcode' | 'download') => (on: boolean) => void patch({ playback: { [key]: on ? null : false } });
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
          <div className="setting-nested" role="group" aria-label={`Libraries ${who} can see`}>
            {libraries.map((l) => (
              <SettingSwitch key={l.id} label={l.name} checked={chosen.includes(l.id)}
                onChange={(on) => choose(on ? [...chosen, l.id] : chosen.filter((id) => id !== l.id))} />
            ))}
          </div>
        )}
        {see}
      </div>
      {librariesError && !libraries && <p className="settings-note">Couldn’t load the libraries, so this can’t be changed right now.</p>}
      {chosen && libraries && !libraries.length && <p className="settings-note">There are no libraries yet. Add one under Libraries.</p>}

      <h4 className="settings-subhead">Playback</h4>
      <div className="settings-list">
        <SettingSwitch label="Play movies, shows and music" checked={rules.play !== false} onChange={allow('play')} />
        <SettingSwitch label="Play away from home" hint="Away is anywhere outside your home network." checked={rules.remote !== false} disabled={rules.play === false} onChange={allow('remote')} />
        {hours}
        <SettingSwitch label="Convert files their device can’t play" hint="Converting uses this server’s processor. When off, they can only play files as they are." checked={rules.transcode !== false} disabled={rules.play === false} onChange={allow('transcode')} />
        <SettingSwitch label="Download music to play offline" checked={rules.download !== false} disabled={rules.play === false} onChange={allow('download')} />
        <SettingRow label="Streams at once" hint="Up to 10. Counted across their profiles, with what they are watching on Plex, Jellyfin or Emby."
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

/** Sign-in settings: what an account starts with when nobody invited it. */
export function DefaultAccess() {
  type Defaults = { libraryIds: string[] | null; playback: Playback };
  const { data, error, reload } = useApi<Defaults>('/settings/sign-in-defaults');
  const [now, setNow] = useState<Defaults>();
  // The server takes the whole choice each time, so changes build on each other here and are sent one after another.
  // `stored` is what it last said it has: shown again when the last change of a run could not be saved.
  const latest = useRef<Defaults>(undefined);
  const stored = useRef<Defaults>(undefined);
  const sending = useRef(Promise.resolve());
  useEffect(() => { if (data) { latest.current = stored.current = data; setNow(data); } }, [data]);
  const patch = (body: { libraryIds?: string[]; libraryAccess?: 'all'; playback?: object }) => {
    const was = latest.current!;
    const playback = Object.fromEntries(Object.entries({ ...was.playback, ...body.playback }).filter(([, v]) => v !== null)) as Playback;
    const next = { libraryIds: body.libraryAccess === 'all' ? null : body.libraryIds ?? was.libraryIds, playback };
    latest.current = next;
    setNow(next);
    return (sending.current = sending.current.then(async () => {
      try { stored.current = await api<Defaults>('/settings/sign-in-defaults', { method: 'PUT', json: next }); } catch (e) {
        toast((e as Error).message);
        if (latest.current === next) { latest.current = stored.current; setNow(stored.current); } // a later change is on its way with this one in it
      }
    }));
  };
  return (
    <Panel title="New accounts" lede="What someone starts with when they sign in for the first time without an invitation, through Plex, Jellyfin, Emby or single sign-on, or when you bring people in from those servers. People already here don’t change.">
      {!now ? error && <LoadError what="these settings" error={error} retry={reload} />
        : <AccessRows who="new accounts" libraryIds={now.libraryIds} rules={now.playback} patch={patch}
            hours={<HoursEditor who="new accounts" value={now.playback.schedule} save={(schedule) => void patch({ playback: { schedule } })} />} />}
    </Panel>
  );
}

// ---------- Devices ----------
type Device = { id: string; kind: 'browser' | 'app'; name: string; platform: string | null; version: string | null; userId: string; username: string; address: string | null; createdAt: string; lastSeenAt: string; current: boolean };
type SignIn = { id: string; at: string; kind: 'sign-in' | 'sign-in-failed' | 'sign-out' | 'signed-out'; device: string | null; address: string | null; userId: string | null; username: string | null };

const PLATFORM: Record<string, string> = { ios: 'iPhone app', ipados: 'iPad app', android: 'Android app', tvos: 'Apple TV app', androidtv: 'Android TV app', firetv: 'Fire TV app' };
const SIGN_IN: Record<SignIn['kind'], [string, 'ok' | 'bad' | 'muted' | 'warn']> = {
  'sign-in': ['Signed in', 'ok'], 'sign-in-failed': ['Sign-in failed', 'bad'], 'sign-out': ['Signed out', 'muted'], 'signed-out': ['Signed out from Devices', 'warn'],
};

function DeviceRow({ d, owner, reload }: { d: Device; owner?: string; reload: () => void }) {
  const [renaming, setRenaming] = useState(false);
  useFocusBack(renaming);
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

type Asking = { userCode: string; deviceName: string; platform: string; address: string | null };

/** Sign in a TV or other app by the code it shows: type the code, see which device is asking, then allow it or not. */
function DeviceSignIn({ reload }: { reload: () => void }) {
  // A QR code on the TV opens this page with the code already in the address.
  const fromLink = new URLSearchParams(location.hash.split('?')[1] ?? '').get('code') ?? '';
  const [code, setCode] = useState(fromLink);
  const [asking, setAsking] = useState<Asking | null>(null);
  // The device that is asking takes focus once, when it appears, so it is read out and its two buttons come next.
  const askingRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (asking) askingRef.current?.focus(); }, [!!asking]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false);
  const send = async <T,>(what: 'check' | 'approve' | 'refuse', userCode: string) => {
    setBusy(true);
    try { return await api<T>(`/devices/sign-in/${what}`, { method: 'POST', json: { userCode } }); }
    catch (e) { toast((e as Error).message); return undefined; }
    finally { setBusy(false); }
  };
  const check = async (e?: FormEvent) => {
    e?.preventDefault();
    const found = await send<Omit<Asking, 'userCode'>>('check', code);
    if (found) setAsking({ ...found, userCode: code });
    else if (fromLink) history.replaceState(null, '', '#/settings?s=devices'); // a code that did not work is not tried again on every reload
  };
  useEffect(() => { if (fromLink) void check(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const decide = async (what: 'approve' | 'refuse') => {
    if (!asking) return;
    const done = await send<{ deviceName: string }>(what, asking.userCode);
    if (done) toast(what === 'approve' ? `${done.deviceName} is signed in.` : `${done.deviceName} was not signed in.`);
    setAsking(null);
    setCode('');
    if (fromLink) history.replaceState(null, '', '#/settings?s=devices'); // the code is spent: a reload should not look it up again
    reload();
  };
  return (
    <Panel title="Sign in a TV or app" lede="Open Muse 360 on the device, choose to sign in with a code, then type the code it shows here.">
      {asking ? (
        <div className="row device-asking" role="group" aria-label="Device asking to sign in" tabIndex={-1} ref={askingRef}>
          <div className="row-main">
            <span className="row-title">{asking.deviceName}<StatusPill tone="info">{asking.userCode.toUpperCase()}</StatusPill></span>
            <small className="muted">{[PLATFORM[asking.platform] ?? 'App', asking.address && `Asking from ${asking.address}`].filter(Boolean).join(' · ')}</small>
            <small className="muted">Check that the device in front of you shows this code. It will be signed in as you, on the profile you’re using now, so only continue if you started this yourself.</small>
          </div>
          <div className="row-actions">
            <button type="button" className="pill pill-white pill-sm" disabled={busy} onClick={() => decide('approve')}>Sign it in</button>
            <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => decide('refuse')}>Don’t sign in</button>
          </div>
        </div>
      ) : (
        <form onSubmit={check}>
          <SettingRow label="Code on the device" hint="Eight letters and numbers. It works for ten minutes."
            control={(ids) => (
              <span className="device-code">
                <input {...ids} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="ABCD-2345" maxLength={16} autoComplete="off" autoCapitalize="characters" spellCheck={false} inputMode="text" />
                <button className="pill pill-white pill-sm" disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length < 8}>Find device</button>
              </span>
            )} />
        </form>
      )}
    </Panel>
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
      <DeviceSignIn reload={reload} />
      {others.size > 0 && (
        <Panel title={admin ? 'Everyone else' : 'Your profiles'} lede={admin ? 'Devices other people are signed in on.' : 'Devices signed in to the profiles on your account.'}>
          {[...others].map(([userId, list]) => (
            <section key={userId} className="device-group">
              <header>
                <Face name={list[0]!.username} avatar={null} size={24} />
                <h4>{list[0]!.username}</h4>
                {admin && <button type="button" className="pill pill-glass pill-sm pill-danger" aria-label={`Sign ${list[0]!.username} out everywhere`} onClick={() => signOutEverywhere(userId, list[0]!.username)}>Sign out everywhere</button>}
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
type Profile = { id: string; name: string; avatar: string | null; hasPin: boolean; managed: boolean; ratingCap: string | null; current: boolean; parental?: Parental; schedule?: Hours[] | null };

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
  useFocusBack(!!asking);
  useFocusBack(adding);
  const me = useMe();
  if (!me) return <Panel title="Profiles" bare><Empty>Profiles are available once Muse 360 has accounts. Add yourself under People first.</Empty></Panel>;
  if (!data) return error ? <Panel title="Who’s watching?" bare><LoadError what="profiles" error={error} retry={reload} /></Panel> : null;
  const current = data.find((p) => p.current);
  const own = data.find((p) => !p.managed); // the account's own profile: its limits bind the others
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
                aria-label={[p.name, p.current ? 'in use' : null, !p.current && p.ratingCap ? `up to ${capText(p.ratingCap)}` : null, !p.current && p.hasPin ? 'needs a PIN' : null].filter(Boolean).join(', ')}
                onClick={() => (needs(p) ? setAsking(p) : void enter(p))}>
                <Face name={p.name} avatar={p.avatar} size={72} />
                <span className="profile-name">{p.name}</span>
                <small className="muted">{p.current ? 'In use' : [p.ratingCap && `Up to ${capText(p.ratingCap)}`, p.hasPin && 'PIN'].filter(Boolean).join(' · ') || ' '}</small>
              </button>
            </li>
          ))}
        </ul>
        {asking && (
          <form key={`${asking.id}:${tries}`} className="settings-subcard profile-proof" onSubmit={(e) => { e.preventDefault(); const v = String(new FormData(e.currentTarget).get('proof') ?? ''); void enter(asking, needs(asking) === 'pin' ? { pin: v } : { password: v }); }}>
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
          actions={!adding && <button className="pill pill-white" onClick={() => setAdding(true)}>Add a profile</button>}>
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
                    control={(ids) => <RatingSelect {...ids} name="ratingCap" within={own?.ratingCap} defaultValue={own?.ratingCap ?? ''} />} />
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
                    <small className="muted">{[p.ratingCap ? `Up to ${capText(p.ratingCap)}` : 'No rating limit', p.schedule?.length && 'Set hours', p.hasPin ? 'Has a PIN' : 'No PIN'].filter(Boolean).join(' · ')}</small>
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
                          <SeeRows cap={p.ratingCap} parental={p.parental} account={own && { cap: own.ratingCap, allowUnrated: !!own.parental?.allowUnrated }} save={(change) => void patch(p, change)} />
                          <HoursEditor who={p.name} value={p.schedule} save={(schedule) => void patch(p, { schedule })} />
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
