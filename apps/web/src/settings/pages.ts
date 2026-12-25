// The Settings map: every page, grouped by what an admin is doing. The shell, the search box and the phone list all read this.
// A new page is one entry here plus its body in settings.tsx. Pages planned next and where they go:
// Playback defaults → Playback.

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
    { id: 'libraries', label: 'Libraries', description: 'Named groups of folders, such as Movies and Family films. A title belongs to the library its folder is in.', panels: ['Home screen'] },
    { id: 'folders', label: 'Folders', description: 'Where your movies, shows and music are stored. Muse 360 reads these folders and never deletes your files.' },
    { id: 'servers', label: 'Plex and Jellyfin', description: 'The media servers Muse 360 reads watch history from and keeps up to date.', panels: ['Plex, Jellyfin and Navidrome', 'Poster overlays'] },
    { id: 'files', label: 'Naming and files', description: 'How files and folders are named, and what happens to a file when it is imported.', panels: ['Naming', 'Importing files', 'Music import post-processing'] },
    { id: 'subtitles', label: 'Subtitles', description: 'Which subtitles are fetched, and in which languages. Muse 360 looks after each import and through the day.' },
    { id: 'cleanup', label: 'Storage and clean-up', description: 'See what uses the most space and remove titles everyone has finished watching.', panels: ['Remove watched titles', 'Disk space', 'Free up space automatically'] },
  ]],
  ['Playback', [
    { id: 'player', label: 'Player', description: 'How Muse 360 plays films and shows for you.', member: true },
    { id: 'audio', label: 'Audio and subtitles', description: 'Your own choices for sound, subtitles and quality. Every device you sign in on follows them.', panels: ['Audio and subtitles', 'Quality', 'Next episode and skipping'], member: true },
    { id: 'watching', label: 'Watched and resume', description: 'When a film or episode Muse 360 plays counts as watched, and when it joins and leaves Continue watching.' },
    { id: 'transcoder', label: 'Transcoder', description: 'How Muse 360 converts a film or show for a device that cannot play it as it is.', panels: ['Converting', 'Temporary files'] },
    { id: 'streams', label: 'Stream rules', description: 'Limits and alerts for what people play on your media servers.' },
    { id: 'directplay', label: 'Direct play', description: 'Find files that force your media server to transcode, and fix them.' },
  ]],
  ['Quality and downloads', [
    { id: 'quality', label: 'Quality', description: 'Which releases are good enough to download, and which are worth upgrading to.', panels: ['Quality targets', 'Ready-made quality rules', 'Why a release was accepted or rejected', 'Keep a 1080p copy of 4K titles'] },
    { id: 'indexers', label: 'Indexers', description: 'The places Muse 360 searches for releases.', panels: ['Indexer managers', 'Synced indexers', 'Test a search'] },
    { id: 'searching', label: 'Searching', description: 'How often Muse 360 searches, and how it works through titles that are still missing.', panels: ['Missing titles search', 'Release searching'] },
    { id: 'clients', label: 'Download clients', description: 'Where downloads run, and what happens when one finishes, fails or stalls.', panels: ['Seeding', 'Folder names', 'Download handling'] },
    { id: 'lists', label: 'Lists', description: 'Lists you follow, and titles a list must not add again.', panels: ['Your subscriptions', 'Excluded titles'], member: true },
  ]],
  ['People and access', [
    { id: 'people', label: 'People', description: 'Who can use Muse 360, which libraries each person sees and what they may do.', panels: ['Invites'] },
    { id: 'devices', label: 'Devices', description: 'Every browser and app signed in to Muse 360, and who signed in when.', member: true, memberDescription: 'The browsers and apps signed in as you.' },
    { id: 'requests', label: 'Requests', description: 'How requests are approved and where approved requests are sent.', panels: ['Request routing rules', 'Automatic approval', 'Voting on requests'] },
    { id: 'signin', label: 'Sign-in', description: 'How people sign in to Muse 360.' },
  ]],
  ['Notifications', [
    { id: 'notifications', label: 'Notifications', description: 'Where Muse 360 sends a message when something is ready, fails or needs a decision. A test message is sent before a channel is saved.', memberDescription: 'Get a browser notification when something you asked for is ready.', panels: ['Household alerts and calendar feeds'], member: true },
    { id: 'newsletter', label: 'Newsletter', description: 'A regular email of what was added, sent to the people you choose.' },
  ]],
  ['Integrations', [
    { id: 'integrations', label: 'Apps and automation', description: 'Let other apps and your own scripts work with Muse 360.', panels: ['Apps that expect Sonarr or Radarr', 'Release push', 'Webhooks and scripts'] },
    { id: 'smarthome', label: 'Smart home', description: 'Home Assistant, MQTT and Alexa.' },
    { id: 'keys', label: 'Metadata keys', description: 'Muse 360 comes with its own TMDB and TheTVDB keys. Add your own to replace them, or to turn on OMDb scores and OpenSubtitles search.' },
    { id: 'import', label: 'Move from another app', description: 'Bring your library, people, history and requests over from the servers and apps you use now.', panels: ['Move from Plex, Jellyfin or Emby', 'Move from Sonarr, Radarr, Lidarr, Seerr or Tautulli'] },
  ]],
  ['System', [
    { id: 'dashboard', label: 'Dashboard', description: 'What this server is doing now: streams, conversions, scans and tasks, disk space and recent sign-ins.', panels: ['Streams', 'Converting now', 'Scans and background tasks', 'Disk space', 'Recent sign-ins'] },
    { id: 'health', label: 'Health and tasks', description: 'Whether everything Muse 360 depends on is working, and what it is doing in the background.', panels: ['System health', 'Hardlinks and instant moves', 'Recycle bin', 'Background tasks', 'Live logs'] },
    { id: 'network', label: 'Network', description: 'Whether Muse 360 can be reached from outside your home, and how.', panels: ['Remote access', 'Finding this server away from home'] },
    { id: 'backup', label: 'Backup', description: 'Everything Muse 360 knows (library, history, settings and people) in one file. Your media files are not included.' },
  ]],
  ['You', [
    { id: 'home', label: 'Home', description: 'Which rows your Home shows, and in what order. The choice is yours alone and follows you to every device you sign in on.', member: true },
    { id: 'profiles', label: 'Profiles', description: 'The people who share your account. Each has their own watch history, watchlist and limits.', member: true },
    { id: 'account', label: 'Your account', description: 'Your own preferences, connected services and how you sign in.', memberDescription: 'Your own preferences, connected services and how you sign in.', panels: ['Connected services', 'Sign-in and security'], member: true },
  ]],
] as const satisfies readonly (readonly [string, readonly SettingsPage[]])[];

export type SectionId = (typeof GROUPS)[number][1][number]['id'];
export const PAGES = GROUPS.flatMap(([, pages]): readonly (SettingsPage & { id: SectionId })[] => pages);
export const PAGE = Object.fromEntries(PAGES.map((p) => [p.id, p])) as Record<SectionId, SettingsPage & { id: SectionId }>;
export const isSection = (s: string | null | undefined): s is SectionId => Boolean(s && Object.hasOwn(PAGE, s));
