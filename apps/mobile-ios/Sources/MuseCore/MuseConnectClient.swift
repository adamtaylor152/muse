import Foundation

// MARK: - Muse Connect, Multi-Room Speaker Control & Muse Jam API Extensions

public extension MuseAPIClient {
    func fetchPlayers() async throws -> [MergedPlayerDto] {
        struct Envelope: Decodable { let players: [MergedPlayerDto] }
        let data = try await request(path: "/api/music/players", method: "GET")
        return try JSONDecoder().decode(Envelope.self, from: data).players
    }

    func discoverPlayers(timeoutMs: Int = 2500) async throws -> [MergedPlayerDto] {
        struct Body: Encodable { let timeoutMs: Int }
        struct Envelope: Decodable { let players: [MergedPlayerDto] }
        let body = try JSONEncoder().encode(Body(timeoutMs: timeoutMs))
        let data = try await request(path: "/api/music/players/discover", method: "POST", body: body)
        return try JSONDecoder().decode(Envelope.self, from: data).players
    }

    func registerConnectClient(
        clientId: String,
        name: String,
        deviceType: String,
        state: String,
        volume: Double,
        muted: Bool,
        currentTrack: ConnectTrackDto?,
        positionSec: Double,
        durationSec: Double,
        queue: [ConnectTrackDto],
        queueIndex: Int
    ) async throws {
        struct RegisterBody: Encodable {
            let clientId: String
            let name: String
            let deviceType: String
            let state: String
            let volume: Double
            let muted: Bool
            let currentTrack: ConnectTrackDto?
            let positionSec: Double
            let durationSec: Double
            let queue: [ConnectTrackDto]
            let queueIndex: Int
        }
        let body = try JSONEncoder().encode(RegisterBody(
            clientId: clientId,
            name: name,
            deviceType: deviceType,
            state: state,
            volume: volume,
            muted: muted,
            currentTrack: currentTrack,
            positionSec: positionSec,
            durationSec: durationSec,
            queue: Array(queue.prefix(150)),
            queueIndex: queueIndex
        ))
        _ = try await request(path: "/api/music/connect/register", method: "POST", body: body)
    }

    func unregisterConnectClient(clientId: String) async {
        let enc = clientId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? clientId
        _ = try? await request(path: "/api/music/connect/\(enc)", method: "DELETE")
    }

    func sendPlayerCommand(playerId: String, command: ConnectCommandPayload) async throws {
        let enc = playerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? playerId
        let body = try JSONEncoder().encode(command)
        _ = try await request(path: "/api/music/players/\(enc)/command", method: "POST", body: body)
    }

    func sendPlayerAnnouncement(playerId: String, text: String?, chime: Bool = false, volume: Double = 0.7) async throws {
        struct AnnBody: Encodable {
            let text: String?
            let chime: Bool?
            let volume: Double
        }
        let enc = playerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? playerId
        let cleanText = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = try JSONEncoder().encode(AnnBody(
            text: (cleanText?.isEmpty == false) ? cleanText : nil,
            chime: (cleanText?.isEmpty == false) ? nil : (chime || true),
            volume: max(0.1, min(1.0, volume))
        ))
        _ = try await request(path: "/api/music/players/\(enc)/announce", method: "POST", body: body)
    }

    func fetchJams() async throws -> [JamSessionDto] {
        struct Envelope: Decodable { let sessions: [JamSessionDto] }
        let data = try await request(path: "/api/music/jam", method: "GET")
        return try JSONDecoder().decode(Envelope.self, from: data).sessions
    }

    func createJam(
        title: String?,
        targetPlayerId: String?,
        queue: [ConnectTrackDto],
        queueIndex: Int,
        playing: Bool,
        positionSec: Double
    ) async throws -> JamSessionDto {
        struct Body: Encodable {
            let title: String?
            let targetPlayerId: String?
            let queue: [ConnectTrackDto]
            let queueIndex: Int
            let playing: Bool
            let positionSec: Double
            let allowGuestControl: Bool
        }
        let body = try JSONEncoder().encode(Body(
            title: title,
            targetPlayerId: targetPlayerId,
            queue: Array(queue.prefix(150)),
            queueIndex: queueIndex,
            playing: playing,
            positionSec: positionSec,
            allowGuestControl: true
        ))
        let data = try await request(path: "/api/music/jam", method: "POST", body: body)
        return try JSONDecoder().decode(JamSessionDto.self, from: data)
    }

