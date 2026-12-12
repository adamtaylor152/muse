import SwiftUI
import WidgetKit

@main
struct MuseWidgetsBundle: WidgetBundle {
    var body: some Widget {
        MuseNowPlayingWidget()
        MuseNowPlayingLiveActivity()
    }
}
