using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.Muse;

/// <summary>
/// Thread-safe singleton HTTP client for the MuseID Aggregator API (`/v1/muse/*`).
/// </summary>
public sealed class MuseApiClient
{
    /// <summary>
    /// Named HTTP client key registered via <see cref="PluginServiceRegistrator"/>.
    /// </summary>
    public const string HttpClientName = "MuseIdProvider";

    private const string DefaultAggregatorUrl = "https://api.ajtaylor.net";
    private static readonly TimeSpan UnitsCacheTtl = TimeSpan.FromMinutes(10);

    private sealed record UnitsCacheEntry(
        DateTimeOffset ExpiresAt,
        Lazy<Task<IReadOnlyList<MuseUnitDto>>> Loader);

    private readonly ConcurrentDictionary<string, UnitsCacheEntry> _unitsCache = new(StringComparer.Ordinal);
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

    /// <summary>
    /// Resolves and validates the configured aggregator base URI, falling back to the default catalog URL if invalid.
    /// </summary>
    public static Uri ResolveAggregatorBaseUri()
    {
        var rawUrl = Plugin.Instance?.Configuration?.AggregatorUrl;
        var candidate = string.IsNullOrWhiteSpace(rawUrl) ? DefaultAggregatorUrl : rawUrl.Trim();
        if (!candidate.EndsWith('/')) candidate += "/";
        if (Uri.TryCreate(candidate, UriKind.Absolute, out var uri)
            && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp))
        {
            return uri;
        }

        return new Uri(DefaultAggregatorUrl + "/");
    }

    /// <summary>
    /// Creates an <see cref="HttpClient"/> pointed at the configured Muse Aggregator with optional Bearer authentication.
    /// </summary>
    public HttpClient CreateClient()
    {
        var cfg = Plugin.Instance?.Configuration;
        var client = _httpClientFactory.CreateClient(HttpClientName);
        client.BaseAddress = ResolveAggregatorBaseUri();
        if (!string.IsNullOrWhiteSpace(cfg?.AccessToken))
        {
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", cfg.AccessToken.Trim());
        }

        return client;
    }

    /// <summary>
    /// Downloads an image URL, preserving Bearer authentication only when targeting the configured Muse Aggregator origin.
    /// </summary>
    public async Task<HttpResponseMessage> GetImageResponseAsync(string url, CancellationToken ct)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var targetUri)
            || (targetUri.Scheme != Uri.UriSchemeHttps && targetUri.Scheme != Uri.UriSchemeHttp))
        {
            throw new ArgumentException("Invalid image URL.", nameof(url));
        }

        var client = _httpClientFactory.CreateClient(HttpClientName);
        using var req = new HttpRequestMessage(HttpMethod.Get, targetUri);
        var baseUri = ResolveAggregatorBaseUri();
        var token = Plugin.Instance?.Configuration?.AccessToken;
        if (!string.IsNullOrWhiteSpace(token)
            && string.Equals(targetUri.Scheme, baseUri.Scheme, StringComparison.OrdinalIgnoreCase)
            && string.Equals(targetUri.Host, baseUri.Host, StringComparison.OrdinalIgnoreCase)
            && targetUri.Port == baseUri.Port)
        {
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token.Trim());
        }

        return await client.SendAsync(req, ct).ConfigureAwait(false);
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
    /// Resolves an external provider ID (TMDB, TVDB, IMDb, MusicBrainz, or MuseID) into a canonical MuseID entity.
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
    /// Fetches canonical season &amp; episode units for a series MuseID using single-flight deduplication and TTL caching
    /// (with automatic fault/empty eviction so failed requests are never cached permanently).
    /// </summary>
    public async Task<IReadOnlyList<MuseUnitDto>> GetUnitsAsync(string seriesMuseId, CancellationToken ct)
    {
        var id = NormalizeMuseId(seriesMuseId);
        var now = DateTimeOffset.UtcNow;

        if (_unitsCache.TryGetValue(id, out var existing))
        {
            var staleOrFailed = existing.ExpiresAt <= now
                || (existing.Loader.IsValueCreated && (existing.Loader.Value.IsFaulted || existing.Loader.Value.IsCanceled));
            if (staleOrFailed)
            {
                _unitsCache.TryRemove(new KeyValuePair<string, UnitsCacheEntry>(id, existing));
            }
        }

        if (_unitsCache.Count > 500)
        {
            foreach (var kv in _unitsCache)
            {
                if (kv.Value.ExpiresAt <= now)
                {
                    _unitsCache.TryRemove(kv);
                }
            }
        }

        UnitsCacheEntry? createdEntry = null;
        var entry = _unitsCache.GetOrAdd(id, key =>
        {
            createdEntry = new UnitsCacheEntry(
                now + UnitsCacheTtl,
                new Lazy<Task<IReadOnlyList<MuseUnitDto>>>(() => FetchUnitsCoreAsync(key), LazyThreadSafetyMode.ExecutionAndPublication));
            return createdEntry;
        });

        try
        {
            var units = await entry.Loader.Value.WaitAsync(ct).ConfigureAwait(false);
            if (units.Count == 0)
            {
                _unitsCache.TryRemove(new KeyValuePair<string, UnitsCacheEntry>(id, entry));
            }

            return units;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Caller canceled; do not evict a healthy shared in-flight request unless it actually faulted.
            throw;
        }
        catch
        {
            _unitsCache.TryRemove(new KeyValuePair<string, UnitsCacheEntry>(id, entry));
            return Array.Empty<MuseUnitDto>();
        }
    }

    private async Task<IReadOnlyList<MuseUnitDto>> FetchUnitsCoreAsync(string normalizedSeriesMuseId)
    {
        using var client = CreateClient();
        using var res = await client.GetAsync($"v1/muse/{Uri.EscapeDataString(normalizedSeriesMuseId)}/units?hydrate=1").ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) return Array.Empty<MuseUnitDto>();
        var parsed = await res.Content.ReadFromJsonAsync<MuseUnitsResponseDto>().ConfigureAwait(false);
        return parsed?.Units ?? Array.Empty<MuseUnitDto>();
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

    [JsonPropertyName("status")]
    public string? Status { get; set; }

    [JsonPropertyName("network")]
    public string? Network { get; set; }

    [JsonPropertyName("certification")]
    public string? Certification { get; set; }

    [JsonPropertyName("posterPath")]
    public string? PosterPath { get; set; }

    [JsonPropertyName("coverUrl")]
    public string? CoverUrl { get; set; }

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

    [JsonPropertyName("musicbrainz")]
    public string? MusicBrainz { get; set; }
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

    [JsonPropertyName("posterPath")]
    public string? PosterPath { get; set; }

    [JsonPropertyName("poster")]
    public string? Poster { get; set; }

    [JsonPropertyName("ids")]
    public MuseUnitIdsDto? Ids { get; set; }
}

public sealed class MuseUnitIdsDto
{
    [JsonPropertyName("muse")]
    public string? Muse { get; set; }

    [JsonPropertyName("tvdb")]
    public int? Tvdb { get; set; }

    [JsonPropertyName("tmdb")]
    public int? Tmdb { get; set; }

    [JsonPropertyName("imdb")]
    public string? Imdb { get; set; }
}
