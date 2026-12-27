pub mod fleet;
pub mod hub_bridge;
pub mod sandbox;
pub mod tunnels;
pub mod uds_client;
pub mod web_push;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, Response, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use relay_core::security::{
    impose_remote_identity, same_project_path, scrub_paths, validate_remote_op, FLEET_REMOTE_OPS,
    REMOTE_READ_OPS,
};
use relay_core::{sha256_hex, AgentRole, ClaimScope, RoomEvent, Urgency};
use relay_store::group_commit::GroupCommitWriter;
use relay_store::ops_ext::VerifiedToken;
use relay_store::RelayStore;
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::broadcast;
use tracing::{info, warn};

#[derive(RustEmbed)]
#[folder = "../../lib/dashboard"]
struct DashboardAssets;

const PWA_MANIFEST: &str = r##"{"name":"Agent Relay v2","short_name":"Relay","start_url":"/pwa","display":"standalone","background_color":"#000000","theme_color":"#000000"}"##;
const PWA_SW: &str = r#"self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('push',e=>{const d=e.data?e.data.json():{title:'Agent Relay',body:'Attention needed'};e.waitUntil(self.registration.showNotification(d.title,{body:d.body}));});"#;

struct TokenBucket {
    tokens: f64,
    last_refill: Instant,
}

const DEFAULT_HTTP_PORT: u16 = 47820;

#[derive(Clone)]
pub struct DaemonRuntimeInfo {
    pub pid: u32,
    pub portless: bool,
    pub display_origin: String,
    pub loopback: String,
    /// Where the gateway listens: the only address a tunnel may point at.
    pub gateway: Option<String>,
    pub hub_status: Option<Arc<hub_bridge::HubBridgeStatus>>,
}

impl Default for DaemonRuntimeInfo {
    fn default() -> Self {
        Self {
            pid: std::process::id(),
            portless: false,
            display_origin: "http://relay.localhost:47820".to_string(),
            loopback: "http://127.0.0.1:47820".to_string(),
            gateway: None,
            hub_status: None,
        }
    }
}

#[derive(Clone)]
pub struct DaemonState {
    pub store: RelayStore,
    pub group_commit: Option<GroupCommitWriter>,
    /// In-memory cache of `project -> Room` so RPCs skip repeated `git rev-parse` + `INSERT OR IGNORE`.
    pub room_cache: Arc<DashMap<String, relay_core::Room>>,
    pub buses: Arc<DashMap<String, broadcast::Sender<RoomEvent>>>,
    /// Fleet-wide multiplexed event channel (Phase 9: secondary nodes -> Leader `/api/v1/ws`).
    pub fleet_bus: broadcast::Sender<Value>,
    /// Latest room/agent snapshots pushed by secondary fleet nodes.
    pub fleet_snapshots: Arc<DashMap<String, Value>>,
    /// In-memory one-time approved token handover (eliminates `remote-handover.sock`).
    pub pairing_handover: Arc<DashMap<String, String>>,
    /// Per-token / per-IP rate-limiter buckets.
    rate_buckets: Arc<DashMap<String, TokenBucket>>,
    /// Active remote WS connections per token hash (capped at 4).
    active_ws_per_token: Arc<DashMap<String, usize>>,
    /// Debounced `last_used_at` timestamps flushed periodically to SQLite.
    pending_last_used: Arc<DashMap<String, String>>,
    pub control_mode: bool,
    pub dashboard_secret: Option<String>,
    pub cf_access_client_id: Option<String>,
    pub cf_access_client_secret: Option<String>,
    pub runtime: DaemonRuntimeInfo,
    pub shutdown_notify: Arc<tokio::sync::Notify>,
}

