import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { clean, Form, fromForm, Panel, toForm, type Field } from '../settings-primitives.tsx';
import { IndexerDiagnosticSearchPanel, IndexerManagersPanel } from '../autonomy-ops-panels.tsx';
import { type ClientDiagnostic } from './integration-list.tsx';
import { DiagnosticCallouts } from './integration-list.tsx';
import { type Integration } from './integration-list.tsx';
import { type IntegrationHealthRes } from './integration-list.tsx';
import { IntegrationList } from './integration-list.tsx';
import { type IntegrationTestRes } from './integration-list.tsx';
import { safeHost } from './integration-list.tsx';

type IndexerOverviewRow = {
  id: string;
  health: {
    requestsToday: number;
    dailyApiLimit: number;
    grabsToday: number;
    dailyGrabLimit: number;
    avgLatencyMs: number;
    consecutiveFailures: number;
    cooldownUntil: string | null;
    status: 'healthy' | 'cooldown' | 'budget-exceeded' | 'disabled';
  } | null;
  caps: { modes: string[]; categoryCount: number; fetchedAt: string | null } | null;
  rssCursorPubDate: string | null;
};

export function Indexers() {
  const { data, reload } = useApi<Integration[]>('/indexers');
  const { data: overview, reload: reloadOverview } = useApi<{ indexers: IndexerOverviewRow[] }>('/indexers/overview');
  const { data: clients } = useApi<Integration[]>('/download-clients');
  const { data: health, reload: reloadHealth } = useApi<IntegrationHealthRes>('/system/integrations/health');
  const [recentWarnings, setRecentWarnings] = useState<ClientDiagnostic[]>([]);
  const [showAdvancedDirect, setShowAdvancedDirect] = useState(false);
  const [testingAll, setTestingAll] = useState(false);
  const [capsBusyId, setCapsBusyId] = useState<string | null>(null);

  const options: Field[] = [
    { name: 'enableRss', label: 'Watch its feed for new releases', type: 'checkbox' },
    { name: 'enableAutomaticSearch', label: 'Use it in automatic searches', type: 'checkbox' },
    { name: 'enableInteractiveSearch', label: 'Use it when you search by hand', type: 'checkbox' },
    { name: 'categories', label: 'Categories (comma-separated IDs)', placeholder: 'Auto by media type (e.g. 2000, 5000, 3000)', mono: true, hint: 'Leave blank to use default Movie/TV/Music category ranges.' },
    { name: 'minimumSeeders', label: 'Minimum seeders', type: 'number', zero: 'Any', hint: 'Torrents with fewer are skipped.' },
    { group: 'Seeding & Hit-and-Run', name: 'seedRatioLimit', label: 'Seed ratio goal', type: 'number', zero: 'Keep seeding', hint: 'Remove imported torrents from the client once upload ratio reaches this (e.g. 2).' },
    { name: 'seedTimeMinutes', label: 'Seed time goal', type: 'number', unit: 'minutes', zero: 'Keep seeding', hint: 'Remove imported torrents once seeded this many minutes (e.g. 10080 for 7 days).' },
    { name: 'minSeedRatio', label: 'Hit-and-Run min ratio', type: 'number', zero: 'Off', hint: 'Protect active torrents from auto-removal or retention until upload ratio reaches this floor.' },
    { name: 'minSeedTimeMinutes', label: 'Hit-and-Run min seed time', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Protect active torrents from removal/retention until seeded at least this many minutes.' },
    { group: 'Budgets & Routing', name: 'dailyApiLimit', label: 'Daily API search budget', type: 'number', zero: 'Unlimited', hint: 'Pause automatic searches on this indexer after this many UTC daily requests.' },
    { name: 'dailyGrabLimit', label: 'Daily grab limit', type: 'number', zero: 'Unlimited', hint: 'Maximum downloads grabbed per UTC day from this indexer.' },
    { name: 'downloadClientId', label: 'Send its downloads to', type: 'select', options: [['', 'Any suitable client'], ...(clients ?? []).map((c): [string, string] => [c.id, c.name])] },
    { group: 'Proxy & Cloudflare bypass', name: 'proxyUrl', label: 'HTTP/HTTPS proxy URL', type: 'url', placeholder: 'http://proxy:8080', mono: true, hint: 'Optional outbound proxy for this indexer.' },
    { name: 'flaresolverrUrl', label: 'FlareSolverr URL', type: 'url', placeholder: 'http://flaresolverr:8191/v1', mono: true, hint: 'Optional FlareSolverr v1 endpoint used on Cloudflare challenges.' },
  ];

  const overviewById = new Map((overview?.indexers ?? []).map((i) => [i.id, i]));
  const healthById = new Map((health?.indexers ?? []).map((i) => [i.id, i]));
  const refreshAll = () => { reload(); reloadOverview(); reloadHealth(); };

  const testAllIndexers = async () => {
    setTestingAll(true);
    try {
      const r = await api<{ tested: number; passed: number; failed: number }>('/indexers/test-all', { method: 'POST' });
      toast(`Tested ${r.tested} indexers: ${r.passed} passed${r.failed ? `, ${r.failed} failed` : ''}.`);
      refreshAll();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setTestingAll(false);
    }
  };

  const refreshCaps = async (id: string, name: string) => {
    setCapsBusyId(id);
    try {
      await api(`/indexers/${id}/refresh-caps`, { method: 'POST' });
      toast(`Refreshed capabilities for ${name}.`);
      reloadOverview();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setCapsBusyId(null);
    }
  };

  const resetCooldown = async (id: string, name: string) => {
    try {
      await api(`/indexers/${id}/reset-health`, { method: 'POST' });
      toast(`Cleared cooldown for ${name}.`);
      refreshAll();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <>
    <IndexerManagersPanel indexers={data} onIndexersChanged={refreshAll} />
    <Panel
      title="Synced indexers"
      lede="Search sources synced from Prowlarr or Jackett, with live daily API budgets, cached capabilities, and automatic backoff."
      actions={data && data.length > 0 ? (
        <button type="button" className="pill pill-glass" disabled={testingAll} onClick={() => void testAllIndexers()}>
          {testingAll ? 'Testing all…' : 'Test all'}
        </button>
      ) : undefined}
    >
      {recentWarnings.length > 0 && <DiagnosticCallouts diagnostics={recentWarnings} />}
      <IntegrationList
        base="/indexers"
        rows={data}
        reload={refreshAll}
        options={options}
        optionsToForm={(fields, values) => ({
          ...toForm(fields, values),
          categories: Array.isArray(values.categories) ? values.categories.join(', ') : '',
        })}
        optionsFromForm={(fields, v) => {
          const baseObj = fromForm(fields, v);
          const cats = (v.categories ?? '')
            .split(/[\s,]+/)
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n > 0);
          return {
            ...baseObj,
            categories: cats,
            proxyUrl: (v.proxyUrl ?? '').trim(),
            flaresolverrUrl: (v.flaresolverrUrl ?? '').trim(),
          };
        }}
        healthById={healthById}
        onMapped={refreshAll}
        renderRowMeta={(r) => {
          const ov = overviewById.get(r.id);
          if (!ov) return null;
          const h = ov.health;
          const pct = h && h.dailyApiLimit > 0 ? Math.min(100, Math.round((h.requestsToday / h.dailyApiLimit) * 100)) : 0;
          const barCls = pct >= 95 ? 'is-bad' : pct >= 75 ? 'is-warn' : '';
          return (
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', marginTop: 4 }}>
              {h && h.dailyApiLimit > 0 && (
                <span className="st-budget-wrap">
                  <span>API {h.requestsToday}/{h.dailyApiLimit}</span>
                  <span className={`st-budget-bar ${barCls}`}><span style={{ width: `${pct}%` }} /></span>
                </span>
              )}
              {h && h.dailyGrabLimit > 0 && (
                <span className="st-budget-wrap">Grabs {h.grabsToday}/{h.dailyGrabLimit}</span>
              )}
              {ov.caps && (
                <small className="muted">
                  Caps: {ov.caps.modes.join(', ') || 'search'} · {ov.caps.categoryCount} categories
                </small>
              )}
              {(h?.status === 'cooldown' || (r.disabledUntil && new Date(r.disabledUntil) > new Date())) && (
                <button type="button" className="link-btn" onClick={() => void resetCooldown(r.id, r.name)}>
                  Clear cooldown
                </button>
              )}
            </div>
          );
        }}
        renderExtraActions={(r) => r.implementation !== 'slskd' ? (
          <button type="button" className="pill pill-glass" disabled={capsBusyId === r.id} onClick={() => void refreshCaps(r.id, r.name)}>
            {capsBusyId === r.id ? 'Caps…' : 'Refresh caps'}
          </button>
        ) : null}
        editFields={(r) => {
          const manager = r.options?.managedBy === 'prowlarr'
            ? 'Prowlarr'
            : r.options?.managedBy === 'jackett'
              ? 'Jackett'
              : null;
          if (manager) {
            const initial: Record<string, string> = { name: r.name, priority: String(r.priority ?? 25) };
            return {
              fields: [
                { name: 'name', label: 'Display name', required: true },
                { name: 'priority', label: 'Priority', type: 'number', hint: `Lower numbers are preferred (default 25). URL and API key are managed by ${manager} — update them there and click Sync now.` },
              ],
              initial,
              buildPatch: (v) => ({
                name: v.name,
                priority: Number(v.priority || 25),
              }),
            };
          }
          const initial: Record<string, string> = { name: r.name, url: r.settings.url ?? '', apiKey: '', priority: String(r.priority ?? 25), allowOffline: '' };
          return {
            fields: [
              { name: 'name', label: 'Name', required: true },
              { name: 'url', label: 'Endpoint URL', type: 'url', required: true },
              { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'Leave blank to keep saved key' },
              { name: 'priority', label: 'Priority', type: 'number', hint: 'Lower numbers are preferred (default 25).' },
              { name: 'allowOffline', label: 'Save without testing connection (for offline indexers)', type: 'checkbox' },
            ],
            initial,
            buildPatch: (v) => ({
              name: v.name,
              priority: Number(v.priority || 25),
              ...(v.allowOffline === 'true' ? { allowOffline: true } : {}),
              settings: clean({ url: v.url, ...(v.apiKey ? { apiKey: v.apiKey } : {}) }),
            }),
          };
        }}
        emptyText="No indexers synced yet. Connect Prowlarr or Jackett above to bring in your configured trackers and Usenet indexers."
        label={(r) => {
          const source = r.options?.managedBy === 'prowlarr'
            ? 'Prowlarr'
            : r.options?.managedBy === 'jackett'
              ? 'Jackett'
              : 'Direct';
          const proto = r.implementation === 'newznab' ? 'Usenet' : r.implementation === 'slskd' ? 'Soulseek' : 'Torrent';
          return `${source} · ${proto} · ${safeHost(r.settings.url)}`;
        }}
      />
      <div className="panel-sub">
        <button
          type="button"
          className="link-btn"
          aria-expanded={showAdvancedDirect}
          onClick={() => setShowAdvancedDirect((v) => !v)}
        >
          {showAdvancedDirect ? '▾' : '▸'} Advanced: add a direct Newznab, Torznab, or Soulseek (slskd) endpoint
        </button>
        {showAdvancedDirect && (
          <div className="settings-subcard">
            <div className="subcard-head">
              <strong>Add direct endpoint</strong>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Most setups connect Prowlarr or Jackett above. Only add a direct endpoint if you use a standalone Usenet (Newznab) provider or Soulseek (<code>slskd</code>) without an indexer manager.
            </p>
            <Form submit="Test and add" onCancel={() => setShowAdvancedDirect(false)} fields={[
              { name: 'implementation', label: 'Protocol', type: 'select', options: [['newznab', 'Newznab (Usenet)'], ['slskd', 'Soulseek (slskd — music)'], ['torznab', 'Torznab (custom)']] },
              { name: 'name', label: 'Name', required: true },
              { name: 'url', label: 'Endpoint URL', type: 'url', required: true, placeholder: 'http://localhost:9696/1/api' },
              { name: 'apiKey', label: 'API key', type: 'password' },
            ]} onSubmit={async (v) => {
              const res = await api<IntegrationTestRes>('/indexers', { json: { name: v.name, implementation: v.implementation, settings: clean({ url: v.url, apiKey: v.apiKey }) } });
              setRecentWarnings(res.warnings ?? []);
              setShowAdvancedDirect(false);
              refreshAll();
            }} />
          </div>
        )}
      </div>
    </Panel>
    <IndexerDiagnosticSearchPanel />
    </>
  );
}
