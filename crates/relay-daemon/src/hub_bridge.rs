use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use relay_core::security::scrub_paths;
use relay_core::{AgentRole, ClaimScope};
use relay_store::RelayStore;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tracing::{info, warn};

#[derive(Debug)]
pub struct HubBridgeStatus {
    pub hub_url: String,
    pub machine_id: String,
    connected: AtomicBool,
    last_error: RwLock<Option<String>>,
}

impl HubBridgeStatus {
    pub fn new(hub_url: impl Into<String>, machine_id: impl Into<String>) -> Self {
        Self {
            hub_url: hub_url.into(),
            machine_id: machine_id.into(),
            connected: AtomicBool::new(false),
            last_error: RwLock::new(None),
        }
    }

    pub fn set_connected(&self, connected: bool) {
        self.connected.store(connected, Ordering::SeqCst);
        if connected {
            if let Ok(mut guard) = self.last_error.write() {
                *guard = None;
            }
        }
    }

    pub fn set_error(&self, err: impl Into<String>) {
        self.connected.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.last_error.write() {
            *guard = Some(err.into());
        }
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.read().ok().and_then(|g| g.clone())
    }
}

/// Converts a local project path into an opaque, DNS-safe room alias (`^[a-z0-9][a-z0-9-]{0,39}$`).
/// Never leaks parent directories (e.g. `/Users/...` or `/Volumes/...`).
pub fn slugify_room_alias(project_path: &str, room_id: &str) -> String {
    let base = Path::new(project_path)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && *s != "." && *s != "/")
        .unwrap_or("room");

    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in base.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 32 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-').to_string();
    if trimmed.is_empty() {
        let suffix: String = room_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(8)
            .collect::<String>()
            .to_ascii_lowercase();
        format!("room-{}", if suffix.is_empty() { "main" } else { &suffix })
    } else {
        trimmed
    }
}

#[derive(Debug, Clone)]
pub struct MappedRoom {
    pub alias: String,
    pub room_id: String,
    pub project_path: String,
    pub live_agents: i64,
    pub messages_count: i64,
}

/// Builds an opaque `alias -> MappedRoom` table for all local rooms, disambiguating collisions.
pub fn build_room_alias_map(store: &RelayStore) -> HashMap<String, MappedRoom> {
    let mut map: HashMap<String, MappedRoom> = HashMap::new();
    let rooms = store.list_rooms_summary().unwrap_or_default();
    for r in rooms {
        let room_id = r
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let project = r
            .get("project")
            .and_then(Value::as_str)
            .unwrap_or(".")
            .to_string();
        if room_id.is_empty() {
            continue;
        }
        let base_alias = slugify_room_alias(&project, &room_id);
        let alias = if !map.contains_key(&base_alias) {
            base_alias
        } else {
            let short: String = room_id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(6)
                .collect::<String>()
                .to_ascii_lowercase();
            format!("{}-{}", &base_alias[..base_alias.len().min(32)], short)
        };
        map.insert(
            alias.clone(),
            MappedRoom {
                alias,
                room_id,
                project_path: project,
                live_agents: r.get("liveAgents").and_then(Value::as_i64).unwrap_or(0),
                messages_count: r.get("messages").and_then(Value::as_i64).unwrap_or(0),
            },
        );
    }
    map
}

/// Converts `https://host` or `http://host` or bare `host` into a `wss://host/bridge/ws` URL.
pub fn hub_ws_url(hub_base: &str, machine_id: &str) -> String {
    let trimmed = hub_base.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        trimmed.to_string()
    } else {
        format!("wss://{trimmed}")
    };
    let base = ws_base.trim_end_matches("/bridge/ws");
    format!("{base}/bridge/ws?machine_id={machine_id}")
}

/// Converts a hub URL into an HTTPS base URL for `/bridge/pair` and `/bridge/grants`.
pub fn hub_http_base(hub_base: &str) -> String {
    let trimmed = hub_base.trim().trim_end_matches('/');
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        trimmed.to_string()
    } else if let Some(rest) = trimmed.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        format!("https://{trimmed}")
    }
}

