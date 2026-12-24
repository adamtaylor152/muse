import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Advanced, clean, Form, fromForm, Panel, toForm, type Field } from '../settings-primitives.tsx';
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
  const [directFormKey, setDirectFormKey] = useState(0);
  const [testingAll, setTestingAll] = useState(false);
  const [capsBusyId, setCapsBusyId] = useState<string | null>(null);

  const options: Field[] = [
    { name: 'enableRss', label: 'Watch its feed for new releases', type: 'checkbox' },
    { name: 'enableAutomaticSearch', label: 'Use it in automatic searches', type: 'checkbox' },
    { name: 'enableInteractiveSearch', label: 'Use it when you search by hand', type: 'checkbox' },
    { name: 'minimumSeeders', label: 'Minimum seeders', type: 'number', zero: 'Any', hint: 'Torrents with fewer are skipped.' },
    { group: 'Seeding', name: 'seedRatioLimit', label: 'Stop seeding at ratio', type: 'number', zero: 'Keep seeding', hint: 'Imported torrents are removed from the client once they reach this upload ratio, for example 2.' },
    { name: 'seedTimeMinutes', label: 'Stop seeding after', type: 'number', unit: 'minutes', zero: 'Keep seeding', hint: 'Imported torrents are removed once they have seeded this long; 10080 is 7 days.' },
    { name: 'minSeedRatio', label: 'Never remove below ratio', type: 'number', zero: 'Off', hint: 'A torrent is not removed, by a rule or by clean-up, until it reaches this upload ratio.' },
    { name: 'minSeedTimeMinutes', label: 'Never remove before', type: 'number', unit: 'minutes', zero: 'Off', hint: 'A torrent is not removed until it has seeded at least this long.' },
    { group: 'Limits', name: 'dailyApiLimit', label: 'Searches a day', type: 'number', zero: 'Unlimited', hint: 'Automatic searches on this indexer stop for the day (UTC) after this many requests.' },
    { name: 'dailyGrabLimit', label: 'Downloads a day', type: 'number', zero: 'Unlimited', hint: 'The most releases taken from this indexer in a day (UTC).' },
    { name: 'downloadClientId', label: 'Send its downloads to', type: 'select', options: [['', 'Any suitable client'], ...(clients ?? []).map((c): [string, string] => [c.id, c.name])] },
    { name: 'categories', label: 'Categories', placeholder: '2000, 5000, 3000', mono: true, hint: 'Category IDs separated by commas; leave empty to use the usual movie, TV and music ranges.', advanced: true },
    { name: 'proxyUrl', label: 'Proxy address', type: 'url', placeholder: 'http://proxy:8080', mono: true, hint: 'Requests to this indexer go through this HTTP or HTTPS proxy.', advanced: true },
    { name: 'flaresolverrUrl', label: 'FlareSolverr address', type: 'url', placeholder: 'http://flaresolverr:8191/v1', mono: true, hint: 'Used when the indexer answers with a Cloudflare challenge.', advanced: true },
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
      lede="Indexers brought in from Prowlarr or Jackett, and any you added directly."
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
            <div className="toolbar">
              {h && h.dailyApiLimit > 0 && (
                <span className="st-budget-wrap">
                  <span>Searches {h.requestsToday}/{h.dailyApiLimit}</span>
                  <span className={`st-budget-bar ${barCls}`}><span style={{ width: `${pct}%` }} /></span>
                </span>
              )}
              {h && h.dailyGrabLimit > 0 && (
                <span className="st-budget-wrap">Downloads {h.grabsToday}/{h.dailyGrabLimit}</span>
              )}
              {ov.caps && (
                <small className="muted">
                  Supports {ov.caps.modes.join(', ') || 'search'} · {ov.caps.categoryCount} categories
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
          <button type="button" className="pill pill-glass pill-sm" disabled={capsBusyId === r.id} onClick={() => void refreshCaps(r.id, r.name)}>
            {capsBusyId === r.id ? 'Refreshing…' : 'Check what it supports'}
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
                { name: 'priority', label: 'Priority', type: 'number', hint: `Lower numbers are tried first; the default is 25. The address and API key come from ${manager}, so change them there and sync again.` },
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
              { name: 'apiKey', label: 'API key', type: 'password', placeholder: 'Leave empty to keep the saved key' },
              { name: 'priority', label: 'Priority', type: 'number', hint: 'Lower numbers are tried first; the default is 25.' },
              { name: 'allowOffline', label: 'Save without testing the connection', type: 'checkbox', hint: 'For an indexer that is offline right now.' },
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
        emptyText="No indexers yet. Connect Prowlarr or Jackett above, or add one directly below."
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
      <Advanced key={directFormKey} label="Add an indexer directly">
        <p className="settings-note">
          Most setups connect Prowlarr or Jackett above. Add one here only if you use a Usenet (Newznab) provider or Soulseek (<code>slskd</code>) on its own.
        </p>
        <Form submit="Test and add" onCancel={() => setDirectFormKey((n) => n + 1)} fields={[
          { name: 'implementation', label: 'Protocol', type: 'select', options: [['newznab', 'Newznab (Usenet)'], ['slskd', 'Soulseek (slskd, music)'], ['torznab', 'Torznab (custom)']] },
          { name: 'name', label: 'Name', required: true },
          { name: 'url', label: 'Endpoint URL', type: 'url', required: true, placeholder: 'http://localhost:9696/1/api' },
          { name: 'apiKey', label: 'API key', type: 'password' },
        ]} onSubmit={async (v) => {
          const res = await api<IntegrationTestRes>('/indexers', { json: { name: v.name, implementation: v.implementation, settings: clean({ url: v.url, apiKey: v.apiKey }) } });
          setRecentWarnings(res.warnings ?? []);
          setDirectFormKey((n) => n + 1);
          refreshAll();
        }} />
      </Advanced>
    </Panel>
    <IndexerDiagnosticSearchPanel />
    </>
  );
}
