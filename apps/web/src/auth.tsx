// Sign-in gate: first run creates the admin; afterwards local, Plex, Jellyfin or single sign-on.
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { api, disconnectLive, resetLive } from './api.ts';
import { configureImageCdn } from './data.ts';
import { Logo } from './logo.tsx';
import { clearSessionOfflineCaches, setOfflineAccount } from './music-offline.ts';

export type Me = { id: string; username: string; email: string | null; roles: string[]; avatar: string | null };
type Status = {
  setup: boolean;
  user: Me | null;
  closedPages?: string[];
  methods: { local: boolean; plex: boolean; jellyfin: boolean; oidc: boolean };
  imageCdn?: { enabled: boolean; aggregatorUrl: string | null };
};

let status: Status | undefined;
let lastAuthIdentity: string | null = null;
const subs = new Set<() => void>();
const refresh = async () => {
  status = await api<Status>('/auth/status').catch(() => ({ setup: false, user: null, methods: { local: true, plex: false, jellyfin: false, oidc: false }, offline: true }) as Status);
  configureImageCdn(status.imageCdn);
  const offline = Boolean((status as { offline?: boolean }).offline);
  const nextIdentity = status.user ? `${status.user.id}:${status.user.roles.join(',')}` : (offline ? 'offline' : 'anon');
  const canStream = Boolean(status.user || status.setup);
  if (lastAuthIdentity !== null && lastAuthIdentity !== nextIdentity) {
    // Recreate EventSource whenever signed-in user or role set changes; keep closed while signed out.
    resetLive(canStream);
  } else if (!canStream) {
    disconnectLive();
  }
  lastAuthIdentity = nextIdentity;
  if (status.user) setOfflineAccount(status.user.id);
  else if (!offline) setOfflineAccount(null);
  subs.forEach((s) => s());
};
const useStatus = () => useSyncExternalStore((l) => (subs.add(l), () => subs.delete(l)), () => status);

/** Signed-in user, or undefined during setup / with the server offline (everything is allowed then). */
export const useMe = () => useStatus()?.user ?? undefined;
/** Whether a page is worth a menu entry: false when the person's limits close it (the server refuses it by the same rule). */
export const usePageOpen = () => { const closed = useStatus()?.closedPages; return (path: string) => !closed?.includes(path); };
export const canDo = (me: Me | undefined, role: string) => !me || me.roles.includes('admin') || me.roles.includes(role);
export const signOut = async () => {
  try { sessionStorage.removeItem('muse.import.sawActive'); } catch { /* ignore storage restrictions */ }
  await clearSessionOfflineCaches();
  await api('/auth/logout', { method: 'POST' });
  disconnectLive();
  await refresh();
};

