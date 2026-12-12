import CarPlay
import Foundation
import MuseAudio
import MuseCore
import MuseSync

/// Apple CarPlay scene delegate providing a 4-tab browse tree (`Home`, `Library`, `Radio`, `Offline`)
/// backed directly by local SQLite & OfflineDownloadManager for 100% tunnel/dead-zone resilience.
@MainActor
final class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private var interfaceController: CPInterfaceController?

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didConnect interfaceController: CPInterfaceController
    ) {
        self.interfaceController = interfaceController
        configureNowPlayingTemplate()
        let root = buildRootTabBar()
        interfaceController.setRootTemplate(root, animated: true, completion: nil)
    }

    func templateApplicationScene(
        _ templateApplicationScene: CPTemplateApplicationScene,
        didDisconnectInterfaceController interfaceController: CPInterfaceController
    ) {
        self.interfaceController = nil
    }

    private func configureNowPlayingTemplate() {
        let np = CPNowPlayingTemplate.shared
        np.isUpNextButtonEnabled = true
        np.isAlbumArtistButtonEnabled = false

        let heartButton = CPNowPlayingImageButton(image: UIImage(systemName: "heart")!) { _ in
            Task { @MainActor in
                if let track = AppState.shared.player.currentItem?.trackValue {
                    await AppState.shared.toggleLike(track)
                }
            }
        }
        let shuffleButton = CPNowPlayingShuffleButton { _ in
            Task { @MainActor in
                AppState.shared.player.toggleShuffle()
            }
        }
        let repeatButton = CPNowPlayingRepeatButton { _ in
            Task { @MainActor in
                AppState.shared.player.cycleRepeatMode()
            }
        }
        np.updateNowPlayingButtons([heartButton, shuffleButton, repeatButton])
    }

    private func buildRootTabBar() -> CPTabBarTemplate {
        let state = AppState.shared

        // Tab 1: Home (Liked Songs + Recently Added Albums)
        let likedItem = CPListItem(text: "Liked Songs", detailText: "\(state.stats.likedCount) songs")
        likedItem.handler = { [weak self] _, completion in
            Task { @MainActor in
                let liked = state.tracks.filter { state.isTrackLiked($0.fileId) }
                if !liked.isEmpty {
                    state.player.playTracks(liked, startIndex: 0)
                    self?.interfaceController?.pushTemplate(CPNowPlayingTemplate.shared, animated: true, completion: nil)
                }
                completion()
            }
        }
        let recentAlbumItems: [CPListItem] = state.albums.prefix(12).map { album in
            let item = CPListItem(text: album.title, detailText: album.artistName)
            item.handler = { [weak self] _, completion in
                Task { @MainActor in
                    let songs = await state.albumTracks(workId: album.workId)
                    if !songs.isEmpty {
                        state.player.playTracks(songs, startIndex: 0)
                        self?.interfaceController?.pushTemplate(CPNowPlayingTemplate.shared, animated: true, completion: nil)
                    }
                    completion()
                }
            }
            return item
        }
        let homeTab = CPListTemplate(
            title: "Home",
            sections: [
                CPListSection(items: [likedItem], header: "Favorites", sectionIndexTitle: nil),
                CPListSection(items: recentAlbumItems, header: "Recently Added", sectionIndexTitle: nil),
            ]
        )
        homeTab.tabImage = UIImage(systemName: "house.fill")

        // Tab 2: Playlists
        let playlistItems: [CPListItem] = state.playlists.prefix(24).map { pl in
            let item = CPListItem(text: pl.title, detailText: "\(pl.trackCount) songs")
            item.handler = { [weak self] _, completion in
                Task { @MainActor in
                    await state.playPlaylist(pl, startIndex: 0)
                    self?.interfaceController?.pushTemplate(CPNowPlayingTemplate.shared, animated: true, completion: nil)
                    completion()
                }
            }
            return item
        }
        let libraryTab = CPListTemplate(
            title: "Playlists",
            sections: [CPListSection(items: playlistItems)]
        )
        libraryTab.tabImage = UIImage(systemName: "music.note.list")

        // Tab 3: Live Radio
        let radioItems: [CPListItem] = state.radioStations.prefix(24).map { st in
            let item = CPListItem(text: st.name, detailText: st.country ?? "Live Radio")
            item.handler = { [weak self] _, completion in
                Task { @MainActor in
                    state.player.playRadio(st)
                    self?.interfaceController?.pushTemplate(CPNowPlayingTemplate.shared, animated: true, completion: nil)
                    completion()
                }
            }
            return item
        }
        let radioTab = CPListTemplate(
            title: "Radio",
            sections: [CPListSection(items: radioItems)]
        )
        radioTab.tabImage = UIImage(systemName: "dot.radiowaves.left.and.right")

        // Tab 4: Downloaded (Offline Ready)
        let offlineItems: [CPListItem] = state.offlineBundles.map { bundle in
            let item = CPListItem(text: bundle.title, detailText: "\(bundle.fileIds.count) downloaded")
            item.handler = { [weak self] _, completion in
                Task { @MainActor in
                    let downloaded = state.tracks.filter { bundle.fileIds.contains($0.fileId) }
                    if !downloaded.isEmpty {
                        state.player.playTracks(downloaded, startIndex: 0)
                        self?.interfaceController?.pushTemplate(CPNowPlayingTemplate.shared, animated: true, completion: nil)
                    }
                    completion()
                }
            }
            return item
        }
        let offlineTab = CPListTemplate(
            title: "Offline",
            sections: [CPListSection(items: offlineItems)]
        )
        offlineTab.tabImage = UIImage(systemName: "arrow.down.circle.fill")

        return CPTabBarTemplate(templates: [homeTab, libraryTab, radioTab, offlineTab])
    }
}
