import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, LoadError, Panel } from '../settings-primitives.tsx';

// ---------- Own metadata keys ----------
export function MetadataKeys() {
  const { data, error, reload } = useApi<{ tmdb: boolean; tvdb: boolean; omdb: boolean; opensubtitles: boolean }>('/settings/metadata-keys');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const lede = 'Muse 360 has its own TMDB and TheTVDB keys; add yours to use them instead, or to turn on OMDb scores and OpenSubtitles.';
  if (!data) return error ? <Panel title="Metadata keys" bare lede={lede}><LoadError what="metadata keys" error={error} retry={reload} /></Panel> : null;
  const save = async (json: Record<string, string | null>, tag?: string) => {
    if (tag) setBusyKey(tag);
    try {
      await api('/settings/metadata-keys', { method: 'PUT', json });
      toast('Saved. Restart Muse 360 to use it.');
      reload();
    } catch (e) {
      if (tag) toast((e as Error).message);
      else throw e;
    } finally {
      if (tag) setBusyKey(null);
    }
  };
  const state = (set: boolean, unset: string) => (set ? 'Your key is saved; leave empty to keep it' : unset);
  const hasAnyCustom = data.tmdb || data.tvdb || data.omdb || data.opensubtitles;
  return (
    <Panel title="Metadata keys" bare lede={lede}>
      <Form fields={[
        { name: 'tmdb', label: 'TMDB key', type: 'password', placeholder: state(data.tmdb, 'Using the built-in key'), hint: (data.tmdb ? 'Your key is in use. ' : 'Using the built-in key. ') + 'From themoviedb.org, under Settings, then API.' },
        { name: 'tvdb', label: 'TheTVDB key', type: 'password', placeholder: state(data.tvdb, 'Using the built-in key'), hint: (data.tvdb ? 'Your key is in use. ' : 'Using the built-in key. ') + 'From thetvdb.com, under Dashboard, then API keys.' },
        { name: 'omdb', label: 'OMDb key', type: 'password', placeholder: state(data.omdb, 'Not set'), hint: (data.omdb ? 'Your key is in use. ' : 'Not set. ') + 'Optional; adds IMDb, Rotten Tomatoes and Metacritic scores to title pages, with a free key from omdbapi.com.' },
        { name: 'opensubtitles', label: 'OpenSubtitles key', type: 'password', placeholder: state(data.opensubtitles, 'Not set'), hint: (data.opensubtitles ? 'Your key is in use. ' : 'Not set. ') + 'Optional; lets Muse 360 find and download SRT subtitles, on its own and from each title’s Plex tab.' },
      ]} onSubmit={async (v) => save(Object.fromEntries(Object.entries(v).filter(([, x]) => x)))} />
      {hasAnyCustom && (
        <div className="settings-actions">
          {(data.tmdb || data.tvdb) && <button type="button" className="pill pill-glass" disabled={busyKey !== null} onClick={() => void save({ tmdb: null, tvdb: null }, 'reset')}>{busyKey === 'reset' ? 'Resetting…' : 'Use the built-in TMDB and TheTVDB keys'}</button>}
          {data.omdb && <button type="button" className="pill pill-glass pill-danger" disabled={busyKey !== null} onClick={() => void save({ omdb: null }, 'omdb')}>{busyKey === 'omdb' ? 'Removing…' : 'Remove OMDb key'}</button>}
          {data.opensubtitles && <button type="button" className="pill pill-glass pill-danger" disabled={busyKey !== null} onClick={() => void save({ opensubtitles: null }, 'opensubtitles')}>{busyKey === 'opensubtitles' ? 'Removing…' : 'Remove OpenSubtitles key'}</button>}
        </div>
      )}
    </Panel>
  );
}
