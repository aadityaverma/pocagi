import CryptoKit
import Foundation
import Security

/// This phone's Ed25519 identity. The Secure Enclave only does P-256, so the 32-byte seed is a Keychain item
/// (this device only, after first unlock), as C6 9.1 says. It never leaves the Keychain except to sign.
public final class Identity {
    public let key: Curve25519.Signing.PrivateKey
    public var publicKey: Data { key.publicKey.rawRepresentation }
    public var publicKeyHex: String { Hex.encode(publicKey) }

    init(key: Curve25519.Signing.PrivateKey) { self.key = key }

    /// Loads the identity, creating it on first use.
    public static func loadOrCreate(store: SecretStore = KeychainStore()) throws -> Identity {
        if let seed = try store.read(), let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: seed) {
            return Identity(key: key)
        }
        let key = Curve25519.Signing.PrivateKey()
        try store.write(key.rawRepresentation)
        return Identity(key: key)
    }
}

public protocol SecretStore {
    func read() throws -> Data?
    func write(_ data: Data) throws
    func delete() throws
}

public struct KeychainError: Error, Equatable { public let status: OSStatus }

public struct KeychainStore: SecretStore {
    let service: String
    let account: String

    public init(service: String = "com.pocagi.controller", account: String = "identity-ed25519") {
        self.service = service
        self.account = account
    }

    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    public func read() throws -> Data? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return out as? Data
    }

    public func write(_ data: Data) throws {
        var q = query
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(q as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func delete() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}

/// For tests and previews.
public final class MemoryStore: SecretStore {
    var data: Data?
    public init(_ data: Data? = nil) { self.data = data }
    public func read() throws -> Data? { data }
    public func write(_ d: Data) throws { data = d }
    public func delete() throws { data = nil }
}
