import { useRef } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Panel, type Field } from '../settings-primitives.tsx';
import { NamingStudio } from '../naming-studio.tsx';
import { ConfigPanel } from './config.tsx';

// ---------- Naming and files ----------
export const NAMING: Field[] = [
  { name: 'movieFolder', label: 'Movie folder' },
  { name: 'movieFile', label: 'Movie file' },
  { name: 'seriesFolder', label: 'Show folder' },
  { name: 'seasonFolder', label: 'Season folder' },
  { name: 'episodeFile', label: 'Episode file' },
  { name: 'artistFolder', label: 'Artist folder' },
  { name: 'albumFolder', label: 'Album folder' },
  { name: 'trackFile', label: 'Track file' },
];
export function Files() {
  return (
    <>
      <NamingStudio />
      <ConfigPanel section="media" />
      <MusicPostProcessPanel />
    </>
  );
}

type MusicPostProcessConfig = { writeTags: boolean; fetchCoverArt: boolean; fetchLyrics: boolean };
const POST_PROCESS_KEYS: (keyof MusicPostProcessConfig)[] = ['writeTags', 'fetchCoverArt', 'fetchLyrics'];

function MusicPostProcessPanel() {
  const { data, setData } = useApi<MusicPostProcessConfig>('/settings/music-postprocess');
  const fieldSeq = useRef<Record<keyof MusicPostProcessConfig, number>>({ writeTags: 0, fetchCoverArt: 0, fetchLyrics: 0 });
  const pending = useRef<Record<keyof MusicPostProcessConfig, number>>({ writeTags: 0, fetchCoverArt: 0, fetchLyrics: 0 });
  const confirmed = useRef<MusicPostProcessConfig | undefined>(undefined);
  if (data && !confirmed.current) confirmed.current = data;
  if (!data) return null;
  const save = async (patch: Partial<MusicPostProcessConfig>) => {
    const keys = Object.keys(patch) as (keyof MusicPostProcessConfig)[];
    const seqs = {} as Partial<Record<keyof MusicPostProcessConfig, number>>;
    const prev: Partial<MusicPostProcessConfig> = {};
    for (const k of keys) {
      fieldSeq.current[k] += 1;
      pending.current[k] += 1;
      seqs[k] = fieldSeq.current[k];
      prev[k] = data[k];
    }
    setData((cur) => (cur ? { ...cur, ...patch } : cur));
    try {
      const saved = await api<MusicPostProcessConfig>('/settings/music-postprocess', { method: 'PUT', json: patch });
      for (const k of keys) pending.current[k] = Math.max(0, pending.current[k] - 1);
      const reconciled: Partial<MusicPostProcessConfig> = {};
      for (const k of POST_PROCESS_KEYS) {
        if (pending.current[k] === 0 && typeof saved?.[k] === 'boolean') reconciled[k] = saved[k];
      }
      if (Object.keys(reconciled).length) {
        confirmed.current = { ...(confirmed.current ?? saved), ...reconciled };
        setData((cur) => (cur ? { ...cur, ...reconciled } : cur));
      }
      toast('Saved music import settings.');
    } catch (e) {
      for (const k of keys) pending.current[k] = Math.max(0, pending.current[k] - 1);
      const rollback: Partial<MusicPostProcessConfig> = {};
      for (const k of keys) {
        if (seqs[k] === fieldSeq.current[k]) {
          const fallback = confirmed.current?.[k] ?? prev[k];
          if (typeof fallback === 'boolean') rollback[k] = fallback;
        }
      }
      if (Object.keys(rollback).length) {
        setData((cur) => (cur ? { ...cur, ...rollback } : cur));
      }
      toast((e as Error).message);
    }
  };
  return (
    <Panel title="Music import post-processing" lede="Automatically enrich newly imported albums and individual songs with artwork, synced lyrics, and clean MusicBrainz metadata tags.">
      <div className="settings-stack">
        <label className="switch">
          <input type="checkbox" checked={data.fetchCoverArt} onChange={(e) => void save({ fetchCoverArt: e.target.checked })} />
          <span>Save <code>cover.jpg</code> from Cover Art Archive into the album folder</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={data.fetchLyrics} onChange={(e) => void save({ fetchLyrics: e.target.checked })} />
          <span>Download synced <code>.lrc</code> lyrics alongside imported tracks (LRCLIB, keyless)</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={data.writeTags} onChange={(e) => void save({ writeTags: e.target.checked })} />
          <span>Write canonical MusicBrainz metadata tags on import (requires <code>ffmpeg</code>)</span>
        </label>
      </div>
    </Panel>
  );
}
