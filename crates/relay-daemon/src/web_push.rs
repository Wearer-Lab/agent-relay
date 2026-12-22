use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes128Gcm, Nonce,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hkdf::Hkdf;
use p256::{
    ecdh::EphemeralSecret,
    ecdsa::{signature::Signer, Signature, SigningKey},
    elliptic_curve::sec1::ToEncodedPoint,
    PublicKey,
};
use rand::{rngs::OsRng, RngCore};
use relay_store::RelayStore;
use serde_json::{json, Value};
use sha2::Sha256;
use tracing::{debug, warn};

/// Build a spec-compliant RFC 8292 VAPID `Authorization` header (`vapid t=<jwt>, k=<pubkey>`)
/// signed with ECDSA P-256 (`ES256`, 64-byte IEEE P1363 `r || s` signature).
pub fn build_vapid_authorization(
    endpoint: &str,
    vapid_pub: &str,
    vapid_priv: &str,
) -> anyhow::Result<String> {
    let aud = endpoint
        .find("://")
        .map(|scheme_end| {
            let rest = &endpoint[scheme_end + 3..];
            let host_end = rest.find('/').unwrap_or(rest.len());
            format!("{}://{}", &endpoint[..scheme_end], &rest[..host_end])
        })
        .unwrap_or_else(|| endpoint.to_string());

    let priv_bytes = URL_SAFE_NO_PAD
        .decode(vapid_priv)
        .map_err(|e| anyhow::anyhow!("invalid VAPID private key base64url: {e}"))?;
    let signing_key = SigningKey::from_slice(&priv_bytes)
        .map_err(|e| anyhow::anyhow!("invalid P-256 VAPID private key: {e}"))?;

    let exp = Utc::now().timestamp() + 12 * 3600;
    let header_b64 = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({ "aud": aud, "exp": exp, "sub": "mailto:relay@agent-relay.local" });
    let claims_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{header_b64}.{claims_b64}");

    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
    Ok(format!("vapid t={signing_input}.{sig_b64}, k={vapid_pub}"))
}

/// Encrypt Web Push payload bytes according to RFC 8291 (`aes128gcm` content encoding):
/// - Ephemeral P-256 ECDH with subscriber `p256dh` (65-byte uncompressed SEC1 point)
/// - HKDF-SHA256 with subscriber `auth` (16-byte secret) -> IKM -> (CEK 16B, NONCE 12B)
/// - AES-128-GCM over `plaintext || 0x02`
/// - Framed as `salt (16B) || rs (4B BE) || idlen (1B = 65) || as_pub (65B) || ciphertext`
pub fn encrypt_web_push_payload(
    plaintext: &[u8],
    p256dh_b64: &str,
    auth_b64: &str,
) -> anyhow::Result<Vec<u8>> {
    let ua_pub_bytes = URL_SAFE_NO_PAD
        .decode(p256dh_b64)
        .map_err(|e| anyhow::anyhow!("invalid p256dh base64url: {e}"))?;
    let auth_secret = URL_SAFE_NO_PAD
        .decode(auth_b64)
        .map_err(|e| anyhow::anyhow!("invalid auth base64url: {e}"))?;

    let ua_public = PublicKey::from_sec1_bytes(&ua_pub_bytes)
        .map_err(|e| anyhow::anyhow!("invalid subscriber P-256 public key: {e}"))?;
    let ua_uncompressed = ua_public.to_encoded_point(false);

    let as_secret = EphemeralSecret::random(&mut OsRng);
    let as_public = as_secret.public_key();
    let as_uncompressed = as_public.to_encoded_point(false);
    let shared = as_secret.diffie_hellman(&ua_public);

    // 1. Derive IKM = HKDF-Expand(HKDF-Extract(auth_secret, ecdh_secret), "WebPush: info\0" || ua_pub || as_pub, 32)
    let hk_key = Hkdf::<Sha256>::new(Some(&auth_secret), shared.raw_secret_bytes());
    let mut key_info = Vec::with_capacity(14 + 65 + 65);
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(ua_uncompressed.as_bytes());
    key_info.extend_from_slice(as_uncompressed.as_bytes());
    let mut ikm = [0u8; 32];
    hk_key
        .expand(&key_info, &mut ikm)
        .map_err(|e| anyhow::anyhow!("HKDF expand IKM failed: {e}"))?;

    // 2. Derive CEK (16B) and NONCE (12B) from random 16-byte salt + IKM
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    let hk_content = Hkdf::<Sha256>::new(Some(&salt), &ikm);

    let mut cek = [0u8; 16];
    hk_content
        .expand(b"Content-Encoding: aes128gcm\0", &mut cek)
        .map_err(|e| anyhow::anyhow!("HKDF expand CEK failed: {e}"))?;

    let mut nonce_bytes = [0u8; 12];
    hk_content
        .expand(b"Content-Encoding: nonce\0", &mut nonce_bytes)
        .map_err(|e| anyhow::anyhow!("HKDF expand NONCE failed: {e}"))?;

    // 3. Encrypt plaintext || 0x02 (final record delimiter per RFC 8188 / RFC 8291)
    let mut padded = Vec::with_capacity(plaintext.len() + 1);
    padded.extend_from_slice(plaintext);
    padded.push(0x02);

    let cipher = Aes128Gcm::new_from_slice(&cek)
        .map_err(|e| anyhow::anyhow!("AES-128-GCM key init failed: {e}"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), padded.as_ref())
        .map_err(|e| anyhow::anyhow!("AES-128-GCM encrypt failed: {e}"))?;

    // 4. Build RFC 8188/8291 header + ciphertext
    let as_pub_bytes = as_uncompressed.as_bytes();
    let mut frame = Vec::with_capacity(16 + 4 + 1 + as_pub_bytes.len() + ciphertext.len());
    frame.extend_from_slice(&salt);
    frame.extend_from_slice(&4096u32.to_be_bytes());
    frame.push(as_pub_bytes.len() as u8);
    frame.extend_from_slice(as_pub_bytes);
    frame.extend_from_slice(&ciphertext);
    Ok(frame)
}

