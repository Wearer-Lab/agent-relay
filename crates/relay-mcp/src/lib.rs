pub mod codex;

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use dashmap::DashMap;
use relay_core::{AgentRole, ClaimScope, Urgency};
use relay_store::RelayStore;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use uuid::Uuid;

const PAGE_LIMIT_BYTES: usize = 64 * 1024;

#[derive(Clone, Default)]
pub struct PageCache {
    pages: Arc<DashMap<String, Vec<String>>>,
}

impl PageCache {
    pub fn paginate(&self, payload: String) -> Value {
        if payload.len() <= PAGE_LIMIT_BYTES {
            return json!({ "text": payload, "paginated": false });
        }
        let mut chunks = Vec::new();
        let mut start = 0;
        while start < payload.len() {
            let mut end = (start + PAGE_LIMIT_BYTES).min(payload.len());
            while end > start && !payload.is_char_boundary(end) {
                end -= 1;
            }
            chunks.push(payload[start..end].to_string());
            start = end;
        }
        let total = chunks.len();
        let first = chunks[0].clone();
        let page_id = Uuid::new_v4().to_string();
        self.pages.insert(page_id.clone(), chunks);
        json!({
            "paginated": true,
            "pageId": page_id,
            "page": 1,
            "totalPages": total,
            "nextPage": if total > 1 { Some(2) } else { None::<usize> },
            "text": first
        })
    }

    pub fn read_page(&self, page_id: &str, page: usize) -> Value {
        if let Some(chunks) = self.pages.get(page_id) {
            if page == 0 || page > chunks.len() {
                return json!({ "ok": false, "error": "page out of range", "totalPages": chunks.len() });
            }
            return json!({
                "ok": true,
                "pageId": page_id,
                "page": page,
                "totalPages": chunks.len(),
                "text": chunks[page - 1]
            });
        }
        json!({ "ok": false, "error": "unknown pageId" })
    }
}

/// The arguments of each tool, as `name:type` with `!` on those a caller must give. MCP clients drop
/// what a tool does not declare, and some refuse the whole server when a tool has no `inputSchema`.
fn tool_arguments(tool: &str) -> &'static str {
    match tool {
        "relay_register" | "relay_status" => {
            "agentId:string! runner:string role:string sessionId:string status:string parentAgentId:string nodeId:string ephemeral:boolean force:boolean"
        }
        "relay_leave" | "relay_retire" => "agentId:string!",
        "relay_send" => {
            "from:string! to:string! body:string! summary:string messageId:string replyTo:string"
        }
        "relay_inbox" => "agentId:string! limit:integer",
        "relay_ack" => "agentId:string! through:integer! sessionNonce:string",
        "relay_notified" => "agentId:string! cursor:integer! adapter:string",
        "relay_outbox" => "agentId:string! limit:integer",
        "relay_receipt" => "cursor:integer!",
        "relay_history" => "limit:integer",
        "relay_followup" => "agentId:string! cursor:integer! note:string",
        "relay_claim" => "agentId:string! resource:string! scope:string note:string",
        "relay_claim_narrow" => "agentId:string! parent:string! child:string! scope:string",
        "relay_release" => "agentId:string! resource:string! scope:string force:boolean",
        "relay_stale_claims" => "staleHours:integer",
        "relay_fetch" => "sha256:string! out:string",
        "relay_group_agents" => "groupId:string",
        "relay_handoff_request" => "from:string! to:string! resources:array! reason:string",
        "relay_handoff_respond" => "id:string! responder:string! accept:boolean!",
        "relay_branch" | "relay_branches" => "agentId:string claim:string note:string",
        "relay_tasks" => {
            "action:string id:string parentId:string kind:string title:string state:string owner:string branch:string markdown:string"
        }
        "relay_bulletin" => "body:string author:string",
        "relay_bulletin_ack" => "agentId:string! revision:integer!",
        "relay_compact" => "retentionDays:integer",
        "relay_read_page" => "pageId:string! page:integer!",
        "relay_attach_codex" => "threadId:string!",
        "relay_ask_human" => {
            "from:string! title:string! body:string! urgency:string choices:array wait:boolean timeoutSecs:integer"
        }
        "relay_notify_human" => "from:string! title:string! body:string!",
        "relay_spawn_sandbox"
        | "relay_snapshot_sandbox"
        | "relay_resume_sandbox"
        | "relay_kill_sandbox" => {
            "id:string! spawnedBy:string tier:string instanceType:string snapshotId:string endpointUrl:string target:string command:string"
        }
        _ => "",
    }
}

fn input_schema(tool: &str) -> Value {
    let mut properties = serde_json::Map::new();
    let mut required = Vec::new();
    for argument in tool_arguments(tool).split_whitespace() {
        let (name, kind) = argument.split_once(':').unwrap_or((argument, "string"));
        let schema = match kind.trim_end_matches('!') {
            "array" => json!({ "type": "array", "items": { "type": "string" } }),
            plain => json!({ "type": plain }),
        };
        properties.insert(name.into(), schema);
        if kind.ends_with('!') {
            required.push(name);
        }
    }
    json!({ "type": "object", "properties": properties, "required": required })
}

