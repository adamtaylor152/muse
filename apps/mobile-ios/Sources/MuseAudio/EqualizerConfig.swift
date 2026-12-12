import Foundation
import MuseCore

public enum EqPreset: String, Codable, Sendable, CaseIterable, Identifiable {
    case flat
    case bass
    case vocal
    case acoustic
    case latenight
    case custom

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .flat: "Flat"
        case .bass: "Bass Boost"
        case .vocal: "Vocal Clarity"
        case .acoustic: "Acoustic"
        case .latenight: "Late Night"
        case .custom: "Custom"
        }
    }

    public var defaultGains: [Double] {
        switch self {
        case .flat:      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        case .bass:      [5.5, 5.0, 3.5, 2.0, 0.5, 0, -0.5, 0, 1.0, 1.5]
        case .vocal:     [-2.5, -2.0, -1.0, 0.5, 2.5, 4.0, 3.5, 2.0, 0.5, -0.5]
        case .acoustic:  [2.5, 2.0, 1.5, 1.0, 1.0, 1.0, 1.5, 2.0, 2.5, 2.0]
        case .latenight: [3.0, 2.5, 1.5, 0.5, 0, -0.5, -1.5, -2.0, -2.5, -3.0]
        case .custom:    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        }
    }
}

public enum LoudnessNormalizeMode: String, Codable, Sendable, CaseIterable, Identifiable {
    case off
    case auto
    case track
    case album

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .off: "Off"
        case .auto: "Auto (Album / Track)"
        case .track: "Track (-14 LUFS)"
        case .album: "Album (-14 LUFS)"
        }
    }
}

public enum AudioOutputProfileKind: String, Codable, Sendable, CaseIterable {
    case builtInSpeaker
    case headphones
    case bluetooth
    case airPlay
    case carPlay
    case usbDac

    public var displayName: String {
        switch self {
        case .builtInSpeaker: "Speaker"
        case .headphones: "Wired Headphones"
        case .bluetooth: "Bluetooth"
        case .airPlay: "AirPlay 2"
        case .carPlay: "CarPlay"
        case .usbDac: "USB-C DAC"
        }
    }
}

public struct EqualizerConfig: Codable, Sendable, Equatable {
    public static let frequenciesHz: [Float] = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    public static let bandLabels: [String] = ["32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"]
    public static let targetLufs: Double = -14.0
    public static let truePeakCeilingDb: Double = -1.0

    public var preset: EqPreset
    public var gainsDb: [Double]
    public var normalizeMode: LoudnessNormalizeMode
    public var perRoutePresets: [String: EqPreset]

    public init(
        preset: EqPreset = .flat,
        gainsDb: [Double] = EqPreset.flat.defaultGains,
        normalizeMode: LoudnessNormalizeMode = .auto,
        perRoutePresets: [String: EqPreset] = [:]
    ) {
        self.preset = preset
        self.gainsDb = Self.normalizeGains(gainsDb)
        self.normalizeMode = normalizeMode
        self.perRoutePresets = perRoutePresets
    }

    public static func clampGain(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        let rounded = (value * 2.0).rounded() / 2.0
        return max(-12.0, min(12.0, rounded))
    }

    public static func normalizeGains(_ raw: [Double]) -> [Double] {
        (0..<10).map { idx in
            idx < raw.count ? clampGain(raw[idx]) : 0.0
        }
    }

    public mutating func applyPreset(_ preset: EqPreset) {
        self.preset = preset
        if preset != .custom {
            self.gainsDb = preset.defaultGains
        }
    }

    public mutating func setBand(_ index: Int, gainDb: Double) {
        guard index >= 0 && index < 10 else { return }
        if gainsDb.count != 10 { gainsDb = Self.normalizeGains(gainsDb) }
        gainsDb[index] = Self.clampGain(gainDb)
        preset = .custom
    }

    /// Computes EBU R128 gain in dB clamped by `-1.0 dBFS` true-peak safety headroom so loudness normalization never clips.
    public static func computeLoudnessGainDb(
        mode: LoudnessNormalizeMode,
        analysis: SyncAudioAnalysisDto?,
        isSequentialAlbumContext: Bool
    ) -> Double {
        guard mode != .off, let analysis else { return 0.0 }
        let useAlbum: Bool = switch mode {
        case .off: false
        case .track: false
        case .album: true
        case .auto: isSequentialAlbumContext && analysis.albumGainDb != nil
        }

        let rawGain: Double?
        let peakDb: Double?
        if useAlbum {
            rawGain = analysis.albumGainDb ?? analysis.trackGainDb
            peakDb = analysis.albumPeakDb ?? analysis.trackPeakDb
        } else {
            rawGain = analysis.trackGainDb ?? analysis.albumGainDb
            peakDb = analysis.trackPeakDb ?? analysis.albumPeakDb
        }

        guard let gain = rawGain, gain.isFinite else { return 0.0 }
        var clamped = max(-18.0, min(12.0, gain))
        if let peak = peakDb, peak.isFinite {
            let maxSafeGain = truePeakCeilingDb - peak
            clamped = min(clamped, maxSafeGain)
        }
        return (clamped * 100.0).rounded() / 100.0
    }

    /// Converts dB gain into a linear amplitude scalar suitable for audio mixer nodes.
    public static func dbToLinear(_ db: Double) -> Float {
        Float(pow(10.0, db / 20.0))
    }
}
