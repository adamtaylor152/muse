# Getting started

This guide takes a new Muse 360 server from first sign-in to a household using it: adding your folders, connecting the media server that plays them, reaching Muse 360 from outside your home, and giving each person their own profile.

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

## 2. Watching something

Muse 360 looks after films and shows; it does not play them. Connect Plex, Jellyfin or Emby under **Settings → Plex and Jellyfin**, and the **Play** button on a title opens it there. If you use more than one, choose which opens first under **Settings → Play button**.

A title you do not have shows which streaming services carry it where you live.

Music is different for now: albums and songs in your library play in Muse 360, in music apps that speak OpenSubsonic, and on speakers in the house. Music you do not have can be previewed for 30 seconds, with a link to buy it.

What was watched on your media server comes back to Muse 360, so Continue watching, History and Stats follow each person. Extras you keep beside a title (trailers, featurettes, deleted scenes) are listed on its page.

| Where | What it is for |
| :--- | :--- |
| **Settings → Play button** | Which media server opens first. |
| **Settings → Continue watching** | When a title joins Continue watching and when it leaves. Admins only. |
| **Settings → Stream rules** | Limits and alerts for streams on your media servers. Admins only. |
| **Settings → Direct play** | Lists files whose container, sound or subtitles make devices convert them, and can fix them without re-encoding the picture. Admins only. |
| **Settings → Dashboard** | What the server is doing now: who is watching what, scans, disk space and recent sign-ins. Admins only. |

## 3. Reaching Muse 360 from outside your home

At home, any device on your network opens Muse 360 at the server's address. To use it elsewhere, the server has to be reachable from the internet. There are three ways; pick one.

**Let Muse 360 open a port.** Under **Settings → Network → Remote access**, turn on **Open a port on the router automatically**. Muse 360 asks the router to pass a port to it and keeps it open. In Docker this needs host networking; with the published port from the Quick start, forward a port on the router yourself instead. Then press **Test from outside**: the page says whether the server can be reached, and plainly why if it cannot (most often because the router has this feature turned off, or because your internet provider puts several customers behind one address). The test is run by Muse 360's cloud service, so it is not available when `MUSE_AGGREGATOR_URL` is turned off.

**Forward a port yourself.** Set up port forwarding on the router to the server's port, then enter the outside port under **Port you forwarded by hand** so Muse 360 can test it and tell its apps.

**Use a reverse proxy.** If you already run Caddy, Nginx, Traefik or similar with a domain name and HTTPS, point it at Muse 360. Two settings matter:

- Set `MUSE_TRUSTED_PROXIES` to the proxy's address (or a range, comma-separated), and have the proxy send `X-Forwarded-For`. Muse 360 uses this to tell who is at home and who is away, and to count failed sign-ins per address rather than counting everyone as the proxy. Without it, the limits below cannot work properly.
- Hosting under a subpath such as `/muse` works without extra configuration.

Whichever you choose:

- Everyone who can reach the sign-in page can try to sign in, so every account needs a strong password. Sign-in attempts are limited, and **Settings → Devices** shows every device that is signed in and the recent sign-in history.
- Use HTTPS when the server is reachable from the internet. A reverse proxy is the usual way to get it.
- Decide who may listen away from home. Under **Settings → People**, each person has **Play away from home**. Watching away from home is up to your media server.

## 4. People and profiles

**People** are accounts: each has its own sign-in. An admin adds them under **Settings → People**, or sends an invite link. For each person you can set:

- which **Libraries** they see;
- the **Highest rating** they may watch, and whether titles with no rating are shown;
- for music: whether they may **Play away from home**, have songs converted, and download for offline listening, and at what hours.

**Profiles** are for the people who share one account, such as children on a parent's sign-in. Under **Settings → Profiles**, add a profile with a name and, if you want, a PIN and a rating limit; give it a picture afterwards by editing it. Each profile has its own watched state, Continue watching and watchlist. To use a device as someone else, choose them under **Who's watching?** on the same page; a profile with a PIN asks for it.

## 5. Plex, Jellyfin and Emby

Besides playing your films and shows, a connected server adds more:

- people can sign in with the Plex or Jellyfin account they already have;
- what is watched there counts in Muse 360's history and statistics;
- **Settings → Move from another app** brings people, watch history, collections and playlists across. It shows what would change first, and you choose the parts.

See [INTEGRATIONS.md](INTEGRATIONS.md) for each server.

## Where to go next

- [Looking after your library](LIBRARY.md): libraries, collections, playlists and your Home
- [Settings, page by page](SETTINGS.md)
- [All documentation](README.md)
- [API reference](API.md)
- [The ffmpeg that comes with Muse 360](FFMPEG.md)
