# Changelog

What changed for people who run or use Muse 360. How to upgrade, and what to expect while it happens, is in
[docs/OPERATIONS.md](docs/OPERATIONS.md#from-010-to-10).

## Unreleased (since 0.10.0)

Muse 360 becomes a media server of its own. It plays your files, converts them when a device needs it, keeps track of
what everyone has watched, and no longer needs Plex or Jellyfin beside it, though it still works with both.

### Playing

- Films and episodes play in the browser, with sound and subtitle choices, speed, chapters, a chapter list, a picture
  over the seek bar, and a layout for phones. If the connection breaks off, playing carries on from the same place.
- A file a device cannot play as it is gets converted while you watch, with a quality menu. HDR is turned into standard
  colour where needed, and picture subtitles are drawn into the video. A file with only Dolby Vision, and nothing
  another screen could show, is not converted.
- Graphics chips are found at start and can be chosen under Settings, Transcoder. If one fails, software takes over.
- Skip intro and Skip credits. Muse 360 finds both by listening across a season; an admin can correct them.
- Trailers, featurettes and other extras kept beside a title are listed on its page and play like anything else.
- Play on another screen: AirPlay from Safari, and Chromecast from Chrome.
- Sound and subtitle choices are remembered for each show, and each person has their own playback preferences.
- A title's page says what Play will start, and whether this device plays it as it is.

### Library

- Libraries: each has its own folders, and each person can be given some or all of them.
- First run works for someone with only folders of files. Scans can be watched as they run.
- Collections, playlists and a play queue of Muse 360's own.
- Watched, resume and next up are kept by Muse 360, with Plex and Jellyfin kept in step.
- Moving in from Plex, Jellyfin or Emby, with a dry run that says what would happen: folders, people and the libraries they see, watched marks, ratings, collections and playlists.
- Home can be built from the titles in your library, and each person chooses which rows it shows and in what order.
- An admin can fix a wrong match, edit a title's details and choose its artwork, and move a misfiled file, from its page.
  What was typed stays through refreshes.

### People, profiles and limits

- Profiles for a household, with PINs.
- Limits by age rating (in the country's own ratings), by tag, for unrated titles, and by hours of the day.
- Rules for each person: playing away from home, converting, bitrate, downloads, and how many streams at once.
- A TV or app signs in with a short code approved on the Devices page. Devices are listed and can be signed out, and an
  admin can end someone's playback with a message.
- An admin chooses which libraries and rules an account starts with when it is made by signing in (Settings, Sign-in).
- Menus leave out the pages a person's limits close.
- People newly brought over from Jellyfin or Emby keep their tag limits; those already here do not get them. An import from a request manager makes nobody an admin.

### Away from home

- Muse 360 can ask the router to open a port, tests whether it can be reached, and says what it found.
- The server has a certificate of its own, which apps can check when they pair.

### For people building apps

- The Muse Playback API: browse, search, plan a play, report progress, markers and scrub previews, with a contract
  that is tested ([docs/API.md](docs/API.md)).
- Downloads to a device, as the original file or a converted copy. They last 30 days unless the app renews them, and stop
  being served when the person's rules change. Muse 360 cannot delete a copy a device already has: that is up to the app.
- A stream of events for library changes, progress, sessions and downloads that ended.

### Running it

- The container image includes Muse 360's own build of ffmpeg.
- A Dashboard shows streams, conversions, scans, disk space and recent sign-ins. `/api/health` reports ffmpeg and disk.
- A guide to backing up, restoring and upgrading, and a page on how the server protects itself
  ([docs/SECURITY.md](docs/SECURITY.md)).
- Stopping the server no longer waits for someone who is part way through a film.

### Security

These may change what you are used to:

- Changing a password, or signing out everywhere, also ends that person's API keys, calendar links and music app
  passwords. An app that signed in another device takes that device with it when it is signed out.
- Passwords, PINs and pairing codes are refused over plain HTTP from the internet. Use HTTPS. Music app passwords
  (OpenSubsonic) are the exception.
  `MUSE_PLAIN_HTTP_SIGN_IN=allow` turns the check off.
- Until the first account exists, the server refuses internet names it was not told about. Anyone who can reach it by its
  address can still set it up, so make the first account before opening it to the internet.
- For someone with a limit on streams at once, a video app that does not report what it plays is cut off after about five
  minutes. Music is not counted.
- Playback rules also apply to radio stations passed on by Muse 360, and to starting music from a Jam or a room preset.
  A preset's webhook address belongs to nobody and is not covered, so share it with care.
- A change to the server sent from another website's page is refused when the server is opened over HTTPS or as `localhost`. On a
  plain `http://` home address the browser's cookie rule is the only protection.
- Only an admin sets the address behind the server's local HTTPS name. On a new server, or after its home address
  changes, others use plain HTTP at home until an admin has opened Muse 360 once at that address.
- The image cache is limited to 5 GB (`MUSE_IMAGE_CACHE_MAX_MB`).
