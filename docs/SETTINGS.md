# Settings, page by page

What each page under **Settings** is for and the choices worth knowing about. The menu on the left has the pages in these groups; the search box above it finds a single setting by name. On a phone the menu is a list, and a page opens over it.

Everyone sees **Player**, **Audio and subtitles**, **Lists**, **Devices**, **Notifications**, and the pages under **You**. The rest are for admins.

## Library

**Libraries.** Named groups of folders. Add and rename libraries, and choose for each whether its titles appear on Home and in search, when it is scanned and when its files are analysed. See [Looking after your library](LIBRARY.md#libraries).

**Folders.** Where your films, shows and music are, how much each folder holds and how much space the library uses. Add a folder, scan one now, or review what was found before it is added.

**Plex and Jellyfin.** The media servers Muse 360 works beside: Plex, Jellyfin, Emby and Navidrome. It tells them about new files and reads what has been watched. The page also has the address to paste into the server's webhooks, so plays are heard of at once; the address contains a secret, so treat it like a password. **Poster overlays** draws 4K, HDR, Atmos, rating and leaving-soon badges on those servers' posters and keeps every original.

**Naming and files.** How folders and files are named, from a preset or your own patterns, with an example that changes as you type. **Preview library rename** shows what would change first. Below it: hardlinks, extra files such as subtitles, `.nfo` files, and how long replaced files stay in the recycle bin.

**Subtitles.** Which languages are fetched when a file has none, and whether sound descriptions and adverts are taken out. You need an OpenSubtitles key of your own, under **Metadata keys**, only if Muse 360's cloud service is turned off.

**Storage and clean-up.** What uses the most space. Titles everyone has watched can wait in a **Leaving soon** collection for a number of days. Turn on **Move titles to the recycle folder when the days run out** to have them removed after that, and choose **Keep** for any that should stay. **Free up space automatically** is off until you turn it on, and **Preview only** lists what it would do without doing it.

## Playback

**Player.** Where the Play button takes you when a title can be played in more than one place.

**Audio and subtitles.** Your own choices, followed by every device you sign in on: audio and subtitle languages, how subtitles look, quality at home and away, skip lengths, and whether intros, credits, recaps and previews play, offer a button or are skipped. A language picked in the player is kept for that show.

**Watched and resume.** How far through counts as watched, how soon something joins Continue watching, and how long it stays there.

**Transcoder.** How video is converted for a device that cannot play the file. Choose the graphics chip or software, how many streams may be converted at once, and whether to stay just ahead of the viewer or convert the whole film. **Test it** converts two seconds and says what did the work. See [FFMPEG.md](FFMPEG.md).

**Stream rules.** Limits on what people play.

- **Streams at once** counts a person's films and episodes in Muse 360 and on every connected server together. Turn on **Stop streams over that limit** to enforce it: in Muse 360 the extra stream does not start and the player says why, and on a connected server it is stopped with a message. Here music is not counted, and a profile counts as its own person.
- **A limit for one person** is set under **People**. It applies to new streams in Muse 360, counts music too, and is shared by everyone on that account. Admins are not held to it.
- **Paused streams** can be stopped after a number of minutes, in Muse 360 and on connected servers.
- **4K transcodes** on a connected server, for someone away from home, can raise an alert, ask for a 1080p copy or be stopped. This does not cover what Muse 360 converts itself.
- **Dry run**, on to begin with, writes what these rules would have stopped to Activity and stops nothing. A limit set for one person applies all the same.
- **People who are never stopped** are left alone by all of these.

**Direct play.** Files whose container, sound or subtitles make devices convert them, with a fix that does not re-encode the picture.

## Quality and downloads

These pages matter only if Muse 360 also fetches new titles for you. Leave them alone if it does not.

**Quality.** Quality targets say which releases are good enough and which are worth upgrading to. Start from a preset, or install a ready-made rule set and preview what it changes. Paste a release name to see how it is read and why it would be taken or refused.

**Indexers.** Where Muse 360 searches, usually brought in from an indexer manager.

**Searching.** How often it searches, how many titles each round, and what goes first. It waits while someone away from home is watching.

**Download clients.** Where downloads run, how the client's folders map to yours, and what happens when one finishes, fails or stalls. Downloads can slow down while someone is streaming.

**Lists.** Lists you follow, and titles a list must not add again.

## People and access

**People.** Each person's libraries, highest rating, streams at once, hours, and whether they may play away from home or have files converted. **Invites** makes one-time links limited to what you choose. See [People and profiles](GETTING_STARTED.md#4-people-and-profiles).

**Devices.** Every browser and app that is signed in, and who signed in when. Rename one, sign it out, or sign in a TV with a code. Someone who is not an admin sees only their own.

**Requests.** Where approved requests go and which are approved without asking you: by rating, age, genre and a monthly limit for each person. People can also vote for a pending request.

**Sign-in.** The server's address, single sign-on, and what a new account starts with.

## Notifications

**Notifications.** Where messages go: the browser, Discord, ntfy, Telegram, Pushover, email, a webhook or Apprise. A test is sent before a channel is saved. Calendar links for upcoming releases are here too.

**Newsletter.** A regular email of what was added, with a preview. It can leave out titles above each reader's rating limit.

## Integrations

**Apps and automation.** Addresses for apps that expect Sonarr or Radarr, release push, webhooks and scripts.

**Smart home.** Home Assistant over MQTT, room presets and Alexa.

**Metadata keys.** Muse 360 comes with keys for TMDB and TheTVDB. Add your own to replace them, or to turn on OMDb scores and OpenSubtitles.

**Move from another app.** Brings libraries, people, history and requests over. See [Moving in](LIBRARY.md#moving-in-from-plex-jellyfin-or-emby).

[INTEGRATIONS.md](INTEGRATIONS.md) lists every service.

## System

**Dashboard.** What the server is doing now.

- **Streams:** everything being watched or listened to, in Muse 360 and on every connected server: who, where, how it plays and why it is converted when it is, the bitrate and how far in. **Stop** ends one, with a message to the person where their app can show it.
- **Converting now:** what is being converted, what is doing the work, and how fast.
- **Scans and background tasks**, **Disk space** for each folder, and **Recent sign-ins** with failed attempts marked.

**Health and tasks.** Whether everything Muse 360 depends on is working, a hardlink test, the recycle bin, and live logs with keys removed. **Background tasks** lists the work Muse 360 does on its own: start one, or [choose when it runs](LIBRARY.md#when-the-background-work-runs).

**Network.** Whether the server can be reached from outside your home, and how. See [Reaching Muse 360 from outside your home](GETTING_STARTED.md#3-reaching-muse-360-from-outside-your-home).

**Backup.** Everything Muse 360 knows in one file, once by hand or every day. Media files are not included. See [Running it day to day](OPERATIONS.md).

## You

**Home.** Which rows your Home shows, and in what order. See [Your Home](LIBRARY.md#your-home).

**Profiles.** The people who share your account, each with their own watch history, watchlist and limits.

**Your account.** Browser notifications, colour-blind friendly colours, whether others see what you watch, connected services such as Trakt and ListenBrainz, your password and your API key.
