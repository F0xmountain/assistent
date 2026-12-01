import SwiftUI

struct AgendaView: View {
    @State private var lijst: AgendaLijst?
    @State private var nieuw = ""
    @State private var melding: String?
    @State private var fout: String?
    @State private var bezig = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack {
                        TextField("bijv. dinsdag 14:00 tandarts", text: $nieuw).onSubmit { Task { await voegToe() } }
                        if bezig { ProgressView() } else {
                            Button { Task { await voegToe() } } label: { Image(systemName: "plus.circle.fill").font(.title2) }
                                .disabled(nieuw.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    }
                    if let melding { Text(melding).font(.footnote).foregroundStyle(.secondary) }
                }
                Section("Komende 30 dagen") {
                    if let fout { Text(fout).foregroundStyle(.red) }
                    if let l = lijst {
                        if !l.aan { Text("Google Agenda is niet gekoppeld.").foregroundStyle(.secondary) }
                        else if l.items.isEmpty { Text("Niets gepland.").foregroundStyle(.secondary) }
                        ForEach(l.items) { Text($0.tekst) }
                            .onDelete { idx in Task { await verwijder(idx) } }
                    } else if fout == nil { ProgressView() }
                }
            }
            .navigationTitle("Agenda")
            .refreshable { await laad() }
            .task { await laad() }
        }
    }

    func laad() async {
        do { lijst = try await API.get("api/agenda"); fout = nil } catch { fout = error.localizedDescription }
    }

    func voegToe() async {
        let t = nieuw.trimmingCharacters(in: .whitespaces)
        guard !t.isEmpty else { return }
        bezig = true; defer { bezig = false }
        do {
            let a: Antwoorden = try await API.post("api/chat", ["tekst": "zet \(t) in mijn agenda"])
            melding = a.antwoorden.joined(separator: "\n")
            nieuw = ""
            await laad()
        } catch { melding = error.localizedDescription }
    }

    func verwijder(_ idx: IndexSet) async {
        guard let items = lijst?.items else { return }
        for i in idx { _ = try? await API.post("api/agenda/weg", ["id": items[i].id], as: OK.self) }
        await laad()
    }
}
