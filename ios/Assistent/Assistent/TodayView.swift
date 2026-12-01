import SwiftUI

struct TodayView: View {
    @State private var data: Vandaag?
    @State private var plan: String?
    @State private var briefje: AttributedString?
    @State private var laadtBriefje = false
    @State private var fout: String?

    var body: some View {
        NavigationStack {
            List {
                if let fout { Section { Label(fout, systemImage: "wifi.exclamationmark").foregroundStyle(.red) } }
                if let d = data {
                    Section("Weer") { ForEach(d.weer, id: \.self) { Text($0) } }
                    Section("🧭 Je dag") {
                        if let plan { Text(plan) } else { HStack { ProgressView(); Text("even denken…").foregroundStyle(.secondary) } }
                    }
                    Section("📆 Afspraken") {
                        if d.afspraken.isEmpty { Text(d.agenda_aan ? "Niets gepland vandaag en morgen." : "Google Agenda niet gekoppeld.").foregroundStyle(.secondary) }
                        ForEach(d.afspraken, id: \.self) { Text($0) }
                    }
                    if let open = d.open, !open.isEmpty {
                        Section("🧵 Open eindjes") { ForEach(open, id: \.self) { Text($0) } }
                    }
                    if !d.herinneringen.isEmpty {
                        Section("⏰ Herinneringen") { ForEach(d.herinneringen, id: \.self) { Text($0) } }
                    }
                    Section("📰 Briefje") {
                        if let briefje { Text(briefje) }
                        Button {
                            Task { await laadBriefje() }
                        } label: {
                            if laadtBriefje { HStack { ProgressView(); Text("Briefje maken, duurt ±30 sec…") } }
                            else { Label(briefje == nil ? "Briefje laden" : "Opnieuw laden", systemImage: "newspaper") }
                        }.disabled(laadtBriefje)
                    }
                } else if fout == nil {
                    HStack { ProgressView(); Text("Laden…") }
                }
            }
            .navigationTitle(data.map { $0.groet } ?? "Vandaag")
            .refreshable { await laad() }
            .task { if data == nil { await laad() } }
        }
    }

    func laad() async {
        do {
            data = try await API.get("api/vandaag")
            fout = nil
            plan = nil
            plan = (try? await API.post("api/dagplan", [:], as: Tekst.self))?.tekst ?? "Lukte nu niet."
            if plan?.isEmpty == true { plan = "Geen bijzonderheden." }
        } catch { fout = error.localizedDescription }
    }

    func laadBriefje() async {
        laadtBriefje = true
        defer { laadtBriefje = false }
        do {
            let h: Html = try await API.post("api/briefje", [:])
            briefje = HTMLText.attributed(h.html)
        } catch { fout = error.localizedDescription }
    }
}

/// Zet het eenvoudige Telegram-HTML van het briefje (b en a) om naar opgemaakte tekst.
enum HTMLText {
    static func attributed(_ html: String) -> AttributedString {
        let htmlDoc = "<style>body{font-family:-apple-system;font-size:15px}</style>" + html.replacingOccurrences(of: "\n", with: "<br>")
        guard let data = htmlDoc.data(using: .utf8),
              let ns = try? NSAttributedString(data: data, options: [.documentType: NSAttributedString.DocumentType.html, .characterEncoding: String.Encoding.utf8.rawValue], documentAttributes: nil),
              var a = try? AttributedString(ns, including: \.uiKit) else {
            return AttributedString(html)
        }
        a.foregroundColor = nil
        a.font = nil
        return a
    }
}
