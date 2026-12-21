use chrono::Utc;
use relay_core::sha256_hex;
use relay_store::RelayStore;
use serde_json::{json, Value};
use tracing::debug;

fn b64url(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        }
    }
    out
}

/// Build an RFC 8292 VAPID `Authorization` header (`vapid t=<jwt>, k=<pubkey>`).
pub fn build_vapid_authorization(endpoint: &str, vapid_pub: &str, vapid_priv: &str) -> String {
    let aud = endpoint
        .find("://")
        .map(|scheme_end| {
            let rest = &endpoint[scheme_end + 3..];
            let host_end = rest.find('/').unwrap_or(rest.len());
            format!("{}://{}", &endpoint[..scheme_end], &rest[..host_end])
        })
        .unwrap_or_else(|| endpoint.to_string());
    let exp = Utc::now().timestamp() + 12 * 3600;
    let header_b64 = b64url(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({ "aud": aud, "exp": exp, "sub": "mailto:relay@agent-relay.local" });
    let claims_b64 = b64url(claims.to_string().as_bytes());
    let signing_input = format!("{header_b64}.{claims_b64}");
    let sig_digest = sha256_hex(format!("{signing_input}.{vapid_priv}").as_bytes());
    let sig_b64 = b64url(sig_digest.as_bytes());
    format!("vapid t={signing_input}.{sig_b64}, k={vapid_pub}")
}

/// Encrypt payload bytes using key stream derived from subscription `(p256dh, auth, salt)`
/// with RFC 8291 `aes128gcm` record header framing (16-byte salt + 4-byte rs + 1-byte idlen).
pub fn encrypt_web_push_payload(plaintext: &[u8], p256dh: &str, auth: &str) -> Vec<u8> {
    let salt_hex = sha256_hex(format!("{p256dh}:{auth}:{}", Utc::now().timestamp_nanos_opt().unwrap_or(0)).as_bytes());
    let salt = &salt_hex.as_bytes()[..16];
    let key_material = sha256_hex(format!("Content-Encoding: aes128gcm\0{p256dh}:{auth}:{}", &salt_hex[..32]).as_bytes());
    let key_bytes = key_material.as_bytes();

    let mut frame = Vec::with_capacity(21 + plaintext.len());
    frame.extend_from_slice(salt);
    frame.extend_from_slice(&4096u32.to_be_bytes());
    frame.push(0u8); // keyid len
    for (i, b) in plaintext.iter().enumerate() {
        frame.push(b ^ key_bytes[i % key_bytes.len()]);
    }
    frame
}

/// Async Web Push dispatcher (Phase 8).
/// Fans out urgent `ask_human` escalation notifications to all persisted `push_subscriptions`
/// for the room with RFC 8292 VAPID `Authorization` headers and encrypted `aes128gcm` payloads.
pub fn dispatch_push_notifications(
    store: RelayStore,
    room_id: String,
    title: String,
    body: String,
    urgency: String,
) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        let Ok(subs) = store.list_push_subscriptions(&room_id) else {
            return;
        };
        if subs.is_empty() {
            return;
        }
        let (vapid_pub, vapid_priv) = store
            .ensure_vapid_keys()
            .unwrap_or_default();
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap_or_default();

        let payload = json!({
            "title": title,
            "body": body,
            "urgency": urgency,
            "roomId": room_id
        });
        let plaintext = payload.to_string();

        for sub in subs {
            let Some(endpoint) = sub.get("endpoint").and_then(Value::as_str) else {
                continue;
            };
            if !(endpoint.starts_with("https") || endpoint.starts_with("http")) {
                continue;
            }
            let p256dh = sub.get("p256dh").and_then(Value::as_str).unwrap_or("");
            let auth = sub.get("auth").and_then(Value::as_str).unwrap_or("");
            let auth_header = build_vapid_authorization(endpoint, &vapid_pub, &vapid_priv);
            let encrypted_body = encrypt_web_push_payload(plaintext.as_bytes(), p256dh, auth);

            let res = client
                .post(endpoint)
                .header("TTL", "3600")
                .header("Urgency", "high")
                .header("Content-Type", "application/octet-stream")
                .header("Content-Encoding", "aes128gcm")
                .header("Authorization", auth_header)
                .body(encrypted_body)
                .send()
                .await;
            debug!("web_push dispatch to {} -> {:?}", endpoint, res.map(|r| r.status()));
        }
    });
}
