import CryptoKit
import XCTest
@testable import PocagiKit

// Vector from RFC 8032 Ed25519 (Python `cryptography`), with the inputs of agent/src/pairing.rs's tests:
// joiner seed [1;32], agent seed [100;32], nonce [7;16], code "123456". CryptoKit's own signatures are randomized,
// so we check that ours verify and that the reference signature verifies here.
enum V {
    static let agent = Hex.decode("2bc2800b3316e009209ffd757dab19ccf0ae84bc7ae90654e1e81712d270f653")!
    static let peer = Hex.decode("8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c")!
    static let nonce = Data(repeating: 7, count: 16)
    static let sig = "3d1d8bf433add2b5cf4221dab51d494220f40760099149a0a543928fb528947dc9e05ca7da84c59e6f9d7b156d4664b9f564d373fb750bfbaca5dab5e844f007"
    static let sas = "055812"
    static let joiner = try! Curve25519.Signing.PrivateKey(rawRepresentation: Data(repeating: 1, count: 32))
}

final class PairingTests: XCTestCase {
    func payload() throws -> PairingPayload { try PairingPayload(agentKey: V.agent, nonce: V.nonce, code: "123456") }

    func testUriRoundTripAndRustShape() throws {
        let p = try payload()
        XCTAssertEqual(p.uri, "pocagi://pair?v=1&a=\(Hex.encode(V.agent))&n=07070707070707070707070707070707&c=123456")
        XCTAssertEqual(try PairingPayload.parse(p.uri), p)
        XCTAssertEqual(try PairingPayload.parse(p.uri + "&x=extra"), p) // unknown keys ignored, like from_uri
    }

    func testBadUrisAreRefused() {
        let good = "pocagi://pair?v=1&a=\(Hex.encode(V.agent))&n=07070707070707070707070707070707&c=123456"
        let cases: [(String, String)] = [
            ("https://pocagi.com/pair?v=1", "not a pairing uri"),
            (good.replacingOccurrences(of: "v=1", with: "v=2"), "unsupported version"),
            (good.replacingOccurrences(of: "&c=123456", with: ""), "missing c"),
            (good.replacingOccurrences(of: "c=123456", with: "c=12345a"), "bad code"),
            (good.replacingOccurrences(of: "c=123456", with: "c=1234567"), "bad code"),
            (good.replacingOccurrences(of: "n=0707", with: "n=07"), "bad nonce"),
            (good.replacingOccurrences(of: "a=2b", with: "a=zz"), "bad agent key"),
        ]
        for (uri, why) in cases {
            XCTAssertThrowsError(try PairingPayload.parse(uri)) { XCTAssertEqual($0 as? PairingError, .malformed(why), uri) }
        }
    }

    func testSignedBytesSasAndReferenceSignature() throws {
        let p = try payload()
        XCTAssertEqual(V.joiner.publicKey.rawRepresentation, V.peer)
        XCTAssertEqual(p.signedMessage(), Data("pocagi-pair-v1".utf8) + V.agent + V.nonce + Data("123456".utf8))
        XCTAssertEqual(p.shortAuthString(peer: V.peer), V.sas)
        let reference = PairRequest(peer: Hex.encode(V.peer), code: "123456", sig: V.sig)
        XCTAssertTrue(reference.verifies(for: p))
    }

    func testOurRequestVerifiesAndBindsEverything() throws {
        let p = try payload()
        let r = try PairRequest.sign(p, with: V.joiner)
        XCTAssertEqual(r.peer, Hex.encode(V.peer))
        XCTAssertTrue(r.verifies(for: p))
        XCTAssertFalse(r.verifies(for: try PairingPayload(agentKey: V.agent, nonce: V.nonce, code: "654321")))
        XCTAssertFalse(r.verifies(for: try PairingPayload(agentKey: V.agent, nonce: Data(repeating: 8, count: 16), code: "123456")))
        XCTAssertFalse(r.verifies(for: try PairingPayload(agentKey: V.peer, nonce: V.nonce, code: "123456")))
        XCTAssertEqual(r.json(), #"{"code":"123456","peer":"\#(r.peer)","sig":"\#(r.sig)"}"#)
    }

    func testResponseMustNameOurAgentAndOurSas() throws {
        let p = try payload()
        XCTAssertTrue(PairResponse(agent_key: Hex.encode(V.agent), sas: V.sas).matches(p, peer: V.peer))
        XCTAssertFalse(PairResponse(agent_key: Hex.encode(V.agent), sas: "000000").matches(p, peer: V.peer))
        XCTAssertFalse(PairResponse(agent_key: Hex.encode(V.peer), sas: V.sas).matches(p, peer: V.peer))
    }

    func testIdentityIsCreatedOnceAndReloaded() throws {
        let store = MemoryStore()
        let a = try Identity.loadOrCreate(store: store)
        let b = try Identity.loadOrCreate(store: store)
        XCTAssertEqual(a.publicKey, b.publicKey)
        XCTAssertEqual(try store.read()?.count, 32)
    }

    func testPairedAgentsPersist() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
        let s = PairedAgentStore(file: file)
        try s.add(PairedAgent(agentKey: "aa", label: "Laptop", pairedAt: Date(timeIntervalSince1970: 1), sas: "123456"))
        try s.add(PairedAgent(agentKey: "aa", label: "Work laptop", pairedAt: Date(timeIntervalSince1970: 2), sas: "123456"))
        XCTAssertEqual(PairedAgentStore(file: file).agents.map(\.label), ["Work laptop"])
        try s.remove(agentKey: "aa")
        XCTAssertTrue(PairedAgentStore(file: file).agents.isEmpty)
    }

    func testNotConnectedSendsNothing() async {
        let t = NotConnected()
        let pending = try? await t.pendingRequests()
        XCTAssertEqual(pending, [])
        do {
            let d = ProposedApproval.Decision(agentKey: V.agent, approver: V.peer, requestId: "a1", action: Data(count: 32),
                                              verdict: .approve, nonce: Data(count: 16), issuedAtMs: 0, deadlineMs: 1,
                                              session: "s", signature: Data(count: 64))
            try await t.send(d)
            XCTFail("sent")
        } catch {
            XCTAssertEqual(error as? TransportError, .notConnected)
        }
    }
}
