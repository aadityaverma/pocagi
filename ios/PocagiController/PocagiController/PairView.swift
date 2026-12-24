import PocagiKit
import SwiftUI
import UIKit

/// Pairing as the agent defines it (agent/src/pairing.rs). No network carries it yet, so the user moves the text:
/// paste (or scan) the agent's link, copy our signed request back, and compare the 6-digit number on both screens.
struct PairView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var label = "My computer"
    @State private var payload: PairingPayload?
    @State private var request: PairRequest?
    @State private var error: String?
    @State private var copied = false
    @State private var matched = false
    @State private var scanning = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("pocagi://pair?v=1&…", text: $link, axis: .vertical)
                        .font(.body.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    HStack {
                        Button("Paste") { link = UIPasteboard.general.string ?? "" }
                        Spacer()
                        if QRScanner.isAvailable { Button("Scan QR") { scanning = true } }
                    }
                    Button("Read link") { read() }.disabled(link.isEmpty)
                } header: {
                    Text("1. The agent's pairing link")
                } footer: {
                    Text("Shown by the pocagi agent on your computer. It works once and for two minutes.")
                }
                if let error { Text(error).foregroundStyle(.red) }
                if let payload, let request, let id = model.identity {
                    Section {
                        Text(request.json()).font(.caption.monospaced()).textSelection(.enabled)
                        Button(copied ? "Copied" : "Copy request") {
                            UIPasteboard.general.string = request.json()
                            copied = true
                        }
                    } header: {
                        Text("2. Give the agent this request")
                    } footer: {
                        Text("It holds this phone's public key and a signature. Nothing secret.")
                    }
                    Section {
                        Text(payload.shortAuthString(peer: id.publicKey))
                            .font(.system(size: 44, weight: .semibold, design: .monospaced))
                            .frame(maxWidth: .infinity)
                        Toggle("The computer shows the same number", isOn: $matched)
                    } header: {
                        Text("3. Compare this number")
                    } footer: {
                        Text("If the numbers differ, stop: someone else may be in the middle. Confirm on the computer only if they match.")
                    }
                    Section("4. Name it") {
                        TextField("Label", text: $label)
                        Button("Save pairing") { save(payload, id) }.disabled(!matched || label.isEmpty)
                    }
                }
            }
            .navigationTitle("Pair an agent")
            .toolbar { Button("Cancel") { dismiss() } }
            .sheet(isPresented: $scanning) {
                QRScanner { text in
                    link = text
                    scanning = false
                    read()
                }
            }
        }
    }

    private func read() {
        error = nil; request = nil; payload = nil; copied = false; matched = false
        guard let id = model.identity else { return }
        do {
            let p = try PairingPayload.parse(link.trimmingCharacters(in: .whitespacesAndNewlines))
            request = try PairRequest.sign(p, with: id.key)
            payload = p
        } catch PairingError.malformed(let why) {
            error = "That isn't a pairing link (\(why))."
        } catch {
            self.error = "Couldn't sign: \(error)"
        }
    }

    private func save(_ p: PairingPayload, _ id: Identity) {
        do {
            try model.add(PairedAgent(agentKey: Hex.encodeHex(p.agentKey), label: label, pairedAt: Date(),
                                      sas: p.shortAuthString(peer: id.publicKey)))
            dismiss()
        } catch {
            self.error = "Couldn't save: \(error)"
        }
    }
}
