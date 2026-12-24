// Settings → Playback → Player: each person's own choices for Muse's player.
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Panel, SettingRow } from '../settings-primitives.tsx';

const PLAYERS = [['muse', 'Muse'], ['plex', 'Plex'], ['jellyfin', 'Jellyfin'], ['emby', 'Emby']] as const;

export function PlayerSettings() {
  const { data, reload } = useApi<{ target: string }>('/me/play-target');
  const choose = async (target: string) => {
    try { await api('/me/play-target', { method: 'PUT', json: { target } }); await reload(); }
    catch (e) { toast((e as Error).message); }
  };
  return (
    <Panel title="Player" bare>
      <SettingRow
        name="play-target" label="Play opens"
        hint="Where the Play button on a film or show takes you first, when it can be played in more than one place. The other places stay next to it."
        control={(ids) => (
          <select {...ids} value={data?.target ?? 'muse'} disabled={!data} onChange={(e) => void choose(e.target.value)}>
            {PLAYERS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        )}
      />
    </Panel>
  );
}
