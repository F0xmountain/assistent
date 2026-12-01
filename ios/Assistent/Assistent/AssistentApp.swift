import SwiftUI

@main
struct AssistentApp: App {
    var body: some Scene {
        WindowGroup {
            RootView()
                .tint(.teal)
        }
    }
}

struct RootView: View {
    var body: some View {
        TabView {
            Tab("Vandaag", systemImage: "sun.max") { TodayView() }
            Tab("Chat", systemImage: "bubble.left.and.bubble.right") { ChatView() }
            Tab("Agenda", systemImage: "calendar") { AgendaView() }
            Tab("Lijsten", systemImage: "checklist") { ListsView() }
            Tab("Meer", systemImage: "square.grid.2x2") { MoreView() }
        }
    }
}
