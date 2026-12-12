import MuseAudio
import MuseCore
import SwiftUI

struct LyricsSheetView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    @State private var lines: [LrcLine] = []
    @State private var plainText: String?
    @State private var offsetMs: Int = 0
    @State private var loading = true

    var body: some View {
        let player = appState.player
        let activeIdx = LyricsParser.activeLineIndex(in: lines, at: player.currentTimeSec, offsetMs: offsetMs)

        NavigationStack {
            VStack(spacing: 0) {
                if let track = player.currentItem?.trackValue {
                    HStack(spacing: 12) {
                        Text("Sync Offset: \(offsetMs >= 0 ? "+\(offsetMs)" : "\(offsetMs)") ms")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(MuseTheme.secondaryText)
                        Spacer()
                        Button("-250ms") { Task { await nudgeOffset(-250, fileId: track.fileId) } }
                            .buttonStyle(.bordered).controlSize(.mini)
                        Button("0") { Task { await nudgeOffset(0, fileId: track.fileId, reset: true) } }
                            .buttonStyle(.bordered).controlSize(.mini)
                        Button("+250ms") { Task { await nudgeOffset(250, fileId: track.fileId) } }
                            .buttonStyle(.bordered).controlSize(.mini)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(MuseTheme.surface)
                }

                if loading {
                    Spacer()
                    ProgressView("Loading synced lyrics…")
                    Spacer()
                } else if !lines.isEmpty {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 18) {
                                ForEach(lines) { line in
                                    let isActive = line.id == activeIdx
                                    Button {
                                        let target = max(0, line.timeSec - Double(offsetMs) / 1000.0)
                                        player.seek(to: target)
                                    } label: {
                                        if let words = line.words, isActive {
                                            ElrcKaraokeLineView(
                                                words: words,
                                                adjustedTimeSec: player.currentTimeSec + Double(offsetMs) / 1000.0
                                            )
                                        } else {
                                            Text(line.text)
                                                .font(.title3.weight(isActive ? .bold : .semibold))
                                                .foregroundStyle(isActive ? .white : .white.opacity(0.42))
                                                .multilineTextAlignment(.leading)
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .id(line.id)
                                }
                            }
                            .padding(24)
                        }
                        .onChange(of: activeIdx) { _, next in
                            if let next {
                                withAnimation(.easeInOut(duration: 0.25)) {
                                    proxy.scrollTo(next, anchor: .center)
                                }
                            }
                        }
                    }
                } else if let plainText, !plainText.isEmpty {
                    ScrollView {
                        Text(plainText)
                            .font(.body)
                            .foregroundStyle(.white.opacity(0.85))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(24)
                    }
                } else {
                    Spacer()
                    Text("No lyrics found for this track.")
                        .foregroundStyle(MuseTheme.secondaryText)
                    Spacer()
                }
            }
            .background(MuseTheme.background.ignoresSafeArea())
            .navigationTitle(player.currentItem?.title ?? "Lyrics")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .task(id: player.currentItem?.id) {
                await loadLyrics()
            }
        }
    }

    private func loadLyrics() async {
        loading = true
        defer { loading = false }
        guard let track = appState.player.currentItem?.trackValue else {
            lines = []
            plainText = nil
            return
        }
        let localOff = (try? await appState.store?.fetchLyricOffset(fileId: track.fileId)) ?? 0
        do {
            let res = try await appState.apiClient.fetchLyrics(
                artist: track.artistName,
                title: track.title,
                fileId: track.fileId,
                album: track.albumTitle
            )
            lines = LyricsParser.parse(res.syncedLyrics)
            plainText = res.plainLyrics
            offsetMs = res.offsetMs ?? (localOff != 0 ? localOff : LyricsParser.parseOffsetMs(res.syncedLyrics))
        } catch {
            lines = []
            plainText = nil
        }
    }

    private func nudgeOffset(_ delta: Int, fileId: String, reset: Bool = false) async {
        let next = reset ? 0 : max(-15_000, min(15_000, offsetMs + delta))
        offsetMs = next
        try? await appState.store?.saveLyricOffsetLocal(fileId: fileId, offsetMs: next)
        try? await appState.apiClient.saveLyricOffset(fileId: fileId, offsetMs: next)
    }
}

