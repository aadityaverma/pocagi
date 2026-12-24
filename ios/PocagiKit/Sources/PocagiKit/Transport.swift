import Foundation

/// How the phone would reach a paired agent: receive approval requests, send signed decisions.
/// No agent speaks a network protocol for this yet (lane pocagi/R6-approval-protocol), so the only
/// implementation is NotConnected, and the app can approve nothing for real.
public protocol AgentTransport {
    var state: TransportState { get }
    func pendingRequests() async throws -> [ProposedApproval.Request]
    func send(_ decision: ProposedApproval.Decision) async throws
}

public enum TransportState: Equatable {
    case notConnected(reason: String)
}

public enum TransportError: Error, Equatable {
    case notConnected
}

public struct NotConnected: AgentTransport {
    public init() {}
    public var state: TransportState {
        .notConnected(reason: "No pocagi agent can send approvals to a phone yet. Pairing works; approvals come later.")
    }
    public func pendingRequests() async throws -> [ProposedApproval.Request] { [] }
    public func send(_ decision: ProposedApproval.Decision) async throws { throw TransportError.notConnected }
}