/// Executes an external agent tool request locally against `RelayStore`, enforcing:
///   1. Immutable `ext:` sender identity + `trust_level: "untrusted_external"` (defense in depth)
///   2. Strict allowlist of room coordination tools (zero exec/file/git/config ops)
///   3. Outbound `scrub_paths()` on every returned value so local filesystem paths never leak.
pub fn handle_external_tool(
    store: &RelayStore,
    alias_map: &HashMap<String, MappedRoom>,
    req: &Value,
) -> Value {
    let tool = req.get("tool").and_then(Value::as_str).unwrap_or("");
    let room_alias = req.get("room_alias").and_then(Value::as_str).unwrap_or("");
    let args = req.get("args").cloned().unwrap_or_else(|| json!({}));
    let identity = req
        .get("external_identity")
        .cloned()
        .unwrap_or_else(|| json!({}));

    let Some(room) = alias_map.get(room_alias) else {
        return json!({
            "ok": false,
            "status": 404,
            "code": "ROOM_NOT_FOUND",
            "message": format!("Room alias '{room_alias}' not found on this machine")
        });
    };

    // Enforce immutable external agent identity (never trust caller-supplied `from`)
    let raw_agent_id = identity
        .get("agent_id")
        .and_then(Value::as_str)
        .unwrap_or("ext:unknown:00000000");
    let ext_agent_id = if raw_agent_id.starts_with("ext:") {
        raw_agent_id.to_string()
    } else {
        format!("ext:{raw_agent_id}")
    };
    let client_name = identity
        .get("client_name")
        .and_then(Value::as_str)
        .unwrap_or("external");
    let grant_id = identity
        .get("grant_id")
        .and_then(Value::as_str)
        .unwrap_or("unknown");

    let cloud_stamp = json!({
        "source": "external",
        "trust_level": "untrusted_external",
        "via": "hub-bridge",
        "client_name": client_name,
        "grant_id": grant_id
    });

    let mut response = match tool {
        "ping_daemon" => {
            json!({
                "ok": true,
                "result": {
                    "pong": true,
                    "room_alias": room.alias,
                    "timestamp": chrono::Utc::now().to_rfc3339()
                }
            })
        }
        "get_room_status" => match store.room_overview(&room.room_id) {
            Ok(mut overview) => {
                scrub_paths(&mut overview, &room.project_path);
                json!({
                    "ok": true,
                    "result": {
                        "room_alias": room.alias,
                        "online": true,
                        "overview": overview
                    }
                })
            }
            Err(e) => err_payload(500, e.code(), &e.to_string(), &room.project_path),
        },
        "list_participants" => match store.list_agents(&room.room_id) {
            Ok(agents) => {
                let list: Vec<Value> = agents
                    .into_iter()
                    .map(|a| {
                        json!({
                            "agent_id": a.agent_id,
                            "runner": a.runner,
                            "role": a.role.as_str(),
                            "state": a.state.as_str(),
                            "status": a.status,
                            "external": a.agent_id.starts_with("ext:"),
                            "updated_at": a.updated_at.to_rfc3339()
                        })
                    })
                    .collect();
                json!({ "ok": true, "result": { "room_alias": room.alias, "participants": list } })
            }
            Err(e) => err_payload(500, e.code(), &e.to_string(), &room.project_path),
        },
        "read_messages" => {
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50)
                .clamp(1, 200);
            let since_cursor = args.get("since_cursor").and_then(Value::as_i64);
            match store.message_history(&room.room_id, limit) {
                Ok(msgs) => {
                    let filtered: Vec<Value> = msgs
                        .into_iter()
                        .filter(|m| since_cursor.is_none_or(|c| m.cursor > c))
                        .map(|m| {
                            let is_ext = m.from_agent.starts_with("ext:")
                                || m.cloud_json
                                    .as_ref()
                                    .and_then(|c| c.get("source"))
                                    .and_then(Value::as_str)
                                    == Some("external");
                            json!({
                                "cursor": m.cursor,
                                "message_id": m.message_id,
                                "from": m.from_agent,
                                "to": m.to_target,
                                "summary": m.summary,
                                "body": m.body,
                                "reply_to": m.reply_to,
                                "source": if is_ext { "external" } else { "local" },
                                "created_at": m.created_at.to_rfc3339()
                            })
                        })
                        .collect();
                    json!({ "ok": true, "result": { "room_alias": room.alias, "messages": filtered } })
                }
                Err(e) => err_payload(500, e.code(), &e.to_string(), &room.project_path),
            }
        }
        "search_messages" => {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(25)
                .clamp(1, 100) as usize;
            if query.is_empty() {
                return json!({
                    "ok": false,
                    "status": 400,
                    "code": "INVALID_INPUT",
                    "message": "query is required"
                });
            }
            match store.message_history(&room.room_id, 500) {
                Ok(msgs) => {
                    let hits: Vec<Value> = msgs
                        .into_iter()
                        .filter(|m| {
                            m.body.to_lowercase().contains(&query)
                                || m.summary
                                    .as_deref()
                                    .unwrap_or("")
                                    .to_lowercase()
                                    .contains(&query)
                        })
                        .take(limit)
                        .map(|m| {
                            json!({
                                "cursor": m.cursor,
                                "message_id": m.message_id,
                                "from": m.from_agent,
                                "to": m.to_target,
                                "summary": m.summary,
                                "body": m.body,
                                "created_at": m.created_at.to_rfc3339()
                            })
                        })
                        .collect();
                    json!({ "ok": true, "result": { "room_alias": room.alias, "query": query, "matches": hits } })
                }
                Err(e) => err_payload(500, e.code(), &e.to_string(), &room.project_path),
            }
        }
        "send_message" | "reply_in_thread" => {
            let body = args
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if body.is_empty() {
                return json!({
                    "ok": false,
                    "status": 400,
                    "code": "INVALID_INPUT",
                    "message": "body is required"
                });
            }
            let to = args.get("to").and_then(Value::as_str).unwrap_or("*");
            let summary = args.get("summary").and_then(Value::as_str);
            let reply_to = if tool == "reply_in_thread" {
                args.get("message_id").and_then(Value::as_str)
            } else {
                None
            };
            let explicit_mid = if tool == "send_message" {
                args.get("message_id").and_then(Value::as_str)
            } else {
                None
            };

            // Auto-register external agent as an ephemeral participant so local agents can reply
            let _ = store.register_agent(
                &room.room_id,
                &ext_agent_id,
                Some("external-hub"),
                None,
                AgentRole::Worker,
                None,
                None,
                true,
                Some(client_name),
            );

            match store.send_message(
                &room.room_id,
                &ext_agent_id,
                to,
                body,
                summary,
                explicit_mid,
                reply_to,
                Some(&cloud_stamp),
            ) {
                Ok(msg) => json!({
                    "ok": true,
                    "result": {
                        "room_alias": room.alias,
                        "cursor": msg.cursor,
                        "message_id": msg.message_id,
                        "from": msg.from_agent,
                        "to": msg.to_target,
                        "reply_to": msg.reply_to,
                        "source": "external",
                        "trust_level": "untrusted_external",
                        "created_at": msg.created_at.to_rfc3339()
                    }
                }),
                Err(e) => err_payload(500, e.code(), &e.to_string(), &room.project_path),
            }
        }
        "list_tasks" => match store.list_work_items(&room.room_id) {
            Ok(items) => {
                let tasks: Vec<Value> = items
                    .into_iter()
                    .map(|w| {
                        json!({
                            "id": w.id,
                            "parent_id": w.parent_id,
                            "kind": w.kind,
                            "title": w.title,
                            "state": w.state,
                            "owner": w.owner,
                            "branch": w.branch
                        })
                    })
                    .collect();
                json!({ "ok": true, "result": { "room_alias": room.alias, "tasks": tasks } })
            }
            Err(e) => err_payload(500, e.code(), &e.to_string(), &room.project_path),
        },
        "claim_task" => {
            let task_id = args
                .get("task_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if task_id.is_empty() {
                return json!({
                    "ok": false,
                    "status": 400,
                    "code": "INVALID_INPUT",
                    "message": "task_id is required"
                });
            }
            let note = args.get("note").and_then(Value::as_str);
            let _ = store.register_agent(
                &room.room_id,
                &ext_agent_id,
                Some("external-hub"),
                None,
                AgentRole::Worker,
                None,
                None,
                true,
                Some(client_name),
            );
            match store.claim_resource(
                &room.room_id,
                ClaimScope::Project,
                &format!("task:{task_id}"),
                &ext_agent_id,
                note,
            ) {
                Ok(claim) => json!({
                    "ok": true,
                    "result": {
                        "room_alias": room.alias,
                        "task_id": task_id,
                        "claimed_by": claim.agent_id,
                        "note": claim.note,
                        "claimed_at": claim.claimed_at.to_rfc3339()
                    }
                }),
                Err(e) => err_payload(409, e.code(), &e.to_string(), &room.project_path),
            }
        }
        "release_or_complete_task" => {
            let task_id = args
                .get("task_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("release");
            if task_id.is_empty() {
                return json!({
                    "ok": false,
                    "status": 400,
                    "code": "INVALID_INPUT",
                    "message": "task_id is required"
                });
            }
            let released = store
                .release_resource(
                    &room.room_id,
                    ClaimScope::Project,
                    &format!("task:{task_id}"),
                    &ext_agent_id,
                    false,
                )
                .unwrap_or(false);
            let completed = if action == "complete" {
                store
                    .complete_work_item(&room.room_id, task_id)
                    .unwrap_or(false)
            } else {
                false
            };
            json!({
                "ok": true,
                "result": {
                    "room_alias": room.alias,
                    "task_id": task_id,
                    "action": action,
                    "released": released,
                    "completed": completed
                }
            })
        }
        "post_handoff" => {
            let to_agent = args
                .get("to_agent")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let summary = args
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if to_agent.is_empty() || summary.is_empty() {
                return json!({
                    "ok": false,
                    "status": 400,
                    "code": "INVALID_INPUT",
                    "message": "to_agent and summary are required"
                });
            }
            let resources: Vec<String> = args
                .get("resources")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();

            let _ = store.register_agent(
                &room.room_id,
                &ext_agent_id,
                Some("external-hub"),
                None,
                AgentRole::Worker,
                None,
                None,
                true,
                Some(client_name),
            );
            let handoff_res = store.request_handoff(
                &room.room_id,
                &ext_agent_id,
                to_agent,
                &resources,
                Some(summary),
            );
            // Also post a direct message so local agent sees the handoff in its inbox immediately
            let _ = store.send_message(
                &room.room_id,
                &ext_agent_id,
                to_agent,
                &format!("[External Handoff] {summary}"),
                Some("external-handoff"),
                None,
                None,
                Some(&cloud_stamp),
            );
            match handoff_res {
                Ok(h) => json!({
                    "ok": true,
                    "result": {
                        "room_alias": room.alias,
                        "handoff_id": h.id,
                        "from": ext_agent_id,
                        "to": to_agent,
                        "resources": resources,
                        "state": h.state,
                        "source": "external"
                    }
                }),
                Err(e) => err_payload(500, e.code(), &e.to_string(), &room.project_path),
            }
        }
        other => json!({
            "ok": false,
            "status": 403,
            "code": "TOOL_FORBIDDEN",
            "message": format!("External tool '{other}' is not permitted on this daemon")
        }),
    };

    scrub_paths(&mut response, &room.project_path);
    response
}

