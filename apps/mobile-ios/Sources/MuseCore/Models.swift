import Foundation

public enum MuseProtocol {
    public static let version = 1
    public static let urlScheme = "musemusic"
}

public enum MobilePlatform: String, Codable, Sendable, CaseIterable {
    case ios
    case ipados
    case watchos
    case android
    case wearos
}

public enum MobileStreamProfile: String, Codable, Sendable, CaseIterable {
    case original
    case high
    case medium
    case low

    public var displayName: String {
        switch self {
        case .original: "Original (Lossless)"
        case .high: "High (256 kbps)"
        case .medium: "Medium (160 kbps)"
        case .low: "Data Saver (96 kbps)"
        }
    }
}

public enum MobileAudioFormat: String, Codable, Sendable, CaseIterable {
    case aac
    case opus
    case mp3
    case flac
}

public struct ServerAuthMethods: Codable, Sendable, Equatable {
    public let local: Bool
    public let plex: Bool
    public let jellyfin: Bool
    public let oidc: Bool

    public init(local: Bool, plex: Bool, jellyfin: Bool, oidc: Bool) {
        self.local = local
        self.plex = plex
        self.jellyfin = jellyfin
        self.oidc = oidc
    }
}

public struct ServerDiscoveryInfo: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let serverId: String
    public let serverName: String
    public let version: String
    public let lanUrl: String
    public let publicUrl: String?
    public let authRequired: Bool
    public let authMethods: ServerAuthMethods

    public init(
        protocolVersion: Int,
        serverId: String,
        serverName: String,
        version: String,
        lanUrl: String,
        publicUrl: String?,
        authRequired: Bool,
        authMethods: ServerAuthMethods
    ) {
        self.protocolVersion = protocolVersion
        self.serverId = serverId
        self.serverName = serverName
        self.version = version
        self.lanUrl = lanUrl
        self.publicUrl = publicUrl
        self.authRequired = authRequired
        self.authMethods = authMethods
    }
}

public struct MobileUserInfo: Codable, Sendable, Equatable {
    public let id: String
    public let username: String
    public let email: String?
    public let roles: [String]
    public let avatar: String?

    public init(id: String, username: String, email: String?, roles: [String], avatar: String?) {
        self.id = id
        self.username = username
        self.email = email
        self.roles = roles
        self.avatar = avatar
    }
}

public struct MobilePairingPayload: Sendable, Equatable {
    public let code: String
    public let lanUrl: String
    public let publicUrl: String?
    public let serverName: String?
    public let serverId: String?

    public init(code: String, lanUrl: String, publicUrl: String?, serverName: String?, serverId: String?) {
        self.code = code
        self.lanUrl = lanUrl
        self.publicUrl = publicUrl
        self.serverName = serverName
        self.serverId = serverId
    }
}

public struct MobileAuthSessionResponse: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let deviceId: String
    public let clientDeviceId: String
    public let deviceName: String
    public let platform: MobilePlatform
    public let accessToken: String
    public let accessExpiresAt: String
    public let refreshToken: String
    public let refreshExpiresAt: String
    public let server: ServerDiscoveryInfo
    public let user: MobileUserInfo?
}

public struct MobileDeviceSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let clientDeviceId: String
    public let deviceName: String
    public let platform: MobilePlatform
    public let appVersion: String?
    public let lastSeenAt: String
    public let createdAt: String
    public let accessExpiresAt: String
    public let refreshExpiresAt: String
    public let revokedAt: String?
    public let isCurrent: Bool
}

public enum SyncEntityType: String, Codable, Sendable {
    case track
    case album
    case artist
    case playlist
    case like
    case radio
    case lyricOffset = "lyric_offset"
}

public struct SyncAudioAnalysisDto: Codable, Sendable, Equatable {
    public let trackLufs: Double?
    public let trackPeakDb: Double?
    public let trackGainDb: Double?
    public let albumLufs: Double?
    public let albumGainDb: Double?
    public let albumPeakDb: Double?
    public let loudnessRange: Double?
    public let bpm: Double?
    public let musicalKey: String?
    public let introEndSec: Double?
    public let outroStartSec: Double?
    public let durationSec: Double?
    public let waveformPeaks: [Int]?
    public let analyzedAt: String

