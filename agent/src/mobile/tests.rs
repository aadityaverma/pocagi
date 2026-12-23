use super::*;
use crate::keyguard::TestGuard;
use crate::pairing::{short_auth_string, QrPayload};
use crate::seed::tests::{release_key_hex, vector_release, FakeOrigin, NOW};
use std::time::Duration;

fn open(dir: &Path) -> Mobile {
    Mobile::open(dir, &release_key_hex(), Arc::new(TestGuard(1))).unwrap()
}

fn call(m: &Mobile, request: Value) -> Value {
    serde_json::from_str(&m.dispatch(&request.to_string())).unwrap()
}

fn data(m: &Mobile, request: Value) -> Value {
    let reply = call(m, request.clone());
    assert_eq!(reply["ok"], true, "{request} -> {reply}");
    reply["data"].clone()
}

fn queue(m: &Mobile, command: &str) -> String {
    data(m, json!({"op": "run", "command": command}))["id"].as_str().unwrap().to_string()
}

fn audit(m: &Mobile) -> String {
    std::fs::read_to_string(m.state_dir.join("audit.jsonl")).unwrap_or_default()
}

fn seed_now(m: &Mobile) -> Result<Value, String> {
    m.sync_at(&FakeOrigin::publish(&vector_release()), || NOW)
}

#[test]
fn the_gate_needs_opt_in_wifi_and_no_stop() {
    for opted in [false, true] {
        for wifi in [false, true] {
            for stopped in [false, true] {
                assert_eq!(seed_gate(opted, wifi, stopped), opted && wifi && !stopped);
            }
        }
    }
}

#[test]
fn seeding_is_off_until_opted_in_and_on_wifi() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    assert_eq!(data(&m, json!({"op": "status"}))["seeding"], false);
    assert!(seed_now(&m).unwrap_err().contains("Off"));
    data(&m, json!({"op": "network", "unmetered_wifi": true}));
    assert!(seed_now(&m).is_err(), "wifi alone is not consent");
    data(&m, json!({"op": "opt_in", "on": true}));
    assert_eq!(seed_now(&m).unwrap()["build"], vector_release().build.as_str());
    assert_eq!(data(&m, json!({"op": "status"}))["builds"][0], vector_release().build.as_str());
    data(&m, json!({"op": "network", "unmetered_wifi": false}));
    assert!(seed_now(&m).is_err(), "not on mobile data");
    assert!(audit(&m).contains("seed.fetch"));
}

#[test]
fn opt_in_is_remembered_but_the_network_is_not() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    m.set_network(true);
    m.set_opt_in(true).unwrap();
    assert_eq!(m.status()["seeding"], true);
    drop(m);
    let m = open(d.path());
    assert_eq!(m.status()["opted_in"], true);
    assert_eq!(m.status()["seeding"], false);
}

#[test]
fn a_build_without_a_release_key_fetches_nothing() {
    let d = tempfile::tempdir().unwrap();
    let m = Mobile::open(d.path(), "", Arc::new(TestGuard(1))).unwrap();
    m.set_network(true);
    m.set_opt_in(true).unwrap();
    assert!(seed_now(&m).unwrap_err().contains("no release key"));
    assert!(Mobile::open(d.path(), "zz", Arc::new(TestGuard(1))).is_err());
}

/// Queue, approve and return the output of one command.
fn run(m: &Mobile, command: &str) -> Value {
    let id = queue(m, command);
    data(m, json!({"op": "approve", "id": id}))
}

#[test]
fn a_command_runs_only_after_approval_and_once() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    let id = queue(&m, "write made hello  world");
    assert!(!m.sandbox().join("made").exists(), "nothing runs before approval");
    assert_eq!(data(&m, json!({"op": "pending"}))[0]["command"], "write made hello  world");
    assert_eq!(data(&m, json!({"op": "approve", "id": id}))["exit_code"], 0);
    assert_eq!(call(&m, json!({"op": "approve", "id": id}))["ok"], false, "single use");
    assert_eq!(run(&m, "cat made")["output"], "hello  world");
    assert!(audit(&m).contains("run_command.done"));
}

#[test]
fn the_file_commands_work_inside_the_sandbox() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    for c in ["mkdir sub", "write sub/a abc"] {
        assert_eq!(run(&m, c)["exit_code"], 0, "{c}");
    }
    assert_eq!(run(&m, "ls")["output"], "sub/\n");
    assert!(run(&m, "sha256 sub/a")["output"].as_str().unwrap().starts_with("ba7816bf"));
    assert!(run(&m, "help")["output"].as_str().unwrap().contains("rm <path>"));
    for c in ["rm sub/a", "rm sub"] {
        assert_eq!(run(&m, c)["exit_code"], 0, "{c}");
    }
    assert_eq!(run(&m, "rm .")["exit_code"], 1);
    assert_eq!(run(&m, "rm sub/..")["exit_code"], 1);
    std::fs::write(m.sandbox().join("big"), vec![b'x'; 100_000]).unwrap();
    let out = run(&m, "cat big");
    assert_eq!((out["truncated"].as_bool(), out["output"].as_str().unwrap().len()), (Some(true), 65536));
}

