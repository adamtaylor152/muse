import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, LoadError, Panel, SettingRow } from '../settings-primitives.tsx';

export function Backup() {
  const { data, error, reload } = useApi<{ dir: string; keep: number }>('/settings/backup');
  const [busy, setBusy] = useState(false);
  const restore = async (file: File) => {
    if (!confirm(`Replace everything Muse 360 knows with the backup “${file.name}”? Muse 360 saves a copy of the current state first, so this can be reversed.`)) return;
    setBusy(true);
    try {
      const res = await fetch('api/backup/restore', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file });
      const r = (await res.json().catch(() => ({}))) as { error?: string; safetyBackup?: string };
      if (!res.ok) throw new Error(r.error || `Restore failed (${res.status})`);
      toast(`Restored. The previous state was saved to ${r.safetyBackup}.`);
      setTimeout(() => location.reload(), 1500);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!data) return error ? <Panel title="Backup" bare><LoadError what="backup settings" error={error} retry={reload} /></Panel> : null;
  return (
    <>
      <Panel
        title="Backup" bare
        lede="A backup holds your library, history, settings and people in one file, without the media files."
        actions={
          <>
            <a className="pill pill-white" href="api/backup" download>Download backup</a>
            <label className="pill pill-glass file-pick">
              {busy ? 'Restoring…' : 'Restore from a file'}
              <input type="file" accept=".dump" disabled={busy} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void restore(file); }} />
            </label>
          </>
        }
      >
        <Form initial={{ dir: data.dir, keep: String(data.keep) }} fields={[
          { group: 'Daily backups', name: 'dir', label: 'Folder for daily backups', placeholder: '/backups/muse', mono: true, hint: 'Leave empty to turn daily backups off.' },
          { name: 'keep', label: 'Keep the newest', type: 'number', unit: 'backups' },
        ]} onSubmit={async (v) => { await api('/settings/backup', { method: 'PUT', json: { dir: v.dir, keep: Number(v.keep) || 7 } }); toast('Saved.'); reload(); }} />
      </Panel>
      <Panel title="Move to another app" lede="A backup can only be restored to Muse 360. This file is for taking everyone’s records somewhere else.">
        <div className="settings-list">
          <SettingRow label="Export everyone’s data"
            hint="Names, email addresses, playlists, watch and listening history, ratings and watchlists, as a JSON file. Passwords are never in it, so people choose a new one wherever you take it."
            control={(ids) => <a className="pill pill-glass pill-sm" aria-describedby={ids['aria-describedby']} href="api/export" download>Export</a>} />
        </div>
      </Panel>
    </>
  );
}
