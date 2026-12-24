// Move from Sonarr / Radarr / Lidarr / Seerr / Tautulli: fast connection verification + sequential background import queue.
import { useEffect, useState } from 'react';
import { ago, api, useApi } from './api.ts';
import {
  IMPORT_SERVICE_META,
  ImportQueuePanel,
  ServiceQueueCollector,
  useImportQueue,
  usePersistedStagedImports,
  type DetectedImportApp,
} from './import-queue.tsx';
import { toast } from './library.ts';
import { Panel, StatusPill } from './settings-primitives.tsx';

export function Import() {
  const { staged, setStaged } = usePersistedStagedImports(true);
  const [detected, setDetected] = useState<DetectedImportApp[]>([]);
  const { queue, setQueue } = useImportQueue(true);
  const { data: syncing, reload: reloadSyncing } = useApi<
    { id: string; app: string; from: string; lastSyncAt: string | null; lastError: string | null }[]
  >('/import/sync', ['import-queue', 'activity']);
  const { data: servers } = useApi<{ id: string; kind: string; name: string }[]>('/media-servers');

  useEffect(() => {
    void api<{ services: (DetectedImportApp & { category: string })[] }>('/system/probe-local')
      .then((r) => setDetected((r.services ?? []).filter((s) => s.category === 'import')))
      .catch(() => setDetected([]));
  }, []);

  return (
    <Panel
      title="Move from Sonarr, Radarr, Lidarr, Seerr or Tautulli"
      lede="Connect each app with its address and API key, and Muse 360 imports them one after another in the background."
    >
      <ImportQueuePanel
        queue={queue}
        onChanged={(next) => {
          setQueue(next);
          reloadSyncing();
        }}
        showLeaveHint
      />

      <ServiceQueueCollector
        detected={detected}
        servers={servers ?? []}
        liveQueue={queue}
        staged={staged}
        onStagedChange={setStaged}
        onEnqueued={(next) => {
          setQueue(next);
          reloadSyncing();
        }}
        compact
      />

      {syncing && syncing.length > 0 && (
        <>
          <h4 className="settings-subhead">Still running alongside Muse 360</h4>
          <p className="settings-note">Muse 360 reads these apps every 30 minutes and never changes anything in them.</p>
          <ul className="rows">
            {syncing.map((x) => (
              <li key={x.id} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {IMPORT_SERVICE_META.find((m) => m.id === x.app)?.name ?? x.app}
                    <StatusPill tone={x.lastError ? 'bad' : 'ok'}>{x.lastError ? 'Failed' : 'Syncing'}</StatusPill>
                  </span>
                  <small className="muted">{x.from}</small>
                  <small className={x.lastError ? 's-problem' : 'muted'}>
                    {x.lastError ? `Last check failed: ${x.lastError}` : x.lastSyncAt ? `Checked ${ago(x.lastSyncAt)}` : 'First check soon'}
                  </small>
                </div>
                <div className="row-actions">
                  <button
                    className="pill pill-glass pill-sm"
                    onClick={async () => {
                      await api(`/import/sync/${x.id}`, { method: 'DELETE' });
                      toast('Muse 360 stopped checking the old app. Everything imported stays.');
                      reloadSyncing();
                    }}
                  >
                    Stop syncing
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}
