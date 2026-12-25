# Muse 360 documentation

Muse 360 is a library manager for films, shows and music. It keeps the collection you own organised, shows where anything else can be watched, and works beside Plex, Jellyfin and Emby, which do the playing.

## Using Muse 360

| Guide | What it covers |
| :--- | :--- |
| [Quick start](../README.md#quick-start-docker-compose) | Installing with Docker Compose or on Unraid. |
| [Getting started](GETTING_STARTED.md) | First run with folders of files, connecting a media server, remote access, people and profiles. |
| [Looking after your library](LIBRARY.md) | Libraries and their options, scanning, putting a title right, collections, playlists, your Home, and moving in from another server. |
| [Settings, page by page](SETTINGS.md) | What every Settings page and the Dashboard are for. |
| [Integrations](INTEGRATIONS.md) | Every service Muse 360 can talk to: media servers, metadata providers, sign-in, notifications, smart home, and optional download software. |
| [Running it day to day](OPERATIONS.md) | Health checks, backing up and restoring, upgrading, and reading the logs. |
| [ffmpeg](FFMPEG.md) | What Muse 360's ffmpeg build contains and its licences. |
| [How the server protects itself](SECURITY.md) | Who can reach what, and what is knowingly left open. |
| [What is new](../CHANGELOG.md) | Changes in each release. |
| [Ready for 1.0?](READINESS.md) | What is proven, what is not, and what it waits on. |

## Building on Muse 360

| Reference | What it covers |
| :--- | :--- |
| [API reference](API.md) | Every route, for scripts and apps. |
| [The export file](EXPORT.md) | The file that holds a household's history, playlists and accounts, for an app that wants to read it. |
| [Engineering conventions](CONVENTIONS.md) | How the code is written and checked. |
| [How Muse 360 looks, and why](DESIGN.md) | The design rules every page of the web app follows. |
| [Running a demo locally](DEMO.md) | A populated preview library for design and UI work. |

## Design notes

These record how parts of Muse 360 were planned. They are kept for the reasoning; where they differ from the guides above, the guides and the code are right.

- [PLAN.md](PLAN.md): the original product and technical plan.
- [PLEX.md](PLEX.md): the plan for the Plex integration and statistics.
- [MUSIC_SERVICE_PLAN.md](MUSIC_SERVICE_PLAN.md): the plan for music.
- [research/](research/): notes on other products' behaviour, from their public documentation.

## Responsible use

Muse 360 is strictly self-hosted library organization, metadata, request, and analytics software for media you legally own, record, archive from the public domain, or manage on your personal server. Muse 360 is not intended to infringe upon any copyright holders’ rights. Please use it responsibly.
