using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.Muse.Configuration;

/// <summary>
/// Configuration for the MuseID Metadata Provider plugin.
/// </summary>
public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>
    /// Gets or sets the Muse Aggregator base URL (defaults to the public Muse 360 catalog).
    /// </summary>
    public string AggregatorUrl { get; set; } = "https://api.ajtaylor.net";

    /// <summary>
    /// Gets or sets an optional Muse Aggregator bearer token for higher limits.
    /// </summary>
    public string AccessToken { get; set; } = string.Empty;
}
