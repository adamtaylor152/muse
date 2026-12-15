# Jellyfin Muse 360 (MuseID) Metadata Provider Plugin

Matches Movies, TV Series, Seasons, and Episodes directly against your canonical **MuseID** catalog (`https://api.ajtaylor.net/v1/muse/*`), while automatically populating `Muse`, `Tmdb`, `Tvdb`, and `Imdb` provider IDs so every existing Jellyfin plugin and Muse 360 media sync matches seamlessly.

## Features

- Registers `Muse` (`MuseID`) as a first-class external ID (`IExternalId`) across Movies, Series, Seasons, Episodes, Music Artists, and Music Albums.
- Recognizes `{muse-ms_m_...}` / `{muse-ms_s_...}` folder tags and `<uniqueid type="muse">` NFO entries, or resolves existing TMDB / TVDB / IMDb IDs to their canonical MuseID.
- Pulls posters, backdrops, and ClearLogos directly from the curated MuseID record.
- Configurable Aggregator URL (defaults to `https://api.ajtaylor.net`) and optional Bearer access token.

## Build & Install

Requires the .NET 8 SDK:

```bash
cd integrations/jellyfin-muse-provider
dotnet build -c Release
```

Copy `bin/Release/net8.0/Jellyfin.Plugin.Muse.dll` into your Jellyfin server's `plugins/Muse/` directory, restart Jellyfin, and enable **Muse 360 (MuseID)** under your library's Metadata Downloaders and Image Fetchers.
