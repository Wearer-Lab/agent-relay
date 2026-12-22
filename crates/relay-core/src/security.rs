use serde_json::Value;
use subtle::ConstantTimeEq;

use crate::{sha256_hex, RelayError, Result};

/// Operations permitted through the untrusted remote gateway (v0.9 threat model).
pub const ALLOWED_REMOTE_OPS: &[&str] = &[
    "register",
    "agents",
    "send",
    "inbox",
    "ack",
    "pending",
    "history",
    "claim",
    "claim_narrow",
    "release",
    "handoff_request",
    "handoff_respond",
    "handoff_list",
    "work_upsert",
    "work_list",
    "work_complete",
    "bulletin_get",
    "bulletin_ack",
    "ask_human",
    "human_inbox",
    "sandbox_upsert",
    "sandbox_list",
];

/// Validate a remote RPC operation and enforce shape-level threat-model rules.
pub fn validate_remote_op(op: &str, params: &Value) -> Result<()> {
    if !ALLOWED_REMOTE_OPS.contains(&op) {
        return Err(RelayError::Unauthorized(format!(
            "operation '{op}' is denied over remote gateway"
        )));
    }
    if op == "release"
        && params
            .get("force")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        return Err(RelayError::Unauthorized(
            "release --force is denied over remote gateway".into(),
        ));
    }
    if params.get("actor").is_some() {
        return Err(RelayError::Unauthorized(
            "caller-supplied actor override is denied over remote gateway".into(),
        ));
    }
    Ok(())
}

/// Constant-time verification of a bearer token against a stored SHA-256 hex digest.
pub fn verify_token_constant_time(raw_token: &str, stored_hash_hex: &str) -> bool {
    let computed = sha256_hex(raw_token.as_bytes());
    let a = computed.as_bytes();
    let b = stored_hash_hex.as_bytes();
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

/// Scrub absolute POSIX/Windows project root paths from outbound remote gateway responses.
pub fn scrub_paths(value: &mut Value, project_root: &str) {
    if project_root.is_empty() || project_root == "." {
        return;
    }
    let posix_root = project_root.replace('\\', "/");
    let win_root = posix_root.replace('/', "\\");
    scrub_inner(value, &posix_root, &win_root);
}

fn scrub_inner(val: &mut Value, posix_root: &str, win_root: &str) {
    match val {
        Value::String(s) => {
            if s.contains(posix_root) {
                *s = s.replace(posix_root, ".");
            }
            if s.contains(win_root) {
                *s = s.replace(win_root, ".");
            }
        }
        Value::Array(arr) => {
            for item in arr {
                scrub_inner(item, posix_root, win_root);
            }
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                scrub_inner(v, posix_root, win_root);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn remote_op_guard_blocks_unsafe_ops_and_force_release() {
        assert!(validate_remote_op("send", &json!({})).is_ok());
        assert!(validate_remote_op("prune", &json!({})).is_err());
        assert!(validate_remote_op("release", &json!({"force": true})).is_err());
        assert!(validate_remote_op("send", &json!({"actor": "spoof"})).is_err());
    }

    #[test]
    fn constant_time_token_check_works() {
        let tok = "relay_secret_12345";
        let hash = sha256_hex(tok.as_bytes());
        assert!(verify_token_constant_time(tok, &hash));
        assert!(!verify_token_constant_time("wrong", &hash));
    }

    #[test]
    fn path_scrubbing_removes_host_prefix() {
        let mut v = json!({ "path": "/Users/dev/project/src/lib.rs" });
        scrub_paths(&mut v, "/Users/dev/project");
        assert_eq!(v["path"], "./src/lib.rs");
    }
}
