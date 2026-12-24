# R6: signed approvals from a paired phone (PROPOSAL)

**Status: proposal, not implemented by any agent.** The iOS controller (lane R6-ios, `ios/`) has the phone side and
tests for it. Nothing sends or verifies these messages until lane **pocagi/R6-approval-protocol** adds the agent side
(transport plus verification) and accepts or changes this format. Until then the app's only transport is
`NotConnected`, and it approves nothing.

Why: C6 9.3 says the approval signature is made **on the phone with the paired key**, and a push message only says
that something is waiting. `policy.rs` already has `Approver::OwnerDevice(PeerKey)` (Owner grant, not the requester),
but nothing signs or verifies it.

## Keys and inputs

- The phone's key is the Ed25519 identity it paired with (`agent/src/pairing.rs`), with its seed in the iOS Keychain.
- The agent's key is the `agent_key` from the pairing link.
- The session is the agent's current run id, the same value it sends as `root_id` in swarm Hellos.
  (`agent/src/net/swarm.rs`).

## Encoding

- **u32** and **u64** are big-endian.
- **field(b)** is a u32 length, then the bytes.
- **opt(s)** is `0x00` for none, or `0x01` followed by field(utf8(s)).

### Action digest (what the user is shown)

```
action = SHA-256(
  "pocagi-approval-action-v1"
  ‖ field(request id) ‖ requester key (32)
  ‖ field(tool name, e.g. "run_command") ‖ opt(command) ‖ opt(cwd)
  ‖ u32(number of paths) ‖ field(path)…           (in the agent's order)
  ‖ kind: 0x00 ‖ u64(0) for Command | 0x01 ‖ u64(secs) for ControlSession
  ‖ u64(expires_at, ms))
```

This covers the fields of `PendingApproval` (`policy.rs`) that a person decides on. The model's stated reason (`why`)
is shown on screen but is not signed, because it is advice, not the action.

### Decision (what the phone signs)

```
signed = "pocagi-approval-v1"
  ‖ agent_key (32) ‖ approver key (32) ‖ action (32)
  ‖ verdict (1 byte: 0x01 approve, 0x00 deny)
  ‖ nonce (16 random bytes) ‖ u64(issued_at, ms) ‖ u64(deadline, ms)
  ‖ field(session)
sig = Ed25519(approver seed, signed)                  (RFC 8032, no prehash)
```

The phone sets `deadline = min(issued_at + 5 min, request expires_at)` and refuses to sign an expired request, or one
from an agent it didn't pair with.

### Wire form (suggested; the transport lane decides)

Agent to phone:
`{"v":1,"agent_key","session","id","requester","tool","command"?,"cwd"?,"paths":[],"kind":{"command":{}}|{"control_session":{"secs":N}},"requested_at_ms","expires_at_ms"}`

Phone to agent:
`{"v":1,"agent_key","approver","id","action","verdict":"approve"|"deny","nonce","issued_at_ms","deadline_ms","session","sig"}`

Byte strings are lowercase hex.

## What the agent must check, in order

The order is pinned by `ProposedApproval.verify` in Swift tests.

0. The wire form is well formed. Every hex field is lowercase hex of exactly the right length: `agent_key`,
   `approver` and `action` 32 bytes, `nonce` 16 bytes, `sig` 64 bytes. `verdict` is `"approve"` or `"deny"`, and the
   byte it signs is `0x01` or `0x00`; any other value is refused. `v` is 1, and the numbers fit in a u64.
   (`ProposedApproval.WireDecision.parse` in Swift.)
1. The signature is valid over the signed bytes, using the `approver` key.
2. `agent_key` is this agent.
3. `session` is this agent's current session.
4. `id` names a pending approval, and the `action` that the agent **recomputes from its own pending record** equals the
   signed one. The phone's copy of the request is never trusted.
5. The approver holds a live **Owner** grant.
6. The approver is not the requester.
7. `issued_at` is no more than 30 s in the agent's future (clock skew).
8. Now is before `deadline`, and before the request's `expires_at`.
9. `deadline` is no more than 5 minutes after `issued_at` (swarm `MAX_TTL_MS`), and no more than 5 minutes plus the
   skew allowance after now.
10. The pair (approver, nonce) has not been seen before. Keep it until its deadline (the seen-set).
11. Then apply the verdict once. After any verdict the request is no longer pending, so a second decision is refused
    at step 4.

A push message, if one is ever added (C6 13.20), carries only "approval waiting at agent X". It carries no command text
and cannot approve anything.

## Test vector

Computed with RFC 8032 Ed25519 (Python `cryptography`). The Swift test `ProposedApprovalTests.testVector` checks the
same values, and ed25519-dalek must produce the same signature.

- Agent seed is [100;32], giving agent_key `2bc2800b3316e009209ffd757dab19ccf0ae84bc7ae90654e1e81712d270f653`.
- Approver seed is [1;32], giving `8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c`.
- Requester seed is [2;32], giving `8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394`.
- The request is:
  - id `a1`, tool `run_command`, command `ls -la`, cwd `/home/u`, paths `["/home/u"]`;
  - kind Command, expires_at 1700000120000, session `s-1`.
- The decision is approve, nonce [9;16], issued_at 1700000000000, so deadline = 1700000120000.
- Results:
  - action = `e35515fb976d652f6c6a5ed62160fe87e025f7c29611a128e44e09e452669d17`
  - signed = `706f636167692d617070726f76616c2d76312bc2800b3316e009209ffd757dab19ccf0ae84bc7ae90654e1e81712d270f6538a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5ce35515fb976d652f6c6a5ed62160fe87e025f7c29611a128e44e09e452669d1701090909090909090909090909090909090000018bcfe568000000018bcfe73cc000000003732d31`
  - sig = `4015e95555bca58cda3e885ec69198aa521624bee4d1d9d1afa8150e26bade8ab6ce63b0a930ca92f7163d534a667c373d3e7c20c346ad34c7f4fdb57ac0920d`

## Out of scope here

- Live view, and pointer or keyboard takeover. No wire protocol exists for them yet, and the board's "live view" is
  presence only.
- How approvals reach the phone. That could be the swarm hub, the relay, or a WebRTC channel; the transport lane
  decides. The bytes above don't depend on it.
