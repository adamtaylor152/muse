// Settings → Play button: which media server opens first, for each person.
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Panel, SettingRow } from '../settings-primitives.tsx';

const SERVERS = [['plex', 'Plex'], ['jellyfin', 'Jellyfin'], ['emby', 'Emby']] as const;

export function PlayerSettings() {
  const { data, reload } = useApi<{ target: string | null }>('/me/play-target');
  const choose = async (target: string | null) => {
    try { await api('/me/play-target', { method: 'PUT', json: { target } }); await reload(); }
    catch (e) { toast((e as Error).message); }
  };
  return (
    <Panel title="Play button" bare>
      <SettingRow
        name="play-target" label="Play opens"
        hint="For a title on more than one of your media servers. The others stay next to it."
        control={(ids) => (
          <select {...ids} value={data?.target ?? ''} disabled={!data} onChange={(e) => void choose(e.target.value || null)}>
            <option value="">No preference</option>
            {SERVERS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        )}
      />
    </Panel>
  );
}
