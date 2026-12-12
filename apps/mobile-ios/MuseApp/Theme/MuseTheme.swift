import Foundation
import MuseCore
import SwiftUI

enum MuseTheme {
    static let background = Color(red: 0.04, green: 0.045, blue: 0.06)
    static let surface = Color(red: 0.09, green: 0.10, blue: 0.13)
    static let surfaceElevated = Color(red: 0.13, green: 0.145, blue: 0.185)
    static let brand = Color(red: 0.22, green: 0.85, blue: 0.56)
    static let hiResGold = Color(red: 0.98, green: 0.78, blue: 0.28)
    static let sweetFadeCyan = Color(red: 0.25, green: 0.84, blue: 0.96)
    static let secondaryText = Color.white.opacity(0.65)

    /// Deterministic rich ambient accent color derived from a track/album seed for OLED gradients.
    static func accentColor(for seed: String) -> Color {
        var hash: UInt64 = 5381
        for byte in seed.utf8 {
            hash = ((hash << 5) &+ hash) &+ UInt64(byte)
        }
        let hue = Double(hash % 360) / 360.0
        return Color(hue: hue, saturation: 0.68, brightness: 0.62)
    }

    static func formatClock(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds >= 0 else { return "0:00" }
        let total = Int(seconds)
        return String(format: "%d:%02d", total / 60, total % 60)
    }
}

struct ArtworkView: View {
    let urlString: String?
    let seed: String
    let size: CGFloat
    var cornerRadius: CGFloat = 10

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [MuseTheme.accentColor(for: seed).opacity(0.85), MuseTheme.surfaceElevated],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            Image(systemName: "music.note")
                .font(.system(size: size * 0.34, weight: .semibold))
                .foregroundStyle(.white.opacity(0.75))

            if let urlString, let url = URL(string: urlString) {
                AsyncImage(url: url) { phase in
                    if case .success(let image) = phase {
                        image
                            .resizable()
                            .scaledToFill()
                    }
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }
}

struct QualityBadgePill: View {
    let text: String
    var isHiRes: Bool = false
    var isLossless: Bool = false

    var body: some View {
        Text(text)
            .font(.system(size: 10, weight: .bold, design: .rounded))
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .foregroundStyle(isHiRes ? MuseTheme.hiResGold : isLossless ? MuseTheme.brand : .white.opacity(0.8))
            .background(
                Capsule()
                    .fill((isHiRes ? MuseTheme.hiResGold : isLossless ? MuseTheme.brand : .white).opacity(0.14))
            )
    }
}
