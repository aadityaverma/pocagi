import CryptoKit
import Foundation

// Pairing with a pocagi agent, byte for byte as agent/src/pairing.rs does it:
//   QR / link:  pocagi://pair?v=1&a=<agent key hex>&n=<16-byte nonce hex>&c=<6 digits>
//   request:    {"peer": <our Ed25519 public key hex>, "code": "123456", "sig": <hex>}
//               sig = Ed25519 over "pocagi-pair-v1" ‖ agent key (32) ‖ nonce (16) ‖ code (ASCII)
//   SAS:        SHA-256("pocagi-sas-v1" ‖ agent key ‖ peer ‖ nonce), first 4 bytes big-endian mod 1,000,000, 6 digits
// No transport carries the request yet (same as Android): the user copies it to the agent, and both screens show
// the SAS, which the owner compares before confirming on the agent.

public enum PairingError: Error, Equatable {
    case malformed(String)
}

public struct PairingPayload: Equatable {
    public let agentKey: Data // 32 bytes
    public let nonce: Data    // 16 bytes
    public let code: String   // 6 ASCII digits

    public init(agentKey: Data, nonce: Data, code: String) throws {
        guard agentKey.count == 32 else { throw PairingError.malformed("bad agent key") }
        guard nonce.count == 16 else { throw PairingError.malformed("bad nonce") }
        guard Self.validCode(code) else { throw PairingError.malformed("bad code") }
        self.agentKey = agentKey
        self.nonce = nonce
        self.code = code
    }

    public static func validCode(_ c: String) -> Bool {
        c.utf8.count == 6 && c.utf8.allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
    }

    /// Parses the link the agent shows (or the QR's text). Unknown keys are ignored, `v` must be 1.
    public static func parse(_ uri: String) throws -> PairingPayload {
        let prefix = "pocagi://pair?"
        guard uri.hasPrefix(prefix) else { throw PairingError.malformed("not a pairing uri") }
        var v: Substring?, a: Substring?, n: Substring?, c: Substring?
        for kv in uri.dropFirst(prefix.count).split(separator: "&", omittingEmptySubsequences: false) {
            guard let eq = kv.firstIndex(of: "=") else { continue }
            let value = kv[kv.index(after: eq)...]
            switch kv[..<eq] {
            case "v": v = value
            case "a": a = value
            case "n": n = value
            case "c": c = value
            default: break
            }
        }
        guard v == "1" else { throw PairingError.malformed("unsupported version") }
        guard let a else { throw PairingError.malformed("missing a") }
        guard let key = Hex.decode(String(a)), key.count == 32 else { throw PairingError.malformed("bad agent key") }
        guard let n else { throw PairingError.malformed("missing n") }
        guard let nonce = Hex.decode(String(n)), nonce.count == 16 else { throw PairingError.malformed("bad nonce") }
        guard let c else { throw PairingError.malformed("missing c") }
        return try PairingPayload(agentKey: key, nonce: nonce, code: String(c))
    }

    public var uri: String {
        "pocagi://pair?v=1&a=\(Hex.encode(agentKey))&n=\(Hex.encode(nonce))&c=\(code)"
    }

    static let sigDomain = Data("pocagi-pair-v1".utf8)
    static let sasDomain = Data("pocagi-sas-v1".utf8)

    /// The exact bytes our signature covers.
    public func signedMessage() -> Data {
        Self.sigDomain + agentKey + nonce + Data(code.utf8)
    }

    /// The 6-digit number both screens show for this pairing.
    public func shortAuthString(peer: Data) -> String {
        var h = SHA256()
        h.update(data: Self.sasDomain)
        h.update(data: agentKey)
        h.update(data: peer)
        h.update(data: nonce)
        let d = Array(h.finalize())
        let n = (UInt32(d[0]) << 24 | UInt32(d[1]) << 16 | UInt32(d[2]) << 8 | UInt32(d[3])) % 1_000_000
        return String(format: "%06u", n)
    }
}

/// The joining device's answer, in the agent's wire form (hex strings).
public struct PairRequest: Codable, Equatable {
    public let peer: String
    public let code: String
    public let sig: String

    public static func sign(_ payload: PairingPayload, with key: Curve25519.Signing.PrivateKey) throws -> PairRequest {
        let sig = try key.signature(for: payload.signedMessage())
        return PairRequest(peer: Hex.encode(key.publicKey.rawRepresentation), code: payload.code, sig: Hex.encode(sig))
    }

    /// The agent's check, for tests and for showing the user what was sent.
    public func verifies(for payload: PairingPayload) -> Bool {
        guard code == payload.code,
              let pk = Hex.decode(peer), let key = try? Curve25519.Signing.PublicKey(rawRepresentation: pk),
              let s = Hex.decode(sig) else { return false }
        return key.isValidSignature(s, for: payload.signedMessage())
    }

    /// One line of JSON with sorted keys, the text the user copies to the agent.
    public func json() -> String {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return String(decoding: (try? e.encode(self)) ?? Data(), as: UTF8.self)
    }
}

/// What the agent sends back. The app shows its SAS next to ours; they must match.
public struct PairResponse: Codable, Equatable {
    public let agent_key: String
    public let sas: String

    /// True only if it names the agent we scanned and carries the SAS we computed.
    public func matches(_ payload: PairingPayload, peer: Data) -> Bool {
        Hex.decode(agent_key) == payload.agentKey && sas == payload.shortAuthString(peer: peer)
    }
}
