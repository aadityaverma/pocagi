import Foundation

/// An agent this phone has paired with. Only public facts: its key, a label the user chose, and when.
public struct PairedAgent: Codable, Equatable, Identifiable {
    public var id: String { agentKey }
    public let agentKey: String // hex
    public var label: String
    public let pairedAt: Date
    /// The SAS both screens showed; kept so the user can recognise the pairing later.
    public let sas: String

    public init(agentKey: String, label: String, pairedAt: Date, sas: String) {
        self.agentKey = agentKey
        self.label = label
        self.pairedAt = pairedAt
        self.sas = sas
    }
}

/// The paired-agents list, saved as JSON in the app's own files (no secrets in it).
public final class PairedAgentStore {
    public private(set) var agents: [PairedAgent] = []
    let file: URL?

    public init(file: URL?) {
        self.file = file
        if let file, let data = try? Data(contentsOf: file),
           let list = try? JSONDecoder.pocagi.decode([PairedAgent].self, from: data) {
            agents = list
        }
    }

    public static func appDefault() -> PairedAgentStore {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        return PairedAgentStore(file: dir?.appendingPathComponent("paired-agents.json"))
    }

    /// Adds or replaces (same agent key) and saves.
    public func add(_ a: PairedAgent) throws {
        agents.removeAll { $0.agentKey == a.agentKey }
        agents.append(a)
        try save()
    }

    public func remove(agentKey: String) throws {
        agents.removeAll { $0.agentKey == agentKey }
        try save()
    }

    func save() throws {
        guard let file else { return }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder.pocagi.encode(agents).write(to: file, options: [.atomic, .completeFileProtection])
    }
}

extension JSONEncoder {
    static var pocagi: JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        e.outputFormatting = [.sortedKeys]
        return e
    }
}

extension JSONDecoder {
    static var pocagi: JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }
}
