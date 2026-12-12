import AppIntents
import MuseCore
import SwiftUI
import WidgetKit

struct MuseWidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: SharedNowPlayingSnapshot?
}

struct MuseWidgetProvider: TimelineProvider {
    func placeholder(in context: Context) -> MuseWidgetEntry {
        MuseWidgetEntry(
            date: Date(),
            snapshot: SharedNowPlayingSnapshot(
                title: "Midnight City",
                artist: "M83",
                album: "Hurry Up, We're Dreaming",
                qualityBadge: "FLAC 24/96",
                isPlaying: true,
                currentTimeSec: 84,
                durationSec: 243
            )
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (MuseWidgetEntry) -> Void) {
        let entry = MuseWidgetEntry(date: Date(), snapshot: MuseAppGroup.loadNowPlaying())
        completion(entry)
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<MuseWidgetEntry>) -> Void) {
        let entry = MuseWidgetEntry(date: Date(), snapshot: MuseAppGroup.loadNowPlaying())
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
        completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
    }
}

struct MuseNowPlayingWidget: Widget {
    let kind: String = "MuseNowPlayingWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: MuseWidgetProvider()) { entry in
            MuseWidgetEntryView(entry: entry)
                .containerBackground(for: .widget) {
                    LinearGradient(
                        colors: [Color(red: 0.08, green: 0.14, blue: 0.10), Color(red: 0.04, green: 0.04, blue: 0.05)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                }
        }
        .configurationDisplayName("Muse Now Playing")
        .description("Control your home music library right from the Home Screen or Lock Screen.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular])
    }
}

private struct MuseWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: MuseWidgetEntry

    private let brand = Color(red: 0.114, green: 0.725, blue: 0.329)

    var body: some View {
        switch family {
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: entry.snapshot?.isPlaying == true ? "waveform" : "music.note")
                    .font(.title3.bold())
            }
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 2) {
                Label("Muse Music", systemImage: "music.note")
                    .font(.caption2.bold())
                Text(entry.snapshot?.title ?? "Ready to play")
                    .font(.caption.bold())
                    .lineLimit(1)
                Text(entry.snapshot?.artist ?? "Tap to open")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        case .systemSmall:
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Image(systemName: "waveform.circle.fill")
                        .font(.title2)
                        .foregroundStyle(brand)
                    Spacer()
                    if let badge = entry.snapshot?.qualityBadge, !badge.isEmpty {
                        Text(badge)
                            .font(.system(size: 9, weight: .bold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(brand.opacity(0.2), in: Capsule())
                            .foregroundStyle(brand)
                    }
                }
                Spacer()
                Text(entry.snapshot?.title ?? "Muse Music")
                    .font(.subheadline.bold())
                    .foregroundStyle(.white)
                    .lineLimit(1)
                Text(entry.snapshot?.artist ?? "Tap to start listening")
                    .font(.caption2)
                    .foregroundStyle(.white.opacity(0.7))
                    .lineLimit(1)
                HStack(spacing: 12) {
                    Button(intent: TogglePlayPauseIntent()) {
                        Image(systemName: entry.snapshot?.isPlaying == true ? "pause.fill" : "play.fill")
                            .font(.caption.bold())
                            .foregroundStyle(.black)
                            .frame(width: 28, height: 28)
                            .background(brand, in: Circle())
                    }
                    .buttonStyle(.plain)

                    Button(intent: NextTrackIntent()) {
                        Image(systemName: "forward.fill")
                            .font(.caption.bold())
                            .foregroundStyle(.white)
                            .frame(width: 28, height: 28)
                            .background(.white.opacity(0.14), in: Circle())
                    }
                    .buttonStyle(.plain)
                }
            }
        default:
            HStack(spacing: 14) {
                ZStack {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(brand.opacity(0.22))
                        .frame(width: 74, height: 74)
                    Image(systemName: entry.snapshot?.isLiveRadio == true ? "dot.radiowaves.left.and.right" : "music.note")
                        .font(.system(size: 28, weight: .semibold))
                        .foregroundStyle(brand)
                }

                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(entry.snapshot?.qualityBadge.isEmpty == false ? entry.snapshot!.qualityBadge : "MUSE MUSIC")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(brand)
                        Spacer()
                        if let route = entry.snapshot?.activeRoute {
                            Text(route)
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.6))
                        }
                    }
                    Text(entry.snapshot?.title ?? "Nothing Playing")
                        .font(.headline)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Text(entry.snapshot?.artist ?? "Open Muse Music or ask Siri")
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.72))
                        .lineLimit(1)

                    HStack(spacing: 14) {
                        Button(intent: PreviousTrackIntent()) {
                            Image(systemName: "backward.fill")
                                .foregroundStyle(.white.opacity(0.85))
                        }
                        .buttonStyle(.plain)

                        Button(intent: TogglePlayPauseIntent()) {
                            Image(systemName: entry.snapshot?.isPlaying == true ? "pause.circle.fill" : "play.circle.fill")
                                .font(.title2)
                                .foregroundStyle(brand)
                        }
                        .buttonStyle(.plain)

                        Button(intent: NextTrackIntent()) {
                            Image(systemName: "forward.fill")
                                .foregroundStyle(.white.opacity(0.85))
                        }
                        .buttonStyle(.plain)

                        Spacer()

                        Button(intent: PlayLikedSongsIntent()) {
                            Image(systemName: "heart.fill")
                                .font(.caption)
                                .foregroundStyle(brand)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.top, 2)
                }
            }
        }
    }
}
