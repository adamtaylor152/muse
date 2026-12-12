import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

struct MuseNowPlayingLiveActivity: Widget {
    private let brand = Color(red: 0.114, green: 0.725, blue: 0.329)

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: MuseNowPlayingAttributes.self) { context in
            // Lock Screen / Notification Banner Live Activity
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(brand.opacity(0.24))
                        .frame(width: 48, height: 48)
                    Image(systemName: context.state.isLiveRadio ? "dot.radiowaves.left.and.right" : "waveform")
                        .foregroundStyle(brand)
                        .font(.title3.bold())
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(context.state.title)
                        .font(.subheadline.bold())
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        Text(context.state.artist)
                            .font(.caption)
                            .foregroundStyle(.white.opacity(0.75))
                            .lineLimit(1)
                        if !context.state.qualityBadge.isEmpty {
                            Text(context.state.qualityBadge)
                                .font(.system(size: 9, weight: .bold))
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(brand.opacity(0.25), in: Capsule())
                                .foregroundStyle(brand)
                        }
                    }
                    if !context.state.isLiveRadio {
                        ProgressView(value: context.state.progress)
                            .tint(brand)
                    }
                }

                Spacer()

                HStack(spacing: 10) {
                    Button(intent: TogglePlayPauseIntent()) {
                        Image(systemName: context.state.isPlaying ? "pause.fill" : "play.fill")
                            .font(.subheadline.bold())
                            .foregroundStyle(.black)
                            .frame(width: 32, height: 32)
                            .background(brand, in: Circle())
                    }
                    .buttonStyle(.plain)

                    Button(intent: NextTrackIntent()) {
                        Image(systemName: "forward.fill")
                            .font(.caption.bold())
                            .foregroundStyle(.white)
                            .frame(width: 30, height: 30)
                            .background(.white.opacity(0.16), in: Circle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(14)
            .activityBackgroundTint(Color(red: 0.06, green: 0.07, blue: 0.08))
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: context.state.isLiveRadio ? "dot.radiowaves.left.and.right" : "waveform")
                        .font(.title3)
                        .foregroundStyle(brand)
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.qualityBadge.isEmpty ? "MUSE" : context.state.qualityBadge)
                        .font(.caption2.bold())
                        .foregroundStyle(brand)
                        .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    VStack(spacing: 2) {
                        Text(context.state.title)
                            .font(.subheadline.bold())
                            .lineLimit(1)
                        Text(context.state.artist)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack(spacing: 22) {
                        Button(intent: PreviousTrackIntent()) {
                            Image(systemName: "backward.fill")
                        }
                        .buttonStyle(.plain)

                        Button(intent: TogglePlayPauseIntent()) {
                            Image(systemName: context.state.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                                .font(.title2)
                                .foregroundStyle(brand)
                        }
                        .buttonStyle(.plain)

                        Button(intent: NextTrackIntent()) {
                            Image(systemName: "forward.fill")
                        }
                        .buttonStyle(.plain)
                    }
                    .foregroundStyle(.white)
                    .padding(.top, 4)
                }
            } compactLeading: {
                Image(systemName: context.state.isPlaying ? "waveform" : "music.note")
                    .foregroundStyle(brand)
            } compactTrailing: {
                Text(context.state.isPlaying ? "PLAY" : "PAUSE")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(context.state.isPlaying ? brand : .secondary)
            } minimal: {
                Image(systemName: "waveform")
                    .foregroundStyle(brand)
            }
        }
    }
}