    public init(
        trackLufs: Double? = nil,
        trackPeakDb: Double? = nil,
        trackGainDb: Double? = nil,
        albumLufs: Double? = nil,
        albumGainDb: Double? = nil,
        albumPeakDb: Double? = nil,
        loudnessRange: Double? = nil,
        bpm: Double? = nil,
        musicalKey: String? = nil,
        introEndSec: Double? = nil,
        outroStartSec: Double? = nil,
        durationSec: Double? = nil,
        waveformPeaks: [Int]? = nil,
        analyzedAt: String
    ) {
        self.trackLufs = trackLufs
        self.trackPeakDb = trackPeakDb
        self.trackGainDb = trackGainDb
        self.albumLufs = albumLufs
        self.albumGainDb = albumGainDb
        self.albumPeakDb = albumPeakDb
        self.loudnessRange = loudnessRange
        self.bpm = bpm
        self.musicalKey = musicalKey
        self.introEndSec = introEndSec
        self.outroStartSec = outroStartSec
        self.durationSec = durationSec
        self.waveformPeaks = waveformPeaks
        self.analyzedAt = analyzedAt
    }
}

public struct SyncTrackDto: Codable, Sendable, Equatable, Identifiable {
    public var id: String { fileId }
    public let fileId: String
    public let workId: String
    public let unitId: String?
    public let mbid: String?
    public let albumMbid: String?
    public let artistMbid: String?
    public let title: String
    public let artistName: String
    public let albumTitle: String?
    public let year: Int?
    public let discNumber: Int?
    public let trackNumber: Int?
    public let coverUrl: String?
    public let durationMs: Int?
    public let sizeBytes: Int64
    public let audioFormat: String?
    public let bitDepth: Int?
    public let sampleRateKhz: Double?
    public let bitrateKbps: Int?
    public let lossless: Bool
    public let hiRes: Bool
    public let genres: [String]
    public let addedAt: String?
    public let updatedAt: String
    public let streamPath: String
    public let analysis: SyncAudioAnalysisDto?

    public var qualityBadge: String {
        let fmt = (audioFormat ?? "").uppercased()
        if let bd = bitDepth, let sr = sampleRateKhz, bd > 0, sr > 0 {
            let srLabel = sr.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(sr))" : String(format: "%.1f", sr)
            return "\(bd)/\(srLabel) \(fmt.isEmpty ? "FLAC" : fmt)"
        }
        if !fmt.isEmpty { return fmt }
        return lossless ? "LOSSLESS" : "AUDIO"
    }

    public init(
        fileId: String,
        workId: String,
        unitId: String? = nil,
        mbid: String? = nil,
        albumMbid: String? = nil,
        artistMbid: String? = nil,
        title: String,
        artistName: String,
        albumTitle: String? = nil,
        year: Int? = nil,
        discNumber: Int? = nil,
        trackNumber: Int? = nil,
        coverUrl: String? = nil,
        durationMs: Int? = nil,
        sizeBytes: Int64 = 0,
        audioFormat: String? = nil,
        bitDepth: Int? = nil,
        sampleRateKhz: Double? = nil,
        bitrateKbps: Int? = nil,
        lossless: Bool = false,
        hiRes: Bool = false,
        genres: [String] = [],
        addedAt: String? = nil,
        updatedAt: String,
        streamPath: String,
        analysis: SyncAudioAnalysisDto? = nil
    ) {
        self.fileId = fileId
        self.workId = workId
        self.unitId = unitId
        self.mbid = mbid
        self.albumMbid = albumMbid
        self.artistMbid = artistMbid
        self.title = title
        self.artistName = artistName
        self.albumTitle = albumTitle
        self.year = year
        self.discNumber = discNumber
        self.trackNumber = trackNumber
        self.coverUrl = coverUrl
        self.durationMs = durationMs
        self.sizeBytes = sizeBytes
        self.audioFormat = audioFormat
        self.bitDepth = bitDepth
        self.sampleRateKhz = sampleRateKhz
        self.bitrateKbps = bitrateKbps
        self.lossless = lossless
        self.hiRes = hiRes
        self.genres = genres
        self.addedAt = addedAt
        self.updatedAt = updatedAt
        self.streamPath = streamPath
        self.analysis = analysis
    }
}