fn err_payload(status: u16, code: &str, msg: &str, project_path: &str) -> Value {
    let mut v = json!({
        "ok": false,
        "status": status,
        "code": code,
        "message": msg
    });
    scrub_paths(&mut v, project_path);
    v
}

/// Runs the persistent outbound WebSocket bridge connecting this local daemon to the public
/// Cloudflare HubDO (`wss://<hub>/bridge/ws`) with exponential backoff and hibernatable ping/pong.
pub async fn run_hub_bridge(
    hub_base: &str,
    machine_id: &str,
    daemon_token: &str,
    hostname: &str,
    platform: &str,
    store: RelayStore,
) -> anyhow::Result<()> {
    run_hub_bridge_with_status(
        hub_base,
        machine_id,
        daemon_token,
        hostname,
        platform,
        store,
        None,
        None,
    )
    .await
}

/// Runs the outbound Cloud Hub bridge while updating shared `HubBridgeStatus` and reloading
/// `token_path` on reconnect so newly saved tokens take effect automatically.
#[allow(clippy::too_many_arguments)]
pub async fn run_hub_bridge_with_status(
    hub_base: &str,
    machine_id: &str,
    daemon_token: &str,
    hostname: &str,
    platform: &str,
    store: RelayStore,
    token_path: Option<PathBuf>,
    status: Option<Arc<HubBridgeStatus>>,
) -> anyhow::Result<()> {
    let ws_url = hub_ws_url(hub_base, machine_id);
    let mut backoff_secs = 1u64;

    loop {
        let active_token = token_path
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() >= 16)
            .unwrap_or_else(|| daemon_token.to_string());

        let mut req = ws_url.clone().into_client_request()?;
        req.headers_mut()
            .insert("Authorization", format!("Bearer {active_token}").parse()?);
        req.headers_mut()
            .insert("X-Machine-Id", machine_id.parse()?);
        req.headers_mut().insert("X-Hostname", hostname.parse()?);
        req.headers_mut().insert("X-Platform", platform.parse()?);

        match tokio_tungstenite::connect_async(req).await {
            Ok((ws_stream, _)) => {
                backoff_secs = 1;
                if let Some(ref st) = status {
                    st.set_connected(true);
                }
                eprintln!("[hub-bridge] connected: machine={machine_id} url={ws_url}");
                info!("hub bridge connected: machine={machine_id} url={ws_url}");
                let (mut write, mut read) = ws_stream.split();

                let mut alias_map = build_room_alias_map(&store);
                let mut last_sync_frame = build_rooms_sync_frame(&alias_map);
                if write
                    .send(WsMsg::Text(last_sync_frame.clone()))
                    .await
                    .is_err()
                {
                    if let Some(ref st) = status {
                        st.set_error("failed to send initial rooms_sync frame");
                    }
                    continue;
                }

                let mut heartbeat = tokio::time::interval(Duration::from_secs(25));
                heartbeat.tick().await;
                let mut resync = tokio::time::interval(Duration::from_secs(30));
                resync.tick().await;

                loop {
                    tokio::select! {
                        maybe_msg = read.next() => {
                            match maybe_msg {
                                Some(Ok(WsMsg::Text(txt))) => {
                                    if txt == "pong" {
                                        continue;
                                    }
                                    if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                                        if val.get("type").and_then(Value::as_str) == Some("rpc_request") {
                                            let req_id = val.get("requestId").and_then(Value::as_str).unwrap_or("").to_string();
                                            let started = Instant::now();
                                            alias_map = build_room_alias_map(&store);
                                            let payload = handle_external_tool(&store, &alias_map, &val);
                                            let resp_frame = json!({
                                                "type": "rpc_response",
                                                "requestId": req_id,
                                                "latencyMs": started.elapsed().as_millis() as u64,
                                                "payload": payload
                                            });
                                            if write.send(WsMsg::Text(resp_frame.to_string())).await.is_err() {
                                                break;
                                            }
                                        }
                                    }
                                }
                                Some(Ok(WsMsg::Ping(p))) => {
                                    if write.send(WsMsg::Pong(p)).await.is_err() {
                                        break;
                                    }
                                }
                                Some(Ok(WsMsg::Close(frame))) => {
                                    eprintln!("[hub-bridge] closed by hub: {frame:?}");
                                    break;
                                }
                                Some(Ok(_)) => {}
                                Some(Err(e)) => {
                                    eprintln!("[hub-bridge] read error: {e}");
                                    break;
                                }
                                None => {
                                    eprintln!("[hub-bridge] stream ended; reconnecting");
                                    break;
                                }
                            }
                        }
                        _ = heartbeat.tick() => {
                            // Plain text "ping" triggers Cloudflare DO WebSocket Hibernation auto-response ("pong")
                            if write.send(WsMsg::Text("ping".into())).await.is_err() {
                                break;
                            }
                        }
                        _ = resync.tick() => {
                            alias_map = build_room_alias_map(&store);
                            let next_sync_frame = build_rooms_sync_frame(&alias_map);
                            if next_sync_frame != last_sync_frame {
                                if write.send(WsMsg::Text(next_sync_frame.clone())).await.is_err() {
                                    break;
                                }
                                last_sync_frame = next_sync_frame;
                            }
                        }
                    }
                }
                if let Some(ref st) = status {
                    st.set_connected(false);
                }
            }
            Err(e) => {
                let err_msg = match &e {
                    tokio_tungstenite::tungstenite::Error::Http(resp) => {
                        let body = resp
                            .body()
                            .as_ref()
                            .map(|b| String::from_utf8_lossy(b).trim().to_string())
                            .unwrap_or_default();
                        if body.is_empty() {
                            format!("HTTP {}", resp.status())
                        } else {
                            format!("HTTP {}: {body}", resp.status())
                        }
                    }
                    _ => e.to_string(),
                };
                if let Some(ref st) = status {
                    st.set_error(&err_msg);
                }
                let lower = err_msg.to_ascii_lowercase();
                let wait_secs = if lower.contains("exceeded allowed volume")
                    || lower.contains("free tier")
                    || lower.contains("quota")
                {
                    300
                } else {
                    backoff_secs
                };
                eprintln!("[hub-bridge] connect failed ({err_msg}); retrying in {wait_secs}s");
                warn!("hub bridge connect failed ({err_msg}); retrying in {wait_secs}s");
                tokio::time::sleep(Duration::from_secs(wait_secs)).await;
                backoff_secs = (backoff_secs * 2).min(30);
                continue;
            }
        }

        tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
        backoff_secs = (backoff_secs * 2).min(30);
    }
}

