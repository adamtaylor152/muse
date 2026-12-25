import { useCallback, useEffect, useRef, useState } from 'react';
import { announce, api, useApi } from '../api.ts';
import { plexPopup, signOut, useMe } from '../auth.tsx';
import { toast } from '../library.ts';
import { clean, CopyBox, Form, Panel, SettingRow, SettingSwitch, StatusPill } from '../settings-primitives.tsx';
import { Face } from '../history.tsx';
import { OnboardingGuide } from '../plex-panel.tsx';
import { BrowserPush } from './notifications.tsx';

// ---------- Account ----------
function WatchlistSync() {
  const { data, setData } = useApi<{ available: boolean; plex: boolean; enabled: boolean }>('/me/watchlist');
  if (!data) return null;
  const toggle = async (enabled: boolean) => {
    setData({ ...data, enabled });
    await api('/me/watchlist', { method: 'PUT', json: { enabled } }).catch((e: Error) => { toast(e.message); setData(data); });
  };
  return (
    <SettingSwitch
      label="Ask for what I add to my watchlist"
      hint={`Each title is asked for once, with your usual approval and limits${data.plex ? ', and your watchlist is kept in step with your Plex watchlist' : '; sign in with Plex once to keep it in step with your Plex watchlist'}.`}
      checked={data.enabled} disabled={!data.available} onChange={(on) => void toggle(on)}
    />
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
    <>
      <h4 className="settings-subhead">Plex Home profiles</h4>
      <p className="settings-note">Switch this browser to someone else in your Plex Home, with their watchlist, history and limits.</p>
      <ul className="rows">
        {data.map((p) => (
          <li key={p.id} className="row">
            <Face name={p.name} avatar={p.thumb} size={32} />
            <div className="row-main">
              <span className="row-title">{p.name}{p.current && <StatusPill tone="info">In use</StatusPill>}</span>
              {(p.ratingCap || p.pin) && <small className="muted">{[p.ratingCap && `Up to ${p.ratingCap}`, p.pin && 'Has a PIN'].filter(Boolean).join(' · ')}</small>}
            </div>
            {!p.current && (
              <div className="row-actions">
                <button type="button" className="pill pill-glass pill-sm" disabled={busy} aria-label={`Switch to ${p.name}`}
                  onClick={() => (p.pin ? (setAsking(p), setPin('')) : void go(p))}>Switch</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {asking && (
        <form className="settings-subcard" onSubmit={(e) => { e.preventDefault(); void go(asking, pin); }}>
          <SettingRow label={`${asking.name}’s PIN`} hint="Four digits."
            control={(ids) => <input {...ids} type="password" inputMode="numeric" pattern="\d{4}" maxLength={4} autoComplete="off" autoFocus required value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />} />
          <div className="form-actions">
            <button className="pill pill-white" disabled={busy || pin.length !== 4}>Switch</button>
            <button type="button" className="pill pill-glass" onClick={() => setAsking(undefined)}>Cancel</button>
          </div>
        </form>
      )}
    </>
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
  const connected = data.connected && !data.expired;
  return (
    <>
      <SettingRow
        label="Trakt"
        state={connected ? 'Connected' : pending ? 'Waiting' : data.expired ? 'Expired' : 'Not connected'}
        hint={connected ? `Signed in as ${data.username}; your lists, recommendations and watchlist stay in step with Trakt.`
          : pending ? 'Waiting for you to approve the sign-in on Trakt.'
          : data.expired ? 'Trakt signed you out, so connect again to keep your lists and watchlist in step.'
          : 'Shows your Trakt lists and recommendations, and keeps your watchlist in step.'}
        control={(ids) => connected ? <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm pill-danger" onClick={() => void api('/me/trakt', { method: 'DELETE' }).then(reload, (e: Error) => toast(e.message))}>Disconnect Trakt</button>
          : pending ? <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" onClick={cancel}>Cancel</button>
          : <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" disabled={starting} onClick={() => void start()}>{starting ? 'Starting…' : 'Connect Trakt'}</button>}
      />
      {connected ? (
        <>
          <SettingSwitch label="Send what I watch to Trakt" hint="Films and episodes you finish on Plex or Jellyfin are added to your Trakt history, each once."
            checked={data.history || asking} onChange={(on) => on ? setAsking(true) : void setHistory(false)} />
          {asking && !data.history && (
            <div className="callout">
              <p>Send what you have already watched as well?</p>
              <div className="toolbar">
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void setHistory(true, false)}>From now on</button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void setHistory(true, true)}>Everything I’ve watched too</button>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setAsking(false)}>Cancel</button>
              </div>
            </div>
          )}
        </>
      ) : pending?.mode === 'pkce' ? (
        <div className="callout">
          <p>Finish signing in on Trakt in the window that opened. This page connects once you approve.</p>
          <div className="toolbar">
            <a href={pending.authUrl} target="_blank" rel="noreferrer" className="pill pill-glass pill-sm">Open Trakt sign-in</a>
          </div>
        </div>
      ) : pending?.mode === 'device' ? (
        <div className="callout">
          <p>Go to <a href={pending.verificationUrl} target="_blank" rel="noreferrer" className="link-btn">{pending.verificationUrl.replace(/^https?:\/\//, '')}</a> and enter this code. This page notices when you’re done.</p>
          <CopyBox value={pending.userCode} label="Trakt code" />
        </div>
      ) : null}
    </>
  );
}

function ListenBrainzConnect() {
  const { data, reload } = useApi<{ connected: boolean; username: string | null; hasToken: boolean; scrobble?: boolean }>('/me/listenbrainz');
  const [username, setUsername] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [scrobbleBusy, setScrobbleBusy] = useState(false);
  const [open, setOpen] = useState(false);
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
    <>
      <SettingRow
        label="ListenBrainz"
        state={data.connected ? 'Connected' : 'Not connected'}
        hint={data.connected ? `Signed in as ${data.username}; your weekly playlists and charts show under Music and Lists.`
          : 'Shows your ListenBrainz weekly playlists and charts under Music and Lists, and can record what you play.'}
        control={(ids) => data.connected ? <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm pill-danger" onClick={() => void api('/me/listenbrainz', { method: 'DELETE' }).then(() => { toast('Disconnected ListenBrainz.'); setOpen(false); reload(); }, (e: Error) => toast(e.message))}>Disconnect ListenBrainz</button>
          : open ? null
          : <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" onClick={() => setOpen(true)}>Connect ListenBrainz</button>}
      />
      {data.connected && !data.hasToken && (
        <SettingRow label="ListenBrainz user token" hint="Needed to record what you play; copy it from your ListenBrainz settings."
          control={(ids) => (
            <>
              <input {...ids} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
              <button type="button" className="pill pill-glass pill-sm" disabled={!token.trim()} onClick={() => void toggleScrobble(true)}>Save token and start recording</button>
            </>
          )} />
      )}
      {data.connected && data.hasToken && (
        <SettingSwitch label="Send what I play to ListenBrainz" hint="Tracks you finish on Plexamp or Jellyfin are added to your ListenBrainz listens."
          checked={Boolean(data.scrobble)} onChange={(on) => void toggleScrobble(on)} />
      )}
      {data.connected && data.hasToken && data.scrobble && (
        <SettingRow label="Plays not sent yet" hint="Sends any finished plays that have not reached ListenBrainz."
          control={(ids) => <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" disabled={scrobbleBusy} onClick={() => void syncScrobbles()}>{scrobbleBusy ? 'Sending…' : 'Sync plays now'}</button>} />
      )}
      {!data.connected && open && (
        <form onSubmit={(e) => void connect(e)} className="settings-subcard">
          <div className="settings-list">
            <SettingRow label="ListenBrainz username"
              control={(ids) => <input {...ids} autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />} />
            <SettingRow label="User token" hint="Optional; needed only to record what you play."
              control={(ids) => <input {...ids} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />} />
          </div>
          <div className="form-actions">
            <button className="pill pill-white" disabled={busy || !username.trim()}>{busy ? 'Checking…' : 'Connect'}</button>
            <button type="button" className="pill pill-glass" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </form>
      )}
    </>
  );
}

function Logins() {
  const { data, reload } = useApi<{ plex: boolean; password: boolean }>('/me/logins');
  const [pw, setPw] = useState(false);
  const plexAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { plexAbortRef.current?.abort(); }, []);
  if (!data) return null;
  const run = (fn: () => Promise<unknown>) => fn().then(() => { reload(); announce('plex-link'); }, (e: Error) => { if (e.name !== 'AbortError') toast(e.message); });
  return (
    <>
      <SettingRow
        label="Plex account"
        state={data.plex ? 'Linked' : 'Not linked'}
        hint={data.plex ? 'You can sign in with Plex and sync your watchlist.' : 'Link it to sign in with Plex and sync your watchlist.'}
        control={(ids) => data.plex
          ? <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm pill-danger" onClick={() => run(() => api('/me/plex', { method: 'DELETE' }))}>Unlink Plex</button>
          : <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" onClick={() => run(async () => {
              plexAbortRef.current?.abort();
              const ctrl = new AbortController();
              plexAbortRef.current = ctrl;
              try {
                toast(`Linked Plex account ${(await plexPopup<{ done: boolean; username: string }>('/me/plex', (id) => `/me/plex/${id}`, { checkMethod: 'POST', signal: ctrl.signal })).username}.`);
              } finally {
                if (plexAbortRef.current === ctrl) plexAbortRef.current = null;
              }
            })}>Link Plex account</button>}
      />
      <SettingRow
        label="Local password"
        state={data.password ? 'Set' : 'Not set'}
        hint={data.password ? 'You can sign in with your username and this password.' : 'Set one to sign in with your username and a password.'}
        control={(ids) => pw ? null : <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" onClick={() => setPw(true)}>{data.password ? 'Change password' : 'Set a password'}</button>}
      />
      {pw && (
        <div className="settings-subcard">
          <Form submit="Save password" onCancel={() => setPw(false)} fields={[...(data.password ? [{ name: 'current', label: 'Current password', type: 'password' as const, required: true }] : []), { name: 'password', label: 'New password', type: 'password', required: true, hint: 'At least 8 characters.' }]}
            onSubmit={async (v) => { await api('/me/password', { json: clean(v) }); toast('Password saved.'); setPw(false); reload(); }} />
        </div>
      )}
    </>
  );
}

function Sharing() {
  const { data, setData } = useApi<{ share: boolean; plex: boolean }>('/me/sharing', ['plex-link']);
  if (!data?.plex) return null;
  const set = (share: boolean) => api('/me/sharing', { method: 'PUT', json: { share } }).then(() => setData({ ...data, share }), (e: Error) => toast(e.message));
  return <SettingSwitch label="Let other people here see what I watch" hint="Admins can always see what is watched on the server." checked={data.share} onChange={(on) => void set(on)} />;
}

/** Ratings/favorites made on Plex or Jellyfin/Emby come into MUSE only when you ask. */
function PlexRatingsIn() {
  const { data, setData } = useApi<{ in: boolean; plex: boolean; jellyfin?: boolean }>('/me/plex-ratings', ['plex-link']);
  if (!data?.plex && !data?.jellyfin) return null;
  const target = data.plex && data.jellyfin ? 'Plex and Jellyfin/Emby' : data.jellyfin ? 'Jellyfin/Emby' : 'Plex';
  const set = (on: boolean) => api('/me/plex-ratings', { method: 'PUT', json: { in: on } }).then(() => setData({ ...data, in: on }), (e: Error) => toast(e.message));
  return (
    <SettingSwitch
      label={`Bring my ratings and favorites from ${target} into Muse 360`}
      hint={`Leave off if another tool sets ratings on ${target}; ratings you make in Muse 360 go to ${target} either way.`}
      checked={data.in} onChange={(on) => void set(on)}
    />
  );
}

export function Account() {
  const me = useMe();
  const [key, setKey] = useState<string>();
  const [guide, setGuide] = useState(false);
  const [cvd, setCvdState] = useState(() => document.documentElement.dataset.palette === 'cvd');
  const setCvd = (on: boolean) => {
    setCvdState(on);
    try { localStorage.setItem('muse.palette', on ? 'cvd' : ''); } catch { /* ignore storage restrictions */ }
    document.documentElement.dataset.palette = on ? 'cvd' : '';
  };
  return (
    <>
      <Panel
        title="Your account" bare
        lede={me ? 'Your sign-in, display options on this device and Plex Home profiles.' : 'No accounts yet, so Muse 360 is open to anyone on your network until you create one.'}
        actions={me && <button className="pill pill-glass pill-danger" onClick={() => void signOut()}>Sign out</button>}
      >
        {me && (
          <ul className="rows">
            <li className="row">
              <Face name={me.username} avatar={me.avatar} size={40} />
              <div className="row-main">
                <span className="row-title">{me.username}</span>
                <small className="muted">{[me.email, me.roles.includes('admin') ? 'Administrator' : 'Member'].filter(Boolean).join(' · ')}</small>
              </div>
            </li>
          </ul>
        )}
        <div className="settings-list">
          <SettingRow label="Browser notifications" hint="Show alerts for requests and finished downloads on this device." control={() => <BrowserPush />} />
          <SettingSwitch label="Colour-blind friendly colours on this device" hint="Uses status colours that stay distinct with red-green colour blindness." checked={cvd} onChange={setCvd} />
          {me && <WatchlistSync />}
          {me && <Sharing />}
          {me && <PlexRatingsIn />}
          {me && (
            <SettingRow label="Direct Play setup guide" hint="Steps for setting up your players so files play without being converted."
              control={(ids) => <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" onClick={() => setGuide(true)}>Open guide</button>} />
          )}
        </div>
        {me && <HomeProfiles />}
        <OnboardingGuide open={guide} onClose={() => setGuide(false)} />
      </Panel>

      {me && (
        <Panel title="Connected services" lede="Other services that Muse 360 keeps your lists, watchlist and history in step with.">
          <div className="settings-list">
            <TraktConnect />
            <ListenBrainzConnect />
          </div>
        </Panel>
      )}

      {me && (
        <Panel title="Your data" lede="What Muse 360 has kept for you, in a file that other apps can read.">
          <div className="settings-list">
            <SettingRow label="Download your data"
              hint="Your name, email address, playlists, watch and listening history, ratings and watchlist, with those of the profiles on your account. If you have limits, your watchlist and the titles they hide are left out. Passwords and keys are never in the file."
              control={(ids) => <a className="pill pill-glass pill-sm" aria-describedby={ids['aria-describedby']} href="api/me/export" download>Download</a>} />
          </div>
        </Panel>
      )}

      {me && (
        <Panel title="Sign-in and security" lede="How you sign in, and a key for scripts that use the Muse 360 API.">
          <div className="settings-list">
            <Logins />
            <SettingRow label="Personal API key" hint={<>Scripts and other tools send it in the <code>X-Api-Key</code> header.</>}
              control={(ids) => <button type="button" aria-describedby={ids['aria-describedby']} className="pill pill-glass pill-sm" onClick={() => void api<{ apiKey: string }>('/me/api-key', { method: 'POST' }).then((r) => setKey(r.apiKey), (e) => toast((e as Error).message))}>Make a new API key</button>} />
          </div>
          {key && (
            <div className="callout callout-ok">
              <strong>New API key, shown once</strong>
              <CopyBox value={key} label="API key" />
            </div>
          )}
          <p className="settings-note">The <a href="api/openapi.json" target="_blank" rel="noreferrer" className="link-btn">API reference</a> (OpenAPI) lists every endpoint.</p>
        </Panel>
      )}
    </>
  );
}
