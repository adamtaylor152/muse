using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.Muse.Providers;

/// <summary>
/// Provides posters, backdrops, ClearLogos, season posters, episode stills, and music art directly from the canonical MuseID catalog.
/// </summary>
public sealed class MuseImageProvider : IRemoteImageProvider, IHasOrder
{
    private readonly MuseApiClient _api;

    /// <summary>
    /// Initializes a new instance of the <see cref="MuseImageProvider"/> class.
    /// </summary>
    public MuseImageProvider(MuseApiClient api)
    {
        _api = api;
    }

    /// <inheritdoc />
    public string Name => "Muse 360 (MuseID)";

    /// <inheritdoc />
    public int Order => 0;

    /// <inheritdoc />
    public bool Supports(BaseItem item) =>
        item is Movie or Series or Season or Episode or MusicArtist or MusicAlbum;

    /// <inheritdoc />
    public IEnumerable<ImageType> GetSupportedImages(BaseItem item) =>
        item switch
        {
            Episode or Season or MusicAlbum => new[] { ImageType.Primary },
            _ => new[] { ImageType.Primary, ImageType.Backdrop, ImageType.Logo },
        };

    /// <summary>
    /// Resolves a raw MuseID artwork path into an absolute URL (supporting full HTTPS URLs, TVDB `/banners/...` paths, and TMDB paths).
    /// </summary>
    public static string? ResolveImageUrl(string? raw, string tmdbSize = "original")
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var trimmed = raw.Trim();
        if (trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return trimmed;
        }

        if (trimmed.StartsWith("/banners/", StringComparison.OrdinalIgnoreCase))
        {
            return $"https://artworks.thetvdb.com{trimmed}";
        }

        return trimmed.StartsWith('/') ? $"https://image.tmdb.org/t/p/{tmdbSize}{trimmed}" : null;
    }

    /// <inheritdoc />
    public async Task<IEnumerable<RemoteImageInfo>> GetImages(BaseItem item, CancellationToken cancellationToken)
    {
        var images = new List<RemoteImageInfo>();
        var museId = item.GetProviderId(Plugin.ProviderKey);

        if (item is Episode ep)
        {
            MuseUnitDto? unit = null;
            var seriesMuseId = ep.Series?.GetProviderId(Plugin.ProviderKey);
            if (!string.IsNullOrWhiteSpace(seriesMuseId))
            {
                var units = await _api.GetUnitsAsync(seriesMuseId, cancellationToken).ConfigureAwait(false);
                if (!string.IsNullOrWhiteSpace(museId))
                {
                    var normId = MuseApiClient.NormalizeMuseId(museId);
                    unit = units.FirstOrDefault(u => string.Equals(u.MuseId, normId, StringComparison.OrdinalIgnoreCase));
                }

                if (unit is null && ep.ParentIndexNumber.HasValue && ep.IndexNumber.HasValue)
                {
                    unit = units.FirstOrDefault(u =>
                        string.Equals(u.Kind, "episode", StringComparison.OrdinalIgnoreCase)
                        && u.Numbering?.Aired?.Season == ep.ParentIndexNumber.Value
                        && u.Numbering?.Aired?.Episode == ep.IndexNumber.Value);
                }
            }

            if (unit is null && !string.IsNullOrWhiteSpace(museId))
            {
                unit = await _api.GetUnitAsync(museId, cancellationToken).ConfigureAwait(false);
            }

            var still = ResolveImageUrl(unit?.Canonical?.StillPath, "original");
            if (still is not null)
            {
                images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Primary, Url = still });
            }

            return images;
        }

        if (item is Season season)
        {
            MuseUnitDto? unit = null;
            var seriesMuseId = season.Series?.GetProviderId(Plugin.ProviderKey);
            if (!string.IsNullOrWhiteSpace(seriesMuseId))
            {
                var units = await _api.GetUnitsAsync(seriesMuseId, cancellationToken).ConfigureAwait(false);
                if (!string.IsNullOrWhiteSpace(museId))
                {
                    var normId = MuseApiClient.NormalizeMuseId(museId);
                    unit = units.FirstOrDefault(u => string.Equals(u.MuseId, normId, StringComparison.OrdinalIgnoreCase));
                }

                if (unit is null && season.IndexNumber.HasValue)
                {
                    unit = units.FirstOrDefault(u =>
                        string.Equals(u.Kind, "season", StringComparison.OrdinalIgnoreCase)
                        && u.Numbering?.Aired?.Season == season.IndexNumber.Value);
                }
            }

            if (unit is null && !string.IsNullOrWhiteSpace(museId))
            {
                unit = await _api.GetUnitAsync(museId, cancellationToken).ConfigureAwait(false);
            }

            var seasonPoster = ResolveImageUrl(unit?.Canonical?.PosterPath ?? unit?.Canonical?.Poster, "original");
            if (seasonPoster is not null)
            {
                images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Primary, Url = seasonPoster });
            }

            return images;
        }

        if (string.IsNullOrWhiteSpace(museId)) return images;

        var entity = await _api.GetEntityAsync(museId, cancellationToken).ConfigureAwait(false);
        if (entity is null) return images;

        var poster = ResolveImageUrl(entity.Canonical.PosterPath ?? entity.Canonical.CoverUrl, "original");
        if (poster is not null) images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Primary, Url = poster });

        if (item is not MusicAlbum)
        {
            var backdrop = ResolveImageUrl(entity.Canonical.BackdropPath, "original");
            if (backdrop is not null) images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Backdrop, Url = backdrop });

            var logo = ResolveImageUrl(entity.Canonical.ClearLogo, "original");
            if (logo is not null) images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Logo, Url = logo });
        }

        return images;
    }

    /// <inheritdoc />
    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken) =>
        _api.GetImageResponseAsync(url, cancellationToken);
}