impl DaemonState {
    pub fn new(store: RelayStore) -> Self {
        let (fleet_tx, _) = broadcast::channel(2048);
        Self {
            store,
            group_commit: None,
            room_cache: Arc::new(DashMap::new()),
            buses: Arc::new(DashMap::new()),
            fleet_bus: fleet_tx,
            fleet_snapshots: Arc::new(DashMap::new()),
            pairing_handover: Arc::new(DashMap::new()),
            rate_buckets: Arc::new(DashMap::new()),
            active_ws_per_token: Arc::new(DashMap::new()),
            pending_last_used: Arc::new(DashMap::new()),
            control_mode: false,
            dashboard_secret: std::env::var("AGENT_RELAY_DASHBOARD_SECRET").ok(),
            cf_access_client_id: std::env::var("AGENT_RELAY_CF_ACCESS_CLIENT_ID").ok(),
            cf_access_client_secret: std::env::var("AGENT_RELAY_CF_ACCESS_CLIENT_SECRET").ok(),
            runtime: DaemonRuntimeInfo::default(),
            shutdown_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    pub fn with_group_commit(mut self, max_batch: usize) -> Self {
        self.group_commit = Some(GroupCommitWriter::spawn(self.store.clone(), max_batch));
        self
    }

    pub fn with_control_mode(mut self, enabled: bool) -> Self {
        self.control_mode = enabled;
        self
    }

    pub fn with_runtime_info(mut self, runtime: DaemonRuntimeInfo) -> Self {
        self.runtime = runtime;
        self
    }

    /// Resolve (or lazily initialize) a project's `Room` via lock-free `DashMap` cache.
    pub fn resolve_room(&self, project: &str) -> relay_core::Result<relay_core::Room> {
        if let Some(cached) = self.room_cache.get(project) {
            return Ok(cached.value().clone());
        }
        let detected_group = RelayStore::detect_group(std::path::Path::new(project));
        let room = self.store.ensure_room(project, detected_group.as_deref())?;
        self.room_cache.insert(project.to_string(), room.clone());
        Ok(room)
    }

    pub fn room_bus(&self, room_id: &str) -> broadcast::Sender<RoomEvent> {
        self.buses
            .entry(room_id.to_string())
            .or_insert_with(|| broadcast::channel(4096).0)
            .clone()
    }

    pub fn publish(&self, room_id: &str, event: RoomEvent) {
        if let Some(tx) = self.buses.get(room_id) {
            let _ = tx.send(event);
        }
    }

    pub fn attachments_dir(&self) -> PathBuf {
        self.store
            .db_path()
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."))
            .join("attachments")
    }

    /// Token-bucket rate limiter (default 60 req/min burst 20). Returns `Some(retry_after_secs)` if exceeded.
    pub fn check_rate_limit(&self, key: &str, capacity: f64, refill_per_sec: f64) -> Option<u64> {
        let mut entry = self
            .rate_buckets
            .entry(key.to_string())
            .or_insert_with(|| TokenBucket {
                tokens: capacity,
                last_refill: Instant::now(),
            });
        let now = Instant::now();
        let elapsed = now.duration_since(entry.last_refill).as_secs_f64();
        entry.tokens = (entry.tokens + elapsed * refill_per_sec).min(capacity);
        entry.last_refill = now;
        if entry.tokens >= 1.0 {
            entry.tokens -= 1.0;
            None
        } else {
            let needed = (1.0 - entry.tokens) / refill_per_sec;
            Some(needed.ceil().max(1.0) as u64)
        }
    }

    pub fn record_token_used(&self, raw_token: &str) {
        let hash = sha256_hex(raw_token.as_bytes());
        self.pending_last_used.insert(hash, Utc::now().to_rfc3339());
    }

    pub fn flush_debounced_last_used(&self) {
        if self.pending_last_used.is_empty() {
            return;
        }
        let mut snapshot = HashMap::new();
        let keys: Vec<String> = self
            .pending_last_used
            .iter()
            .map(|e| e.key().clone())
            .collect();
        for k in keys {
            if let Some((key, ts)) = self.pending_last_used.remove(&k) {
                snapshot.insert(key, ts);
            }
        }
        let _ = self.store.flush_token_last_used(&snapshot);
    }

    fn verify_cf_access(&self, headers: &HeaderMap) -> bool {
        if let (Some(expected_id), Some(expected_secret)) =
            (&self.cf_access_client_id, &self.cf_access_client_secret)
        {
            let id = headers
                .get("cf-access-client-id")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let sec = headers
                .get("cf-access-client-secret")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            id == expected_id && sec == expected_secret
        } else {
            true
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct RpcRequest {
    pub op: String,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub params: Value,
    /// Set by the remote gateway only, never read from a request: whose messages `history` shows.
    #[serde(skip)]
    pub visible_to: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RpcResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}

/// Async RPC dispatcher: routes direct `send` and `ack` requests through the dedicated-thread
/// `GroupCommitWriter`, serves `inbox` lock-free off the WAL reader pool with async `delivered_at`
/// coalescing, and delegates all other ops to `dispatch_rpc`.
pub async fn dispatch_rpc_async(state: &DaemonState, req: RpcRequest) -> RpcResponse {
    if let Some(ref gc) = state.group_commit {
        let project = req.project.as_deref().unwrap_or(".");
        match req.op.as_str() {
            "send" => {
                let to = req.params.get("to").and_then(Value::as_str).unwrap_or("*");
                if to != "*" && to != "*all" {
                    let room = match state.resolve_room(project) {
                        Ok(r) => r,
                        Err(e) => return err_resp(e.code(), &e.to_string()),
                    };
                    let from = req
                        .params
                        .get("from")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_string();
                    let body = req
                        .params
                        .get("body")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let summary = req
                        .params
                        .get("summary")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let mid = req
                        .params
                        .get("messageId")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let reply_to = req
                        .params
                        .get("replyTo")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let cloud = req.params.get("cloud").cloned();

                    return match gc
                        .send_full(
                            room.id.clone(),
                            from,
                            to.to_string(),
                            body,
                            summary,
                            mid,
                            reply_to,
                            cloud,
                        )
                        .await
                    {
                        Ok(msg) => {
                            let mentions = RelayStore::extract_mentions(&msg.body);
                            state.publish(
                                &room.id,
                                RoomEvent::MessageCreated {
                                    room_id: room.id.clone(),
                                    cursor: msg.cursor,
                                    from: msg.from_agent.clone(),
                                    to: msg.to_target.clone(),
                                },
                            );
                            ok_resp(json!({ "message": msg, "mentions": mentions }))
                        }
                        Err(e) => err_resp(e.code(), &e.to_string()),
                    };
                }
            }
            "ack" => {
                let room = match state.resolve_room(project) {
                    Ok(r) => r,
                    Err(e) => return err_resp(e.code(), &e.to_string()),
                };
                let agent_id = req
                    .params
                    .get("agentId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let through = req
                    .params
                    .get("through")
                    .and_then(Value::as_i64)
                    .unwrap_or(i64::MAX);
                let nonce = req
                    .params
                    .get("sessionNonce")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                return match gc
                    .ack(room.id.clone(), agent_id.clone(), through, nonce)
                    .await
                {
                    Ok(count) => {
                        state.publish(
                            &room.id,
                            RoomEvent::MessageAcked {
                                room_id: room.id.clone(),
                                agent_id,
                                cursor: through,
                            },
                        );
                        ok_resp(json!({ "acked": count }))
                    }
                    Err(e) => err_resp(e.code(), &e.to_string()),
                };
            }
            "inbox" => {
                let room = match state.resolve_room(project) {
                    Ok(r) => r,
                    Err(e) => return err_resp(e.code(), &e.to_string()),
                };
                let agent_id = req
                    .params
                    .get("agentId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let limit = req
                    .params
                    .get("limit")
                    .and_then(Value::as_i64)
                    .unwrap_or(50);
                return match state.store.fetch_inbox_readonly(&room.id, agent_id, limit) {
                    Ok((msgs, max_undelivered)) => {
                        if let Some(max_c) = max_undelivered {
                            gc.mark_delivered_async(room.id, agent_id.to_string(), max_c);
                        }
                        ok_resp(json!({ "messages": msgs }))
                    }
                    Err(e) => err_resp(e.code(), &e.to_string()),
                };
            }
            // Read-your-writes for honest receipts: flush coalesced async delivery
            // stamps before reading outbox/receipt/pending/history from the WAL pool.
            "outbox" | "receipt" | "pending" | "history" => {
                if let Err(e) = gc.flush().await {
                    return err_resp(e.code(), &e.to_string());
                }
            }
            _ => {}
        }
    }
    dispatch_rpc(state, req)
}

pub fn dispatch_rpc(state: &DaemonState, req: RpcRequest) -> RpcResponse {
    let project = req.project.as_deref().unwrap_or(".");
    let room = match state.resolve_room(project) {
        Ok(r) => r,
        Err(e) => return err_resp(e.code(), &e.to_string()),
    };
    // Only the gate of the remote gateway says who may see the answer.
    let remote = req.visible_to.is_some();

    match req.op.as_str() {
        "register" => {
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let runner = req.params.get("runner").and_then(Value::as_str);
            let session_id = req.params.get("sessionId").and_then(Value::as_str);
            let role = AgentRole::parse(
                req.params
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("worker"),
            );
            let parent = req.params.get("parentAgentId").and_then(Value::as_str);
            let node_id = req.params.get("nodeId").and_then(Value::as_str);
            let ephemeral = req
                .params
                .get("ephemeral")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let status = req.params.get("status").and_then(Value::as_str);
            let force = req
                .params
                .get("force")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            match state.store.register_agent_checked(
                &room.id, agent_id, runner, session_id, role, parent, node_id, ephemeral, status,
                force,
            ) {
                Ok(agent) => {
                    state.publish(
                        &room.id,
                        RoomEvent::AgentUpdated {
                            room_id: room.id.clone(),
                            agent_id: agent.agent_id.clone(),
                            state: agent.state.as_str().to_string(),
                            role: agent.role.as_str().to_string(),
                        },
                    );
                    ok_resp(json!(agent))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "agents" => match state.store.list_agents(&room.id) {
            Ok(list) => ok_resp(json!({ "agents": list })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "group_agents" => {
            let gid = req
                .params
                .get("groupId")
                .and_then(Value::as_str)
                .or(room.group_id.as_deref())
                .unwrap_or("");
            match state.store.group_agents(gid) {
                Ok(list) => ok_resp(json!({ "groupId": gid, "agents": list })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "leave" | "retire" => {
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let retire = req.op == "retire";
            match state.store.leave_or_retire(&room.id, agent_id, retire) {
                Ok(ok) => ok_resp(json!({ "updated": ok })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "sweep_stale" => {
            let mins = req
                .params
                .get("staleMinutes")
                .and_then(Value::as_i64)
                .unwrap_or(60);
            let retire = req
                .params
                .get("retire")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let apply = req
                .params
                .get("apply")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match state
                .store
                .sweep_stale_agents(&room.id, mins, retire, apply)
            {
                Ok(list) => ok_resp(json!({ "dryRun": !apply, "candidates": list })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "prune" => match state.store.prune_safe(&room.id) {
            Ok(pruned) => ok_resp(json!({ "pruned": pruned })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "send" => {
            let from = req
                .params
                .get("from")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let to = req.params.get("to").and_then(Value::as_str).unwrap_or("*");
            let body = req.params.get("body").and_then(Value::as_str).unwrap_or("");
            let summary = req.params.get("summary").and_then(Value::as_str);
            let mid = req.params.get("messageId").and_then(Value::as_str);
            let reply_to = req.params.get("replyTo").and_then(Value::as_str);
            let cloud = req.params.get("cloud");
            let allow_empty = req
                .params
                .get("allowEmptyBroadcast")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            match state.store.send_message_guarded(
                &room.id,
                from,
                to,
                body,
                summary,
                mid,
                reply_to,
                cloud,
                allow_empty,
            ) {
                Ok(msg) => {
                    let mentions = RelayStore::extract_mentions(&msg.body);
                    state.publish(
                        &room.id,
                        RoomEvent::MessageCreated {
                            room_id: room.id.clone(),
                            cursor: msg.cursor,
                            from: msg.from_agent.clone(),
                            to: msg.to_target.clone(),
                        },
                    );
                    ok_resp(json!({ "message": msg, "mentions": mentions }))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "attach" => {
            let attachments_dir = state.attachments_dir();
            let filename = req
                .params
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("attachment.bin");
            let mime = req.params.get("mimeType").and_then(Value::as_str);
            let bytes = if let Some(path) = req.params.get("path").and_then(Value::as_str) {
                match std::fs::read(path) {
                    Ok(b) => b,
                    Err(e) => return err_resp("READ_FAILED", &e.to_string()),
                }
            } else if let Some(hex_str) = req.params.get("contentHex").and_then(Value::as_str) {
                match hex::decode(hex_str) {
                    Ok(b) => b,
                    Err(e) => return err_resp("BAD_HEX", &e.to_string()),
                }
            } else if let Some(txt) = req.params.get("contentText").and_then(Value::as_str) {
                txt.as_bytes().to_vec()
            } else {
                return err_resp(
                    "INVALID_INPUT",
                    "attach requires path, contentHex, or contentText",
                );
            };
            match state.store.store_attachment_file(
                &room.id,
                &attachments_dir,
                filename,
                &bytes,
                mime,
            ) {
                Ok(meta) => ok_resp(meta),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "fetch" => {
            let attachments_dir = state.attachments_dir();
            let sha = req
                .params
                .get("sha256")
                .and_then(Value::as_str)
                .unwrap_or("");
            match state
                .store
                .fetch_attachment_file(&room.id, &attachments_dir, sha)
            {
                Ok((filename, bytes)) => {
                    if let Some(out_dir) = req.params.get("outDir").and_then(Value::as_str) {
                        let out_path = PathBuf::from(out_dir).join(&filename);
                        if let Some(parent) = out_path.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        if let Err(e) = std::fs::write(&out_path, &bytes) {
                            return err_resp("WRITE_FAILED", &e.to_string());
                        }
                        ok_resp(
                            json!({ "sha256": sha, "filename": filename, "sizeBytes": bytes.len(), "path": out_path.display().to_string() }),
                        )
                    } else {
                        ok_resp(
                            json!({ "sha256": sha, "filename": filename, "sizeBytes": bytes.len(), "contentHex": hex::encode(&bytes) }),
                        )
                    }
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "auditAttachments" | "audit_attachments" => {
            let attachments_dir = state.attachments_dir();
            match state.store.audit_attachments(&room.id, &attachments_dir) {
                Ok(rep) => ok_resp(rep),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "inbox" => {
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let limit = req
                .params
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50);
            match state.store.fetch_inbox(&room.id, agent_id, limit) {
                Ok(msgs) => ok_resp(json!({ "messages": msgs })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "outbox" => {
            let from = req
                .params
                .get("from")
                .or_else(|| req.params.get("agentId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let limit = req
                .params
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50);
            match state.store.fetch_outbox(&room.id, from, limit) {
                Ok(entries) => ok_resp(json!({ "messages": entries })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "receipt" => {
            let cursor = req
                .params
                .get("cursor")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            match state.store.get_receipt(&room.id, cursor) {
                Ok(r) => ok_resp(json!(r)),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "history" => {
            let limit = req
                .params
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50);
            match state
                .store
                .message_history_visible_to(&room.id, req.visible_to.as_deref(), limit)
            {
                Ok(msgs) => ok_resp(json!({ "messages": msgs })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "ack" => {
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let through = req
                .params
                .get("through")
                .and_then(Value::as_i64)
                .unwrap_or(i64::MAX);
            let nonce = req.params.get("sessionNonce").and_then(Value::as_str);
            let res = if nonce.is_some() {
                state
                    .store
                    .ack_with_nonce(&room.id, agent_id, through, nonce)
            } else {
                state.store.ack_through(&room.id, agent_id, through)
            };
            match res {
                Ok(count) => {
                    state.publish(
                        &room.id,
                        RoomEvent::MessageAcked {
                            room_id: room.id.clone(),
                            agent_id: agent_id.to_string(),
                            cursor: through,
                        },
                    );
                    ok_resp(json!({ "acked": count }))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "notified" => {
            let cursor = req
                .params
                .get("cursor")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let adapter = req
                .params
                .get("adapter")
                .and_then(Value::as_str)
                .unwrap_or("mcp");
            match state.store.mark_notified(cursor, agent_id, adapter) {
                Ok(()) => ok_resp(json!({ "notified": true })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "followup" => {
            let cursor = req
                .params
                .get("cursor")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let note = req.params.get("note").and_then(Value::as_str);
            match state.store.request_followup(cursor, agent_id, note) {
                Ok(id) => ok_resp(json!({ "followupId": id })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "pending" => match state.store.pending_split(&room.id) {
            Ok(split) => ok_resp(json!(split)),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "claim" => {
            let scope = ClaimScope::parse(
                req.params
                    .get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project"),
            );
            let resource = req
                .params
                .get("resource")
                .and_then(Value::as_str)
                .unwrap_or("");
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let note = req.params.get("note").and_then(Value::as_str);
            match state
                .store
                .claim_resource(&room.id, scope, resource, agent_id, note)
            {
                Ok(claim) => {
                    state.publish(
                        &room.id,
                        RoomEvent::ClaimChanged {
                            room_id: room.id.clone(),
                            scope: claim.scope.as_str().to_string(),
                            resource: claim.resource.clone(),
                            agent_id: Some(claim.agent_id.clone()),
                        },
                    );
                    ok_resp(json!(claim))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "claim_narrow" => {
            let scope = ClaimScope::parse(
                req.params
                    .get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project"),
            );
            let parent = req
                .params
                .get("parent")
                .and_then(Value::as_str)
                .unwrap_or("");
            let child = req
                .params
                .get("child")
                .and_then(Value::as_str)
                .unwrap_or("");
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            match state
                .store
                .claim_narrow(&room.id, scope, parent, child, agent_id)
            {
                Ok(claim) => ok_resp(json!(claim)),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "release" => {
            let scope = ClaimScope::parse(
                req.params
                    .get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project"),
            );
            let resource = req
                .params
                .get("resource")
                .and_then(Value::as_str)
                .unwrap_or("");
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let force = req
                .params
                .get("force")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match state
                .store
                .release_resource(&room.id, scope, resource, agent_id, force)
            {
                Ok(released) => {
                    if released {
                        let _ = state.store.append_audit(
                            Some(&room.id),
                            agent_id,
                            if force { "force_release" } else { "release" },
                            Some(resource),
                            None,
                        );
                        state.publish(
                            &room.id,
                            RoomEvent::ClaimChanged {
                                room_id: room.id.clone(),
                                scope: scope.as_str().to_string(),
                                resource: resource.to_string(),
                                agent_id: None,
                            },
                        );
                    }
                    ok_resp(json!({ "released": released }))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "stale_claims" => {
            let hours = req
                .params
                .get("staleHours")
                .and_then(Value::as_i64)
                .unwrap_or(24);
            match state.store.stale_claims(&room.id, hours) {
                Ok(list) => ok_resp(json!({ "staleClaims": list })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "blocked" => match state.store.blocked_summary(&room.id) {
            Ok(v) => ok_resp(v),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "handoff_request" => {
            let from = req.params.get("from").and_then(Value::as_str).unwrap_or("");
            let to = req.params.get("to").and_then(Value::as_str).unwrap_or("");
            let reason = req.params.get("reason").and_then(Value::as_str);
            let resources: Vec<String> = req
                .params
                .get("resources")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();
            match state
                .store
                .request_handoff(&room.id, from, to, &resources, reason)
            {
                Ok(h) => ok_resp(json!(h)),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "handoff_respond" => {
            let id = req.params.get("id").and_then(Value::as_str).unwrap_or("");
            let responder = req
                .params
                .get("responder")
                .and_then(Value::as_str)
                .unwrap_or("");
            // An answer is final, so an unreadable one must not count as a rejection.
            let Some(accept) = req.params.get("accept").and_then(Value::as_bool) else {
                return err_resp("INVALID_INPUT", "accept must be true or false");
            };
            match state.store.answer_handoff(id, responder, accept, remote) {
                Ok(h) => ok_resp(json!(h)),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "handoff_list" => match state.store.list_handoffs(&room.id) {
            Ok(handoffs) => ok_resp(json!({ "handoffs": handoffs })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "handoff_cancel_orphan" => match state.store.cancel_orphan_handoffs(&room.id) {
            Ok(n) => ok_resp(json!({ "cancelled": n })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "ownership" => match state
            .store
            .branch_ownership(&room.id, std::path::Path::new(project))
        {
            Ok(rows) => ok_resp(json!({ "branches": rows })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "work_upsert" => {
            let id = req.params.get("id").and_then(Value::as_str);
            let parent_id = req.params.get("parentId").and_then(Value::as_str);
            let kind = req
                .params
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("task");
            let title = req
                .params
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Untitled");
            let st = req
                .params
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("open");
            let owner = req.params.get("owner").and_then(Value::as_str);
            let branch = req.params.get("branch").and_then(Value::as_str);
            match state
                .store
                .upsert_work_item(&room.id, id, parent_id, kind, title, st, owner, branch)
            {
                Ok(wid) => ok_resp(json!({ "id": wid })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "work_complete" => {
            let id = req.params.get("id").and_then(Value::as_str).unwrap_or("");
            match state.store.complete_work_item(&room.id, id) {
                Ok(done) => ok_resp(json!({ "completed": done })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "work_move" => {
            let id = req.params.get("id").and_then(Value::as_str).unwrap_or("");
            let parent = req.params.get("parentId").and_then(Value::as_str);
            let sort_order = req
                .params
                .get("sortOrder")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            match state.store.move_work_item(&room.id, id, parent, sort_order) {
                Ok(moved) => ok_resp(json!({ "moved": moved })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "work_remove" => {
            let id = req.params.get("id").and_then(Value::as_str).unwrap_or("");
            match state.store.remove_work_item(&room.id, id) {
                Ok(removed) => ok_resp(json!({ "removed": removed })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "work_import" => {
            let md = req
                .params
                .get("markdown")
                .and_then(Value::as_str)
                .unwrap_or("");
            match state.store.import_markdown_roadmap(&room.id, md) {
                Ok(count) => ok_resp(json!({ "imported": count })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "work_list" => match state.store.list_work_items(&room.id) {
            Ok(items) => ok_resp(json!({ "items": items })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "work_tree" => match state.store.work_tree_progress(&room.id) {
            Ok(prog) => ok_resp(prog),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "bulletin_set" => {
            let author = req
                .params
                .get("author")
                .and_then(Value::as_str)
                .unwrap_or("captain");
            let body = req.params.get("body").and_then(Value::as_str).unwrap_or("");
            match state.store.set_bulletin(&room.id, author, body) {
                Ok(b) => ok_resp(json!(b)),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "bulletin_get" => match state.store.get_bulletin(&room.id) {
            Ok(b) => ok_resp(json!({ "bulletin": b })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "bulletin_ack" => {
            let agent = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let rev = req
                .params
                .get("revision")
                .and_then(Value::as_i64)
                .unwrap_or(1);
            match state.store.ack_bulletin(&room.id, agent, rev) {
                Ok(()) => ok_resp(json!({ "acked": true })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "processes_register" => {
            let pid = req.params.get("pid").and_then(Value::as_i64).unwrap_or(0);
            let agent = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let cmd = req.params.get("command").and_then(Value::as_str);
            match state.store.register_process(&room.id, pid, agent, cmd) {
                Ok(()) => ok_resp(json!({ "registered": true })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "processes_list" => match state.store.list_processes_with_liveness(&room.id) {
            Ok(list) => ok_resp(json!({ "processes": list })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "usage" => match state.store.usage_stats(&room.id) {
            Ok(u) => ok_resp(u),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "compact" => {
            let days = req
                .params
                .get("retentionDays")
                .and_then(Value::as_i64)
                .unwrap_or(14);
            let arch = req
                .params
                .get("archiveDir")
                .and_then(Value::as_str)
                .map(std::path::Path::new);
            match state.store.compact_room(&room.id, days, arch) {
                Ok(rep) => ok_resp(json!(rep)),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "export" => match state.store.export_room(&room.id) {
            Ok(snap) => ok_resp(snap),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "restore" => match state.store.restore_room(project, &req.params) {
            Ok(rep) => ok_resp(rep),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "ask_human" => {
            let from = req
                .params
                .get("from")
                .and_then(Value::as_str)
                .unwrap_or("captain");
            let urgency = Urgency::parse(
                req.params
                    .get("urgency")
                    .and_then(Value::as_str)
                    .unwrap_or("decision"),
            );
            let title = req
                .params
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Action needed");
            let body = req.params.get("body").and_then(Value::as_str).unwrap_or("");
            let choices: Vec<String> = req
                .params
                .get("choices")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();
            match state
                .store
                .ask_human(&room.id, from, urgency, title, body, &choices)
            {
                Ok(esc) => {
                    state.publish(
                        &room.id,
                        RoomEvent::HumanEscalationCreated {
                            room_id: room.id.clone(),
                            id: esc.id.clone(),
                            from_agent: esc.from_agent.clone(),
                            urgency: esc.urgency.as_str().to_string(),
                            title: esc.title.clone(),
                        },
                    );
                    web_push::dispatch_push_notifications(
                        state.store.clone(),
                        room.id.clone(),
                        esc.title.clone(),
                        esc.body.clone(),
                        esc.urgency.as_str().to_string(),
                    );
                    ok_resp(json!(esc))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "respond_human" => {
            let id = req.params.get("id").and_then(Value::as_str).unwrap_or("");
            let by = req
                .params
                .get("respondedBy")
                .and_then(Value::as_str)
                .unwrap_or("human");
            let text = req
                .params
                .get("response")
                .and_then(Value::as_str)
                .unwrap_or("");
            match state.store.respond_human(id, by, text) {
                Ok(updated) => {
                    if updated {
                        state.publish(
                            &room.id,
                            RoomEvent::HumanEscalationResolved {
                                room_id: room.id.clone(),
                                id: id.to_string(),
                                responded_by: by.to_string(),
                            },
                        );
                    }
                    ok_resp(json!({ "resolved": updated }))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "human_inbox" => {
            let open = req
                .params
                .get("onlyOpen")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            match state.store.list_human_inbox(&room.id, open) {
                Ok(items) => ok_resp(json!({ "escalations": items })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "captain_rollup" => match state.store.captain_rollup(&room.id) {
            Ok(caps) => ok_resp(json!({ "captains": caps })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "node_join" => {
            let node_id = req
                .params
                .get("nodeId")
                .and_then(Value::as_str)
                .unwrap_or("node-1");
            let hostname = req
                .params
                .get("hostname")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let platform = req
                .params
                .get("platform")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            match state.store.upsert_fleet_node(node_id, hostname, platform) {
                Ok(node) => {
                    let _ = state.fleet_bus.send(json!({
                        "type": "fleet_node_joined",
                        "nodeId": node_id,
                        "hostname": hostname,
                        "platform": platform
                    }));
                    ok_resp(json!(node))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "fleet_sync" => {
            let node_id = req
                .params
                .get("nodeId")
                .and_then(Value::as_str)
                .unwrap_or("node-1")
                .to_string();
            let snapshot = json!({
                "nodeId": node_id,
                "rooms": req.params.get("rooms").cloned().unwrap_or_else(|| json!([])),
                "agents": req.params.get("agents").cloned().unwrap_or_else(|| json!([])),
                "syncedAt": Utc::now().to_rfc3339()
            });
            state
                .fleet_snapshots
                .insert(node_id.clone(), snapshot.clone());
            let _ = state.fleet_bus.send(json!({
                "type": "fleet_sync",
                "nodeId": node_id,
                "snapshot": snapshot
            }));
            ok_resp(json!({ "synced": true, "nodeId": node_id }))
        }
        "fleet_event" => {
            let node_id = req
                .params
                .get("nodeId")
                .and_then(Value::as_str)
                .unwrap_or("node-1");
            let evt = json!({
                "type": "fleet_event",
                "nodeId": node_id,
                "event": req.params.get("event").cloned().unwrap_or(Value::Null),
                "at": Utc::now().to_rfc3339()
            });
            let _ = state.fleet_bus.send(evt);
            ok_resp(json!({ "broadcasted": true }))
        }
        "fleet_nodes" => match state.store.list_fleet_nodes() {
            Ok(nodes) => {
                let snapshots: Vec<Value> = state
                    .fleet_snapshots
                    .iter()
                    .map(|e| e.value().clone())
                    .collect();
                ok_resp(json!({ "nodes": nodes, "snapshots": snapshots }))
            }
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "fleet_settings_set" => {
            let key = req.params.get("key").and_then(Value::as_str).unwrap_or("");
            let val = req.params.get("value").cloned().unwrap_or(Value::Null);
            match state.store.set_fleet_setting(key, &val) {
                Ok(()) => ok_resp(json!({ "saved": key })),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "fleet_settings_get" => match if remote {
            state.store.fleet_settings_of_room(&room.id)
        } else {
            state.store.get_fleet_settings()
        } {
            Ok(settings) => ok_resp(json!({ "settings": settings })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "sandbox_upsert" => {
            let id = req
                .params
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("sbx-default");
            let by = req
                .params
                .get("spawnedBy")
                .and_then(Value::as_str)
                .unwrap_or("captain");
            let tier = req
                .params
                .get("tier")
                .and_then(Value::as_str)
                .unwrap_or("cloudflare-container");
            let instance_type = req
                .params
                .get("instanceType")
                .and_then(Value::as_str)
                .unwrap_or("standard-1");
            let sbx_state = req
                .params
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("running");
            let snapshot_id = req.params.get("snapshotId").and_then(Value::as_str);
            let endpoint_url = req.params.get("endpointUrl").and_then(Value::as_str);
            match state.store.write_sandbox(
                id,
                &room.id,
                by,
                tier,
                instance_type,
                sbx_state,
                snapshot_id,
                endpoint_url,
                remote,
            ) {
                Ok(rec) => {
                    state.publish(
                        &room.id,
                        RoomEvent::SandboxUpdated {
                            room_id: room.id.clone(),
                            sandbox_id: rec.id.clone(),
                            state: rec.state.clone(),
                        },
                    );
                    ok_resp(json!(rec))
                }
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
        "sandbox_list" => match state.store.list_sandboxes(&room.id) {
            Ok(list) => ok_resp(json!({ "sandboxes": list })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        "sandbox_exec" => {
            let target = req
                .params
                .get("target")
                .and_then(Value::as_str)
                .unwrap_or("");
            let cmd = req
                .params
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("true");
            match sandbox::exec_in_docker_or_ssh(target, cmd) {
                Ok(res) => ok_resp(json!(res)),
                Err(e) => err_resp("SANDBOX_EXEC_FAILED", &e.to_string()),
            }
        }
        "pr_cache_list" => match state.store.list_pr_cache(&room.id) {
            Ok(prs) => ok_resp(json!({ "prs": prs })),
            Err(e) => err_resp(e.code(), &e.to_string()),
        },
        other => err_resp("UNKNOWN_OP", &format!("unsupported op: {other}")),
    }
}

fn ok_resp(result: Value) -> RpcResponse {
    RpcResponse {
        ok: true,
        result: Some(result),
        error: None,
    }
}

fn err_resp(code: &str, message: &str) -> RpcResponse {
    RpcResponse {
        ok: false,
        result: None,
        error: Some(json!({ "code": code, "message": message })),
    }
}

async fn health(State(state): State<DaemonState>) -> impl IntoResponse {
    let (hub, hub_connected, hub_error, machine_id) = match &state.runtime.hub_status {
        Some(st) => (
            Some(st.hub_url.clone()),
            st.is_connected(),
            st.last_error(),
            Some(st.machine_id.clone()),
        ),
        None => (None, false, None, None),
    };
    Json(json!({
        "ok": true,
        "engine": "agent-relay-v2-rust",
        "storage": "sqlite-wal",
        "pid": state.runtime.pid,
        "control": state.control_mode,
        "portless": state.runtime.portless,
        "displayUrl": state.runtime.display_origin,
        "loopback": state.runtime.loopback,
        "gateway": state.runtime.gateway,
        "hub": hub,
        "machineId": machine_id,
        "hubConnected": hub_connected,
        "hubError": hub_error
    }))
}

async fn api_shutdown(State(state): State<DaemonState>, headers: HeaderMap) -> impl IntoResponse {
    if !check_dashboard_auth(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized" })),
        );
    }
    let notify = state.shutdown_notify.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        notify.notify_one();
    });
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "stopping": true, "pid": state.runtime.pid })),
    )
}

fn serve_embedded_asset(path: &str, headers: &HeaderMap) -> Response<Body> {
    if let Some(file) = DashboardAssets::get(path) {
        let etag = format!("\"{}\"", &sha256_hex(file.data.as_ref())[..16]);
        if let Some(inm) = headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
        {
            if inm == etag {
                return Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(header::ETAG, etag)
                    .body(Body::empty())
                    .unwrap();
            }
        }
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime.as_ref())
            .header(header::ETAG, etag)
            .header(header::CACHE_CONTROL, "no-cache")
            .body(Body::from(file.data.into_owned()))
            .unwrap();
    }
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Body::from("Not found"))
        .unwrap()
}

async fn dashboard_view(headers: HeaderMap) -> impl IntoResponse {
    serve_embedded_asset("index.html", &headers)
}

async fn dashboard_asset(
    AxumPath(path): AxumPath<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    serve_embedded_asset(&format!("assets/{path}"), &headers)
}

async fn pwa_html(headers: HeaderMap) -> impl IntoResponse {
    serve_embedded_asset("pwa.html", &headers)
}

async fn manifest_json() -> impl IntoResponse {
    (
        [("content-type", "application/manifest+json")],
        PWA_MANIFEST,
    )
}

async fn sw_js() -> impl IntoResponse {
    ([("content-type", "application/javascript")], PWA_SW)
}

#[derive(Deserialize)]
struct ProjectQuery {
    project: Option<String>,
    branch: Option<String>,
}

fn check_dashboard_auth(state: &DaemonState, headers: &HeaderMap) -> bool {
    if let Some(ref secret) = state.dashboard_secret {
        let auth = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        auth == format!("Bearer {secret}")
    } else {
        true
    }
}

macro_rules! require_dashboard_auth {
    ($state:expr, $headers:expr) => {
        if !check_dashboard_auth(&$state, &$headers) {
            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })));
        }
    };
}

async fn api_overview(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.room_overview(&r.id))
    {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_captains(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.captain_rollup(&r.id))
    {
        Ok(v) => (StatusCode::OK, Json(json!({ "captains": v }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_roadmap(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state.resolve_room(project).and_then(|r| {
        let items = state.store.list_work_items(&r.id)?;
        let progress = state.store.work_tree_progress(&r.id)?;
        let roots: Vec<Value> = items
            .iter()
            .map(|w| {
                json!({
                    "id": w.id,
                    "parentId": w.parent_id,
                    "kind": w.kind,
                    "title": w.title,
                    "status": w.state,
                    "state": w.state,
                    "owner": w.owner,
                    "priority": w.priority,
                    "labels": w.labels,
                    "branch": w.branch,
                    "children": []
                })
            })
            .collect();
        Ok(json!({ "available": true, "roots": roots, "items": items, "progress": progress }))
    }) {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_branches(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state.resolve_room(project).and_then(|r| {
        let rows = state
            .store
            .branch_ownership(&r.id, std::path::Path::new(project))?;
        let prs = state.store.list_pr_cache(&r.id)?;
        Ok(json!({ "available": true, "git": !rows.is_empty(), "branches": rows, "prs": prs }))
    }) {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_agents(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.list_agents(&r.id))
    {
        Ok(v) => (StatusCode::OK, Json(json!({ "agents": v }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_messages(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.message_history(&r.id, 200))
    {
        Ok(v) => (StatusCode::OK, Json(json!({ "messages": v }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_claims(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.list_claims(&r.id))
    {
        Ok(v) => (StatusCode::OK, Json(json!({ "claims": v }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_pairings(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.list_pairings(&r.id))
    {
        Ok(v) => (StatusCode::OK, Json(json!({ "pairings": v }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_vapid_key(State(state): State<DaemonState>, headers: HeaderMap) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    match state.store.ensure_vapid_keys() {
        Ok((pub_k, _)) => (StatusCode::OK, Json(json!({ "publicKey": pub_k }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_projects(State(state): State<DaemonState>, headers: HeaderMap) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    match state.store.list_rooms_summary() {
        Ok(raw_rooms) => {
            let rooms: Vec<Value> = raw_rooms
                .into_iter()
                .map(|mut r| {
                    if let Some(obj) = r.as_object_mut() {
                        let agents = obj.get("liveAgents").and_then(Value::as_i64).unwrap_or(0);
                        let msgs = obj.get("messages").and_then(Value::as_i64).unwrap_or(0);
                        let created = obj.get("createdAt").cloned().unwrap_or(Value::Null);
                        obj.entry("agentCount").or_insert_with(|| json!(agents));
                        obj.entry("messageCount").or_insert_with(|| json!(msgs));
                        obj.entry("pendingDeliveries").or_insert_with(|| json!(0));
                        obj.entry("lastActivityAt").or_insert(created);
                    }
                    r
                })
                .collect();
            let preferred = rooms
                .first()
                .and_then(|r| r.get("project").and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
            let fleet: Vec<Value> = state
                .fleet_snapshots
                .iter()
                .map(|e| e.value().clone())
                .collect();
            (
                StatusCode::OK,
                Json(json!({
                    "rooms": rooms,
                    "projects": rooms,
                    "preferredProject": preferred,
                    "fleetNodes": fleet
                })),
            )
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_snapshot(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state.resolve_room(project).and_then(|r| {
        let overview = state.store.room_overview(&r.id)?;
        let raw_agents = state.store.list_agents(&r.id)?;
        let raw_claims = state.store.list_claims(&r.id)?;
        let raw_messages = state.store.message_history(&r.id, 100)?;
        let work_items = state.store.list_work_items(&r.id)?;
        let prs = state.store.list_pr_cache(&r.id)?;
        let agents: Vec<Value> = raw_agents
            .iter()
            .map(|a| {
                json!({
                    "agentId": a.agent_id,
                    "runner": a.runner,
                    "role": a.role.as_str(),
                    "state": a.state.as_str(),
                    "status": a.status,
                    "ephemeral": a.ephemeral,
                    "updatedAt": a.updated_at.to_rfc3339()
                })
            })
            .collect();
        let claims: Vec<Value> = raw_claims
            .iter()
            .map(|c| {
                json!({
                    "id": c.id,
                    "scope": c.scope.as_str(),
                    "resource": c.resource,
                    "agentId": c.agent_id,
                    "project": project,
                    "claimedAt": c.claimed_at.to_rfc3339(),
                    "stale": false
                })
            })
            .collect();
        let messages: Vec<Value> = raw_messages
            .iter()
            .map(|m| {
                json!({
                    "cursor": m.cursor,
                    "id": m.message_id,
                    "messageId": m.message_id,
                    "from": m.from_agent,
                    "to": m.to_target,
                    "summary": m.summary,
                    "body": m.body,
                    "replyTo": m.reply_to,
                    "cloud": m.cloud_json,
                    "createdAt": m.created_at.to_rfc3339()
                })
            })
            .collect();
        let total_messages = messages.len();
        Ok(json!({
            "project": project,
            "roomId": r.id,
            "agents": agents,
            "claims": claims,
            "messages": messages,
            "totalMessages": total_messages,
            "overview": overview,
            "workItems": work_items,
            "prs": prs,
            "control": state.control_mode
        }))
    }) {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_usage(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.usage_stats(&r.id))
    {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_push_subscribe(
    State(state): State<DaemonState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let project = body.get("project").and_then(Value::as_str).unwrap_or(".");
    let endpoint = body.get("endpoint").and_then(Value::as_str).unwrap_or("");
    let p256dh = body
        .get("p256dh")
        .or_else(|| body.pointer("/keys/p256dh"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let auth = body
        .get("auth")
        .or_else(|| body.pointer("/keys/auth"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if endpoint.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(err_resp("INVALID_SUBSCRIPTION", "endpoint is required")),
        );
    }
    match state.resolve_room(project).and_then(|r| {
        state
            .store
            .save_push_subscription(&r.id, endpoint, p256dh, auth)
    }) {
        Ok(()) => (StatusCode::OK, Json(ok_resp(json!({ "subscribed": true })))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(err_resp(e.code(), &e.to_string())),
        ),
    }
}

async fn api_push_subscriptions(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.list_push_subscriptions(&r.id))
    {
        Ok(subs) => (StatusCode::OK, Json(json!({ "subscriptions": subs }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_tokens(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    require_dashboard_auth!(state, headers);
    let project = q.project.as_deref().unwrap_or(".");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.list_remote_tokens(&r.id))
    {
        Ok(tokens) => (StatusCode::OK, Json(json!({ "tokens": tokens }))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_tokens_revoke(
    State(state): State<DaemonState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let project = body.get("project").and_then(Value::as_str).unwrap_or(".");
    let prefix = body
        .get("tokenHashPrefix")
        .and_then(Value::as_str)
        .unwrap_or("");
    match state
        .resolve_room(project)
        .and_then(|r| state.store.revoke_remote_token(&r.id, prefix))
    {
        Ok(n) => (StatusCode::OK, Json(ok_resp(json!({ "revoked": n })))),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(err_resp(e.code(), &e.to_string())),
        ),
    }
}

/// Phase 4: `POST /pair` (never accepts 6-char code over the wire; Origin check; rate-limited; max 5 pending).
async fn pair_create(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !origin.contains("127.0.0.1")
            && !origin.contains("localhost")
            && !origin.starts_with("https://")
        {
            return (
                StatusCode::FORBIDDEN,
                HeaderMap::new(),
                Json(err_resp("BAD_ORIGIN", "invalid Origin header")),
            );
        }
    }
    if let Some(retry_after) = state.check_rate_limit("pair:global", 10.0, 0.2) {
        let mut h = HeaderMap::new();
        h.insert(
            header::RETRY_AFTER,
            retry_after.to_string().parse().unwrap(),
        );
        return (
            StatusCode::TOO_MANY_REQUESTS,
            h,
            Json(err_resp("RATE_LIMITED", "too many pairing requests")),
        );
    }
    let project = body.get("project").and_then(Value::as_str).unwrap_or(".");
    let hint = body.get("agentHint").and_then(Value::as_str);
    let room = match state.store.ensure_room(project, None) {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                HeaderMap::new(),
                Json(err_resp(e.code(), &e.to_string())),
            )
        }
    };
    match state.store.create_pairing(&room.id, hint) {
        Ok((id, code)) => (
            StatusCode::OK,
            HeaderMap::new(),
            Json(ok_resp(json!({ "pairingId": id, "code": code }))),
        ),
        Err(e) => (
            StatusCode::TOO_MANY_REQUESTS,
            HeaderMap::new(),
            Json(err_resp(e.code(), &e.to_string())),
        ),
    }
}

/// Phase 4: `GET /pair/:id` — collects one-time approved bearer token from in-memory `DashMap` handover.
async fn pair_poll(
    State(state): State<DaemonState>,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    if let Some((_, raw_token)) = state.pairing_handover.remove(&id) {
        return (
            StatusCode::OK,
            Json(ok_resp(json!({ "state": "approved", "token": raw_token }))),
        );
    }
    (StatusCode::OK, Json(ok_resp(json!({ "state": "pending" }))))
}

async fn pair_approve(
    State(state): State<DaemonState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let role = body
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("collaborator");
    match state.store.approve_pairing(&id, role) {
        Ok(raw_token) => {
            state.pairing_handover.insert(id.clone(), raw_token);
            (
                StatusCode::OK,
                Json(ok_resp(json!({ "approved": true, "pairingId": id }))),
            )
        }
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(err_resp(e.code(), &e.to_string())),
        ),
    }
}

async fn pair_deny(
    State(state): State<DaemonState>,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    match state.store.deny_pairing(&id) {
        Ok(denied) => (StatusCode::OK, Json(ok_resp(json!({ "denied": denied })))),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(err_resp(e.code(), &e.to_string())),
        ),
    }
}

async fn http_rpc(
    State(state): State<DaemonState>,
    Json(req): Json<RpcRequest>,
) -> impl IntoResponse {
    Json(dispatch_rpc_async(&state, req).await)
}

/// Why the remote gateway refused a call.
struct RemoteDenial {
    status: StatusCode,
    retry_after: Option<u64>,
    body: RpcResponse,
}

impl RemoteDenial {
    fn new(status: StatusCode, code: &str, message: &str) -> Self {
        Self {
            status,
            retry_after: None,
            body: err_resp(code, message),
        }
    }
}

impl From<relay_core::RelayError> for RemoteDenial {
    fn from(e: relay_core::RelayError) -> Self {
        Self::new(StatusCode::FORBIDDEN, e.code(), &e.to_string())
    }
}

fn bearer_token(headers: &HeaderMap) -> &str {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("")
}

/// The token's own room when a call names no project or names that room. Any other room is refused.
fn check_token_project(token: &VerifiedToken, asked: Option<&str>) -> Result<(), RemoteDenial> {
    match asked {
        None | Some("" | ".") => Ok(()),
        Some(p) if same_project_path(p, &token.project_path) => Ok(()),
        Some(_) => Err(RemoteDenial::new(
            StatusCode::FORBIDDEN,
            "ROOM_MISMATCH",
            "this token is bound to one room: leave the project out",
        )),
    }
}

/// The one gate every remote call passes, over HTTP and over a WebSocket. The room and the acting
/// agent come from the token and are written into the request, so nothing after this trusts the caller.
fn authorize_remote(
    state: &DaemonState,
    bearer: &str,
    req: &mut RpcRequest,
) -> Result<VerifiedToken, RemoteDenial> {
    let mut token = match state.store.verify_remote_token(bearer) {
        Ok(Some(v)) => v,
        _ => {
            return Err(RemoteDenial::new(
                StatusCode::UNAUTHORIZED,
                "UNAUTHORIZED",
                "invalid, expired or revoked remote token",
            ))
        }
    };
    if let Some(retry_after) =
        state.check_rate_limit(&format!("tok:{}", sha256_hex(bearer.as_bytes())), 60.0, 2.0)
    {
        return Err(RemoteDenial {
            retry_after: Some(retry_after),
            ..RemoteDenial::new(
                StatusCode::TOO_MANY_REQUESTS,
                "RATE_LIMITED",
                "per-token rate limit exceeded",
            )
        });
    }

    check_token_project(&token, req.project.as_deref())?;
    req.project = Some(token.project_path.clone());
    if req.params.is_null() {
        req.params = json!({});
    }

    if !(token.role == "fleet" && FLEET_REMOTE_OPS.contains(&req.op.as_str())) {
        validate_remote_op(&req.op, &req.params)?;
        // Only these roles write. An older token may carry a name that is no role at all, and it only reads.
        let may_write = matches!(token.role.as_str(), "collaborator" | "fleet");
        if !may_write && !REMOTE_READ_OPS.contains(&req.op.as_str()) {
            return Err(RemoteDenial::new(
                StatusCode::FORBIDDEN,
                "UNAUTHORIZED",
                "an observer token can only read",
            ));
        }
        if req.op == "register" {
            let named = req.params.get("agentId").and_then(Value::as_str);
            let agent = named
                .or(token.agent_id.as_deref())
                .unwrap_or("")
                .to_string();
            state.store.bind_token_agent(bearer, &agent)?;
            token.agent_id = Some(agent);
        }
        impose_remote_identity(&req.op, &mut req.params, token.agent_id.as_deref())?;
        // Handoffs are looked up by id alone, so check the id belongs to this room.
        if req.op == "handoff_respond" {
            let id = req.params.get("id").and_then(Value::as_str).unwrap_or("");
            let here = state.store.list_handoffs(&token.room_id)?;
            if !here.iter().any(|h| h["id"] == id) {
                return Err(
                    relay_core::RelayError::NotFound(format!("handoff '{id}' not found")).into(),
                );
            }
        }
    }

    state.record_token_used(bearer);
    if let Some(obj) = req.params.as_object_mut() {
        obj.insert(
            "cloud".into(),
            json!({ "via": "remote-gateway", "role": token.role }),
        );
    }
    // Nobody yet means nobody's direct messages, not everybody's.
    req.visible_to = Some(token.agent_id.clone().unwrap_or_default());
    Ok(token)
}

/// Remote gateway endpoint (`/remote/rpc`): CF Access check, then `authorize_remote`, then the call,
/// with local paths scrubbed from the answer.
/// Runs a call that passed the gate. Neither its answer nor its error may name a local path.
async fn dispatch_remote(
    state: &DaemonState,
    req: RpcRequest,
    token: &VerifiedToken,
) -> RpcResponse {
    let mut resp = dispatch_rpc_async(state, req).await;
    for part in [&mut resp.result, &mut resp.error].into_iter().flatten() {
        scrub_paths(part, &token.project_path);
    }
    resp
}

async fn remote_rpc(
    State(state): State<DaemonState>,
    headers: HeaderMap,
    Json(mut req): Json<RpcRequest>,
) -> impl IntoResponse {
    if !state.verify_cf_access(&headers) {
        return (
            StatusCode::FORBIDDEN,
            HeaderMap::new(),
            Json(err_resp(
                "CF_ACCESS_DENIED",
                "missing or invalid CF-Access headers",
            )),
        );
    }
    let token = match authorize_remote(&state, bearer_token(&headers), &mut req) {
        Ok(token) => token,
        Err(denial) => {
            let mut h = HeaderMap::new();
            if let Some(seconds) = denial.retry_after {
                h.insert(header::RETRY_AFTER, seconds.into());
            }
            return (denial.status, h, Json(denial.body));
        }
    };
    let resp = dispatch_remote(&state, req, &token).await;
    (StatusCode::OK, HeaderMap::new(), Json(resp))
}

async fn control_respond_human(
    State(state): State<DaemonState>,
    Json(params): Json<Value>,
) -> impl IntoResponse {
    if !state.control_mode {
        return (
            StatusCode::FORBIDDEN,
            Json(err_resp(
                "READ_ONLY",
                "start daemon with --control to enable interactive control mode",
            )),
        );
    }
    let resp = dispatch_rpc_async(
        &state,
        RpcRequest {
            visible_to: None,
            op: "respond_human".into(),
            project: None,
            params,
        },
    )
    .await;
    (StatusCode::OK, Json(resp))
}

async fn control_nudge(
    State(state): State<DaemonState>,
    Json(params): Json<Value>,
) -> impl IntoResponse {
    if !state.control_mode {
        return (
            StatusCode::FORBIDDEN,
            Json(err_resp(
                "READ_ONLY",
                "start daemon with --control to enable interactive control mode",
            )),
        );
    }
    let to = params.get("to").and_then(Value::as_str).unwrap_or("*");
    let body = params
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("Human nudge from Command Center");
    let resp = dispatch_rpc_async(&state, RpcRequest {
        visible_to: None,
        op: "send".into(),
        project: params.get("project").and_then(Value::as_str).map(ToString::to_string),
        params: json!({ "from": "human-control", "to": to, "body": body, "summary": "control-nudge" }),
    }).await;
    (StatusCode::OK, Json(resp))
}

async fn control_branch_diff(
    State(state): State<DaemonState>,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    if !state.control_mode {
        return (
            StatusCode::FORBIDDEN,
            Json(err_resp(
                "READ_ONLY",
                "start daemon with --control to inspect branch diffs",
            )),
        );
    }
    let project = q.project.as_deref().unwrap_or(".");
    let branch = q.branch.as_deref().unwrap_or("HEAD");
    let out = Command::new("git")
        .args(["diff", "--stat", &format!("{branch}~1..{branch}")])
        .current_dir(project)
        .output();
    match out {
        Ok(o) => (
            StatusCode::OK,
            Json(ok_resp(
                json!({ "branch": branch, "diff": String::from_utf8_lossy(&o.stdout) }),
            )),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(err_resp("GIT_DIFF_FAILED", &e.to_string())),
        ),
    }
}

/// Phase 10: Webhook-driven GitHub PR status cache (zero GraphQL polling).
async fn github_webhook(
    State(state): State<DaemonState>,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    let project = payload
        .get("project")
        .and_then(Value::as_str)
        .unwrap_or(".");
    let room = match state.store.ensure_room(project, None) {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(err_resp(e.code(), &e.to_string())),
            )
        }
    };
    if let Some(pr) = payload.get("pull_request") {
        let num = pr.get("number").and_then(Value::as_i64).unwrap_or(0);
        let branch = pr
            .pointer("/head/ref")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let title = pr.get("title").and_then(Value::as_str).unwrap_or("");
        let st = pr.get("state").and_then(Value::as_str).unwrap_or("open");
        let url = pr.get("html_url").and_then(Value::as_str);
        let _ = state
            .store
            .cache_pr_status(&room.id, num, branch, title, st, url, None);
    }
    (StatusCode::OK, Json(ok_resp(json!({ "cached": true }))))
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<DaemonState>,
    Query(q): Query<ProjectQuery>,
) -> impl IntoResponse {
    let project = q.project.unwrap_or_else(|| ".".into());
    ws.on_upgrade(move |socket| handle_ws(socket, state, project, None))
}

async fn remote_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<DaemonState>,
    Query(q): Query<ProjectQuery>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let bearer = bearer_token(&headers).to_string();
    let Some(token) = state.store.verify_remote_token(&bearer).ok().flatten() else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    // Another machine of the fleet dials this daemon directly, not through Cloudflare.
    if token.role != "fleet" && !state.verify_cf_access(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Err(denial) = check_token_project(&token, q.project.as_deref()) {
        return (denial.status, Json(denial.body)).into_response();
    }
    let Some(slot) = WsSlot::take(&state, &bearer) else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let project = token.project_path.clone();
    let remote = RemoteSocket { bearer, token };
    ws.on_upgrade(move |socket| async move {
        handle_ws(socket, state, project, Some(remote)).await;
        drop(slot);
    })
}

/// One of the four connections a token may hold. Dropping it gives the place back, also when the
/// upgrade fails or the connection ends early.
struct WsSlot {
    counts: Arc<DashMap<String, usize>>,
    token_hash: String,
}

impl WsSlot {
    fn take(state: &DaemonState, bearer: &str) -> Option<Self> {
        let token_hash = sha256_hex(bearer.as_bytes());
        let mut count = state
            .active_ws_per_token
            .entry(token_hash.clone())
            .or_insert(0);
        if *count >= 4 {
            return None;
        }
        *count += 1;
        Some(Self {
            counts: state.active_ws_per_token.clone(),
            token_hash,
        })
    }
}

impl Drop for WsSlot {
    fn drop(&mut self) {
        if let Some(mut count) = self.counts.get_mut(&self.token_hash) {
            *count = count.saturating_sub(1);
        }
        self.counts
            .remove_if(&self.token_hash, |_, count| *count == 0);
    }
}

/// A WebSocket opened with a remote token.
#[derive(Clone)]
struct RemoteSocket {
    bearer: String,
    token: VerifiedToken,
}

/// One event as this socket may see it. Nothing once the token stopped working, and a remote reader
/// never gets a local path.
fn event_text<T: Serialize>(
    state: &DaemonState,
    remote: Option<&RemoteSocket>,
    event: &T,
) -> Option<String> {
    let mut value = serde_json::to_value(event).ok()?;
    if let Some(remote) = remote {
        state.store.verify_remote_token(&remote.bearer).ok()??;
        scrub_paths(&mut value, &remote.token.project_path);
    }
    Some(value.to_string())
}

async fn handle_ws(
    socket: WebSocket,
    state: DaemonState,
    project: String,
    remote: Option<RemoteSocket>,
) {
    let (mut sender, mut receiver) = socket.split();
    let room = match state.resolve_room(&project) {
        Ok(r) => r,
        Err(_) => return,
    };
    let mut rx = state.room_bus(&room.id).subscribe();
    let mut fleet_rx = state.fleet_bus.subscribe();
    let (resp_tx, mut resp_rx) = tokio::sync::mpsc::channel::<String>(64);

    // Fleet events cover every room on this machine, so a token for one room does not get them.
    let sees_fleet = remote.is_none();
    let events_state = state.clone();
    let events_remote = remote.clone();
    let mut send_task = tokio::spawn(async move {
        loop {
            let text = tokio::select! {
                evt = rx.recv() => match evt {
                    Ok(evt) => event_text(&events_state, events_remote.as_ref(), &evt),
                    // A slow reader missed events. The room keeps them, so go on with the next one.
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                evt = fleet_rx.recv(), if sees_fleet => match evt {
                    Ok(evt) => event_text(&events_state, events_remote.as_ref(), &evt),
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                direct = resp_rx.recv() => match direct {
                    Some(direct) => Some(direct),
                    None => break,
                },
            };
            let Some(text) = text else { break };
            if sender.send(WsMessage::Text(text)).await.is_err() {
                break;
            }
        }
    });

    loop {
        // The sending half ends when the token stops working, and that ends the whole connection.
        let msg = tokio::select! {
            _ = &mut send_task => break,
            msg = receiver.next() => msg,
        };
        let Some(Ok(msg)) = msg else { break };
        let WsMessage::Text(txt) = msg else { continue };
        let Ok(mut req) = serde_json::from_str::<RpcRequest>(&txt) else {
            continue;
        };
        let (resp, ended) = match remote {
            None => (dispatch_rpc_async(&state, req).await, false),
            Some(ref remote) => match authorize_remote(&state, &remote.bearer, &mut req) {
                Ok(token) => (dispatch_remote(&state, req, &token).await, false),
                Err(denial) => (denial.body, denial.status == StatusCode::UNAUTHORIZED),
            },
        };
        if ended {
            break;
        }
        if let Ok(out) = serde_json::to_string(&resp) {
            let _ = resp_tx.send(out).await;
        }
    }
    send_task.abort();
}

/// What the internet may reach: a pairing request and its answer, and the calls that carry a token.
/// Approving a request, `/rpc` and the dashboard stay on the local port.
pub fn build_gateway_router(state: DaemonState) -> Router {
    Router::new()
        .route("/health", get(|| async { Json(json!({ "ok": true })) }))
        .route("/pair", post(pair_create))
        .route("/pair/:id", get(pair_poll))
        .route("/remote/rpc", post(remote_rpc))
        .route("/remote/ws", get(remote_ws_handler))
        .with_state(state)
}

pub fn build_router(state: DaemonState) -> Router {
    Router::new()
        // Phase 5: All 6 canonical embedded dashboard routes + static assets with ETag
        .route("/", get(dashboard_view))
        .route("/roadmap/", get(dashboard_view))
        .route("/branches/", get(dashboard_view))
        .route("/agents/", get(dashboard_view))
        .route("/messages/", get(dashboard_view))
        .route("/claims/", get(dashboard_view))
        .route("/assets/*path", get(dashboard_asset))
        // Phase 8: Standalone Mobile PWA Command Center
        .route("/pwa", get(pwa_html))
        .route("/manifest.webmanifest", get(manifest_json))
        .route("/sw.js", get(sw_js))
        // Health & REST API v1
        .route("/health", get(health))
        .route("/api/v1/shutdown", post(api_shutdown))
        .route("/api/v1/overview", get(api_overview))
        .route("/api/v1/captains", get(api_captains))
        .route("/api/v1/roadmap", get(api_roadmap))
        .route("/api/v1/branches", get(api_branches))
        .route("/api/v1/agents", get(api_agents))
        .route("/api/v1/messages", get(api_messages))
        .route("/api/v1/claims", get(api_claims))
        .route("/api/v1/pairings", get(api_pairings))
        .route("/api/v1/vapid-public-key", get(api_vapid_key))
        // Exact v0.9 Dashboard & Push Parity Routes
        .route("/api/v1/projects", get(api_projects))
        .route("/api/v1/snapshot", get(api_snapshot))
        .route("/api/v1/work", get(api_roadmap))
        .route("/api/v1/ownership", get(api_branches))
        .route("/api/v1/usage", get(api_usage))
        .route("/api/v1/history", get(api_messages))
        .route("/api/v1/push/subscribe", post(api_push_subscribe))
        .route("/api/v1/push/subscriptions", get(api_push_subscriptions))
        .route("/api/v1/tokens", get(api_tokens))
        .route("/api/v1/tokens/revoke", post(api_tokens_revoke))
        // RPC & Remote Gateway (Phase 4)
        .route("/rpc", post(http_rpc))
        .route("/api/v1/rpc", post(http_rpc))
        .route("/remote/rpc", post(remote_rpc))
        .route("/pair", post(pair_create))
        .route("/pair/:id", get(pair_poll))
        .route("/pair/:id/approve", post(pair_approve))
        .route("/pair/:id/deny", post(pair_deny))
        // Opt-in Control Mode (Phase 8)
        .route("/api/v1/control/respond-human", post(control_respond_human))
        .route("/api/v1/control/pairings/:id/approve", post(pair_approve))
        .route("/api/v1/control/pairings/:id/deny", post(pair_deny))
        .route("/api/v1/control/nudge", post(control_nudge))
        .route("/api/v1/control/branch-diff", get(control_branch_diff))
        // GitHub Webhook PR Cache (Phase 10)
        .route("/webhooks/github", post(github_webhook))
        // WebSockets (Local/Dashboard + Remote/Fleet)
        .route("/ws", get(ws_handler))
        .route("/api/v1/ws", get(ws_handler))
        .route("/remote/ws", get(remote_ws_handler))
        .with_state(state)
}

async fn handle_ipc_stream<R, W>(
    read_half: R,
    mut write_half: W,
    state_clone: DaemonState,
    transport_kind: &str,
) where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut lines = BufReader::new(read_half).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let req = match serde_json::from_str::<RpcRequest>(&line) {
            Ok(r) => r,
            Err(e) => {
                let out = format!(
                    "{}\n",
                    serde_json::to_string(&err_resp("BAD_JSON", &e.to_string())).unwrap()
                );
                let _ = write_half.write_all(out.as_bytes()).await;
                continue;
            }
        };

        // Phase 3: Persistent `subscribe` stream with instant EOF disconnect detection
        if req.op == "subscribe" {
            let project = req.project.as_deref().unwrap_or(".");
            let agent_id = req
                .params
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Ok(room) = state_clone.store.ensure_room(project, None) {
                if !agent_id.is_empty() {
                    let _ = state_clone.store.update_agent_transport(
                        &room.id,
                        &agent_id,
                        &json!({ "kind": transport_kind, "connected": true }),
                        false,
                    );
                }
                let mut rx = state_clone.room_bus(&room.id).subscribe();
                let ack_line = format!(
                    "{}\n",
                    json!({ "ok": true, "subscribed": true, "roomId": room.id })
                );
                if write_half.write_all(ack_line.as_bytes()).await.is_err() {
                    break;
                }
                loop {
                    tokio::select! {
                        Ok(evt) = rx.recv() => {
                            if let Ok(mut s) = serde_json::to_string(&evt) {
                                s.push('\n');
                                if write_half.write_all(s.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                        }
                        line_res = lines.next_line() => {
                            match line_res {
                                Ok(None) | Err(_) => break, // EOF ground-truth disconnect
                                Ok(Some(_)) => {}
                            }
                        }
                    }
                }
                if !agent_id.is_empty() {
                    let _ = state_clone.store.update_agent_transport(
                        &room.id,
                        &agent_id,
                        &json!({ "kind": transport_kind, "connected": false, "disconnectedAt": Utc::now().to_rfc3339() }),
                        false,
                    );
                }
            }
            break;
        }

        let resp = dispatch_rpc_async(&state_clone, req).await;
        if let Ok(mut out) = serde_json::to_string(&resp) {
            out.push('\n');
            if write_half.write_all(out.as_bytes()).await.is_err() {
                break;
            }
        }
    }
}

#[cfg(unix)]
pub async fn serve_uds(socket_path: PathBuf, state: DaemonState) -> anyhow::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    if socket_path.exists() {
        let _ = std::fs::remove_file(&socket_path);
    }
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let listener = tokio::net::UnixListener::bind(&socket_path)?;
    let _ = std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600));
    info!("UDS IPC listening on {} (mode 0600)", socket_path.display());

    loop {
        let (stream, _) = listener.accept().await?;
        let state_clone = state.clone();
        tokio::spawn(async move {
            let (read_half, write_half) = stream.into_split();
            handle_ipc_stream(read_half, write_half, state_clone, "uds").await;
        });
    }
}

/// Takes the pipe name for this daemon. It fails when another relay already answers there.
#[cfg(windows)]
fn claim_named_pipe(
    pipe_path: &std::path::Path,
) -> anyhow::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    let pipe_name = pipe_path.to_string_lossy();
    if !pipe_name.to_ascii_lowercase().starts_with(r"\\.\pipe\") {
        anyhow::bail!(
            "invalid Windows named pipe path '{pipe_name}'; pass --uds \\\\.\\pipe\\agent-relay or set AGENT_RELAY_SOCK=\\\\.\\pipe\\agent-relay"
        );
    }
    tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .create(pipe_name.as_ref())
        .map_err(|e| anyhow::anyhow!("another relay already answers on {pipe_name}: {e}"))
}

#[cfg(windows)]
async fn serve_named_pipe(
    mut server: tokio::net::windows::named_pipe::NamedPipeServer,
    pipe_path: PathBuf,
    state: DaemonState,
) -> anyhow::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_name = pipe_path.to_string_lossy().to_string();
    info!("Windows Named Pipe IPC listening on {}", pipe_name);

    loop {
        server.connect().await?;
        let connected = server;
        server = ServerOptions::new().create(&pipe_name)?;
        let state_clone = state.clone();
        tokio::spawn(async move {
            let (read_half, write_half) = tokio::io::split(connected);
            handle_ipc_stream(read_half, write_half, state_clone, "named-pipe").await;
        });
    }
}

pub async fn run_daemon(
    db_path: PathBuf,
    uds_path: PathBuf,
    http_addr: SocketAddr,
    control_mode: bool,
) -> anyhow::Result<()> {
    run_daemon_with_hub(db_path, uds_path, http_addr, control_mode, None).await
}

/// `AGENT_RELAY_GATEWAY_PORT` when it is set, 47821 beside the default port, else any free port.
async fn bind_gateway(http_addr: SocketAddr) -> anyhow::Result<tokio::net::TcpListener> {
    let on = |port: u16| tokio::net::TcpListener::bind(SocketAddr::new(http_addr.ip(), port));
    if let Ok(asked) = std::env::var("AGENT_RELAY_GATEWAY_PORT") {
        let port: u16 = asked.trim().parse().map_err(|_| {
            anyhow::anyhow!("AGENT_RELAY_GATEWAY_PORT must be a port number, not '{asked}'")
        })?;
        return on(port)
            .await
            .map_err(|e| anyhow::anyhow!("failed to bind the gateway port {port}: {e}"));
    }
    if http_addr.port() == DEFAULT_HTTP_PORT {
        match on(DEFAULT_HTTP_PORT + 1).await {
            Ok(bound) => return Ok(bound),
            Err(e) => warn!(
                "gateway port {} is taken ({e}); using a free one, named in /health",
                DEFAULT_HTTP_PORT + 1
            ),
        }
    }
    Ok(on(0).await?)
}

pub async fn run_daemon_with_hub(
    db_path: PathBuf,
    uds_path: PathBuf,
    http_addr: SocketAddr,
    control_mode: bool,
    hub_status: Option<Arc<hub_bridge::HubBridgeStatus>>,
) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(http_addr).await.map_err(|e| {
        let scheme = "http";
        let origin = format!("{scheme}://{http_addr}");
        if e.kind() == std::io::ErrorKind::AddrInUse {
            anyhow::anyhow!(
                "address {origin}/ is already in use; run 'agent-relay dashboard' to manage or restart the running daemon, or 'agent-relay stop' to stop it"
            )
        } else {
            anyhow::anyhow!("failed to bind {origin}/: {e}")
        }
    })?;

    // Before the pid file, so a daemon that comes second leaves nothing behind.
    #[cfg(windows)]
    let pipe = claim_named_pipe(&uds_path)?;

    // The gateway has its own port, so a tunnel never reaches the dashboard, `/rpc` or the approval of a
    // pairing request. `/health` names it.
    let gateway_listener = bind_gateway(http_addr).await?;
    let gateway_addr = gateway_listener.local_addr()?;

    let scheme = "http";
    let portless_env = std::env::var("PORTLESS_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty());
    let portless = portless_env.is_some();
    let display_origin = std::env::var("AGENT_RELAY_LOCAL_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .or(portless_env)
        .unwrap_or_else(|| {
            let alias = std::env::var("AGENT_RELAY_LOCAL_HOST")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "relay.localhost".to_string());
            if http_addr.port() == 80 {
                format!("{scheme}://{alias}")
            } else {
                format!("{scheme}://{alias}:{}", http_addr.port())
            }
        });

    let pid = std::process::id();
    let pid_file = db_path
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join("daemon.pid");
    if let Some(parent) = pid_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&pid_file, pid.to_string());

    let store = RelayStore::open(db_path)?;
    let state = DaemonState::new(store)
        .with_group_commit(128)
        .with_control_mode(control_mode)
        .with_runtime_info(DaemonRuntimeInfo {
            pid,
            portless,
            display_origin: display_origin.clone(),
            loopback: format!("{scheme}://{http_addr}"),
            gateway: Some(format!("{scheme}://{gateway_addr}")),
            hub_status,
        });

    // Phase 2 & 4 Background Maintenance Loop:
    // flushes debounced last_used_at, expires stale transports/agents, prunes safe retired/ephemeral agents,
    // expires TTL deliveries, cancels orphan handoffs, and releases stale claims.
    {
        let maint_state = state.clone();
        let stale_agent_mins: i64 = std::env::var("AGENT_RELAY_STALE_AGENT_MINS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(60);
        let stale_claim_hours: i64 = std::env::var("AGENT_RELAY_RELEASE_STALE_CLAIMS_HOURS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(24);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.tick().await; // skip immediate tick at startup
            loop {
                interval.tick().await;
                maint_state.flush_debounced_last_used();
                let _ = maint_state
                    .store
                    .run_maintenance_sweep(stale_agent_mins, stale_claim_hours);
            }
        });
    }

    #[cfg(unix)]
    {
        let uds_state = state.clone();
        tokio::spawn(async move {
            if let Err(e) = serve_uds(uds_path, uds_state).await {
                warn!("UDS server exited: {e}");
            }
        });
    }

    #[cfg(windows)]
    {
        let pipe_state = state.clone();
        tokio::spawn(async move {
            if let Err(e) = serve_named_pipe(pipe, uds_path, pipe_state).await {
                warn!("Named Pipe server exited: {e}");
            }
        });
    }

    let shutdown = state.shutdown_notify.clone();
    let gateway_app = build_gateway_router(state.clone());
    let app = build_router(state);
    eprintln!(
        "Agent Relay listening on {display_origin}/ (PWA: {display_origin}/pwa, loopback: {scheme}://{http_addr}/, control={control_mode}, portless={portless}, pid={pid})"
    );
    info!("HTTP/WS daemon listening on {scheme}://{http_addr} (alias={display_origin}, control_mode={control_mode}, portless={portless}, pid={pid})");
    tokio::spawn(async move { axum::serve(gateway_listener, gateway_app).await });
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown.notified().await;
        })
        .await?;
    if let Ok(saved) = std::fs::read_to_string(&pid_file) {
        if saved.trim() == pid.to_string() {
            let _ = std::fs::remove_file(&pid_file);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[cfg(windows)]
    #[tokio::test]
    async fn a_second_relay_stops_before_it_touches_the_pid_file() {
        let dir = tempdir().unwrap();
        let pipe = PathBuf::from(format!(
            r"\\.\pipe\agent-relay-test-{}",
            uuid::Uuid::new_v4()
        ));
        let _first = claim_named_pipe(&pipe).unwrap();
        let second = run_daemon(
            dir.path().join("relay.db"),
            pipe,
            "127.0.0.1:0".parse().unwrap(),
            false,
        )
        .await;
        assert!(second
            .unwrap_err()
            .to_string()
            .contains("another relay already answers"));
        assert!(!dir.path().join("daemon.pid").exists());
    }

    #[test]
    fn dispatcher_handles_full_agent_and_sandbox_workflow() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        let state = DaemonState::new(store);

        let r1 = dispatch_rpc(
            &state,
            RpcRequest {
                visible_to: None,
                op: "register".into(),
                project: Some("/tmp/p".into()),
                params: json!({"agentId": "captain", "role": "captain"}),
            },
        );
        assert!(r1.ok);

        let r2 = dispatch_rpc(
            &state,
            RpcRequest {
                visible_to: None,
                op: "sandbox_upsert".into(),
                project: Some("/tmp/p".into()),
                params: json!({"id": "sbx-1", "spawnedBy": "captain", "tier": "cloudflare-container", "instanceType": "standard-2", "state": "running"}),
            },
        );
        assert!(r2.ok);

        let r3 = dispatch_rpc(
            &state,
            RpcRequest {
                visible_to: None,
                op: "sandbox_list".into(),
                project: Some("/tmp/p".into()),
                params: json!({}),
            },
        );
        assert!(r3.ok);
        assert_eq!(r3.result.unwrap()["sandboxes"].as_array().unwrap().len(), 1);

        // Attachment store -> fetch -> auditAttachments roundtrip
        let att = dispatch_rpc(
            &state,
            RpcRequest {
                visible_to: None,
                op: "attach".into(),
                project: Some("/tmp/p".into()),
                params: json!({"filename": "spec.txt", "contentText": "hello attachment"}),
            },
        );
        assert!(att.ok);
        let sha = att.result.unwrap()["sha256"].as_str().unwrap().to_string();
        let fetched = dispatch_rpc(
            &state,
            RpcRequest {
                visible_to: None,
                op: "fetch".into(),
                project: Some("/tmp/p".into()),
                params: json!({"sha256": sha}),
            },
        );
        assert!(fetched.ok);
        assert_eq!(fetched.result.unwrap()["filename"], "spec.txt");

        let audit = dispatch_rpc(
            &state,
            RpcRequest {
                visible_to: None,
                op: "auditAttachments".into(),
                project: Some("/tmp/p".into()),
                params: json!({}),
            },
        );
        assert!(audit.ok);
        assert_eq!(audit.result.unwrap()["verified"], 1);

        // Verify embedded dashboard and PWA assets are compiled into binary
        assert!(DashboardAssets::get("index.html").is_some());
        assert!(DashboardAssets::get("pwa.html").is_some());
        assert!(DashboardAssets::get("assets/pwa.css").is_some());
        assert!(DashboardAssets::get("assets/pwa.js").is_some());
    }

    #[tokio::test]
    async fn dispatch_rpc_async_routes_direct_sends_through_group_commit() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("gc-daemon.db")).unwrap();
        let state = DaemonState::new(store).with_group_commit(64);
        let r = dispatch_rpc_async(
            &state,
            RpcRequest {
                visible_to: None,
                op: "send".into(),
                project: Some("/tmp/gc-d".into()),
                params: json!({"from": "cap", "to": "w1", "body": "via group commit"}),
            },
        )
        .await;
        assert!(r.ok);
        assert_eq!(r.result.unwrap()["message"]["body"], "via group commit");
    }

    #[tokio::test]
    async fn a_token_cannot_reach_what_belongs_to_another_agent_or_project() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("reach.db")).unwrap();
        let room = store.ensure_room("/work/a", None).unwrap();
        let other = store.ensure_room("/work/b", None).unwrap();
        let state = DaemonState::new(store.clone());
        let issue = |role: &str, agent: Option<&str>| {
            store
                .issue_remote_token(&room.id, role, None, agent, 1)
                .unwrap()
                .token
        };
        macro_rules! remote {
            ($token:expr, $op:expr, $params:expr) => {{
                let mut req = RpcRequest {
                    visible_to: None,
                    op: $op.into(),
                    project: None,
                    params: $params,
                };
                match authorize_remote(&state, $token, &mut req) {
                    Ok(token) => json!(dispatch_remote(&state, req, &token).await),
                    Err(_) => json!({ "ok": false }),
                }
            }};
        }
        macro_rules! local {
            ($op:expr, $params:expr) => {{
                let req = RpcRequest {
                    visible_to: None,
                    op: $op.into(),
                    project: Some("/work/a".into()),
                    params: $params,
                };
                let answer = json!(dispatch_rpc_async(&state, req).await);
                assert_eq!(answer["ok"], true, "{answer}");
                answer
            }};
        }

        // A name that only started a sandbox, was offered work or asked the person is a used name.
        local!(
            "sandbox_upsert",
            json!({ "id": "s1", "spawnedBy": "helper" })
        );
        local!(
            "handoff_request",
            json!({ "from": "cap", "to": "waiting", "resources": ["x"] })
        );
        for name in ["helper", "waiting"] {
            let fresh = issue("collaborator", None);
            let taken = remote!(&fresh, "register", json!({ "agentId": name }));
            assert_eq!(taken["ok"], false, "{name}");
        }

        // One sandbox id has one owner, also when two agents name it for the first time together.
        let (a, b) = (
            issue("collaborator", Some("cloud-a")),
            issue("collaborator", Some("cloud-b")),
        );
        let sandbox = |url: &str| json!({ "id": "s2", "endpointUrl": url });
        assert_eq!(
            remote!(&a, "sandbox_upsert", sandbox("https://a"))["ok"],
            true
        );
        assert_eq!(
            remote!(&b, "sandbox_upsert", sandbox("https://b"))["ok"],
            false
        );
        assert_eq!(
            remote!(&a, "sandbox_upsert", sandbox("https://a2"))["ok"],
            true
        );
        let taken = store.write_sandbox(
            "s2",
            &room.id,
            "cloud-b",
            "t",
            "i",
            "running",
            None,
            Some("https://b"),
            true,
        );
        assert!(taken.is_err(), "the write itself keeps the owner");

        // Another project's path stays unknown to a second machine of this project.
        for (alias, id, path) in [("a", &room.id, "/work/a"), ("b", &other.id, "/work/b")] {
            store
                .set_fleet_setting(
                    &format!("remote_room:{alias}"),
                    &json!({ "alias": alias, "path": path, "roomId": id }),
                )
                .unwrap();
        }
        let fleet = issue("fleet", None);
        let seen = remote!(&fleet, "fleet_settings_get", json!({}));
        assert!(seen["result"]["settings"]["remote_room:a"].is_object());
        assert!(!seen.to_string().contains("/work/b"), "{seen}");
        assert_eq!(
            local!("fleet_settings_get", json!({}))["result"]["settings"]["remote_room:b"]["path"],
            "/work/b"
        );

        // A direct message stored with an empty name is not addressed to a token without an agent.
        local!(
            "send",
            json!({ "from": "alice", "to": "", "body": "private words" })
        );
        local!(
            "send",
            json!({ "from": "alice", "to": "*", "body": "for everyone" })
        );
        let read = remote!(&issue("observer", None), "history", json!({})).to_string();
        assert!(read.contains("for everyone") && !read.contains("private words"));

        // Accepting work over the gateway moves the project claim and leaves the machine-wide one.
        for scope in ["project", "machine"] {
            local!(
                "claim",
                json!({ "agentId": "cap", "resource": "src", "scope": scope })
            );
        }
        let offer = local!(
            "handoff_request",
            json!({ "from": "cap", "to": "cloud-a", "resources": ["src"] })
        );
        let id = offer["result"]["id"].as_str().unwrap().to_string();
        let answer = json!({ "id": id, "accept": true });
        assert_eq!(remote!(&a, "handoff_respond", answer)["ok"], true);
        let owners: Vec<(String, String)> = store
            .list_claims(&room.id)
            .unwrap()
            .iter()
            .filter(|c| c.resource == "src")
            .map(|c| {
                (
                    json!(c.scope).as_str().unwrap().to_lowercase(),
                    c.agent_id.clone(),
                )
            })
            .collect();
        assert!(
            owners.contains(&("project".into(), "cloud-a".into())),
            "{owners:?}"
        );
        assert!(
            owners.contains(&("machine".into(), "cap".into())),
            "{owners:?}"
        );
    }

    #[tokio::test]
    async fn a_remote_websocket_passes_the_same_gate_as_http() {
        use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as Frame};

        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("ws-gate.db")).unwrap();
        let room = store.ensure_room("/tmp/ws-gate", None).unwrap();
        let token = store
            .issue_remote_token(&room.id, "collaborator", None, Some("cloud-1"), 1)
            .unwrap()
            .token;
        let state = DaemonState::new(store.clone());
        let gate = state.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, build_router(state)).await });

        let open = |project: &str| {
            let mut req = format!("ws://{addr}/remote/ws{project}")
                .into_client_request()
                .unwrap();
            req.headers_mut()
                .insert("Authorization", format!("Bearer {token}").parse().unwrap());
            tokio_tungstenite::connect_async(req)
        };
        assert!(open("?project=/tmp/elsewhere").await.is_err());

        let (mut ws, _) = open("").await.unwrap();
        // Answers and room events share the socket, so skip events until the answer arrives.
        macro_rules! ask {
            ($op:expr, $params:expr) => {{
                let body = json!({ "op": $op, "params": $params }).to_string();
                ws.send(Frame::Text(body)).await.unwrap();
                loop {
                    let frame = ws.next().await.unwrap().unwrap();
                    let v: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    if v.get("ok").is_some() {
                        break v;
                    }
                }
            }};
        }
        assert_eq!(ask!("export", json!({}))["ok"], false);
        assert_eq!(ask!("node_join", json!({}))["ok"], false);
        assert_eq!(
            ask!("send", json!({ "from": "captain", "body": "x" }))["ok"],
            false
        );
        let sent = ask!("send", json!({ "to": "cloud-2", "body": "hello" }));
        assert_eq!(sent["result"]["message"]["from_agent"], "cloud-1");

        assert_eq!(ask!("handoff_list", json!({}))["ok"], true);

        // A token holds four connections, and one that ends or never opens gives its place back.
        let taken: Vec<_> = (0..3)
            .map(|_| WsSlot::take(&gate, &token).unwrap())
            .collect();
        assert!(open("").await.is_err());
        drop(taken);
        assert!(open("").await.is_ok());

        // The gateway port serves pairing requests and calls with a token, and nothing that trusts this machine.
        let public = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let public_addr = public.local_addr().unwrap();
        let app = build_gateway_router(gate.clone());
        tokio::spawn(async move { axum::serve(public, app).await });
        let status = |method: reqwest::Method, path: &str| {
            reqwest::Client::new()
                .request(method, format!("http://{public_addr}{path}"))
                .json(&json!({ "op": "agents", "role": "fleet" }))
                .send()
        };
        for path in [
            "/rpc",
            "/api/v1/rpc",
            "/pair/x/approve",
            "/api/v1/control/pairings/x/approve",
        ] {
            let code = status(reqwest::Method::POST, path).await.unwrap().status();
            assert_eq!(code, 404, "{path} must stay on the local port");
        }
        for path in ["/", "/api/v1/overview", "/ws"] {
            let code = status(reqwest::Method::GET, path).await.unwrap().status();
            assert_eq!(code, 404, "{path} must stay on the local port");
        }
        let health = status(reqwest::Method::GET, "/health").await.unwrap();
        assert_eq!(health.json::<Value>().await.unwrap(), json!({ "ok": true }));
        let refused = status(reqwest::Method::POST, "/remote/rpc").await.unwrap();
        assert_eq!(refused.status(), 401);

        // Revoking the token ends the connection, not only the next call.
        let prefix = sha256_hex(token.as_bytes());
        assert_eq!(store.revoke_remote_token(&room.id, &prefix).unwrap(), 1);
        ws.send(Frame::Text(json!({ "op": "agents" }).to_string()))
            .await
            .unwrap();
        while let Some(Ok(frame)) = ws.next().await {
            if let Ok(text) = frame.to_text() {
                assert!(
                    !text.contains("\"ok\":true"),
                    "answered after revoke: {text}"
                );
            }
        }
    }
}