private struct ElrcKaraokeLineView: View {
    let words: [LrcWord]
    let adjustedTimeSec: Double

    var body: some View {
        let text = words.reduce(Text("")) { acc, w in
            let lit = adjustedTimeSec >= w.timeSec
            return acc + Text(w.text).foregroundStyle(lit ? MuseTheme.brand : .white.opacity(0.6))
        }
        text
            .font(.title3.bold())
            .multilineTextAlignment(.leading)
    }
}

struct EqualizerSheetView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        @Bindable var player = appState.player

        NavigationStack {
            Form {
                Section("Loudness & Transitions") {
                    Picker("EBU R128 Normalization", selection: $player.equalizerConfig.normalizeMode) {
                        ForEach(LoudnessNormalizeMode.allCases) { m in
                            Text(m.displayName).tag(m)
                        }
                    }
                    Picker("Track Transitions", selection: $player.crossfadeMode) {
                        ForEach(CrossfadeMode.presets, id: \.self) { mode in
                            Text(mode.displayName).tag(mode)
                        }
                    }
                }

                Section("10-Band ISO Equalizer (\(player.outputProfileKind.displayName))") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(EqPreset.allCases.filter { $0 != .custom }) { preset in
                                Button(preset.displayName) {
                                    player.equalizerConfig.applyPreset(preset)
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(player.equalizerConfig.preset == preset ? MuseTheme.brand : MuseTheme.surfaceElevated)
                                .foregroundStyle(player.equalizerConfig.preset == preset ? .black : .white)
                                .controlSize(.small)
                            }
                        }
                        .padding(.vertical, 4)
                    }

                    ForEach(0..<10, id: \.self) { idx in
                        HStack {
                            Text("\(EqualizerConfig.bandLabels[idx]) Hz")
                                .font(.caption.monospacedDigit())
                                .frame(width: 54, alignment: .leading)
                            Slider(
                                value: Binding(
                                    get: { player.equalizerConfig.gainsDb[idx] },
                                    set: { player.equalizerConfig.setBand(idx, gainDb: $0) }
                                ),
                                in: -12...12,
                                step: 0.5
                            )
                            Text(String(format: "%+.1f", player.equalizerConfig.gainsDb[idx]))
                                .font(.caption2.monospacedDigit())
                                .frame(width: 40, alignment: .trailing)
                        }
                    }
                }
            }
            .navigationTitle("Audio & Equalizer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}

struct AudioSettingsAndDownloadsView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        @Bindable var player = appState.player

        NavigationStack {
            List {
                Section("Server Connection") {
                    if let s = appState.session {
                        LabeledContent("Server", value: s.serverName)
                        LabeledContent("Active Route", value: appState.activeRoute.rawValue.uppercased())
                        LabeledContent("User", value: s.username ?? "Home Mode")
                    }
                    LabeledContent("Synced Library", value: "\(appState.stats.totalTracks) tracks · \(appState.stats.totalAlbums) albums")
                    LabeledContent("Pending Scrobbles", value: "\(appState.stats.pendingScrobbles)")
                    Button("Sync Library Now") {
                        Task { await appState.syncNow() }
                    }
                }

                Section("Network-Aware Streaming Quality") {
                    Picker("Wi-Fi Quality", selection: $player.wifiProfile) {
                        ForEach(MobileStreamProfile.allCases, id: \.self) { p in
                            Text(p.displayName).tag(p)
                        }
                    }
                    Picker("Cellular Quality", selection: $player.cellularProfile) {
                        ForEach(MobileStreamProfile.allCases, id: \.self) { p in
                            Text(p.displayName).tag(p)
                        }
                    }
                }

                Section("Offline Downloads (Milestone M8)") {
                    Text("Background URLSession offline album/playlist downloads, rolling storage cache, CarPlay, Widgets, Live Activities, and Apple Watch arrive next in Wave 2 (Milestone M8).")
                        .font(.footnote)
                        .foregroundStyle(MuseTheme.secondaryText)
                }

                Section {
                    Button("Sign Out & Revoke Device", role: .destructive) {
                        Task { await appState.signOut() }
                    }
                }
            }
            .navigationTitle("Downloads & Audio")
        }
    }
}
