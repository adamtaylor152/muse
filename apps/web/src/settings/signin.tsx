import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { DefaultAccess } from './access.tsx';
import { CopyBox, Form, LoadError, Panel, SettingRow, StatusPill } from '../settings-primitives.tsx';

// ---------- Sign-in ----------
export function SignInSettings() {
  const { data, error, reload } = useApi<{ publicUrl: string; oidc: { issuer: string; clientId: string; clientSecret?: { set: boolean }; buttonLabel?: string; autoCreate?: boolean } | null }>('/settings/auth');
  const lede = 'Single sign-on with OpenID Connect, alongside local accounts and Plex, which always work.';
  if (!data) return error ? <><Panel title="Sign-in" bare lede={lede}><LoadError what="sign-in settings" error={error} retry={reload} /></Panel><DefaultAccess /></> : null;
  return (
    <>
    <Panel
      title="Sign-in" bare
      lede={lede}
      badge={data.oidc?.issuer ? <StatusPill tone="ok">Single sign-on</StatusPill> : <StatusPill tone="muted">Local and Plex</StatusPill>}
    >
      <Form initial={{ publicUrl: data.publicUrl, issuer: data.oidc?.issuer ?? '', clientId: data.oidc?.clientId ?? '', autoCreate: data.oidc?.autoCreate ? 'true' : '' }} fields={[
        { group: 'Site address', name: 'publicUrl', label: 'Muse 360’s address', type: 'url', placeholder: 'https://muse.example.com', hint: 'Used for sign-in redirects and links in notifications.' },
        { group: 'Single sign-on (OpenID Connect)', name: 'issuer', label: 'Issuer address', type: 'url', placeholder: 'https://auth.example.com/application/o/muse/', hint: 'From your identity provider, such as Authentik, Authelia or Keycloak; leave empty to turn single sign-on off.' },
        { name: 'clientId', label: 'Client ID' },
        { name: 'clientSecret', label: 'Client secret', type: 'password', placeholder: data.oidc?.clientSecret?.set ? 'Saved; leave empty to keep it' : '' },
        { name: 'autoCreate', label: 'Create an account the first time someone signs in', type: 'checkbox' },
      ]} onSubmit={async (v) => {
        await api('/settings/auth', { method: 'PUT', json: { publicUrl: v.publicUrl, oidc: v.issuer ? { issuer: v.issuer, clientId: v.clientId, clientSecret: v.clientSecret || undefined, autoCreate: v.autoCreate === 'true' } : null } });
        toast('Saved.');
        reload();
      }} />
      {data.publicUrl && (
        <div className="settings-list">
          <SettingRow label="Redirect URL" hint="Enter this address in your identity provider."
            control={() => <CopyBox value={`${data.publicUrl.replace(/\/+$/, '')}/api/auth/oidc/callback`} label="redirect URL" />} />
        </div>
      )}
    </Panel>
    <DefaultAccess />
    </>
  );
}
