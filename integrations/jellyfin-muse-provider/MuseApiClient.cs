using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.Muse;

/// <summary>
/// Lightweight HTTP client for the MuseID Aggregator API (`/v1/muse/*`).
/// </summary>
public sealed class MuseApiClient
{
    private const string DefaultAggregatorUrl = "https://api.ajtaylor.net";
    private static readonly TimeSpan UnitsCacheTtl = TimeSpan.FromMinutes(10);
    private static readonly ConcurrentDictionary<string, (DateTimeOffset ExpiresAt, IReadOnlyList<MuseUnitDto> Units)> UnitsCache = new();
    private readonly IHttpClientFactory _httpClientFactory;

    /// <summary>
    /// Initializes a new instance of the <see cref="MuseApiClient"/> class.
    /// </summary>
    public MuseApiClient(IHttpClientFactory httpClientFactory)
    {
        _httpClientFactory = httpClientFactory;
    }

    /// <summary>
    /// Normalizes a MuseID to canonical casing (lowercase prefix + uppercase 26-char Crockford Base32 suffix).
    /// </summary>
    public static string NormalizeMuseId(string raw)
    {
        var trimmed = raw.Trim();
        var idx = trimmed.LastIndexOf('_');
        if (idx <= 0 || idx >= trimmed.Length - 1) return trimmed;
        return trimmed[..(idx + 1)].ToLowerInvariant() + trimmed[(idx + 1)..].ToUpperInvariant();
    }

    private HttpClient CreateClient()
    {
        var cfg = Plugin.Instance?.Configuration;
        var rawUrl = cfg?.AggregatorUrl;
        var baseUrl = (string.IsNullOrWhiteSpace(rawUrl) ? DefaultAggregatorUrl : rawUrl.Trim()).TrimEnd('/');
        var client = _httpClientFactory.CreateClient("MuseIdProvider");
        client.BaseAddress = new Uri(baseUrl + "/");
        if (!string.IsNullOrWhiteSpace(cfg?.AccessToken))
        {
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", cfg.AccessToken.Trim());
        }
        return client;
    }

