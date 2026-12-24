import CryptoKit
import Foundation

// PROPOSAL ONLY: docs/R6-approval-proposal.md. No pocagi agent verifies these bytes yet (lane
// pocagi/R6-approval-protocol). Until one does, the app has no transport that could send a Decision
// (see NotConnected), so nothing here approves anything for real.
//
// The phone signs a decision over a digest of the exact action the agent asked about, bound to the agent's key, the
// agent's current session, a fresh nonce and a deadline at most 5 minutes ahead (the swarm rules in agent/src/net/swarm.rs).
// The agent recomputes the digest from its own pending record, never from the phone's copy.

public enum ProposedApproval {
    public static let actionDomain = Data("pocagi-approval-action-v1".utf8)
    public static let decisionDomain = Data("pocagi-approval-v1".utf8)
    /// Same as swarm.rs MAX_TTL_MS.
    public static let maxTTLms: UInt64 = 5 * 60 * 1000
    /// How far the phone's clock may run ahead of the agent's.
    public static let maxSkewMs: UInt64 = 30 * 1000

    public enum Kind: Equatable, Codable {
        case command
        case controlSession(secs: UInt64)
    }

    /// What the agent would send: policy.rs PendingApproval, plus its key and session.
    public struct Request: Equatable, Codable, Identifiable {
        public let v: Int
        public let agentKey: Data   // 32
        public let session: String  // the agent's run id (swarm root_id)
        public let id: String       // ApprovalId
        public let requester: Data  // 32, the peer that asked
        public let tool: String     // e.g. "run_command"
        public let command: String?
        public let cwd: String?
        public let paths: [String]
        public let kind: Kind
        public let requestedAtMs: UInt64
        public let expiresAtMs: UInt64

        public init(agentKey: Data, session: String, id: String, requester: Data, tool: String, command: String?,
                    cwd: String?, paths: [String], kind: Kind, requestedAtMs: UInt64, expiresAtMs: UInt64) {
            v = 1
            self.agentKey = agentKey; self.session = session; self.id = id; self.requester = requester
            self.tool = tool; self.command = command; self.cwd = cwd; self.paths = paths; self.kind = kind
            self.requestedAtMs = requestedAtMs; self.expiresAtMs = expiresAtMs
        }

        /// SHA-256 over every field the user is shown, length-prefixed so no two actions share bytes.
        public func actionDigest() -> Data {
            var b = ProposedApproval.actionDomain
            b.appendField(Data(id.utf8))
            b.append(requester)
            b.appendField(Data(tool.utf8))
            b.appendOptional(command)
            b.appendOptional(cwd)
            b.appendU32(UInt32(paths.count))
            for p in paths { b.appendField(Data(p.utf8)) }
            switch kind {
            case .command: b.append(0); b.appendU64(0)
            case .controlSession(let secs): b.append(1); b.appendU64(secs)
            }
            b.appendU64(expiresAtMs)
            return Data(SHA256.hash(data: b))
        }
    }

    public enum Verdict: UInt8, Codable { case deny = 0, approve = 1 }

    public struct Decision: Equatable {
        public let agentKey: Data
        public let approver: Data
        public let requestId: String
        public let action: Data
        public let verdict: Verdict
        public let nonce: Data
        public let issuedAtMs: UInt64
        public let deadlineMs: UInt64
        public let session: String
        public let signature: Data

        /// The exact bytes the signature covers.
        public static func signedBytes(agentKey: Data, approver: Data, action: Data, verdict: Verdict, nonce: Data,
                                       issuedAtMs: UInt64, deadlineMs: UInt64, session: String) -> Data {
            var b = ProposedApproval.decisionDomain
            b.append(agentKey)
            b.append(approver)
            b.append(action)
            b.append(verdict.rawValue)
            b.append(nonce)
            b.appendU64(issuedAtMs)
            b.appendU64(deadlineMs)
            b.appendField(Data(session.utf8))
            return b
        }

        public var signedBytes: Data {
            Self.signedBytes(agentKey: agentKey, approver: approver, action: action, verdict: verdict, nonce: nonce,
                             issuedAtMs: issuedAtMs, deadlineMs: deadlineMs, session: session)
        }
    }

    public enum DecideError: Error, Equatable {
        case expired, notOurAgent
    }

    /// Signs a decision. The deadline is the earlier of now + 5 minutes and the request's own expiry.
    public static func decide(_ r: Request, _ verdict: Verdict, key: Curve25519.Signing.PrivateKey,
                              pairedAgent: Data, nowMs: UInt64, nonce: Data? = nil) throws -> Decision {
        guard r.agentKey == pairedAgent else { throw DecideError.notOurAgent }
        let deadline = min(nowMs + maxTTLms, r.expiresAtMs)
        guard deadline > nowMs else { throw DecideError.expired }
        let n = nonce ?? Data((0..<16).map { _ in UInt8.random(in: 0...255) })
        let approver = key.publicKey.rawRepresentation
        let action = r.actionDigest()
        let bytes = Decision.signedBytes(agentKey: r.agentKey, approver: approver, action: action, verdict: verdict,
                                         nonce: n, issuedAtMs: nowMs, deadlineMs: deadline, session: r.session)
        return Decision(agentKey: r.agentKey, approver: approver, requestId: r.id, action: action, verdict: verdict,
                        nonce: n, issuedAtMs: nowMs, deadlineMs: deadline, session: r.session,
                        signature: try key.signature(for: bytes))
    }

