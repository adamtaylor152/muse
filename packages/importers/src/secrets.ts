import { maskedFields, maskedWarnings } from './arr.ts';
import type { ImportPlan, PlanIndexer } from './types.ts';

/** An Indexers or DownloadClients table row as stored in the *arr database (or its backup). */
export type ConfigRow = { id: number; name: string; implementation: string; settings: string | Record<string, unknown> };

/** Looks up an API field name such as `seedCriteria.seedRatio` in the stored settings object (keys compared case-insensitively). */
function lookup(settings: Record<string, unknown>, field: string): unknown {
  let cur: unknown = settings;
  for (const part of field.split('.')) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    const key = Object.keys(cur).find((k) => k.toLowerCase() === part.toLowerCase());
    cur = key === undefined ? undefined : (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function fill(providers: PlanIndexer[], rows: ConfigRow[] = []): void {
  for (const p of providers) {
    const fields = maskedFields(p);
    if (!fields.length) continue;
    const row =
      rows.find((r) => r.id === p.sourceId && r.implementation === p.implementation) ??
      rows.find((r) => r.name === p.name && r.implementation === p.implementation);
    if (!row) continue;
    let settings: Record<string, unknown>;
    try {
      settings = typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings;
    } catch {
      continue; // unreadable row: leave the field masked so the user is told to re-enter it
    }
    for (const f of fields) {
      const value = lookup(settings, f);
      if (value !== undefined && value !== '********') p.settings[f] = value;
    }
  }
}

/**
 * Replaces masked indexer/download client secrets with values from the source app's database rows
 * (from a backup or a direct DB read). Returns a new plan; secret warnings are recomputed for what is still missing.
 */
export function fillMaskedSecrets(plan: ImportPlan, rows: { indexers?: ConfigRow[]; downloadClients?: ConfigRow[] }): ImportPlan {
  const before = new Set(maskedWarnings(plan));
  const next = structuredClone(plan);
  fill(next.indexers, rows.indexers);
  fill(next.downloadClients, rows.downloadClients);
  next.warnings = [...next.warnings.filter((w) => !before.has(w)), ...maskedWarnings(next)];
  return next;
}
