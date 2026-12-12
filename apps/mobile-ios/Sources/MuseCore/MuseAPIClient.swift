import Foundation

public enum MuseAPIError: Error, LocalizedError, Sendable, Equatable {
    case invalidURL(String)
    case unauthorized(String)
    case httpError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)
    case noSession

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let s): "Invalid server URL: \(s)"
        case .unauthorized(let msg): msg.isEmpty ? "Session expired — please sign in again." : msg
        case .httpError(_, let msg): msg
        case .networkError(let msg): msg
        case .decodingError(let msg): "Unexpected server response: \(msg)"
        case .noSession: "Not connected to a Muse server."
        }
    }
}

private struct ErrorEnvelope: Decodable {
    let error: String?
    let message: String?
}

public actor MuseAPIClient {
    private let session: URLSession
    private let credentialStore: SecureCredentialStore
    private var router: ServerRouter?
    private var storedSession: StoredServerSession?
    private var refreshTask: Task<StoredServerSession, Error>?

    public init(
        credentialStore: SecureCredentialStore,
        session: URLSession = .shared
    ) {
        self.credentialStore = credentialStore
        self.session = session
        if let saved = credentialStore.loadSession() {
            self.storedSession = saved
            self.router = ServerRouter(
                lanUrl: saved.lanUrl,
                publicUrl: saved.publicUrl,
                expectedServerId: saved.serverId,
                session: session
            )
        }
    }

    public func currentSession() -> StoredServerSession? {
        storedSession
    }

    public func activeRoute() async -> ConnectionRoute {
        guard let router else { return .offline }
        return await router.currentRoute()
    }

    @discardableResult
    public func refreshRoute() async -> ConnectionRoute {
        guard let router else { return .offline }
        return await router.refreshRoute()
    }

    public func currentBaseUrl() async -> String? {
        guard let router else { return storedSession?.lanUrl }
        return await router.currentBaseUrl()
    }

    public func authorizationHeaders() -> [String: String] {
        guard let token = storedSession?.accessToken, !token.isEmpty else { return [:] }
        return ["Authorization": "Bearer \(token)"]
    }

    public func absoluteUrl(for pathOrUrl: String) async -> URL? {
        if pathOrUrl.hasPrefix("http://") || pathOrUrl.hasPrefix("https://") {
            return URL(string: pathOrUrl)
        }
        guard let base = await currentBaseUrl() else { return nil }
        let suffix = pathOrUrl.hasPrefix("/") ? pathOrUrl : "/\(pathOrUrl)"
        return URL(string: "\(base)\(suffix)")
    }

    public func streamRequestInfo(
        fileId: String,
        profile: MobileStreamProfile,
        format: MobileAudioFormat? = nil
    ) async -> (url: URL, headers: [String: String])? {
        guard let base = await currentBaseUrl() else { return nil }
        var comps = URLComponents(string: "\(base)/api/music/stream/\(fileId)")
        var items: [URLQueryItem] = []
        if profile != .original {
            items.append(URLQueryItem(name: "profile", value: profile.rawValue))
            if let format {
                items.append(URLQueryItem(name: "format", value: format.rawValue))
            }
        }
        if !items.isEmpty { comps?.queryItems = items }
        guard let url = comps?.url else { return nil }
        return (url, authorizationHeaders())
    }

    // MARK: - Onboarding & Auth

    public func discoverServer(baseUrl: String) async throws -> ServerDiscoveryInfo {
        let clean = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        guard let url = URL(string: "\(clean)/api/v1/music/mobile/discovery") else {
            throw MuseAPIError.invalidURL(baseUrl)
        }
        let data = try await sendRaw(url: url, method: "GET", body: nil, headers: [:])
        return try decode(ServerDiscoveryInfo.self, from: data)
    }

    public func redeemPairing(
        payload: MobilePairingPayload,
        clientDeviceId: String,
        deviceName: String,
        platform: MobilePlatform = .ios,
        appVersion: String = "1.0.0"
    ) async throws -> StoredServerSession {
        struct RedeemBody: Encodable {
            let code: String
            let clientDeviceId: String
            let deviceName: String
            let platform: MobilePlatform
            let appVersion: String
        }
        let body = try JSONEncoder().encode(RedeemBody(
            code: payload.code,
            clientDeviceId: clientDeviceId,
            deviceName: deviceName,
            platform: platform,
            appVersion: appVersion
        ))
        let candidates = [payload.lanUrl, payload.publicUrl].compactMap { $0 }.filter { !$0.isEmpty }
        var lastErr: Error = MuseAPIError.networkError("Could not reach Muse server")
        for base in candidates {
            let clean = base.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            guard let url = URL(string: "\(clean)/api/v1/auth/mobile/pair/redeem") else { continue }
            do {
                let data = try await sendRaw(url: url, method: "POST", body: body, headers: ["Content-Type": "application/json"])
                let resp = try decode(MobileAuthSessionResponse.self, from: data)
                return try await persistSession(resp)
            } catch {
                lastErr = error
                if case MuseAPIError.unauthorized = error { throw error }
                if case MuseAPIError.httpError(let code, _) = error, code >= 400 && code < 500 { throw error }
            }
        }
        throw lastErr
    }

    public func login(
        baseUrl: String,
        username: String,
        password: String,
        clientDeviceId: String,
        deviceName: String,
        platform: MobilePlatform = .ios,
        appVersion: String = "1.0.0"
    ) async throws -> StoredServerSession {
        struct LoginBody: Encodable {
            let username: String
            let password: String
            let clientDeviceId: String
            let deviceName: String
            let platform: MobilePlatform
            let appVersion: String
        }
        let clean = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        guard let url = URL(string: "\(clean)/api/v1/auth/mobile/login") else {
            throw MuseAPIError.invalidURL(baseUrl)
        }
        let body = try JSONEncoder().encode(LoginBody(
            username: username,
            password: password,
            clientDeviceId: clientDeviceId,
            deviceName: deviceName,
            platform: platform,
            appVersion: appVersion
        ))
        let data = try await sendRaw(url: url, method: "POST", body: body, headers: ["Content-Type": "application/json"])
        let resp = try decode(MobileAuthSessionResponse.self, from: data)
        return try await persistSession(resp)
    }

    public func signOut() async {
        if let devId = storedSession?.deviceId {
            _ = try? await request(path: "/api/v1/music/mobile/devices/\(devId)", method: "DELETE")
        }
        credentialStore.clearSession()
        storedSession = nil
        router = nil
    }

    private func persistSession(_ resp: MobileAuthSessionResponse) async throws -> StoredServerSession {
        let saved = StoredServerSession(from: resp)
        try credentialStore.saveSession(saved)
        self.storedSession = saved
        let r = ServerRouter(
            lanUrl: saved.lanUrl,
            publicUrl: saved.publicUrl,
            expectedServerId: saved.serverId,
            session: session
        )
        self.router = r
        await r.refreshRoute()
        return saved
    }

    // MARK: - Library Sync, Likes, Lyrics, Radio & Scrobbling

    public func fetchSyncPage(cursor: String? = nil, limit: Int = 250) async throws -> MusicDeltaSyncResponse {
        var qs = "limit=\(max(10, min(500, limit)))"
        if let cursor, !cursor.isEmpty, let enc = cursor.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            qs += "&cursor=\(enc)"
        }
        let data = try await request(path: "/api/v1/music/sync?\(qs)", method: "GET")
        return try decode(MusicDeltaSyncResponse.self, from: data)
    }

    public func setTrackLiked(_ track: SyncTrackDto, liked: Bool) async throws {
        let targetId = "file:\(track.fileId)"
        if liked {
            struct PutLikeBody: Encodable {
                let kind: String
                let targetId: String
                let title: String
                let artistName: String
                let albumTitle: String?
                let coverUrl: String?
                let fileId: String
                let workId: String
                let mbid: String?
                let albumMbid: String?
                let durationMs: Int?
            }
            let body = try JSONEncoder().encode(PutLikeBody(
                kind: "track",
                targetId: targetId,
                title: track.title,
                artistName: track.artistName,
                albumTitle: track.albumTitle,
                coverUrl: track.coverUrl,
                fileId: track.fileId,
                workId: track.workId,
                mbid: track.mbid,
                albumMbid: track.albumMbid,
                durationMs: track.durationMs
            ))
            _ = try await request(path: "/api/music/likes", method: "PUT", body: body)
        } else {
            let encoded = targetId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? targetId
            _ = try await request(path: "/api/music/likes/track/\(encoded)", method: "DELETE")
        }
    }

    public func fetchLyrics(artist: String, title: String, fileId: String? = nil, album: String? = nil) async throws -> LyricsApiResponse {
        var comps = URLComponents()
        var items = [
            URLQueryItem(name: "artist", value: artist),
            URLQueryItem(name: "title", value: title),
        ]
        if let album, !album.isEmpty { items.append(URLQueryItem(name: "album", value: album)) }
        if let fileId, !fileId.isEmpty { items.append(URLQueryItem(name: "fileId", value: fileId)) }
        comps.queryItems = items
        let qs = comps.percentEncodedQuery ?? ""
        let data = try await request(path: "/api/music/lyrics?\(qs)", method: "GET")
        return try decode(LyricsApiResponse.self, from: data)
    }

    public func saveLyricOffset(fileId: String, offsetMs: Int) async throws {
        struct OffsetBody: Encodable { let offsetMs: Int }
        let clamped = max(-15_000, min(15_000, offsetMs))
        let body = try JSONEncoder().encode(OffsetBody(offsetMs: clamped))
        _ = try await request(path: "/api/music/lyrics/offset/\(fileId)", method: "PUT", body: body)
    }

    public func searchRadioDirectory(query: String = "", tag: String? = nil, limit: Int = 24) async throws -> [RadioDirectoryStationDto] {
        struct RadioSearchEnvelope: Decodable { let stations: [RadioDirectoryStationDto] }
        let path: String
        if query.trimmingCharacters(in: .whitespaces).isEmpty && (tag == nil || tag!.isEmpty) {
            path = "/api/music/radio/top?limit=\(limit)"
        } else {
            var comps = URLComponents()
            var items = [URLQueryItem(name: "limit", value: String(limit))]
            if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                items.append(URLQueryItem(name: "q", value: query.trimmingCharacters(in: .whitespaces)))
            }
            if let tag, !tag.isEmpty {
                items.append(URLQueryItem(name: "tag", value: tag))
            }
            comps.queryItems = items
            path = "/api/music/radio/search?\(comps.percentEncodedQuery ?? "")"
        }
        let data = try await request(path: path, method: "GET")
        return try decode(RadioSearchEnvelope.self, from: data).stations
    }

    public func saveRadioStation(_ station: RadioDirectoryStationDto) async throws -> SyncRadioStationDto {
        struct SaveStationBody: Encodable {
            let stationUuid: String?
            let name: String
            let streamUrl: String
            let homepage: String?
            let favicon: String?
            let country: String?
            let language: String?
            let tags: [String]
            let codec: String?
            let bitrate: Int?
        }
        let body = try JSONEncoder().encode(SaveStationBody(
            stationUuid: station.stationUuid,
            name: station.name,
            streamUrl: station.streamUrl,
            homepage: station.homepage,
            favicon: station.favicon,
            country: station.country,
            language: station.language,
            tags: station.tags,
            codec: station.codec,
            bitrate: station.bitrate
        ))
        let data = try await request(path: "/api/music/radio/stations", method: "POST", body: body)
        return try decode(SyncRadioStationDto.self, from: data)
    }

    public func deleteRadioStation(id: String) async throws {
        _ = try await request(path: "/api/music/radio/stations/\(id)", method: "DELETE")
    }

    public func flushScrobbles(_ plays: [OfflineScrobbleEntry]) async throws {
        guard !plays.isEmpty else { return }
        struct BatchBody: Encodable { let plays: [OfflineScrobbleEntry] }
        let body = try JSONEncoder().encode(BatchBody(plays: Array(plays.prefix(100))))
        _ = try await request(path: "/api/music/scrobble-play/batch", method: "POST", body: body)
    }

    public func fetchBatchOfflineManifest(_ req: BatchOfflineManifestRequest) async throws -> BatchOfflineManifestResponse {
        let body = try JSONEncoder().encode(req)
        let data = try await request(path: "/api/v1/music/offline/manifest/batch", method: "POST", body: body)
        return try decode(BatchOfflineManifestResponse.self, from: data)
    }

    public func fetchAutomotiveTree(parentId: String = "root") async throws -> AutomotiveTreeResponse {
        let enc = parentId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? parentId
        let data = try await request(path: "/api/v1/music/automotive/tree?parentId=\(enc)", method: "GET")
        return try decode(AutomotiveTreeResponse.self, from: data)
    }

    // MARK: - Authenticated Request with Dual-Route Failover & Single-Flight Refresh Rotation

    public func request(path: String, method: String = "GET", body: Data? = nil, allowRefresh: Bool = true) async throws -> Data {
        guard let router else { throw MuseAPIError.noSession }
        let baseUrl = await router.currentBaseUrl()
        do {
            return try await performAuthenticated(baseUrl: baseUrl, path: path, method: method, body: body)
        } catch MuseAPIError.unauthorized(let msg) {
            guard allowRefresh, storedSession?.refreshToken.isEmpty == false else {
                throw MuseAPIError.unauthorized(msg)
            }
            _ = try await refreshAccessTokenSingleFlight()
            let updatedBase = await router.currentBaseUrl()
            return try await performAuthenticated(baseUrl: updatedBase, path: path, method: method, body: body)
        } catch MuseAPIError.networkError {
            if let fallback = await router.fallbackBaseUrl(after: baseUrl) {
                return try await performAuthenticated(baseUrl: fallback, path: path, method: method, body: body)
            }
            throw MuseAPIError.networkError("Unable to reach Muse server on LAN or WAN.")
        }
    }

    private func performAuthenticated(baseUrl: String, path: String, method: String, body: Data?) async throws -> Data {
        let suffix = path.hasPrefix("/") ? path : "/\(path)"
        guard let url = URL(string: "\(baseUrl)\(suffix)") else {
            throw MuseAPIError.invalidURL("\(baseUrl)\(suffix)")
        }
        var headers = authorizationHeaders()
        if body != nil { headers["Content-Type"] = "application/json" }
        return try await sendRaw(url: url, method: method, body: body, headers: headers)
    }

    private func refreshAccessTokenSingleFlight() async throws -> StoredServerSession {
        if let existing = refreshTask {
            return try await existing.value
        }
        guard let current = storedSession, let router else {
            throw MuseAPIError.noSession
        }
        let task = Task<StoredServerSession, Error> { [session] in
            struct RefreshBody: Encodable { let refreshToken: String }
            let body = try JSONEncoder().encode(RefreshBody(refreshToken: current.refreshToken))
            let base = await router.currentBaseUrl()
            guard let url = URL(string: "\(base)/api/v1/auth/mobile/refresh") else {
                throw MuseAPIError.invalidURL(base)
            }
            let data = try await Self.sendRawStatic(session: session, url: url, method: "POST", body: body, headers: ["Content-Type": "application/json"])
            let resp = try JSONDecoder().decode(MobileAuthSessionResponse.self, from: data)
            return StoredServerSession(from: resp)
        }
        refreshTask = task
        defer { refreshTask = nil }
        do {
            let fresh = try await task.value
            try credentialStore.saveSession(fresh)
            storedSession = fresh
            await router.configure(lanUrl: fresh.lanUrl, publicUrl: fresh.publicUrl, expectedServerId: fresh.serverId)
            return fresh
        } catch {
            if case MuseAPIError.unauthorized = error {
                credentialStore.clearSession()
                storedSession = nil
                self.router = nil
            }
            throw error
        }
    }

    private func sendRaw(url: URL, method: String, body: Data?, headers: [String: String]) async throws -> Data {
        try await Self.sendRawStatic(session: session, url: url, method: method, body: body, headers: headers)
    }

    private static func sendRawStatic(
        session: URLSession,
        url: URL,
        method: String,
        body: Data?,
        headers: [String: String]
    ) async throws -> Data {
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = method
        req.httpBody = body
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw MuseAPIError.networkError(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw MuseAPIError.networkError("Invalid HTTP response")
        }
        if (200...299).contains(http.statusCode) {
            return data
        }
        let parsed = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
        let msg = parsed?.error ?? parsed?.message ?? "HTTP \(http.statusCode)"
        if http.statusCode == 401 {
            throw MuseAPIError.unauthorized(msg)
        }
        throw MuseAPIError.httpError(statusCode: http.statusCode, message: msg)
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw MuseAPIError.decodingError(error.localizedDescription)
        }
    }
}
