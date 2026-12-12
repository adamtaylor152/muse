import AVKit
import MuseAudio
import MuseCore
import SwiftUI

struct NowPlayingSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    @State private var showLyrics = false
    @State private var showQueue = false
    @State private var showEq = false
    @State private var showSignalPath = false
    @State private var showDevices = false

    var body: some View {
        let player = appState.player
        let item = player.currentItem
        let accent = MuseTheme.accentColor(for: (item?.subtitle ?? "") + (item?.title ?? "muse"))

        ZStack {
            LinearGradient(
                colors: [accent.opacity(0.55), MuseTheme.background, MuseTheme.background],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()

            VStack(spacing: 20) {
                // Top chrome
                HStack {
                    Button { dismiss() } label: {
                        Image(systemName: "chevron.down")
                            .font(.title3.weight(.semibold))
                            .frame(width: 36, height: 36)
                    }
                    Spacer()
                    Button { showSignalPath = true } label: {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(player.signalPath.isBitPerfect ? MuseTheme.hiResGold : MuseTheme.brand)
                                .frame(width: 7, height: 7)
                            Text(player.signalPath.sourceLabel)
                                .font(.caption.weight(.bold))
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.ultraThinMaterial, in: Capsule())
                    }
                    .popover(isPresented: $showSignalPath) {
                        SignalPathPopover(path: player.signalPath)
                            .presentationCompactAdaptation(.popover)
                    }
                    Spacer()
                    Menu {
                        ForEach(SleepTimerPreset.allOptions, id: \.self) { preset in
                            Button {
                                player.setSleepTimer(preset)
                            } label: {
                                Label(preset.label, systemImage: player.sleepTimerPreset == preset ? "checkmark" : "moon.zzz")
                            }
                        }
                    } label: {
                        Image(systemName: player.sleepTimerPreset == .off ? "moon.zzz" : "moon.zzz.fill")
                            .font(.title3)
                            .foregroundStyle(player.sleepTimerPreset == .off ? .white : MuseTheme.brand)
                            .frame(width: 36, height: 36)
                    }
                }
                .foregroundStyle(.white)

                Spacer(minLength: 4)

                // Edge-to-edge Artwork
                ArtworkView(
                    urlString: item?.coverUrl,
                    seed: item?.id ?? "muse",
                    size: 310,
                    cornerRadius: 20
                )
                .shadow(color: .black.opacity(0.5), radius: 28, y: 14)

                // Title / Artist / Heart
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item?.title ?? "Nothing Playing")
                            .font(.title2.bold())
                            .lineLimit(1)
                        Text(item?.subtitle ?? "")
                            .font(.subheadline)
                            .foregroundStyle(MuseTheme.secondaryText)
                            .lineLimit(1)
                    }
                    Spacer()
                    if let track = item?.trackValue {
                        Button {
                            Task { await appState.toggleLike(track) }
                        } label: {
                            Image(systemName: appState.isTrackLiked(track.fileId) ? "heart.fill" : "heart")
                                .font(.title2)
                                .foregroundStyle(appState.isTrackLiked(track.fileId) ? MuseTheme.brand : .white.opacity(0.75))
                        }
                    }
                }

                // Interactive High-DPI Canvas Waveform Scrubber with Sweet Fade Cue Markers
                VStack(spacing: 6) {
                    if item?.isLiveRadio == true {
                        HStack {
                            QualityBadgePill(text: "● LIVE STREAM", isLossless: true)
                            Spacer()
                        }
                    } else {
                        WaveformScrubberView(
                            peaks: item?.trackValue?.analysis?.waveformPeaks ?? [],
                            progress: player.progress,
                            introFraction: fraction(of: item?.trackValue?.analysis?.introEndSec, in: player.durationSec),
                            outroFraction: fraction(of: item?.trackValue?.analysis?.outroStartSec, in: player.durationSec),
                            accent: MuseTheme.brand
                        ) { nextFrac in
                            if player.durationSec > 0 {
                                player.seek(to: nextFrac * player.durationSec)
                            }
                        }
                        .frame(height: 46)

                        HStack {
                            Text(MuseTheme.formatClock(player.currentTimeSec))
                            Spacer()
                            if let rem = player.sleepTimerRemainingSec {
                                Text("Sleep \(MuseTheme.formatClock(Double(rem)))")
                                    .foregroundStyle(MuseTheme.brand)
                                Spacer()
                            }
                            Text(MuseTheme.formatClock(player.durationSec))
                        }
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(MuseTheme.secondaryText)
                    }
                }

                // Primary Transport Controls
                HStack(spacing: 26) {
                    Button { player.toggleShuffle() } label: {
                        Image(systemName: "shuffle")
                            .font(.title3)
                            .foregroundStyle(player.shuffle ? MuseTheme.brand : .white.opacity(0.65))
                    }
                    Button { player.previousTrack() } label: {
                        Image(systemName: "backward.fill").font(.title)
                    }
                    Button { player.togglePlayPause() } label: {
                        Image(systemName: player.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                            .font(.system(size: 66))
                            .foregroundStyle(.white)
                    }
                    Button { player.nextTrack(manual: true) } label: {
                        Image(systemName: "forward.fill").font(.title)
                    }
                    Button { player.cycleRepeatMode() } label: {
                        Image(systemName: player.repeatMode == .one ? "repeat.1" : "repeat")
                            .font(.title3)
                            .foregroundStyle(player.repeatMode == .off ? .white.opacity(0.65) : MuseTheme.brand)
                    }
                }
                .foregroundStyle(.white)

                // Bottom Utility Row: AirPlay 2 | Speakers/Connect | Lyrics | EQ | Queue
                HStack {
                    AirPlayRoutePicker()
                        .frame(width: 30, height: 30)
                    Spacer()
                    Button { showDevices = true } label: {
                        Label("Speakers", systemImage: "hifispeaker.2")
                            .font(.caption.weight(.semibold))
                    }
                    Spacer()
                    Button { showLyrics = true } label: {
                        Label("Lyrics", systemImage: "quote.bubble")
                            .font(.caption.weight(.semibold))
                    }
                    Spacer()
                    Button { showEq = true } label: {
                        Label("EQ", systemImage: "slider.vertical.3")
                            .font(.caption.weight(.semibold))
                    }
                    Spacer()
                    Button { showQueue = true } label: {
                        Label("Queue", systemImage: "list.bullet")
                            .font(.caption.weight(.semibold))
                    }
                }
                .foregroundStyle(.white.opacity(0.85))
                .padding(.top, 4)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 16)
        }
        .sheet(isPresented: $showLyrics) { LyricsSheetView() }
        .sheet(isPresented: $showEq) { EqualizerSheetView() }
        .sheet(isPresented: $showQueue) { QueueSheetView() }
        .sheet(isPresented: $showDevices) { DevicesAndJamSheet() }
    }

    private func fraction(of cueSec: Double?, in durationSec: Double) -> Double? {
        guard let cueSec, durationSec > 0, cueSec > 0, cueSec < durationSec else { return nil }
        return cueSec / durationSec
    }
}

