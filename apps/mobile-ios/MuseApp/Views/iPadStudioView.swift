import MuseAudio
import MuseCore
import SwiftUI

/// Adaptive 3-Column iPadOS Studio mirroring Muse Web Studio:
/// Left Library Sidebar | Center Stage | Right Contextual Inspector (Now Playing / Lyrics / Queue / Devices)
/// plus a persistent Spotify-style bottom player dock & keyboard shortcuts.
struct iPadStudioView: View {
    @Environment(AppState.self) private var appState
    @State private var selection: SidebarDestination? = .home
    @State private var inspectorTab: InspectorTab = .nowPlaying
    @State private var showInspector = true
    @State private var showDevices = false

    enum SidebarDestination: Hashable {
        case home
        case search
        case library
        case radio
        case downloads
        case playlist(String)
    }

    enum InspectorTab: String, CaseIterable {
        case nowPlaying = "Playing"
        case lyrics = "Lyrics"
        case queue = "Queue"
    }

    var body: some View {
        @Bindable var state = appState

        VStack(spacing: 0) {
            NavigationSplitView {
                List(selection: $selection) {
                    Section("Muse Music") {
                        Label("Home", systemImage: "house.fill").tag(SidebarDestination.home)
                        Label("Search", systemImage: "magnifyingglass").tag(SidebarDestination.search)
                        Label("Your Library", systemImage: "square.stack.fill").tag(SidebarDestination.library)
                        Label("Live Radio", systemImage: "dot.radiowaves.left.and.right").tag(SidebarDestination.radio)
                        Label("Downloads (\(appState.offlineBundles.count))", systemImage: "arrow.down.circle.fill")
                            .tag(SidebarDestination.downloads)
                    }
                    Section("Playlists") {
                        ForEach(appState.playlists) { pl in
                            Label(pl.title, systemImage: pl.pinned ? "pin.fill" : "music.note.list")
                                .tag(SidebarDestination.playlist(pl.id))
                        }
                    }
                }
                .navigationTitle("Muse Studio")
            } detail: {
                HStack(spacing: 0) {
                    // Center Stage
                    Group {
                        switch selection ?? .home {
                        case .home:
                            HomeView(onOpenLibraryTab: { selection = .library })
                        case .search:
                            SearchView()
                        case .library:
                            LibraryView()
                        case .radio:
                            RadioView()
                        case .downloads:
                            AudioSettingsAndDownloadsView()
                        case .playlist(let id):
                            if let pl = appState.playlists.first(where: { $0.id == id }) {
                                PlaylistDetailView(playlist: pl)
                            } else {
                                HomeView(onOpenLibraryTab: { selection = .library })
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    // Right Contextual Panel (Column 3)
                    if showInspector {
                        Divider().overlay(.white.opacity(0.08))
                        VStack(spacing: 0) {
                            Picker("Inspector", selection: $inspectorTab) {
                                ForEach(InspectorTab.allCases, id: \.self) { t in
                                    Text(t.rawValue).tag(t)
                                }
                            }
                            .pickerStyle(.segmented)
                            .padding(12)

                            switch inspectorTab {
                            case .nowPlaying:
                                iPadInspectorNowPlaying()
                            case .lyrics:
                                LyricsSheetView()
                            case .queue:
                                iPadInlineQueue()
                            }
                        }
                        .frame(width: 330)
                        .background(MuseTheme.surface)
                    }
                }
            }

            // Persistent Bottom Spotify-Style Player Bar
            iPadBottomPlayerDock(
                showInspector: $showInspector,
                showDevices: $showDevices
            )
        }
        .background(MuseTheme.background.ignoresSafeArea())
        .sheet(isPresented: $state.nowPlayingPresented) { NowPlayingSheet() }
        .sheet(isPresented: $showDevices) { DevicesAndJamSheet() }
    }
}

private struct iPadInspectorNowPlaying: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        let player = appState.player
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let item = player.currentItem {
                    ArtworkView(urlString: item.coverUrl, seed: item.id, size: 280, cornerRadius: 16)
                        .frame(maxWidth: .infinity)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item.title).font(.title3.bold())
                        Text(item.subtitle).font(.subheadline).foregroundStyle(MuseTheme.secondaryText)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Signal Path").font(.caption.bold()).foregroundStyle(MuseTheme.brand)
                        LabeledContent("Source", value: player.signalPath.sourceLabel)
                        LabeledContent("Transport", value: player.signalPath.transportLabel)
                        LabeledContent("Loudness", value: player.signalPath.loudnessLabel)
                        LabeledContent("EQ", value: player.signalPath.eqLabel)
                        LabeledContent("Output", value: player.signalPath.outputRouteLabel)
                    }
                    .font(.caption)
                    .padding(12)
                    .background(MuseTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 12))
                } else {
                    Text("Select a track, album, or radio station to start listening.")
                        .font(.subheadline)
                        .foregroundStyle(MuseTheme.secondaryText)
                        .padding(.top, 40)
                }
            }
            .padding(16)
        }
    }
}

private struct iPadInlineQueue: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        List {
            ForEach(Array(appState.player.queue.enumerated()), id: \.offset) { idx, item in
                HStack(spacing: 10) {
                    ArtworkView(urlString: item.coverUrl, seed: item.id, size: 36, cornerRadius: 6)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(idx == appState.player.currentIndex ? MuseTheme.brand : .white)
                            .lineLimit(1)
                        Text(item.subtitle).font(.caption2).foregroundStyle(MuseTheme.secondaryText).lineLimit(1)
                    }
                }
                .contentShape(Rectangle())
                .onTapGesture { appState.player.jumpToQueueIndex(idx) }
                .listRowBackground(MuseTheme.surface)
            }
        }
        .scrollContentBackground(.hidden)
    }
}

private struct iPadBottomPlayerDock: View {
    @Environment(AppState.self) private var appState
    @Binding var showInspector: Bool
    @Binding var showDevices: Bool

    var body: some View {
        let player = appState.player
        let item = player.currentItem
        HStack(spacing: 18) {
            HStack(spacing: 12) {
                ArtworkView(urlString: item?.coverUrl, seed: item?.id ?? "idle", size: 48, cornerRadius: 8)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item?.title ?? "Muse Music").font(.subheadline.weight(.semibold)).lineLimit(1)
                    Text(item?.subtitle ?? "Ready").font(.caption).foregroundStyle(MuseTheme.secondaryText).lineLimit(1)
                }
            }
            .frame(width: 240, alignment: .leading)
            .onTapGesture { if item != nil { appState.nowPlayingPresented = true } }

            Spacer()

            HStack(spacing: 20) {
                Button { player.previousTrack() } label: { Image(systemName: "backward.fill") }
                    .keyboardShortcut(.leftArrow, modifiers: .command)
                Button { player.togglePlayPause() } label: {
                    Image(systemName: player.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                        .font(.system(size: 36))
                }
                .keyboardShortcut(.space, modifiers: [])
                Button { player.nextTrack(manual: true) } label: { Image(systemName: "forward.fill") }
                    .keyboardShortcut(.rightArrow, modifiers: .command)
            }
            .foregroundStyle(.white)

            Spacer()

            HStack(spacing: 14) {
                Button { showDevices = true } label: {
                    Label("Speakers", systemImage: "hifispeaker.2")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button { showInspector.toggle() } label: {
                    Image(systemName: "sidebar.right")
                        .foregroundStyle(showInspector ? MuseTheme.brand : .white)
                }
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(MuseTheme.surfaceElevated)
        .overlay(alignment: .top) { Divider().overlay(.white.opacity(0.1)) }
    }
}
