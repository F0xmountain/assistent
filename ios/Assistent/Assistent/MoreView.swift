import SwiftUI
import PhotosUI

struct MoreView: View {
    var body: some View {
        NavigationStack {
            List {
                NavigationLink { OpenView() } label: { Label("Open eindjes", systemImage: "hourglass") }
                NavigationLink { NotesView() } label: { Label("Notities", systemImage: "note.text") }
                NavigationLink { ExpensesView() } label: { Label("Uitgaven", systemImage: "eurosign.circle") }
                NavigationLink { SettingsView() } label: { Label("Instellingen", systemImage: "gear") }
            }
            .navigationTitle("Meer")
        }
    }
}

struct OpenView: View {
    @State private var items: [OpenEindje] = []
    @State private var nieuw = ""
    var body: some View {
        List {
            Section {
                HStack {
                    TextField("waar wacht je op?", text: $nieuw).onSubmit { Task { await voegToe() } }
                    Button { Task { await voegToe() } } label: { Image(systemName: "plus.circle.fill").font(.title2) }
                }
            }
            Section {
                if items.isEmpty { Text("Alles afgehandeld. 🎉").foregroundStyle(.secondary) }
                ForEach(items) { o in
                    Button { Task { await klaar(o.id) } } label: {
                        Label(o.tekst, systemImage: "circle").foregroundStyle(o.oud ? .orange : .primary)
                    }
                }
            } footer: { Text("Tik om af te vinken. Oranje: staat al 5 dagen of langer open.") }
        }
        .navigationTitle("Open eindjes")
        .task { items = (try? await API.get("api/open")) ?? [] }
        .refreshable { items = (try? await API.get("api/open")) ?? [] }
    }
    func voegToe() async {
        let t = nieuw; nieuw = ""
        if let l: [OpenEindje] = try? await API.post("api/open", ["actie": "toevoegen", "tekst": t]) { items = l }
    }
    func klaar(_ id: Int) async {
        if let l: [OpenEindje] = try? await API.post("api/open", ["actie": "klaar", "id": id]) { withAnimation { items = l } }
    }
}

struct NotesView: View {
    @State private var notes: [Notitie] = []
    @State private var nieuw = ""
    var body: some View {
        List {
            Section {
                HStack {
                    TextField("iets onthouden…", text: $nieuw).onSubmit { Task { await voegToe() } }
                    Button { Task { await voegToe() } } label: { Image(systemName: "plus.circle.fill").font(.title2) }
                }
            }
            Section {
                ForEach(notes) { n in
                    VStack(alignment: .leading) { Text(n.text); Text(n.datum).font(.caption).foregroundStyle(.secondary) }
                }
                .onDelete { idx in Task { for i in idx { if let l: [Notitie] = try? await API.post("api/notities", ["actie": "weg", "id": notes[i].id]) { notes = l } } } }
            }
        }
        .navigationTitle("Notities")
        .task { notes = (try? await API.get("api/notities")) ?? [] }
    }
    func voegToe() async {
        let t = nieuw; nieuw = ""
        if let l: [Notitie] = try? await API.post("api/notities", ["actie": "toevoegen", "tekst": t]) { notes = l }
    }
}

struct ExpensesView: View {
    @State private var data: Uitgaven?
    @State private var foto: PhotosPickerItem?
    @State private var camera = false
    @State private var melding: String?
    @State private var bezig = false

    var body: some View {
        List {
            Section("Deze maand") {
                Text(data?.totaal ?? "–").font(.largeTitle.bold())
                ForEach(data?.categorieen ?? [], id: \.self) { c in
                    LabeledContent(c.first ?? "", value: c.last ?? "")
                }
            }
            Section {
                Button { camera = true } label: { Label("Bon fotograferen", systemImage: "camera") }
                PhotosPicker(selection: $foto, matching: .images) { Label("Bon uit foto's kiezen", systemImage: "photo") }
                if bezig { HStack { ProgressView(); Text("Bon lezen…") } }
                if let melding { Text(melding).font(.footnote) }
            }
            Section("Bonnen") {
                ForEach(data?.bonnen ?? []) { b in
                    VStack(alignment: .leading) { Text(b.tekst); Text(b.categorie).font(.caption).foregroundStyle(.secondary) }
                }
                .onDelete { idx in Task { for i in idx { if let id = data?.bonnen[i].id { data = try? await API.post("api/uitgaven", ["actie": "weg", "id": id]) } } } }
            }
        }
        .navigationTitle("Uitgaven")
        .task { data = try? await API.get("api/uitgaven") }
        .onChange(of: foto) {
            Task {
                guard let item = foto, let raw = try? await item.loadTransferable(type: Data.self) else { return }
                await stuur(raw)
                foto = nil
            }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { image in
                camera = false
                if let jpg = image?.jpegData(compressionQuality: 0.8) { Task { await stuur(jpg) } }
            }.ignoresSafeArea()
        }
    }

    func stuur(_ raw: Data) async {
        bezig = true; defer { bezig = false }
        let jpg = UIImage(data: raw)?.jpegData(compressionQuality: 0.8) ?? raw
        do {
            let a: Antwoorden = try await API.uploadPhoto("api/bon", jpeg: jpg)
            melding = a.antwoorden.joined(separator: "\n")
            data = try? await API.get("api/uitgaven")
        } catch { melding = error.localizedDescription }
    }
}

struct CameraPicker: UIViewControllerRepresentable {
    let klaar: (UIImage?) -> Void
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let p = UIImagePickerController()
        p.sourceType = UIImagePickerController.isSourceTypeAvailable(.camera) ? .camera : .photoLibrary
        p.delegate = context.coordinator
        return p
    }
    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(klaar: klaar) }
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let klaar: (UIImage?) -> Void
        init(klaar: @escaping (UIImage?) -> Void) { self.klaar = klaar }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            klaar(info[.originalImage] as? UIImage)
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { klaar(nil) }
    }
}

struct SettingsView: View {
    @AppStorage("serverURL") private var serverURL = ""
    var body: some View {
        Form {
            Section {
                TextField("https://msi-bot-ge70-2pe.tailfc001d.ts.net", text: $serverURL)
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
            } header: { Text("Adres van de bot") } footer: {
                Text("Leeg laten voor het standaardadres. De app werkt alleen als Tailscale aan staat.")
            }
        }
        .navigationTitle("Instellingen")
    }
}