    public enum Refusal: Error, Equatable {
        case badSignature, wrongAgent, wrongSession, actionMismatch, notOwner, approverIsRequester
        case fromTheFuture, expired, deadlineTooFar, replay
    }

    /// What the agent side is proposed to check, in this order. `pending` is the agent's own record; `owners` the
    /// keys holding a live Owner grant; `seen` the (approver, nonce) pairs kept until their deadline.
    /// Lives here so the Swift tests pin the rules down; the real check belongs in the agent.
    public static func verify(_ d: Decision, pending: Request, agentKey: Data, session: String, owners: Set<Data>,
                              seen: inout Set<Data>, nowMs: UInt64) -> Result<Verdict, Refusal> {
        guard let pk = try? Curve25519.Signing.PublicKey(rawRepresentation: d.approver),
              pk.isValidSignature(d.signature, for: d.signedBytes) else { return .failure(.badSignature) }
        guard d.agentKey == agentKey else { return .failure(.wrongAgent) }
        guard d.session == session else { return .failure(.wrongSession) }
        guard d.requestId == pending.id, d.action == pending.actionDigest() else { return .failure(.actionMismatch) }
        guard owners.contains(d.approver) else { return .failure(.notOwner) }
        guard d.approver != pending.requester else { return .failure(.approverIsRequester) }
        guard d.issuedAtMs <= nowMs + maxSkewMs else { return .failure(.fromTheFuture) }
        guard nowMs < d.deadlineMs, nowMs < pending.expiresAtMs else { return .failure(.expired) }
        guard d.deadlineMs <= nowMs + maxTTLms + maxSkewMs, d.deadlineMs <= d.issuedAtMs + maxTTLms
        else { return .failure(.deadlineTooFar) }
        let key = d.approver + d.nonce
        guard !seen.contains(key) else { return .failure(.replay) }
        seen.insert(key)
        return .success(d.verdict)
    }
}

extension Data {
    mutating func appendU32(_ v: UInt32) { Swift.withUnsafeBytes(of: v.bigEndian) { append(contentsOf: $0) } }
    mutating func appendU64(_ v: UInt64) { Swift.withUnsafeBytes(of: v.bigEndian) { append(contentsOf: $0) } }
    /// u32 big-endian length, then the bytes.
    mutating func appendField(_ d: Data) { appendU32(UInt32(d.count)); append(d) }
    /// 0x00 for none; 0x01 then a field.
    mutating func appendOptional(_ s: String?) {
        if let s { append(1); appendField(Data(s.utf8)) } else { append(0) }
    }
}

extension ProposedApproval {
    public enum WireError: Error, Equatable {
        case notJSON, badVersion, badField(String), badVerdict
    }

    /// The phone-to-agent JSON (PROPOSAL), parsed strictly: exact hex lengths, verdict "approve" or "deny" only.
    public enum WireDecision {
        public static func encode(_ d: Decision) -> String {
            let o: [String: Any] = [
                "v": 1, "agent_key": Hex.encode(d.agentKey), "approver": Hex.encode(d.approver), "id": d.requestId,
                "action": Hex.encode(d.action), "verdict": d.verdict == .approve ? "approve" : "deny",
                "nonce": Hex.encode(d.nonce), "issued_at_ms": d.issuedAtMs, "deadline_ms": d.deadlineMs,
                "session": d.session, "sig": Hex.encode(d.signature),
            ]
            let data = (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])) ?? Data()
            return String(decoding: data, as: UTF8.self)
        }

        public static func parse(_ json: String) throws -> Decision {
            guard let o = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] else {
                throw WireError.notJSON
            }
            guard let v = o["v"] as? NSNumber, !isBool(v), v.intValue == 1, v.doubleValue == 1 else { throw WireError.badVersion }
            func hex(_ k: String, _ n: Int) throws -> Data {
                guard let s = o[k] as? String, s.count == 2 * n, s == s.lowercased(), let d = Hex.decode(s), d.count == n
                else { throw WireError.badField(k) }
                return d
            }
            func str(_ k: String) throws -> String {
                guard let s = o[k] as? String, !s.isEmpty else { throw WireError.badField(k) }
                return s
            }
            func u64(_ k: String) throws -> UInt64 {
                guard let n = o[k] as? NSNumber, !isBool(n), let v = UInt64(exactly: n.doubleValue),
                      n.doubleValue == n.doubleValue.rounded() else { throw WireError.badField(k) }
                return v
            }
            func isBool(_ n: NSNumber) -> Bool { CFGetTypeID(n) == CFBooleanGetTypeID() }
            let verdict: Verdict
            switch o["verdict"] as? String {
            case "approve": verdict = .approve
            case "deny": verdict = .deny
            default: throw WireError.badVerdict
            }
            return Decision(agentKey: try hex("agent_key", 32), approver: try hex("approver", 32), requestId: try str("id"),
                            action: try hex("action", 32), verdict: verdict, nonce: try hex("nonce", 16),
                            issuedAtMs: try u64("issued_at_ms"), deadlineMs: try u64("deadline_ms"),
                            session: try str("session"), signature: try hex("sig", 64))
        }
    }
}
