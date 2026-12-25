# Getting started

This guide takes a new Muse 360 server from first sign-in to a household watching on it: adding your folders, playing a film, reaching the server from outside your home, and giving each person their own profile. You need nothing but folders of media files; connecting Plex or Jellyfin is optional and covered at the end.

Install first with the [Quick start](../README.md#quick-start-docker-compose), then open Muse 360 in a browser (by default `http://localhost:4000`).

## 1. First run

1. **Create the owner account.** The first person to open a new server makes the account that owns it. Use a strong password: it protects everything else.
2. **Add your folders.** Setup asks where your films, shows and music are. Add one folder for each kind, as the server sees them. In Docker that is the path inside the container: the folder you set as `MEDIA_DIR` appears as `/media`, so films in its `Movies` folder are at `/media/Movies`.
   - Films: one folder per film, named `Title (Year)`.
   - Shows: one folder per show, with season folders or files named with their season and episode (`S01E02`).
   - Music: one folder per artist, with a folder per album.
3. **Watch the scan.** Each folder shows how far its scan has got and how many titles it has found. Titles appear in the library as they are read, and their artwork and details arrive a moment later.
4. **Skip what you do not need.** The steps for Plex or Jellyfin and for downloads are optional. Skip them and finish.

You can change any of this later under **Settings → Folders** and **Settings → Libraries**.

### When a title is not recognised

A film that no catalogue matches is still added under its folder name, and it plays. Open it and pick the right match, or rename its folder to `Title (Year)` and it is matched on the next scan. Shows that are not recognised are listed under **Activity → Needs attention** with what to do about each; a show plays once it is matched. An artist is added under its folder name, and gets albums and artwork when that name matches MusicBrainz exactly, so name artist folders as MusicBrainz does.

### When a title is matched to the wrong thing

Open the film or show, and under **Your copy** choose **Edit details**. There you can search for the right catalogue entry and pick it, refresh the title from the catalogue, and change what Muse 360 shows: the title, year, overview, poster and backdrop. Anything you change is yours from then on, and a refresh or a new match leaves it alone until you choose to use the catalogue's again. If a file is sitting under the wrong title, **Move to another title** beside the file sends it to the film or show it belongs to, and Muse 360 moves it into that title's folder.

## 2. Playing something

Open a film or an episode and press **Play**. The title page says, before you press it, which file will play, whether it plays as it is or has to be converted for this device, and which audio and subtitle languages it has.

Trailers, featurettes, deleted scenes and other extras you keep with a title are listed under **Extras** on its page and play in the same player. Muse 360 finds them the way other media servers do: in a folder inside the title's folder named `Trailers`, `Featurettes`, `Behind The Scenes`, `Deleted Scenes`, `Interviews`, `Scenes`, `Shorts`, `Extras` or `Other`, or by a file name ending in `-trailer`, `-featurette`, `-behindthescenes`, `-deleted`, `-interview`, `-scene`, `-short` or `-other`. A file named just `trailer` counts too. In a show, numbered episodes kept in a plain `Extras` folder stay episodes. Playing an extra does not mark the title as watched and is not added to the history.

- **Plays as it is** means the file is sent to the device untouched. This costs the server almost nothing.
- **Converted** means the server changes the picture, the sound or the container while you watch, because the device cannot play the file as it is, or because a quality limit applies. Converting the picture is the heavy part.

In the player you can change the audio track, subtitles and quality, and the seek bar shows a preview of where you are jumping to, with a mark at each chapter. Where Muse 360 has found an intro or the credits, a **Skip intro** or **Skip credits** button appears. Muse 360 remembers where you stopped and offers to resume, on every device signed in to the same profile.

Settings that affect playback:

| Where | What it is for |
| :--- | :--- |
| **Settings → Player** | Where the Play button takes you first, when a title can be played in more than one place. |
| **Settings → Audio and subtitles** | Your own languages, and whether the next episode plays by itself. |
| **Settings → Watched and resume** | When a title counts as watched, and what Continue watching shows. Admins only. |
| **Settings → Transcoder** | Hardware acceleration, how many streams may be converted at once, and a self-test that shows it working. Admins only. |
| **Settings → Direct play** | Lists files whose container, sound or subtitles make devices convert them, and can fix them without re-encoding the picture. Admins only. |
| **Settings → Dashboard** | What the server is doing now: who is watching what, what is being converted and how hard that is working the machine, scans, disk space and recent sign-ins. Admins only. |

### Hardware acceleration

Converting video on a graphics chip is far lighter on the processor. Muse 360 looks for what the machine has when it starts and uses it; if it fails as a stream starts, that stream is converted in software instead. In Docker the container has to be given the device first: see [Hardware transcoding in Docker](FFMPEG.md#hardware-transcoding-in-docker). Then run the self-test under **Settings → Transcoder**.

## 3. Reaching Muse 360 from outside your home

At home, any device on your network opens Muse 360 at the server's address. To use it elsewhere, the server has to be reachable from the internet. There are three ways; pick one. In every case streams go straight from your server to your device: Muse 360 has no relay in between.

**Let Muse 360 open a port.** Under **Settings → Network → Remote access**, turn on **Open a port on the router automatically**. Muse 360 asks the router to pass a port to it and keeps it open. In Docker this needs host networking; with the published port from the Quick start, forward a port on the router yourself instead. Then press **Test from outside**: the page says whether the server can be reached, and plainly why if it cannot (most often because the router has this feature turned off, or because your internet provider puts several customers behind one address). The test is run by Muse 360's cloud service, so it is not available when `MUSE_AGGREGATOR_URL` is turned off.

**Forward a port yourself.** Set up port forwarding on the router to the server's port, then enter the outside port under **Port you forwarded by hand** so Muse 360 can test it and tell its apps.

**Use a reverse proxy.** If you already run Caddy, Nginx, Traefik or similar with a domain name and HTTPS, point it at Muse 360. Two settings matter:

- Set `MUSE_TRUSTED_PROXIES` to the proxy's address (or a range, comma-separated), and have the proxy send `X-Forwarded-For`. Muse 360 uses this to tell who is at home and who is away, and to count failed sign-ins per address rather than counting everyone as the proxy. Without it, the limits below cannot work properly.
- Hosting under a subpath such as `/muse` works without extra configuration.

Whichever you choose:

- Everyone who can reach the sign-in page can try to sign in, so every account needs a strong password. Sign-in attempts are limited, and **Settings → Devices** shows every device that is signed in and the recent sign-in history.
- Use HTTPS when the server is reachable from the internet. A reverse proxy is the usual way to get it.
- Decide who may watch away from home. Under **Settings → People**, each person has **Play away from home** and **Best quality away from home**, which caps the bitrate so one stream does not use your whole upload speed.

## 4. People and profiles

**People** are accounts: each has its own sign-in. An admin adds them under **Settings → People**, or sends an invite link. For each person you can set:

- which **Libraries** they see;
- the **Highest rating** they may watch, and whether titles with no rating are shown;
- how many **Streams at once**;
- whether they may **Play away from home**, and at what quality;
- whether the server may **Convert files their device can't play**.

**Profiles** are for the people who share one account, such as children on a parent's sign-in. Under **Settings → Profiles**, add a profile with a name and, if you want, a PIN and a rating limit; give it a picture afterwards by editing it. Each profile has its own watched state, Continue watching and watchlist. To use a device as someone else, choose them under **Who's watching?** on the same page; a profile with a PIN asks for it.

To sign in a TV or an app that is awkward to type on, open **Settings → Devices → Sign in a TV or app** on your phone or computer and enter the code the device shows.

## 5. Optional: Plex, Jellyfin and Emby

Muse 360 does not need another media server. If you already have one, connect it under **Settings → Plex and Jellyfin** and the two work side by side:

- people can sign in with the Plex or Jellyfin account they already have;
- what is watched there counts in Muse 360's history and statistics;
- **Settings → Move from another app** brings people, watch history, collections and playlists across. It shows what would change first, and you choose the parts.

See [INTEGRATIONS.md](INTEGRATIONS.md) for each server.

## Where to go next

- [Looking after your library](LIBRARY.md): libraries, collections, playlists and your Home
- [Settings, page by page](SETTINGS.md)
- [All documentation](README.md)
- [API reference](API.md), including the client API for apps that play from Muse 360
- [ffmpeg, codecs and hardware transcoding](FFMPEG.md)
