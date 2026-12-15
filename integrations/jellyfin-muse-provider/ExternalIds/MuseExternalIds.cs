using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.Muse.ExternalIds;

/// <summary>
/// Registers MuseID as a first-class external identifier across Movies, Series, Seasons, Episodes, Artists, and Albums.
/// </summary>
public class MuseEntityExternalId : IExternalId
{
    /// <inheritdoc />
    public string ProviderName => "MuseID";

    /// <inheritdoc />
    public string Key => Plugin.ProviderKey;

    /// <inheritdoc />
    public ExternalIdMediaType? Type => null;

    /// <inheritdoc />
    public string? UrlFormatString => null;

    /// <inheritdoc />
    public bool Supports(IHasProviderIds item) =>
        item is Movie or Series or Season or Episode or MusicArtist or MusicAlbum;
}