public struct SyncAlbumDto: Codable, Sendable, Equatable, Identifiable {
    public var id: String { workId }
    public let workId: String
    public let mbid: String?
    public let artistMbid: String?
    public let title: String
    public let artistName: String
    public let year: Int?
    public let coverUrl: String?
    public let trackCount: Int
    public let genres: [String]
    public let addedAt: String?
    public let updatedAt: String

    public init(
        workId: String,
        mbid: String? = nil,
        artistMbid: String? = nil,
        title: String,
        artistName: String,
        year: Int? = nil,
        coverUrl: String? = nil,
        trackCount: Int = 0,
        genres: [String] = [],
        addedAt: String? = nil,
        updatedAt: String
    ) {
        self.workId = workId
        self.mbid = mbid
        self.artistMbid = artistMbid
        self.title = title
        self.artistName = artistName
        self.year = year
        self.coverUrl = coverUrl
        self.trackCount = trackCount
        self.genres = genres
        self.addedAt = addedAt
        self.updatedAt = updatedAt
    }
}

public struct SyncArtistDto: Codable, Sendable, Equatable, Identifiable {
    public var id: String { workId }
    public let workId: String
    public let mbid: String?
    public let name: String
    public let coverUrl: String?
    public let albumCount: Int
    public let genres: [String]
    public let addedAt: String?
    public let updatedAt: String

    public init(
        workId: String,
        mbid: String? = nil,
        name: String,
        coverUrl: String? = nil,
        albumCount: Int = 0,
        genres: [String] = [],
        addedAt: String? = nil,
        updatedAt: String
    ) {
        self.workId = workId
        self.mbid = mbid
        self.name = name
        self.coverUrl = coverUrl
        self.albumCount = albumCount
        self.genres = genres
        self.addedAt = addedAt
        self.updatedAt = updatedAt
    }
}

public struct SyncPlaylistTrackDto: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let position: Int
    public let fileId: String?
    public let workId: String?
    public let mbid: String?
    public let albumMbid: String?
    public let title: String
    public let artistName: String
    public let albumTitle: String?
    public let coverUrl: String?
    public let durationMs: Int?
    public let addedAt: String

    public init(
        id: String,
        position: Int,
        fileId: String?,
        workId: String?,
        mbid: String?,
        albumMbid: String?,
        title: String,
        artistName: String,
        albumTitle: String?,
        coverUrl: String?,
        durationMs: Int?,
        addedAt: String
    ) {
        self.id = id
        self.position = position
        self.fileId = fileId
        self.workId = workId
        self.mbid = mbid
        self.albumMbid = albumMbid
        self.title = title
        self.artistName = artistName
        self.albumTitle = albumTitle
        self.coverUrl = coverUrl
        self.durationMs = durationMs
        self.addedAt = addedAt
    }
}

public struct SyncPlaylistDto: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let description: String?
    public let coverUrl: String?
    public let pinned: Bool
    public let folderName: String?
    public let collaborative: Bool
    public let isShared: Bool
    public let trackCount: Int
    public let tracks: [SyncPlaylistTrackDto]
    public let updatedAt: String

    public init(
        id: String,
        title: String,
        description: String? = nil,
        coverUrl: String? = nil,
        pinned: Bool = false,
        folderName: String? = nil,
        collaborative: Bool = false,
        isShared: Bool = true,
        trackCount: Int = 0,
        tracks: [SyncPlaylistTrackDto] = [],
        updatedAt: String
    ) {
        self.id = id
        self.title = title
        self.description = description
        self.coverUrl = coverUrl
        self.pinned = pinned
        self.folderName = folderName
        self.collaborative = collaborative
        self.isShared = isShared
        self.trackCount = trackCount
        self.tracks = tracks
        self.updatedAt = updatedAt
    }
}