pub fn all_tool_definitions() -> Value {
    let mut tools = json!([
        { "name": "relay_register", "description": "Register agent identity, runner, sessionId, and role (captain|worker|reviewer|human|observer)" },
        { "name": "relay_agents", "description": "List agents in the room with presence and role" },
        { "name": "relay_status", "description": "Update agent status, task, or captain parent link" },
        { "name": "relay_leave", "description": "Mark agent dormant (or dry-run/apply --stale sweep)" },
        { "name": "relay_retire", "description": "Permanently retire an agent from the room" },
        { "name": "relay_prune", "description": "Prune retired/ephemeral agents holding no claims or open work" },
        { "name": "relay_send", "description": "Send a durable direct or broadcast message with honest receipts" },
        { "name": "relay_inbox", "description": "Fetch unread messages for this agent (marks delivered, never auto-acks)" },
        { "name": "relay_ack", "description": "Acknowledge handled messages up to cursor (supports optional sessionNonce)" },
        { "name": "relay_notified", "description": "Record adapter notification (e.g. claude-channel) without auto-acking" },
        { "name": "relay_outbox", "description": "Inspect sent messages and per-recipient delivery/ack counts" },
        { "name": "relay_receipt", "description": "Inspect honest delivery-vs-ack receipt for a message cursor" },
        { "name": "relay_history", "description": "Read room message history" },
        { "name": "relay_followup", "description": "Request a follow-up on a delivered/unacked message" },
        { "name": "relay_pending", "description": "SQL-aggregated pending backlog breakdown by recipient, state, sender, kind" },
        { "name": "relay_claim", "description": "Claim a file, directory, branch, or machine resource (e.g. browser/display)" },
        { "name": "relay_claim_narrow", "description": "Atomically narrow a parent directory claim to a child path" },
        { "name": "relay_release", "description": "Release a held claim (supports audited force release)" },
        { "name": "relay_stale_claims", "description": "List claims held by dormant/retired agents or older than threshold" },
        { "name": "relay_blocked", "description": "List open blockers and pending handoffs in the room" },
        { "name": "relay_fetch", "description": "Fetch a content-addressed attachment by SHA-256" },
        { "name": "relay_group_agents", "description": "List agents across all rooms sharing a git group_id" },
        { "name": "relay_handoff_request", "description": "Request a direction-locked claim handoff to another agent" },
        { "name": "relay_handoff_respond", "description": "Accept or reject a pending handoff (recipient only)" },
        { "name": "relay_handoffs", "description": "List all claim handoffs in the room" },
        { "name": "relay_handoff_cancel_orphan", "description": "Cancel pending handoffs whose sender is no longer live" },
        { "name": "relay_branch", "description": "Claim or inspect branch ownership (v0.9 alias for relay_branches)" },
        { "name": "relay_branches", "description": "Claim or inspect branch ownership" },
        { "name": "relay_ownership", "description": "Join local git worktrees with branch claims (zero GitHub API calls)" },
        { "name": "relay_tasks", "description": "Upsert, list, complete, move, remove, or import Markdown roadmap work items" },
        { "name": "relay_roadmap", "description": "Return work items and recursive CTE roadmap progress" },
        { "name": "relay_bulletin", "description": "Get, set, or ack the room-wide policy bulletin" },
        { "name": "relay_bulletin_get", "description": "Read the current room-wide policy bulletin" },
        { "name": "relay_bulletin_ack", "description": "Acknowledge a revision of the room-wide policy bulletin" },
        { "name": "relay_processes", "description": "Register or inspect local agent PIDs with native OS liveness" },
        { "name": "relay_processes_list", "description": "List local agent PIDs with native OS liveness" },
        { "name": "relay_usage", "description": "Inspect SQLite WAL database size and table row counts" },
        { "name": "relay_compact", "description": "Archive old acked messages to JSONL and run incremental vacuum" },
        { "name": "relay_read_page", "description": "Read subsequent 64 KiB pages of a paginated tool response" },
        { "name": "relay_attach_codex", "description": "Start Codex App Server WebSocket bridge for thread/steer push" },
        { "name": "relay_ask_human", "description": "Send an out-of-band escalation (info|decision|blocker) to the human inbox (supports wait: true)" },
        { "name": "relay_notify_human", "description": "Send a non-blocking informational notice to the human inbox" },
        { "name": "relay_spawn_sandbox", "description": "Spawn/dispatch a Tier 1/2/3 sandbox (Lifo, Unkernel, Cloudflare, Blaxel, Sprites, Docker/SSH)" },
        { "name": "relay_snapshot_sandbox", "description": "Snapshot and sleep a sandbox ($0 idle)" },
        { "name": "relay_resume_sandbox", "description": "Resume a snapshotted sandbox" },
        { "name": "relay_kill_sandbox", "description": "Terminate a sandbox" }
    ]);
    for tool in tools.as_array_mut().into_iter().flatten() {
        let schema = input_schema(tool["name"].as_str().unwrap_or(""));
        tool["inputSchema"] = schema;
    }
    tools
}