#[test]
fn there_is_no_shell() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    for c in ["sh -c id", "/system/bin/sh", "touch x", "ls; rm x", "cat a | sh", "echo $(id)"] {
        assert_eq!(run(&m, c)["exit_code"], 1, "{c}");
    }
    assert_eq!(std::fs::read_dir(m.sandbox()).unwrap().count(), 0);
}

#[test]
fn no_command_reaches_the_grants_audit_log_or_key() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    let agent = m.state_dir.canonicalize().unwrap();
    // Links a command cannot make, planted as if something else had.
    std::os::unix::fs::symlink(&agent, m.sandbox().join("dir")).unwrap();
    for name in ["state.json", "audit.jsonl", "audit.jsonl.head", "identity.key"] {
        std::os::unix::fs::symlink(agent.join(name), m.sandbox().join(name)).unwrap();
    }
    std::os::unix::fs::symlink(m.sandbox().join("gone"), m.sandbox().join("dangling")).unwrap();
    let before = [std::fs::read(agent.join("state.json")).unwrap(), std::fs::read(agent.join("identity.key")).unwrap()];
    for name in ["state.json", "audit.jsonl", "audit.jsonl.head", "identity.key"] {
        let paths = [
            format!("../agent/{name}"),
            format!("x/../../agent/{name}"),
            agent.join(name).display().to_string(),
            format!("{}/../agent/{name}", m.sandbox().display()),
            format!("dir/{name}"),
            name.to_string(),
        ];
        for path in paths {
            for command in ["cat", "sha256", "write", "rm", "ls", "mkdir"] {
                // `rm` of a planted link is refused like the rest.
                let out = run(&m, &format!("{command} {path}"));
                assert_eq!(out["exit_code"], 1, "{command} {path}: {out}");
            }
        }
    }
    assert_eq!(run(&m, "write dangling x")["exit_code"], 1);
    assert!(!m.sandbox().join("gone").exists());
    let after = [std::fs::read(agent.join("state.json")).unwrap(), std::fs::read(agent.join("identity.key")).unwrap()];
    assert_eq!(before, after);
    assert!(agent.join("audit.jsonl").exists());
    assert!(m.check_intact().is_ok(), "the chain is whole");
}

#[test]
fn a_denied_command_does_not_run() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    let id = queue(&m, "write nope x");
    data(&m, json!({"op": "deny", "id": id}));
    assert_eq!(call(&m, json!({"op": "approve", "id": id}))["ok"], false);
    assert!(!m.sandbox().join("nope").exists());
    assert!(audit(&m).contains("denied on the phone"));
}

#[test]
fn a_cwd_outside_the_sandbox_is_refused() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    for cwd in ["/", "..", "../agent", d.path().join("agent").to_str().unwrap()] {
        let reply = call(&m, json!({"op": "run", "command": "ls", "cwd": cwd}));
        assert_eq!(reply["ok"], false, "{cwd}");
    }
    assert_eq!(data(&m, json!({"op": "pending"})), json!([]));
}

#[test]
fn stop_ends_a_running_command_and_stays_stopped() {
    let d = tempfile::tempdir().unwrap();
    let m = Arc::new(open(d.path()));
    m.set_network(true);
    m.set_opt_in(true).unwrap();
    // Sparse, and far more than can be hashed before the stop.
    std::fs::File::create(m.sandbox().join("huge")).unwrap().set_len(64 << 30).unwrap();
    let id = queue(&m, "sha256 huge");
    let runner = {
        let m = m.clone();
        std::thread::spawn(move || m.approve(&id))
    };
    for _ in 0..500 {
        if audit(&m).contains("sha256 huge") {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(100));
    let started = std::time::Instant::now();
    m.stop().unwrap();
    let out = runner.join().unwrap().unwrap();
    assert!(started.elapsed() < Duration::from_secs(5), "the command did not run on");
    assert_eq!(out["output"], "stopped");
    assert_eq!(out["exit_code"], Value::Null);
    assert_eq!(m.status()["seeding"], false);
    assert_eq!(call(&m, json!({"op": "run", "command": "ls"}))["ok"], false);
    assert_eq!(call(&m, json!({"op": "pair_start", "role": "viewer"}))["ok"], false);
    drop(m);

    let m = open(d.path());
    m.set_network(true);
    assert_eq!(m.status()["stopped"], true);
    assert_eq!(m.status()["seeding"], false);
    assert_eq!(call(&m, json!({"op": "run", "command": "ls"}))["ok"], false);
    data(&m, json!({"op": "resume"}));
    assert_eq!(m.status()["seeding"], true);
    queue(&m, "ls");
}

/// Every way in is refused and nothing is rewritten.
fn assert_deny_all(m: &Mobile) {
    m.set_network(true);
    for request in [
        json!({"op": "run", "command": "ls"}),
        json!({"op": "opt_in", "on": true}),
        json!({"op": "pair_start", "role": "viewer"}),
        json!({"op": "pair_confirm"}),
        json!({"op": "revoke", "peer": "00".repeat(32)}),
        json!({"op": "resume"}),
        json!({"op": "sync"}),
    ] {
        assert_eq!(call(m, request.clone())["ok"], false, "{request}");
    }
    let status = data(m, json!({"op": "status"}));
    assert!(status["tampered"].is_string(), "{status}");
    assert_eq!((status["seeding"].as_bool(), status["stopped"].as_bool()), (Some(false), Some(true)));
    assert_eq!(data(m, json!({"op": "grants"})), json!([]));
}

/// A phone with one paired device, then `damage` done to its files.
fn damaged(damage: impl Fn(&Path)) {
    // While running.
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    pair(&m, &SigningKey::from_bytes(&[7; 32]));
    let waiting = queue(&m, "write after x");
    damage(&d.path().join("agent"));
    assert_eq!(call(&m, json!({"op": "approve", "id": waiting}))["ok"], false);
    assert!(!m.sandbox().join("after").exists());
    assert!(m.tampered().is_some());
    drop(m);
    // And after a restart, twice: the evidence is kept.
    for _ in 0..2 {
        assert_deny_all(&open(d.path()));
    }
}

#[test]
fn a_changed_grant_is_deny_all() {
    damaged(|agent| {
        let path = agent.join("state.json");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("Operator"));
        std::fs::write(path, text.replace("Operator", "Owner")).unwrap();
    });
}

