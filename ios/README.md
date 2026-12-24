# pocagi iOS controller (lane R6-ios)

The iPhone and iPad app of C6 9.3 and D9. It is a **controller and approver only**: it does no seeding, runs no shell
and touches no other apps.

| What | State |
|---|---|
| This phone's identity | An Ed25519 key whose seed is a Keychain item (`AfterFirstUnlockThisDeviceOnly`). The Secure Enclave is P-256 only (C6 9.1). |
| Pairing | Byte for byte as `agent/src/pairing.rs`. Paste or scan the `pocagi://pair?v=1&…` link, copy the signed `PairRequest` back to the agent, and compare the 6-digit SAS on both screens. No network carries it yet (the same as Android). |
| Paired agents | The list, a label each, and swipe to forget. Revoking the grant stays on the computer. |
| Approvals | Screen and `AgentTransport` protocol only. The one implementation is `NotConnected`, so **nothing is approved**. The signed format is a **proposal**: `docs/R6-approval-proposal.md`. The agent side is lane `pocagi/R6-approval-protocol`. |
| Live view, takeover, audit log | Not here. The agent has no wire protocol for them yet. |
| Push (APNs) | Not chosen (C6 13.20). |

## Layout

- `PocagiKit/`: a Swift package with the logic (`Pairing`, `Identity`, `PairedAgents`, `Transport`,
  `ProposedApproval`). Run `swift test` here; it runs on macOS with no simulator. Its tests include RFC 8032
  reference vectors, so the agent (ed25519-dalek) and the app agree on the bytes.
- `PocagiController/`: the SwiftUI app (`com.pocagi.controller`, iOS 17). It depends on the package locally.

```
cd ios/PocagiKit && swift test
cd ios/PocagiController && xcodebuild -project PocagiController.xcodeproj -scheme PocagiController \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

## Before the App Store

- This needs the Apple Developer account (C6 12). The app has no team set; Xcode's automatic signing asks for one.
- App Review rejects pure web wrappers. This app is native, but it is thin until approvals work.
- The camera permission text is set (QR pairing). The app asks for no other permission.
