import { useCallback, useEffect, useRef, useState } from 'react';
import { announce, api, useApi } from '../api.ts';
import { plexPopup, signOut, useMe } from '../auth.tsx';
import { toast } from '../library.ts';
import { clean, CopyBox, Form, Panel, StatusPill } from '../settings-primitives.tsx';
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

// ---------- Account ----------
function Logins() {
  const { data, reload } = useApi<{ plex: boolean; password: boolean }>('/me/logins');
  const [pw, setPw] = useState(false);
  const plexAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { plexAbortRef.current?.abort(); }, []);
  if (!data) return null;
  const run = (fn: () => Promise<unknown>) => fn().then(() => { reload(); announce('plex-link'); }, (e: Error) => { if (e.name !== 'AbortError') toast(e.message); });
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
            : <button className="pill pill-white pill-sm" onClick={() => run(async () => {
                plexAbortRef.current?.abort();
                const ctrl = new AbortController();
                plexAbortRef.current = ctrl;
                try {
                  toast(`Linked Plex account ${(await plexPopup<{ done: boolean; username: string }>('/me/plex', (id) => `/me/plex/${id}`, { checkMethod: 'POST', signal: ctrl.signal })).username}.`);
                } finally {
                  if (plexAbortRef.current === ctrl) plexAbortRef.current = null;
                }
              })}>Link Plex account</button>}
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
