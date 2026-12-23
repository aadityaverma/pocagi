//! JNI for `com.pocagi.companion.NativeBridge`. All logic is in
//! [`pocagi_agent::mobile`]; this converts strings and calls the Kotlin
//! `KeyGuard`, which holds the Android Keystore keys, and `CommandShell`, the
//! binding to the shell app.

use jni::objects::{GlobalRef, JByteArray, JObject, JString, JValue};
use jni::sys::jlong;
use jni::sys::jstring;
use jni::{JNIEnv, JavaVM};
use pocagi_agent::keyguard::KeyGuard;
use pocagi_agent::mobile::{parse_result, CommandShell, Mobile};
use pocagi_agent::proto::CommandOutput;
use std::path::Path;
use std::sync::{Arc, OnceLock};

struct JavaGuard {
    vm: JavaVM,
    guard: GlobalRef,
}

impl JavaGuard {
    /// `guard.name(input)`, a `ByteArray` to a `ByteArray`.
    fn call(&self, name: &str, input: &[u8]) -> Result<Vec<u8>, String> {
        let mut env = self.vm.attach_current_thread().map_err(|e| e.to_string())?;
        // Freed per call: checking the audit chain makes one per line.
        let result = env.with_local_frame(8, |env| -> Result<Vec<u8>, jni::errors::Error> {
            let input = env.byte_array_from_slice(input)?;
            let out = env.call_method(&self.guard, name, "([B)[B", &[JValue::Object(&input)])?.l()?;
            env.convert_byte_array(JByteArray::from(out))
        });
        result.map_err(|e| {
            // A pending exception would surface in the caller's Java code.
            let _ = env.exception_clear();
            format!("keystore {name}: {e}")
        })
    }
}

impl KeyGuard for JavaGuard {
    fn mac(&self, data: &[u8]) -> Result<Vec<u8>, String> {
        self.call("mac", data)
    }
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        self.call("seal", plain)
    }
    fn unseal(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
        self.call("unseal", blob)
    }
}

fn java_guard(env: &mut JNIEnv, guard: &JObject) -> Result<Arc<dyn KeyGuard>, jni::errors::Error> {
    Ok(Arc::new(JavaGuard { vm: env.get_java_vm()?, guard: env.new_global_ref(guard)? }))
}

struct JavaShell {
    vm: JavaVM,
    shell: GlobalRef,
}

impl JavaShell {
    /// Call into Kotlin with a local frame; a thrown exception is an error.
    fn with<T>(&self, f: impl FnOnce(&mut JNIEnv) -> Result<T, jni::errors::Error>) -> Result<T, String> {
        let mut env = self.vm.attach_current_thread().map_err(|e| e.to_string())?;
        let result = env.with_local_frame(8, f);
        result.map_err(|e: jni::errors::Error| {
            let _ = env.exception_clear();
            format!("shell: {e}")
        })
    }

    fn flag(&self, name: &str) -> Result<bool, String> {
        self.with(|env| env.call_method(&self.shell, name, "()Z", &[])?.z())
    }
}

impl CommandShell for JavaShell {
    fn connected(&self) -> bool {
        self.flag("connected").unwrap_or(false)
    }

    fn run(&self, command: &str, timeout_ms: u64, max_output: usize) -> Result<CommandOutput, String> {
        let reply = self.with(|env| {
            let command = env.new_string(command)?;
            let out = env
                .call_method(
                    &self.shell,
                    "run",
                    "(Ljava/lang/String;JI)Ljava/lang/String;",
                    &[JValue::Object(&command), JValue::Long(timeout_ms as jlong), JValue::Int(max_output as i32)],
                )?
                .l()?;
            let text: String = env.get_string(&JString::from(out))?.into();
            Ok(text)
        })?;
        parse_result(&reply)
    }

    fn kill_all(&self) -> bool {
        // No answer is not a confirmation.
        self.flag("killAll").unwrap_or(false)
    }
}

fn java_shell(env: &mut JNIEnv, shell: &JObject) -> Result<Arc<dyn CommandShell>, jni::errors::Error> {
    Ok(Arc::new(JavaShell { vm: env.get_java_vm()?, shell: env.new_global_ref(shell)? }))
}

static APP: OnceLock<Mobile> = OnceLock::new();

fn string(env: &mut JNIEnv, s: &JString) -> Option<String> {
    env.get_string(s).ok().map(Into::into)
}

fn reply(env: &mut JNIEnv, s: &str) -> jstring {
    // A null return is seen by Kotlin as an exception, never as success.
    env.new_string(s).map_or(std::ptr::null_mut(), |j| j.into_raw())
}

/// Returns an empty string, or why the agent cannot start.
#[no_mangle]
pub extern "system" fn Java_com_pocagi_companion_NativeBridge_nativeOpen<'l>(
    mut env: JNIEnv<'l>,
    _this: JObject<'l>,
    files_dir: JString<'l>,
    release_key: JString<'l>,
    guard: JObject<'l>,
    shell: JObject<'l>,
) -> jstring {
    let (Some(dir), Some(key)) = (string(&mut env, &files_dir), string(&mut env, &release_key)) else {
        return reply(&mut env, "bad arguments");
    };
    if APP.get().is_none() {
        let guard = match java_guard(&mut env, &guard) {
            Ok(g) => g,
            Err(e) => return reply(&mut env, &e.to_string()),
        };
        let shell = match java_shell(&mut env, &shell) {
            Ok(s) => s,
            Err(e) => return reply(&mut env, &e.to_string()),
        };
        match Mobile::open(Path::new(&dir), &key, guard) {
            Ok(m) => {
                let _ = APP.set(m.with_shell(shell));
            }
            Err(e) => return reply(&mut env, &e),
        }
    }
    reply(&mut env, "")
}

#[no_mangle]
pub extern "system" fn Java_com_pocagi_companion_NativeBridge_nativeCall<'l>(
    mut env: JNIEnv<'l>,
    _this: JObject<'l>,
    request: JString<'l>,
) -> jstring {
    let answer = match (APP.get(), string(&mut env, &request)) {
        // A panic must not unwind into Java.
        (Some(app), Some(r)) => std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| app.dispatch(&r)))
            .unwrap_or_else(|_| r#"{"ok":false,"error":"internal error"}"#.into()),
        _ => r#"{"ok":false,"error":"agent not open"}"#.into(),
    };
    reply(&mut env, &answer)
}