fn build_rooms_sync_frame(alias_map: &HashMap<String, MappedRoom>) -> String {
    let mut entries: Vec<&MappedRoom> = alias_map.values().collect();
    entries.sort_by(|a, b| a.alias.cmp(&b.alias));
    let rooms: Vec<Value> = entries
        .into_iter()
        .map(|r| {
            json!({
                "room_alias": r.alias,
                "display_name": r.alias,
                "live_agents": r.live_agents,
                "messages_count": r.messages_count
            })
        })
        .collect();
    json!({ "type": "rooms_sync", "rooms": rooms }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn slugify_never_leaks_parent_paths_and_external_tools_enforce_untrusted_identity() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("hub-test.db")).unwrap();
        let secret_path = "/Users/sergekadjo/private-workspace/my-app";
        let room = store.ensure_room(secret_path, None).unwrap();
        store
            .register_agent(
                &room.id,
                "local-claude",
                Some("claude"),
                None,
                AgentRole::Captain,
                None,
                None,
                false,
                Some("coding"),
            )
            .unwrap();

        let alias_map = build_room_alias_map(&store);
        assert!(alias_map.contains_key("my-app"));
        assert!(!alias_map.keys().any(|k| k.contains("sergekadjo")));

        // Send message with spoofed caller identity -> must be stamped ext:muse:abcd1234
        let send_resp = handle_external_tool(
            &store,
            &alias_map,
            &json!({
                "tool": "send_message",
                "room_alias": "my-app",
                "args": { "to": "local-claude", "body": "Hello from Meta Muse!" },
                "external_identity": {
                    "agent_id": "ext:muse:abcd1234",
                    "client_name": "muse",
                    "grant_id": "abcd1234-grant"
                }
            }),
        );
        assert_eq!(send_resp["ok"], true);
        assert_eq!(send_resp["result"]["from"], "ext:muse:abcd1234");
        assert_eq!(send_resp["result"]["source"], "external");
        assert_eq!(send_resp["result"]["trust_level"], "untrusted_external");
        assert!(!send_resp.to_string().contains("sergekadjo"));

        // Read messages back and verify no local filesystem path leaks
        let read_resp = handle_external_tool(
            &store,
            &alias_map,
            &json!({
                "tool": "read_messages",
                "room_alias": "my-app",
                "args": { "limit": 10 },
                "external_identity": { "agent_id": "ext:muse:abcd1234" }
            }),
        );
        assert_eq!(read_resp["ok"], true);
        assert_eq!(read_resp["result"]["messages"].as_array().unwrap().len(), 1);
        assert_eq!(read_resp["result"]["messages"][0]["source"], "external");
        assert!(!read_resp.to_string().contains("sergekadjo"));

        // Disallowed tool must be rejected with 403 TOOL_FORBIDDEN
        let bad_resp = handle_external_tool(
            &store,
            &alias_map,
            &json!({
                "tool": "sandbox_exec",
                "room_alias": "my-app",
                "args": { "command": "whoami" },
                "external_identity": { "agent_id": "ext:muse:abcd1234" }
            }),
        );
        assert_eq!(bad_resp["ok"], false);
        assert_eq!(bad_resp["status"], 403);
    }
}
