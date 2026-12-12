import Foundation
import MuseCore
import WatchConnectivity

/// Bridges playback state, multi-room speaker controls, and quick commands between iPhone (`MuseMusic`)
/// and Apple Watch (`MuseWatch`) via `WatchConnectivity`.
@MainActor
final class PhoneWatchBridge: NSObject, WCSessionDelegate {
    private var onCommand: ((String, [String: Any]) -> Void)?

    func activate(onCommand: @escaping (String, [String: Any]) -> Void) {
        self.onCommand = onCommand
        guard WCSession.isSupported() else { return }
        let s = WCSession.default
        s.delegate = self
        s.activate()
    }

    func pushSnapshot(_ snapshot: SharedNowPlayingSnapshot?, players: [MergedPlayerDto]) {
        guard WCSession.isSupported() else { return }
        let s = WCSession.default
        guard s.activationState == .activated else { return }
        var ctx: [String: Any] = [:]
        if let snapshot, let data = try? JSONEncoder().encode(snapshot) {
            ctx["nowPlaying"] = data
        }
        if let pData = try? JSONEncoder().encode(Array(players.prefix(12))) {
            ctx["players"] = pData
        }
        try? s.updateApplicationContext(ctx)
        if s.isReachable {
            s.sendMessage(ctx, replyHandler: nil, errorHandler: nil)
        }
    }

    nonisolated func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: (any Error)?
    ) {}

    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        guard let action = message["action"] as? String else { return }
        let playerId = message["playerId"] as? String
        let volume = message["volume"] as? Double
        let text = message["text"] as? String
        Task { @MainActor [weak self] in
            var safePayload: [String: Any] = [:]
            if let playerId { safePayload["playerId"] = playerId }
            if let volume { safePayload["volume"] = volume }
            if let text { safePayload["text"] = text }
            self?.onCommand?(action, safePayload)
        }
    }
}