struct WaveformScrubberView: View {
    let peaks: [Int]
    let progress: Double
    let introFraction: Double?
    let outroFraction: Double?
    let accent: Color
    let onSeek: (Double) -> Void

    @State private var dragFraction: Double?

    private var bars: [Double] {
        if peaks.isEmpty {
            return (0..<72).map { i in 0.25 + 0.55 * abs(sin(Double(i) * 0.42)) }
        }
        let target = 72
        if peaks.count <= target {
            return peaks.map { max(0.08, min(1.0, Double($0) / 255.0)) }
        }
        return (0..<target).map { i in
            let idx = min(peaks.count - 1, (i * peaks.count) / target)
            return max(0.08, min(1.0, Double(peaks[idx]) / 255.0))
        }
    }

    var body: some View {
        let activeFrac = dragFraction ?? progress
        GeometryReader { geo in
            Canvas { ctx, size in
                let barList = bars
                let gap: CGFloat = 2
                let barW = max(2, (size.width - CGFloat(barList.count - 1) * gap) / CGFloat(barList.count))
                let midY = size.height / 2

                for (i, amp) in barList.enumerated() {
                    let frac = Double(i) / Double(max(1, barList.count - 1))
                    let x = CGFloat(i) * (barW + gap)
                    let h = max(4, size.height * CGFloat(amp))
                    let rect = CGRect(x: x, y: midY - h / 2, width: barW, height: h)
                    let path = Path(roundedRect: rect, cornerRadius: barW / 2)
                    ctx.fill(path, with: .color(frac <= activeFrac ? accent : .white.opacity(0.24)))
                }

                // Sweet Fades cyan intro/outro markers
                for marker in [introFraction, outroFraction].compactMap({ $0 }) {
                    let mx = size.width * CGFloat(marker)
                    var line = Path()
                    line.move(to: CGPoint(x: mx, y: 2))
                    line.addLine(to: CGPoint(x: mx, y: size.height - 2))
                    ctx.stroke(line, with: .color(MuseTheme.sweetFadeCyan.opacity(0.85)), lineWidth: 1.5)
                }
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        dragFraction = max(0, min(1, Double(value.location.x / max(1, geo.size.width))))
                    }
                    .onEnded { value in
                        let finalFrac = max(0, min(1, Double(value.location.x / max(1, geo.size.width))))
                        dragFraction = nil
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSeek(finalFrac)
                    }
            )
        }
    }
}

