import PocagiKit
import SwiftUI

struct AgentsView: View {
    @EnvironmentObject var model: AppModel
    @State private var pairing = false

    var body: some View {
        NavigationStack {
            List {
                if let e = model.identityError {
                    Text(e).foregroundStyle(.red)
                }
                Section {
                    if model.agents.isEmpty {
                        Text("No paired agents yet. On your computer, start pairing in the pocagi agent, then tap Pair.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(model.agents) { a in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(a.label).font(.headline)
                            Text("Key \(a.agentKey.prefix(16))…").font(.caption.monospaced()).foregroundStyle(.secondary)
                            Text("Paired \(a.pairedAt.formatted(date: .abbreviated, time: .shortened)) · number \(a.sas)")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .onDelete { idx in idx.map { model.agents[$0] }.forEach(model.remove) }
                } header: {
                    Text("Paired agents")
                } footer: {
                    Text("Removing an agent here only forgets it on this phone. Revoke its grant on the computer too.")
                }
                if let id = model.identity {
                    Section("This phone") {
                        Text(id.publicKeyHex).font(.caption.monospaced()).textSelection(.enabled)
                    }
                }
            }
            .navigationTitle("pocagi")
            .toolbar {
                Button("Pair") { pairing = true }.disabled(model.identity == nil)
            }
            .sheet(isPresented: $pairing) { PairView() }
        }
    }
}