const sleepAbortable = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Cancelled', 'AbortError')); return; }
    const onAbort = () => { clearTimeout(t); reject(new DOMException('Cancelled', 'AbortError')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Opens Plex sign-in in a popup (or system browser on Desktop) and polls until approved or cancelled. */
export async function plexPopup<T extends { done: boolean }>(
  start: string,
  check: (id: number) => string,
  opts?: { signal?: AbortSignal; onOpen?: (authUrl: string) => void; checkMethod?: 'GET' | 'POST' },
): Promise<T> {
  const pin = await api<{ id: number; authUrl: string }>(start, { method: 'POST', signal: opts?.signal });
  opts?.onOpen?.(pin.authUrl);
  const w = window.open(pin.authUrl, 'plex', 'width=600,height=700');
  try {
    for (let i = 0; i < 120; i++) {
      await sleepAbortable(2000, opts?.signal);
      const r = await api<T>(check(pin.id), { method: opts?.checkMethod ?? 'GET', signal: opts?.signal });
      if (r.done) return r;
    }
    throw new Error('Plex sign-in timed out. Try again.');
  } finally {
    w?.close();
  }
}

const inviteToken = () => /^#\/invite\/([\w-]+)/.exec(location.hash)?.[1];

export function AuthGate({ children }: { children: ReactNode }) {
  const s = useStatus();
  const [invite, setInvite] = useState(inviteToken);
  useEffect(() => {
    void refresh();
    const out = () => { void clearSessionOfflineCaches(); disconnectLive(); void refresh(); };
    const hash = () => setInvite(inviteToken());
    window.addEventListener('muse:signed-out', out);
    window.addEventListener('hashchange', hash);
    return () => { window.removeEventListener('muse:signed-out', out); window.removeEventListener('hashchange', hash); };
  }, []);
  if (!s) return null;
  if (s.setup) return <SignIn setup methods={s.methods} />;
  if (invite && !s.user) return <SignIn key={invite} methods={s.methods} invite={invite} />;
  if (!s.user && !(s as { offline?: boolean }).offline) return <SignIn methods={s.methods} />;
  return <>{children}</>;
}

function SignIn({ setup = false, methods, invite }: { setup?: boolean; methods: Status['methods']; invite?: string }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [via, setVia] = useState<'local' | 'jellyfin'>('local');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [plexUrl, setPlexUrl] = useState<string | null>(null);
  const plexAbort = useRef<AbortController | null>(null);
  const [inv, setInv] = useState<{ email: string | null } | { gone: string }>();
  useEffect(() => {
    if (invite) api<{ email: string | null }>(`/auth/invite/${invite}`).then(setInv, (e: Error) => setInv({ gone: e.message }));
  }, [invite]);
  useEffect(() => () => { plexAbort.current?.abort(); }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      if (!setup) {
        try { sessionStorage.removeItem('muse.import.sawActive'); } catch { /* ignore storage restrictions */ }
      }
      if (setup) location.hash = '#/setup';
      else if (invite) location.hash = '#/';
      await refresh();
      if (!setup) window.dispatchEvent(new Event('muse:signed-in'));
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError((e as Error).message);
    } finally {
      setBusy(false);
      setPlexUrl(null);
      plexAbort.current = null;
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api(setup ? '/auth/setup' : invite ? `/auth/invite/${invite}` : via === 'jellyfin' ? '/auth/jellyfin' : '/auth/login', { json: { username, password } }));
  };
  const plex = () => {
    plexAbort.current?.abort();
    const ctrl = new AbortController();
    plexAbort.current = ctrl;
    void run(() => plexPopup(
      '/auth/plex',
      (id) => `/auth/plex/${id}${invite ? `?invite=${invite}` : ''}`,
      { signal: ctrl.signal, onOpen: (url) => setPlexUrl(url), checkMethod: 'POST' },
    ));
  };
  const cancelPlex = () => {
    plexAbort.current?.abort();
    plexAbort.current = null;
    setPlexUrl(null);
    setBusy(false);
  };

  if (invite) {
    if (!inv) return null;
    if ('gone' in inv) {
      return (
        <div className="signin"><div className="signin-card">
          <span className="wordmark"><Logo height={30} label="Muse 360" /></span>
          <h1>Invite not valid</h1>
          <p className="muted">{inv.gone}</p>
          <a className="pill pill-glass pill-lg" href="#/">Go to sign in</a>
        </div></div>
      );
    }
  }

  return (
    <div className={`signin${setup ? ' is-setup' : ''}`}>
      <form className="signin-card" onSubmit={submit}>
        <span className="wordmark"><Logo height={30} label="Muse 360" /></span>
        <h1>{setup ? 'Welcome to Muse 360' : invite ? 'You’re invited' : 'Sign in'}</h1>
        <p className="muted">{setup ? 'Create the owner account to begin. Setup comes next: add your folders of films, shows and music, or skip it and come back later.' : invite ? 'Pick a username and password, or continue with Plex if you have an account.' : 'Use your Muse 360 account, or the one you already use for Plex.'}</p>
        {!setup && !invite && methods.jellyfin && (
          <div className="chips" role="group" aria-label="Account type">
            <button type="button" aria-pressed={via === 'local'} onClick={() => setVia('local')}>Muse 360</button>
            <button type="button" aria-pressed={via === 'jellyfin'} onClick={() => setVia('jellyfin')}>Jellyfin</button>
          </div>
        )}
        <label className="field">Username<input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required /></label>
        <label className="field">Password<input type="password" autoComplete={setup || invite ? 'new-password' : 'current-password'} minLength={setup || invite ? 8 : undefined} value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="pill pill-white pill-lg" disabled={busy}>{setup || invite ? 'Create account' : 'Sign in'}</button>
        {(methods.plex || (methods.oidc && !invite)) && <p className="or muted">or</p>}
        {methods.plex && (
          plexUrl ? (
            <div className="callout">
              <strong>Waiting for Plex approval…</strong>
              <small className="muted">Approve Muse 360 in the Plex window that opened, then return here.</small>
              <div className="toolbar">
                <a className="pill pill-glass pill-sm" href={plexUrl} target="_blank" rel="noreferrer">Open Plex again</a>
                <button type="button" className="pill pill-glass pill-sm" onClick={cancelPlex}>Cancel</button>
              </div>
            </div>
          ) : (
            <button type="button" className="pill pill-glass pill-lg" onClick={plex} disabled={busy}>Continue with Plex</button>
          )
        )}
        {!setup && !invite && methods.oidc && <a className="pill pill-glass pill-lg" href="api/auth/oidc/start">Continue with single sign-on</a>}
      </form>
    </div>
  );
}
