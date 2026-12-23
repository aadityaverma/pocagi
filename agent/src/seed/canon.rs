//! Canonical JSON, byte-identical to `src/share/canon.js`: keys sorted, no
//! whitespace, strings NFC and escaped as `JSON.stringify` does, integers below
//! 2^53, decimals only where both languages print fixed notation.

use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

const MAX_SAFE: u64 = 1 << 53;

/// Canonical text of `value` without the top-level key `skip` (the signature).
pub fn canon_without(value: &Value, skip: &str) -> Result<String, &'static str> {
    let mut out = String::new();
    walk(value, Some(skip), &mut out)?;
    Ok(out)
}

/// A JSON number that JavaScript would see as a safe integer (`5` or `5.0`).
pub fn safe_int(v: &Value) -> Option<i64> {
    let n = v.as_number()?;
    if let Some(i) = n.as_i64() {
        return (i.unsigned_abs() < MAX_SAFE).then_some(i);
    }
    let f = n.as_f64()?;
    (f.fract() == 0.0 && f.abs() < MAX_SAFE as f64).then_some(f as i64)
}

fn string(s: &str, out: &mut String) -> Result<(), &'static str> {
    let t: String = s.nfc().collect();
    out.push_str(&serde_json::to_string(&t).map_err(|_| "canon: string")?);
    Ok(())
}

fn walk(v: &Value, skip: Option<&str>, out: &mut String) -> Result<(), &'static str> {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(i) = safe_int(v) {
                out.push_str(&i.to_string()); // -0.0 becomes 0
            } else {
                let f = n.as_f64().ok_or("canon: number")?;
                if f.fract() == 0.0 {
                    return Err("canon: integer too large");
                }
                if !(1e-5..1e15).contains(&f.abs()) {
                    return Err("canon: decimal out of range");
                }
                out.push_str(&f.to_string());
            }
        }
        Value::String(s) => string(s, out)?,
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                walk(x, None, out)?;
            }
            out.push(']');
        }
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().filter(|k| Some(k.as_str()) != skip).collect();
            keys.sort_unstable();
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if !k.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
                    return Err("canon: key is not ASCII");
                }
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).map_err(|_| "canon: key")?);
                out.push(':');
                walk(&o[k.as_str()], None, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}
