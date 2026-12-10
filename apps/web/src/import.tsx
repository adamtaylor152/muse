// Move from Sonarr / Radarr / Lidarr / Seerr / Tautulli: preview first, nothing changes until you confirm.
import { useState } from 'react';
import { ago, api, useApi } from './api.ts';
import { toast } from './library.ts';
import { Form, Panel, StatusPill } from './settings.tsx';

type TautulliUser = { userId: string; username: string; friendlyName?: string; plays: number };
type Preview = {
  id: string; app?: string; counts: Record<string, number>; maskedSecrets: number; existing: number; unsupported: string[];
  matchedPct?: number; span?: { from: string; to: string }; unmatchedUsers?: TautulliUser[]; warnings?: string[];
};
const APPS = [['sonarr', 'Sonarr'], ['radarr', 'Radarr'], ['lidarr', 'Lidarr'], ['seerr', 'Seerr / Overseerr / Jellyseerr'], ['tautulli', 'Tautulli']] as const;
const COUNT_LABEL: Record<string, string> = {
  movies: 'movies', series: 'shows', artists: 'artists', albums: 'albums', seasons: 'seasons', episodes: 'episodes', files: 'files',
  rootFolders: 'library folders', indexers: 'indexers', downloadClients: 'download clients', qualityProfiles: 'quality profiles (become Quality Targets)',
  customFormats: 'custom formats', users: 'people', requests: 'requests', issues: 'reported problems', tags: 'tags', exclusions: 'exclusions',
  collections: 'collections', watchlist: 'watchlist items', metadataProfiles: 'metadata profiles', plays: 'plays', tracks: 'tracks', hours: 'hours of history',
};

