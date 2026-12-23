//! JNI for `com.pocagi.companion.NativeBridge`. All logic is in
//! [`pocagi_agent::mobile`]; this only converts strings.

use jni::objects::{JObject, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use pocagi_agent::mobile::Mobile;
use std::path::Path;
use std::sync::OnceLock;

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
) -> jstring {
    let (Some(dir), Some(key)) = (string(&mut env, &files_dir), string(&mut env, &release_key)) else {
        return reply(&mut env, "bad arguments");
    };
    if APP.get().is_none() {
        match Mobile::open(Path::new(&dir), &key) {
            Ok(m) => {
                let _ = APP.set(m);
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