/// Async Web Push dispatcher (Phase 8).
/// Fans out urgent `ask_human` escalation notifications to all persisted `push_subscriptions`
/// for the room with RFC 8292 VAPID `ES256` headers and RFC 8291 `aes128gcm` encrypted payloads.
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
        let Ok((vapid_pub, vapid_priv)) = store.ensure_vapid_keys() else {
            return;
        };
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

            let auth_header = match build_vapid_authorization(endpoint, &vapid_pub, &vapid_priv) {
                Ok(h) => h,
                Err(e) => {
                    warn!("web_push VAPID signing failed: {e}");
                    continue;
                }
            };
            let encrypted_body = match encrypt_web_push_payload(plaintext.as_bytes(), p256dh, auth)
            {
                Ok(b) => b,
                Err(e) => {
                    warn!("web_push RFC 8291 encryption failed for {endpoint}: {e}");
                    continue;
                }
            };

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
            debug!(
                "web_push dispatch to {} -> {:?}",
                endpoint,
                res.map(|r| r.status())
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Verifier, VerifyingKey};

    #[test]
    fn vapid_jwt_signs_and_verifies_with_real_es256() {
        let sk = SigningKey::random(&mut OsRng);
        let vk = VerifyingKey::from(&sk);
        let pub_b64 = URL_SAFE_NO_PAD.encode(vk.to_encoded_point(false).as_bytes());
        let priv_b64 = URL_SAFE_NO_PAD.encode(sk.to_bytes());

        let endpoint = format!("{}://push.example.test/send/sub-1", "https");
        let header = build_vapid_authorization(&endpoint, &pub_b64, &priv_b64).unwrap();
        assert!(header.starts_with("vapid t="));
        assert!(header.ends_with(&format!(", k={pub_b64}")));

        let jwt = header
            .strip_prefix("vapid t=")
            .unwrap()
            .split(',')
            .next()
            .unwrap();
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let signing_input = format!("{}.{}", parts[0], parts[1]);
        let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        let sig = Signature::from_slice(&sig_bytes).unwrap();
        vk.verify(signing_input.as_bytes(), &sig)
            .expect("ES256 VAPID signature must verify");
    }

    #[test]
    fn rfc8291_aes128gcm_roundtrip_decrypts_cleanly() {
        // Generate subscriber keypair + 16-byte auth secret
        let ua_secret = EphemeralSecret::random(&mut OsRng);
        let ua_public = ua_secret.public_key();
        let ua_pub_b64 = URL_SAFE_NO_PAD.encode(ua_public.to_encoded_point(false).as_bytes());
        let mut auth = [0u8; 16];
        OsRng.fill_bytes(&mut auth);
        let auth_b64 = URL_SAFE_NO_PAD.encode(auth);

        let message = br#"{"title":"Blocker","body":"Need approval"}"#;
        let frame = encrypt_web_push_payload(message, &ua_pub_b64, &auth_b64).unwrap();

        // Parse RFC 8188/8291 frame and decrypt as subscriber (User Agent)
        let salt = &frame[0..16];
        let rs = u32::from_be_bytes(frame[16..20].try_into().unwrap());
        assert_eq!(rs, 4096);
        let idlen = frame[20] as usize;
        assert_eq!(idlen, 65);
        let as_pub_bytes = &frame[21..21 + idlen];
        let ciphertext = &frame[21 + idlen..];

        let as_public = PublicKey::from_sec1_bytes(as_pub_bytes).unwrap();
        let shared = ua_secret.diffie_hellman(&as_public);

        let hk_key = Hkdf::<Sha256>::new(Some(&auth), shared.raw_secret_bytes());
        let mut key_info = Vec::new();
        key_info.extend_from_slice(b"WebPush: info\0");
        key_info.extend_from_slice(ua_public.to_encoded_point(false).as_bytes());
        key_info.extend_from_slice(as_pub_bytes);
        let mut ikm = [0u8; 32];
        hk_key.expand(&key_info, &mut ikm).unwrap();

        let hk_content = Hkdf::<Sha256>::new(Some(salt), &ikm);
        let mut cek = [0u8; 16];
        hk_content
            .expand(b"Content-Encoding: aes128gcm\0", &mut cek)
            .unwrap();
        let mut nonce = [0u8; 12];
        hk_content
            .expand(b"Content-Encoding: nonce\0", &mut nonce)
            .unwrap();

        let cipher = Aes128Gcm::new_from_slice(&cek).unwrap();
        let mut decrypted = cipher
            .decrypt(Nonce::from_slice(&nonce), ciphertext)
            .expect("RFC 8291 aes128gcm payload must decrypt");
        assert_eq!(decrypted.pop(), Some(0x02));
        assert_eq!(decrypted.as_slice(), message);
    }
}
