using Jellyfin.Plugin.Muse.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.Muse;

/// <summary>
/// Jellyfin plugin providing canonical MuseID metadata, cross-provider IDs, and artwork.
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    /// <summary>
    /// Canonical provider key registered in Jellyfin's ProviderIds map.
    /// </summary>
    public const string ProviderKey = "Muse";

    /// <summary>
    /// Initializes a new instance of the <see cref="Plugin"/> class.
    /// </summary>
    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
    }

    /// <summary>
    /// Gets the current plugin instance.
    /// </summary>
    public static Plugin? Instance { get; private set; }

    /// <inheritdoc />
    public override string Name => "Muse 360 (MuseID)";

    /// <inheritdoc />
    public override Guid Id => Guid.Parse("7e5a4d2c-8c1b-4c6e-9f3a-2b5c8d7e1a09");

    /// <inheritdoc />
    public override string Description =>
        "Matches movies, TV shows, seasons, episodes, music artists, and albums directly against the canonical MuseID catalog while keeping TMDB, TVDB, IMDb, and MusicBrainz IDs in sync.";

    /// <inheritdoc />
    public IEnumerable<PluginPageInfo> GetPages() =>
    [
        new PluginPageInfo
        {
            Name = Name,
            EmbeddedResourcePath = $"{GetType().Namespace}.Configuration.configPage.html",
        },
    ];
}