public struct SyncLikeDto: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(kind):\(targetId)" }
    public let kind: String
    public let targetId: String
    public let rating: Int?
    public let title: String
    public let artistName: String?
    public let albumTitle: String?
    public let coverUrl: String?
    public let fileId: String?
    public let workId: String?
    public let mbid: String?
    public let albumMbid: String?
    public let durationMs: Int?
    public let createdAt: String
    public let updatedAt: String

    public init(
        kind: String,
        targetId: String,
        rating: Int? = nil,
        title: String,
        artistName: String? = nil,
        albumTitle: String? = nil,
        coverUrl: String? = nil,
        fileId: String? = nil,
        workId: String? = nil,
        mbid: String? = nil,
        albumMbid: String? = nil,
        durationMs: Int? = nil,
        createdAt: String,
        updatedAt: String
    ) {
        self.kind = kind
        self.targetId = targetId
        self.rating = rating
        self.title = title
        self.artistName = artistName
        self.albumTitle = albumTitle
        self.coverUrl = coverUrl
        self.fileId = fileId
        self.workId = workId
        self.mbid = mbid
        self.albumMbid = albumMbid
        self.durationMs = durationMs
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct SyncRadioStationDto: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let stationUuid: String?
    public let name: String
    public let streamUrl: String
    public let proxyUrl: String
    public let homepage: String?
    public let favicon: String?
    public let country: String?
    public let language: String?
    public let tags: [String]
    public let codec: String?
    public let bitrate: Int?
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        stationUuid: String? = nil,
        name: String,
        streamUrl: String,
        proxyUrl: String,
        homepage: String? = nil,
        favicon: String? = nil,
        country: String? = nil,
        language: String? = nil,
        tags: [String] = [],
        codec: String? = nil,
        bitrate: Int? = nil,
        createdAt: String,
        updatedAt: String
    ) {
        self.id = id
        self.stationUuid = stationUuid
        self.name = name
        self.streamUrl = streamUrl
        self.proxyUrl = proxyUrl
        self.homepage = homepage
        self.favicon = favicon
        self.country = country
        self.language = language
        self.tags = tags
        self.codec = codec
        self.bitrate = bitrate
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct SyncLyricOffsetDto: Codable, Sendable, Equatable {
    public let fileId: String
    public let offsetMs: Int
    public let updatedAt: String

    public init(fileId: String, offsetMs: Int, updatedAt: String) {
        self.fileId = fileId
        self.offsetMs = offsetMs
        self.updatedAt = updatedAt
    }
}

public struct SyncTombstoneDto: Codable, Sendable, Equatable {
    public let seq: Int
    public let entityType: SyncEntityType
    public let entityId: String
    public let deletedAt: String

    public init(seq: Int, entityType: SyncEntityType, entityId: String, deletedAt: String) {
        self.seq = seq
        self.entityType = entityType
        self.entityId = entityId
        self.deletedAt = deletedAt
    }
}

public struct MusicDeltaSyncResponse: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let serverId: String
    public let mode: String
    public let cursor: String?
    public let nextCursor: String
    public let hasMore: Bool
    public let syncedAt: String
    public let tracks: [SyncTrackDto]
    public let albums: [SyncAlbumDto]
    public let artists: [SyncArtistDto]
    public let playlists: [SyncPlaylistDto]
    public let likes: [SyncLikeDto]
    public let radioStations: [SyncRadioStationDto]
    public let lyricOffsets: [SyncLyricOffsetDto]
    public let tombstones: [SyncTombstoneDto]

    public init(
        protocolVersion: Int,
        serverId: String,
        mode: String,
        cursor: String?,
        nextCursor: String,
        hasMore: Bool,
        syncedAt: String,
        tracks: [SyncTrackDto] = [],
        albums: [SyncAlbumDto] = [],
        artists: [SyncArtistDto] = [],
        playlists: [SyncPlaylistDto] = [],
        likes: [SyncLikeDto] = [],
        radioStations: [SyncRadioStationDto] = [],
        lyricOffsets: [SyncLyricOffsetDto] = [],
        tombstones: [SyncTombstoneDto] = []
    ) {
        self.protocolVersion = protocolVersion
        self.serverId = serverId
        self.mode = mode
        self.cursor = cursor
        self.nextCursor = nextCursor
        self.hasMore = hasMore
        self.syncedAt = syncedAt
        self.tracks = tracks
        self.albums = albums
        self.artists = artists
        self.playlists = playlists
        self.likes = likes
        self.radioStations = radioStations
        self.lyricOffsets = lyricOffsets
        self.tombstones = tombstones
    }
}

public struct BatchOfflineManifestItemRequest: Codable, Sendable, Equatable {
    public let kind: String
    public let id: String?
    public let mbid: String?