private struct SignalPathPopover: View {
    let path: SignalPathSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Signal Path").font(.headline)
                Spacer()
                QualityBadgePill(text: path.isBitPerfect ? "BIT-PERFECT" : "ENHANCED", isHiRes: path.isBitPerfect, isLossless: !path.isBitPerfect)
            }
            Divider()
            row("Source", path.sourceLabel)
            row("Transport", path.transportLabel)
            row("Loudness", path.loudnessLabel)
            row("Equalizer", path.eqLabel)
            row("Output", path.outputRouteLabel)
        }
        .padding(16)
        .frame(minWidth: 270)
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).font(.caption).foregroundStyle(.secondary)
            Spacer()
            Text(value).font(.caption.weight(.semibold))
        }
    }
}

private struct AirPlayRoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let view = AVRoutePickerView()
        view.tintColor = .white
        view.activeTintColor = UIColor(MuseTheme.brand)
        view.prioritizesVideoDevices = false
        return view
    }
    func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
}

private struct QueueSheetView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(Array(appState.player.queue.enumerated()), id: \.offset) { idx, item in
                    let isCur = idx == appState.player.currentIndex
                    HStack(spacing: 12) {
                        ArtworkView(urlString: item.coverUrl, seed: item.id, size: 42, cornerRadius: 6)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(isCur ? MuseTheme.brand : .white)
                                .lineLimit(1)
                            Text(item.subtitle).font(.caption).foregroundStyle(MuseTheme.secondaryText).lineLimit(1)
                        }
                        Spacer()
                        if isCur {
                            Image(systemName: "waveform").foregroundStyle(MuseTheme.brand)
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { appState.player.jumpToQueueIndex(idx) }
                    .listRowBackground(MuseTheme.surface)
                }
                .onMove { from, to in
                    guard let src = from.first else { return }
                    let dst = to > src ? to - 1 : to
                    appState.player.moveQueueItem(from: src, to: dst)
                }
                .onDelete { offsets in
                    for idx in offsets.sorted(by: >) {
                        appState.player.removeQueueItem(at: idx)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(MuseTheme.background.ignoresSafeArea())
            .navigationTitle("Up Next (\(appState.player.queue.count))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { EditButton() }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}
