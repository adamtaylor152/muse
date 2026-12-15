using System.Globalization;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.Muse.Providers;

/// <summary>
/// Jellyfin remote metadata provider for TV Seasons backed by canonical MuseID season units.
/// </summary>
public sealed class MuseSeasonProvider : IRemoteMetadataProvider<Season, SeasonInfo>, IHasOrder
{
    private readonly MuseApiClient _api;

    /// <summary>
    /// Initializes a new instance of the <see cref="MuseSeasonProvider"/> class.
    /// </summary>
    public MuseSeasonProvider(MuseApiClient api)
    {
        _api = api;
    }

    /// <inheritdoc />
    public string Name => "Muse 360 (MuseID)";

    /// <inheritdoc />
    public int Order => 0;

    /// <inheritdoc />
    public async Task<MetadataResult<Season>> GetMetadata(SeasonInfo info, CancellationToken cancellationToken)
    {
        var result = new MetadataResult<Season>();
        if (!info.IndexNumber.HasValue) return result;

        var seriesMuseId = await MuseEpisodeProvider.ResolveSeriesMuseIdAsync(_api, info.SeriesProviderIds, cancellationToken).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(seriesMuseId)) return result;

        var units = await _api.GetUnitsAsync(seriesMuseId, cancellationToken).ConfigureAwait(false);
        var match = units.FirstOrDefault(u =>
            string.Equals(u.Kind, "season", StringComparison.OrdinalIgnoreCase)
            && u.Numbering?.Aired?.Season == info.IndexNumber.Value);

        if (match is null) return result;

        var season = new Season
        {
            Name = string.IsNullOrWhiteSpace(match.Title)
                ? (info.IndexNumber.Value == 0 ? "Specials" : $"Season {info.IndexNumber.Value}")
                : match.Title,
            Overview = match.Canonical?.Overview,
            IndexNumber = info.IndexNumber,
        };

        if (DateTime.TryParse(
            match.AirDate,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
            out var air))
        {
            season.PremiereDate = air;
            season.ProductionYear = air.Year;
        }

        season.SetProviderId(Plugin.ProviderKey, match.MuseId);
        result.Item = season;
        result.HasMetadata = true;
        return result;
    }

    /// <inheritdoc />
    public Task<IEnumerable<RemoteSearchResult>> GetSearchResults(SeasonInfo searchInfo, CancellationToken cancellationToken) =>
        Task.FromResult<IEnumerable<RemoteSearchResult>>(Array.Empty<RemoteSearchResult>());

    /// <inheritdoc />
    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken) =>
        _api.GetImageResponseAsync(url, cancellationToken);
}
