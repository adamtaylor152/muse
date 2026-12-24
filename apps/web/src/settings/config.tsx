import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, fromForm, Panel, toForm, type Field } from '../settings-primitives.tsx';

// ---------- Behaviour settings (Files and import, Download handling, Release searching) ----------
type ConfigField = Field & { name: string };
export const CONFIG_FIELDS: Record<'media' | 'downloads' | 'indexing', { title: string; lede: string; fields: ConfigField[] }> = {
  media: {
    title: 'Importing files',
    lede: 'What Muse 360 does with a file once it’s downloaded.',
    fields: [
      { group: 'Renaming & formatting', name: 'renameOnImport', label: 'Rename files on import', type: 'checkbox', hint: 'Uses the naming format above. Off keeps the original name, still in the title’s folder.' },
      { name: 'colonReplacement', label: 'Colons in titles become', type: 'select', options: [['delete', 'Nothing (Mission Impossible)'], ['dash', 'A dash (Mission- Impossible)'], ['spaceDash', 'Space and dash (Mission - Impossible)'], ['smart', 'Smart: “ - ” between words, “-” in numbers like 12-30']] },
      { name: 'multiEpisodeStyle', label: 'Files with several episodes are named', type: 'select', options: [['prefixedRange', 'S01E01-E03'], ['range', 'S01E01-03'], ['repeat', 'S01E01E02E03'], ['duplicate', 'S01E01.S01E02.S01E03']] },
      { group: 'Extra files & upgrades', name: 'importExtraFiles', label: 'Bring extra files along', type: 'checkbox', hint: 'Subtitles and the like.' },
      { name: 'extraFileExtensions', label: 'Extra file types', placeholder: 'srt,ass,nfo', mono: true, hint: 'Comma separated. Only files named like the video come along.' },
      { name: 'nfoSidecars', label: 'Write Kodi / Jellyfin .nfo sidecars', type: 'checkbox', hint: 'Emits movie.nfo, tvshow.nfo, episode .nfo, artist.nfo, and album.nfo with canonical MuseID and TMDB/TVDB/IMDb/MBID tags.' },
      { name: 'propers', label: 'Propers and repacks', type: 'select', hint: 'Fixed re-releases of the same file.', options: [['preferAndUpgrade', 'Prefer them, and replace a file of the same quality'], ['doNotUpgrade', 'Prefer them, but don’t replace a file I have'], ['doNotPrefer', 'Treat them like any other release']] },
      { group: 'Disk safety & recycle bin', name: 'minFreeSpaceMb', label: 'Free space to keep on the library drive', type: 'size', zero: 'No check', hint: 'Only checked when a file has to be copied; hardlinks take no space.' },
      { name: 'deleteEmptyFolders', label: 'Remove empty folders', type: 'checkbox', hint: 'Those left behind after a rename, upgrade or removal.' },
      { name: 'recycleBinPath', label: 'Recycle bin folder', placeholder: 'A .recycle folder in each library folder', mono: true, hint: 'Replaced and removed files go here, so you can undo.' },
      { name: 'recycleBinDays', label: 'Empty the recycle bin after', type: 'number', unit: 'days', zero: 'Never', hint: 'Leave empty to keep files until you empty it yourself.' },
    ],
  },
  downloads: {
    title: 'Download handling',
    lede: 'What happens when a download finishes, fails or stalls.',
    fields: [
      { group: 'Completed & failed downloads', name: 'completedHandling', label: 'Import finished downloads automatically', type: 'checkbox', hint: 'Off: they wait for you under Downloads.' },
      { name: 'autoUnpack', label: 'Automatically unpack .zip, .rar, and .7z scene archives on import', type: 'checkbox', hint: 'Extracts safely into a temporary staging folder and cleans up after import.' },
      { name: 'redownloadFailed', label: 'When a download fails, look for another release', type: 'checkbox' },
      { name: 'removeFailed', label: 'Remove failed downloads from the client', type: 'checkbox', hint: 'Their data goes too.' },
      { name: 'stallMinutes', label: 'Give up on a stalled download after', type: 'number', unit: 'minutes', zero: 'Never' },
      { group: 'Streaming-aware throttling', name: 'throttleWhileStreaming', label: 'Slow down downloads while someone is streaming', type: 'checkbox', hint: 'Automatically engages alt-speed / bandwidth cap on qBittorrent, SABnzbd, NZBGet, and Transmission while playback is active.' },
      { name: 'throttleRemoteOnly', label: 'Only throttle for remote streams (leave LAN playback at full speed)', type: 'checkbox' },
      { name: 'throttleLimitKbps', label: 'Throttled speed cap', type: 'number', unit: 'KB/s', zero: 'Alt-Speed / 25%', hint: 'Leave at 0 to toggle your client’s built-in Alt-Speed limit (or 25% on SABnzbd).' },
    ],
  },
  indexing: {
    title: 'Release searching',
    lede: 'Limits that apply to every indexer.',
    fields: [
      { group: 'Feeds & scheduling', name: 'rssIntervalMinutes', label: 'Check indexers for new releases every', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Searches still run when you add a title.' },
      { name: 'backgroundSearchesPerRun', label: 'Titles to search in the background every 6 hours', type: 'number', zero: 'Off', hint: 'Missing titles first, then upgrades, longest-unsearched first. Keep it low so indexers don’t limit you.' },
      { name: 'movieAvailability', label: 'Start looking for a movie once it’s', type: 'select', options: [['released', 'Out on disc or streaming'], ['inCinemas', 'In cinemas (expect camcorder copies at first)'], ['announced', 'Announced (searches before anything exists)']] },
      { name: 'availabilityDaysEarly', label: 'Start looking this early', type: 'number', unit: 'days before', zero: '0', hint: 'Good copies often appear a little before the official date.' },
      { group: 'Usenet & size limits', name: 'minimumAgeMinutes', label: 'Usenet: wait until a post is this old', type: 'number', unit: 'minutes', zero: 'No wait', hint: 'Gives new posts time to reach every server.' },
      { name: 'retentionDays', label: 'Usenet: your provider keeps posts for', type: 'number', unit: 'days', zero: 'No limit', hint: 'Older posts are skipped.' },
      { name: 'maximumSizeMb', label: 'Skip releases larger than', type: 'size', zero: 'No limit' },
    ],
  },
};

export function ConfigPanel({ section }: { section: keyof typeof CONFIG_FIELDS }) {
  const { data, reload } = useApi<{ values: Record<string, string | number | boolean> }>(`/settings/config/${section}`);
  const spec = CONFIG_FIELDS[section];
  if (!data) return null;
  return (
    <Panel title={spec.title} lede={spec.lede}>
      <Form initial={toForm(spec.fields, data.values)} fields={spec.fields} onSubmit={async (v) => {
        await api(`/settings/config/${section}`, { method: 'PUT', json: fromForm(spec.fields, v) });
        toast('Saved.');
        reload();
      }} />
    </Panel>
  );
}
