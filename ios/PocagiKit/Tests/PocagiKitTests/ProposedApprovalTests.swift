import CryptoKit
import XCTest
@testable import PocagiKit

// PROPOSAL tests (docs/R6-approval-proposal.md). The vector comes from RFC 8032 Ed25519 in Python with the same
// encoding, so the agent side (Rust, ed25519-dalek) can check the identical bytes and signature.
final class ProposedApprovalTests: XCTestCase {
    typealias PA = ProposedApproval
    let requester = Hex.decode("8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394")!
    let now: UInt64 = 1_700_000_000_000

    func request(command: String? = "ls -la", expires: UInt64 = 1_700_000_120_000) -> PA.Request {
        PA.Request(agentKey: V.agent, session: "s-1", id: "a1", requester: requester, tool: "run_command",
                   command: command, cwd: "/home/u", paths: ["/home/u"], kind: .command,
                   requestedAtMs: 1_699_999_990_000, expiresAtMs: expires)
    }

    func testVector() throws {
        let r = request()
        XCTAssertEqual(Hex.encode(r.actionDigest()), "e35515fb976d652f6c6a5ed62160fe87e025f7c29611a128e44e09e452669d17")
        let d = try PA.decide(r, .approve, key: V.joiner, pairedAgent: V.agent, nowMs: now, nonce: Data(repeating: 9, count: 16))
        XCTAssertEqual(d.deadlineMs, 1_700_000_120_000) // the request's expiry is earlier than now + 5 min
        XCTAssertEqual(Hex.encode(d.signedBytes), "706f636167692d617070726f76616c2d76312bc2800b3316e009209ffd757dab19ccf0ae84bc7ae90654e1e81712d270f6538a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5ce35515fb976d652f6c6a5ed62160fe87e025f7c29611a128e44e09e452669d1701090909090909090909090909090909090000018bcfe568000000018bcfe73cc000000003732d31")
        let reference = Hex.decode("4015e95555bca58cda3e885ec69198aa521624bee4d1d9d1afa8150e26bade8ab6ce63b0a930ca92f7163d534a667c373d3e7c20c346ad34c7f4fdb57ac0920d")!
        XCTAssertTrue(V.joiner.publicKey.isValidSignature(reference, for: d.signedBytes))
        XCTAssertTrue(V.joiner.publicKey.isValidSignature(d.signature, for: d.signedBytes))
    }

    func testDigestSeparatesFields() {
        let a = request(command: "ls -la").actionDigest()
        XCTAssertNotEqual(a, request(command: "ls -l").actionDigest())
        XCTAssertNotEqual(a, request(command: nil).actionDigest())
        XCTAssertNotEqual(request(command: "").actionDigest(), request(command: nil).actionDigest())
        XCTAssertNotEqual(a, request(expires: 1_700_000_120_001).actionDigest())
    }

    func testDeadlineIsCappedAtFiveMinutes() throws {
        let d = try PA.decide(request(expires: now + 3_600_000), .deny, key: V.joiner, pairedAgent: V.agent, nowMs: now)
        XCTAssertEqual(d.deadlineMs, now + PA.maxTTLms)
        XCTAssertThrowsError(try PA.decide(request(expires: now), .approve, key: V.joiner, pairedAgent: V.agent, nowMs: now))
        XCTAssertThrowsError(try PA.decide(request(), .approve, key: V.joiner, pairedAgent: V.peer, nowMs: now))
    }

    func testVerifierRules() throws {
        let r = request()
        let owners: Set<Data> = [V.peer]
        let d = try PA.decide(r, .approve, key: V.joiner, pairedAgent: V.agent, nowMs: now)
        var seen = Set<Data>()
        func check(_ d: PA.Decision, pending: PA.Request? = nil, session: String = "s-1", owners: Set<Data>? = nil,
                   at t: UInt64? = nil) -> Result<PA.Verdict, PA.Refusal> {
            PA.verify(d, pending: pending ?? r, agentKey: V.agent, session: session, owners: owners ?? [V.peer],
                      seen: &seen, nowMs: t ?? now + 1000)
        }
        XCTAssertEqual(check(d, session: "s-2"), .failure(.wrongSession))
        XCTAssertEqual(check(d, pending: request(command: "rm -rf /")), .failure(.actionMismatch))
        XCTAssertEqual(check(d, owners: []), .failure(.notOwner))
        XCTAssertEqual(check(d, at: r.expiresAtMs), .failure(.expired))
        XCTAssertEqual(PA.verify(d, pending: r, agentKey: V.agent, session: "s-1", owners: owners, seen: &seen, nowMs: now + 1000),
                       .success(.approve))
        XCTAssertEqual(check(d), .failure(.replay))

        // Tampering with any signed field breaks the signature.
        let forged = PA.Decision(agentKey: d.agentKey, approver: d.approver, requestId: d.requestId, action: d.action,
                                 verdict: .approve, nonce: d.nonce, issuedAtMs: d.issuedAtMs, deadlineMs: d.deadlineMs + 1,
                                 session: d.session, signature: d.signature)
        XCTAssertEqual(check(forged), .failure(.badSignature))

        // The requester can't approve its own request, even as an owner.
        let selfKey = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(repeating: 2, count: 32))
        let own = try PA.decide(r, .approve, key: selfKey, pairedAgent: V.agent, nowMs: now)
        XCTAssertEqual(check(own, owners: [requester]), .failure(.approverIsRequester))
    }

    func testWireRoundTripAndStrictParsing() throws {
        let d = try PA.decide(request(), .approve, key: V.joiner, pairedAgent: V.agent, nowMs: now)
        let json = PA.WireDecision.encode(d)
        XCTAssertEqual(try PA.WireDecision.parse(json), d)
        func mutate(_ k: String, _ v: Any?) -> String {
            var o = try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [String: Any]
            o[k] = v
            return String(decoding: try! JSONSerialization.data(withJSONObject: o), as: UTF8.self)
        }
        let sigHex = Hex.encode(d.signature)
        let cases: [(String, Any?, PA.WireError)] = [
            ("verdict", "maybe", .badVerdict), ("verdict", 2, .badVerdict), ("verdict", nil, .badVerdict),
            ("v", 2, .badVersion),
            ("agent_key", String(Hex.encode(d.agentKey).dropLast(2)), .badField("agent_key")),
            ("approver", Hex.encode(d.approver) + "00", .badField("approver")),
            ("action", Hex.encode(d.action).uppercased(), .badField("action")),
            ("nonce", String(repeating: "0", count: 30), .badField("nonce")),
            ("sig", String(sigHex.dropLast(2)), .badField("sig")),
            ("sig", sigHex + "00", .badField("sig")),
            ("deadline_ms", -1, .badField("deadline_ms")), ("deadline_ms", 1.5, .badField("deadline_ms")),
            ("session", "", .badField("session")),
        ]
        for (k, v, e) in cases {
            XCTAssertThrowsError(try PA.WireDecision.parse(mutate(k, v)), k) { XCTAssertEqual($0 as? PA.WireError, e, k) }
        }
        XCTAssertThrowsError(try PA.WireDecision.parse("not json"))
    }
}
