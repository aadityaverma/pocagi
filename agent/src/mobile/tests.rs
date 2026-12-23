use super::*;
use crate::pairing::{short_auth_string, QrPayload};
use crate::seed::tests::{release_key_hex, vector_release, FakeOrigin, NOW};

fn open(dir: &Path) -> Mobile {
    Mobile::open(dir, &release_key_hex()).unwrap()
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
    std::fs::read_to_string(m.audit.path()).unwrap_or_default()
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
    let m = Mobile::open(d.path(), "").unwrap();
    m.set_network(true);
    m.set_opt_in(true).unwrap();
    assert!(seed_now(&m).unwrap_err().contains("no release key"));
    assert!(Mobile::open(d.path(), "zz").is_err());
}

#[test]
fn a_command_runs_in_the_sandbox_only_after_approval_and_once() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    let id = queue(&m, "echo hi > made; pwd");
    assert!(!m.sandbox().join("made").exists(), "nothing runs before approval");
    assert_eq!(data(&m, json!({"op": "pending"}))[0]["command"], "echo hi > made; pwd");
    let out = data(&m, json!({"op": "approve", "id": id}));
    assert_eq!(out["exit_code"], 0);
    assert_eq!(out["output"].as_str().unwrap().trim(), m.sandbox().to_str().unwrap());
    assert!(m.sandbox().join("made").exists());
    assert_eq!(call(&m, json!({"op": "approve", "id": id}))["ok"], false, "single use");
    assert!(audit(&m).contains("run_command.done"));
}

#[test]
fn a_denied_command_does_not_run() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    let id = queue(&m, "touch nope");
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
fn stop_kills_a_running_command_and_stays_stopped() {
    let d = tempfile::tempdir().unwrap();
    let m = Arc::new(open(d.path()));
    m.set_network(true);
    m.set_opt_in(true).unwrap();
    let id = queue(&m, "sleep 20 & echo $! > child; wait");
    let runner = {
        let m = m.clone();
        std::thread::spawn(move || m.approve(&id))
    };
    let child = m.sandbox().join("child");
    for _ in 0..500 {
        if std::fs::read_to_string(&child).is_ok_and(|s| s.ends_with('\n')) {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let started = std::time::Instant::now();
    m.stop().unwrap();
    let out = runner.join().unwrap().unwrap();
    assert!(started.elapsed() < Duration::from_secs(10), "stop did not wait for the command");
    assert_ne!(out["exit_code"], 0);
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
fn a_damaged_state_file_refuses_to_open() {
    let d = tempfile::tempdir().unwrap();
    open(d.path()).stop().unwrap();
    std::fs::write(d.path().join("agent/state.json"), "{").unwrap();
    assert!(Mobile::open(d.path(), "").is_err());
}

#[test]
fn a_bad_request_is_an_error_reply() {
    let d = tempfile::tempdir().unwrap();
    let m = open(d.path());
    assert_eq!(serde_json::from_str::<Value>(&m.dispatch("nonsense")).unwrap()["ok"], false);
    assert_eq!(call(&m, json!({"op": "format_disk"}))["ok"], false);
    assert_eq!(call(&m, json!({"op": "run", "command": "  "}))["ok"], false);
}
