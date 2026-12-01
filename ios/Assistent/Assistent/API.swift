import Foundation

/// Praat met de bot op de MSI. Alleen bereikbaar als Tailscale aan staat op de iPhone;
/// Tailscale vertelt de bot wie je bent, dus er is geen wachtwoord nodig.
enum API {
    static var baseURL: URL {
        let saved = UserDefaults.standard.string(forKey: "serverURL") ?? ""
        return URL(string: saved.isEmpty ? "https://msi-bot-ge70-2pe.tailfc001d.ts.net" : saved)!
    }

    enum Fout: LocalizedError {
        case status(Int)
        var errorDescription: String? {
            switch self {
            case .status(403): return "Geen toegang. Staat Tailscale aan?"
            case .status(let c): return "De bot gaf fout \(c)."
            }
        }
    }

    static func get<T: Decodable>(_ path: String, as type: T.Type = T.self) async throws -> T {
        try await send(URLRequest(url: baseURL.appending(path: path)))
    }

    static func post<T: Decodable>(_ path: String, _ body: [String: Any], as type: T.Type = T.self) async throws -> T {
        var req = URLRequest(url: baseURL.appending(path: path))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await send(req)
    }

    static func uploadPhoto<T: Decodable>(_ path: String, jpeg: Data, as type: T.Type = T.self) async throws -> T {
        var req = URLRequest(url: baseURL.appending(path: path))
        req.httpMethod = "POST"
        let boundary = UUID().uuidString
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        var data = Data()
        data.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"foto\"; filename=\"bon.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n".data(using: .utf8)!)
        data.append(jpeg)
        data.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        req.httpBody = data
        return try await send(req)
    }

    private static func send<T: Decodable>(_ req: URLRequest) async throws -> T {
        var req = req
        req.timeoutInterval = 120
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw Fout.status(code) }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

// MARK: - Modellen (spiegelen de JSON van de bot)

struct Vandaag: Decodable {
    let groet: String
    let datum: String
    let weer: [String]
    let afspraken: [String]
    let taken: [String]
    let herinneringen: [String]
    let open: [String]?
    let agenda_aan: Bool
}
struct Tekst: Decodable { let tekst: String }
struct Html: Decodable { let html: String }
struct Antwoorden: Decodable { let antwoorden: [String] }
struct AgendaLijst: Decodable {
    struct Item: Decodable, Identifiable { let id: String; let tekst: String }
    let aan: Bool
    let items: [Item]
}
struct OK: Decodable { let ok: Bool? }
struct Lijsten: Decodable { let boodschappen: [String]; let taken: [String] }
struct Notitie: Decodable, Identifiable { let id: Int; let text: String; let datum: String }
struct OpenEindje: Decodable, Identifiable { let id: Int; let tekst: String; let oud: Bool }
struct Uitgaven: Decodable {
    struct Bon: Decodable, Identifiable { let id: Int; let tekst: String; let categorie: String }
    let totaal: String
    let categorieen: [[String]]
    let bonnen: [Bon]
}
