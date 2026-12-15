using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.Muse.Providers;

/// <summary>
/// Provides posters, backdrops, and ClearLogos directly from the canonical MuseID catalog.
/// </summary>
public sealed class MuseImageProvider : IRemoteImageProvider, IHasOrder
{
    private readonly MuseApiClient _api;
    private readonly IHttpClientFactory _httpClientFactory;

    public MuseImageProvider(IHttpClientFactory httpClientFactory)
    {
        _httpClientFactory = httpClientFactory;
        _api = new MuseApiClient(httpClientFactory);
    }

    public string Name => "Muse 360 (MuseID)";
    public int Order => 0;

    public bool Supports(BaseItem item) => item is Movie or Series or Episode;

    public IEnumerable<ImageType> GetSupportedImages(BaseItem item) =>
        item is Episode
            ? new[] { ImageType.Primary }
            : new[] { ImageType.Primary, ImageType.Backdrop, ImageType.Logo };

    public static string? ResolveImageUrl(string? raw, string tmdbSize = "original")
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return raw;
        }
        return raw.StartsWith('/') ? $"https://image.tmdb.org/t/p/{tmdbSize}{raw}" : null;
    }

    public async Task<IEnumerable<RemoteImageInfo>> GetImages(BaseItem item, CancellationToken cancellationToken)
    {
        var images = new List<RemoteImageInfo>();
        var museId = item.GetProviderId(Plugin.ProviderKey);
        if (string.IsNullOrWhiteSpace(museId)) return images;

        if (item is Episode)
        {
            var unit = await _api.GetUnitAsync(museId, cancellationToken).ConfigureAwait(false);
            var still = ResolveImageUrl(unit?.Canonical?.StillPath, "original");
            if (still is not null) images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Primary, Url = still });
            return images;
        }

        var entity = await _api.GetEntityAsync(museId, cancellationToken).ConfigureAwait(false);
        if (entity is null) return images;

        var poster = ResolveImageUrl(entity.Canonical.PosterPath, "original");
        if (poster is not null) images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Primary, Url = poster });

        var backdrop = ResolveImageUrl(entity.Canonical.BackdropPath, "original");
        if (backdrop is not null) images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Backdrop, Url = backdrop });

        var logo = ResolveImageUrl(entity.Canonical.ClearLogo, "original");
        if (logo is not null) images.Add(new RemoteImageInfo { ProviderName = Name, Type = ImageType.Logo, Url = logo });

        return images;
    }

    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken) =>
        _httpClientFactory.CreateClient("MuseIdProvider").GetAsync(new Uri(url), cancellationToken);
}
