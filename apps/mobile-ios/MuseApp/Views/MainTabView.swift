import MuseAudio
import MuseCore
import SwiftUI

struct MainTabView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var selectedTab = 0
    @State private var showDevices = false

    var body: some View {
        if horizontalSizeClass == .regular {
            iPadStudioView()
        } else {
            compactPhoneLayout
        }
    }

    private var compactPhoneLayout: some View {
        @Bindable var state = appState

        return ZStack(alignment: .bottom) {
            TabView(selection: $selectedTab) {
                HomeView(onOpenLibraryTab: { selectedTab = 2 })
                    .tabItem { Label("Home", systemImage: "house.fill") }
                    .tag(0)

                SearchView()
                    .tabItem { Label("Search", systemImage: "magnifyingglass") }
                    .tag(1)

                LibraryView()
                    .tabItem { Label("Library", systemImage: "square.stack.fill") }
                    .tag(2)

                RadioView()
                    .tabItem { Label("Radio", systemImage: "dot.radiowaves.left.and.right") }
                    .tag(3)

                AudioSettingsAndDownloadsView()
                    .tabItem { Label("Downloads", systemImage: "arrow.down.circle.fill") }
                    .tag(4)
            }

            if let current = appState.player.currentItem {
                SwipeableMiniPlayer(item: current, onOpenDevices: { showDevices = true })
                    .padding(.horizontal, 10)
                    .padding(.bottom, 54)
            }
        }
        .sheet(isPresented: $state.nowPlayingPresented) {
            NowPlayingSheet()
        }
        .sheet(isPresented: $showDevices) {
            DevicesAndJamSheet()
        }
    }
}

private struct SwipeableMiniPlayer: View {
    @Environment(AppState.self) private var appState
    let item: PlayableItem
    let onOpenDevices: () -> Void
    @State private var dragX: CGFloat = 0

    var body: some View {
        let accent = MuseTheme.accentColor(for: item.subtitle + item.title)
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                ArtworkView(urlString: item.coverUrl, seed: item.id, size: 42, cornerRadius: 8)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text(item.subtitle)
                        .font(.caption)
                        .foregroundStyle(MuseTheme.secondaryText)
                        .lineLimit(1)
                }
                Spacer()
                Button(action: onOpenDevices) {
                    Image(systemName: "hifispeaker.2")
                        .foregroundStyle(appState.activeJam != nil ? MuseTheme.brand : .white.opacity(0.8))
                        .font(.system(size: 16))
                }
                .buttonStyle(.plain)
                if let track = item.trackValue {
                    Button {
                        Task { await appState.toggleLike(track) }
                    } label: {
                        Image(systemName: appState.isTrackLiked(track.fileId) ? "heart.fill" : "heart")
                            .foregroundStyle(appState.isTrackLiked(track.fileId) ? MuseTheme.brand : .white.opacity(0.8))
                            .font(.system(size: 18))
                    }
                    .buttonStyle(.plain)
                }
                Button {
                    appState.player.togglePlayPause()
                } label: {
                    Image(systemName: appState.player.isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 20, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 34, height: 34)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            // Thin hairline progress bar
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(.white.opacity(0.12))
                    Rectangle()
                        .fill(item.isLiveRadio ? MuseTheme.brand : .white)
                        .frame(width: item.isLiveRadio ? geo.size.width : geo.size.width * appState.player.progress)
                }
            }
            .frame(height: 2)
        }
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(MuseTheme.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(accent.opacity(0.22))
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .shadow(color: .black.opacity(0.45), radius: 14, y: 6)
        .offset(x: dragX * 0.35)
        .onTapGesture {
            appState.nowPlayingPresented = true
        }
        .gesture(
            DragGesture(minimumDistance: 20)
                .onChanged { value in
                    if abs(value.translation.width) > abs(value.translation.height) {
                        dragX = value.translation.width
                    }
                }
                .onEnded { value in
                    if value.translation.height < -40 {
                        appState.nowPlayingPresented = true
                    } else if value.translation.width < -65 {
                        appState.player.nextTrack(manual: true)
                    } else if value.translation.width > 65 {
                        appState.player.previousTrack()
                    }
                    withAnimation(.spring(duration: 0.25)) { dragX = 0 }
                }
        )
    }
}
