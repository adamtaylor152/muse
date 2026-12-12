import Foundation
import MuseAudio
import MuseCore
import XCTest

final class MuseAudioTests: XCTestCase {
    func testEqualizerClampingPresetsAndEbuR128TruePeakHeadroom() {
        var eq = EqualizerConfig()
        XCTAssertEqual(eq.gainsDb.count, 10)
        eq.applyPreset(.bass)
        XCTAssertEqual(eq.preset, .bass)
        XCTAssertEqual(eq.gainsDb[0], 5.5)

        eq.setBand(0, gainDb: 18.4)
        XCTAssertEqual(eq.preset, .custom)
        XCTAssertEqual(eq.gainsDb[0], 12.0)

        // Track with +6 dB raw gain but -2 dBFS true peak must clamp to +1.0 dB to stay under -1.0 dBFS ceiling!
        let quietAnalysis = SyncAudioAnalysisDto(
            trackLufs: -20.0,
            trackPeakDb: -2.0,
            trackGainDb: 6.0,
            albumLufs: -18.0,
            albumGainDb: 4.0,
            albumPeakDb: -0.5,
            analyzedAt: "2026-12-12T00:00:00Z"
        )
        let trackGain = EqualizerConfig.computeLoudnessGainDb(mode: .track, analysis: quietAnalysis, isSequentialAlbumContext: false)
        XCTAssertEqual(trackGain, 1.0, accuracy: 0.01)

        // Auto mode in sequential album context uses albumGainDb clamped by albumPeakDb (-0.5 -> max -0.5 dB)
        let autoAlbumGain = EqualizerConfig.computeLoudnessGainDb(mode: .auto, analysis: quietAnalysis, isSequentialAlbumContext: true)
        XCTAssertEqual(autoAlbumGain, -0.5, accuracy: 0.01)
    }

    func testSweetFadesPlanAndEqualPowerCurve() {
        let outAnalysis = SyncAudioAnalysisDto(introEndSec: 2.0, outroStartSec: 234.0, durationSec: 240.0, analyzedAt: "2026-12-12T00:00:00Z")
        let inAnalysis = SyncAudioAnalysisDto(introEndSec: 4.0, outroStartSec: 190.0, durationSec: 200.0, analyzedAt: "2026-12-12T00:00:00Z")

        let plan = SweetFadesEngine.planTransition(
            mode: .sweet,
            outgoingDurationSec: 240.0,
            outgoingAnalysis: outAnalysis,
            incomingAnalysis: inAnalysis
        )
        XCTAssertNotNil(plan)
        // tail = 6s, lead = 4s -> average = 5s -> trigger at 235s
        XCTAssertEqual(plan!.fadeSec, 5.0, accuracy: 0.01)
        XCTAssertEqual(plan!.triggerAtSec, 235.0, accuracy: 0.01)

        // Gapless off returns nil
        XCTAssertNil(SweetFadesEngine.planTransition(mode: .off, outgoingDurationSec: 240, outgoingAnalysis: outAnalysis, incomingAnalysis: inAnalysis))

        // Equal-power midpoint satisfies out^2 + in^2 == 1
        let mid = SweetFadesEngine.equalPowerGains(progress: 0.5)
        XCTAssertEqual(mid.outgoing * mid.outgoing + mid.incoming * mid.incoming, 1.0, accuracy: 0.001)
    }

    func testPlaybackQueueTransitionsMoveAndRemove() {
        let t1 = PlayableItem.track(SyncTrackDto(fileId: "1", workId: "w1", title: "A", artistName: "X", updatedAt: "2026-12-12T00:00:00Z", streamPath: "/api/music/stream/1"))
        let t2 = PlayableItem.track(SyncTrackDto(fileId: "2", workId: "w1", title: "B", artistName: "X", updatedAt: "2026-12-12T00:00:00Z", streamPath: "/api/music/stream/2"))
        let t3 = PlayableItem.track(SyncTrackDto(fileId: "3", workId: "w1", title: "C", artistName: "X", updatedAt: "2026-12-12T00:00:00Z", streamPath: "/api/music/stream/3"))

        var q = PlaybackQueueState(items: [t1, t2, t3], currentIndex: 1, shuffle: false, repeatMode: .all)
        XCTAssertEqual(q.nextIndex(manual: false), 2)
        q.currentIndex = 2
        XCTAssertEqual(q.nextIndex(manual: false), 0)

        q.repeatMode = .one
        XCTAssertEqual(q.nextIndex(manual: false), 2)
        XCTAssertEqual(q.nextIndex(manual: true), nil)

        // Move item 0 after item 2 shifts currentIndex down by 1
        q.move(from: 0, to: 2)
        XCTAssertEqual(q.currentIndex, 1)
        XCTAssertEqual(q.currentItem?.id, "file:3")

        // Remove current item reports removedCurrent = true
        let removedCur = q.remove(at: 1)
        XCTAssertTrue(removedCur)
        XCTAssertEqual(q.items.count, 2)
    }
}
