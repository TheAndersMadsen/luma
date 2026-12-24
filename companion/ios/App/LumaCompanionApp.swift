import LumaCompanionKit
import SwiftUI

@main
struct LumaCompanionApp: App {
    @StateObject private var link = PinLink()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                HomeView()
            }
            .environmentObject(link)
            .preferredColorScheme(.dark)
            .tint(Palette.accent)
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await link.refresh() } }
            }
        }
    }
}

enum Palette {
    static let accent = Color(red: 0.0, green: 1.0, blue: 0.88)
    static let card = Color(white: 0.11)
    static let raised = Color(white: 0.17)
}
