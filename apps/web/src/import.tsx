// Move from Sonarr / Radarr / Lidarr / Seerr: preview first, nothing changes until you confirm.
import { useState } from 'react';
import { ago, api, useApi } from './api.ts';
import { toast } from './library.ts';
import { Form, Panel } from './settings.tsx';

type Preview = { id: string; counts: Record<string, number>; maskedSecrets: number; existing: number; unsupported: string[] };
const APPS = [['sonarr', 'Sonarr'], ['radarr', 'Radarr'], ['lidarr', 'Lidarr'], ['seerr', 'Seerr / Overseerr / Jellyseerr']] as const;
const COUNT_LABEL: Record<string, string> = { movies: 'movies', series: 'shows', artists: 'artists', albums: 'albums', seasons: 'seasons', episodes: 'episodes', files: 'files', rootFolders: 'library folders', indexers: 'indexers', downloadClients: 'download clients', qualityProfiles: 'quality profiles (become Quality Targets)', customFormats: 'custom formats', users: 'people', requests: 'requests', issues: 'reported problems', tags: 'tags', exclusions: 'exclusions', collections: 'collections', watchlist: 'watchlist items', metadataProfiles: 'metadata profiles' };

export function Import() {
  const [app, setApp] = useState<(typeof APPS)[number][0]>('sonarr');
  const [preview, setPreview] = useState<Preview>();
  const [keepSyncing, setKeepSyncing] = useState(false);
  const { data: syncing, reload } = useApi<{ id: string; app: string; from: string; lastSyncAt: string | null; lastError: string | null }[]>('/import/sync');
  const apply = async () => {
    await api(`/import/${preview!.id}/apply`, { json: { keepSyncing } });
    toast(keepSyncing ? 'Importing now, and Muse 360 will check for changes every 30 minutes.' : 'Importing in the background. Activity will show the result.');
    setPreview(undefined);
    reload();
  };
  return (
    <Panel title="Move from Sonarr, Radarr, Lidarr or Seerr" lede="Muse 360 reads your old app and shows exactly what it would bring over. Nothing changes until you confirm, your files stay where they are, and running it twice is safe.">
      <div className="chips" role="group" aria-label="Old app">
        {APPS.map(([id, label]) => <button key={id} aria-pressed={app === id} onClick={() => { setApp(id); setPreview(undefined); }}>{label}</button>)}
      </div>
      {!preview ? (
        <Form key={app} submit="Preview import" fields={app === 'seerr' ? [
          { name: 'configDir', label: 'Seerr config folder', placeholder: '/config/seerr', required: true, hint: 'The folder with settings.json and db/db.sqlite3, as Muse 360 sees it.' },
          { name: 'databaseUrl', label: 'Postgres URL (only if Seerr uses Postgres)', type: 'password' },
        ] : [
          { name: 'url', label: 'Address', type: 'url', placeholder: app === 'sonarr' ? 'http://192.168.1.10:8989' : app === 'radarr' ? 'http://192.168.1.10:7878' : 'http://192.168.1.10:8686', required: true },
          { name: 'apiKey', label: 'API key', type: 'password', required: true, hint: 'Settings → General in the old app.' },
        ]} onSubmit={async (v) => setPreview(await api<Preview>('/import/preview', { json: { app, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x)) } }))} />
      ) : (
        <div className="import-preview">
          <h3>Muse 360 would bring over</h3>
          <ul className="counts">{Object.entries(preview.counts).map(([k, n]) => <li key={k}><strong>{n.toLocaleString()}</strong> {COUNT_LABEL[k] ?? k}</li>)}</ul>
          {preview.existing > 0 && <p className="muted">{preview.existing} titles are already in Muse 360 and will be matched, not duplicated.</p>}
          {preview.maskedSecrets > 0 && <p className="callout">{preview.maskedSecrets} indexers or download clients have passwords the old app won’t share. They’ll be added paused, and Needs attention will ask you to fill them in.</p>}
          {preview.unsupported.length > 0 && <p className="muted">Not supported yet, skipped: {preview.unsupported.join(', ')}</p>}
          <label className="switch"><input type="checkbox" checked={keepSyncing} onChange={(e) => setKeepSyncing(e.target.checked)} /> <span>Keep bringing over new titles every 30 minutes, so both apps can run side by side until you switch off the old one</span></label>
          <div className="toolbar">
            <button className="pill pill-white" onClick={apply}>Import</button>
            <button className="pill pill-glass" onClick={() => setPreview(undefined)}>Back</button>
          </div>
        </div>
      )}
      {syncing && syncing.length > 0 && (
        <div>
          <h3>Running side by side</h3>
          <ul className="rows">
            {syncing.map((x) => (
              <li key={x.id} className="row">
                <div className="row-main">
                  <span className="row-title">{APPS.find(([id]) => id === x.app)?.[1] ?? x.app}, {x.from}</span>
                  <small className={x.lastError ? 's-problem' : 'muted'}>{x.lastError ? `Last check failed: ${x.lastError}` : x.lastSyncAt ? `Checked ${ago(x.lastSyncAt)}` : 'First check soon'}</small>
                </div>
                <button className="pill pill-glass" onClick={async () => { await api(`/import/sync/${x.id}`, { method: 'DELETE' }); toast('Muse 360 stopped checking the old app. Everything imported stays.'); reload(); }}>I’ve switched over</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
