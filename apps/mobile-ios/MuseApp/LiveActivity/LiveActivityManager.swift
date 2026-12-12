import ActivityKit
import Foundation
import MuseCore
import WidgetKit

/// Keeps the Dynamic Island & Lock Screen Live Activity plus WidgetKit timelines synchronized
/// with the active `MuseAudioPlayer` state.
@MainActor
final class LiveActivityManager {
    private var currentActivityId: String?

    func update(snapshot: SharedNowPlayingSnapshot?, serverName: String) {
        MuseAppGroup.saveNowPlaying(snapshot)
        WidgetCenter.shared.reloadAllTimelines()

        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        guard let snapshot else {
            endAll()
            return
        }

        let state = MuseNowPlayingAttributes.ContentState(
            title: snapshot.title,
            artist: snapshot.artist,
            qualityBadge: snapshot.qualityBadge,
            isPlaying: snapshot.isPlaying,
            isLiveRadio: snapshot.isLiveRadio,
            progress: snapshot.progress
        )
        let targetId = currentActivityId

        if let targetId {
            Task.detached {
                let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(600))
                if let active = Activity<MuseNowPlayingAttributes>.activities.first(where: { $0.id == targetId }) {
                    await active.update(content)
                }
            }
        } else {
            let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(600))
            let attrs = MuseNowPlayingAttributes(serverName: serverName)
            if let created = try? Activity.request(attributes: attrs, content: content, pushType: nil) {
                currentActivityId = created.id
            }
        }
    }

    func endAll() {
        let targetId = currentActivityId
        currentActivityId = nil
        Task.detached {
            for activity in Activity<MuseNowPlayingAttributes>.activities {
                if targetId == nil || activity.id == targetId {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
            }
        }
    }
}