    func joinJam(code: String) async throws -> JamSessionDto {
        let clean = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let enc = clean.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? clean
        let data = try await request(path: "/api/music/jam/\(enc)", method: "GET")
        return try JSONDecoder().decode(JamSessionDto.self, from: data)
    }

    func endJam(code: String) async throws {
        let clean = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let enc = clean.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? clean
        _ = try await request(path: "/api/music/jam/\(enc)", method: "DELETE")
    }
}

/// Lightweight SSE parser + reconnect loop for `/api/events`, delivering `music-connect` & `music-jam` updates.
public enum MuseSseParser {
    private struct ConnectEnvelope: Decodable {
        let kind: String
        let targetClientId: String?
        let command: ConnectCommandPayload?
        let fromUser: String?
        let audioUrl: String?
        let text: String?
        let title: String?
        let volume: Double?
        let chime: Bool?
    }

    private struct JamEnvelope: Decodable {
        let kind: String
        let code: String?
    }

    public static func parse(eventName: String, dataLine: String) -> MuseSseMessage? {
        guard let data = dataLine.data(using: .utf8) else { return nil }
        if eventName == "music-connect" {
            guard let env = try? JSONDecoder().decode(ConnectEnvelope.self, from: data) else { return nil }
            switch env.kind {
            case "players-updated":
                return .playersUpdated
            case "command":
                guard let target = env.targetClientId, let cmd = env.command else { return nil }
                return .connectCommand(targetClientId: target, command: cmd, fromUser: env.fromUser)
            case "announce":
                guard let target = env.targetClientId else { return nil }
                let ann = ConnectAnnouncePayload(
                    audioUrl: env.audioUrl,
                    text: env.text,
                    title: env.title,
                    volume: env.volume,
                    chime: env.chime,
                    fromUser: env.fromUser
                )
                return .connectAnnounce(targetClientId: target, announce: ann)
            default:
                return nil
            }
        }
        if eventName == "music-jam" {
            guard let env = try? JSONDecoder().decode(JamEnvelope.self, from: data),
                  let code = env.code else { return nil }
            return .jamUpdated(code: code, kind: env.kind)
        }
        return nil
    }
}

public actor MuseEventStream {
    private let apiClient: MuseAPIClient
    private let session: URLSession
    private var streamTask: Task<Void, Never>?

    public init(apiClient: MuseAPIClient, session: URLSession = .shared) {
        self.apiClient = apiClient
        self.session = session
    }

    public func start(onMessage: @escaping @Sendable (MuseSseMessage) -> Void) {
        stop()
        streamTask = Task { [apiClient, session] in
            var backoffSec: UInt64 = 2
            while !Task.isCancelled {
                guard let base = await apiClient.currentBaseUrl(),
                      let url = URL(string: "\(base)/api/events") else {
                    try? await Task.sleep(nanoseconds: 5_000_000_000)
                    continue
                }
                var req = URLRequest(url: url, timeoutInterval: 300)
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                for (k, v) in await apiClient.authorizationHeaders() {
                    req.setValue(v, forHTTPHeaderField: k)
                }
                do {
                    let (bytes, resp) = try await session.bytes(for: req)
                    guard let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                        try? await Task.sleep(nanoseconds: backoffSec * 1_000_000_000)
                        backoffSec = min(30, backoffSec * 2)
                        continue
                    }
                    backoffSec = 2
                    var currentEvent = ""
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if line.hasPrefix("event:") {
                            currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        } else if line.hasPrefix("data:") {
                            let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                            if let msg = MuseSseParser.parse(eventName: currentEvent, dataLine: payload) {
                                onMessage(msg)
                            }
                        } else if line.isEmpty {
                            currentEvent = ""
                        }
                    }
                } catch {
                    if Task.isCancelled { break }
                    try? await Task.sleep(nanoseconds: backoffSec * 1_000_000_000)
                    backoffSec = min(30, backoffSec * 2)
                }
            }
        }
    }

    public func stop() {
        streamTask?.cancel()
        streamTask = nil
    }
}
