import Foundation
import Network

public enum ConnectionRoute: String, Sendable, Equatable {
    case lan
    case wan
    case offline
}

public struct DiscoveredLanServer: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let url: String

    public init(id: String, name: String, url: String) {
        self.id = id
        self.name = name
        self.url = url
    }
}

/// Manages dual LAN/WAN routing for a Muse home server: probes LAN first with a tight deadline
/// (matching `serverId` so hotel/cafe Wi-Fi gateways cannot spoof a server) and falls back cleanly to WAN.
public actor ServerRouter {
    public private(set) var lanUrl: String
    public private(set) var publicUrl: String?
    public private(set) var expectedServerId: String?
    public private(set) var activeRoute: ConnectionRoute = .lan
    public private(set) var activeBaseUrl: String

    private let session: URLSession
    private let lanProbeTimeoutSec: TimeInterval

    public init(
        lanUrl: String,
        publicUrl: String? = nil,
        expectedServerId: String? = nil,
        session: URLSession = .shared,
        lanProbeTimeoutSec: TimeInterval = 0.65
    ) {
        let cleanLan = lanUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cleanPub = publicUrl?.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.lanUrl = cleanLan
        self.publicUrl = (cleanPub?.isEmpty == false) ? cleanPub : nil
        self.expectedServerId = expectedServerId
        self.activeBaseUrl = cleanLan
        self.session = session
        self.lanProbeTimeoutSec = lanProbeTimeoutSec
    }

    public func configure(lanUrl: String, publicUrl: String?, expectedServerId: String?) {
        self.lanUrl = lanUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cleanPub = publicUrl?.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.publicUrl = (cleanPub?.isEmpty == false) ? cleanPub : nil
        self.expectedServerId = expectedServerId
        if activeRoute == .lan {
            self.activeBaseUrl = self.lanUrl
        } else if let pub = self.publicUrl {
            self.activeBaseUrl = pub
        } else {
            self.activeBaseUrl = self.lanUrl
        }
    }

    /// Probes LAN first; if unreachable or `serverId` mismatches, probes `publicUrl` (WAN).
    @discardableResult
    public func refreshRoute() async -> ConnectionRoute {
        if await probe(baseUrl: lanUrl, timeout: lanProbeTimeoutSec) {
            activeRoute = .lan
            activeBaseUrl = lanUrl
            return .lan
        }
        if let pub = publicUrl, await probe(baseUrl: pub, timeout: 4.0) {
            activeRoute = .wan
            activeBaseUrl = pub
            return .wan
        }
        activeRoute = .offline
        return .offline
    }

    public func currentBaseUrl() -> String {
        activeBaseUrl
    }

    public func currentRoute() -> ConnectionRoute {
        activeRoute
    }

    public func fallbackBaseUrl(after failedBaseUrl: String) -> String? {
        if failedBaseUrl == lanUrl, let pub = publicUrl, pub != lanUrl {
            activeRoute = .wan
            activeBaseUrl = pub
            return pub
        }
        if let pub = publicUrl, failedBaseUrl == pub, lanUrl != pub {
            activeRoute = .lan
            activeBaseUrl = lanUrl
            return lanUrl
        }
        return nil
    }

    private func probe(baseUrl: String, timeout: TimeInterval) async -> Bool {
        guard let url = URL(string: "\(baseUrl)/api/v1/music/mobile/discovery") else { return false }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        req.httpMethod = "GET"
        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) else { return false }
            let info = try JSONDecoder().decode(ServerDiscoveryInfo.self, from: data)
            if let expected = expectedServerId, !expected.isEmpty, info.serverId != expected {
                return false
            }
            return true
        } catch {
            return false
        }
    }
}

/// Bonjour / mDNS LAN scanner discovering local `_muse._tcp` servers on home Wi-Fi.
@MainActor
public final class MuseBonjourScanner: ObservableObject {
    @Published public private(set) var servers: [DiscoveredLanServer] = []
    @Published public private(set) var isScanning = false

    private var browser: NWBrowser?

    public init() {}

    public func start() {
        stop()
        let descriptor = NWBrowser.Descriptor.bonjour(type: "_muse._tcp", domain: "local.")
        let params = NWParameters()
        params.includePeerToPeer = true
        let b = NWBrowser(for: descriptor, using: params)
        b.stateUpdateHandler = { [weak self] state in
            Task { @MainActor [weak self] in
                guard let self else { return }
                switch state {
                case .ready: self.isScanning = true
                case .failed, .cancelled: self.isScanning = false
                default: break
                }
            }
        }
        b.browseResultsChangedHandler = { [weak self] results, _ in
            var found: [DiscoveredLanServer] = []
            for r in results {
                if case let .service(name, _, domain, _) = r.endpoint {
                    let host = "\(name).\(domain)".trimmingCharacters(in: CharacterSet(charactersIn: "."))
                    found.append(DiscoveredLanServer(id: name, name: name, url: "http://\(host):4000"))
                }
            }
            Task { @MainActor [weak self] in
                self?.servers = found
            }
        }
        b.start(queue: .global(qos: .userInitiated))
        self.browser = b
        self.isScanning = true
    }

    public func stop() {
        browser?.cancel()
        browser = nil
        isScanning = false
    }
}
