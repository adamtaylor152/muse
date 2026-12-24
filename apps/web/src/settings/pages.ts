// The Settings map: every page, grouped by what an admin is doing. The shell, the search box and the phone list all read this.
// A new page is one entry here plus its body in settings.tsx. Pages planned next and where they go:
// Libraries → Library; Transcoder, Playback defaults → Playback; Devices → People and access; Network → System.

export type SettingsPage = {
  id: string;
  label: string;
  /** One plain line under the page title. */
  description: string;
  /** Panel titles on the page, for "On this page" links and search. Listed when there are three or more. */
  panels?: readonly string[];
  /** Shown to people who are not admins. */
  member?: true;
  /** What the page is to someone who is not an admin, when that differs. */
  memberDescription?: string;
};

export const GROUPS = [
  ['Library', [
    { id: 'folders', label: 'Folders', description: 'Where your movies, shows and music are stored. Muse 360 reads these folders and never deletes your files.' },
    { id: 'servers', label: 'Plex and Jellyfin', description: 'The media servers Muse 360 reads watch history from and keeps up to date.', panels: ['Plex, Jellyfin & Navidrome', 'Poster overlays'] },
    { id: 'files', label: 'Naming and files', description: 'How files and folders are named, and what happens to a file when it is imported.', panels: ['Naming', 'Importing files', 'Music import post-processing'] },
    { id: 'subtitles', label: 'Subtitles', description: 'Which subtitles are fetched, and in which languages. Muse 360 looks after each import and every 6 hours.' },
    { id: 'cleanup', label: 'Storage and clean-up', description: 'See what uses the most space and remove titles everyone has finished watching.', panels: ['Clean-up & Leaving Soon', 'Storage intelligence & disk runway', 'Storage reclaim autopilot & 4K→1080p downgrade'] },
  ]],
  ['Playback', [
    { id: 'streams', label: 'Stream rules', description: 'Limits and alerts for what people play on your media servers.' },
    { id: 'directplay', label: 'Direct play', description: 'Find files that force your media server to transcode, and fix them.' },
  ]],
  ['Quality and downloads', [
    { id: 'quality', label: 'Quality', description: 'Which releases are good enough to download, and which are worth upgrading to.', panels: ['Quality targets', 'TRaSH Guides quality packs', 'Release decision debugger', 'Dual-version 4K + 1080p companion manager'] },
    { id: 'indexers', label: 'Indexers', description: 'The places Muse 360 searches for releases.', panels: ['Indexer managers', 'Synced indexers', 'Multi-indexer diagnostic search'] },
    { id: 'searching', label: 'Searching', description: 'How often Muse 360 searches, and how it works through titles that are still missing.', panels: ['Smart Backlog Hunter', 'Release searching'] },
    { id: 'clients', label: 'Download clients', description: 'Where downloads run, and what happens when one finishes, fails or stalls.', panels: ['Folder names', 'Download handling'] },
    { id: 'lists', label: 'Lists', description: 'Lists you follow, and titles a list must not add again.', panels: ['Your subscriptions', 'Excluded titles'], member: true },
  ]],
  ['People and access', [
    { id: 'people', label: 'People', description: 'Who can use Muse 360 and what each person may do.', panels: ['Invites'] },
    { id: 'requests', label: 'Requests', description: 'How requests are approved and where approved requests are sent.', panels: ['Request routing rules', 'Automated request rules & season-pack upgrades', 'Household request voting'] },
    { id: 'signin', label: 'Sign-in', description: 'How people sign in to Muse 360.' },
  ]],
  ['Notifications', [
    { id: 'notifications', label: 'Notifications', description: 'Where Muse 360 sends a message when something is ready, fails or needs a decision. A test message is sent before a channel is saved.', memberDescription: 'Get a browser notification when something you asked for is ready.', member: true },
    { id: 'newsletter', label: 'Newsletter', description: 'A regular email of what was added, sent to the people you choose.' },
  ]],
  ['Integrations', [
    { id: 'integrations', label: 'Apps and automation', description: 'Let other apps and your own scripts work with Muse 360.', panels: ['External app bridge (*arr v3)', 'Release push', 'Automation hooks & scripts'] },
    { id: 'smarthome', label: 'Smart home', description: 'Home Assistant, MQTT and Alexa.' },
    { id: 'keys', label: 'Metadata keys', description: 'Muse 360 comes with its own TMDB and TheTVDB keys. Add your own to replace them, or to turn on OMDb scores and OpenSubtitles search.' },
    { id: 'import', label: 'Move from another app', description: 'Bring your library, history and requests over from the apps you use now.' },
  ]],
  ['System', [
    { id: 'health', label: 'Health and tasks', description: 'Whether everything Muse 360 depends on is working, and what it is doing in the background.', panels: ['Storage and system health', 'Hardlink and atomic-move check', 'Recycle bin', 'Background tasks', 'Live logs'] },
    { id: 'backup', label: 'Backup', description: 'Everything Muse 360 knows (library, history, settings and people) in one file. Your media files are not included.' },
  ]],
  ['You', [
    { id: 'account', label: 'Your account', description: 'Your own preferences, connected services and how you sign in.', memberDescription: 'Your own preferences, connected services and how you sign in.', panels: ['Connected services', 'Sign-in & security'], member: true },
  ]],
] as const satisfies readonly (readonly [string, readonly SettingsPage[]])[];

export type SectionId = (typeof GROUPS)[number][1][number]['id'];
export const PAGES = GROUPS.flatMap(([, pages]): readonly (SettingsPage & { id: SectionId })[] => pages);
export const PAGE = Object.fromEntries(PAGES.map((p) => [p.id, p])) as Record<SectionId, SettingsPage & { id: SectionId }>;
export const isSection = (s: string | null | undefined): s is SectionId => Boolean(s && Object.hasOwn(PAGE, s));
