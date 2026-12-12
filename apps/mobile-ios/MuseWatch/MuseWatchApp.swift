import MuseCore
import SwiftUI

@main
struct MuseWatchApp: App {
    @State private var model = WatchSessionModel()

    var body: some Scene {
        WindowGroup {
            TabView {
                WatchNowPlayingView(model: model)
                WatchSpeakersView(model: model)
            }
            .tabViewStyle(.verticalPage)
        }
    }
}

private struct WatchNowPlayingView: View {
    @Bindable var model: WatchSessionModel
    private let brand = Color(red: 0.114, green: 0.725, blue: 0.329)

    var body: some View {
        VStack(spacing: 8) {
            HStack {
                Image(systemName: "waveform")
                    .foregroundStyle(brand)
                Text(model.nowPlaying?.qualityBadge.isEmpty == false ? model.nowPlaying!.qualityBadge : "Muse")
                    .font(.caption2.bold())
                    .foregroundStyle(brand)
                    .lineLimit(1)
                Spacer()
            }

            Spacer(minLength: 2)

            VStack(spacing: 2) {
                Text(model.nowPlaying?.title ?? "Muse Music")
                    .font(.headline)
                    .lineLimit(1)
                Text(model.nowPlaying?.artist ?? "Open iPhone app")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            HStack(spacing: 14) {
                Button { model.sendPrevious() } label: {
                    Image(systemName: "backward.fill")
                }
                .buttonStyle(.plain)

                Button { model.sendPlayPause() } label: {
                    Image(systemName: model.nowPlaying?.isPlaying == true ? "pause.circle.fill" : "play.circle.fill")
                        .font(.system(size: 38))
                        .foregroundStyle(brand)
                }
                .buttonStyle(.plain)

                Button { model.sendNext() } label: {
                    Image(systemName: "forward.fill")
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 6) {
                Image(systemName: "speaker.wave.2.fill")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                ProgressView(value: model.crownVolume)
                    .tint(brand)
            }
            .padding(.top, 2)
        }
        .padding(.horizontal, 8)
        .focusable(true)
        .digitalCrownRotation(
            $model.crownVolume,
            from: 0.0,
            through: 1.0,
            by: 0.05,
            sensitivity: .medium,
            isContinuous: false,
            isHapticFeedbackEnabled: true
        )
        .onChange(of: model.crownVolume) { _, next in
            model.sendVolume(next)
        }
    }
}

private struct WatchSpeakersView: View {
    let model: WatchSessionModel
    private let brand = Color(red: 0.114, green: 0.725, blue: 0.329)

    var body: some View {
        NavigationStack {
            List {
                if model.players.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("No speakers synced yet.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Button("Play Liked Songs") {
                            model.sendPlayLiked()
                        }
                        .tint(brand)
                    }
                } else {
                    ForEach(model.players) { p in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(p.name)
                                .font(.caption.bold())
                                .lineLimit(1)
                            Text(p.protocolBadge)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                            HStack(spacing: 8) {
                                Button {
                                    model.toggleSpeaker(p)
                                } label: {
                                    Image(systemName: p.state == "playing" ? "pause.fill" : "play.fill")
                                }
                                .tint(brand)

                                Button {
                                    model.announceChime(on: p)
                                } label: {
                                    Image(systemName: "megaphone.fill")
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Rooms")
        }
    }
}
