using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Plugin.Muse.ExternalIds;

/// <summary>
/// Exposes canonical MuseID external links in Jellyfin 10.10 / 10.11+ item details.
/// </summary>
public sealed class MuseExternalUrlProvider : IExternalUrlProvider
{
    /// <inheritdoc />
    public string Name => "Muse 360 (MuseID)";

    /// <inheritdoc />
    public IEnumerable<string> GetExternalUrls(BaseItem item)
    {
        if (item is not (Movie or Series or Season or Episode or MusicArtist or MusicAlbum))
        {
            yield break;
        }

        if (item.TryGetProviderId(Plugin.ProviderKey, out var museId) && !string.IsNullOrWhiteSpace(museId))
        {
            var baseUri = MuseApiClient.ResolveAggregatorBaseUri();
            var normalized = MuseApiClient.NormalizeMuseId(museId);
            yield return new Uri(baseUri, $"v1/muse/{Uri.EscapeDataString(normalized)}").ToString();
        }
    }
}
