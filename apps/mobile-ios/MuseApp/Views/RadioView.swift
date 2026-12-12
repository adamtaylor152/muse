import MuseCore
import SwiftUI

struct RadioView: View {
    @Environment(AppState.self) private var appState
    @State private var query = ""
    @State private var selectedTag: String?
    @State private var directory: [RadioDirectoryStationDto] = []
    @State private var loading = false

    private let tags = ["lofi", "jazz", "ambient", "electronic", "indie", "classical", "rock", "chillout"]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !appState.radioStations.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Saved Stations").font(.title3.bold())
                            ForEach(appState.radioStations) { st in
                                HStack(spacing: 12) {
                                    ArtworkView(urlString: st.favicon, seed: st.id, size: 44, cornerRadius: 8)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(st.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                                        Text([st.country, st.codec].compactMap { $0 }.joined(separator: " · "))
                                            .font(.caption)
                                            .foregroundStyle(MuseTheme.secondaryText)
                                    }
                                    Spacer()
                                    Button {
                                        appState.player.playRadio(st)
                                    } label: {
                                        Image(systemName: "play.circle.fill")
                                            .font(.title2)
                                            .foregroundStyle(MuseTheme.brand)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(10)
                                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                            }
                        }
                    }

                    // Worldwide Radio Browser Directory
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Discover Worldwide Radio").font(.title3.bold())
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(tags, id: \.self) { tag in
                                    Button {
                                        selectedTag = (selectedTag == tag) ? nil : tag
                                        Task { await loadDirectory() }
                                    } label: {
                                        Text("#\(tag)")
                                            .font(.caption.weight(.semibold))
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 6)
                                            .foregroundStyle(selectedTag == tag ? .black : .white)
                                            .background(Capsule().fill(selectedTag == tag ? MuseTheme.brand : MuseTheme.surface))
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }

                        if loading {
                            ProgressView().frame(maxWidth: .infinity).padding()
                        } else {
                            ForEach(directory) { st in
                                let isSaved = appState.radioStations.contains(where: { $0.streamUrl == st.streamUrl })
                                HStack(spacing: 12) {
                                    ArtworkView(urlString: st.favicon, seed: st.stationUuid, size: 44, cornerRadius: 8)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(st.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                                        Text([st.country, st.codec.map { c in st.bitrate.map { "\(c) \($0)k" } ?? c }].compactMap { $0 }.joined(separator: " · "))
                                            .font(.caption)
                                            .foregroundStyle(MuseTheme.secondaryText)
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                    Button {
                                        Task { await appState.toggleSaveRadioStation(st) }
                                    } label: {
                                        Image(systemName: isSaved ? "star.fill" : "star")
                                            .foregroundStyle(isSaved ? MuseTheme.hiResGold : .white.opacity(0.6))
                                    }
                                    .buttonStyle(.plain)
                                    Button {
                                        let dto = SyncRadioStationDto(
                                            id: st.stationUuid,
                                            stationUuid: st.stationUuid,
                                            name: st.name,
                                            streamUrl: st.streamUrl,
                                            proxyUrl: "",
                                            favicon: st.favicon,
                                            country: st.country,
                                            tags: st.tags,
                                            codec: st.codec,
                                            bitrate: st.bitrate,
                                            createdAt: "",
                                            updatedAt: ""
                                        )
                                        appState.player.playRadio(dto)
                                    } label: {
                                        Image(systemName: "play.circle.fill")
                                            .font(.title2)
                                            .foregroundStyle(MuseTheme.brand)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(10)
                                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                            }
                        }
                    }
                }
                .padding(16)
                .padding(.bottom, 120)
            }
            .background(MuseTheme.background.ignoresSafeArea())
            .navigationTitle("Live Radio")
            .searchable(text: $query, prompt: "Search 40,000+ worldwide radio stations…")
            .onSubmit(of: .search) {
                Task { await loadDirectory() }
            }
            .task {
                if directory.isEmpty { await loadDirectory() }
            }
        }
    }

    private func loadDirectory() async {
        loading = true
        defer { loading = false }
        directory = (try? await appState.apiClient.searchRadioDirectory(query: query, tag: selectedTag)) ?? []
    }
}
