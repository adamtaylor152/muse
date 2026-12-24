import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, bytes, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, Panel, StatusPill } from '../settings-primitives.tsx';
import { StorageIntelPanel } from '../power-intelligence-panels.tsx';
import { StorageAutopilotAndAlertsPanel } from '../movies-tv-power.tsx';

// ---------- Clean-up and backup ----------
type RetentionCfg = { keepDaysAfterWatched: number; graceDays: number; collectionName: string; pinToHome: boolean; rescueOnPlay: boolean; autoRecycle: boolean; excludeTags?: string[] };
type RetentionRow = { workId: string; title: string; year: number | null; kind: string; status: 'queued' | 'kept'; queuedAt: string; expiresAt: string; daysLeft: number; reason: string; bytes: number };

export function Cleanup() {
  const { data, reload } = useApi<{ config: RetentionCfg; items: RetentionRow[] }>('/retention/queue', ['activity']);
  const [syncing, setSyncing] = useState(false);
  if (!data) return null;
  const c = data.config;
  const queued = data.items.filter((i) => i.status === 'queued');
  const kept = data.items.filter((i) => i.status === 'kept');
  const reclaimBytes = queued.reduce((n, i) => n + i.bytes, 0);

  const act = async (path: string, msg: string) => {
    try {
      await api(path, { method: 'POST' });
      toast(msg);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const syncNow = async () => {
    setSyncing(true);
    try {
      const r = await api<{ queued: number; recycled: number }>('/retention/sync', { method: 'POST' });
      toast(`Synced ${c.collectionName}: ${r.queued} queued${r.recycled ? `, ${r.recycled} recycled` : ''}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <>
      <Panel
        title="Clean-up & Leaving Soon"
        lede="Queue watched titles into a Plex Collection for a grace period before recycling. Watching a title or clicking Keep rescues it automatically."
        badge={c.keepDaysAfterWatched > 0 ? <StatusPill tone="ok">Active</StatusPill> : <StatusPill tone="muted">Off</StatusPill>}
        actions={
          <button className="pill pill-brand" disabled={syncing} onClick={() => void syncNow()}>{syncing ? 'Syncing…' : `Sync “${c.collectionName}” on Plex now`}</button>
        }
      >
        {reclaimBytes > 0 && (
          <div className="retention-banner">
            <span><strong>{queued.length} {queued.length === 1 ? 'title' : 'titles'}</strong> queued in <strong>{c.collectionName}</strong> — <strong>{bytes(reclaimBytes)}</strong> ready to reclaim.</span>
          </div>
        )}
        <Form
          key={JSON.stringify(c)}
          submit="Save clean-up rules"
          initial={{
            keepDaysAfterWatched: String(c.keepDaysAfterWatched || ''),
            graceDays: String(c.graceDays),
            collectionName: c.collectionName,
            pinToHome: c.pinToHome ? 'true' : '',
            rescueOnPlay: c.rescueOnPlay ? 'true' : '',
            autoRecycle: c.autoRecycle ? 'true' : '',
            excludeTags: (c.excludeTags ?? ['keep-forever']).join(', '),
          }}
          fields={[
            { group: 'Schedule & grace period', name: 'keepDaysAfterWatched', label: 'Queue for removal once everyone has watched, after', type: 'number', unit: 'days', zero: 'Off', hint: 'Leave empty to turn clean-up off. Requested titles are kept until the requester watches them.' },
            { name: 'graceDays', label: 'Grace period in Plex Collection', type: 'number', unit: 'days', zero: 'Skip', hint: 'Titles sit in the Plex collection this long before being recycled (0 skips the collection).' },
            { group: 'Plex collection & behavior', name: 'collectionName', label: 'Plex collection name', placeholder: 'Leaving Soon' },
            { name: 'excludeTags', label: 'Never queue titles with these tags', placeholder: 'keep-forever, kids', hint: 'Comma-separated library tags exempt from Leaving Soon and auto-recycling.' },
            { name: 'pinToHome', label: 'Pin collection to Plex Home for everyone', type: 'checkbox' },
            { name: 'rescueOnPlay', label: 'Rescue automatically when someone watches it', type: 'checkbox' },
            { name: 'autoRecycle', label: 'Automatically move to .recycle when the grace period ends', type: 'checkbox' },
          ]}
          onSubmit={async (v) => {
            await api('/settings/retention', {
              method: 'PUT',
              json: {
                keepDaysAfterWatched: Number(v.keepDaysAfterWatched) || 0,
                graceDays: Math.max(0, Number(v.graceDays) || 0),
                collectionName: v.collectionName?.trim() || 'Leaving Soon',
                excludeTags: (v.excludeTags ?? '').split(',').map((t) => t.trim().toLowerCase().replace(/^#/, '')).filter(Boolean),
                pinToHome: v.pinToHome === 'true',
                rescueOnPlay: v.rescueOnPlay === 'true',
                autoRecycle: v.autoRecycle === 'true',
              },
            });
            toast('Saved clean-up rules.');
            reload();
          }}
        />
        {queued.length > 0 && (
          <div className="panel-sub">
            <h3 className="sub-label">Currently in {c.collectionName} ({queued.length})</h3>
            <ul className="rows">
              {queued.map((it) => (
                <li key={it.workId} className="row">
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: it.workId }} className="row-title">{it.title}{it.year ? ` (${it.year})` : ''}</Link>
                    <small className="muted">
                      {bytes(it.bytes)} · {it.reason} · <span className={it.daysLeft === 0 ? 's-problem' : 's-wanted'}>{it.daysLeft === 0 ? 'Grace period ended' : `Leaves in ${it.daysLeft} ${it.daysLeft === 1 ? 'day' : 'days'}`}</span>
                    </small>
                  </div>
                  <div className="row-actions">
                    <button className="pill pill-white" onClick={() => void act(`/retention/${it.workId}/keep`, `Kept ${it.title} out of ${c.collectionName}.`)}>Keep</button>
                    <button className="pill pill-glass pill-danger" onClick={() => confirm(`Move ${it.title} to the recycle folder now?`) && void act(`/retention/${it.workId}/recycle`, `Moved ${it.title} to .recycle.`)}>Recycle now</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {kept.length > 0 && (
          <div className="panel-sub">
            <h3 className="sub-label">Kept out of clean-up ({kept.length})</h3>
            <ul className="rows">
              {kept.map((it) => (
                <li key={it.workId} className="row">
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: it.workId }} className="row-title">{it.title}{it.year ? ` (${it.year})` : ''}</Link>
                    <small className="muted">{bytes(it.bytes)} · Protected from {c.collectionName}</small>
                  </div>
                  <div className="row-actions">
                    <button className="pill pill-glass" onClick={() => void act(`/retention/${it.workId}/unkeep`, `${it.title} can enter clean-up again.`)}>Allow clean-up</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Panel>
      <StorageIntelPanel />
      <StorageAutopilotAndAlertsPanel />
    </>
  );
}
