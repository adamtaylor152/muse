import MuseCore
import MuseSync
import SwiftUI

struct SearchView: View {
    @Environment(AppState.self) private var appState
    @State private var query = ""
    @State private var results = LocalSearchResults(tracks: [], albums: [], artists: [], playlists: [], radioStations: [])

    var body: some View {
        NavigationStack {
            List {
                if query.trimmingCharacters(in: .whitespaces).isEmpty {
                    Section("Instant Offline Search") {
                        Text("Search \(appState.stats.totalTracks) synced tracks, \(appState.stats.totalAlbums) albums, playlists, and saved radio stations instantly with SQLite FTS5 — even in Airplane Mode.")
                            .font(.subheadline)
                            .foregroundStyle(MuseTheme.secondaryText)
                    }
                } else {
                    if !results.tracks.isEmpty {
                        Section("Tracks") {
                            ForEach(Array(results.tracks.enumerated()), id: \.element.id) { idx, track in
                                TrackRowView(track: track) {
                                    appState.player.playTracks(results.tracks, startIndex: idx)
                                }
                                .listRowBackground(MuseTheme.surface)
                            }
                        }
                    }
                    if !results.albums.isEmpty {
                        Section("Albums") {
                            ForEach(results.albums) { album in
                                NavigationLink {
                                    AlbumDetailView(album: album)
                                } label: {
                                    HStack(spacing: 12) {
                                        ArtworkView(urlString: album.coverUrl, seed: album.workId, size: 46, cornerRadius: 8)
                                        VStack(alignment: .leading) {
                                            Text(album.title).font(.subheadline.weight(.semibold))
                                            Text(album.artistName).font(.caption).foregroundStyle(MuseTheme.secondaryText)
                                        }
                                    }
                                }
                                .listRowBackground(MuseTheme.surface)
                            }
                        }
                    }
                    if !results.playlists.isEmpty {
                        Section("Playlists") {
                            ForEach(results.playlists) { pl in
                                NavigationLink {
                                    PlaylistDetailView(playlist: pl)
                                } label: {
                                    HStack(spacing: 12) {
                                        ArtworkView(urlString: pl.coverUrl, seed: pl.id, size: 46, cornerRadius: 8)
                                        VStack(alignment: .leading) {
                                            Text(pl.title).font(.subheadline.weight(.semibold))
                                            Text("\(pl.trackCount) songs").font(.caption).foregroundStyle(MuseTheme.secondaryText)
                                        }
                                    }
                                }
                                .listRowBackground(MuseTheme.surface)
                            }
                        }
                    }
                    if !results.radioStations.isEmpty {
                        Section("Saved Radio") {
                            ForEach(results.radioStations) { st in
                                Button {
                                    appState.player.playRadio(st)
                                } label: {
                                    HStack {
                                        Label(st.name, systemImage: "dot.radiowaves.left.and.right")
                                        Spacer()
                                        QualityBadgePill(text: "LIVE", isLossless: true)
                                    }
                                }
                                .listRowBackground(MuseTheme.surface)
                            }
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(MuseTheme.background.ignoresSafeArea())
            .navigationTitle("Search")
            .searchable(text: $query, prompt: "Songs, artists, albums, playlists…")
            .onChange(of: query) { _, newValue in
                Task {
                    results = await appState.searchLocal(query: newValue)
                }
            }
        }
    }
}