    public init(kind: String, id: String? = nil, mbid: String? = nil) {
        self.kind = kind
        self.id = id
        self.mbid = mbid
    }
}

public struct BatchOfflineManifestRequest: Codable, Sendable, Equatable {
    public let items: [BatchOfflineManifestItemRequest]
    public let profile: MobileStreamProfile?
    public let format: MobileAudioFormat?

    public init(items: [BatchOfflineManifestItemRequest], profile: MobileStreamProfile? = .high, format: MobileAudioFormat? = .aac) {
        self.items = items
        self.profile = profile
        self.format = format
    }
}

public struct OfflineTrackAssetDto: Codable, Sendable, Equatable, Identifiable {
    public var id: String { fileId }
    public let fileId: String
    public let workId: String
    public let title: String
    public let artist: String
    public let album: String?
    public let coverUrl: String?
    public let durationMs: Int?
    public let sizeBytes: Int64
    public let etag: String
    public let audioFormat: String?
    public let bitDepth: Int?
    public let sampleRateKhz: Double?
    public let bitrateKbps: Int?
    public let streamUrl: String
    public let audioMetaUrl: String
    public let lyricsUrl: String
}

public struct BatchOfflineManifestBundleDto: Codable, Sendable, Equatable {
    public let bundleKey: String
    public let kind: String
    public let title: String
    public let subtitle: String
    public let coverUrl: String?
    public let totalTracks: Int
    public let totalBytesEstimate: Int64
    public let fileIds: [String]
}

public struct BatchOfflineMissingBundleDto: Codable, Sendable, Equatable {
    public let kind: String
    public let id: String?
    public let mbid: String?
    public let reason: String
}

public struct BatchOfflineManifestResponse: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let profile: MobileStreamProfile
    public let format: MobileAudioFormat?
    public let bundles: [BatchOfflineManifestBundleDto]
    public let missingBundles: [BatchOfflineMissingBundleDto]
    public let uniqueTracks: [OfflineTrackAssetDto]
    public let totalUniqueTracks: Int
    public let totalUniqueBytesEstimate: Int64
}

public struct AutomotiveBrowseNode: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let title: String
    public let subtitle: String?
    public let artworkUrl: String?
    public let playable: Bool
    public let browsable: Bool
    public let fileId: String?
    public let streamUrl: String?
    public let durationMs: Int?
    public let trackCount: Int?
    public let badge: String?
}

public struct AutomotiveTreeResponse: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let parentId: String
    public let title: String
    public let nodes: [AutomotiveBrowseNode]
}

public struct AutomotiveSearchResponse: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let query: String
    public let nodes: [AutomotiveBrowseNode]
}

public struct LyricsApiResponse: Codable, Sendable, Equatable {
    public let syncedLyrics: String?
    public let plainLyrics: String?
    public let source: String?
    public let offsetMs: Int?
    public let hasWordSync: Bool?
}

public struct RadioDirectoryStationDto: Codable, Sendable, Equatable, Identifiable {
    public var id: String { stationUuid }
    public let stationUuid: String
    public let name: String
    public let streamUrl: String
    public let homepage: String?
    public let favicon: String?
    public let country: String?
    public let language: String?
    public let tags: [String]
    public let codec: String?
    public let bitrate: Int?
    public let votes: Int?
    public let clickcount: Int?
}

public struct OfflineScrobbleEntry: Codable, Sendable, Equatable {
    public let playId: String
    public let fileId: String
    public let listenedMs: Int
    public let durationMs: Int?
    public let title: String?
    public let artistName: String?
    public let albumTitle: String?
    public let playedAt: String

    public init(
        playId: String = UUID().uuidString.replacingOccurrences(of: "-", with: ""),
        fileId: String,
        listenedMs: Int,
        durationMs: Int? = nil,
        title: String? = nil,
        artistName: String? = nil,
        albumTitle: String? = nil,
        playedAt: String = ISO8601DateFormatter().string(from: Date())
    ) {
        self.playId = playId
        self.fileId = fileId
        self.listenedMs = listenedMs
        self.durationMs = durationMs
        self.title = title
        self.artistName = artistName
        self.albumTitle = albumTitle
        self.playedAt = playedAt
    }
}
