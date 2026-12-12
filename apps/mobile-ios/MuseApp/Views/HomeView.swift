import MuseCore
import SwiftUI

struct HomeView: View {
    @Environment(AppState.self) private var appState
    let onOpenLibraryTab: () -> Void

    private var greeting: String {
        let hour = Calendar.current.component(.hour, from: Date())
        if hour < 12 { return "Good morning" }
        if hour < 18 { return "Good afternoon" }
        return "Good evening"
    }

    private let quickCols = [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    // Header + Fidelity & Route Badges
                    HStack(alignment: .center) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(greeting)
                                .font(.title.bold())
                            HStack(spacing: 6) {
                                QualityBadgePill(
                                    text: appState.activeRoute.rawValue.uppercased(),
                                    isLossless: appState.activeRoute == .lan
                                )
                                QualityBadgePill(
                                    text: "\(appState.stats.losslessPercent)% Lossless",
                                    isLossless: true
                                )
                                if appState.stats.hiResTracks > 0 {
                                    QualityBadgePill(text: "✦ \(appState.stats.hiResTracks) Hi-Res", isHiRes: true)
                                }
                            }
                        }
                        Spacer()
                        Button {
                            Task { await appState.syncNow() }
                        } label: {
                            if appState.isSyncing {
                                ProgressView()
                            } else {
                                Image(systemName: "arrow.triangle.2.circlepath")
                                    .font(.title3)
                            }
                        }
                        .accessibilityLabel("Sync library")
                    }

                    // 6-Tile Spotify-Style Quick-Access Grid
                    LazyVGrid(columns: quickCols, spacing: 10) {
                        QuickAccessTile(
                            title: "Liked Songs",
                            coverUrl: nil,
                            seed: "liked",
                            isLikedTile: true
                        ) {
                            let likedTracks = appState.tracks.filter { appState.isTrackLiked($0.fileId) }
                            if !likedTracks.isEmpty {
                                appState.player.playTracks(likedTracks, startIndex: 0)
                            } else {
                                onOpenLibraryTab()
                            }
                        }

                        ForEach(appState.playlists.prefix(3)) { pl in
                            QuickAccessTile(title: pl.title, coverUrl: pl.coverUrl, seed: pl.id, isLikedTile: false) {
                                Task { await appState.playPlaylist(pl) }
                            }
                        }

                        ForEach(appState.albums.prefix(max(0, 5 - min(3, appState.playlists.count)))) { album in
                            QuickAccessTile(title: album.title, coverUrl: album.coverUrl, seed: album.workId, isLikedTile: false) {
                                Task {
                                    let songs = await appState.albumTracks(workId: album.workId)
                                    if !songs.isEmpty { appState.player.playTracks(songs, startIndex: 0) }
                                }
                            }
                        }
                    }

                    // Recently Added Albums Shelf
                    if !appState.albums.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Recently Added Albums")
                                .font(.title3.bold())
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 14) {
                                    ForEach(appState.albums.prefix(16)) { album in
                                        NavigationLink {
                                            AlbumDetailView(album: album)
                                        } label: {
                                            VStack(alignment: .leading, spacing: 6) {
                                                ArtworkView(urlString: album.coverUrl, seed: album.workId, size: 142, cornerRadius: 12)
                                                Text(album.title)
                                                    .font(.subheadline.weight(.semibold))
                                                    .lineLimit(1)
                                                    .foregroundStyle(.white)
                                                Text(album.artistName)
                                                    .font(.caption)
                                                    .lineLimit(1)
                                                    .foregroundStyle(MuseTheme.secondaryText)
                                            }
                                            .frame(width: 142)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                    }

                    // Recently Added Tracks
                    if !appState.tracks.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text("Jump Back In")
                                    .font(.title3.bold())
                                Spacer()
                                Button("Play All") {
                                    appState.player.playTracks(Array(appState.tracks.prefix(50)), startIndex: 0)
                                }
                                .font(.subheadline.weight(.semibold))
                            }
                            LazyVStack(spacing: 8) {
                                ForEach(Array(appState.tracks.prefix(15).enumerated()), id: \.element.id) { idx, track in
                                    TrackRowView(track: track) {
                                        appState.player.playTracks(Array(appState.tracks.prefix(50)), startIndex: idx)
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 120)
            }
            .background(MuseTheme.background.ignoresSafeArea())
            .refreshable {
                await appState.syncNow()
            }
            .navigationTitle("Muse Music")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

private struct QuickAccessTile: View {
    let title: String
    let coverUrl: String?
    let seed: String
    let isLikedTile: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if isLikedTile {
                    ZStack {
                        LinearGradient(colors: [.purple, MuseTheme.brand], startPoint: .topLeading, endPoint: .bottomTrailing)
                        Image(systemName: "heart.fill")
                            .foregroundStyle(.white)
                            .font(.system(size: 18, weight: .bold))
                    }
                    .frame(width: 52, height: 52)
                } else {
                    ArtworkView(urlString: coverUrl, seed: seed, size: 52, cornerRadius: 0)
                }
                Text(title)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 4)
            }
            .frame(height: 52)
            .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}
