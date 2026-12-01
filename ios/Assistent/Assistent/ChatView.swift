import SwiftUI

struct Bericht: Identifiable, Equatable {
    let id = UUID()
    let tekst: String
    let vanMij: Bool
}

struct ChatView: View {
    @State private var berichten: [Bericht] = [
        Bericht(tekst: "Vraag me iets, of zeg bijvoorbeeld \"zet morgen 10:00 kapper in mijn agenda\" of \"ik wacht op de offerte van Jan\".", vanMij: false)
    ]
    @State private var invoer = ""
    @State private var bezig = false
    @FocusState private var focus: Bool

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(berichten) { b in
                            HStack {
                                if b.vanMij { Spacer(minLength: 40) }
                                Text(b.tekst)
                                    .textSelection(.enabled)
                                    .padding(.horizontal, 13).padding(.vertical, 9)
                                    .background(b.vanMij ? Color.teal : Color(.secondarySystemBackground), in: .rect(cornerRadius: 16))
                                    .foregroundStyle(b.vanMij ? .white : .primary)
                                if !b.vanMij { Spacer(minLength: 40) }
                            }.id(b.id)
                        }
                        if bezig { HStack { ProgressView(); Spacer() }.padding(.leading, 8).id("bezig") }
                    }.padding()
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: berichten) { withAnimation { proxy.scrollTo(berichten.last?.id, anchor: .bottom) } }
            }
            .safeAreaInset(edge: .bottom) {
                HStack {
                    TextField("Bericht…", text: $invoer, axis: .vertical)
                        .lineLimit(1...4)
                        .padding(10)
                        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 18))
                        .focused($focus)
                        .onSubmit(verstuur)
                    Button(action: verstuur) {
                        Image(systemName: "arrow.up.circle.fill").font(.system(size: 32))
                    }.disabled(invoer.trimmingCharacters(in: .whitespaces).isEmpty || bezig)
                }
                .padding(.horizontal).padding(.vertical, 8)
                .background(.bar)
            }
            .navigationTitle("Chat")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    func verstuur() {
        let t = invoer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        invoer = ""
        berichten.append(Bericht(tekst: t, vanMij: true))
        bezig = true
        Task {
            defer { bezig = false }
            do {
                let a: Antwoorden = try await API.post("api/chat", ["tekst": t])
                for r in (a.antwoorden.isEmpty ? ["(geen antwoord)"] : a.antwoorden) {
                    berichten.append(Bericht(tekst: r, vanMij: false))
                }
            } catch {
                berichten.append(Bericht(tekst: "Fout: \(error.localizedDescription)", vanMij: false))
            }
        }
    }
}
