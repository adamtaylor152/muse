// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MuseMobileKit",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
        .watchOS(.v10),
    ],
    products: [
        .library(name: "MuseCore", targets: ["MuseCore"]),
        .library(name: "MuseSync", targets: ["MuseSync"]),
        .library(name: "MuseAudio", targets: ["MuseAudio"]),
    ],
    targets: [
        .target(
            name: "MuseCore",
            path: "Sources/MuseCore"
        ),
        .target(
            name: "MuseSync",
            dependencies: ["MuseCore"],
            path: "Sources/MuseSync",
            linkerSettings: [.linkedLibrary("sqlite3")]
        ),
        .target(
            name: "MuseAudio",
            dependencies: ["MuseCore"],
            path: "Sources/MuseAudio"
        ),
        .testTarget(
            name: "MuseCoreTests",
            dependencies: ["MuseCore"],
            path: "Tests/MuseCoreTests"
        ),
        .testTarget(
            name: "MuseSyncTests",
            dependencies: ["MuseCore", "MuseSync"],
            path: "Tests/MuseSyncTests"
        ),
        .testTarget(
            name: "MuseAudioTests",
            dependencies: ["MuseCore", "MuseAudio"],
            path: "Tests/MuseAudioTests"
        ),
    ]
)
