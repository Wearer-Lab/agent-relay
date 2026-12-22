pub mod fleet;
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
use axum::response::{Html, IntoResponse};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use relay_core::security::{scrub_paths, validate_remote_op};
use relay_core::{sha256_hex, AgentRole, ClaimScope, RoomEvent, Urgency};
use relay_store::group_commit::GroupCommitWriter;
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

const PWA_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Relay v2 Command Center</title>
<link rel="manifest" href="/manifest.webmanifest">
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#0a0b0f;color:#e6e8ef;margin:0;padding:24px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
  .card{background:#131620;border:1px solid #23283b;border-radius:12px;padding:16px}
  h1{margin:0 0 12px;font-size:22px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  h2{margin:0 0 10px;font-size:15px;color:#9aa4bf}
  pre{font-size:12px;overflow:auto;max-height:220px;background:#0c0e14;padding:10px;border-radius:8px;white-space:pre-wrap}
  .badge{display:inline-block;padding:2px 8px;border-radius:999px;background:#1e293b;font-size:12px}
  .row{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
  input,select,button{background:#1b2030;color:#e6e8ef;border:1px solid #2e3650;border-radius:6px;padding:6px 10px;font-size:13px}
  button{cursor:pointer}
  label{font-size:12px;color:#9aa4bf;display:flex;align-items:center;gap:6px}
</style>
</head>
<body>
  <h1>Agent Relay v2 <span class="badge" id="status">connecting…</span>
    <label><input type="checkbox" id="filterChatter" checked> Hide sub-agent chatter</label>
  </h1>
  <div class="grid">
    <div class="card"><h2>Captains & Workers</h2><pre id="captains">[]</pre>
      <div class="row">
        <input id="nudgeTarget" placeholder="Agent ID (or *)" style="width:120px">
        <input id="nudgeMsg" placeholder="Nudge / pause / handoff instruction" style="flex:1">
        <button id="nudgeBtn">Nudge</button>
        <button id="pauseBtn">Pause</button>
      </div>
    </div>
    <div class="card"><h2>Human Inbox (Escalations)</h2><pre id="inbox">[]</pre>
      <div class="row">
        <input id="escId" placeholder="Escalation ID" style="width:120px">
        <input id="escResp" placeholder="Reply (or use voice)" style="flex:1">
        <button id="voiceBtn" title="OS/Browser Dictation">Mic</button>
        <button id="sendResp">Reply</button>
      </div>
    </div>
    <div class="card"><h2>Pairing Queue</h2><pre id="pairings">[]</pre>
      <div class="row">
        <input id="pairId" placeholder="Pairing ID" style="flex:1">
        <select id="pairRole"><option value="collaborator">collaborator</option><option value="readonly">readonly</option></select>
        <button id="approvePairBtn">Approve</button>
        <button id="denyPairBtn">Deny</button>
      </div>
    </div>
    <div class="card"><h2>Active Claims & Branch Diff</h2><pre id="claims">[]</pre>
      <div class="row">
        <input id="diffBranch" placeholder="Branch (e.g. HEAD)" value="HEAD" style="flex:1">
        <button id="diffBtn">Inspect Diff</button>
      </div>
      <pre id="branchDiff" style="display:none;margin-top:8px"></pre>
    </div>
    <div class="card"><h2>Cloud & Local Sandboxes</h2><pre id="sandboxes">[]</pre>
      <div class="row">
        <button id="pushBtn">Enable Web Push</button>
        <button id="lifoBtn">Launch Lifo Browser Preview</button>
      </div>
      <div id="lifoPanel" style="display:none;margin-top:10px;border:1px solid #2e3650;border-radius:8px;padding:8px;background:#0c0e14">
        <div style="font-size:12px;color:#9aa4bf;margin-bottom:6px">Lifo Tier 1 Browser Sandbox (@lifo-sh/ui preview — client-side only)</div>
        <iframe id="lifoFrame" title="Lifo Browser Sandbox" sandbox="allow-scripts" style="width:100%;height:180px;border:0;border-radius:6px;background:#090b10"></iframe>
      </div>
    </div>
    <div class="card"><h2>Live Event Stream (Local + Fleet)</h2><pre id="events"></pre></div>
  </div>
<script>
const rawEvents = [];
function renderEvents(){
  const hideChatter = document.getElementById('filterChatter').checked;
  const shown = rawEvents.filter(e => {
    if (!hideChatter) return true;
    try {
      const p = JSON.parse(e);
      if (p.type === 'message_created' && p.to !== 'human' && p.to !== 'captain' && p.from !== 'captain' && p.from !== 'human-control') return false;
    } catch {}
    return true;
  });
  document.getElementById('events').textContent = shown.slice(0, 80).join('\n');
}
document.getElementById('filterChatter').onchange = renderEvents;

async function refresh(){
  const [ov, caps, pairs] = await Promise.all([
    fetch('/api/v1/overview').then(r=>r.json()),
    fetch('/api/v1/captains').then(r=>r.json()),
    fetch('/api/v1/pairings').then(r=>r.json())
  ]);
  document.getElementById('captains').textContent = JSON.stringify(caps.captains||ov.agents||[], null, 2);
  document.getElementById('inbox').textContent = JSON.stringify(ov.openEscalations||[], null, 2);
  document.getElementById('pairings').textContent = JSON.stringify(pairs.pairings||[], null, 2);
  document.getElementById('claims').textContent = JSON.stringify(ov.claims||[], null, 2);
  document.getElementById('sandboxes').textContent = JSON.stringify(ov.sandboxes||[], null, 2);
}
refresh();
const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const ws = new WebSocket(`${proto}//${location.host}/api/v1/ws`);
ws.onopen = () => document.getElementById('status').textContent = 'live (ws)';
ws.onmessage = (e) => {
  rawEvents.unshift(e.data);
  if (rawEvents.length > 200) rawEvents.pop();
  renderEvents();
  refresh();
};
document.getElementById('sendResp').onclick = async () => {
  const id = document.getElementById('escId').value.trim();
  const response = document.getElementById('escResp').value.trim();
  if (!id || !response) return;
  await fetch('/api/v1/control/respond-human', {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({ id, response, respondedBy: 'human-pwa' })
  });
  refresh();
};
document.getElementById('nudgeBtn').onclick = async () => {
  const to = document.getElementById('nudgeTarget').value.trim() || '*';
  const body = document.getElementById('nudgeMsg').value.trim() || 'Human nudge from Command Center';
  await fetch('/api/v1/control/nudge', {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({ to, body })
  });
  refresh();
};
document.getElementById('pauseBtn').onclick = async () => {
  const to = document.getElementById('nudgeTarget').value.trim() || '*';
  await fetch('/api/v1/control/nudge', {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({ to, body: '[PAUSE] Hold further edits until human review.' })
  });
  refresh();
};
document.getElementById('approvePairBtn').onclick = async () => {
  const id = document.getElementById('pairId').value.trim();
  const role = document.getElementById('pairRole').value;
  if (!id) return;
  await fetch(`/api/v1/control/pairings/${encodeURIComponent(id)}/approve`, {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({ role })
  });
  refresh();
};
document.getElementById('denyPairBtn').onclick = async () => {
  const id = document.getElementById('pairId').value.trim();
  if (!id) return;
  await fetch(`/api/v1/control/pairings/${encodeURIComponent(id)}/deny`, { method: 'POST' });
  refresh();
};
document.getElementById('diffBtn').onclick = async () => {
  const branch = document.getElementById('diffBranch').value.trim() || 'HEAD';
  const res = await fetch(`/api/v1/control/branch-diff?branch=${encodeURIComponent(branch)}`).then(r=>r.json());
  const box = document.getElementById('branchDiff');
  box.style.display = 'block';
  box.textContent = (res.result && res.result.diff) ? res.result.diff : JSON.stringify(res, null, 2);
};
document.getElementById('voiceBtn').onclick = () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return alert('Browser SpeechRecognition not available; use OS dictation.');
  const rec = new SR();
  rec.onresult = (e) => { document.getElementById('escResp').value = e.results[0][0].transcript; };
  rec.start();
};
document.getElementById('pushBtn').onclick = async () => {
  const keyRes = await fetch('/api/v1/vapid-public-key').then(r=>r.json());
  await fetch('/api/v1/push/subscribe', {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({ endpoint: location.origin + '/sw-push-local', p256dh: keyRes.publicKey || 'local', auth: 'pwa' })
  });
  document.getElementById('pushBtn').textContent = 'Web Push Subscribed';
};
document.getElementById('lifoBtn').onclick = () => {
  const panel = document.getElementById('lifoPanel');
  panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
  const frame = document.getElementById('lifoFrame');
  if (!frame.srcdoc) frame.srcdoc = '<!doctype html><body style="margin:0;padding:10px;background:#090b10;color:#8be9fd;font:12px monospace">$ lifo --tier browser-preview<br/>Mounted virtual FS /workspace (read-only preview)<br/>Ready for client-side scratchpad execution.</body>';
};
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(()=>{});
</script>
</body></html>"#;

const PWA_MANIFEST: &str = r##"{"name":"Agent Relay v2","short_name":"Relay","start_url":"/pwa","display":"standalone","background_color":"#0a0b0f","theme_color":"#0a0b0f"}"##;
const PWA_SW: &str = r#"self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('push',e=>{const d=e.data?e.data.json():{title:'Agent Relay',body:'Attention needed'};e.waitUntil(self.registration.showNotification(d.title,{body:d.body}));});"#;

struct TokenBucket {
    tokens: f64,
    last_refill: Instant,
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
            match state.store.message_history(&room.id, limit) {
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
            let accept = req
                .params
                .get("accept")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match state.store.respond_handoff(id, responder, accept) {
                Ok(h) => ok_resp(json!(h)),
                Err(e) => err_resp(e.code(), &e.to_string()),
            }
        }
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
        "fleet_settings_get" => match state.store.get_fleet_settings() {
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
            match state.store.upsert_sandbox(
                id,
                &room.id,
                by,
                tier,
                instance_type,
                sbx_state,
                snapshot_id,
                endpoint_url,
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

async fn health() -> impl IntoResponse {
    Json(json!({ "ok": true, "engine": "agent-relay-v2-rust", "storage": "sqlite-wal" }))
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

async fn pwa_html() -> impl IntoResponse {
    Html(PWA_HTML)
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
            "prs": prs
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

/// Threat-model-enforced remote gateway endpoint (`/remote/rpc`):
/// CF Access check, constant-time token verification, token-bucket rate limit (429 + Retry-After),
/// ALLOWED_REMOTE_OPS, single-agent identity binding, `cloud` marker stamping, and path scrubbing.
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

    let bearer = headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");

    let verified = match state.store.verify_remote_token(bearer) {
        Ok(Some(v)) => v,
        _ => {
            return (
                StatusCode::UNAUTHORIZED,
                HeaderMap::new(),
                Json(err_resp("UNAUTHORIZED", "invalid or revoked remote token")),
            )
        }
    };

    if let Some(retry_after) =
        state.check_rate_limit(&format!("tok:{}", sha256_hex(bearer.as_bytes())), 60.0, 2.0)
    {
        let mut h = HeaderMap::new();
        h.insert(
            header::RETRY_AFTER,
            retry_after.to_string().parse().unwrap(),
        );
        return (
            StatusCode::TOO_MANY_REQUESTS,
            h,
            Json(err_resp("RATE_LIMITED", "per-token rate limit exceeded")),
        );
    }

    if let Err(e) = validate_remote_op(&req.op, &req.params) {
        return (
            StatusCode::FORBIDDEN,
            HeaderMap::new(),
            Json(err_resp(e.code(), &e.to_string())),
        );
    }

    // Single-agent identity binding on first register
    if req.op == "register" {
        let aid = req
            .params
            .get("agentId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !aid.is_empty() {
            if let Err(e) = state.store.bind_token_agent(bearer, aid) {
                return (
                    StatusCode::FORBIDDEN,
                    HeaderMap::new(),
                    Json(err_resp(e.code(), &e.to_string())),
                );
            }
        }
    }

    state.record_token_used(bearer);

    if let Some(obj) = req.params.as_object_mut() {
        obj.insert(
            "cloud".into(),
            json!({ "via": "remote-gateway", "role": verified.role }),
        );
    }

    let project = req.project.clone().unwrap_or_else(|| ".".into());
    let mut resp = dispatch_rpc_async(&state, req).await;
    if let Some(ref mut result) = resp.result {
        scrub_paths(result, &project);
    }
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
    let bearer = headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_string();
    if state
        .store
        .verify_remote_token(&bearer)
        .ok()
        .flatten()
        .is_none()
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let hash = sha256_hex(bearer.as_bytes());
    let mut count = state.active_ws_per_token.entry(hash.clone()).or_insert(0);
    if *count >= 4 {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    *count += 1;
    drop(count);
    let project = q.project.unwrap_or_else(|| ".".into());
    ws.on_upgrade(move |socket| handle_ws(socket, state, project, Some(hash)))
}

async fn handle_ws(
    socket: WebSocket,
    state: DaemonState,
    project: String,
    token_hash: Option<String>,
) {
    let (mut sender, mut receiver) = socket.split();
    let room = match state.resolve_room(&project) {
        Ok(r) => r,
        Err(_) => return,
    };
    let mut rx = state.room_bus(&room.id).subscribe();
    let mut fleet_rx = state.fleet_bus.subscribe();
    let (resp_tx, mut resp_rx) = tokio::sync::mpsc::channel::<String>(64);

    let send_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                Ok(evt) = rx.recv() => {
                    if let Ok(text) = serde_json::to_string(&evt) {
                        if sender.send(WsMessage::Text(text)).await.is_err() { break; }
                    }
                }
                Ok(fleet_evt) = fleet_rx.recv() => {
                    if let Ok(text) = serde_json::to_string(&fleet_evt) {
                        if sender.send(WsMessage::Text(text)).await.is_err() { break; }
                    }
                }
                Some(direct) = resp_rx.recv() => {
                    if sender.send(WsMessage::Text(direct)).await.is_err() { break; }
                }
                else => break,
            }
        }
    });

    while let Some(Ok(msg)) = receiver.next().await {
        if let WsMessage::Text(txt) = msg {
            if let Ok(req) = serde_json::from_str::<RpcRequest>(&txt) {
                let resp = dispatch_rpc_async(&state, req).await;
                if let Ok(out) = serde_json::to_string(&resp) {
                    let _ = resp_tx.send(out).await;
                }
            }
        }
    }
    send_task.abort();
    if let Some(h) = token_hash {
        if let Some(mut c) = state.active_ws_per_token.get_mut(&h) {
            *c = c.saturating_sub(1);
        }
    }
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

#[cfg(windows)]
pub async fn serve_named_pipe(pipe_path: PathBuf, state: DaemonState) -> anyhow::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_name = pipe_path.to_string_lossy().to_string();
    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&pipe_name)?;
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
    let listener = tokio::net::TcpListener::bind(http_addr).await.map_err(|e| {
        let scheme = "http";
        let origin = format!("{scheme}://{http_addr}");
        if e.kind() == std::io::ErrorKind::AddrInUse {
            anyhow::anyhow!(
                "address {origin}/ is already in use (dashboard: {origin}/, PWA: {origin}/pwa — or pass --http 127.0.0.1:<port>)"
            )
        } else {
            anyhow::anyhow!("failed to bind {origin}/: {e}")
        }
    })?;

    let store = RelayStore::open(db_path)?;
    let state = DaemonState::new(store)
        .with_group_commit(128)
        .with_control_mode(control_mode);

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
            if let Err(e) = serve_named_pipe(uds_path, pipe_state).await {
                warn!("Named Pipe server exited: {e}");
            }
        });
    }

    let app = build_router(state);
    let scheme = "http";
    eprintln!("Agent Relay listening on {scheme}://{http_addr}/ (PWA: {scheme}://{http_addr}/pwa, control={control_mode})");
    info!("HTTP/WS daemon listening on {scheme}://{http_addr} (control_mode={control_mode})");
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn dispatcher_handles_full_agent_and_sandbox_workflow() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        let state = DaemonState::new(store);

        let r1 = dispatch_rpc(
            &state,
            RpcRequest {
                op: "register".into(),
                project: Some("/tmp/p".into()),
                params: json!({"agentId": "captain", "role": "captain"}),
            },
        );
        assert!(r1.ok);

        let r2 = dispatch_rpc(
            &state,
            RpcRequest {
                op: "sandbox_upsert".into(),
                project: Some("/tmp/p".into()),
                params: json!({"id": "sbx-1", "spawnedBy": "captain", "tier": "cloudflare-container", "instanceType": "standard-2", "state": "running"}),
            },
        );
        assert!(r2.ok);

        let r3 = dispatch_rpc(
            &state,
            RpcRequest {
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
                op: "auditAttachments".into(),
                project: Some("/tmp/p".into()),
                params: json!({}),
            },
        );
        assert!(audit.ok);
        assert_eq!(audit.result.unwrap()["verified"], 1);

        // Verify embedded dashboard index.html is compiled into binary
        assert!(DashboardAssets::get("index.html").is_some());
    }

    #[tokio::test]
    async fn dispatch_rpc_async_routes_direct_sends_through_group_commit() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("gc-daemon.db")).unwrap();
        let state = DaemonState::new(store).with_group_commit(64);
        let r = dispatch_rpc_async(
            &state,
            RpcRequest {
                op: "send".into(),
                project: Some("/tmp/gc-d".into()),
                params: json!({"from": "cap", "to": "w1", "body": "via group commit"}),
            },
        )
        .await;
        assert!(r.ok);
        assert_eq!(r.result.unwrap()["message"]["body"], "via group commit");
    }
}
