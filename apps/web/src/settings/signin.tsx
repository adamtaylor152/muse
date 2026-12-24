import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { CopyBox, Form, Panel, StatusPill } from '../settings-primitives.tsx';

// ---------- Sign-in ----------
export function SignInSettings() {
  const { data, reload } = useApi<{ publicUrl: string; oidc: { issuer: string; clientId: string; clientSecret?: { set: boolean }; buttonLabel?: string; autoCreate?: boolean } | null }>('/settings/auth');
  if (!data) return null;
  return (
    <Panel
      title="Sign-in" bare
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
