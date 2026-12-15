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

    /// <summary>
    /// Initializes a new instance of the <see cref="MuseEpisodeProvider"/> class.
    /// </summary>
    public MuseEpisodeProvider(MuseApiClient api)
    {
        _api = api;
    }

    /// <inheritdoc />
    public string Name => "Muse 360 (MuseID)";

    /// <inheritdoc />
    public int Order => 0;

    internal static async Task<string?> ResolveSeriesMuseIdAsync(
        MuseApiClient api,
        Dictionary<string, string>? seriesProviderIds,
        CancellationToken ct)
    {
        if (seriesProviderIds is null || seriesProviderIds.Count == 0) return null;

        if (seriesProviderIds.TryGetValue(Plugin.ProviderKey, out var museId) && !string.IsNullOrWhiteSpace(museId))
        {
            return MuseApiClient.NormalizeMuseId(museId);
        }

        MuseEntityDto? entity = null;
        if (seriesProviderIds.TryGetValue(MetadataProvider.Tvdb.ToString(), out var tvdbId) && !string.IsNullOrWhiteSpace(tvdbId))
        {
            entity = await api.ResolveAsync("tvdb", "series", tvdbId, "series", ct).ConfigureAwait(false);
        }

        if (entity is null && seriesProviderIds.TryGetValue(MetadataProvider.Tmdb.ToString(), out var tmdbId) && !string.IsNullOrWhiteSpace(tmdbId))
        {
            entity = await api.ResolveAsync("tmdb", "tv", tmdbId, "series", ct).ConfigureAwait(false);
        }

        if (entity is null && seriesProviderIds.TryGetValue(MetadataProvider.Imdb.ToString(), out var imdbId) && !string.IsNullOrWhiteSpace(imdbId))
        {
            entity = await api.ResolveAsync("imdb", "series", imdbId, "series", ct).ConfigureAwait(false);
        }

        return string.IsNullOrWhiteSpace(entity?.MuseId) ? null : MuseApiClient.NormalizeMuseId(entity.MuseId);
    }

    /// <inheritdoc />
    public async Task<MetadataResult<Episode>> GetMetadata(EpisodeInfo info, CancellationToken cancellationToken)
    {
        var result = new MetadataResult<Episode>();
        if (!info.ParentIndexNumber.HasValue || !info.IndexNumber.HasValue)
        {
            return result;
        }

        var seriesMuseId = await ResolveSeriesMuseIdAsync(_api, info.SeriesProviderIds, cancellationToken).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(seriesMuseId))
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
        if (DateTime.TryParse(
            match.AirDate,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
            out var air))
        {
            ep.PremiereDate = air;
            ep.ProductionYear = air.Year;
        }

        ep.SetProviderId(Plugin.ProviderKey, match.MuseId);
        if (match.Canonical?.Ids?.Tvdb is int tvdbId)
        {
            ep.SetProviderId(MetadataProvider.Tvdb, tvdbId.ToString(CultureInfo.InvariantCulture));
        }

        if (match.Canonical?.Ids?.Tmdb is int tmdbId)
        {
            ep.SetProviderId(MetadataProvider.Tmdb, tmdbId.ToString(CultureInfo.InvariantCulture));
        }

        result.Item = ep;
        result.HasMetadata = true;
        return result;
    }

    /// <inheritdoc />
    public Task<IEnumerable<RemoteSearchResult>> GetSearchResults(EpisodeInfo searchInfo, CancellationToken cancellationToken) =>
        Task.FromResult<IEnumerable<RemoteSearchResult>>(Array.Empty<RemoteSearchResult>());

    /// <inheritdoc />
    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken) =>
        _api.GetImageResponseAsync(url, cancellationToken);
}
