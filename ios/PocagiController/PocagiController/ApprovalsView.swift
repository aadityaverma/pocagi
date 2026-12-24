import PocagiKit
import SwiftUI

/// Where approval requests will appear. No agent can send them to a phone yet (lane pocagi/R6-approval-protocol),
/// and the signed decision format is a proposal (docs/R6-approval-proposal.md), so this screen approves nothing.
struct ApprovalsView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if case .notConnected(let reason) = model.transport.state {
                        Label("Not connected", systemImage: "bolt.horizontal.circle").foregroundStyle(.secondary)
                        Text(reason).font(.callout)
                    }
                } footer: {
                    Text("When this works, each request will show the exact command, folder and requester, and your approval will be signed on this phone with its own key.")
                }
            }
            .navigationTitle("Approvals")
        }
    }
}
