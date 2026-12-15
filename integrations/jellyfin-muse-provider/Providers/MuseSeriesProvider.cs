using System.Globalization;
using System.Text.RegularExpressions;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.Muse.Providers;

/// <summary>
/// Jellyfin remote metadata provider for TV Series backed by the canonical MuseID catalog.
/// </summary>
public sealed class MuseSeriesProvider : IRemoteMetadataProvider<Series, SeriesInfo>, IHasOrder
{
    private static readonly Regex MuseTagRegex = new(@"(?:muse(?:id)?[-_:=])(ms_s_[0-9A-HJKMNP-TV-Z]{26})", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private readonly MuseApiClient _api;

    /// <summary>
    /// Initializes a new instance of the <see cref="MuseSeriesProvider"/> class.
    /// </summary>
    public MuseSeriesProvider(MuseApiClient api)
    {
        _api = api;
    }

    /// <inheritdoc />
    public string Name => "Muse 360 (MuseID)";

    /// <inheritdoc />
    public int Order => 0;

    /// <inheritdoc />
    public async Task<MetadataResult<Series>> GetMetadata(SeriesInfo info, CancellationToken cancellationToken)
    {
        var result = new MetadataResult<Series>();
        MuseEntityDto? entity = null;

        var museId = info.GetProviderId(Plugin.ProviderKey);
        if (string.IsNullOrWhiteSpace(museId) && !string.IsNullOrWhiteSpace(info.Path))
        {
            var match = MuseTagRegex.Match(info.Path);
            if (match.Success) museId = MuseApiClient.NormalizeMuseId(match.Groups[1].Value);
        }

        if (!string.IsNullOrWhiteSpace(museId))
        {
            entity = await _api.GetEntityAsync(museId, cancellationToken).ConfigureAwait(false);
        }

        if (entity is null && info.TryGetProviderId(MetadataProvider.Tvdb, out var tvdbId) && !string.IsNullOrWhiteSpace(tvdbId))
        {
            entity = await _api.ResolveAsync("tvdb", "series", tvdbId, "series", cancellationToken).ConfigureAwait(false);
        }

        if (entity is null && info.TryGetProviderId(MetadataProvider.Tmdb, out var tmdbId) && !string.IsNullOrWhiteSpace(tmdbId))
        {
            entity = await _api.ResolveAsync("tmdb", "tv", tmdbId, "series", cancellationToken).ConfigureAwait(false);
        }

        if (entity is null && info.TryGetProviderId(MetadataProvider.Imdb, out var imdbId) && !string.IsNullOrWhiteSpace(imdbId))
        {
            entity = await _api.ResolveAsync("imdb", "series", imdbId, "series", cancellationToken).ConfigureAwait(false);
        }

        if (entity is null && !string.IsNullOrWhiteSpace(info.Name))
        {
            var hits = await _api.SearchAsync(info.Name, "series", info.Year, cancellationToken).ConfigureAwait(false);
            entity = hits.FirstOrDefault();
        }

        if (entity is null) return result;

        var c = entity.Canonical;
        var series = new Series
        {
            Name = c.Title ?? entity.Title,
            OriginalTitle = c.OriginalTitle,
            Overview = c.Overview,
            ProductionYear = c.Year ?? entity.Year,
            OfficialRating = c.Certification,
            CommunityRating = c.VoteAverage,
            RunTimeTicks = c.Runtime is > 0 ? TimeSpan.FromMinutes(c.Runtime.Value).Ticks : null,
            Genres = c.Genres?.ToArray() ?? Array.Empty<string>(),
        };
        if (DateTime.TryParse(
            c.FirstAirDate,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
            out var rel))
        {
            series.PremiereDate = rel;
        }

        series.SetProviderId(Plugin.ProviderKey, entity.MuseId);
        if (c.Ids?.Tvdb is int tvdbNum) series.SetProviderId(MetadataProvider.Tvdb, tvdbNum.ToString(CultureInfo.InvariantCulture));
        if (c.Ids?.Tmdb is int tmdbNum) series.SetProviderId(MetadataProvider.Tmdb, tmdbNum.ToString(CultureInfo.InvariantCulture));
        if (!string.IsNullOrWhiteSpace(c.Ids?.Imdb)) series.SetProviderId(MetadataProvider.Imdb, c.Ids.Imdb);

        result.Item = series;
        result.HasMetadata = true;
        return result;
    }

    /// <inheritdoc />
    public async Task<IEnumerable<RemoteSearchResult>> GetSearchResults(SeriesInfo searchInfo, CancellationToken cancellationToken)
    {
        var list = new List<RemoteSearchResult>();
        MuseEntityDto? direct = null;

        if (searchInfo.TryGetProviderId(Plugin.ProviderKey, out var museId) && !string.IsNullOrWhiteSpace(museId))
        {
            direct = await _api.GetEntityAsync(museId, cancellationToken).ConfigureAwait(false);
        }

        if (direct is null && searchInfo.TryGetProviderId(MetadataProvider.Tvdb, out var tvdbId) && !string.IsNullOrWhiteSpace(tvdbId))
        {
            direct = await _api.ResolveAsync("tvdb", "series", tvdbId, "series", cancellationToken).ConfigureAwait(false);
        }

        if (direct is null && searchInfo.TryGetProviderId(MetadataProvider.Tmdb, out var tmdbId) && !string.IsNullOrWhiteSpace(tmdbId))
        {
            direct = await _api.ResolveAsync("tmdb", "tv", tmdbId, "series", cancellationToken).ConfigureAwait(false);
        }

        if (direct is null && searchInfo.TryGetProviderId(MetadataProvider.Imdb, out var imdbId) && !string.IsNullOrWhiteSpace(imdbId))
        {
            direct = await _api.ResolveAsync("imdb", "series", imdbId, "series", cancellationToken).ConfigureAwait(false);
        }

        if (direct is not null)
        {
            list.Add(ToSearchResult(direct));
            return list;
        }

        if (string.IsNullOrWhiteSpace(searchInfo.Name)) return list;
        var hits = await _api.SearchAsync(searchInfo.Name, "series", searchInfo.Year, cancellationToken).ConfigureAwait(false);
        foreach (var h in hits)
        {
            list.Add(ToSearchResult(h));
        }

        return list;
    }

    private RemoteSearchResult ToSearchResult(MuseEntityDto h)
    {
        var r = new RemoteSearchResult
        {
            Name = h.Canonical.Title ?? h.Title,
            ProductionYear = h.Canonical.Year ?? h.Year,
            Overview = h.Canonical.Overview,
            SearchProviderName = Name,
            ImageUrl = MuseImageProvider.ResolveImageUrl(h.Canonical.PosterPath, "w500"),
        };
        r.SetProviderId(Plugin.ProviderKey, h.MuseId);
        if (h.Canonical.Ids?.Tvdb is int tvdbNum) r.SetProviderId(MetadataProvider.Tvdb, tvdbNum.ToString(CultureInfo.InvariantCulture));
        if (h.Canonical.Ids?.Tmdb is int tmdbNum) r.SetProviderId(MetadataProvider.Tmdb, tmdbNum.ToString(CultureInfo.InvariantCulture));
        if (!string.IsNullOrWhiteSpace(h.Canonical.Ids?.Imdb)) r.SetProviderId(MetadataProvider.Imdb, h.Canonical.Ids.Imdb);
        return r;
    }

    /// <inheritdoc />
    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken) =>
        _api.GetImageResponseAsync(url, cancellationToken);
}
