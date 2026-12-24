import PocagiKit
import SwiftUI

@main
struct PocagiControllerApp: App {
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView().environmentObject(model)
        }
    }
}

/// App state: this phone's identity, the paired agents, and the (not yet connected) transport.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var agents: [PairedAgent] = []
    @Published private(set) var identityError: String?
    let transport: AgentTransport = NotConnected()
    private let store = PairedAgentStore.appDefault()
    private(set) var identity: Identity?

    init() {
        agents = store.agents
        do { identity = try Identity.loadOrCreate() } catch { identityError = "Couldn't open this phone's key: \(error)" }
    }

    func add(_ a: PairedAgent) throws {
        try store.add(a)
        agents = store.agents
    }

    func remove(_ a: PairedAgent) {
        try? store.remove(agentKey: a.agentKey)
        agents = store.agents
    }
}

struct RootView: View {
    var body: some View {
        TabView {
            AgentsView().tabItem { Label("Agents", systemImage: "desktopcomputer") }
            ApprovalsView().tabItem { Label("Approvals", systemImage: "checkmark.shield") }
        }
    }
}
