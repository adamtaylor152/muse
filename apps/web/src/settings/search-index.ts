import { slug, type Field } from '../settings-primitives.tsx';
import { PAGES, type SectionId, type SettingsPage } from './pages.ts';
import { CONFIG_FIELDS } from './config.tsx';
import { NAMING } from './files.tsx';

/** Everything the search box can find: sections, panels and single settings. `show` is what to scroll to. */
type Found = { section: SectionId; label: string; show?: string; /** On a page everyone has, but only an admin sees it. */ admin?: true };
let found: Found[] | undefined;
export function searchIndex(): Found[] {
  const fields = (section: SectionId, list: Field[]) => list.map((f): Found => ({ section, label: f.label, show: `[data-setting="${f.name}"]` }));
  const extra = (section: SectionId, ...labels: string[]) => labels.map((label): Found => ({ section, label }));
  return found ??= [
    ...PAGES.map(({ id, label }): Found => ({ section: id, label })),
    ...PAGES.flatMap(({ id, label: page, panels = [] }: SettingsPage & { id: SectionId }) => panels.filter((label) => label !== page).map((label): Found => ({ section: id, label, show: `#${slug(label)}`, ...(id === 'notifications' ? { admin: true } : {}) }))),
    ...fields('files', NAMING), ...fields('files', CONFIG_FIELDS.media.fields), ...fields('clients', CONFIG_FIELDS.downloads.fields), ...fields('searching', CONFIG_FIELDS.indexing.fields),
    { section: 'files', label: 'Only hardlink, never copy', show: '[data-setting="hardlinkOnly"]' },
    ...extra('subtitles', 'Automatic subtitles', 'OpenSubtitles SRT', 'Subtitle languages'),
    ...extra('directplay', 'Compatibility audio track'),
    ...extra('transcoder', 'Hardware acceleration (VideoToolbox, NVENC, Quick Sync, VA-API)', 'Test the transcoder', 'Streams converted at once', 'Tone mapping (HDR to SDR)', 'Encoder preset', 'Transcode folder'),
    ...extra('audio', 'Audio language', 'Subtitle language, size and colour', 'Subtitles that are pictures (PGS, VobSub)', 'Quality at home and away from home', 'Play the next episode automatically', 'Skip intros, credits, recaps and previews', 'Skip back and forward'),
    ...extra('streams', 'Automated stream policies', 'Transcoding alerts', 'Concurrent stream limit'),
    ...extra('quality', 'Music quality (FLAC, MP3, Portable Music)', 'Audio format (MP3 320, FLAC, Lossless)', 'Video quality (4K, 1080p, Small & Fast)'),
    ...extra('keys', 'TMDB key', 'TheTVDB key', 'OMDb key (IMDb, Rotten Tomatoes scores)', 'OpenSubtitles key'),
    ...extra('servers', 'Emby', 'Webhook for instant updates', 'Import watch history', 'Unmatched titles', 'Server health'),
    ...extra('indexers', 'Prowlarr', 'Jackett', 'Torznab and Newznab', 'Minimum seeders'),
    ...extra('integrations', 'nzb360, LunaSea, Homarr, autobrr'),
    ...extra('smarthome', 'Home Assistant and MQTT', 'Amazon Alexa skill'),
    ...extra('clients', 'qBittorrent, Transmission, Deluge, rTorrent', 'SABnzbd, NZBGet', 'Remote path mappings (Docker)'),
    ...extra('people', 'Invites', 'Plex libraries shared with each person', 'Roles and limits', 'Rating limit and request quota'),
    ...extra('requests', 'Season-pack upgrades', 'Auto-approve requests'),
    ...extra('signin', 'Single sign-on (OpenID Connect)', 'Muse 360’s address', 'New accounts: libraries and playback'),
    ...extra('notifications', 'Discord, ntfy, Telegram, Pushover', 'Email, webhook, Apprise', 'Browser notifications'),
    ...extra('network', 'Open a port on the router automatically', 'Port you forwarded by hand', 'Test from outside', 'IPv6', 'Let Muse apps look up this server’s address', 'Port forwarding', 'UPnP'),
    ...extra('backup', 'Restore from a backup', 'Daily backups', 'Download backup'),
    ...extra('cleanup', 'Leaving soon', 'Replace 4K with 1080p'),
    ...extra('import', 'Sonarr', 'Radarr', 'Lidarr', 'Seerr and Overseerr', 'Tautulli'),
    ...extra('account', 'Password', 'API key', 'Trakt', 'ListenBrainz', 'Watchlist sync', 'Colour-blind friendly colours', 'Sign out', 'Link Plex account', 'Plex Home profiles', 'Switch profile'),
  ];
}
