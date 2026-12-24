import { useEffect, useId, useRef, useState } from 'react';
import { absolute, api, bytes, useApi } from '../api.ts';
import { plexPopup } from '../auth.tsx';
import { toast } from '../library.ts';
import { AddFromServers, CopyBox, Empty, Form, KindTag, LoadError, Panel, SettingRow, StatusPill } from '../settings-primitives.tsx';
import { PosterOverlaysPanel } from '../ecosystem-panels.tsx';
import { del } from './shared.ts';

// ---------- Media servers ----------
type PlexServer = { name: string; machineId: string; owned: boolean; connections: { uri: string; local: boolean; relay: boolean }[] };
export function Servers() {
  const { data, error, reload } = useApi<{ id: string; kind: string; name: string; settings: { url: string } }[]>('/media-servers');
  const { data: hook } = useApi<{ path: string }>('/webhooks/url');
  const [plex, setPlex] = useState<{ user: string; servers: PlexServer[] }>();
  const [jelly, setJelly] = useState(false);
  const [subsonic, setSubsonic] = useState(false);
  const [manual, setManual] = useState(false);
  const [open, setOpen] = useState<{ id: string; what: 'folders' | 'unmatched' | 'health' }>();
  const [importingHistoryId, setImportingHistoryId] = useState<string | null>(null);
  const plexAbortRef = useRef<AbortController | null>(null);
  const connectLabelId = useId();
  useEffect(() => () => { plexAbortRef.current?.abort(); }, []);
  const toggle = (id: string, what: 'folders' | 'unmatched' | 'health') => setOpen(open?.id === id && open.what === what ? undefined : { id, what });
  const signInPlex = async () => {
    plexAbortRef.current?.abort();
    const ctrl = new AbortController();
    plexAbortRef.current = ctrl;
    try {
      const r = await plexPopup<{ done: boolean; user?: { username: string }; servers?: PlexServer[] }>('/plex/pin', (id) => `/plex/pin/${id}`, { signal: ctrl.signal, checkMethod: 'POST' });
      setPlex({ user: r.user!.username, servers: r.servers! });
      setJelly(false);
      setSubsonic(false);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') toast((e as Error).message);
    } finally {
      if (plexAbortRef.current === ctrl) plexAbortRef.current = null;
    }
  };
  const addPlex = async (name: string, settings: { machineId: string } | { url: string }) => {
    try {
      await api('/media-servers', { json: { kind: 'plex', name, settings } });
      toast(`Connected ${name}. Muse 360 is reading what’s on it; then you can add its titles to your library here.`);
      setPlex(undefined);
      setManual(false);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const srvLabel = (k: string) => (k === 'plex' ? 'Plex' : k === 'emby' ? 'Emby' : k === 'subsonic' ? 'Navidrome' : 'Jellyfin');
  return (
    <>
    <Panel
      title="Plex, Jellyfin and Navidrome"
      lede="Muse 360 tells your media server about new files, reads what has been watched or played, and can add titles it finds there."
    >
      {data && data.length > 0 ? (
        <ul className="rows">
          {data.map((s) => (
            <li key={s.id} className={`row${open?.id === s.id ? ' row-open' : ''}`}>
              <div className="row-main">
                <span className="row-title">
                  {s.name}
                  <StatusPill tone="info">{srvLabel(s.kind)}</StatusPill>
                </span>
                <small className="muted">{srvLabel(s.kind)}, {s.settings.url}</small>
              </div>
              <div className="row-actions">
                <button className="pill pill-glass pill-sm" aria-expanded={open?.id === s.id && open.what === 'unmatched'} onClick={() => toggle(s.id, 'unmatched')}>Unmatched</button>
                {s.kind !== 'subsonic' && <button className="pill pill-glass pill-sm" aria-expanded={open?.id === s.id && open.what === 'health'} onClick={() => toggle(s.id, 'health')}>Health</button>}
                <button className="pill pill-glass pill-sm" aria-expanded={open?.id === s.id && open.what === 'folders'} onClick={() => toggle(s.id, 'folders')}>Folders</button>
                <details className="row-more">
                  <summary className="pill pill-glass pill-sm">More</summary>
                  <div className="row-more-menu">
                    {s.kind !== 'subsonic' && <button className="pill pill-glass pill-sm" disabled={importingHistoryId === s.id} onClick={async () => {
                      setImportingHistoryId(s.id);
                      try { await api(`/media-servers/${s.id}/import-history`, { method: 'POST' }); toast(`Bringing in what people watched on ${s.name} before Muse 360 was connected. It shows up in History.`); }
                      catch (e) { toast((e as Error).message); }
                      finally { setImportingHistoryId((cur) => (cur === s.id ? null : cur)); }
                    }}>{importingHistoryId === s.id ? 'Starting…' : 'Import history'}</button>}
                    <button className="pill pill-glass pill-sm pill-danger" onClick={() => del(`/media-servers/${s.id}`, s.name, reload)}>Disconnect</button>
                  </div>
                </details>
              </div>
              {open?.id === s.id && (
                <div className="row-detail">
                  {open.what === 'folders' ? <ServerFolders id={s.id} kind={s.kind} /> : open.what === 'health' && s.kind !== 'subsonic' ? <ServerHealth id={s.id} /> : <ServerUnmatched id={s.id} />}
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : data ? (
        <Empty>No media servers connected yet. Connect one below so Muse 360 can read what has been watched and tell the server about new files.</Empty>
      ) : error ? (
        <LoadError what="your media servers" error={error} retry={reload} />
      ) : null}
      {data && data.length > 0 && <AddFromServers kinds={['movie', 'show']} />}
      {!plex && (
        <div className="settings-list">
          <div className="setting-row setting-row-block">
            <div className="setting-row-main">
              <span className="setting-row-title" id={connectLabelId}>Connect a media server</span>
              <small>Plex asks you to sign in; the others need an address and a key or password.</small>
            </div>
            <div className="toolbar" role="group" aria-labelledby={connectLabelId}>
              <button type="button" className="pill pill-glass pill-sm" onClick={signInPlex}>Connect Plex</button>
              <button type="button" className="pill pill-glass pill-sm" aria-expanded={jelly} onClick={() => { setJelly((j) => !j); setSubsonic(false); }}>Connect Jellyfin or Emby</button>
              <button type="button" className="pill pill-glass pill-sm" aria-expanded={subsonic} onClick={() => { setSubsonic((s) => !s); setJelly(false); }}>Connect Navidrome</button>
            </div>
          </div>
        </div>
      )}
      {plex && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Choose a Plex server ({plex.user})</strong>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => { setPlex(undefined); setManual(false); }}>Cancel</button>
          </div>
          <p className="settings-note">Muse 360 tries every address the server has and switches if one stops working.</p>
          <div className="toolbar">
            {plex.servers.map((s) => (
              <button key={s.machineId} className="pill pill-glass" onClick={() => addPlex(s.name, { machineId: s.machineId })}>{s.name}{s.owned ? '' : ' (shared with you)'}</button>
            ))}
            {plex.servers.length === 0 && <p className="muted">No Plex servers on this account.</p>}
            <button className="pill pill-glass" onClick={() => setManual(!manual)}>{manual ? 'Hide the address form' : 'Enter an address instead'}</button>
          </div>
          {manual && (
            <Form submit="Connect" onCancel={() => setManual(false)} fields={[{ name: 'name', label: 'Name', placeholder: 'Living room', required: true }, { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:32400', required: true, hint: 'Muse 360 will only use this address.' }]}
              onSubmit={(v) => addPlex(v.name!, { url: v.url! })} />
          )}
        </div>
      )}
      {jelly && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Connect Jellyfin or Emby</strong>
          </div>
          <Form submit="Connect" onCancel={() => setJelly(false)} fields={[
            { name: 'kind', label: 'Server', type: 'select', options: [['jellyfin', 'Jellyfin'], ['emby', 'Emby']] },
            { name: 'name', label: 'Name', placeholder: 'Living room', required: true },
            { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:8096', required: true },
            { name: 'apiKey', label: 'API key', type: 'password', required: true, hint: 'Dashboard → API Keys in Jellyfin.' },
          ]} onSubmit={async (v) => { await api('/media-servers', { json: { kind: v.kind, name: v.name, settings: { url: v.url, apiKey: v.apiKey } } }); setJelly(false); reload(); }} />
        </div>
      )}
      {subsonic && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Connect Navidrome or another OpenSubsonic server</strong>
          </div>
          <Form submit="Connect" onCancel={() => setSubsonic(false)} fields={[
            { name: 'name', label: 'Name', placeholder: 'Navidrome', required: true },
            { name: 'url', label: 'Address', type: 'url', placeholder: 'http://192.168.1.10:4533', required: true },
            { name: 'username', label: 'Username', required: true },
            { name: 'password', label: 'Password', type: 'password', required: true },
          ]} onSubmit={async (v) => { await api('/media-servers', { json: { kind: 'subsonic', name: v.name, settings: { url: v.url, username: v.username, password: v.password } } }); setSubsonic(false); reload(); }} />
        </div>
      )}
      {hook && (
        <div className="settings-stack">
          <h4 className="settings-subhead">Webhook for instant updates</h4>
          <p className="settings-note">Paste this into Plex (Settings → Webhooks) or the Jellyfin Webhook plugin so Muse 360 hears about plays straight away.</p>
          <CopyBox value={absolute(hook.path)} label="webhook URL" />
        </div>
      )}
    </Panel>
    <PosterOverlaysPanel />
    </>
  );
}

type HealthRes = {
  kind?: 'plex' | 'jellyfin' | 'emby';
  version: string;
  operatingSystem?: string;
  hasPendingRestart?: boolean;
  update: { updateAvailable: boolean; version?: string };
  cpu: { host: number; process: number } | null;
  memory: { host: number; process: number } | null;
  bandwidth: { lanBytes: number; wanBytes: number };
  unavailable: { ratingKey: string; title: string; sectionTitle: string; file?: string }[];
  tasks?: { id: string; name: string; state: string; lastStatus?: string }[];
};

function ServerHealth({ id }: { id: string }) {
  const { data, error, reload } = useApi<HealthRes>(`/media-servers/${id}/health`);
  const [busy, setBusy] = useState<string>();
  const run = async (action: 'empty-trash' | 'clean-bundles' | 'optimize-db' | 'scan-library' | 'clean-cache', taskId?: string) => {
    setBusy(taskId ?? action);
    try {
      const r = await api<{ message: string }>(`/media-servers/${id}/maintenance`, { json: { action, ...(taskId ? { taskId } : {}) } });
      toast(r.message);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  if (error) return <LoadError what="the server’s health" error={error} retry={reload} />;
  if (!data) return <p className="muted">Checking the server…</p>;
  const isPlex = (data.kind ?? 'plex') === 'plex';
  const srvName = data.kind === 'jellyfin' ? 'Jellyfin' : data.kind === 'emby' ? 'Emby' : 'Plex';
  return (
    <div className="settings-stack">
      <dl className="kpi-grid">
        <div className="kpi-card">
          <dt>{srvName} version</dt>
          <dd>
            {data.version}
            {data.update.updateAvailable && <> <StatusPill tone="warn">Update{data.update.version ? ` ${data.update.version}` : ' available'}</StatusPill></>}
            {data.hasPendingRestart && <> <StatusPill tone="warn">Restart pending</StatusPill></>}
          </dd>
        </div>
        {data.operatingSystem && <div className="kpi-card"><dt>Host system</dt><dd>{data.operatingSystem}</dd></div>}
        {data.cpu && <div className="kpi-card"><dt>CPU (host / {srvName})</dt><dd>{data.cpu.host.toFixed(0)}% / {data.cpu.process.toFixed(0)}%</dd></div>}
        {data.memory && <div className="kpi-card"><dt>Memory (host / {srvName})</dt><dd>{data.memory.host.toFixed(0)}% / {data.memory.process.toFixed(0)}%</dd></div>}
        {isPlex && <div className="kpi-card"><dt>Data sent in 24 hours</dt><dd>{bytes(data.bandwidth.lanBytes)} local · {bytes(data.bandwidth.wanBytes)} remote</dd></div>}
      </dl>
      <div className="toolbar">
        {isPlex ? (
          <>
            <button className="pill pill-glass pill-sm" disabled={busy === 'empty-trash'} onClick={() => void run('empty-trash')}>{busy === 'empty-trash' ? 'Emptying…' : 'Empty trash'}</button>
            <button className="pill pill-glass pill-sm" disabled={busy === 'clean-bundles'} onClick={() => void run('clean-bundles')}>{busy === 'clean-bundles' ? 'Cleaning…' : 'Clean bundles'}</button>
            <button className="pill pill-glass pill-sm" disabled={busy === 'optimize-db'} onClick={() => void run('optimize-db')}>{busy === 'optimize-db' ? 'Optimizing…' : 'Optimize database'}</button>
          </>
        ) : (
          <>
            <button className="pill pill-glass pill-sm" disabled={busy === 'scan-library'} onClick={() => void run('scan-library')}>{busy === 'scan-library' ? 'Scanning…' : 'Scan libraries'}</button>
            <button className="pill pill-glass pill-sm" disabled={busy === 'clean-cache'} onClick={() => void run('clean-cache')}>{busy === 'clean-cache' ? 'Cleaning…' : 'Clean cache'}</button>
          </>
        )}
      </div>
      {data.tasks && data.tasks.length > 0 && (
        <div className="settings-stack">
          <h4 className="settings-subhead">Scheduled tasks</h4>
          <ul className="rows">
            {data.tasks.slice(0, 8).map((t) => (
              <li key={t.id} className="row">
                <div className="row-main"><span className="row-title">{t.name}</span><small className="muted">{t.state}{t.lastStatus ? ` · Last: ${t.lastStatus}` : ''}</small></div>
                <div className="row-actions">
                  <button className="pill pill-glass pill-sm" disabled={busy === t.id} onClick={() => void run('scan-library', t.id)}>{busy === t.id ? 'Starting…' : 'Run now'}</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.unavailable.length > 0 && (
        <div className="settings-stack">
          <p className="s-problem">{data.unavailable.length} {data.unavailable.length === 1 ? 'title has' : 'titles have'} no file on disk.</p>
          <ul className="rows">
            {data.unavailable.slice(0, 10).map((u) => (
              <li key={u.ratingKey} className="row">
                <div className="row-main"><span className="row-title">{u.title}</span><small className="muted">{u.sectionTitle}{u.file ? ` · ${u.file}` : ''}</small></div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

type Unmatched = { key: string; type: string; title: string; year: number | null; parentTitle?: string | null; file: string | null; match: string };
type PickKind = 'movie' | 'series' | 'artist' | 'album';
const pickKindFor = (type: string): PickKind | null =>
  type === 'movie' ? 'movie' : type === 'show' ? 'series' : type === 'artist' ? 'artist' : type === 'album' ? 'album' : null;
const unmatchedLabel = (type: string) =>
  type === 'movie' ? 'Movie' : type === 'show' ? 'Show' : type === 'artist' ? 'Artist' : type === 'album' ? 'Album' : type;
/** Titles on the server MUSE couldn't match by ID: pick the library title by hand, or ignore them. */
function ServerUnmatched({ id }: { id: string }) {
  const [ignored, setIgnored] = useState(false);
  const { data, error, reload } = useApi<Unmatched[]>(`/media-servers/${id}/unmatched${ignored ? '?ignored=1' : ''}`);
  const [picking, setPicking] = useState<string>();
  const set = async (key: string, body: object) => {
    try { await api(`/media-servers/${id}/items/${key}`, { json: body }); setPicking(undefined); reload(); } catch (e) { toast((e as Error).message); }
  };
  return (
    <div className="settings-stack">
      <div className="chips" role="group" aria-label="Show">
        <button type="button" aria-pressed={!ignored} onClick={() => setIgnored(false)}>Not matched</button>
        <button type="button" aria-pressed={ignored} onClick={() => setIgnored(true)}>Ignored</button>
      </div>
      {error && !data ? (
        <LoadError what="unmatched titles" error={error} retry={reload} />
      ) : data?.length === 0 ? (
        <p className="muted">{ignored ? 'Nothing ignored.' : 'Everything on this server is matched to the library.'}</p>
      ) : data && (
        <ul className="rows">
          {data.map((u) => {
            const pickKind = pickKindFor(u.type);
            return (
              <li key={u.key} className={`row${picking === u.key ? ' row-open' : ''}`}>
                <div className="row-main">
                  <span className="row-title">
                    <KindTag kind={u.type} />
                    {u.title}{u.year ? ` (${u.year})` : ''}
                  </span>
                  <small className="muted row-sub">{[unmatchedLabel(u.type), u.parentTitle, u.file].filter(Boolean).join(', ')}</small>
                </div>
                <div className="row-actions">
                  {ignored
                    ? <button className="pill pill-glass pill-sm" onClick={() => set(u.key, {})}>Stop ignoring</button>
                    : <>
                        {pickKind && <button className="pill pill-glass pill-sm" aria-expanded={picking === u.key} onClick={() => setPicking(picking === u.key ? undefined : u.key)}>Match</button>}
                        <button className="pill pill-glass pill-sm" onClick={() => set(u.key, { ignore: true })}>Ignore</button>
                      </>}
                </div>
                {picking === u.key && pickKind && <div className="row-detail"><PickTitle kind={pickKind} initial={u.title} onPick={(workId) => set(u.key, { workId })} /></div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function PickTitle({ kind, initial, onPick }: { kind: PickKind; initial: string; onPick: (workId: string) => void }) {
  const [q, setQ] = useState(initial);
  const { data } = useApi<{ id: string; kind: string; title: string; artistName?: string | null; year: number | null }[]>(q.trim() ? `/library/search?q=${encodeURIComponent(q.trim())}&limit=20` : null);
  const hits = data?.filter((h) => h.kind === kind) ?? [];
  const noun = kind === 'movie' ? 'movie' : kind === 'series' ? 'show' : kind;
  return (
    <div className="settings-stack">
      <div className="settings-list">
        <SettingRow label="Find it in your library" control={(ids) => <input {...ids} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />} />
      </div>
      {data && hits.length === 0 && <p className="muted">No {noun} in the library by that name. Add it first, then match.</p>}
      {hits.length > 0 && <div className="toolbar">{hits.map((h) => <button key={h.id} className="pill pill-glass pill-sm" onClick={() => onPick(h.id)}>{h.title}{h.artistName ? ` · ${h.artistName}` : ''}{h.year ? ` (${h.year})` : ''}</button>)}</div>}
    </div>
  );
}

type FolderInfo = { libraries: { name: string; locations: string[] }[]; mappings: { from: string; to: string }[]; suggestions: { from: string; to: string }[]; roots: { path: string; seenAs: string; covered: boolean }[] };
/** Where the media server sees MUSE's library folders, so new downloads get scanned in the right place. */
function ServerFolders({ id, kind }: { id: string; kind: string }) {
  const { data, error, reload } = useApi<FolderInfo>(`/media-servers/${id}/folders`);
  if (!data) return error ? <LoadError what="the server’s folders" error={error} retry={reload} /> : <p className="muted">Asking the server for its library folders…</p>;
  const save = async (mappings: FolderInfo['mappings']) => {
    try { await api(`/media-servers/${id}/folders`, { method: 'PUT', json: mappings }); reload(); } catch (e) { toast((e as Error).message); }
  };
  const missing = data.roots.filter((r) => !r.covered);
  return (
    <div className="settings-stack">
      <p className="settings-note">When Muse 360 adds a file it asks {kind === 'plex' ? 'Plex' : 'the server'} to scan just that folder, so say where the server sees your files if its path differs (Docker, another machine).</p>
      {data.libraries.length > 0 && <p className="settings-note">Library folders on the server: {data.libraries.map((l) => `${l.name} (${l.locations.join(', ')})`).join('; ')}</p>}
      {data.roots.length > 0 && (
        <ul className="rows">
          {data.roots.map((r) => (
            <li key={r.path} className="row">
              <div className="row-main">
                <span className="row-title"><code>{r.path}</code></span>
                <small className={r.covered ? 'muted' : 's-problem'}>{data.libraries.length === 0 ? `Scans are sent as ${r.seenAs}` : r.covered ? (r.seenAs === r.path ? 'The server sees it at the same path' : `The server sees it as ${r.seenAs}`) : `The server has no library folder for ${r.seenAs}`}</small>
              </div>
              <StatusPill tone={r.covered ? 'ok' : 'bad'}>{r.covered ? 'Matched' : 'Not mapped'}</StatusPill>
            </li>
          ))}
        </ul>
      )}
      {data.suggestions.map((m) => (
        <div key={m.from} className="callout">
          <span>The server probably sees <code>{m.from}</code> as <code>{m.to}</code>.</span>
          <div className="toolbar"><button className="pill pill-glass pill-sm" onClick={() => save([...data.mappings, m])}>Use this mapping</button></div>
        </div>
      ))}
      {data.mappings.length > 0 && (
        <ul className="rows">
          {data.mappings.map((m) => (
            <li key={m.from} className="row">
              <div className="row-main"><span className="row-title"><code>{m.from}</code> → <code>{m.to}</code></span></div>
              <div className="row-actions">
                <button className="pill pill-glass pill-sm pill-danger" onClick={() => save(data.mappings.filter((x) => x !== m))}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {(missing.length > 0 || data.mappings.length > 0 || data.libraries.length === 0) && (
        <Form submit="Add folder mapping" fields={[{ name: 'from', label: 'Folder in Muse 360', placeholder: missing[0]?.path ?? '/mnt/media/movies', required: true, mono: true }, { name: 'to', label: 'Same folder on the server', placeholder: '/data/movies', required: true, mono: true }]}
          onSubmit={(v) => save([...data.mappings.filter((x) => x.from !== v.from), { from: v.from!, to: v.to! }])} />
      )}
    </div>
  );
}