export function Import() {
  const [app, setApp] = useState<(typeof APPS)[number][0]>('sonarr');
  const [preview, setPreview] = useState<Preview>();
  const [keepSyncing, setKeepSyncing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [serverId, setServerId] = useState('');
  const [userMap, setUserMap] = useState<Record<string, string>>({});
  const { data: syncing, reload } = useApi<{ id: string; app: string; from: string; lastSyncAt: string | null; lastError: string | null }[]>('/import/sync');
  const { data: servers } = useApi<{ id: string; kind: string; name: string }[]>('/media-servers');
  const { data: users } = useApi<{ id: string; username: string; plex: boolean }[]>('/users');
  const plexServers = (servers ?? []).filter((s) => s.kind === 'plex');
  const appLabel = APPS.find(([id]) => id === app)![1];

  const apply = async () => {
    await api(`/import/${preview!.id}/apply`, { json: preview!.app === 'tautulli' ? { userMap } : { keepSyncing } });
    toast(preview!.app === 'tautulli'
      ? 'Importing Tautulli history in the background. Stats and History will update when it finishes.'
      : keepSyncing ? 'Importing now, and Muse 360 will check for changes every 30 minutes.' : 'Importing in the background. Activity will show the result.');
    setPreview(undefined);
    setUserMap({});
    reload();
  };

  const uploadTautulli = async (file: File) => {
    setUploading(true);
    try {
      const qs = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
      const res = await fetch(`api/import/tautulli/upload${qs}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      setPreview(data as Preview);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setUploading(false);
    }
  };

  return (
    <Panel title="Move from Sonarr, Radarr, Lidarr, Seerr or Tautulli" lede="Muse 360 reads your old app and shows exactly what it would bring over. Nothing changes until you confirm, your files stay where they are, and running it twice is safe.">
      <div className="settings-stack">
        <h3 className="sub-label">Choose source app</h3>
        <div className="chips" role="group" aria-label="Old app">
          {APPS.map(([id, label]) => <button key={id} aria-pressed={app === id} onClick={() => { setApp(id); setPreview(undefined); setUserMap({}); }}>{label}</button>)}
        </div>
      </div>

      {!preview ? (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Connect {appLabel}</strong>
          </div>
          {app === 'tautulli' ? (
            <div className="settings-stack">
              {plexServers.length > 1 && (
                <label className="stacked-field">
                  Plex server for imported plays
                  <select value={serverId} onChange={(e) => setServerId(e.target.value)}>
                    <option value="">Default ({plexServers[0]!.name})</option>
                    {plexServers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
              )}
              <Form key="tautulli" submit="Preview import" fields={[
                { name: 'dbPath', label: 'Tautulli database file (tautulli.db)', placeholder: '/config/tautulli/tautulli.db', required: true, mono: true, hint: 'Read-only. Or upload a copy of tautulli.db below.' },
              ]} onSubmit={async (v) => setPreview(await api<Preview>('/import/preview', { json: { app: 'tautulli', dbPath: v.dbPath, ...(serverId ? { serverId } : {}) } }))} />
              <div className="panel-sub">
                <div className="toolbar">
                  <label className="pill pill-glass file-pick">
                    {uploading ? 'Reading tautulli.db…' : 'Upload tautulli.db instead'}
                    <input type="file" accept=".db,.sqlite,.sqlite3" disabled={uploading} onChange={(e) => e.target.files?.[0] && void uploadTautulli(e.target.files[0])} />
                  </label>
                </div>
              </div>
            </div>
          ) : (
            <Form key={app} submit="Preview import" fields={app === 'seerr' ? [
              { name: 'configDir', label: 'Seerr config folder', placeholder: '/config/seerr', required: true, mono: true, hint: 'The folder with settings.json and db/db.sqlite3, as Muse 360 sees it.' },
              { name: 'databaseUrl', label: 'Postgres URL (only if Seerr uses Postgres)', type: 'password' },
            ] : [
              { name: 'url', label: 'Address', type: 'url', placeholder: app === 'sonarr' ? 'http://192.168.1.10:8989' : app === 'radarr' ? 'http://192.168.1.10:7878' : 'http://192.168.1.10:8686', required: true },
              { name: 'apiKey', label: 'API key', type: 'password', required: true, hint: 'Settings → General in the old app.' },
            ]} onSubmit={async (v) => setPreview(await api<Preview>('/import/preview', { json: { app, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x)) } }))} />
          )}
        </div>
      ) : (
        <div className="settings-subcard import-preview">
          <div className="subcard-head">
            <strong>Muse 360 would bring over</strong>
            <StatusPill tone="info">{appLabel}</StatusPill>
          </div>
          <ul className="counts">{Object.entries(preview.counts).filter(([, n]) => n > 0).map(([k, n]) => <li key={k}><strong>{n.toLocaleString()}</strong> {COUNT_LABEL[k] ?? k}</li>)}</ul>
          {preview.span && (
            <div className="callout">
              <span>History span: <strong>{new Date(preview.span.from).toLocaleDateString()} – {new Date(preview.span.to).toLocaleDateString()}</strong>{preview.matchedPct !== undefined ? ` · ${preview.matchedPct}% matched to library titles` : ''}.</span>
            </div>
          )}
          {preview.existing > 0 && <p className="muted">{preview.existing.toLocaleString()} {preview.app === 'tautulli' ? 'plays were already imported and will be skipped' : 'titles are already in Muse 360 and will be matched, not duplicated'}.</p>}
          {preview.unmatchedUsers && preview.unmatchedUsers.length > 0 && (
            <div className="panel-sub">
              <p className="muted">Unmatched Tautulli accounts (optional — leave blank to keep as their own Plex account):</p>
              <div className="field-grid">
                {preview.unmatchedUsers.map((u) => (
                  <label key={u.userId} className="stacked-field">
                    {u.friendlyName || u.username} ({u.plays.toLocaleString()} plays)
                    <input placeholder="Plex ID to map to (optional)" value={userMap[u.userId] ?? ''} onChange={(e) => setUserMap({ ...userMap, [u.userId]: e.target.value })} list="muse-users-list" />
                  </label>
                ))}
              </div>
              {users && <datalist id="muse-users-list">{users.map((u) => <option key={u.id} value={u.username} />)}</datalist>}
            </div>
          )}
          {preview.maskedSecrets > 0 && <div className="callout callout-warn">{preview.maskedSecrets} indexers or download clients have passwords the old app won’t share. They’ll be added paused, and Needs attention will ask you to fill them in.</div>}
          {preview.unsupported.length > 0 && <p className="muted">Not supported yet, skipped: {preview.unsupported.join(', ')}</p>}
          {preview.app !== 'tautulli' && (
            <div className="settings-list">
              <label className="setting-row is-switch switch">
                <span className="setting-row-main">
                  <span className="setting-row-title">Keep syncing every 30 minutes</span>
                  <small className="muted">Continue bringing over new titles so both apps can run side by side until you switch off the old one.</small>
                </span>
                <input type="checkbox" checked={keepSyncing} onChange={(e) => setKeepSyncing(e.target.checked)} />
              </label>
            </div>
          )}
          <div className="form-actions">
            <button className="pill pill-brand" onClick={apply}>Import</button>
            <button className="pill pill-glass" onClick={() => setPreview(undefined)}>Back</button>
          </div>
        </div>
      )}

      {syncing && syncing.length > 0 && (
        <div className="panel-sub">
          <h3 className="sub-label">Running side by side</h3>
          <ul className="rows">
            {syncing.map((x) => (
              <li key={x.id} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {APPS.find(([id]) => id === x.app)?.[1] ?? x.app}
                    <StatusPill tone={x.lastError ? 'bad' : 'ok'}>{x.lastError ? 'Error' : 'Syncing'}</StatusPill>
                  </span>
                  <small className="muted">{x.from}</small>
                  <small className={x.lastError ? 's-problem' : 'muted'}>{x.lastError ? `Last check failed: ${x.lastError}` : x.lastSyncAt ? `Checked ${ago(x.lastSyncAt)}` : 'First check soon'}</small>
                </div>
                <div className="row-actions">
                  <button className="pill pill-glass" onClick={async () => { await api(`/import/sync/${x.id}`, { method: 'DELETE' }); toast('Muse 360 stopped checking the old app. Everything imported stays.'); reload(); }}>I’ve switched over</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