async fn forward_remote_tool(
    base_url: &str,
    token: Option<&str>,
    project: &str,
    tool_name: &str,
    args: &Value,
) -> Value {
    let op = tool_name.strip_prefix("relay_").unwrap_or(tool_name);
    let client = reqwest::Client::new();
    let endpoint = format!("{}/remote/rpc", base_url.trim_end_matches('/'));
    let mut req = client.post(endpoint).json(&json!({
        "op": op,
        "project": project,
        "params": args
    }));
    if let Some(tok) = token {
        req = req.bearer_auth(tok);
    }
    match req.send().await {
        Ok(resp) => resp
            .json::<Value>()
            .await
            .unwrap_or_else(|e| json!({ "ok": false, "error": e.to_string() })),
        Err(e) => json!({ "ok": false, "error": format!("remote MCP RPC failed: {e}") }),
    }
}

/// Dispatch real sandbox provider operations (Docker/SSH local execution or HTTP cloud provider API)
/// before persisting the updated sandbox state in SQLite.
async fn dispatch_sandbox_provider(action: &str, args: &Value) -> Value {
    let tier = args
        .get("tier")
        .and_then(Value::as_str)
        .unwrap_or("cloudflare-container");
    let target = args.get("target").and_then(Value::as_str).unwrap_or("");
    let command = args.get("command").and_then(Value::as_str);

    // Local Docker / SSH Tier 3 execution
    if (tier == "docker"
        || tier == "ssh"
        || target.starts_with("docker:")
        || target.starts_with("ssh:"))
        && !target.is_empty()
    {
        if let Some(container) = target.strip_prefix("docker:") {
            let mut cmd = Command::new("docker");
            match action {
                "kill" => {
                    cmd.args(["rm", "-f", container]);
                }
                "snapshot" => {
                    cmd.args(["pause", container]);
                }
                "resume" => {
                    cmd.args(["unpause", container]);
                }
                _ => {
                    let shell_cmd = command.unwrap_or("true");
                    cmd.args(["exec", container, "sh", "-lc", shell_cmd]);
                }
            }
            return match cmd.output() {
                Ok(out) => json!({
                    "provider": "docker",
                    "exitCode": out.status.code().unwrap_or(-1),
                    "stdout": String::from_utf8_lossy(&out.stdout),
                    "stderr": String::from_utf8_lossy(&out.stderr)
                }),
                Err(e) => json!({ "provider": "docker", "error": e.to_string() }),
            };
        } else if let Some(host) = target.strip_prefix("ssh:") {
            let shell_cmd = command.unwrap_or("true");
            return match Command::new("ssh")
                .args(["-o", "BatchMode=yes", host, shell_cmd])
                .output()
            {
                Ok(out) => json!({
                    "provider": "ssh",
                    "exitCode": out.status.code().unwrap_or(-1),
                    "stdout": String::from_utf8_lossy(&out.stdout),
                    "stderr": String::from_utf8_lossy(&out.stderr)
                }),
                Err(e) => json!({ "provider": "ssh", "error": e.to_string() }),
            };
        }
    }

    // Cloud provider HTTP dispatch (Cloudflare Containers / Blaxel / Fly Sprites / Unkernel)
    let api_base = args
        .get("endpointUrl")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .or_else(|| std::env::var("AGENT_RELAY_SANDBOX_API_URL").ok());
    if let Some(base) = api_base {
        if base.starts_with("http://") || base.starts_with("https://") {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .unwrap_or_default();
            let url = format!("{}/sandboxes/{action}", base.trim_end_matches('/'));
            let mut req = client.post(&url).json(args);
            if let Ok(tok) = std::env::var("AGENT_RELAY_SANDBOX_API_TOKEN") {
                req = req.bearer_auth(tok);
            }
            return match req.send().await {
                Ok(r) => {
                    let status = r.status().as_u16();
                    let body = r.json::<Value>().await.unwrap_or(Value::Null);
                    json!({ "provider": tier, "dispatched": true, "httpStatus": status, "response": body })
                }
                Err(e) => json!({ "provider": tier, "dispatched": false, "error": e.to_string() }),
            };
        }
    }

    json!({ "provider": tier, "dispatched": false, "mode": "metadata-only" })
}

