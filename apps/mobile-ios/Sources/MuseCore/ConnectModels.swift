import Foundation

public struct ConnectTrackDto: Codable, Sendable, Equatable {
    public let key: String
    public let fileId: String?
    public let streamUrl: String?
    public let title: String
    public let artist: String
    public let album: String?
    public let coverUrl: String?
    public let durationMs: Int?

    public init(
        key: String,
        fileId: String? = nil,
        streamUrl: String? = nil,
        title: String,
        artist: String,
        album: String? = nil,
        coverUrl: String? = nil,
        durationMs: Int? = nil
    ) {
        self.key = key
        self.fileId = fileId
        self.streamUrl = streamUrl
        self.title = title
        self.artist = artist
        self.album = album
        self.coverUrl = coverUrl
        self.durationMs = durationMs
    }
}

public struct MergedPlayerDto: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let primaryProtocol: String
    public let protocols: [String]
    public let capabilities: [String]
    public let host: String
    public let model: String?
    public let manufacturer: String?
    public let state: String
    public let volume: Double
    public let muted: Bool
    public let currentTrack: ConnectTrackDto?
    public let positionSec: Double
    public let durationSec: Double
    public let queue: [ConnectTrackDto]
    public let queueIndex: Int
    public let groupId: String?
    public let groupCoordinatorId: String?
    public let groupMemberIds: [String]?
    public let online: Bool

    public var supportsGrouping: Bool {
        capabilities.contains("group")
    }

    public var protocolBadge: String {
        switch primaryProtocol.lowercased() {
        case "sonos": "Sonos"
        case "airplay": "AirPlay"
        case "cast": "Google Cast"
        case "homeassistant": "Home Assistant"
        case "sendspin": "Sendspin"
        case "snapcast": "Snapcast"
        case "squeezelite": "Squeezelite"
        case "wiim": "WiiM"
        case "heos": "HEOS"
        case "bluos": "BluOS"
        case "musiccast": "MusicCast"
        case "dlna": "DLNA"
        case "mpd": "MPD"
        case "jukebox": "Server DAC"
        case "connect": "Muse Connect"
        default: primaryProtocol.uppercased()
        }
    }
}

public struct JamParticipantDto: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let joinedAt: String
}

public struct JamSessionDto: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let code: String
    public let hostUserId: String
    public let hostName: String
    public let targetPlayerId: String?
    public let title: String
    public let queue: [ConnectTrackDto]
    public let queueIndex: Int
    public let playing: Bool
    public let positionSec: Double
    public let allowGuestControl: Bool
    public let participants: [JamParticipantDto]
    public let expiresAt: String
}

public struct ConnectCommandPayload: Codable, Sendable, Equatable {
    public let action: String
    public let queue: [ConnectTrackDto]?
    public let queueIndex: Int?
    public let positionSec: Double?
    public let volume: Double?
    public let muted: Bool?
    public let coordinatorId: String?

    public init(
        action: String,
        queue: [ConnectTrackDto]? = nil,
        queueIndex: Int? = nil,
        positionSec: Double? = nil,
        volume: Double? = nil,
        muted: Bool? = nil,
        coordinatorId: String? = nil
    ) {
        self.action = action
        self.queue = queue
        self.queueIndex = queueIndex
        self.positionSec = positionSec
        self.volume = volume
        self.muted = muted
        self.coordinatorId = coordinatorId
    }
}

public struct ConnectAnnouncePayload: Codable, Sendable, Equatable {
    public let audioUrl: String?
    public let text: String?
    public let title: String?
    public let volume: Double?
    public let chime: Bool?
    public let fromUser: String?
}

public enum MuseSseMessage: Sendable, Equatable {
    case playersUpdated
    case connectCommand(targetClientId: String, command: ConnectCommandPayload, fromUser: String?)
    case connectAnnounce(targetClientId: String, announce: ConnectAnnouncePayload)
    case jamUpdated(code: String, kind: String)
}

/// Shared App Group state snapshot synced between MuseApp, MuseWidgets (WidgetKit + Dynamic Island),
/// CarPlay, and MuseWatch (via WatchConnectivity).
public struct SharedNowPlayingSnapshot: Codable, Sendable, Equatable {
    public let title: String
    public let artist: String
    public let album: String?
    public let coverUrl: String?
    public let qualityBadge: String
    public let isPlaying: Bool
    public let isLiveRadio: Bool
    public let isLiked: Bool
    public let currentTimeSec: Double
    public let durationSec: Double
    public let activeRoute: String
    public let updatedAt: Date

    public init(
        title: String,
        artist: String,
        album: String? = nil,
        coverUrl: String? = nil,
        qualityBadge: String = "",
        isPlaying: Bool = false,
        isLiveRadio: Bool = false,
        isLiked: Bool = false,
        currentTimeSec: Double = 0,
        durationSec: Double = 0,
        activeRoute: String = "LAN",
        updatedAt: Date = Date()
    ) {
        self.title = title
        self.artist = artist
        self.album = album
        self.coverUrl = coverUrl
        self.qualityBadge = qualityBadge
        self.isPlaying = isPlaying
        self.isLiveRadio = isLiveRadio
        self.isLiked = isLiked
        self.currentTimeSec = currentTimeSec
        self.durationSec = durationSec
        self.activeRoute = activeRoute
        self.updatedAt = updatedAt
    }

    public var progress: Double {
        guard durationSec > 0 else { return 0 }
        return max(0, min(1, currentTimeSec / durationSec))
    }
}

public enum MuseAppGroup {
    public static let suiteName = "group.com.muse360.music"
    private static let nowPlayingKey = "muse.shared.nowPlaying"
    private static let pendingCommandKey = "muse.shared.pendingWidgetCommand"

    private static var defaults: UserDefaults {
        UserDefaults(suiteName: suiteName) ?? .standard
    }

    public static func saveNowPlaying(_ snapshot: SharedNowPlayingSnapshot?) {
        if let snapshot, let data = try? JSONEncoder().encode(snapshot) {
            defaults.set(data, forKey: nowPlayingKey)
        } else {
            defaults.removeObject(forKey: nowPlayingKey)
        }
    }

    public static func loadNowPlaying() -> SharedNowPlayingSnapshot? {
        guard let data = defaults.data(forKey: nowPlayingKey) else { return nil }
        return try? JSONDecoder().decode(SharedNowPlayingSnapshot.self, from: data)
    }

    public static func postWidgetCommand(_ command: String) {
        defaults.set("\(command)|\(Date().timeIntervalSince1970)", forKey: pendingCommandKey)
    }

    public static func consumeWidgetCommand() -> String? {
        guard let raw = defaults.string(forKey: pendingCommandKey) else { return nil }
        defaults.removeObject(forKey: pendingCommandKey)
        return raw.split(separator: "|").first.map(String.init)
    }
}
