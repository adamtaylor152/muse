import { Link } from '@tanstack/react-router';
import { useEffect, useId, useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { clean, Empty, Form, LoadError, Panel, StatusPill, type Field } from '../settings-primitives.tsx';
import { type ClientDiagnostic } from './integration-list.tsx';
import { ConfigPanel } from './config.tsx';
import { DiagnosticCallouts } from './integration-list.tsx';
import { type DirectoryCheck } from './integration-list.tsx';
import { type Integration } from './integration-list.tsx';
import { type IntegrationHealthRes } from './integration-list.tsx';
import { IntegrationList } from './integration-list.tsx';
import { type IntegrationTestRes } from './integration-list.tsx';
import { safeHost } from './integration-list.tsx';

const CLIENT_OPTION_FIELDS: Field[] = [
  { name: 'priority', label: 'Priority', type: 'number', hint: 'From 1 to 50; the lowest number is tried first among clients for the same kind of download.' },
  { name: 'addPaused', label: 'Add downloads paused', type: 'checkbox' },
  { name: 'removeCompleted', label: 'Remove downloads once imported and done seeding', type: 'checkbox', hint: 'The downloaded files are deleted too; the library copy stays.' },
];

const USENET_CLIENT_OPTION_FIELDS: Field[] = [
  { name: 'priority', label: 'Priority', type: 'number', hint: 'From 1 to 50; the lowest number is tried first among clients for the same kind of download.' },
  { name: 'addPaused', label: 'Add downloads paused', type: 'checkbox' },
  { name: 'removeCompleted', label: 'Remove finished jobs from the client’s history after import', type: 'checkbox' },
];

const CLIENTS: [string, string, 'user' | 'key' | 'password', string][] = [
  ['qbittorrent', 'qBittorrent', 'user', 'http://192.168.1.10:8080'],
  ['transmission', 'Transmission', 'user', 'http://192.168.1.10:9091'],
  ['deluge', 'Deluge', 'password', 'http://192.168.1.10:8112'],
  ['rtorrent', 'rTorrent', 'user', 'http://192.168.1.10:8080/RPC2'],
  ['sabnzbd', 'SABnzbd', 'key', 'http://192.168.1.10:8080'],
  ['nzbget', 'NZBGet', 'user', 'http://192.168.1.10:6789'],
  ['slskd', 'Soulseek (slskd)', 'key', 'http://192.168.1.10:5030'],
];
type InspectPreviewRes = {
  ok: boolean;
  version: string | null;
  categories: string[];
  suggested: { movie?: string; series?: string; music?: string };
  defaultDownloadDir: string | null;
  diagnostics: ClientDiagnostic[];
};
export function Clients() {
  const { data, reload } = useApi<Integration[]>('/download-clients');
  const { data: health, reload: reloadHealth } = useApi<IntegrationHealthRes>('/system/integrations/health');
  const [impl, setImpl] = useState<string>();
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectPreview, setInspectPreview] = useState<InspectPreviewRes | null>(null);
  const [mappingRefreshKey, setMappingRefreshKey] = useState(0);
  const [recentWarnings, setRecentWarnings] = useState<{ clientId?: string; warnings: ClientDiagnostic[]; directories?: DirectoryCheck[] } | null>(null);
  const addLabelId = useId();
  const clientSpec = CLIENTS.find((c) => c[0] === impl);
  const auth = clientSpec?.[2];
  const defaultPlaceholder = clientSpec?.[3] ?? 'http://192.168.1.10:8080';
  const healthById = new Map((health?.clients ?? []).map((c) => [c.id, c]));
  const refreshHealthAndMappings = () => {
    reloadHealth();
    setMappingRefreshKey((n) => n + 1);
  };
  return (
    <>
    <Panel
      title="Download clients"
      bare
      lede="Muse 360 sends torrents and NZBs to these clients and imports the files when they finish."
      actions={
        <button className="pill pill-glass" onClick={() => void api('/system/integrations/health/run', { method: 'POST' }).then(() => { refreshHealthAndMappings(); toast('Checked download clients and folders.'); }).catch((e: Error) => toast(e.message))}>
          Check clients now
        </button>
      }
    >
      {health?.globalDiagnostics && health.globalDiagnostics.length > 0 && (
        <DiagnosticCallouts diagnostics={health.globalDiagnostics} />
      )}
      {recentWarnings && recentWarnings.warnings.length > 0 && (
        <DiagnosticCallouts
          diagnostics={recentWarnings.warnings}
          directories={recentWarnings.directories}
          clientId={recentWarnings.clientId}
          onMapped={() => { setRecentWarnings(null); refreshHealthAndMappings(); reload(); }}
        />
      )}
      <IntegrationList
        base="/download-clients"
        rows={data}
        reload={() => { reload(); refreshHealthAndMappings(); }}
        healthById={healthById}
        onMapped={refreshHealthAndMappings}
        resetCacheKey={mappingRefreshKey}
        options={(r) => {
          const impl = r.implementation.toLowerCase();
          if (impl === 'slskd') return CLIENT_OPTION_FIELDS.filter((f) => f.name !== 'addPaused');
          if (impl === 'sabnzbd' || impl === 'nzbget') return USENET_CLIENT_OPTION_FIELDS;
          return CLIENT_OPTION_FIELDS;
        }}
        editFields={(r) => {
          const mode = CLIENTS.find((c) => c[0] === r.implementation)?.[2] ?? 'user';
          const curCats = (r.options?.categories && typeof r.options.categories === 'object')
            ? (r.options.categories as { movie?: string; series?: string; music?: string })
            : {};
          const availCats = healthById.get(r.id)?.availableCategories ?? [];
          const availHint = availCats.length
            ? `Available in ${r.name}: ${availCats.slice(0, 10).join(', ')}${availCats.length > 10 ? '…' : ''}.`
            : 'Use the category names set up in your download client.';
          return {
            fields: [
              { name: 'name', label: 'Name', required: true },
              { name: 'url', label: 'Address', type: 'url', required: true },
              ...(mode === 'user' ? [{ name: 'username', label: 'Username' }] : []),
              ...(mode === 'key'
                ? [{ name: 'apiKey', label: 'API key', type: 'password' as const, placeholder: 'Leave empty to keep the saved key' }]
                : [{ name: 'password', label: 'Password', type: 'password' as const, placeholder: 'Leave empty to keep the saved password' }]),
              { group: 'Categories', name: 'catMovie', label: 'Movies category', placeholder: 'movies', datalist: availCats, hint: availHint },
              { name: 'catSeries', label: 'TV shows category', placeholder: 'tv', datalist: availCats },
              { name: 'catMusic', label: 'Music category', placeholder: 'music', datalist: availCats },
              { name: 'category', label: 'Category for anything else', placeholder: 'muse', datalist: availCats, hint: 'Used for a kind of media left empty above.' },
              { name: 'allowOffline', label: 'Save without testing the connection', type: 'checkbox', hint: 'For a client that is offline right now.' },
            ],
            initial: {
              name: r.name,
              url: r.settings.url ?? '',
              username: r.settings.username ?? '',
              password: '',
              apiKey: '',
              catMovie: curCats.movie ?? '',
              catSeries: curCats.series ?? '',
              catMusic: curCats.music ?? '',
              category: r.category ?? '',
              allowOffline: '',
            },
            buildPatch: (v) => {
              const categories: { movie?: string; series?: string; music?: string } = {};
              if (v.catMovie?.trim()) categories.movie = v.catMovie.trim();
              if (v.catSeries?.trim()) categories.series = v.catSeries.trim();
              if (v.catMusic?.trim()) categories.music = v.catMusic.trim();
              return {
                name: v.name,
                category: (v.category ?? '').trim(),
                ...(v.allowOffline === 'true' ? { allowOffline: true } : {}),
                options: { categories },
                settings: clean({
                  url: v.url,
                  ...(mode === 'user' ? { username: v.username ?? '' } : {}),
                  ...(v.password ? { password: v.password } : {}),
                  ...(v.apiKey ? { apiKey: v.apiKey } : {}),
                }),
              };
            },
          };
        }}
        emptyText="No download clients yet. Pick yours below to add it."
        label={(r) => `${CLIENTS.find((c) => c[0] === r.implementation)?.[1] ?? r.implementation}, ${safeHost(r.settings.url)}`}
      />
      <div className="settings-list">
        <div className="setting-row setting-row-block">
          <div className="setting-row-main">
            <span className="setting-row-title" id={addLabelId}>Add a download client</span>
            <small>Pick the client you use, then enter its address.</small>
          </div>
          <div className="toolbar" role="group" aria-labelledby={addLabelId}>
            {CLIENTS.map(([id, name]) => (
              <button
                key={id}
                type="button"
                className="pill pill-glass pill-sm"
                aria-expanded={impl === id}
                onClick={() => { setImpl(impl === id ? undefined : id); setInspectPreview(null); }}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
      </div>
      {impl && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Connect {CLIENTS.find((c) => c[0] === impl)![1]}</strong>
          </div>
          <Form
            key={impl}
            submit="Test and add"
            onCancel={() => { setImpl(undefined); setInspectPreview(null); }}
            initial={{ name: CLIENTS.find((c) => c[0] === impl)![1] }}
            extraAction={(v, applyPatch) => (
              <button
                type="button"
                className="pill pill-glass"
                disabled={inspectBusy || !v.url?.trim()}
                onClick={async () => {
                  setInspectBusy(true);
                  try {
                    const res = await api<InspectPreviewRes>('/download-clients/inspect', {
                      method: 'POST',
                      json: {
                        implementation: impl,
                        settings: clean({ url: v.url, username: v.username ?? '', password: v.password ?? '', apiKey: v.apiKey ?? '' }),
                      },
                    });
                    setInspectPreview(res);
                    const patchVals: Record<string, string> = {};
                    if (res.suggested.movie && !v.catMovie) patchVals.catMovie = res.suggested.movie;
                    if (res.suggested.series && !v.catSeries) patchVals.catSeries = res.suggested.series;
                    if (res.suggested.music && !v.catMusic) patchVals.catMusic = res.suggested.music;
                    if (Object.keys(patchVals).length) applyPatch(patchVals);
                    toast(res.version ? `Read categories from ${clientSpec?.[1]} ${res.version}.` : 'Read categories from the client.');
                  } catch (e) {
                    toast((e as Error).message);
                  } finally {
                    setInspectBusy(false);
                  }
                }}
              >
                {inspectBusy ? 'Reading…' : 'Read categories from the client'}
              </button>
            )}
            fields={[
              { name: 'name', label: 'Name', required: true },
              { name: 'url', label: 'Address', type: 'url', required: true, placeholder: defaultPlaceholder },
              ...(auth === 'user' ? [{ name: 'username', label: 'Username' }] : []),
              ...(auth === 'key' ? [{ name: 'apiKey', label: 'API key', type: 'password' as const, required: true }] : [{ name: 'password', label: 'Password', type: 'password' as const }]),
              { group: 'Categories', name: 'catMovie', label: 'Movies category', placeholder: 'movies', datalist: inspectPreview?.categories },
              { name: 'catSeries', label: 'TV shows category', placeholder: 'tv', datalist: inspectPreview?.categories },
              { name: 'catMusic', label: 'Music category', placeholder: 'music', datalist: inspectPreview?.categories },
              { name: 'category', label: 'Category for anything else', placeholder: 'muse', datalist: inspectPreview?.categories, hint: 'Leave empty if you set a category for each kind of media above.' },
            ]}
            onSubmit={async (v) => {
              const categories: { movie?: string; series?: string; music?: string } = {};
              if (v.catMovie?.trim()) categories.movie = v.catMovie.trim();
              if (v.catSeries?.trim()) categories.series = v.catSeries.trim();
              if (v.catMusic?.trim()) categories.music = v.catMusic.trim();
              const hasPerMedia = Object.keys(categories).length > 0;
              const res = await api<IntegrationTestRes & { id?: string }>('/download-clients', {
                json: {
                  name: v.name,
                  implementation: impl,
                  category: v.category?.trim() || (hasPerMedia ? '' : undefined),
                  ...(hasPerMedia ? { options: { categories } } : {}),
                  settings: clean({ url: v.url, username: v.username ?? '', password: v.password ?? '', apiKey: v.apiKey ?? '' }),
                },
              });
              if (res.warnings?.length) {
                setRecentWarnings({ clientId: res.id, warnings: res.warnings, directories: res.info?.directories });
                toast(`Connected ${v.name} with ${res.warnings.length} ${res.warnings.length === 1 ? 'thing' : 'things'} to check.`);
              } else {
                setRecentWarnings(null);
                toast(`Connected ${v.name}${res.version ? ` (${res.version})` : ''}.`);
              }
              setImpl(undefined);
              setInspectPreview(null);
              reload();
              refreshHealthAndMappings();
            }}
          />
          {inspectPreview && (
            <div className="st-inspect-box">
              <div>
                <strong>What the client reports{inspectPreview.version ? ` · ${inspectPreview.version}` : ''}</strong>
                {inspectPreview.defaultDownloadDir && <span className="muted"> · Download folder: <code>{inspectPreview.defaultDownloadDir}</code></span>}
              </div>
              {inspectPreview.categories.length > 0 && (
                <span className="muted">Categories: {inspectPreview.categories.join(', ')}</span>
              )}
              {inspectPreview.diagnostics.length > 0 && (
                <DiagnosticCallouts diagnostics={inspectPreview.diagnostics} />
              )}
            </div>
          )}
        </div>
      )}
    </Panel>
    <Panel title="Seeding" actions={<Link to="/seeding" className="pill pill-glass">Open Seeding</Link>}>
      <p className="settings-note">The Seeding page lists the torrents still seeding, torrents no title uses, and cross-seed matches.</p>
    </Panel>
    <PathMappings clients={data ?? []} refreshKey={mappingRefreshKey} onChanged={refreshHealthAndMappings} />
    <ConfigPanel section="downloads" />
    </>
  );
}

// ---------- Folder names (remote path mappings) ----------
type Mapping = { id: string; clientId: string | null; remote: string; local: string };
type AutoDetectPathRes = {
  checkedClients: number;
  unreachableClients: number;
  unresolvedClients: number;
  retriedGrabs: number;
  healed: { clientName: string; mapping: Mapping; matchedFiles: number }[];
  mappings: Mapping[];
};
function PathMappings({ clients, refreshKey, onChanged }: { clients: { id: string; name: string }[]; refreshKey?: number; onChanged?: () => void }) {
  const { data, error, reload } = useApi<Mapping[]>('/path-mappings');
  const [detecting, setDetecting] = useState(false);
  useEffect(() => {
    if (refreshKey && refreshKey > 0) reload();
  }, [refreshKey, reload]);
  if (!data) return error ? <Panel title="Folder names"><LoadError what="folder mappings" error={error} retry={reload} /></Panel> : null;
  const name = (id: string | null) => (id ? clients.find((c) => c.id === id)?.name ?? 'A removed client' : 'Every client');
  const runAutoDetect = async () => {
    setDetecting(true);
    try {
      const res = await api<AutoDetectPathRes>('/path-mappings/auto-detect', { method: 'POST' });
      reload();
      onChanged?.();
      const retryNote = res.retriedGrabs > 0 ? `retried ${res.retriedGrabs} ${res.retriedGrabs === 1 ? 'download' : 'downloads'}` : '';
      if (res.healed.length > 0) {
        const summary = res.healed.map((h) => `${h.clientName}: ${h.mapping.remote} → ${h.mapping.local}`).join(', ');
        toast(`Mapped ${summary}${retryNote ? ` and ${retryNote}` : ''}.`);
      } else if (retryNote) {
        toast(`Re-checked ${res.checkedClients} download ${res.checkedClients === 1 ? 'client' : 'clients'} and ${retryNote}.`);
      } else if (res.unreachableClients > 0) {
        toast(`Could not reach ${res.unreachableClients} download ${res.unreachableClients === 1 ? 'client' : 'clients'} (${res.checkedClients} checked). Check connection details above.`);
      } else if (res.unresolvedClients > 0) {
        toast(`Checked ${res.checkedClients} download ${res.checkedClients === 1 ? 'client' : 'clients'}: ${res.unresolvedClients} still ${res.unresolvedClients === 1 ? 'has' : 'have'} a folder Muse 360 can’t find. Add a mapping below.`);
      } else {
        toast(`Checked ${res.checkedClients} download ${res.checkedClients === 1 ? 'client' : 'clients'}: no mappings needed.`);
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setDetecting(false);
    }
  };
  return (
    <Panel
      title="Folder names"
      lede="When a download client runs in Docker or on another machine, tell Muse 360 what the client’s folders are called here."
      actions={
        <button className="pill pill-glass" disabled={detecting} onClick={() => void runAutoDetect()}>
          {detecting ? 'Checking…' : 'Find mappings'}
        </button>
      }
    >
      {data.length > 0 ? (
        <ul className="rows">
          {data.map((m) => (
            <li key={m.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  <StatusPill tone="muted">{name(m.clientId)}</StatusPill>
                  <code>{m.remote}</code> <span className="muted">→</span> <code>{m.local}</code>
                </span>
              </div>
              <div className="row-actions">
                <button className="pill pill-glass pill-sm pill-danger" onClick={async () => {
                  try { await api(`/path-mappings/${m.id}`, { method: 'DELETE' }); reload(); onChanged?.(); }
                  catch (e) { toast((e as Error).message); }
                }}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>No mappings yet. You only need one if a client reports a folder Muse 360 can’t find.</Empty>
      )}
      <h4 className="settings-subhead">Add a mapping</h4>
      <Form submit="Add mapping" fields={[
        { name: 'clientId', label: 'Download client', type: 'select', options: [['', 'Every client'], ...clients.map((c) => [c.id, c.name] as [string, string])] },
        { name: 'remote', label: 'The client calls it', placeholder: '/downloads', required: true, mono: true },
        { name: 'local', label: 'Muse 360 sees it as', placeholder: '/mnt/data/downloads', required: true, mono: true },
      ]} onSubmit={async (v) => { await api('/path-mappings', { json: { clientId: v.clientId || null, remote: v.remote, local: v.local } }); toast('Saved.'); reload(); onChanged?.(); }} />
    </Panel>
  );
}
