import Foundation
import MuseCore
import Observation
import WatchConnectivity

/// Apple Watch companion state bridged to iPhone (`MuseMusic`) via `WatchConnectivity`.
@MainActor
@Observable
final class WatchSessionModel: NSObject, WCSessionDelegate {
    private(set) var nowPlaying: SharedNowPlayingSnapshot?
    private(set) var players: [MergedPlayerDto] = []
    private(set) var isPhoneReachable = false
    var crownVolume: Double = 0.75

    override init() {
        super.init()
        if WCSession.isSupported() {
            let s = WCSession.default
            s.delegate = self
            s.activate()
            applyContext(s.receivedApplicationContext)
        }
    }

    func sendPlayPause() { send(action: "playPause") }
    func sendNext() { send(action: "next") }
    func sendPrevious() { send(action: "prev") }
    func sendPlayLiked() { send(action: "playLiked") }

    func sendVolume(_ value: Double) {
        let clamped = max(0, min(1, value))
        send(action: "volume", extra: ["volume": clamped])
    }

    func toggleSpeaker(_ player: MergedPlayerDto) {
        send(action: "speakerToggle", extra: ["playerId": player.id])
    }

    func announceChime(on player: MergedPlayerDto) {
        send(action: "announce", extra: ["playerId": player.id, "text": ""])
    }

    private func send(action: String, extra: [String: Any] = [:]) {
        guard WCSession.isSupported() else { return }
        let s = WCSession.default
        guard s.activationState == .activated else { return }
        var msg = extra
        msg["action"] = action
        if s.isReachable {
            s.sendMessage(msg, replyHandler: nil, errorHandler: nil)
        } else {
            s.transferUserInfo(msg)
        }
    }

    private func applyContext(_ context: [String: Any]) {
        if let data = context["nowPlaying"] as? Data,
           let snap = try? JSONDecoder().decode(SharedNowPlayingSnapshot.self, from: data) {
            nowPlaying = snap
        }
        if let pData = context["players"] as? Data,
           let list = try? JSONDecoder().decode([MergedPlayerDto].self, from: pData) {
            players = list
        }
    }

    nonisolated func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: (any Error)?
    ) {
        let reachable = session.isReachable
        let nowPlayingData = session.receivedApplicationContext["nowPlaying"] as? Data
        let playersData = session.receivedApplicationContext["players"] as? Data
        Task { @MainActor [weak self] in
            self?.isPhoneReachable = reachable
            var safe: [String: Any] = [:]
            if let nowPlayingData { safe["nowPlaying"] = nowPlayingData }
            if let playersData { safe["players"] = playersData }
            self?.applyContext(safe)
        }
    }

    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        let reachable = session.isReachable
        Task { @MainActor [weak self] in
            self?.isPhoneReachable = reachable
        }
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        let nowPlayingData = applicationContext["nowPlaying"] as? Data
        let playersData = applicationContext["players"] as? Data
        Task { @MainActor [weak self] in
            var safe: [String: Any] = [:]
            if let nowPlayingData { safe["nowPlaying"] = nowPlayingData }
            if let playersData { safe["players"] = playersData }
            self?.applyContext(safe)
        }
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        let nowPlayingData = message["nowPlaying"] as? Data
        let playersData = message["players"] as? Data
        Task { @MainActor [weak self] in
            var safe: [String: Any] = [:]
            if let nowPlayingData { safe["nowPlaying"] = nowPlayingData }
            if let playersData { safe["players"] = playersData }
            self?.applyContext(safe)
        }
    }
}
