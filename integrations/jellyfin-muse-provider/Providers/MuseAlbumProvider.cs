using System.Globalization;
using System.Text.RegularExpressions;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.Muse.Providers;

/// <summary>
/// Jellyfin remote metadata provider for Music Albums backed by the canonical MuseID catalog.
/// </summary>
public sealed class MuseAlbumProvider : IRemoteMetadataProvider<MusicAlbum, AlbumInfo>, IHasOrder
{
    private static readonly Regex MuseTagRegex = new(@"(?:muse(?:id)?[-_:=])(ms_al_[0-9A-HJKMNP-TV-Z]{26})", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private readonly MuseApiClient _api;

    /// <summary>
    /// Initializes a new instance of the <see cref="MuseAlbumProvider"/> class.
    /// </summary>
    public MuseAlbumProvider(MuseApiClient api)
    {
        _api = api;
    }

    /// <inheritdoc />
    public string Name => "Muse 360 (MuseID)";

    /// <inheritdoc />
    public int Order => 0;

    /// <inheritdoc />
    public async Task<MetadataResult<MusicAlbum>> GetMetadata(AlbumInfo info, CancellationToken cancellationToken)
    {
        var result = new MetadataResult<MusicAlbum>();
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

        if (entity is null && info.TryGetProviderId(MetadataProvider.MusicBrainzReleaseGroup, out var rgMbid) && !string.IsNullOrWhiteSpace(rgMbid))
        {
            entity = await _api.ResolveAsync("musicbrainz", "release_group", rgMbid.ToLowerInvariant(), "album", cancellationToken).ConfigureAwait(false);
        }

        if (entity is null && !string.IsNullOrWhiteSpace(info.Name))
        {
            var hits = await _api.SearchAsync(info.Name, "album", info.Year, cancellationToken).ConfigureAwait(false);
            entity = hits.FirstOrDefault();
        }

        if (entity is null) return result;

        var c = entity.Canonical;
        var album = new MusicAlbum
        {
            Name = c.Title ?? entity.Title,
            Overview = c.Overview,
            ProductionYear = c.Year ?? entity.Year,
            Genres = c.Genres?.ToArray() ?? Array.Empty<string>(),
        };
        if (DateTime.TryParse(
            c.ReleaseDate,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
            out var rel))
        {
            album.PremiereDate = rel;
        }

        album.SetProviderId(Plugin.ProviderKey, entity.MuseId);
        if (!string.IsNullOrWhiteSpace(c.Ids?.MusicBrainz))
        {
            album.SetProviderId(MetadataProvider.MusicBrainzReleaseGroup, c.Ids.MusicBrainz.ToLowerInvariant());
        }

        result.Item = album;
        result.HasMetadata = true;
        return result;
    }

    /// <inheritdoc />
    public async Task<IEnumerable<RemoteSearchResult>> GetSearchResults(AlbumInfo searchInfo, CancellationToken cancellationToken)
    {
        var list = new List<RemoteSearchResult>();
        MuseEntityDto? direct = null;

        if (searchInfo.TryGetProviderId(Plugin.ProviderKey, out var museId) && !string.IsNullOrWhiteSpace(museId))
        {
            direct = await _api.GetEntityAsync(museId, cancellationToken).ConfigureAwait(false);
        }

        if (direct is null && searchInfo.TryGetProviderId(MetadataProvider.MusicBrainzReleaseGroup, out var rgMbid) && !string.IsNullOrWhiteSpace(rgMbid))
        {
            direct = await _api.ResolveAsync("musicbrainz", "release_group", rgMbid.ToLowerInvariant(), "album", cancellationToken).ConfigureAwait(false);
        }

        if (direct is not null)
        {
            list.Add(ToSearchResult(direct));
            return list;
        }

        if (string.IsNullOrWhiteSpace(searchInfo.Name)) return list;
        var hits = await _api.SearchAsync(searchInfo.Name, "album", searchInfo.Year, cancellationToken).ConfigureAwait(false);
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
            ImageUrl = MuseImageProvider.ResolveImageUrl(h.Canonical.PosterPath ?? h.Canonical.CoverUrl, "w500"),
        };
        r.SetProviderId(Plugin.ProviderKey, h.MuseId);
        if (!string.IsNullOrWhiteSpace(h.Canonical.Ids?.MusicBrainz))
        {
            r.SetProviderId(MetadataProvider.MusicBrainzReleaseGroup, h.Canonical.Ids.MusicBrainz.ToLowerInvariant());
        }

        return r;
    }

    /// <inheritdoc />
    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken) =>
        _api.GetImageResponseAsync(url, cancellationToken);
}
