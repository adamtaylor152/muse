import Foundation

public enum PairingURIParser {
    private static let codeRegex = try! NSRegularExpression(pattern: "^[A-Z0-9-]{6,32}$")

    private static func sanitizeHttpOrigin(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard let comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = comps.host, !host.isEmpty,
              comps.user == nil, comps.password == nil else {
            return nil
        }
        var clean = "\(scheme)://\(host)"
        if let port = comps.port {
            clean += ":\(port)"
        }
        let path = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if !path.isEmpty {
            clean += "/\(path)"
        }
        return clean
    }

    public static func parse(_ uri: String) -> MobilePairingPayload? {
        guard let comps = URLComponents(string: uri.trimmingCharacters(in: .whitespacesAndNewlines)),
              comps.scheme?.lowercased() == MuseProtocol.urlScheme else {
            return nil
        }
        let action = (comps.host ?? comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))).lowercased()
        guard action == "pair" else { return nil }

        let params = Dictionary(
            (comps.queryItems ?? []).compactMap { item -> (String, String)? in
                guard let v = item.value else { return nil }
                return (item.name, v)
            },
            uniquingKeysWith: { _, latest in latest }
        )
        let code = (params["code"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let range = NSRange(code.startIndex..<code.endIndex, in: code)
        guard codeRegex.firstMatch(in: code, range: range) != nil else { return nil }
        guard let lanUrl = sanitizeHttpOrigin(params["lan"]) else { return nil }

        let publicUrl = sanitizeHttpOrigin(params["public"])
        let name = params["name"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let serverId = params["serverId"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        return MobilePairingPayload(
            code: code,
            lanUrl: lanUrl,
            publicUrl: publicUrl,
            serverName: (name?.isEmpty == false) ? String(name!.prefix(80)) : nil,
            serverId: (serverId?.isEmpty == false) ? String(serverId!.prefix(80)) : nil
        )
    }

    public static func build(_ payload: MobilePairingPayload) -> String? {
        let code = payload.code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let range = NSRange(code.startIndex..<code.endIndex, in: code)
        guard codeRegex.firstMatch(in: code, range: range) != nil else { return nil }
        guard let lan = sanitizeHttpOrigin(payload.lanUrl) else { return nil }
        let pub = sanitizeHttpOrigin(payload.publicUrl)

        var comps = URLComponents()
        comps.scheme = MuseProtocol.urlScheme
        comps.host = "pair"
        var items = [
            URLQueryItem(name: "code", value: code),
            URLQueryItem(name: "lan", value: lan),
        ]
        if let pub, pub != lan {
            items.append(URLQueryItem(name: "public", value: pub))
        }
        if let name = payload.serverName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            items.append(URLQueryItem(name: "name", value: String(name.prefix(80))))
        }
        if let sid = payload.serverId?.trimmingCharacters(in: .whitespacesAndNewlines), !sid.isEmpty {
            items.append(URLQueryItem(name: "serverId", value: String(sid.prefix(80))))
        }
        comps.queryItems = items
        return comps.string
    }
}
