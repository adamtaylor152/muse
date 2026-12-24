import { useEffect, useState, type ReactNode } from 'react';
import { api, bytes } from '../api.ts';
import { toast } from '../library.ts';
import { Empty, Form, fromForm, StatusPill, toForm, type Field } from '../settings-primitives.tsx';
import { del } from './shared.ts';

// ---------- Indexers and download clients ----------
export type ClientDiagnostic = {
  code: string;
  severity: 'error' | 'warning' | 'info';
  title: string;
  detail: string;
  suggestion?: string;
};

export type DirectoryCheck = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  status: 'readable' | 'unreadable' | 'permission-denied' | 'not-a-directory';
  errorCode?: string;
  hardlinkStatus: 'same-filesystem' | 'different-filesystem' | 'unknown';
  insideLibraryRoot?: string;
  suggestedMapping?: { remote: string; local: string };
};

export type IntegrationTestRes = {
  ok: boolean;
  error?: string;
  version?: string;
  warnings?: ClientDiagnostic[];
  info?: {
    version?: string;
    apiVersion?: string;
    defaultDownloadDir?: string;
    categoryDownloadDir?: string;
    freeSpaceBytes?: number;
    paused?: boolean;
    categories?: { movie?: string; series?: string; music?: string };
    availableCategories?: string[];
    categoryDirs?: Record<string, string>;
    directories?: DirectoryCheck[];
  };
};

type IntegrationHealthItem = {
  id: string;
  reachable?: boolean;
  version?: string | null;
  freeSpaceBytes?: number | null;
  paused?: boolean;
  categories?: { movie?: string; series?: string; music?: string };
  availableCategories?: string[];
  categoryDirs?: Record<string, string>;
  directories?: DirectoryCheck[];
  diagnostics: ClientDiagnostic[];
};

export type IntegrationHealthRes = {
  checkedAt: string;
  summary: { status: 'healthy' | 'warning' | 'error'; errors: number; warnings: number; infos: number; clientsReachable: number; clientsTotal: number; indexersHealthy: number; indexersTotal: number };
  clients: IntegrationHealthItem[];
  indexers: IntegrationHealthItem[];
  globalDiagnostics: ClientDiagnostic[];
};

export type Integration = {
  id: string;
  name: string;
  implementation: string;
  settings: { url: string; username?: string };
  enabled: boolean;
  priority?: number;
  lastError?: string | null;
  latencyMs?: number | null;
  failures?: number;
  disabledUntil?: string | null;
  category?: string;
  options?: Record<string, unknown>;
};

export const safeHost = (url?: string): string => {
  if (!url) return 'not configured';
  try { return new URL(url).host || url; } catch { return url; }
};

const formatClientCategories = (r: Integration): string => {
  const cats = (r.options?.categories && typeof r.options.categories === 'object')
    ? (r.options.categories as { movie?: string; series?: string; music?: string })
    : {};
  const parts: string[] = [];
  if (cats.movie) parts.push(`Movies: ${cats.movie}`);
  if (cats.series) parts.push(`TV: ${cats.series}`);
  if (cats.music) parts.push(`Music: ${cats.music}`);
  const allThree = Boolean(cats.movie && cats.series && cats.music);
  if (r.category && !allThree) parts.push(parts.length ? `Default: ${r.category}` : `category: ${r.category}`);
  return parts.join(' · ');
};

