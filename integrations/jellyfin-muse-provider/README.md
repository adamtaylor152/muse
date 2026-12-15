# Jellyfin Muse 360 (MuseID) Metadata Provider Plugin (v1.1)

Matches Movies, TV Series, Seasons, Episodes, Music Artists, and Music Albums directly against your canonical **MuseID** catalog (`https://api.ajtaylor.net/v1/muse/*`), while automatically populating `Muse`, `Tmdb`, `Tvdb`, `Imdb`, and `MusicBrainz` provider IDs so every existing Jellyfin plugin and Muse 360 media sync matches seamlessly.

## Features (v1.1)

- **First-class MuseID External ID & URLs**: Registers `Muse` (`MuseID`) via `IExternalId` and `IExternalUrlProvider` (Jellyfin 10.9, 10.10, and 10.11+ ready) across Movies, Series, Seasons, Episodes, Music Artists, and Music Albums.
- **Full Media Coverage**: Dedicated metadata providers for Movies (`MuseMovieProvider`), TV Series (`MuseSeriesProvider`), Seasons (`MuseSeasonProvider`), Episodes (`MuseEpisodeProvider`), Music Artists (`MuseArtistProvider`), and Music Albums (`MuseAlbumProvider`).
- **Folder Tag, NFO & Crosswalk Resolution**: Recognizes `{muse-ms_m_...}` / `{muse-ms_s_...}` / `{muse-ms_ar_...}` / `{muse-ms_al_...}` folder tags (with `-`, `_`, `:`, or `=` separators) and `<uniqueid type="muse">` NFO entries, or falls back sequentially across TMDB, TVDB, IMDb, MusicBrainz, and title search.
- **Single-Flight Caching & DI Registration**: Registers a singleton `MuseApiClient` with a configured named `HttpClient` (`PluginServiceRegistrator`) and single-flight unit caching with TTL expiry and automatic fault eviction.
- **Smart Artwork Fetching**: Provides posters, backdrops, ClearLogos, season posters, episode stills, and music art (resolving TVDB `/banners/...` paths to `https://artworks.thetvdb.com` and preserving Bearer auth only for aggregator origins).
- **Configurable Settings**: Configurable Aggregator URL (defaults to `https://api.ajtaylor.net`) and optional Bearer access token.

## Build & Install

### Manual Build

Requires the .NET 8 SDK:

```bash
cd integrations/jellyfin-muse-provider
dotnet build -c Release
```

Copy `bin/Release/net8.0/Jellyfin.Plugin.Muse.dll` into your Jellyfin server's `plugins/Muse/` directory, restart Jellyfin, and enable **Muse 360 (MuseID)** under your library's Metadata Downloaders and Image Fetchers.

### Plugin Repository (`manifest.json`)

A Jellyfin plugin repository manifest template is included at `manifest.json`. After publishing a release zip with its MD5 checksum filled in, add the raw `manifest.json` URL in **Jellyfin Dashboard → Plugins → Repositories** to install and update directly from the Jellyfin catalog.
