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

/// Operations that only read the token's own room. An `observer` token may call nothing else, and
/// they are the only operations a token may call before it is bound to an agent.
pub const REMOTE_READ_OPS: &[&str] = &[
    "agents",
    "pending",
    "history",
    "handoff_list",
    "work_list",
    "bulletin_get",
    "human_inbox",
    "sandbox_list",
];

/// Operations a `fleet` token may call, so a second machine can join its leader (`node-join`).
pub const FLEET_REMOTE_OPS: &[&str] = &["node_join", "fleet_sync", "fleet_settings_get"];

/// The parameter that says who is acting in an operation.
fn remote_identity_field(op: &str) -> Option<&'static str> {
    match op {
        "register" | "inbox" | "ack" | "claim" | "claim_narrow" | "release" | "bulletin_ack" => {
            Some("agentId")
        }
        "send" | "handoff_request" | "ask_human" => Some("from"),
        "handoff_respond" => Some("responder"),
        "sandbox_upsert" => Some("spawnedBy"),
        _ => None,
    }
}

/// Make a remote call act as the one agent its token is bound to. The identity comes from the token:
/// a missing one is filled in and a different one is refused.
pub fn impose_remote_identity(op: &str, params: &mut Value, bound: Option<&str>) -> Result<()> {
    if REMOTE_READ_OPS.contains(&op) {
        return Ok(());
    }
    let Some(agent) = bound else {
        return Err(RelayError::Unauthorized(format!(
            "this token is not bound to an agent yet: call register before '{op}'"
        )));
    };
    let Some(field) = remote_identity_field(op) else {
        return Ok(());
    };
    let Some(map) = params.as_object_mut() else {
        return Err(RelayError::InvalidInput("params must be an object".into()));
    };
    match map.get(field) {
        None | Some(Value::Null) => {
            map.insert(field.into(), Value::String(agent.to_string()));
            Ok(())
        }
        Some(Value::String(named)) if named == agent => Ok(()),
        Some(named) => Err(RelayError::Unauthorized(format!(
            "token is bound to agent '{agent}' and cannot act as {named}"
        ))),
    }
}

/// Whether two spellings name the same project directory. Windows paths ignore case and slash direction.
pub fn same_project_path(a: &str, b: &str) -> bool {
    let clean = |raw: &str| {
        raw.trim()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string()
    };
    let (a, b) = (clean(a), clean(b));
    a == b || (is_windows_path(&a) && is_windows_path(&b) && a.to_lowercase() == b.to_lowercase())
}

/// Validate a remote RPC operation and enforce shape-level threat-model rules.
pub fn validate_remote_op(op: &str, params: &Value) -> Result<()> {
    if !ALLOWED_REMOTE_OPS.contains(&op) {
        return Err(RelayError::Unauthorized(format!(
            "operation '{op}' is denied over remote gateway"
        )));
    }
    if params
        .get("force")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Err(RelayError::Unauthorized(format!(
            "{op} --force is denied over remote gateway"
        )));
    }
    if params.get("scope").and_then(Value::as_str) == Some("machine") {
        return Err(RelayError::Unauthorized(
            "machine-wide claims are denied over remote gateway: a token covers one project".into(),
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
    let posix_root = posix_root.trim_end_matches('/').to_string();
    // A project named by a bare word is no path: replacing it would cut words out of messages.
    if !posix_root.contains('/') {
        return;
    }
    let win_root = posix_root.replace('/', "\\");
    scrub_inner(value, &posix_root, &win_root);
}

/// Windows spells one folder in any case, so a drive or network root is found in any case.
fn replace_root(text: &str, root: &str) -> String {
    if !is_windows_path(root) {
        return text.replace(root, ".");
    }
    let (found_in, wanted) = (text.to_ascii_lowercase(), root.to_ascii_lowercase());
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    while let Some(at) = found_in[from..].find(&wanted) {
        out.push_str(&text[from..from + at]);
        out.push('.');
        from += at + wanted.len();
    }
    out.push_str(&text[from..]);
    out
}

fn is_windows_path(path: &str) -> bool {
    path.as_bytes().get(1) == Some(&b':') || path.starts_with("//") || path.starts_with("\\\\")
}

fn scrub_inner(val: &mut Value, posix_root: &str, win_root: &str) {
    match val {
        Value::String(s) => {
            for root in [posix_root, win_root] {
                *s = replace_root(s, root);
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
        assert!(validate_remote_op("register", &json!({"force": true})).is_err());
        assert!(validate_remote_op("claim", &json!({"scope": "machine"})).is_err());
        assert!(validate_remote_op("claim", &json!({"scope": "project"})).is_ok());
    }

    #[test]
    fn every_remote_op_that_names_an_actor_acts_as_the_bound_agent() {
        for op in ALLOWED_REMOTE_OPS {
            let read = REMOTE_READ_OPS.contains(op);
            assert_eq!(
                impose_remote_identity(op, &mut json!({}), None).is_ok(),
                read,
                "{op} without a bound agent"
            );
            let Some(field) = remote_identity_field(op) else {
                continue;
            };
            let mut missing = json!({});
            impose_remote_identity(op, &mut missing, Some("cloud-1")).unwrap();
            assert_eq!(missing[field], "cloud-1", "{op} fills in {field}");
            for other in [json!("someone-else"), json!(""), json!(7)] {
                let mut params = json!({ field: other });
                assert!(
                    impose_remote_identity(op, &mut params, Some("cloud-1")).is_err(),
                    "{op} accepted another {field}"
                );
            }
        }
    }

    #[test]
    fn project_paths_compare_by_place_not_spelling() {
        assert!(same_project_path("C:\\work\\app\\", "c:/work/App"));
        assert!(same_project_path("/work/app/", "/work/app"));
        assert!(!same_project_path("/work/App", "/work/app"));
        assert!(!same_project_path("/work/app", "/work/app2"));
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
        let mut held = json!({ "at": "é c:/Work/App/a.rs, C:\\work\\app\\b.rs" });
        scrub_paths(&mut held, "C:/work/app");
        assert_eq!(held["at"], "é ./a.rs, .\\b.rs");
        let mut text = json!({ "body": "happy" });
        scrub_paths(&mut text, "app");
        assert_eq!(text["body"], "happy");
    }
}