export function DiagnosticCallouts({
  diagnostics,
  directories,
  clientId,
  onMapped,
}: {
  diagnostics: ClientDiagnostic[];
  directories?: DirectoryCheck[];
  clientId?: string;
  onMapped?: () => void;
}) {
  const [mappingBusy, setMappingBusy] = useState<string | null>(null);
  if (!diagnostics.length) return null;
  const suggestedDir = directories?.find((d) => d.suggestedMapping);
  const applySuggested = async (suggested: { remote: string; local: string }) => {
    setMappingBusy(suggested.remote);
    try {
      await api('/path-mappings', { json: { clientId: clientId ?? null, remote: suggested.remote, local: suggested.local } });
      toast(`Mapped ${suggested.remote} → ${suggested.local}.`);
      onMapped?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setMappingBusy(null);
    }
  };
  return (
    <div className="settings-stack">
      {diagnostics.map((d, idx) => (
        <div
          key={`${d.code}-${idx}`}
          className={`callout${d.severity === 'error' ? ' callout-bad' : d.severity === 'warning' ? ' callout-warn' : ''}`}
        >
          <div className="toolbar">
            <StatusPill tone={d.severity === 'error' ? 'bad' : d.severity === 'warning' ? 'warn' : 'info'}>
              {d.severity === 'error' ? 'Error' : d.severity === 'warning' ? 'Warning' : 'Note'}
            </StatusPill>
            <strong>{d.title}</strong>
          </div>
          <small className="muted">{d.detail}</small>
          {d.suggestion && <small>{d.suggestion}</small>}
          {d.code === 'download-dir-unreadable' && suggestedDir?.suggestedMapping && (
            <div className="toolbar">
              <button
                type="button"
                className="pill pill-glass pill-sm"
                disabled={mappingBusy === suggestedDir.suggestedMapping.remote}
                onClick={() => void applySuggested(suggestedDir.suggestedMapping!)}
              >
                Use {suggestedDir.suggestedMapping.local} for {suggestedDir.suggestedMapping.remote}
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function IntegrationList({
  base,
  rows,
  reload,
  label,
  options,
  optionsToForm,
  optionsFromForm,
  editFields,
  healthById,
  renderRowMeta,
  renderExtraActions,
  onMapped,
  resetCacheKey,
  emptyText,
}: {
  base: string;
  rows?: Integration[];
  reload: () => void;
  label: (r: Integration) => string;
  options?: Field[] | ((r: Integration) => Field[]);
  optionsToForm?: (fields: Field[], values: Record<string, unknown>) => Record<string, string>;
  optionsFromForm?: (fields: Field[], v: Record<string, string>) => Record<string, unknown>;
  editFields?: (r: Integration) => { fields: Field[]; initial: Record<string, string>; buildPatch: (v: Record<string, string>) => Record<string, unknown> };
  healthById?: Map<string, IntegrationHealthItem>;
  renderRowMeta?: (r: Integration) => ReactNode;
  renderExtraActions?: (r: Integration) => ReactNode;
  onMapped?: () => void;
  resetCacheKey?: number;
  emptyText?: string;
}) {
  const [editing, setEditing] = useState<{ id: string; tab: 'options' | 'connection' } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, IntegrationTestRes>>({});
  useEffect(() => {
    if (resetCacheKey && resetCacheKey > 0) setTestResults({});
  }, [resetCacheKey]);

  const test = async (r: Integration) => {
    setTestingId(r.id);
    try {
      const res = await api<IntegrationTestRes>(`${base}/${r.id}/test`, { method: 'POST' });
      setTestResults((prev) => ({ ...prev, [r.id]: res }));
      const warnCount = res.warnings?.filter((w) => w.severity !== 'info').length ?? 0;
      if (!res.ok) toast(`${r.name}: ${res.error}`);
      else if (warnCount > 0) toast(`${r.name} connected${res.version ? ` (${res.version})` : ''} with ${warnCount} warning${warnCount === 1 ? '' : 's'}.`);
      else toast(`${r.name} is working${res.version ? ` (${res.version})` : ''}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setTestingId(null);
    }
  };
  const toggle = async (r: Integration) => {
    await api(`${base}/${r.id}`, { method: 'PATCH', json: { enabled: !r.enabled } }).catch((e: Error) => toast(e.message));
    reload();
  };
  if (rows && !rows.length) {
    return <Empty>{emptyText ?? 'None yet.'}</Empty>;
  }
  return (
    <ul className="rows">
      {rows?.map((r) => {
        const failing = Boolean(r.disabledUntil && new Date(r.disabledUntil) > new Date());
        const rowOptions = typeof options === 'function' ? options(r) : options;
        const connEdit = editFields?.(r);
        const liveHealth = healthById?.get(r.id);
        const testRes = testResults[r.id];
        const diags = testRes?.warnings ?? liveHealth?.diagnostics ?? [];
        const dirs = testRes?.info?.directories ?? liveHealth?.directories;
        const errCount = diags.filter((d) => d.severity === 'error').length;
        const warnCount = diags.filter((d) => d.severity === 'warning').length;
        const isOpen = editing?.id === r.id;
        return (
          <li key={r.id} className={`row${isOpen ? ' row-open' : ''}`}>
            <div className="row-main">
              <span className="row-title">
                {r.name}
                {!r.enabled ? <StatusPill tone="muted">Paused</StatusPill>
                  : failing || (liveHealth && liveHealth.reachable === false) ? <StatusPill tone="bad">Unreachable</StatusPill>
                  : errCount > 0 ? <StatusPill tone="bad">{errCount} {errCount === 1 ? 'issue' : 'issues'}</StatusPill>
                  : warnCount > 0 ? <StatusPill tone="warn">{warnCount} {warnCount === 1 ? 'warning' : 'warnings'}</StatusPill>
                  : (testRes?.version || liveHealth?.version) ? <StatusPill tone="ok">{testRes?.version || liveHealth?.version}</StatusPill>
                  : r.latencyMs ? <StatusPill tone="ok">{r.latencyMs} ms</StatusPill> : null}
              </span>
              <small className="muted">
                {label(r)}
                {(() => {
                  const catText = formatClientCategories(r);
                  return catText ? ` · ${catText}` : '';
                })()}
                {liveHealth?.freeSpaceBytes != null ? ` · ${bytes(liveHealth.freeSpaceBytes)} free` : ''}
              </small>
              {renderRowMeta?.(r)}
              {failing && (
                <small className="s-problem">
                  Not responding, retrying {new Date(r.disabledUntil!).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{r.lastError ? `: ${r.lastError}` : ''}
                </small>
              )}
              {testRes && !testRes.ok && (
                <div className="callout callout-bad">
                  <span className="s-problem">{testRes.error}</span>
                </div>
              )}
              {diags.length > 0 && (
                <DiagnosticCallouts
                  diagnostics={diags}
                  directories={dirs}
                  clientId={base === '/download-clients' ? r.id : undefined}
                  onMapped={() => { onMapped?.(); reload(); }}
                />
              )}
            </div>
            <div className="row-actions">
              {connEdit && (
                <button
                  className="pill pill-glass pill-sm"
                  aria-expanded={editing?.id === r.id && editing.tab === 'connection'}
                  onClick={() => setEditing(editing?.id === r.id && editing.tab === 'connection' ? null : { id: r.id, tab: 'connection' })}
                >
                  Edit
                </button>
              )}
              <button className="pill pill-glass pill-sm" disabled={testingId === r.id} onClick={() => void test(r)}>
                {testingId === r.id ? 'Testing…' : 'Test'}
              </button>
              <button className="pill pill-glass pill-sm" onClick={() => void toggle(r)}>{r.enabled ? 'Pause' : 'Resume'}</button>
              <details className="row-more">
                <summary className="pill pill-glass pill-sm">More</summary>
                <div className="row-more-menu">
                  {rowOptions && rowOptions.length > 0 && (
                    <button
                      className="pill pill-glass pill-sm"
                      aria-expanded={editing?.id === r.id && editing.tab === 'options'}
                      onClick={(e) => {
                        e.currentTarget.closest('details')?.removeAttribute('open');
                        setEditing(editing?.id === r.id && editing.tab === 'options' ? null : { id: r.id, tab: 'options' });
                      }}
                    >
                      Options
                    </button>
                  )}
                  {renderExtraActions?.(r)}
                  <button className="pill pill-glass pill-sm pill-danger" onClick={() => del(`${base}/${r.id}`, r.name, reload)}>Remove</button>
                </div>
              </details>
            </div>
            {connEdit && editing?.id === r.id && editing.tab === 'connection' && (
              <div className="row-detail">
                <Form
                  submit="Test and save"
                  onCancel={() => setEditing(null)}
                  fields={connEdit.fields}
                  initial={connEdit.initial}
                  onSubmit={async (v) => {
                    const res = await api<IntegrationTestRes>(`${base}/${r.id}`, { method: 'PATCH', json: connEdit.buildPatch(v) });
                    if (res.warnings?.length || res.info) setTestResults((prev) => ({ ...prev, [r.id]: { ...res, ok: true } }));
                    toast(`Saved ${v.name || r.name}.`);
                    setEditing(null);
                    onMapped?.();
                    reload();
                  }}
                />
              </div>
            )}
            {rowOptions && rowOptions.length > 0 && editing?.id === r.id && editing.tab === 'options' && (
              <div className="row-detail">
                <Form
                  submit="Save options"
                  onCancel={() => setEditing(null)}
                  fields={rowOptions}
                  initial={(optionsToForm ?? toForm)(rowOptions, r.options ?? {})}
                  onSubmit={async (v) => {
                    await api(`${base}/${r.id}`, { method: 'PATCH', json: { options: (optionsFromForm ?? fromForm)(rowOptions, v) } });
                    toast(`Saved ${r.name}.`);
                    setEditing(null);
                    reload();
                  }}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