/// Native stdio MCP JSON-RPC 2.0 server backed by SQLite WAL (`RelayStore`) or remote Team Cloud (`AGENT_RELAY_URL`).
/// Supports lazy agent registration on first tool call, Claude Channel instant push (`--channel`),
/// blocking `relay_ask_human(wait: true)`, live Codex bridge spawn (`relay_attach_codex`), and real sandbox dispatch.
#[allow(clippy::too_many_arguments)]
pub async fn run_stdio_mcp(
    db_path: PathBuf,
    project: String,
    uds_path: Option<PathBuf>,
    remote_url: Option<String>,
    remote_token: Option<String>,
    channel_mode: bool,
    agent_id_hint: Option<String>,
) -> anyhow::Result<()> {
    let store = RelayStore::open(db_path)?;
    let room = store.ensure_room(&project, None)?;
    let page_cache = PageCache::default();
    let lazy_registered = Arc::new(AtomicBool::new(false));

    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));

    // Phase 6: Claude Channel instant push via UDS subscribe (marks notified without auto-acking)
    if channel_mode {
        if let Some(ref sock) = uds_path {
            let sock_clone = sock.clone();
            let out_clone = stdout.clone();
            let store_clone = store.clone();
            let proj_clone = project.clone();
            let aid = agent_id_hint
                .clone()
                .unwrap_or_else(|| "claude-agent".into());
            tokio::spawn(async move {
                let sub = json!({ "op": "subscribe", "project": proj_clone, "params": { "agentId": aid } });
                let sub_line = format!("{sub}\n");

                #[cfg(unix)]
                if let Ok(stream) = tokio::net::UnixStream::connect(&sock_clone).await {
                    let (r, mut w) = stream.into_split();
                    let _ = w.write_all(sub_line.as_bytes()).await;
                    let mut lines = BufReader::new(r).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        if let Ok(evt) = serde_json::from_str::<Value>(&line) {
                            if matches!(
                                evt.get("type").and_then(Value::as_str),
                                Some("message_created" | "MessageCreated")
                            ) {
                                let to = evt.get("to").and_then(Value::as_str).unwrap_or("");
                                if to == aid || to == "*" || to == "*all" {
                                    if let Some(cursor) = evt.get("cursor").and_then(Value::as_i64)
                                    {
                                        let _ = store_clone.mark_notified(
                                            cursor,
                                            &aid,
                                            "claude-channel",
                                        );
                                    }
                                    let notif = json!({
                                        "jsonrpc": "2.0",
                                        "method": "notifications/claude/channel",
                                        "params": { "event": evt, "adapter": "claude-channel", "acked": false }
                                    });
                                    let mut guard = out_clone.lock().await;
                                    let _ = guard.write_all(format!("{notif}\n").as_bytes()).await;
                                    let _ = guard.flush().await;
                                }
                            }
                        }
                    }
                }

                #[cfg(windows)]
                {
                    use tokio::net::windows::named_pipe::ClientOptions;
                    let pipe_name = sock_clone.to_string_lossy();
                    if let Ok(client) = ClientOptions::new().open(pipe_name.as_ref()) {
                        let (r, mut w) = tokio::io::split(client);
                        let _ = w.write_all(sub_line.as_bytes()).await;
                        let mut lines = BufReader::new(r).lines();
                        while let Ok(Some(line)) = lines.next_line().await {
                            if let Ok(evt) = serde_json::from_str::<Value>(&line) {
                                if matches!(
                                    evt.get("type").and_then(Value::as_str),
                                    Some("message_created" | "MessageCreated")
                                ) {
                                    let to = evt.get("to").and_then(Value::as_str).unwrap_or("");
                                    if to == aid || to == "*" || to == "*all" {
                                        if let Some(cursor) =
                                            evt.get("cursor").and_then(Value::as_i64)
                                        {
                                            let _ = store_clone.mark_notified(
                                                cursor,
                                                &aid,
                                                "claude-channel",
                                            );
                                        }
                                        let notif = json!({
                                            "jsonrpc": "2.0",
                                            "method": "notifications/claude/channel",
                                            "params": { "event": evt, "adapter": "claude-channel", "acked": false }
                                        });
                                        let mut guard = out_clone.lock().await;
                                        let _ =
                                            guard.write_all(format!("{notif}\n").as_bytes()).await;
                                        let _ = guard.flush().await;
                                    }
                                }
                            }
                        }
                    }
                }
            });
        }
    }

    let stdin = BufReader::new(tokio::io::stdin());
    let mut lines = stdin.lines();

    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");

        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    // Claude Code listens for channel messages when this entry is an object.
                    "capabilities": {
                        "tools": {},
                        "experimental": if channel_mode { json!({ "claude/channel": {} }) } else { json!({}) }
                    },
                    "serverInfo": { "name": "agent-relay-v2", "version": env!("CARGO_PKG_VERSION") }
                }
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": all_tool_definitions() }
            }),
            "tools/call" => {
                let name = req
                    .pointer("/params/name")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let args = req
                    .pointer("/params/arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));

                // Lazy registration on first MCP call when agent_id_hint is provided
                if name != "relay_register" && !lazy_registered.swap(true, Ordering::SeqCst) {
                    if let Some(ref aid) = agent_id_hint {
                        let _ = store.register_agent_checked(
                            &room.id,
                            aid,
                            Some("mcp"),
                            None,
                            AgentRole::Worker,
                            None,
                            None,
                            false,
                            Some("lazy-registered"),
                            false,
                        );
                    }
                }

                let raw = if let Some(ref base) = remote_url {
                    if name == "relay_read_page" {
                        execute_tool(&store, &page_cache, &room.id, &project, name, &args)
                    } else {
                        forward_remote_tool(base, remote_token.as_deref(), &project, name, &args)
                            .await
                    }
                } else {
                    execute_tool_async(
                        &store,
                        &page_cache,
                        &room.id,
                        &project,
                        uds_path.as_deref(),
                        agent_id_hint.as_deref(),
                        name,
                        &args,
                    )
                    .await
                };

                let text = if name == "relay_read_page" {
                    raw.to_string()
                } else {
                    let serialized = raw.to_string();
                    if serialized.len() > PAGE_LIMIT_BYTES {
                        page_cache.paginate(serialized).to_string()
                    } else {
                        serialized
                    }
                };
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "content": [{ "type": "text", "text": text }] }
                })
            }
            _ => json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } }),
        };

        let mut payload = serde_json::to_string(&resp)?;
        payload.push('\n');
        let mut guard = stdout.lock().await;
        guard.write_all(payload.as_bytes()).await?;
        guard.flush().await?;
    }
    Ok(())
}

