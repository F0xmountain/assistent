import SwiftUI

struct ListsView: View {
    @State private var lijsten: Lijsten?
    @State private var keuze = "boodschappen"
    @State private var nieuw = ""
    @State private var fout: String?

    var items: [String] { keuze == "boodschappen" ? (lijsten?.boodschappen ?? []) : (lijsten?.taken ?? []) }

    var body: some View {
        NavigationStack {
            List {
                Picker("Lijst", selection: $keuze) {
                    Text("🛒 Boodschappen").tag("boodschappen")
                    Text("✅ Taken").tag("taken")
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                Section {
                    HStack {
                        TextField("toevoegen, meerdere met komma's", text: $nieuw).onSubmit { Task { await voegToe() } }
                        Button { Task { await voegToe() } } label: { Image(systemName: "plus.circle.fill").font(.title2) }
                            .disabled(nieuw.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
                Section {
                    if let fout { Text(fout).foregroundStyle(.red) }
                    if lijsten != nil && items.isEmpty { Text("Lijst is leeg.").foregroundStyle(.secondary) }
                    ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                        Button { Task { await vinkAf(i) } } label: {
                            Label(item, systemImage: "circle").foregroundStyle(.primary)
                        }
                    }
                }
            }
            .navigationTitle("Lijsten")
            .refreshable { await laad() }
            .task { await laad() }
            .sensoryFeedback(.success, trigger: items.count)
        }
    }

    func laad() async {
        do { lijsten = try await API.get("api/lijsten"); fout = nil } catch { fout = error.localizedDescription }
    }
    func voegToe() async {
        let t = nieuw; nieuw = ""
        if let l: Lijsten = try? await API.post("api/lijsten", ["lijst": keuze, "actie": "toevoegen", "tekst": t]) { lijsten = l }
    }
    func vinkAf(_ i: Int) async {
        if let l: Lijsten = try? await API.post("api/lijsten", ["lijst": keuze, "actie": "af", "nummer": i + 1]) {
            withAnimation { lijsten = l }
        }
    }
}
