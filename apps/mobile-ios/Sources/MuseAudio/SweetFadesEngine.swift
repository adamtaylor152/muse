import Foundation
import MuseCore

public enum CrossfadeMode: Codable, Sendable, Equatable, Hashable {
    case sweet
    case off
    case seconds(Int)

    public var displayName: String {
        switch self {
        case .sweet: "Sweet Fades"
        case .off: "Gapless (Off)"
        case .seconds(let s): "\(s)s Crossfade"
        }
    }

    public static let presets: [CrossfadeMode] = [.sweet, .off, .seconds(2), .seconds(4), .seconds(6), .seconds(8)]
}

public struct SweetFadePlan: Sendable, Equatable {
    public let triggerAtSec: Double
    public let fadeSec: Double

    public init(triggerAtSec: Double, fadeSec: Double) {
        self.triggerAtSec = triggerAtSec
        self.fadeSec = fadeSec
    }
}

/// Computes Plexamp-style Sweet Fades transition cues from EBU R128 intro/outro envelope measurements
/// and provides equal-power dual-deck crossfade gain curves.
public enum SweetFadesEngine {
    public static func planTransition(
        mode: CrossfadeMode,
        outgoingDurationSec: Double,
        outgoingAnalysis: SyncAudioAnalysisDto?,
        incomingAnalysis: SyncAudioAnalysisDto?
    ) -> SweetFadePlan? {
        guard outgoingDurationSec.isFinite, outgoingDurationSec > 10.0 else { return nil }
        switch mode {
        case .off:
            return nil
        case .seconds(let sec):
            let clamped = Double(max(1, min(12, sec)))
            guard outgoingDurationSec > clamped + 2.0 else { return nil }
            return SweetFadePlan(triggerAtSec: outgoingDurationSec - clamped, fadeSec: clamped)
        case .sweet:
            if let outro = outgoingAnalysis?.outroStartSec,
               outro.isFinite,
               outro > 4.0,
               outro < outgoingDurationSec - 0.8 {
                let tail = max(1.5, min(8.0, outgoingDurationSec - outro))
                let lead: Double
                if let intro = incomingAnalysis?.introEndSec, intro.isFinite {
                    lead = max(0.5, min(6.0, intro))
                } else {
                    lead = 2.0
                }
                let desired = max(2.0, min(8.0, (((tail + lead) / 2.0) * 10.0).rounded() / 10.0))
                let fadeSec = max(1.5, min(desired, outgoingDurationSec - outro))
                let triggerAt = max(outgoingDurationSec - 8.0, min(outgoingDurationSec - 1.5, outgoingDurationSec - fadeSec))
                return SweetFadePlan(triggerAtSec: triggerAt, fadeSec: fadeSec)
            }
            return SweetFadePlan(triggerAtSec: outgoingDurationSec - 4.0, fadeSec: 4.0)
        }
    }

    /// Equal-power crossfade curve: avoids the mid-fade volume dip of linear fades.
    public static func equalPowerGains(progress t: Double) -> (outgoing: Float, incoming: Float) {
        let clamped = max(0.0, min(1.0, t))
        let angle = clamped * (.pi / 2.0)
        return (outgoing: Float(cos(angle)), incoming: Float(sin(angle)))
    }
}