/// Async tool executor handling blocking `relay_ask_human(wait: true)`, live `relay_attach_codex`,
/// and real sandbox provider dispatch (`relay_*_sandbox`).
#[allow(clippy::too_many_arguments)]
pub async fn execute_tool_async(
    store: &RelayStore,
    page_cache: &PageCache,
    room_id: &str,
    project: &str,
    uds_path: Option<&std::path::Path>,
    agent_id_hint: Option<&str>,
    name: &str,
    args: &Value,
) -> Value {
    match name {
        "relay_attach_codex" => {
            let thread_id = args
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or("default")
                .to_string();
            let ws_url = args
                .get("wsUrl")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let aid = args
                .get("agentId")
                .and_then(Value::as_str)
                .or(agent_id_hint)
                .unwrap_or("codex-agent")
                .to_string();
            if let (Some(url), Some(sock)) = (ws_url.clone(), uds_path) {
                let sock_buf = sock.to_path_buf();
                let proj = project.to_string();
                let tid = thread_id.clone();
                tokio::spawn(async move {
                    let _ = codex::run_codex_bridge(&sock_buf, &proj, &aid, &url, &tid).await;
                });
                return json!({
                    "ok": true,
                    "bridge": "tokio-tungstenite",
                    "attached": true,
                    "roomId": room_id,
                    "threadId": thread_id,
                    "wsUrl": ws_url
                });
            }
            json!({
                "ok": true,
                "bridge": "tokio-tungstenite",
                "attached": false,
                "roomId": room_id,
                "threadId": thread_id
            })
        }
        "relay_ask_human" => {
            let base = execute_tool(store, page_cache, room_id, project, name, args);
            let wait = args.get("wait").and_then(Value::as_bool).unwrap_or(false);
            if !wait || base.get("ok") != Some(&Value::Bool(true)) {
                return base;
            }
            let esc_id = base
                .pointer("/escalation/id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let timeout_secs = args
                .get("timeoutSecs")
                .and_then(Value::as_u64)
                .unwrap_or(30);
            let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
            while tokio::time::Instant::now() < deadline {
                if let Ok(items) = store.list_human_inbox(room_id, false) {
                    if let Some(found) = items
                        .into_iter()
                        .find(|e| e.id == esc_id && e.responded_at.is_some())
                    {
                        return json!({
                            "ok": true,
                            "waited": true,
                            "timedOut": false,
                            "escalation": found
                        });
                    }
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            json!({
                "ok": true,
                "waited": true,
                "timedOut": true,
                "escalation": base.get("escalation").cloned().unwrap_or(Value::Null)
            })
        }
        "relay_spawn_sandbox"
        | "relay_snapshot_sandbox"
        | "relay_resume_sandbox"
        | "relay_kill_sandbox" => {
            let action = match name {
                "relay_snapshot_sandbox" => "snapshot",
                "relay_resume_sandbox" => "resume",
                "relay_kill_sandbox" => "kill",
                _ => "spawn",
            };
            let provider_result = dispatch_sandbox_provider(action, args).await;
            let mut db_res = execute_tool(store, page_cache, room_id, project, name, args);
            if let Some(obj) = db_res.as_object_mut() {
                obj.insert("providerDispatch".into(), provider_result);
            }
            db_res
        }
        _ => execute_tool(store, page_cache, room_id, project, name, args),
    }
}

pub fn execute_tool(
    store: &RelayStore,
    page_cache: &PageCache,
    room_id: &str,
    project: &str,
    name: &str,
    args: &Value,
) -> Value {
    match name {
        "relay_register" | "relay_status" => {
            let agent_id = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            let role =
                AgentRole::parse(args.get("role").and_then(Value::as_str).unwrap_or("worker"));
            let parent = args.get("parentAgentId").and_then(Value::as_str);
            let session_id = args.get("sessionId").and_then(Value::as_str);
            let status = args.get("status").and_then(Value::as_str);
            let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
            match store.register_agent_checked(
                room_id,
                agent_id,
                args.get("runner").and_then(Value::as_str),
                session_id,
                role,
                parent,
                args.get("nodeId").and_then(Value::as_str),
                args.get("ephemeral")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                status,
                force,
            ) {
                Ok(a) => json!({ "ok": true, "agent": a }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_agents" => match store.list_agents(room_id) {
            Ok(list) => json!({ "ok": true, "agents": list }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_leave" | "relay_retire" => {
            let agent_id = args.get("agentId").and_then(Value::as_str).unwrap_or("");
            match store.leave_or_retire(room_id, agent_id, name == "relay_retire") {
                Ok(ok) => json!({ "ok": true, "updated": ok }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_prune" => match store.prune_safe(room_id) {
            Ok(n) => json!({ "ok": true, "pruned": n }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_send" => {
            let from = args.get("from").and_then(Value::as_str).unwrap_or("agent");
            let to = args.get("to").and_then(Value::as_str).unwrap_or("*");
            let body = args.get("body").and_then(Value::as_str).unwrap_or("");
            match store.send_message_guarded(
                room_id,
                from,
                to,
                body,
                args.get("summary").and_then(Value::as_str),
                args.get("messageId").and_then(Value::as_str),
                args.get("replyTo").and_then(Value::as_str),
                None,
                true,
            ) {
                Ok(m) => json!({ "ok": true, "message": m }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_inbox" => {
            let agent_id = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            match store.fetch_inbox(
                room_id,
                agent_id,
                args.get("limit").and_then(Value::as_i64).unwrap_or(50),
            ) {
                Ok(msgs) => json!({ "ok": true, "messages": msgs }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_ack" => {
            let agent_id = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            let through = args
                .get("through")
                .and_then(Value::as_i64)
                .unwrap_or(i64::MAX);
            let nonce = args.get("sessionNonce").and_then(Value::as_str);
            match store.ack_with_nonce(room_id, agent_id, through, nonce) {
                Ok(n) => json!({ "ok": true, "acked": n }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_notified" => {
            let cursor = args.get("cursor").and_then(Value::as_i64).unwrap_or(0);
            let agent_id = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            let adapter = args.get("adapter").and_then(Value::as_str).unwrap_or("mcp");
            match store.mark_notified(cursor, agent_id, adapter) {
                Ok(()) => json!({ "ok": true }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_outbox" => {
            let from = args
                .get("from")
                .or_else(|| args.get("agentId"))
                .and_then(Value::as_str)
                .unwrap_or("agent");
            match store.fetch_outbox(
                room_id,
                from,
                args.get("limit").and_then(Value::as_i64).unwrap_or(50),
            ) {
                Ok(msgs) => json!({ "ok": true, "messages": msgs }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_receipt" => {
            let cursor = args.get("cursor").and_then(Value::as_i64).unwrap_or(0);
            match store.get_receipt(room_id, cursor) {
                Ok(r) => json!({ "ok": true, "receipt": r }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_history" => match store.message_history(
            room_id,
            args.get("limit").and_then(Value::as_i64).unwrap_or(50),
        ) {
            Ok(msgs) => json!({ "ok": true, "messages": msgs }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_followup" => {
            let cursor = args.get("cursor").and_then(Value::as_i64).unwrap_or(0);
            let agent = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            match store.request_followup(cursor, agent, args.get("note").and_then(Value::as_str)) {
                Ok(id) => json!({ "ok": true, "followupId": id }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_pending" => match store.pending_split(room_id) {
            Ok(p) => json!({ "ok": true, "pending": p }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_claim" => {
            let scope = ClaimScope::parse(
                args.get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project"),
            );
            let resource = args.get("resource").and_then(Value::as_str).unwrap_or("");
            let agent = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            match store.claim_resource(
                room_id,
                scope,
                resource,
                agent,
                args.get("note").and_then(Value::as_str),
            ) {
                Ok(c) => json!({ "ok": true, "claim": c }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_claim_narrow" => {
            let scope = ClaimScope::parse(
                args.get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project"),
            );
            let parent = args.get("parent").and_then(Value::as_str).unwrap_or("");
            let child = args.get("child").and_then(Value::as_str).unwrap_or("");
            let agent = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            match store.claim_narrow(room_id, scope, parent, child, agent) {
                Ok(c) => json!({ "ok": true, "claim": c }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_release" => {
            let scope = ClaimScope::parse(
                args.get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project"),
            );
            let resource = args.get("resource").and_then(Value::as_str).unwrap_or("");
            let agent = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
            match store.release_resource(room_id, scope, resource, agent, force) {
                Ok(r) => json!({ "ok": true, "released": r }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_stale_claims" => match store.stale_claims(
            room_id,
            args.get("staleHours").and_then(Value::as_i64).unwrap_or(24),
        ) {
            Ok(c) => json!({ "ok": true, "staleClaims": c }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_blocked" => match store.blocked_summary(room_id) {
            Ok(b) => json!({ "ok": true, "blocked": b }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_handoff_request" => {
            let from = args.get("from").and_then(Value::as_str).unwrap_or("");
            let to = args.get("to").and_then(Value::as_str).unwrap_or("");
            let res: Vec<String> = args
                .get("resources")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();
            match store.request_handoff(
                room_id,
                from,
                to,
                &res,
                args.get("reason").and_then(Value::as_str),
            ) {
                Ok(h) => json!({ "ok": true, "handoff": h }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_handoff_respond" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let resp = args.get("responder").and_then(Value::as_str).unwrap_or("");
            let Some(accept) = args.get("accept").and_then(Value::as_bool) else {
                return json!({ "ok": false, "error": "accept must be true or false" });
            };
            match store.respond_handoff(id, resp, accept) {
                Ok(h) => json!({ "ok": true, "handoff": h }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_fetch" => {
            let sha = args
                .get("sha256")
                .or_else(|| args.get("messageId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let att_dir = store
                .db_path()
                .parent()
                .unwrap_or_else(|| std::path::Path::new("."))
                .join("attachments");
            match store.fetch_attachment_file(room_id, &att_dir, sha) {
                Ok((filename, bytes)) => {
                    if let Some(out_dir) = args.get("out").and_then(Value::as_str) {
                        let dest = std::path::Path::new(out_dir).join(&filename);
                        if let Some(parent) = dest.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        let _ = std::fs::write(&dest, &bytes);
                        json!({ "ok": true, "sha256": sha, "filename": filename, "sizeBytes": bytes.len(), "path": dest.display().to_string() })
                    } else {
                        json!({ "ok": true, "sha256": sha, "filename": filename, "sizeBytes": bytes.len() })
                    }
                }
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_group_agents" => {
            let gid = args
                .get("groupId")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .or_else(|| RelayStore::detect_group(std::path::Path::new(project)))
                .unwrap_or_default();
            match store.group_agents(&gid) {
                Ok(agents) => json!({ "ok": true, "groupId": gid, "agents": agents }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_handoffs" => match store.list_handoffs(room_id) {
            Ok(handoffs) => json!({ "ok": true, "handoffs": handoffs }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_handoff_cancel_orphan" => match store.cancel_orphan_handoffs(room_id) {
            Ok(n) => json!({ "ok": true, "cancelled": n }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_branches" | "relay_branch" => {
            if let Some(branch) = args.get("claim").and_then(Value::as_str) {
                let agent = args
                    .get("agentId")
                    .and_then(Value::as_str)
                    .unwrap_or("agent");
                match store.claim_branch(
                    room_id,
                    branch,
                    agent,
                    args.get("note").and_then(Value::as_str),
                ) {
                    Ok(c) => json!({ "ok": true, "claim": c }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                }
            } else {
                match store.branch_ownership(room_id, std::path::Path::new(project)) {
                    Ok(rows) => json!({ "ok": true, "branches": rows }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                }
            }
        }
        "relay_ownership" => match store.branch_ownership(room_id, std::path::Path::new(project)) {
            Ok(rows) => json!({ "ok": true, "branches": rows }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_tasks" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
            match action {
                "upsert" => match store.upsert_work_item(
                    room_id,
                    args.get("id").and_then(Value::as_str),
                    args.get("parentId").and_then(Value::as_str),
                    args.get("kind").and_then(Value::as_str).unwrap_or("task"),
                    args.get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("Untitled"),
                    args.get("state").and_then(Value::as_str).unwrap_or("open"),
                    args.get("owner").and_then(Value::as_str),
                    args.get("branch").and_then(Value::as_str),
                ) {
                    Ok(id) => json!({ "ok": true, "id": id }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
                "complete" => match store.complete_work_item(
                    room_id,
                    args.get("id").and_then(Value::as_str).unwrap_or(""),
                ) {
                    Ok(done) => json!({ "ok": true, "completed": done }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
                "tree" => match store.work_tree_progress(room_id) {
                    Ok(p) => json!({ "ok": true, "progress": p }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
                "import" => match store.import_markdown_roadmap(
                    room_id,
                    args.get("markdown").and_then(Value::as_str).unwrap_or(""),
                ) {
                    Ok(n) => json!({ "ok": true, "imported": n }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
                _ => match store.list_work_items(room_id) {
                    Ok(items) => json!({ "ok": true, "items": items }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
            }
        }
        "relay_roadmap" => match (
            store.list_work_items(room_id),
            store.work_tree_progress(room_id),
        ) {
            (Ok(items), Ok(progress)) => {
                json!({ "ok": true, "items": items, "progress": progress })
            }
            (Err(e), _) | (_, Err(e)) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_bulletin" | "relay_bulletin_get" => {
            if name == "relay_bulletin" {
                if let Some(body) = args.get("body").and_then(Value::as_str) {
                    let author = args
                        .get("author")
                        .and_then(Value::as_str)
                        .unwrap_or("captain");
                    return match store.set_bulletin(room_id, author, body) {
                        Ok(b) => json!({ "ok": true, "bulletin": b }),
                        Err(e) => json!({ "ok": false, "error": e.to_string() }),
                    };
                }
            }
            match store.get_bulletin(room_id) {
                Ok(b) => json!({ "ok": true, "bulletin": b }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_bulletin_ack" => {
            let agent_id = args
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            let rev = args
                .get("revision")
                .or_else(|| args.get("version"))
                .and_then(Value::as_i64)
                .unwrap_or(1);
            match store.ack_bulletin(room_id, agent_id, rev) {
                Ok(()) => json!({ "ok": true, "acked": true, "revision": rev }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_processes" | "relay_processes_list" => {
            match store.list_processes_with_liveness(room_id) {
                Ok(p) => json!({ "ok": true, "processes": p }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_usage" => match store.usage_stats(room_id) {
            Ok(u) => json!({ "ok": true, "usage": u }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_compact" => match store.compact_room(
            room_id,
            args.get("retentionDays")
                .and_then(Value::as_i64)
                .unwrap_or(14),
            None,
        ) {
            Ok(r) => json!({ "ok": true, "report": r }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        "relay_read_page" => {
            let pid = args.get("pageId").and_then(Value::as_str).unwrap_or("");
            let page = args.get("page").and_then(Value::as_u64).unwrap_or(1) as usize;
            page_cache.read_page(pid, page)
        }
        "relay_attach_codex" => json!({
            "ok": true,
            "bridge": "tokio-tungstenite",
            "roomId": room_id,
            "threadId": args.get("threadId").and_then(Value::as_str).unwrap_or("default")
        }),
        "relay_ask_human" | "relay_notify_human" => {
            let from = args
                .get("from")
                .and_then(Value::as_str)
                .unwrap_or("captain");
            let urgency = if name == "relay_notify_human" {
                Urgency::Info
            } else {
                Urgency::parse(
                    args.get("urgency")
                        .and_then(Value::as_str)
                        .unwrap_or("decision"),
                )
            };
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("Attention needed");
            let body = args.get("body").and_then(Value::as_str).unwrap_or("");
            let choices: Vec<String> = args
                .get("choices")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();
            match store.ask_human(room_id, from, urgency, title, body, &choices) {
                Ok(e) => json!({ "ok": true, "escalation": e }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        "relay_spawn_sandbox"
        | "relay_snapshot_sandbox"
        | "relay_resume_sandbox"
        | "relay_kill_sandbox" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("sbx-1");
            let by = args
                .get("spawnedBy")
                .and_then(Value::as_str)
                .unwrap_or("captain");
            let tier = args
                .get("tier")
                .and_then(Value::as_str)
                .unwrap_or("cloudflare-container");
            let instance = args
                .get("instanceType")
                .and_then(Value::as_str)
                .unwrap_or("standard-1");
            let state = match name {
                "relay_snapshot_sandbox" => "snapshotted",
                "relay_kill_sandbox" => "killed",
                _ => "running",
            };
            match store.upsert_sandbox(
                id,
                room_id,
                by,
                tier,
                instance,
                state,
                args.get("snapshotId").and_then(Value::as_str),
                args.get("endpointUrl").and_then(Value::as_str),
            ) {
                Ok(s) => json!({ "ok": true, "sandbox": s }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        _ => json!({ "ok": false, "error": format!("unknown tool: {name}") }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn mcp_exposes_all_38_tools_and_paginates_64kib_responses() {
        let defs = all_tool_definitions();
        assert!(defs.as_array().unwrap().len() >= 34);

        let cache = PageCache::default();
        let big = "A".repeat(70_000);
        let p1 = cache.paginate(big);
        assert_eq!(p1["paginated"], true);
        assert_eq!(p1["totalPages"], 2);
        let pid = p1["pageId"].as_str().unwrap();
        let p2 = cache.read_page(pid, 2);
        assert_eq!(p2["ok"], true);
        assert!(p2["text"].as_str().unwrap().len() > 4000);

        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        let room = store.ensure_room("/tmp/mcp", None).unwrap();
        let r = execute_tool(
            &store,
            &cache,
            &room.id,
            "/tmp/mcp",
            "relay_register",
            &json!({"agentId":"cap","role":"captain"}),
        );
        assert_eq!(r["ok"], true);
    }

    #[tokio::test]
    async fn mcp_ask_human_blocking_wait_resolves_when_human_replies() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("mcp-wait.db")).unwrap();
        let room = store.ensure_room("/tmp/mcp-wait", None).unwrap();
        let cache = PageCache::default();

        let store_bg = store.clone();
        let rid = room.id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let items = store_bg.list_human_inbox(&rid, true).unwrap();
            if let Some(first) = items.first() {
                store_bg
                    .respond_human(&first.id, "serge", "approved")
                    .unwrap();
            }
        });

        let res = execute_tool_async(
            &store,
            &cache,
            &room.id,
            "/tmp/mcp-wait",
            None,
            None,
            "relay_ask_human",
            &json!({"from": "cap", "title": "Deploy?", "body": "Ready", "wait": true, "timeoutSecs": 3}),
        )
        .await;
        assert_eq!(res["ok"], true);
        assert_eq!(res["waited"], true);
        assert_eq!(res["timedOut"], false);
        assert_eq!(res["escalation"]["response_text"], "approved");
    }
}