    /// <summary>
    /// Fetches a canonical MuseID entity by ID.
    /// </summary>
    public async Task<MuseEntityDto?> GetEntityAsync(string museId, CancellationToken ct)
    {
        var id = NormalizeMuseId(museId);
        using var client = CreateClient();
        using var res = await client.GetAsync($"v1/muse/{Uri.EscapeDataString(id)}", ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) return null;
        return await res.Content.ReadFromJsonAsync<MuseEntityDto>(cancellationToken: ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Fetches a canonical MuseID unit (season/episode/track) by unit MuseID.
    /// </summary>
    public async Task<MuseUnitDto?> GetUnitAsync(string unitMuseId, CancellationToken ct)
    {
        var id = NormalizeMuseId(unitMuseId);
        using var client = CreateClient();
        using var res = await client.GetAsync($"v1/muse/{Uri.EscapeDataString(id)}", ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) return null;
        return await res.Content.ReadFromJsonAsync<MuseUnitDto>(cancellationToken: ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Resolves an external provider ID (TMDB, TVDB, IMDb, or MuseID) into a canonical MuseID entity.
    /// </summary>
    public async Task<MuseEntityDto?> ResolveAsync(string provider, string ns, string value, string kind, CancellationToken ct)
    {
        using var client = CreateClient();
        var body = new
        {
            items = new[] { new { provider, @namespace = ns, value, kind } },
            cacheOnly = false,
        };
        using var res = await client.PostAsJsonAsync("v1/muse/resolve", body, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) return null;
        var parsed = await res.Content.ReadFromJsonAsync<MuseResolveResponseDto>(cancellationToken: ct).ConfigureAwait(false);
        return parsed?.Items?.Values.FirstOrDefault(v => v is not null);
    }

    /// <summary>
    /// Searches the canonical MuseID catalog by title and optional year.
    /// </summary>
    public async Task<IReadOnlyList<MuseEntityDto>> SearchAsync(string query, string kind, int? year, CancellationToken ct)
    {
        using var client = CreateClient();
        var qs = $"v1/muse/search?q={Uri.EscapeDataString(query)}&kind={Uri.EscapeDataString(kind)}&limit=10";
        if (year.HasValue) qs += $"&year={year.Value}";
        using var res = await client.GetAsync(qs, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) return Array.Empty<MuseEntityDto>();
        var parsed = await res.Content.ReadFromJsonAsync<MuseSearchResponseDto>(cancellationToken: ct).ConfigureAwait(false);
        return parsed?.Items ?? Array.Empty<MuseEntityDto>();
    }

    /// <summary>
    /// Fetches canonical season &amp; episode units for a series MuseID (cached in-memory for 10 minutes to avoid N+1 per-episode calls).
    /// </summary>
    public async Task<IReadOnlyList<MuseUnitDto>> GetUnitsAsync(string seriesMuseId, CancellationToken ct)
    {
        var id = NormalizeMuseId(seriesMuseId);
        var now = DateTimeOffset.UtcNow;
        if (UnitsCache.TryGetValue(id, out var cached) && cached.ExpiresAt > now)
        {
            return cached.Units;
        }
        using var client = CreateClient();
        using var res = await client.GetAsync($"v1/muse/{Uri.EscapeDataString(id)}/units?hydrate=1", ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) return Array.Empty<MuseUnitDto>();
        var parsed = await res.Content.ReadFromJsonAsync<MuseUnitsResponseDto>(cancellationToken: ct).ConfigureAwait(false);
        IReadOnlyList<MuseUnitDto> units = parsed?.Units ?? Array.Empty<MuseUnitDto>();
        if (units.Count > 0)
        {
            if (UnitsCache.Count > 500) UnitsCache.Clear();
            UnitsCache[id] = (now + UnitsCacheTtl, units);
        }
        return units;
    }
}

public sealed class MuseResolveResponseDto
{
    [JsonPropertyName("items")]
    public Dictionary<string, MuseEntityDto?>? Items { get; set; }
}

public sealed class MuseSearchResponseDto
{
    [JsonPropertyName("items")]
    public List<MuseEntityDto>? Items { get; set; }
}

public sealed class MuseUnitsResponseDto
{
    [JsonPropertyName("units")]
    public List<MuseUnitDto>? Units { get; set; }
}

public sealed class MuseEntityDto
{
    [JsonPropertyName("museId")]
    public string MuseId { get; set; } = string.Empty;

    [JsonPropertyName("kind")]
    public string Kind { get; set; } = string.Empty;

    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    [JsonPropertyName("year")]
    public int? Year { get; set; }

    [JsonPropertyName("canonical")]
    public MuseCanonicalDto Canonical { get; set; } = new();
}

public sealed class MuseCanonicalDto
{
    [JsonPropertyName("title")]
    public string? Title { get; set; }

    [JsonPropertyName("originalTitle")]
    public string? OriginalTitle { get; set; }

    [JsonPropertyName("year")]
    public int? Year { get; set; }

    [JsonPropertyName("releaseDate")]
    public string? ReleaseDate { get; set; }

    [JsonPropertyName("firstAirDate")]
    public string? FirstAirDate { get; set; }

    [JsonPropertyName("overview")]
    public string? Overview { get; set; }

    [JsonPropertyName("runtime")]
    public int? Runtime { get; set; }

    [JsonPropertyName("certification")]
    public string? Certification { get; set; }

    [JsonPropertyName("posterPath")]
    public string? PosterPath { get; set; }

    [JsonPropertyName("backdropPath")]
    public string? BackdropPath { get; set; }

    [JsonPropertyName("clearLogo")]
    public string? ClearLogo { get; set; }

    [JsonPropertyName("voteAverage")]
    public float? VoteAverage { get; set; }

    [JsonPropertyName("genres")]
    public List<string>? Genres { get; set; }

    [JsonPropertyName("ids")]
    public MuseIdsDto? Ids { get; set; }
}

public sealed class MuseIdsDto
{
    [JsonPropertyName("muse")]
    public string? Muse { get; set; }

    [JsonPropertyName("tmdb")]
    public int? Tmdb { get; set; }

    [JsonPropertyName("tvdb")]
    public int? Tvdb { get; set; }

    [JsonPropertyName("imdb")]
    public string? Imdb { get; set; }
}

public sealed class MuseUnitDto
{
    [JsonPropertyName("museId")]
    public string MuseId { get; set; } = string.Empty;

    [JsonPropertyName("kind")]
    public string Kind { get; set; } = string.Empty;

    [JsonPropertyName("title")]
    public string? Title { get; set; }

    [JsonPropertyName("airDate")]
    public string? AirDate { get; set; }

    [JsonPropertyName("numbering")]
    public MuseUnitNumberingDto? Numbering { get; set; }

    [JsonPropertyName("canonical")]
    public MuseUnitCanonicalDto? Canonical { get; set; }
}

public sealed class MuseUnitNumberingDto
{
    [JsonPropertyName("aired")]
    public MuseSeasonEpisodeDto? Aired { get; set; }
}

public sealed class MuseSeasonEpisodeDto
{
    [JsonPropertyName("season")]
    public int? Season { get; set; }

    [JsonPropertyName("episode")]
    public int? Episode { get; set; }
}

public sealed class MuseUnitCanonicalDto
{
    [JsonPropertyName("overview")]
    public string? Overview { get; set; }

    [JsonPropertyName("runtime")]
    public int? Runtime { get; set; }

    [JsonPropertyName("stillPath")]
    public string? StillPath { get; set; }
}