#[test]
fn a_broken_audit_chain_is_deny_all() {
    damaged(|agent| {
        let path = agent.join("audit.jsonl");
        let text = std::fs::read_to_string(&path).unwrap();
        std::fs::write(path, text.replace("pair.confirm", "pair.nothing")).unwrap();
    });
    damaged(|agent| std::fs::write(agent.join("audit.jsonl"), "").unwrap());
}

#[test]
fn removing_the_state_or_the_key_is_deny_all() {
    damaged(|agent| std::fs::remove_file(agent.join("state.json")).unwrap());
    damaged(|agent| std::fs::remove_file(agent.join("identity.key")).unwrap());
}

#[test]
fn another_keystore_key_is_deny_all_and_the_seed_is_not_on_disk() {
    let d = tempfile::tempdir().unwrap();
    let device = open(d.path()).status()["device"].clone();
    let blob = std::fs::read(d.path().join("agent/identity.key")).unwrap();
    let seed: [u8; 32] = TestGuard(1).unseal(&blob).unwrap().try_into().unwrap();
    assert_eq!(peer_to_hex(&SigningKey::from_bytes(&seed).verifying_key().to_bytes()), device.as_str().unwrap());
    assert!(!blob.windows(32).any(|w| w == seed));
    let m = Mobile::open(d.path(), "", Arc::new(TestGuard(2))).unwrap();
    assert_deny_all(&m);
}

fn pair(m: &Mobile, sk: &SigningKey) -> Value {
    let shown = data(m, json!({"op": "pair_start", "role": "operator"}));
    let qr = QrPayload::from_uri(shown["uri"].as_str().unwrap()).unwrap();
    let request = serde_json::to_string(&PairRequest::from_qr(sk, &qr)).unwrap();
    let answer = data(m, json!({"op": "pair_submit", "request": request}));
    assert_eq!(answer["sas"], short_auth_string(&qr.agent_key, &sk.verifying_key().to_bytes(), &qr.nonce));
    assert_eq!(data(m, json!({"op": "grants"})), json!([]), "no grant before the owner confirms");
    data(m, json!({"op": "pair_confirm"}))
}

#[test]
fn pairing_needs_confirmation_persists_and_can_be_revoked() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    let sk = SigningKey::from_bytes(&[7; 32]);
    let peer = pair(&m, &sk)["peer"].as_str().unwrap().to_string();
    assert_eq!(call(&m, json!({"op": "pair_confirm"}))["ok"], false);
    drop(m);
    let m = open(d.path());
    assert_eq!(data(&m, json!({"op": "grants"}))[0]["role"], "Operator");
    assert_eq!(data(&m, json!({"op": "revoke", "peer": peer})), true);
    drop(m);
    assert_eq!(data(&open(d.path()), json!({"op": "grants"})), json!([]));
}

#[test]
fn pairing_cannot_take_over_this_phone_or_grant_owner() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    assert_eq!(call(&m, json!({"op": "pair_start", "role": "owner"}))["ok"], false);
    let own = data(&m, json!({"op": "status"}))["device"].as_str().unwrap().to_string();
    assert_eq!(call(&m, json!({"op": "revoke", "peer": own}))["ok"], false);
}

#[test]
fn a_bad_request_is_an_error_reply() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    assert_eq!(serde_json::from_str::<Value>(&m.dispatch("nonsense")).unwrap()["ok"], false);
    assert_eq!(call(&m, json!({"op": "format_disk"}))["ok"], false);
    assert_eq!(call(&m, json!({"op": "run", "command": "  "}))["ok"], false);
}
