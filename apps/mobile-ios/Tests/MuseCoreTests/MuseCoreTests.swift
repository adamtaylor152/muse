import Foundation
import MuseCore
import XCTest

private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class MuseCoreTests: XCTestCase {
    private func fixturesDirectory() -> URL {
        // Resolve packages/music-protocol/fixtures relative to this test file
        let thisFile = URL(fileURLWithPath: #filePath)
        return thisFile
            .deletingLastPathComponent() // MuseCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // mobile-ios
            .deletingLastPathComponent() // apps
            .deletingLastPathComponent() // repo root
            .appendingPathComponent("packages/music-protocol/fixtures")
    }

    private func decodeFixture<T: Decodable>(_ type: T.Type, filename: String) throws -> T {
        let url = fixturesDirectory().appendingPathComponent(filename)
        let data = try Data(contentsOf: url)
        return try JSONDecoder().decode(type, from: data)
    }

    func testGoldenFixturesDecodeCleanlyFromSharedMusicProtocol() throws {
        let discovery = try decodeFixture(ServerDiscoveryInfo.self, filename: "server-discovery.json")
        XCTAssertEqual(discovery.protocolVersion, MuseProtocol.version)
        XCTAssertEqual(discovery.serverId, "muse-srv-0194b1e0")
        XCTAssertTrue(discovery.authRequired)

        let session = try decodeFixture(MobileAuthSessionResponse.self, filename: "mobile-auth-session.json")
        XCTAssertEqual(session.platform, .ios)
        XCTAssertEqual(session.user?.username, "adam")

        let sync = try decodeFixture(MusicDeltaSyncResponse.self, filename: "delta-sync-page.json")
        XCTAssertEqual(sync.tracks.count, 1)
        XCTAssertEqual(sync.tracks[0].title, "Midnight City")
        XCTAssertTrue(sync.tracks[0].hiRes)
        XCTAssertEqual(sync.tracks[0].qualityBadge, "24/96 FLAC")
        XCTAssertEqual(sync.tracks[0].analysis?.introEndSec, 8.4)
        XCTAssertEqual(sync.tombstones[0].entityType, .like)

        let manifest = try decodeFixture(BatchOfflineManifestResponse.self, filename: "batch-offline-manifest.json")
        XCTAssertEqual(manifest.totalUniqueTracks, 1)
        XCTAssertEqual(manifest.format, .aac)

        let tree = try decodeFixture(AutomotiveTreeResponse.self, filename: "automotive-tree.json")
        XCTAssertEqual(tree.parentId, "root")
        XCTAssertGreaterThanOrEqual(tree.nodes.count, 4)
    }

    func testPairingURIRoundTripAndValidation() {
        let payload = MobilePairingPayload(
            code: "abcd-1234",
            lanUrl: "http://192.168.1.50:4000/",
            publicUrl: "https://music.example.com/",
            serverName: "Home Muse",
            serverId: "muse-srv-01"
        )
        let uri = PairingURIParser.build(payload)
        XCTAssertNotNil(uri)
        let parsed = PairingURIParser.parse(uri!)
        XCTAssertEqual(parsed?.code, "ABCD-1234")
        XCTAssertEqual(parsed?.lanUrl, "http://192.168.1.50:4000")
        XCTAssertEqual(parsed?.publicUrl, "https://music.example.com")
        XCTAssertEqual(parsed?.serverName, "Home Muse")
        XCTAssertEqual(parsed?.serverId, "muse-srv-01")

        // Rejects invalid schemes, embedded credentials, and short codes
        XCTAssertNil(PairingURIParser.parse("https://example.com/pair?code=ABCD1234&lan=http://192.168.1.50:4000"))
        XCTAssertNil(PairingURIParser.parse("musemusic://pair?code=ABC&lan=http://192.168.1.50:4000"))
        XCTAssertNil(PairingURIParser.parse("musemusic://pair?code=ABCD1234&lan=http://user:pass@192.168.1.50:4000"))
    }

    func testEnhancedElrcKaraokeAndOffsetParsing() {
        let raw = """
        [offset:-250]
        [00:12.50]<00:12.50>Waiting <00:13.20>in <00:13.60>a <00:14.00>car
        [00:16.00]Waiting for a ride in the dark
        """
        XCTAssertEqual(LyricsParser.parseOffsetMs(raw), -250)
        let lines = LyricsParser.parse(raw)
        XCTAssertEqual(lines.count, 2)
        XCTAssertEqual(lines[0].text, "Waiting in a car")
        XCTAssertEqual(lines[0].words?.count, 4)
        XCTAssertEqual(lines[0].words?.first?.timeSec, 12.5)
        XCTAssertEqual(lines[0].words?.last?.endSec, 16.0)
        XCTAssertNil(lines[1].words)
        XCTAssertEqual(LyricsParser.activeLineIndex(in: lines, at: 13.0, offsetMs: 0), 0)
        XCTAssertEqual(LyricsParser.activeLineIndex(in: lines, at: 16.5, offsetMs: 0), 1)
    }

    func testServerRouterFailsOverFromUnreachableLanToWan() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockURLProtocol.self]
        let mockSession = URLSession(configuration: cfg)

        let discoveryJson = try Data(contentsOf: fixturesDirectory().appendingPathComponent("server-discovery.json"))
        MockURLProtocol.handler = { req in
            if req.url?.host == "192.168.1.50" {
                throw URLError(.cannotConnectToHost)
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, discoveryJson)
        }

        let router = ServerRouter(
            lanUrl: "http://192.168.1.50:4000",
            publicUrl: "https://music.example.com",
            expectedServerId: "muse-srv-0194b1e0",
            session: mockSession,
            lanProbeTimeoutSec: 0.5
        )
        let route = await router.refreshRoute()
        XCTAssertEqual(route, .wan)
        let base = await router.currentBaseUrl()
        XCTAssertEqual(base, "https://music.example.com")
    }

    func testMuseSseParserHandlesConnectCommandsAnnouncementsAndJam() {
        let upd = MuseSseParser.parse(eventName: "music-connect", dataLine: #"{"kind":"players-updated"}"#)
        XCTAssertEqual(upd, .playersUpdated)

        let cmd = MuseSseParser.parse(
            eventName: "music-connect",
            dataLine: #"{"kind":"command","targetClientId":"ios-123","fromUser":"alice","command":{"action":"pause"}}"#
        )
        if case .connectCommand(let target, let command, let user) = cmd {
            XCTAssertEqual(target, "ios-123")
            XCTAssertEqual(command.action, "pause")
            XCTAssertEqual(user, "alice")
        } else {
            XCTFail("Expected connectCommand")
        }

        let ann = MuseSseParser.parse(
            eventName: "music-connect",
            dataLine: #"{"kind":"announce","targetClientId":"ios-123","text":"Dinner is ready","volume":0.8}"#
        )
        if case .connectAnnounce(let target, let payload) = ann {
            XCTAssertEqual(target, "ios-123")
            XCTAssertEqual(payload.text, "Dinner is ready")
            XCTAssertEqual(payload.volume, 0.8)
        } else {
            XCTFail("Expected connectAnnounce")
        }

        let jam = MuseSseParser.parse(eventName: "music-jam", dataLine: #"{"kind":"queue","code":"ABCDEF"}"#)
        XCTAssertEqual(jam, .jamUpdated(code: "ABCDEF", kind: "queue"))
    }
}
