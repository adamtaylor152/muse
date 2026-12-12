import ActivityKit
import Foundation

/// Shared ActivityKit attributes compiled into both `MuseMusic` (main app) and `MuseWidgets` (widget extension)
/// to power the Dynamic Island & Lock Screen Live Activity.
public struct MuseNowPlayingAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable, Sendable {
        public var title: String
        public var artist: String
        public var qualityBadge: String
        public var isPlaying: Bool
        public var isLiveRadio: Bool
        public var progress: Double

        public init(
            title: String,
            artist: String,
            qualityBadge: String,
            isPlaying: Bool,
            isLiveRadio: Bool,
            progress: Double
        ) {
            self.title = title
            self.artist = artist
            self.qualityBadge = qualityBadge
            self.isPlaying = isPlaying
            self.isLiveRadio = isLiveRadio
            self.progress = progress
        }
    }

    public var serverName: String

    public init(serverName: String) {
        self.serverName = serverName
    }
}
