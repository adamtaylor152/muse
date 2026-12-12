import SwiftUI

@main
struct MuseMusicApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var appState = AppState.shared

    var body: some Scene {
        WindowGroup {
            Group {
                if appState.isSignedIn {
                    MainTabView()
                } else {
                    OnboardingView()
                }
            }
            .environment(appState)
            .preferredColorScheme(.dark)
            .tint(MuseTheme.brand)
            .task {
                await appState.bootstrap()
            }
            .onChange(of: scenePhase) { _, next in
                if next == .active {
                    appState.consumePendingWidgetCommand()
                }
            }
            .onOpenURL { url in
                appState.handleDeepLink(url)
            }
            .overlay(alignment: .top) {
                if let toast = appState.toastMessage {
                    Text(toast)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .background(.ultraThinMaterial, in: Capsule())
                        .overlay(Capsule().stroke(.white.opacity(0.14), lineWidth: 1))
                        .padding(.top, 8)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.spring(duration: 0.28), value: appState.toastMessage)
        }
    }
}
