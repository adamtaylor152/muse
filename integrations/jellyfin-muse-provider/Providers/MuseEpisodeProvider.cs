using System.Globalization;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.Muse.Providers;

/// <summary>
/// Jellyfin remote metadata provider for TV Episodes backed by canonical MuseID episode units.
/// </summary>
public sealed class MuseEpisodeProvider : IRemoteMetadataProvider<Episode, EpisodeInfo>, IHasOrder
{
    private readonly MuseApiClient _api;
    private readonly IHttpClientFactory _httpClientFactory;

    public MuseEpisodeProvider(IHttpClientFactory httpClientFactory)
    {
        _httpClientFactory = httpClientFactory;
        _api = new MuseApiClient(httpClientFactory);
    }

    public string Name => "Muse 360 (MuseID)";
    public int Order => 0;

    public async Task<MetadataResult<Episode>> GetMetadata(EpisodeInfo info, CancellationToken cancellationToken)
    {
        var result = new MetadataResult<Episode>();
        if (!info.SeriesProviderIds.TryGetValue(Plugin.ProviderKey, out var seriesMuseId) || string.IsNullOrWhiteSpace(seriesMuseId))
        {
            return result;
        }
        if (!info.ParentIndexNumber.HasValue || !info.IndexNumber.HasValue)
        {
            return result;
        }

        var units = await _api.GetUnitsAsync(seriesMuseId, cancellationToken).ConfigureAwait(false);
        var match = units.FirstOrDefault(u =>
            string.Equals(u.Kind, "episode", StringComparison.OrdinalIgnoreCase)
            && u.Numbering?.Aired?.Season == info.ParentIndexNumber.Value
            && u.Numbering?.Aired?.Episode == info.IndexNumber.Value);

        if (match is null) return result;

        var ep = new Episode
        {
            Name = match.Title ?? $"Episode {info.IndexNumber.Value}",
            Overview = match.Canonical?.Overview,
            ParentIndexNumber = info.ParentIndexNumber,
            IndexNumber = info.IndexNumber,
            RunTimeTicks = match.Canonical?.Runtime is > 0 ? TimeSpan.FromMinutes(match.Canonical.Runtime.Value).Ticks : null,
        };
        if (DateTime.TryParse(match.AirDate, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var air))
        {
            ep.PremiereDate = air;
        }
        ep.SetProviderId(Plugin.ProviderKey, match.MuseId);

        result.Item = ep;
        result.HasMetadata = true;
        return result;
    }

    public Task<IEnumerable<RemoteSearchResult>> GetSearchResults(EpisodeInfo searchInfo, CancellationToken cancellationToken) =>
        Task.FromResult<IEnumerable<RemoteSearchResult>>(Array.Empty<RemoteSearchResult>());

    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken) =>
        _httpClientFactory.CreateClient("MuseIdProvider").GetAsync(new Uri(url), cancellationToken);
}
