import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, bytes, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, LoadError, Panel, StatusPill } from '../settings-primitives.tsx';
import { StorageIntelPanel } from '../power-intelligence-panels.tsx';
import { StorageReclaimPanel } from '../movies-tv-power.tsx';

// ---------- Clean-up and backup ----------
type RetentionCfg = { keepDaysAfterWatched: number; graceDays: number; collectionName: string; pinToHome: boolean; rescueOnPlay: boolean; autoRecycle: boolean; excludeTags?: string[] };
type RetentionRow = { workId: string; title: string; year: number | null; kind: string; status: 'queued' | 'kept'; queuedAt: string; expiresAt: string; daysLeft: number; reason: string; bytes: number };

export function Cleanup() {
  const { data, error, reload } = useApi<{ config: RetentionCfg; items: RetentionRow[] }>('/retention/queue', ['activity']);
  const [syncing, setSyncing] = useState(false);
  if (!data) return error ? <Panel title="Remove watched titles"><LoadError what="the clean-up rules" error={error} retry={reload} /></Panel> : null;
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
        title="Remove watched titles"
        lede="Titles everyone has watched wait in a Plex collection for a set number of days, then move to the recycle folder."
        badge={c.keepDaysAfterWatched > 0 ? <StatusPill tone="ok">On</StatusPill> : <StatusPill tone="muted">Off</StatusPill>}
        actions={
          <button className="pill pill-glass" disabled={syncing} onClick={() => void syncNow()}>{syncing ? 'Syncing…' : `Sync “${c.collectionName}” to Plex`}</button>
        }
      >
        {reclaimBytes > 0 && (
          <p className="settings-note">
            <strong>{queued.length} {queued.length === 1 ? 'title' : 'titles'}</strong> in <strong>{c.collectionName}</strong> will free <strong>{bytes(reclaimBytes)}</strong> when removed.
          </p>
        )}
        <Form
          key={JSON.stringify(c)}
          submit="Save changes"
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
            { group: 'Schedule', name: 'keepDaysAfterWatched', label: 'Queue a title once everyone has watched it, after', type: 'number', unit: 'days', zero: 'Off', hint: 'Leave empty to turn this off; a requested title stays until the person who asked has watched it.' },
            { name: 'graceDays', label: 'Keep it in the Plex collection for', type: 'number', unit: 'days', zero: 'Skip', hint: 'Titles wait in the collection this long before they are recycled; 0 skips the collection.' },
            { group: 'Plex collection', name: 'collectionName', label: 'Collection name', placeholder: 'Leaving Soon' },
            { name: 'excludeTags', label: 'Never queue titles with these tags', placeholder: 'keep-forever, kids', hint: 'Library tags separated by commas.' },
            { name: 'pinToHome', label: 'Pin the collection to Plex Home for everyone', type: 'checkbox' },
            { name: 'rescueOnPlay', label: 'Take a title out of the collection when someone watches it', type: 'checkbox' },
            { name: 'autoRecycle', label: 'Move titles to the recycle folder when the days run out', type: 'checkbox' },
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
          <>
            <h4 className="settings-subhead">In {c.collectionName} ({queued.length})</h4>
            <ul className="rows">
              {queued.map((it) => (
                <li key={it.workId} className="row">
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: it.workId }} className="row-title">{it.title}{it.year ? ` (${it.year})` : ''}</Link>
                    <small className="muted">
                      {bytes(it.bytes)} · {it.reason} · <span className={it.daysLeft === 0 ? 's-problem' : 's-wanted'}>{it.daysLeft === 0 ? 'Due for removal' : `Leaves in ${it.daysLeft} ${it.daysLeft === 1 ? 'day' : 'days'}`}</span>
                    </small>
                  </div>
                  <div className="row-actions">
                    <button className="pill pill-glass pill-sm" onClick={() => void act(`/retention/${it.workId}/keep`, `Kept ${it.title} out of ${c.collectionName}.`)}>Keep</button>
                    <button className="pill pill-glass pill-sm pill-danger" onClick={() => confirm(`Move ${it.title} to the recycle folder now?`) && void act(`/retention/${it.workId}/recycle`, `Moved ${it.title} to .recycle.`)}>Recycle now</button>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
        {kept.length > 0 && (
          <>
            <h4 className="settings-subhead">Kept ({kept.length})</h4>
            <ul className="rows">
              {kept.map((it) => (
                <li key={it.workId} className="row">
                  <div className="row-main">
                    <Link to="/work/$id" params={{ id: it.workId }} className="row-title">{it.title}{it.year ? ` (${it.year})` : ''}</Link>
                    <small className="muted">{bytes(it.bytes)} · Never added to {c.collectionName}</small>
                  </div>
                  <div className="row-actions">
                    <button className="pill pill-glass pill-sm" onClick={() => void act(`/retention/${it.workId}/unkeep`, `${it.title} can be removed again.`)}>Allow removal</button>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>
      <StorageIntelPanel />
      <StorageReclaimPanel />
    </>
  );
}
