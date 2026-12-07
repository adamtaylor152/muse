// Sign-in gate: first run creates the admin; afterwards local, Plex, Jellyfin or single sign-on.
import { useEffect, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { api } from './api.ts';

export type Me = { id: string; username: string; email: string | null; roles: string[]; avatar: string | null };
type Status = { setup: boolean; user: Me | null; methods: { local: boolean; plex: boolean; jellyfin: boolean; oidc: boolean } };

let status: Status | undefined;
const subs = new Set<() => void>();
const refresh = async () => {
  status = await api<Status>('/auth/status').catch(() => ({ setup: false, user: null, methods: { local: true, plex: false, jellyfin: false, oidc: false }, offline: true }) as Status);
  subs.forEach((s) => s());
};
const useStatus = () => useSyncExternalStore((l) => (subs.add(l), () => subs.delete(l)), () => status);

/** Signed-in user, or undefined during setup / with the server offline (everything is allowed then). */
export const useMe = () => useStatus()?.user ?? undefined;
export const canDo = (me: Me | undefined, role: string) => !me || me.roles.includes('admin') || me.roles.includes(role);
export const signOut = async () => { await api('/auth/logout', { method: 'POST' }); await refresh(); };

export function AuthGate({ children }: { children: ReactNode }) {
  const s = useStatus();
  useEffect(() => {
    void refresh();
    const out = () => void refresh();
    window.addEventListener('muse:signed-out', out);
    return () => window.removeEventListener('muse:signed-out', out);
  }, []);
  if (!s) return null;
  if (s.setup) return <SignIn setup methods={s.methods} />;
  if (!s.user && !(s as { offline?: boolean }).offline) return <SignIn methods={s.methods} />;
  return <>{children}</>;
}

function SignIn({ setup = false, methods }: { setup?: boolean; methods: Status['methods'] }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [via, setVia] = useState<'local' | 'jellyfin'>('local');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api(setup ? '/auth/setup' : via === 'jellyfin' ? '/auth/jellyfin' : '/auth/login', { json: { username, password } }));
  };
  const plex = () => run(async () => {
    const pin = await api<{ id: number; authUrl: string }>('/auth/plex', { method: 'POST' });
    const w = window.open(pin.authUrl, 'plex', 'width=600,height=700');
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const r = await api<{ done: boolean }>(`/auth/plex/${pin.id}`);
      if (r.done) { w?.close(); return; }
    }
    throw new Error('Plex sign-in timed out. Try again.');
  });

  return (
    <div className="signin">
      <form className="signin-card" onSubmit={submit}>
        <span className="wordmark">MUSE</span>
        <h1>{setup ? 'Welcome to MUSE' : 'Sign in'}</h1>
        <p className="muted">{setup ? 'Create the owner account. You can invite your household and connect Plex afterwards.' : 'Use your MUSE account, or the one you already use for Plex.'}</p>
        {!setup && methods.jellyfin && (
          <div className="chips" role="group" aria-label="Account type">
            <button type="button" aria-pressed={via === 'local'} onClick={() => setVia('local')}>MUSE</button>
            <button type="button" aria-pressed={via === 'jellyfin'} onClick={() => setVia('jellyfin')}>Jellyfin</button>
          </div>
        )}
        <label className="field">Username<input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required /></label>
        <label className="field">Password<input type="password" autoComplete={setup ? 'new-password' : 'current-password'} minLength={setup ? 8 : undefined} value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="pill pill-white pill-lg" disabled={busy}>{setup ? 'Create account' : 'Sign in'}</button>
        {(methods.plex || methods.oidc) && <p className="or muted">or</p>}
        {methods.plex && <button type="button" className="pill pill-glass pill-lg" onClick={plex} disabled={busy}>Continue with Plex</button>}
        {!setup && methods.oidc && <a className="pill pill-glass pill-lg" href="/api/auth/oidc/start">Continue with single sign-on</a>}
      </form>
    </div>
  );
}
