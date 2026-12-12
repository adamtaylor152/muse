import AppIntents
import Foundation
import MuseCore

public struct TogglePlayPauseIntent: AppIntent {
    public static let title: LocalizedStringResource = "Play or Pause Muse Music"
    public static let description = IntentDescription("Toggles playback in Muse Music.")
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        MuseAppGroup.postWidgetCommand("togglePlayPause")
        return .result()
    }
}

public struct NextTrackIntent: AppIntent {
    public static let title: LocalizedStringResource = "Next Track in Muse Music"
    public static let description = IntentDescription("Skips to the next song in your Muse Music queue.")
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        MuseAppGroup.postWidgetCommand("next")
        return .result()
    }
}

public struct PreviousTrackIntent: AppIntent {
    public static let title: LocalizedStringResource = "Previous Track in Muse Music"
    public static let description = IntentDescription("Goes back to the previous song in Muse Music.")
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        MuseAppGroup.postWidgetCommand("previous")
        return .result()
    }
}

public struct PlayLikedSongsIntent: AppIntent {
    public static let title: LocalizedStringResource = "Play Liked Songs on Muse Music"
    public static let description = IntentDescription("Starts playing your Liked Songs library in Muse Music.")
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        MuseAppGroup.postWidgetCommand("playLiked")
        return .result()
    }
}

public struct MuseAppShortcuts: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: PlayLikedSongsIntent(),
            phrases: [
                "Play Liked Songs on \(.applicationName)",
                "Start my favorites in \(.applicationName)",
            ],
            shortTitle: "Play Liked Songs",
            systemImageName: "heart.fill"
        )
        AppShortcut(
            intent: TogglePlayPauseIntent(),
            phrases: [
                "Pause \(.applicationName)",
                "Resume \(.applicationName)",
            ],
            shortTitle: "Play / Pause",
            systemImageName: "playpause.fill"
        )
        AppShortcut(
            intent: NextTrackIntent(),
            phrases: [
                "Next song on \(.applicationName)",
                "Skip track in \(.applicationName)",
            ],
            shortTitle: "Next Track",
            systemImageName: "forward.fill"
        )
    }
}
