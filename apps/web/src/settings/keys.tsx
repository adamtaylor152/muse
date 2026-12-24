import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, Panel, StatusPill } from '../settings-primitives.tsx';

// ---------- Own metadata keys ----------
export function MetadataKeys() {
  const { data, reload } = useApi<{ tmdb: boolean; tvdb: boolean; omdb: boolean; opensubtitles: boolean }>('/settings/metadata-keys');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  if (!data) return null;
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
  const key = (set: boolean) => (set ? 'Yours is set (leave empty to keep it)' : undefined);
  const hasAnyCustom = data.tmdb || data.tvdb || data.omdb || data.opensubtitles;
  return (
    <Panel title="Metadata keys" bare lede="Muse 360 comes with its own TMDB and TheTVDB keys. Add your own below to override them or unlock OMDb scores and OpenSubtitles SRT search.">
      <div className="keys-strip">
        <div className="key-card"><span>TMDB</span><StatusPill tone={data.tmdb ? 'ok' : 'info'}>{data.tmdb ? 'Custom' : 'Built-in'}</StatusPill></div>
        <div className="key-card"><span>TheTVDB</span><StatusPill tone={data.tvdb ? 'ok' : 'info'}>{data.tvdb ? 'Custom' : 'Built-in'}</StatusPill></div>
        <div className="key-card"><span>OMDb</span><StatusPill tone={data.omdb ? 'ok' : 'muted'}>{data.omdb ? 'Active' : 'Optional'}</StatusPill></div>
        <div className="key-card"><span>OpenSubtitles</span><StatusPill tone={data.opensubtitles ? 'ok' : 'muted'}>{data.opensubtitles ? 'Active' : 'Optional'}</StatusPill></div>
      </div>
      <Form fields={[
        { name: 'tmdb', label: 'TMDB key', type: 'password', placeholder: key(data.tmdb), hint: 'themoviedb.org → Settings → API.' },
        { name: 'tvdb', label: 'TheTVDB key', type: 'password', placeholder: key(data.tvdb), hint: 'thetvdb.com → Dashboard → API keys.' },
        { name: 'omdb', label: 'OMDb key (optional)', type: 'password', placeholder: key(data.omdb), hint: 'Adds IMDb, Rotten Tomatoes and Metacritic scores to title pages. Free at omdbapi.com → API key.' },
        { name: 'opensubtitles', label: 'OpenSubtitles key (optional)', type: 'password', placeholder: key(data.opensubtitles), hint: 'Enables searching and downloading clean SRT subtitles automatically and from each title’s Plex tab.' },
      ]} onSubmit={async (v) => save(Object.fromEntries(Object.entries(v).filter(([, x]) => x)))} />
      {hasAnyCustom && (
        <div className="panel-sub">
          <div className="toolbar">
            {(data.tmdb || data.tvdb) && <button className="pill pill-glass pill-sm" disabled={busyKey !== null} onClick={() => void save({ tmdb: null, tvdb: null }, 'reset')}>{busyKey === 'reset' ? 'Resetting…' : 'Reset to Muse 360’s TMDB/TVDB keys'}</button>}
            {data.omdb && <button className="pill pill-glass pill-sm pill-danger" disabled={busyKey !== null} onClick={() => void save({ omdb: null }, 'omdb')}>{busyKey === 'omdb' ? 'Removing…' : 'Remove OMDb key'}</button>}
            {data.opensubtitles && <button className="pill pill-glass pill-sm pill-danger" disabled={busyKey !== null} onClick={() => void save({ opensubtitles: null }, 'opensubtitles')}>{busyKey === 'opensubtitles' ? 'Removing…' : 'Remove OpenSubtitles key'}</button>}
          </div>
        </div>
      )}
    </Panel>
  );
}
