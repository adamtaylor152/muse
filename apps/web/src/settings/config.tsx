import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { Form, fromForm, LoadError, Panel, toForm, type Field } from '../settings-primitives.tsx';

// ---------- Behaviour settings (Files and import, Download handling, Release searching) ----------
type ConfigField = Field & { name: string };
export const CONFIG_FIELDS: Record<'media' | 'downloads' | 'indexing', { title: string; lede: string; fields: ConfigField[] }> = {
  media: {
    title: 'Importing files',
    lede: 'What Muse 360 does with a file once it’s downloaded.',
    fields: [
      { group: 'Renaming', name: 'renameOnImport', label: 'Rename files on import', type: 'checkbox', hint: 'Uses the naming format above; when off, a file keeps its original name inside the title’s folder.' },
      { name: 'colonReplacement', label: 'Colons in titles become', type: 'select', options: [['delete', 'Nothing (Quiet Harbour Nights)'], ['dash', 'A dash (Quiet Harbour- Nights)'], ['spaceDash', 'Space and dash (Quiet Harbour - Nights)'], ['smart', 'Space and dash between words, a dash inside numbers like 12-30']] },
      { name: 'multiEpisodeStyle', label: 'Files with several episodes are named', type: 'select', options: [['prefixedRange', 'S01E01-E03'], ['range', 'S01E01-03'], ['repeat', 'S01E01E02E03'], ['duplicate', 'S01E01.S01E02.S01E03']] },
      { group: 'Extra files', name: 'importExtraFiles', label: 'Bring extra files along', type: 'checkbox', hint: 'Subtitles and other files named like the video.' },
      { name: 'extraFileExtensions', label: 'Extra file types', placeholder: 'srt,ass,nfo', mono: true, hint: 'File extensions separated by commas.', advanced: true },
      { name: 'nfoSidecars', label: 'Write .nfo files for Kodi and Jellyfin', type: 'checkbox', hint: 'Adds an .nfo file beside each movie, show, episode, artist and album with its TMDB, TVDB, IMDb or MusicBrainz ID.' },
      { group: 'Upgrades', name: 'propers', label: 'Propers and repacks', type: 'select', hint: 'Fixed re-releases of the same file.', options: [['preferAndUpgrade', 'Prefer them, and replace a file of the same quality'], ['doNotUpgrade', 'Prefer them, but don’t replace a file I have'], ['doNotPrefer', 'Treat them like any other release']] },
      { group: 'Disk space and recycle bin', name: 'minFreeSpaceMb', label: 'Free space to keep on the library drive', type: 'size', zero: 'No check', hint: 'Only checked when a file has to be copied; hardlinks take no space.' },
      { name: 'deleteEmptyFolders', label: 'Remove empty folders', type: 'checkbox', hint: 'Those left behind after a rename, upgrade or removal.' },
      { name: 'recycleBinPath', label: 'Recycle bin folder', placeholder: 'A .recycle folder in each library folder', mono: true, hint: 'Replaced and removed files go here, so you can undo.', advanced: true },
      { name: 'recycleBinDays', label: 'Empty the recycle bin after', type: 'number', unit: 'days', zero: 'Never', hint: 'Leave empty to keep files until you empty it yourself.' },
    ],
  },
  downloads: {
    title: 'Download handling',
    lede: 'What happens when a download finishes, fails or stalls.',
    fields: [
      { group: 'Finished and failed downloads', name: 'completedHandling', label: 'Import finished downloads automatically', type: 'checkbox', hint: 'When off, they wait for you under Downloads.' },
      { name: 'autoUnpack', label: 'Unpack .zip, .rar and .7z archives on import', type: 'checkbox', hint: 'Unpacks into a temporary folder and clears it after the import.' },
      { name: 'redownloadFailed', label: 'When a download fails, look for another release', type: 'checkbox' },
      { name: 'removeFailed', label: 'Remove failed downloads from the client', type: 'checkbox', hint: 'Their data is deleted too.' },
      { name: 'stallMinutes', label: 'Give up on a stalled download after', type: 'number', unit: 'minutes', zero: 'Never' },
      { group: 'While someone is streaming', name: 'throttleWhileStreaming', label: 'Slow down downloads while someone is streaming', type: 'checkbox', hint: 'Turns on the speed limit in qBittorrent, SABnzbd, NZBGet and Transmission during playback.' },
      { name: 'throttleRemoteOnly', label: 'Only slow down for remote streams', type: 'checkbox', hint: 'Playback on your home network leaves downloads at full speed.' },
      { name: 'throttleLimitKbps', label: 'Speed limit while streaming', type: 'number', unit: 'KB/s', zero: 'Client’s own limit', hint: 'Leave empty to use the client’s alternative speed limit, or 25% on SABnzbd.', advanced: true },
    ],
  },
  indexing: {
    title: 'Release searching',
    lede: 'Limits that apply to every indexer.',
    fields: [
      { group: 'Schedule', name: 'rssIntervalMinutes', label: 'Check indexers for new releases every', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Searches still run when you add a title.' },
      { name: 'backgroundSearchesPerRun', label: 'Titles in each background search', type: 'number', zero: 'Off', hint: 'How often it runs is set under Health and tasks. Missing titles go first, then upgrades; keep it low so indexers don’t limit you.' },
      { name: 'movieAvailability', label: 'Start looking for a movie once it’s', type: 'select', options: [['released', 'Out on disc or streaming'], ['inCinemas', 'In cinemas (expect camcorder copies at first)'], ['announced', 'Announced (searches before anything exists)']] },
      { name: 'availabilityDaysEarly', label: 'Start looking early by', type: 'number', unit: 'days', zero: '0', hint: 'Good copies often appear a little before the official date.' },
      { group: 'Usenet', name: 'minimumAgeMinutes', label: 'Wait until a Usenet post is this old', type: 'number', unit: 'minutes', zero: 'No wait', hint: 'Gives new posts time to reach every server.', advanced: true },
      { name: 'retentionDays', label: 'Your Usenet provider keeps posts for', type: 'number', unit: 'days', zero: 'No limit', hint: 'Older posts are skipped.', advanced: true },
      { group: 'Size limit', name: 'maximumSizeMb', label: 'Skip releases larger than', type: 'size', zero: 'No limit' },
    ],
  },
};

export function ConfigPanel({ section }: { section: keyof typeof CONFIG_FIELDS }) {
  const { data, error, reload } = useApi<{ values: Record<string, string | number | boolean> }>(`/settings/config/${section}`);
  const spec = CONFIG_FIELDS[section];
  if (!data) return error ? <Panel title={spec.title}><LoadError what="these settings" error={error} retry={reload} /></Panel> : null;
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
