use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

use chrono::{Duration, Utc};
use relay_core::{sha256_hex, AgentRole, ClaimScope, Message, RelayError, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sysinfo::{Pid, System};
use uuid::Uuid;

use crate::RelayStore;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxEntry {
    pub cursor: i64,
    pub message_id: String,
    pub to_target: String,
    pub summary: Option<String>,
    pub body: String,
    pub created_at: String,
    pub delivered_count: i64,
    pub acked_count: i64,
    pub total_recipients: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StaleClaimInfo {
    pub id: String,
    pub scope: String,
    pub resource: String,
    pub agent_id: String,
    pub agent_state: String,
    pub claimed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessStatus {
    pub pid: i64,
    pub agent_id: String,
    pub command: Option<String>,
    pub started_at: String,
    pub alive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingSummary {
    pub id: String,
    pub room_id: String,
    pub agent_hint: Option<String>,
    pub state: String,
    pub created_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SectionCounts {
    pub imported: usize,
    pub skipped: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationReport {
    pub rooms: usize,
    pub agents: usize,
    pub messages: usize,
    pub claims: usize,
    pub machine_claims: usize,
    pub branch_claims: usize,
    pub handoffs: usize,
    pub work_items: usize,
    pub bulletins: usize,
    pub bulletin_acks: usize,
    pub remote_tokens: usize,
    pub sections: HashMap<String, SectionCounts>,
    pub grace_until: Option<String>,
    pub backup_path: Option<String>,
}

fn resolve_v1_state_path(from: &Path) -> Result<std::path::PathBuf> {
    if from.is_dir() {
        let candidate = from.join("state.json");
        if candidate.exists() {
            Ok(candidate)
        } else {
            Err(RelayError::NotFound(format!(
                "no state.json found inside directory '{}'",
                from.display()
            )))
        }
    } else if from.exists() {
        Ok(from.to_path_buf())
    } else {
        Err(RelayError::NotFound(format!(
            "v1 ledger path '{}' does not exist",
            from.display()
        )))
    }
}

impl RelayStore {
    /// Session-takeover-protected registration: rejects hijacking a live agent with a different session_id unless `force = true`.
    #[allow(clippy::too_many_arguments)]
    pub fn register_agent_checked(
        &self,
        room_id: &str,
        agent_id: &str,
        runner: Option<&str>,
        session_id: Option<&str>,
        role: AgentRole,
        parent_agent_id: Option<&str>,
        node_id: Option<&str>,
        ephemeral: bool,
        status: Option<&str>,
        force: bool,
    ) -> Result<relay_core::Agent> {
        if !force {
            if let Some(incoming_sid) = session_id {
                let conn = self.reader();
                let existing: Option<(String, Option<String>)> = conn
                    .query_row(
                        "SELECT state, session_id FROM agents WHERE room_id = ?1 AND agent_id = ?2",
                        params![room_id, agent_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .map_err(|e| RelayError::Storage(e.to_string()))?;
                if let Some((state, Some(existing_sid))) = existing {
                    if state == "live" && existing_sid != incoming_sid {
                        return Err(RelayError::InvalidInput(format!(
                            "SESSION_CONFLICT: agent '{agent_id}' is bound to another active session"
                        )));
                    }
                }
            }
        }
        self.register_agent(
            room_id,
            agent_id,
            runner,
            session_id,
            role,
            parent_agent_id,
            node_id,
            ephemeral,
            status,
        )
    }

    /// Guarded send enforcing `*all` 5/hr rate limit per sender and `*` live-agent probe guard.
    #[allow(clippy::too_many_arguments)]
    pub fn send_message_guarded(
        &self,
        room_id: &str,
        from_agent: &str,
        to_target: &str,
        body: &str,
        summary: Option<&str>,
        message_id: Option<&str>,
        reply_to: Option<&str>,
        cloud_json: Option<&Value>,
        allow_empty_broadcast: bool,
    ) -> Result<Message> {
        if to_target == "*all" {
            let cutoff = (Utc::now() - Duration::hours(1)).to_rfc3339();
            let conn = self.reader();
            let recent: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages
                     WHERE room_id = ?1 AND from_agent = ?2 AND to_target = '*all' AND created_at >= ?3",
                    params![room_id, from_agent, cutoff],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if recent >= 5 {
                return Err(RelayError::RateLimited(
                    "*all broadcast limit exceeded (max 5 per hour per sender)".into(),
                ));
            }
        } else if to_target == "*" && !allow_empty_broadcast {
            let conn = self.reader();
            let live_others: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM agents WHERE room_id = ?1 AND state = 'live' AND agent_id != ?2",
                    params![room_id, from_agent],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if live_others == 0 {
                return Err(RelayError::InvalidInput(
                    "NO_LIVE_RECIPIENTS: broadcast '*' has no other live agents in room".into(),
                ));
            }
        }
        self.send_message(
            room_id, from_agent, to_target, body, summary, message_id, reply_to, cloud_json,
        )
    }

    /// Outbox view: messages sent by `from_agent` with per-message delivery/ack counts.
    pub fn fetch_outbox(
        &self,
        room_id: &str,
        from_agent: &str,
        limit: i64,
    ) -> Result<Vec<OutboxEntry>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT m.cursor, m.message_id, m.to_target, m.summary, m.body, m.created_at,
                        COUNT(d.agent_id) AS total_r,
                        SUM(CASE WHEN d.delivered_at IS NOT NULL THEN 1 ELSE 0 END) AS deliv_r,
                        SUM(CASE WHEN d.acked_at IS NOT NULL THEN 1 ELSE 0 END) AS acked_r
                 FROM messages m
                 LEFT JOIN deliveries d ON d.cursor = m.cursor
                 WHERE m.room_id = ?1 AND m.from_agent = ?2
                 GROUP BY m.cursor
                 ORDER BY m.cursor DESC
                 LIMIT ?3",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id, from_agent, limit], |r| {
                Ok(OutboxEntry {
                    cursor: r.get(0)?,
                    message_id: r.get(1)?,
                    to_target: r.get(2)?,
                    summary: r.get(3)?,
                    body: r.get(4)?,
                    created_at: r.get(5)?,
                    total_recipients: r.get(6)?,
                    delivered_count: r.get::<_, Option<i64>>(7)?.unwrap_or(0),
                    acked_count: r.get::<_, Option<i64>>(8)?.unwrap_or(0),
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    /// Returns claims held by dormant, retired, or missing agents, or older than `stale_hours`.
    pub fn stale_claims(&self, room_id: &str, stale_hours: i64) -> Result<Vec<StaleClaimInfo>> {
        let cutoff = (Utc::now() - Duration::hours(stale_hours)).to_rfc3339();
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT c.id, c.scope, c.resource, c.agent_id, COALESCE(a.state, 'missing'), c.claimed_at
                 FROM claims c
                 LEFT JOIN agents a ON a.room_id = c.room_id AND a.agent_id = c.agent_id
                 WHERE c.room_id = ?1
                   AND (a.state IS NULL OR a.state != 'live' OR c.claimed_at < ?2)
                 ORDER BY c.claimed_at ASC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id, cutoff], |r| {
                Ok(StaleClaimInfo {
                    id: r.get(0)?,
                    scope: r.get(1)?,
                    resource: r.get(2)?,
                    agent_id: r.get(3)?,
                    agent_state: r.get(4)?,
                    claimed_at: r.get(5)?,
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    /// Returns agents with open human blockers or pending handoffs.
    pub fn blocked_summary(&self, room_id: &str) -> Result<Value> {
        let escalations = self.list_human_inbox(room_id, true)?;
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT id, from_agent, to_agent, resources_json, reason, requested_at
                 FROM handoffs WHERE room_id = ?1 AND state = 'pending' ORDER BY requested_at ASC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let handoffs: Vec<Value> = stmt
            .query_map(params![room_id], |r| {
                let res_str: String = r.get(3)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "from": r.get::<_, String>(1)?,
                    "to": r.get::<_, String>(2)?,
                    "resources": serde_json::from_str::<Value>(&res_str).unwrap_or_else(|_| json!([])),
                    "reason": r.get::<_, Option<String>>(4)?,
                    "requestedAt": r.get::<_, String>(5)?
                }))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .filter_map(|r| r.ok())
            .collect();
        Ok(json!({
            "openEscalations": escalations,
            "pendingHandoffs": handoffs
        }))
    }

    /// List all handoffs in a room (pending, accepted, rejected, cancelled).
    pub fn list_handoffs(&self, room_id: &str) -> Result<Vec<Value>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT id, from_agent, to_agent, resources_json, reason, state, responded_by, responded_at, requested_at
                 FROM handoffs WHERE room_id = ?1 ORDER BY requested_at DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows: Vec<Value> = stmt
            .query_map(params![room_id], |r| {
                let res_str: String = r.get(3)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "from": r.get::<_, String>(1)?,
                    "to": r.get::<_, String>(2)?,
                    "resources": serde_json::from_str::<Value>(&res_str).unwrap_or_else(|_| json!([])),
                    "reason": r.get::<_, Option<String>>(4)?,
                    "state": r.get::<_, String>(5)?,
                    "respondedBy": r.get::<_, Option<String>>(6)?,
                    "respondedAt": r.get::<_, Option<String>>(7)?,
                    "requestedAt": r.get::<_, String>(8)?
                }))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn move_work_item(
        &self,
        room_id: &str,
        id: &str,
        new_parent_id: Option<&str>,
        sort_order: i64,
    ) -> Result<bool> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        let n = conn
            .execute(
                "UPDATE work_items SET parent_id = ?1, sort_order = ?2, updated_at = ?3
                 WHERE room_id = ?4 AND id = ?5",
                params![new_parent_id, sort_order, now_str, room_id, id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(n > 0)
    }

    pub fn remove_work_item(&self, room_id: &str, id: &str) -> Result<bool> {
        let conn = self.writer.lock();
        let n = conn
            .execute(
                "DELETE FROM work_items WHERE room_id = ?1 AND id = ?2",
                params![room_id, id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(n > 0)
    }

    /// Lists registered processes with native OS PID liveness checks (no shell subprocesses).
    pub fn list_processes_with_liveness(&self, room_id: &str) -> Result<Vec<ProcessStatus>> {
        let mut sys = System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        let conn = self.reader();
        let mut stmt = conn
            .prepare("SELECT pid, agent_id, command, started_at FROM processes WHERE room_id = ?1")
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                let pid: i64 = r.get(0)?;
                let alive = sys.process(Pid::from_u32(pid as u32)).is_some();
                Ok(ProcessStatus {
                    pid,
                    agent_id: r.get(1)?,
                    command: r.get(2)?,
                    started_at: r.get(3)?,
                    alive,
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    /// Database usage & row count statistics.
    pub fn usage_stats(&self, room_id: &str) -> Result<Value> {
        let conn = self.reader();
        let count_of = |table: &str| -> i64 {
            conn.query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE room_id = ?1"),
                params![room_id],
                |r| r.get(0),
            )
            .unwrap_or(0)
        };
        let db_bytes = std::fs::metadata(&self.db_path)
            .map(|m| m.len())
            .unwrap_or(0);
        Ok(json!({
            "dbPath": self.db_path.display().to_string(),
            "dbBytes": db_bytes,
            "agents": count_of("agents"),
            "messages": count_of("messages"),
            "deliveries": count_of("deliveries"),
            "claims": count_of("claims"),
            "handoffs": count_of("handoffs"),
            "workItems": count_of("work_items"),
            "sandboxes": count_of("sandboxes"),
            "humanInbox": count_of("human_inbox")
        }))
    }

    /// Full JSON export of a room for backup/restore.
    pub fn export_room(&self, room_id: &str) -> Result<Value> {
        let agents = self.list_agents(room_id)?;
        let messages = self.message_history(room_id, 100_000)?;
        let claims = self.list_claims(room_id)?;
        let work_items = self.list_work_items(room_id)?;
        let bulletin = self.get_bulletin(room_id)?;
        let sandboxes = self.list_sandboxes(room_id)?;
        let escalations = self.list_human_inbox(room_id, false)?;
        Ok(json!({
            "version": 2,
            "exportedAt": Utc::now().to_rfc3339(),
            "roomId": room_id,
            "agents": agents,
            "messages": messages,
            "claims": claims,
            "workItems": work_items,
            "bulletin": bulletin,
            "sandboxes": sandboxes,
            "humanInbox": escalations
        }))
    }

    /// Restore a room from a JSON export snapshot.
    pub fn restore_room(&self, project_path: &str, snapshot: &Value) -> Result<Value> {
        let room = self.ensure_room(project_path, None)?;
        let mut restored_agents = 0usize;
        let mut restored_messages = 0usize;
        let mut restored_claims = 0usize;

        if let Some(agents) = snapshot.get("agents").and_then(Value::as_array) {
            for a in agents {
                if let Some(aid) = a
                    .get("agent_id")
                    .or_else(|| a.get("agentId"))
                    .and_then(Value::as_str)
                {
                    let role =
                        AgentRole::parse(a.get("role").and_then(Value::as_str).unwrap_or("worker"));
                    let _ = self.register_agent(
                        &room.id,
                        aid,
                        a.get("runner").and_then(Value::as_str),
                        a.get("session_id").and_then(Value::as_str),
                        role,
                        a.get("parent_agent_id").and_then(Value::as_str),
                        a.get("node_id").and_then(Value::as_str),
                        a.get("ephemeral").and_then(Value::as_bool).unwrap_or(false),
                        a.get("status").and_then(Value::as_str),
                    );
                    restored_agents += 1;
                }
            }
        }
        if let Some(messages) = snapshot.get("messages").and_then(Value::as_array) {
            for m in messages {
                let from = m
                    .get("from_agent")
                    .or_else(|| m.get("from"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let to = m
                    .get("to_target")
                    .or_else(|| m.get("to"))
                    .and_then(Value::as_str)
                    .unwrap_or("*");
                let body = m.get("body").and_then(Value::as_str).unwrap_or("");
                let mid = m
                    .get("message_id")
                    .or_else(|| m.get("messageId"))
                    .and_then(Value::as_str);
                let _ = self.send_message(
                    &room.id,
                    from,
                    to,
                    body,
                    m.get("summary").and_then(Value::as_str),
                    mid,
                    None,
                    None,
                );
                restored_messages += 1;
            }
        }
        if let Some(claims) = snapshot.get("claims").and_then(Value::as_array) {
            for c in claims {
                if let (Some(res), Some(aid)) = (
                    c.get("resource").and_then(Value::as_str),
                    c.get("agent_id")
                        .or_else(|| c.get("agentId"))
                        .and_then(Value::as_str),
                ) {
                    let scope = ClaimScope::parse(
                        c.get("scope").and_then(Value::as_str).unwrap_or("project"),
                    );
                    let _ = self.claim_resource(
                        &room.id,
                        scope,
                        res,
                        aid,
                        c.get("note").and_then(Value::as_str),
                    );
                    restored_claims += 1;
                }
            }
        }
        Ok(json!({
            "roomId": room.id,
            "agents": restored_agents,
            "messages": restored_messages,
            "claims": restored_claims
        }))
    }

    /// Audit SHA-256 attachment hashes in SQLite against an attachments directory on disk.
    pub fn audit_attachments(&self, room_id: &str, attachments_dir: &Path) -> Result<Value> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare("SELECT sha256, filename, size_bytes FROM attachments WHERE room_id = ?1")
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut verified = 0usize;
        let mut missing = Vec::new();
        let mut corrupted = Vec::new();
        let rows = stmt
            .query_map(params![room_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        for row in rows {
            let (hash, filename, _size) = row.map_err(|e| RelayError::Storage(e.to_string()))?;
            let path = attachments_dir.join(&hash);
            if !path.exists() {
                missing.push(filename);
            } else if let Ok(bytes) = std::fs::read(&path) {
                if sha256_hex(&bytes) == hash {
                    verified += 1;
                } else {
                    corrupted.push(filename);
                }
            }
        }
        Ok(json!({ "verified": verified, "missing": missing, "corrupted": corrupted }))
    }

    /// Detect git common dir (`repo_common_dir`) for grouping worktrees into one group_id.
    /// Resolve relative output against the repository path so linked worktrees and the
    /// main checkout hash the same canonical directory.
    pub fn detect_group(repo_dir: &Path) -> Option<String> {
        let out = Command::new("git")
            .args(["rev-parse", "--git-common-dir"])
            .current_dir(repo_dir)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if raw.is_empty() {
            None
        } else {
            let raw_path = Path::new(&raw);
            let absolute = if raw_path.is_absolute() {
                raw_path.to_path_buf()
            } else {
                repo_dir.join(raw_path)
            };
            let canonical = std::fs::canonicalize(&absolute).unwrap_or(absolute);
            Some(sha256_hex(canonical.to_string_lossy().as_bytes())[..16].to_string())
        }
    }

    /// List all agents across rooms sharing the same `group_id`.
    pub fn group_agents(&self, group_id: &str) -> Result<Vec<Value>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT r.project_path, a.agent_id, a.state, a.role, a.runner, a.updated_at
                 FROM agents a JOIN rooms r ON r.id = a.room_id
                 WHERE r.group_id = ?1 ORDER BY a.updated_at DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![group_id], |r| {
                Ok(json!({
                    "project": r.get::<_, String>(0)?,
                    "agentId": r.get::<_, String>(1)?,
                    "state": r.get::<_, String>(2)?,
                    "role": r.get::<_, String>(3)?,
                    "runner": r.get::<_, Option<String>>(4)?,
                    "updatedAt": r.get::<_, String>(5)?
                }))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    /// Update agent transport metadata (e.g. instant UDS EOF disconnect).
    pub fn update_agent_transport(
        &self,
        room_id: &str,
        agent_id: &str,
        transport: &Value,
        mark_dormant: bool,
    ) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        if mark_dormant {
            conn.execute(
                "UPDATE agents SET transport_json = ?1, state = 'dormant', updated_at = ?2
                 WHERE room_id = ?3 AND agent_id = ?4",
                params![transport.to_string(), now_str, room_id, agent_id],
            )
        } else {
            conn.execute(
                "UPDATE agents SET transport_json = ?1, updated_at = ?2
                 WHERE room_id = ?3 AND agent_id = ?4",
                params![transport.to_string(), now_str, room_id, agent_id],
            )
        }
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Bind a remote bearer token to a single `agent_id` on its first `register` call.
    ///
    /// The first bind may not take over somebody else: an agent that registered on this machine, or
    /// one that another working token already speaks for.
    pub fn bind_token_agent(&self, raw_token: &str, agent_id: &str) -> Result<()> {
        let storage = |e: rusqlite::Error| RelayError::Storage(e.to_string());
        if agent_id.trim().is_empty() {
            return Err(RelayError::InvalidInput(
                "register needs an agent id".into(),
            ));
        }
        let hash = sha256_hex(raw_token.as_bytes());
        let conn = self.writer.lock();
        let (room_id, bound): (String, Option<String>) = conn
            .query_row(
                "SELECT room_id, agent_id FROM remote_tokens WHERE token_hash = ?1",
                params![hash],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(storage)?
            .ok_or_else(|| RelayError::Unauthorized("unknown remote token".into()))?;
        if let Some(bound) = bound {
            return if bound == agent_id {
                Ok(())
            } else {
                Err(RelayError::Unauthorized(format!(
                    "token is bound to agent '{bound}' and cannot impersonate '{agent_id}'"
                )))
            };
        }

        // A name that left any trace in this room belongs to whoever used it, also after its agent row was
        // pruned or its token stopped working. The owner of the machine hands a used name on with
        // `token-issue --agent`.
        let used: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM agents WHERE room_id = ?1 AND agent_id = ?2)
                     OR EXISTS(SELECT 1 FROM messages WHERE room_id = ?1 AND (from_agent = ?2 OR to_target = ?2))
                     OR EXISTS(SELECT 1 FROM deliveries WHERE room_id = ?1 AND agent_id = ?2)
                     OR EXISTS(SELECT 1 FROM claims WHERE room_id = ?1 AND agent_id = ?2)
                     OR EXISTS(SELECT 1 FROM remote_tokens WHERE room_id = ?1 AND agent_id = ?2)
                     OR EXISTS(SELECT 1 FROM sandboxes WHERE room_id = ?1 AND spawned_by = ?2)
                     OR EXISTS(SELECT 1 FROM handoffs WHERE room_id = ?1 AND (from_agent = ?2 OR to_agent = ?2))
                     OR EXISTS(SELECT 1 FROM work_items WHERE room_id = ?1 AND owner = ?2)
                     OR EXISTS(SELECT 1 FROM human_inbox WHERE room_id = ?1 AND from_agent = ?2)
                     OR EXISTS(SELECT 1 FROM bulletin_acks WHERE room_id = ?1 AND agent_id = ?2)",
                params![room_id, agent_id],
                |r| r.get(0),
            )
            .map_err(storage)?;
        if used {
            return Err(RelayError::Unauthorized(format!(
                "IDENTITY_TAKEOVER: '{agent_id}' is already used in this project. Use another id, or ask for a token issued to it"
            )));
        }
        conn.execute(
            "UPDATE remote_tokens SET agent_id = ?1 WHERE token_hash = ?2",
            params![agent_id, hash],
        )
        .map_err(storage)?;
        Ok(())
    }

    /// Batch flush debounced `last_used_at` timestamps for remote tokens.
    pub fn flush_token_last_used(&self, hashes_to_ts: &HashMap<String, String>) -> Result<usize> {
        if hashes_to_ts.is_empty() {
            return Ok(0);
        }
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut n = 0usize;
        for (hash, ts) in hashes_to_ts {
            n += tx
                .execute(
                    "UPDATE remote_tokens SET last_used_at = ?1 WHERE token_hash = ?2",
                    params![ts, hash],
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(n)
    }

    pub fn list_pairings(&self, room_id: &str) -> Result<Vec<PairingSummary>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT id, room_id, agent_hint, state, created_at, expires_at
                 FROM remote_pairings WHERE room_id = ?1 ORDER BY created_at DESC LIMIT 20",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                Ok(PairingSummary {
                    id: r.get(0)?,
                    room_id: r.get(1)?,
                    agent_hint: r.get(2)?,
                    state: r.get(3)?,
                    created_at: r.get(4)?,
                    expires_at: r.get(5)?,
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn deny_pairing(&self, pairing_id: &str) -> Result<bool> {
        let conn = self.writer.lock();
        let n = conn
            .execute(
                "UPDATE remote_pairings SET state = 'denied' WHERE id = ?1 AND state = 'pending'",
                params![pairing_id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(n > 0)
    }

    /// Captain/Worker hierarchy rollup: rolls up child agent status, claims, and blockers onto parent captains.
    pub fn captain_rollup(&self, room_id: &str) -> Result<Vec<Value>> {
        let agents = self.list_agents(room_id)?;
        let claims = self.list_claims(room_id)?;
        let open_esc = self.list_human_inbox(room_id, true)?;

        let mut out = Vec::new();
        for cap in agents.iter().filter(|a| a.role == AgentRole::Captain) {
            let children: Vec<&relay_core::Agent> = agents
                .iter()
                .filter(|a| a.parent_agent_id.as_deref() == Some(cap.agent_id.as_str()))
                .collect();
            let child_ids: Vec<&str> = children.iter().map(|c| c.agent_id.as_str()).collect();
            let child_claims: Vec<&relay_core::Claim> = claims
                .iter()
                .filter(|c| c.agent_id == cap.agent_id || child_ids.contains(&c.agent_id.as_str()))
                .collect();
            let child_blockers: Vec<&relay_core::HumanEscalation> = open_esc
                .iter()
                .filter(|e| {
                    e.from_agent == cap.agent_id || child_ids.contains(&e.from_agent.as_str())
                })
                .collect();
            out.push(json!({
                "captain": cap,
                "workers": children,
                "claims": child_claims,
                "openBlockers": child_blockers
            }));
        }
        Ok(out)
    }

    /// Webhook-driven GitHub PR status cache (zero GraphQL polling).
    #[allow(clippy::too_many_arguments)]
    pub fn cache_pr_status(
        &self,
        room_id: &str,
        pr_number: i64,
        branch: &str,
        title: &str,
        state: &str,
        url: Option<&str>,
        checks_state: Option<&str>,
    ) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO pr_cache (room_id, pr_number, branch, title, state, url, checks_state, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(room_id, pr_number) DO UPDATE SET
                branch = excluded.branch, title = excluded.title, state = excluded.state,
                url = COALESCE(excluded.url, pr_cache.url),
                checks_state = COALESCE(excluded.checks_state, pr_cache.checks_state),
                updated_at = excluded.updated_at",
            params![room_id, pr_number, branch, title, state, url, checks_state, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn list_pr_cache(&self, room_id: &str) -> Result<Vec<Value>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT pr_number, branch, title, state, url, checks_state, updated_at
                 FROM pr_cache WHERE room_id = ?1 ORDER BY pr_number DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                Ok(json!({
                    "prNumber": r.get::<_, i64>(0)?,
                    "branch": r.get::<_, String>(1)?,
                    "title": r.get::<_, String>(2)?,
                    "state": r.get::<_, String>(3)?,
                    "url": r.get::<_, Option<String>>(4)?,
                    "checksState": r.get::<_, Option<String>>(5)?,
                    "updatedAt": r.get::<_, String>(6)?
                }))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    /// Complete non-destructive v0.9 migrator: accepts either a data directory containing `state.json`
    /// or a direct `state.json` path; imports rooms, agents, historical messages (without delivery fan-out),
    /// list- or map-shaped claims, top-level `machineClaims` & `branchClaims`, handoffs, `tasks` / `workItems`,
    /// `bulletin` (`body` or `versions[]` + `acks`), and sibling `remote-tokens.json`; sets a post-migration
    /// maintenance grace period; and writes `state.json.v1-backup`.
    pub fn migrate_from_v1_full(&self, from_path: &Path) -> Result<MigrationReport> {
        let state_json_path = resolve_v1_state_path(from_path)?;
        let raw = std::fs::read_to_string(&state_json_path)
            .map_err(|e| RelayError::Storage(format!("read state.json failed: {e}")))?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| RelayError::InvalidInput(format!("invalid state.json: {e}")))?;

        let backup_path = state_json_path.with_extension("json.v1-backup");
        if !backup_path.exists() {
            std::fs::copy(&state_json_path, &backup_path)
                .map_err(|e| RelayError::Storage(format!("backup state.json failed: {e}")))?;
        }

        let mut sections: HashMap<String, SectionCounts> = HashMap::new();
        let mut bump = |name: &str, imported: bool, skipped: bool, failed: bool| {
            let entry = sections.entry(name.to_string()).or_default();
            if imported {
                entry.imported += 1;
            }
            if skipped {
                entry.skipped += 1;
            }
            if failed {
                entry.failed += 1;
            }
        };

        let mut report = MigrationReport {
            rooms: 0,
            agents: 0,
            messages: 0,
            claims: 0,
            machine_claims: 0,
            branch_claims: 0,
            handoffs: 0,
            work_items: 0,
            bulletins: 0,
            bulletin_acks: 0,
            remote_tokens: 0,
            sections: HashMap::new(),
            grace_until: None,
            backup_path: Some(backup_path.display().to_string()),
        };

        let now_str = Utc::now().to_rfc3339();
        let mut project_to_room_id: HashMap<String, String> = HashMap::new();
        let mut room_entries: Vec<(String, &Value)> = Vec::new();

        if let Some(projects) = parsed.get("projects").and_then(Value::as_object) {
            for (proj_path, proj_val) in projects {
                room_entries.push((proj_path.clone(), proj_val));
            }
        }
        if let Some(rooms) = parsed.get("rooms").and_then(Value::as_array) {
            for room_val in rooms {
                if let Some(proj_path) = room_val.get("project").and_then(Value::as_str) {
                    room_entries.push((proj_path.to_string(), room_val));
                } else {
                    bump("rooms", false, true, false);
                }
            }
        }

        for (proj_path, proj_val) in room_entries {
            let group_id = proj_val
                .pointer("/group/id")
                .and_then(Value::as_str)
                .or_else(|| proj_val.get("groupId").and_then(Value::as_str));
            let room = match self.ensure_room(&proj_path, group_id) {
                Ok(r) => {
                    bump("rooms", true, false, false);
                    report.rooms += 1;
                    project_to_room_id.insert(proj_path.clone(), r.id.clone());
                    r
                }
                Err(_) => {
                    bump("rooms", false, false, true);
                    continue;
                }
            };

            // Agents (object map or v0.9.1 array)
            let mut agent_pairs: Vec<(String, &Value)> = Vec::new();
            if let Some(agents) = proj_val.get("agents").and_then(Value::as_object) {
                for (aid, aval) in agents {
                    agent_pairs.push((aid.clone(), aval));
                }
            } else if let Some(agents) = proj_val.get("agents").and_then(Value::as_array) {
                for aval in agents {
                    if let Some(aid) = aval
                        .get("agentId")
                        .or_else(|| aval.get("id"))
                        .and_then(Value::as_str)
                    {
                        agent_pairs.push((aid.to_string(), aval));
                    } else {
                        bump("agents", false, true, false);
                    }
                }
            }
            if !agent_pairs.is_empty() {
                let conn = self.writer.lock();
                for (agent_id, agent_val) in agent_pairs {
                    let retired = agent_val
                        .get("retired")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let left = agent_val
                        .get("left")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let state = if retired {
                        "retired"
                    } else if left {
                        "dormant"
                    } else {
                        agent_val
                            .get("state")
                            .and_then(Value::as_str)
                            .unwrap_or("dormant")
                    };
                    let role = AgentRole::parse(
                        agent_val
                            .get("role")
                            .and_then(Value::as_str)
                            .unwrap_or("worker"),
                    );
                    let ephemeral = i32::from(
                        agent_val
                            .get("ephemeral")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    );
                    let registered_at = agent_val
                        .get("registeredAt")
                        .and_then(Value::as_str)
                        .unwrap_or(&now_str);
                    let updated_at = agent_val
                        .get("updatedAt")
                        .and_then(Value::as_str)
                        .unwrap_or(&now_str);
                    let read_through = agent_val
                        .get("readThrough")
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    let read_through_at = agent_val.get("readThroughAt").and_then(Value::as_str);
                    match conn.execute(
                        "INSERT INTO agents (room_id, agent_id, runner, session_id, state, role, parent_agent_id, ephemeral, status, read_through_cursor, read_through_at, registered_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                         ON CONFLICT(room_id, agent_id) DO UPDATE SET
                           runner = COALESCE(excluded.runner, agents.runner),
                           session_id = COALESCE(excluded.session_id, agents.session_id),
                           state = excluded.state,
                           role = excluded.role,
                           ephemeral = excluded.ephemeral,
                           status = COALESCE(excluded.status, agents.status),
                           updated_at = excluded.updated_at",
                        params![
                            room.id,
                            agent_id,
                            agent_val.get("runner").and_then(Value::as_str),
                            agent_val.get("sessionId").and_then(Value::as_str),
                            state,
                            role.as_str(),
                            agent_val.get("parentAgentId").and_then(Value::as_str),
                            ephemeral,
                            agent_val.get("status").and_then(Value::as_str),
                            read_through,
                            read_through_at,
                            registered_at,
                            updated_at,
                        ],
                    ) {
                        Ok(_) => {
                            bump("agents", true, false, false);
                            report.agents += 1;
                        }
                        Err(_) => bump("agents", false, false, true),
                    }
                }
            }

            // Historical messages: insert directly into `messages` WITHOUT delivery fan-out
            if let Some(messages) = proj_val.get("messages").and_then(Value::as_array) {
                let mut conn = self.writer.lock();
                if let Ok(tx) = conn.transaction() {
                    let mut max_cursor: i64 = 0;
                    for msg in messages {
                        let from = msg.get("from").and_then(Value::as_str).unwrap_or("unknown");
                        let to = msg.get("to").and_then(Value::as_str).unwrap_or("*");
                        let body = msg.get("body").and_then(Value::as_str).unwrap_or("");
                        let kind = if to == "*" || to == "*all" {
                            "broadcast"
                        } else {
                            "direct"
                        };
                        let mid = msg
                            .get("messageId")
                            .or_else(|| msg.get("id"))
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        let created_at = msg
                            .get("createdAt")
                            .and_then(Value::as_str)
                            .unwrap_or(&now_str);
                        let cloud_str = msg.get("cloud").map(Value::to_string);
                        match tx.execute(
                            "INSERT OR IGNORE INTO messages (room_id, message_id, from_agent, to_target, kind, summary, body, reply_to, cloud_json, created_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                            params![
                                room.id,
                                mid,
                                from,
                                to,
                                kind,
                                msg.get("summary").and_then(Value::as_str),
                                body,
                                msg.get("replyTo").and_then(Value::as_str),
                                cloud_str,
                                created_at,
                            ],
                        ) {
                            Ok(0) => bump("messages", false, true, false),
                            Ok(_) => {
                                max_cursor = max_cursor.max(tx.last_insert_rowid());
                                bump("messages", true, false, false);
                                report.messages += 1;
                            }
                            Err(_) => bump("messages", false, false, true),
                        }
                    }
                    if max_cursor > 0 {
                        let _ = tx.execute(
                            "UPDATE rooms SET cursor = MAX(cursor, ?1) WHERE id = ?2",
                            params![max_cursor, room.id],
                        );
                    }
                    let _ = tx.commit();
                };
            }

            // Claims: handle BOTH object map and v0.9.1 array; stamp fresh at import
            let mut claim_entries: Vec<(String, &Value)> = Vec::new();
            if let Some(claims_obj) = proj_val.get("claims").and_then(Value::as_object) {
                for (resource, cval) in claims_obj {
                    claim_entries.push((resource.clone(), cval));
                }
            } else if let Some(claims_arr) = proj_val.get("claims").and_then(Value::as_array) {
                for cval in claims_arr {
                    if let Some(resource) = cval.get("resource").and_then(Value::as_str) {
                        claim_entries.push((resource.to_string(), cval));
                    } else {
                        bump("claims", false, true, false);
                    }
                }
            }
            if !claim_entries.is_empty() {
                let conn = self.writer.lock();
                for (resource, claim_val) in claim_entries {
                    let Some(agent_id) = claim_val
                        .get("agentId")
                        .or_else(|| claim_val.get("owner"))
                        .and_then(Value::as_str)
                    else {
                        bump("claims", false, true, false);
                        continue;
                    };
                    let scope = ClaimScope::parse(
                        claim_val
                            .get("scope")
                            .and_then(Value::as_str)
                            .unwrap_or("project"),
                    );
                    let meta_str = claim_val.get("meta").map(Value::to_string);
                    let cloud_str = claim_val.get("cloud").map(Value::to_string);
                    let id = Uuid::new_v4().to_string();
                    match conn.execute(
                        "INSERT INTO claims (id, scope, room_id, resource, agent_id, note, meta_json, transferred_from, transferred_at, claimed_at, cloud_json)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                         ON CONFLICT(room_id, scope, resource) DO UPDATE SET
                           agent_id = excluded.agent_id,
                           note = COALESCE(excluded.note, claims.note),
                           meta_json = COALESCE(excluded.meta_json, claims.meta_json),
                           claimed_at = excluded.claimed_at",
                        params![
                            id,
                            scope.as_str(),
                            room.id,
                            resource,
                            agent_id,
                            claim_val.get("note").and_then(Value::as_str),
                            meta_str,
                            claim_val.get("transferredFrom").and_then(Value::as_str),
                            claim_val.get("transferredAt").and_then(Value::as_str),
                            now_str,
                            cloud_str,
                        ],
                    ) {
                        Ok(_) => {
                            bump("claims", true, false, false);
                            report.claims += 1;
                        }
                        Err(_) => bump("claims", false, false, true),
                    }
                }
            }

            // Handoffs: preserve historical state and timestamps directly
            if let Some(handoffs) = proj_val.get("handoffs").and_then(Value::as_array) {
                let conn = self.writer.lock();
                for h in handoffs {
                    let (Some(from), Some(to)) = (
                        h.get("from").and_then(Value::as_str),
                        h.get("to").and_then(Value::as_str),
                    ) else {
                        bump("handoffs", false, true, false);
                        continue;
                    };
                    let hid = h
                        .get("id")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    let res_json = h
                        .get("resources")
                        .map(Value::to_string)
                        .unwrap_or_else(|| "[]".to_string());
                    let state = h.get("state").and_then(Value::as_str).unwrap_or("pending");
                    let requested_at = h
                        .get("requestedAt")
                        .and_then(Value::as_str)
                        .unwrap_or(&now_str);
                    match conn.execute(
                        "INSERT OR IGNORE INTO handoffs (id, room_id, from_agent, to_agent, offered_by, offered_to, resources_json, reason, state, responded_by, responded_at, requested_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                        params![
                            hid,
                            room.id,
                            from,
                            to,
                            from,
                            to,
                            res_json,
                            h.get("reason").and_then(Value::as_str),
                            state,
                            h.get("respondedBy").and_then(Value::as_str),
                            h.get("respondedAt").and_then(Value::as_str),
                            requested_at,
                        ],
                    ) {
                        Ok(0) => bump("handoffs", false, true, false),
                        Ok(_) => {
                            bump("handoffs", true, false, false);
                            report.handoffs += 1;
                        }
                        Err(_) => bump("handoffs", false, false, true),
                    }
                }
            }

            // Work items: read BOTH `workItems` and v0.9.1 `tasks`
            let mut work_entries: Vec<&Value> = Vec::new();
            if let Some(items) = proj_val.get("workItems").and_then(Value::as_array) {
                work_entries.extend(items.iter());
            }
            if let Some(tasks) = proj_val.get("tasks").and_then(Value::as_array) {
                work_entries.extend(tasks.iter());
            }
            if !work_entries.is_empty() {
                let conn = self.writer.lock();
                for w in work_entries {
                    let Some(title) = w.get("title").and_then(Value::as_str) else {
                        bump("work_items", false, true, false);
                        continue;
                    };
                    let wid = w
                        .get("id")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| Uuid::new_v4().to_string());
                    let kind = w.get("kind").and_then(Value::as_str).unwrap_or("task");
                    let state = w
                        .get("state")
                        .or_else(|| w.get("status"))
                        .and_then(Value::as_str)
                        .unwrap_or("open");
                    let sort_order = w
                        .get("order")
                        .or_else(|| w.get("sortOrder"))
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    let labels_json = w.get("labels").map(Value::to_string);
                    let artifacts_json = w.get("artifacts").map(Value::to_string);
                    let blocked_by_json = w.get("blockedBy").map(Value::to_string);
                    let resources_json = w.get("resources").map(Value::to_string);
                    let completion_ack = i32::from(
                        w.get("completionAck")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    );
                    let created_at = w
                        .get("createdAt")
                        .and_then(Value::as_str)
                        .unwrap_or(&now_str);
                    let updated_at = w
                        .get("updatedAt")
                        .and_then(Value::as_str)
                        .unwrap_or(&now_str);
                    match conn.execute(
                        "INSERT INTO work_items (id, room_id, parent_id, kind, title, description, state, status, creator, owner, priority, labels_json, sort_order, branch, artifacts_json, blocked_by_json, resources_json, source_revision, verification, expected_recipient, handoff_id, completion_ack, due_at, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)
                         ON CONFLICT(id) DO UPDATE SET
                           title = excluded.title,
                           state = excluded.state,
                           owner = COALESCE(excluded.owner, work_items.owner),
                           branch = COALESCE(excluded.branch, work_items.branch),
                           updated_at = excluded.updated_at",
                        params![
                            wid,
                            room.id,
                            w.get("parentId").and_then(Value::as_str),
                            kind,
                            title,
                            w.get("description").and_then(Value::as_str),
                            state,
                            w.get("status").and_then(Value::as_str),
                            w.get("creator").and_then(Value::as_str),
                            w.get("owner").and_then(Value::as_str),
                            w.get("priority").and_then(Value::as_str),
                            labels_json,
                            sort_order,
                            w.get("branch").and_then(Value::as_str),
                            artifacts_json,
                            blocked_by_json,
                            resources_json,
                            w.get("sourceRevision").and_then(Value::as_str),
                            w.get("verification").and_then(Value::as_str),
                            w.get("expectedRecipient").and_then(Value::as_str),
                            w.get("handoffId").and_then(Value::as_str),
                            completion_ack,
                            w.get("dueAt").and_then(Value::as_str),
                            created_at,
                            updated_at,
                        ],
                    ) {
                        Ok(_) => {
                            bump("work_items", true, false, false);
                            report.work_items += 1;
                        }
                        Err(_) => bump("work_items", false, false, true),
                    }
                }
            }

            // Bulletin: handle flat `{ body, author }` AND v0.9.1 `{ versions: [{ version, body, source, ts, acks }] }`
            if let Some(b) = proj_val.get("bulletin").and_then(Value::as_object) {
                if let Some(versions) = b.get("versions").and_then(Value::as_array) {
                    if let Some(latest) = versions.last() {
                        if let Some(body) = latest.get("body").and_then(Value::as_str) {
                            let author = latest
                                .get("source")
                                .or_else(|| latest.get("author"))
                                .and_then(Value::as_str)
                                .unwrap_or("migrated");
                            let rev = latest
                                .get("version")
                                .and_then(Value::as_i64)
                                .unwrap_or(versions.len() as i64);
                            let ts = latest.get("ts").and_then(Value::as_str).unwrap_or(&now_str);
                            let conn = self.writer.lock();
                            match conn.execute(
                                "INSERT INTO bulletins (room_id, body, author, revision, updated_at)
                                 VALUES (?1, ?2, ?3, ?4, ?5)
                                 ON CONFLICT(room_id) DO UPDATE SET
                                   body = excluded.body, author = excluded.author, revision = excluded.revision, updated_at = excluded.updated_at",
                                params![room.id, body, author, rev, ts],
                            ) {
                                Ok(_) => {
                                    bump("bulletins", true, false, false);
                                    report.bulletins += 1;
                                }
                                Err(_) => bump("bulletins", false, false, true),
                            }
                            if let Some(acks) = latest.get("acks").and_then(Value::as_array) {
                                for ack in acks {
                                    if let Some(aid) = ack.get("agentId").and_then(Value::as_str) {
                                        let ack_at = ack
                                            .get("at")
                                            .and_then(Value::as_str)
                                            .unwrap_or(&now_str);
                                        match conn.execute(
                                            "INSERT OR REPLACE INTO bulletin_acks (room_id, agent_id, revision, acked_at)
                                             VALUES (?1, ?2, ?3, ?4)",
                                            params![room.id, aid, rev, ack_at],
                                        ) {
                                            Ok(_) => {
                                                bump("bulletin_acks", true, false, false);
                                                report.bulletin_acks += 1;
                                            }
                                            Err(_) => bump("bulletin_acks", false, false, true),
                                        }
                                    } else {
                                        bump("bulletin_acks", false, true, false);
                                    }
                                }
                            }
                        }
                    }
                } else if let Some(body) = b.get("body").and_then(Value::as_str) {
                    let author = b
                        .get("author")
                        .and_then(Value::as_str)
                        .unwrap_or("migrated");
                    match self.set_bulletin(&room.id, author, body) {
                        Ok(_) => {
                            bump("bulletins", true, false, false);
                            report.bulletins += 1;
                        }
                        Err(_) => bump("bulletins", false, false, true),
                    }
                }
            }
        }

        // Top-level v0.9.1 `machineClaims` array
        if let Some(mclaims) = parsed.get("machineClaims").and_then(Value::as_array) {
            for mc in mclaims {
                let (Some(resource), Some(agent_id)) = (
                    mc.get("resource").and_then(Value::as_str),
                    mc.get("agentId")
                        .or_else(|| mc.get("owner"))
                        .and_then(Value::as_str),
                ) else {
                    bump("machine_claims", false, true, false);
                    continue;
                };
                let proj = mc
                    .get("project")
                    .and_then(Value::as_str)
                    .unwrap_or("machine");
                let room_id = if let Some(rid) = project_to_room_id.get(proj) {
                    rid.clone()
                } else if let Ok(r) = self.ensure_room(proj, None) {
                    project_to_room_id.insert(proj.to_string(), r.id.clone());
                    r.id
                } else {
                    bump("machine_claims", false, false, true);
                    continue;
                };
                let conn = self.writer.lock();
                let id = Uuid::new_v4().to_string();
                match conn.execute(
                    "INSERT INTO claims (id, scope, room_id, resource, agent_id, note, meta_json, claimed_at, cloud_json)
                     VALUES (?1, 'machine', ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(room_id, scope, resource) DO UPDATE SET
                       agent_id = excluded.agent_id, claimed_at = excluded.claimed_at",
                    params![
                        id,
                        room_id,
                        resource,
                        agent_id,
                        mc.get("note").and_then(Value::as_str),
                        mc.get("meta").map(Value::to_string),
                        now_str,
                        mc.get("cloud").map(Value::to_string),
                    ],
                ) {
                    Ok(_) => {
                        bump("machine_claims", true, false, false);
                        report.machine_claims += 1;
                        report.claims += 1;
                    }
                    Err(_) => bump("machine_claims", false, false, true),
                }
            }
        }

        // Top-level v0.9.1 `branchClaims` array
        if let Some(bclaims) = parsed.get("branchClaims").and_then(Value::as_array) {
            for bc in bclaims {
                let (Some(branch), Some(agent_id)) = (
                    bc.get("branch")
                        .or_else(|| bc.get("resource"))
                        .and_then(Value::as_str),
                    bc.get("agentId")
                        .or_else(|| bc.get("owner"))
                        .and_then(Value::as_str),
                ) else {
                    bump("branch_claims", false, true, false);
                    continue;
                };
                let proj = bc
                    .get("project")
                    .or_else(|| bc.get("repo"))
                    .and_then(Value::as_str)
                    .unwrap_or("branches");
                let room_id = if let Some(rid) = project_to_room_id.get(proj) {
                    rid.clone()
                } else if let Ok(r) = self.ensure_room(proj, None) {
                    project_to_room_id.insert(proj.to_string(), r.id.clone());
                    r.id
                } else {
                    bump("branch_claims", false, false, true);
                    continue;
                };
                let conn = self.writer.lock();
                let id = Uuid::new_v4().to_string();
                match conn.execute(
                    "INSERT INTO claims (id, scope, room_id, repo_key, resource, agent_id, note, meta_json, claimed_at, cloud_json)
                     VALUES (?1, 'branch', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(room_id, scope, resource) DO UPDATE SET
                       agent_id = excluded.agent_id, repo_key = COALESCE(excluded.repo_key, claims.repo_key), claimed_at = excluded.claimed_at",
                    params![
                        id,
                        room_id,
                        bc.get("repo").and_then(Value::as_str),
                        branch,
                        agent_id,
                        bc.get("note").and_then(Value::as_str),
                        bc.get("meta").map(Value::to_string),
                        now_str,
                        bc.get("cloud").map(Value::to_string),
                    ],
                ) {
                    Ok(_) => {
                        bump("branch_claims", true, false, false);
                        report.branch_claims += 1;
                        report.claims += 1;
                    }
                    Err(_) => bump("branch_claims", false, false, true),
                }
            }
        }

        // Import sibling remote-tokens.json if present (supports both `tokenHash`+`roomId` and v0.9.1 `hash`+`room` path)
        if let Some(dir) = state_json_path.parent() {
            let tokens_path = dir.join("remote-tokens.json");
            if tokens_path.exists() {
                if let Ok(tok_raw) = std::fs::read_to_string(&tokens_path) {
                    if let Ok(tok_val) = serde_json::from_str::<Value>(&tok_raw) {
                        if let Some(arr) = tok_val.get("tokens").and_then(Value::as_array) {
                            for t in arr {
                                let Some(hash) = t
                                    .get("tokenHash")
                                    .or_else(|| t.get("hash"))
                                    .and_then(Value::as_str)
                                else {
                                    bump("remote_tokens", false, true, false);
                                    continue;
                                };
                                let resolved_room_id =
                                    if let Some(rid) = t.get("roomId").and_then(Value::as_str) {
                                        Some(rid.to_string())
                                    } else if let Some(room_path) =
                                        t.get("room").and_then(Value::as_str)
                                    {
                                        if let Some(rid) = project_to_room_id.get(room_path) {
                                            Some(rid.clone())
                                        } else if room_path == "*" {
                                            Some("*".to_string())
                                        } else {
                                            self.ensure_room(room_path, None).ok().map(|r| {
                                                project_to_room_id
                                                    .insert(room_path.to_string(), r.id.clone());
                                                r.id
                                            })
                                        }
                                    } else {
                                        None
                                    };
                                let Some(room_id) = resolved_room_id else {
                                    bump("remote_tokens", false, true, false);
                                    continue;
                                };
                                let conn = self.writer.lock();
                                let created_at = t
                                    .get("createdAt")
                                    .and_then(Value::as_str)
                                    .unwrap_or(&now_str);
                                let label = t
                                    .get("label")
                                    .or_else(|| t.get("agentPrefix"))
                                    .and_then(Value::as_str);
                                match conn.execute(
                                    "INSERT OR IGNORE INTO remote_tokens (token_hash, room_id, agent_id, role, label, created_at, expires_at, last_used_at, revoked_at)
                                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                                    params![
                                        hash,
                                        room_id,
                                        t.get("agentId").and_then(Value::as_str),
                                        t.get("role").and_then(Value::as_str).unwrap_or("collaborator"),
                                        label,
                                        created_at,
                                        t.get("expiresAt").and_then(Value::as_str),
                                        t.get("lastUsedAt").and_then(Value::as_str),
                                        t.get("revokedAt").and_then(Value::as_str),
                                    ],
                                ) {
                                    Ok(0) => bump("remote_tokens", false, true, false),
                                    Ok(_) => {
                                        bump("remote_tokens", true, false, false);
                                        report.remote_tokens += 1;
                                    }
                                    Err(_) => bump("remote_tokens", false, false, true),
                                }
                            }
                        }
                    }
                }
            }
        }

        // Record post-migration grace period so the first maintenance sweep does not wipe migrated claims or agents
        let grace_hours: i64 = std::env::var("AGENT_RELAY_MIGRATION_GRACE_HOURS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(24);
        if grace_hours > 0 {
            let grace_until = (Utc::now() + Duration::hours(grace_hours)).to_rfc3339();
            let _ = self.set_fleet_setting("migration_grace_until", &json!(grace_until));
            report.grace_until = Some(grace_until);
        }

        report.sections = sections;
        Ok(report)
    }

    /// Compares a v0.9 `state.json` (+ optional `remote-tokens.json`) against SQLite `relay.db` row counts.
    pub fn verify_v1_migration(&self, from_path: &Path) -> Result<Value> {
        let state_json_path = resolve_v1_state_path(from_path)?;
        let raw = std::fs::read_to_string(&state_json_path)
            .map_err(|e| RelayError::Storage(format!("read state.json failed: {e}")))?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| RelayError::InvalidInput(format!("invalid state.json: {e}")))?;

        let mut src_agents = 0usize;
        let mut src_messages = 0usize;
        let mut src_claims = 0usize;
        let mut src_handoffs = 0usize;
        let mut src_work_items = 0usize;
        let mut src_bulletins = 0usize;

        let mut room_vals: Vec<&Value> = Vec::new();
        if let Some(projects) = parsed.get("projects").and_then(Value::as_object) {
            room_vals.extend(projects.values());
        }
        if let Some(rooms) = parsed.get("rooms").and_then(Value::as_array) {
            room_vals.extend(rooms.iter());
        }
        let src_rooms = room_vals.len();
        for rv in room_vals {
            if let Some(a) = rv.get("agents").and_then(Value::as_object) {
                src_agents += a.len();
            } else if let Some(a) = rv.get("agents").and_then(Value::as_array) {
                src_agents += a.len();
            }
            if let Some(m) = rv.get("messages").and_then(Value::as_array) {
                src_messages += m.len();
            }
            if let Some(c) = rv.get("claims").and_then(Value::as_object) {
                src_claims += c.len();
            } else if let Some(c) = rv.get("claims").and_then(Value::as_array) {
                src_claims += c.len();
            }
            if let Some(h) = rv.get("handoffs").and_then(Value::as_array) {
                src_handoffs += h.len();
            }
            if let Some(w) = rv.get("workItems").and_then(Value::as_array) {
                src_work_items += w.len();
            }
            if let Some(t) = rv.get("tasks").and_then(Value::as_array) {
                src_work_items += t.len();
            }
            if let Some(b) = rv.get("bulletin").and_then(Value::as_object) {
                if b.get("versions")
                    .and_then(Value::as_array)
                    .is_some_and(|v| !v.is_empty())
                    || b.get("body").and_then(Value::as_str).is_some()
                {
                    src_bulletins += 1;
                }
            }
        }
        if let Some(mc) = parsed.get("machineClaims").and_then(Value::as_array) {
            src_claims += mc.len();
        }
        if let Some(bc) = parsed.get("branchClaims").and_then(Value::as_array) {
            src_claims += bc.len();
        }
        let mut src_tokens = 0usize;
        if let Some(dir) = state_json_path.parent() {
            let tokens_path = dir.join("remote-tokens.json");
            if let Ok(tok_raw) = std::fs::read_to_string(&tokens_path) {
                if let Ok(tok_val) = serde_json::from_str::<Value>(&tok_raw) {
                    if let Some(arr) = tok_val.get("tokens").and_then(Value::as_array) {
                        src_tokens = arr.len();
                    }
                }
            }
        }

        let conn = self.reader();
        let count_tbl = |tbl: &str| -> usize {
            conn.query_row(&format!("SELECT COUNT(*) FROM {tbl}"), [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap_or(0) as usize
        };
        let db_rooms = count_tbl("rooms");
        let db_agents = count_tbl("agents");
        let db_messages = count_tbl("messages");
        let db_deliveries = count_tbl("deliveries");
        let db_claims = count_tbl("claims");
        let db_handoffs = count_tbl("handoffs");
        let db_work_items = count_tbl("work_items");
        let db_bulletins = count_tbl("bulletins");
        let db_tokens = count_tbl("remote_tokens");

        let mut shortfalls = Vec::new();
        for (label, src, db) in [
            ("rooms", src_rooms, db_rooms),
            ("agents", src_agents, db_agents),
            ("messages", src_messages, db_messages),
            ("claims", src_claims, db_claims),
            ("handoffs", src_handoffs, db_handoffs),
            ("workItems", src_work_items, db_work_items),
            ("bulletins", src_bulletins, db_bulletins),
            ("remoteTokens", src_tokens, db_tokens),
        ] {
            if db < src {
                shortfalls.push(json!({ "section": label, "source": src, "database": db }));
            }
        }

        Ok(json!({
            "ok": shortfalls.is_empty(),
            "source": {
                "rooms": src_rooms,
                "agents": src_agents,
                "messages": src_messages,
                "claims": src_claims,
                "handoffs": src_handoffs,
                "workItems": src_work_items,
                "bulletins": src_bulletins,
                "remoteTokens": src_tokens
            },
            "database": {
                "rooms": db_rooms,
                "agents": db_agents,
                "messages": db_messages,
                "deliveries": db_deliveries,
                "claims": db_claims,
                "handoffs": db_handoffs,
                "workItems": db_work_items,
                "bulletins": db_bulletins,
                "remoteTokens": db_tokens
            },
            "shortfalls": shortfalls
        }))
    }

    /// Group-committed batch send for high-throughput multi-agent bursts (>20,000+ ops/s).
    pub fn send_messages_batch(
        &self,
        room_id: &str,
        batch: &[(&str, &str, &str)],
    ) -> Result<Vec<i64>> {
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let now_str = Utc::now().to_rfc3339();
        let mut cursors = Vec::with_capacity(batch.len());

        {
            let mut insert_msg = tx
                .prepare_cached(
                    "INSERT INTO messages (room_id, message_id, from_agent, to_target, kind, body, created_at)
                     VALUES (?1, ?2, ?3, ?4, 'direct', ?5, ?6)",
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            let mut insert_deliv = tx
                .prepare_cached(
                    "INSERT OR IGNORE INTO deliveries (cursor, room_id, agent_id) VALUES (?1, ?2, ?3)",
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;

            for (from, to, body) in batch {
                let mid = Uuid::new_v4().to_string();
                insert_msg
                    .execute(params![room_id, mid, from, to, body, now_str])
                    .map_err(|e| RelayError::Storage(e.to_string()))?;
                let cursor = tx.last_insert_rowid();
                insert_deliv
                    .execute(params![cursor, room_id, to])
                    .map_err(|e| RelayError::Storage(e.to_string()))?;
                cursors.push(cursor);
            }
        }

        if let Some(&last_cursor) = cursors.last() {
            tx.execute(
                "UPDATE rooms SET cursor = ?1 WHERE id = ?2",
                params![last_cursor, room_id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(cursors)
    }

    pub fn save_push_subscription(
        &self,
        room_id: &str,
        endpoint: &str,
        p256dh: &str,
        auth: &str,
    ) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO push_subscriptions (endpoint, room_id, p256dh, auth, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(endpoint) DO UPDATE SET
                room_id = excluded.room_id,
                p256dh = excluded.p256dh,
                auth = excluded.auth",
            params![endpoint, room_id, p256dh, auth, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn list_push_subscriptions(&self, room_id: &str) -> Result<Vec<Value>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT endpoint, p256dh, auth, created_at
                 FROM push_subscriptions WHERE room_id = ?1 ORDER BY created_at DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                Ok(json!({
                    "endpoint": r.get::<_, String>(0)?,
                    "p256dh": r.get::<_, String>(1)?,
                    "auth": r.get::<_, String>(2)?,
                    "createdAt": r.get::<_, String>(3)?
                }))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn list_rooms_summary(&self) -> Result<Vec<Value>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT r.id, r.project_path, r.group_id, r.cursor, r.created_at,
                        (SELECT COUNT(*) FROM agents a WHERE a.room_id = r.id AND a.state = 'live') AS live_agents,
                        (SELECT COUNT(*) FROM messages m WHERE m.room_id = r.id) AS total_messages,
                        (SELECT COUNT(*) FROM claims c WHERE c.room_id = r.id) AS active_claims,
                        (SELECT COUNT(*) FROM human_inbox h WHERE h.room_id = r.id AND h.responded_at IS NULL) AS open_escalations
                 FROM rooms r ORDER BY r.created_at DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "project": r.get::<_, String>(1)?,
                    "groupId": r.get::<_, Option<String>>(2)?,
                    "cursor": r.get::<_, i64>(3)?,
                    "createdAt": r.get::<_, String>(4)?,
                    "liveAgents": r.get::<_, i64>(5)?,
                    "messages": r.get::<_, i64>(6)?,
                    "claims": r.get::<_, i64>(7)?,
                    "openEscalations": r.get::<_, i64>(8)?
                }))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn list_remote_tokens(&self, room_id: &str) -> Result<Vec<Value>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT token_hash, agent_id, role, label, created_at, expires_at, last_used_at, revoked_at
                 FROM remote_tokens WHERE room_id = ?1 ORDER BY created_at DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                let hash: String = r.get(0)?;
                Ok(json!({
                    "tokenHashPrefix": &hash[..hash.len().min(12)],
                    "agentId": r.get::<_, Option<String>>(1)?,
                    "role": r.get::<_, String>(2)?,
                    "label": r.get::<_, Option<String>>(3)?,
                    "createdAt": r.get::<_, String>(4)?,
                    "expiresAt": r.get::<_, Option<String>>(5)?,
                    "lastUsedAt": r.get::<_, Option<String>>(6)?,
                    "revokedAt": r.get::<_, Option<String>>(7)?
                }))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn revoke_remote_token(&self, room_id: &str, hash_prefix: &str) -> Result<usize> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        let pattern = format!("{hash_prefix}%");
        let n = conn
            .execute(
                "UPDATE remote_tokens SET revoked_at = ?1
                 WHERE room_id = ?2 AND token_hash LIKE ?3 AND revoked_at IS NULL",
                params![now_str, room_id, pattern],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(n)
    }

    /// Store a binary attachment on disk with SHA-256 content addressing, enforcing v0.9 capacity limits
    /// (max 25 MB per file, max 100 MB total per attachments directory) and recording metadata in SQLite.
    pub fn store_attachment_file(
        &self,
        room_id: &str,
        attachments_dir: &Path,
        filename: &str,
        bytes: &[u8],
        mime: Option<&str>,
    ) -> Result<Value> {
        const MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
        const MAX_DIR_BYTES: u64 = 100 * 1024 * 1024;

        let size = bytes.len() as u64;
        if size > MAX_FILE_BYTES {
            return Err(RelayError::InvalidInput(format!(
                "attachment '{filename}' exceeds 25 MB limit ({size} bytes)"
            )));
        }

        std::fs::create_dir_all(attachments_dir)
            .map_err(|e| RelayError::Storage(format!("create attachments dir failed: {e}")))?;

        let mut existing_bytes: u64 = 0;
        if let Ok(entries) = std::fs::read_dir(attachments_dir) {
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        existing_bytes = existing_bytes.saturating_add(meta.len());
                    }
                }
            }
        }
        let hash = sha256_hex(bytes);
        let dest = attachments_dir.join(&hash);
        if !dest.exists() && existing_bytes.saturating_add(size) > MAX_DIR_BYTES {
            return Err(RelayError::InvalidInput(format!(
                "attachments directory exceeds 100 MB limit (current {existing_bytes} + {size} bytes)"
            )));
        }

        if !dest.exists() {
            let tmp = attachments_dir.join(format!(".{hash}.{}.tmp", Uuid::new_v4().simple()));
            std::fs::write(&tmp, bytes)
                .map_err(|e| RelayError::Storage(format!("write attachment failed: {e}")))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            }
            std::fs::rename(&tmp, &dest)
                .map_err(|e| RelayError::Storage(format!("rename attachment failed: {e}")))?;
        }

        self.record_attachment(room_id, filename, bytes, mime)?;
        Ok(json!({
            "sha256": hash,
            "filename": filename,
            "sizeBytes": size,
            "mimeType": mime
        }))
    }

    /// Fetch a binary attachment by SHA-256 and verify content integrity (refuses corrupt content).
    pub fn fetch_attachment_file(
        &self,
        room_id: &str,
        attachments_dir: &Path,
        sha256: &str,
    ) -> Result<(String, Vec<u8>)> {
        let conn = self.reader();
        let filename: String = conn
            .query_row(
                "SELECT filename FROM attachments WHERE room_id = ?1 AND sha256 = ?2",
                params![room_id, sha256],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .ok_or_else(|| RelayError::NotFound(format!("attachment {sha256} not found")))?;
        drop(conn);

        let path = attachments_dir.join(sha256);
        let bytes = std::fs::read(&path)
            .map_err(|e| RelayError::NotFound(format!("attachment file missing on disk: {e}")))?;
        let actual = sha256_hex(&bytes);
        if actual != sha256 {
            return Err(RelayError::InvalidInput(format!(
                "attachment integrity mismatch: expected {sha256}, got {actual}"
            )));
        }
        Ok((filename, bytes))
    }

    /// Periodic background maintenance sweep across all rooms:
    /// expires stale transports, marks idle agents dormant, prunes safe retired/ephemeral agents,
    /// expires TTL deliveries, cancels orphan handoffs, and releases stale claims past `stale_claim_hours`.
    /// Honors `migration_grace_until` in `fleet_settings` so freshly migrated claims and agents are not
    /// deleted on the first sweep.
    pub fn run_maintenance_sweep(
        &self,
        stale_agent_minutes: i64,
        stale_claim_hours: i64,
    ) -> Result<Value> {
        let room_ids: Vec<String> = {
            let conn = self.reader();
            let mut stmt = conn
                .prepare("SELECT id FROM rooms")
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            let ids: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .map_err(|e| RelayError::Storage(e.to_string()))?
                .filter_map(|r| r.ok())
                .collect();
            ids
        };

        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let grace_until_str = self.get_fleet_settings().ok().and_then(|s| {
            s.get("migration_grace_until")
                .and_then(Value::as_str)
                .map(ToString::to_string)
        });
        let in_migration_grace = grace_until_str
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .is_some_and(|dt| now < dt.with_timezone(&Utc));

        let mut dormant_agents = 0usize;
        let mut pruned_agents = 0usize;
        let mut expired_deliveries = 0usize;
        let mut released_claims = 0usize;
        let mut cancelled_handoffs = 0usize;

        let claim_cutoff = (now - Duration::hours(stale_claim_hours)).to_rfc3339();

        for room_id in &room_ids {
            let swept = self.sweep_stale_agents(room_id, stale_agent_minutes, false, true)?;
            dormant_agents += swept.len();
            if !in_migration_grace {
                pruned_agents += self.prune_safe(room_id)?;
            }
            cancelled_handoffs += self.cancel_orphan_handoffs(room_id)?;

            let conn = self.writer.lock();
            expired_deliveries += conn
                .execute(
                    "DELETE FROM deliveries WHERE room_id = ?1 AND expires_at IS NOT NULL AND expires_at < ?2",
                    params![room_id, now_str],
                )
                .unwrap_or(0);

            if stale_claim_hours > 0 && !in_migration_grace {
                let stale_count = conn
                    .execute(
                        "DELETE FROM claims
                         WHERE room_id = ?1
                           AND claimed_at < ?2",
                        params![room_id, claim_cutoff],
                    )
                    .unwrap_or(0);
                if stale_count > 0 {
                    released_claims += stale_count;
                    let _ = conn.execute(
                        "INSERT INTO audit_log (room_id, actor, action, details_json, created_at)
                         VALUES (?1, 'maintenance', 'release_stale_claims', ?2, ?3)",
                        params![
                            room_id,
                            json!({ "released": stale_count, "staleClaimHours": stale_claim_hours }).to_string(),
                            now_str
                        ],
                    );
                }
            }
        }

        Ok(json!({
            "roomsScanned": room_ids.len(),
            "dormantAgents": dormant_agents,
            "prunedAgents": pruned_agents,
            "expiredDeliveries": expired_deliveries,
            "releasedClaims": released_claims,
            "cancelledHandoffs": cancelled_handoffs,
            "migrationGraceActive": in_migration_grace,
            "migrationGraceUntil": grace_until_str
        }))
    }
}

#[cfg(test)]
mod parity_tests {
    use super::*;
    use crate::group_commit::GroupCommitWriter;
    use tempfile::tempdir;

    #[test]
    fn session_takeover_broadcast_guards_outbox_rollup_and_full_migration() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        let room = store.ensure_room("/tmp/parity", None).unwrap();

        store
            .register_agent_checked(
                &room.id,
                "cap",
                Some("claude"),
                Some("sess-1"),
                AgentRole::Captain,
                None,
                None,
                false,
                None,
                false,
            )
            .unwrap();
        let hijacked = store.register_agent_checked(
            &room.id,
            "cap",
            Some("claude"),
            Some("sess-2"),
            AgentRole::Captain,
            None,
            None,
            false,
            None,
            false,
        );
        assert!(hijacked.is_err());

        assert!(store
            .send_message_guarded(&room.id, "cap", "*", "hello?", None, None, None, None, false)
            .is_err());

        store
            .register_agent_checked(
                &room.id,
                "w1",
                Some("codex"),
                Some("sess-w1"),
                AgentRole::Worker,
                Some("cap"),
                None,
                false,
                None,
                false,
            )
            .unwrap();
        store
            .send_message_guarded(
                &room.id,
                "cap",
                "w1",
                "build it",
                Some("task"),
                None,
                None,
                None,
                false,
            )
            .unwrap();

        let outbox = store.fetch_outbox(&room.id, "cap", 10).unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].total_recipients, 1);

        let rollup = store.captain_rollup(&room.id).unwrap();
        assert_eq!(rollup.len(), 1);
        assert_eq!(rollup[0]["workers"].as_array().unwrap().len(), 1);

        for i in 0..5 {
            store
                .send_message_guarded(
                    &room.id,
                    "cap",
                    "*all",
                    &format!("ann {i}"),
                    None,
                    None,
                    None,
                    None,
                    false,
                )
                .unwrap();
        }
        assert!(store
            .send_message_guarded(&room.id, "cap", "*all", "ann 6", None, None, None, None, false)
            .is_err());

        let snap = store.export_room(&room.id).unwrap();
        let restored = store.restore_room("/tmp/parity-restored", &snap).unwrap();
        assert_eq!(restored["agents"], 2);

        let v1_path = dir.path().join("state.json");
        std::fs::write(
            &v1_path,
            json!({
                "projects": {
                    "/tmp/legacy": {
                        "agents": { "a1": { "runner": "claude" } },
                        "messages": [{ "id": "m1", "from": "a1", "to": "a2", "body": "hi" }],
                        "claims": { "src/app.js": { "agentId": "a1", "scope": "project" } }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let rep = store.migrate_from_v1_full(&v1_path).unwrap();
        assert_eq!(rep.rooms, 1);
        assert_eq!(rep.claims, 1);
        assert!(dir.path().join("state.json.v1-backup").exists());

        let batch = vec![
            ("cap", "w1", "b1"),
            ("cap", "w1", "b2"),
            ("cap", "w1", "b3"),
        ];
        let cursors = store.send_messages_batch(&room.id, &batch).unwrap();
        assert_eq!(cursors.len(), 3);

        store
            .save_push_subscription(&room.id, "push-endpoint-1", "p256-key", "auth-secret")
            .unwrap();
        assert_eq!(store.list_push_subscriptions(&room.id).unwrap().len(), 1);
        assert!(store.list_rooms_summary().unwrap().len() >= 2);
    }

    #[test]
    fn v091_real_shape_migration_preserves_all_sections_without_fanout_or_sweep_wipe() {
        let dir = tempdir().unwrap();
        let legacy_dir = dir.path().join("v091-data");
        std::fs::create_dir_all(&legacy_dir).unwrap();

        let state_json = json!({
            "rooms": [
                {
                    "project": "/repo/app",
                    "group": { "id": "grp-1", "commonDir": "/repo/.git" },
                    "agents": [
                        { "agentId": "cap", "runner": "claude", "role": "captain", "left": true, "registeredAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T01:00:00Z" },
                        { "agentId": "worker-ephem", "runner": "codex", "ephemeral": true, "retired": true }
                    ],
                    "messages": [
                        { "messageId": "msg-1", "from": "cap", "to": "*", "body": "historical broadcast", "createdAt": "2026-01-01T00:05:00Z" },
                        { "messageId": "msg-2", "from": "cap", "to": "worker-ephem", "body": "historical direct", "createdAt": "2026-01-01T00:06:00Z" }
                    ],
                    "claims": [
                        { "agentId": "cap", "resource": "src/main.rs", "claimedAt": "2025-12-01T00:00:00Z", "note": "list-shaped claim" },
                        { "agentId": "worker-ephem", "resource": "src/lib.rs", "claimedAt": "2025-12-01T00:00:00Z" }
                    ],
                    "tasks": [
                        { "id": "t-1", "kind": "task", "title": "Ship v2 migrator", "status": "open", "owner": "cap", "order": 1 },
                        { "id": "t-2", "parentId": "t-1", "kind": "subtask", "title": "Add fixture test", "state": "done" }
                    ],
                    "handoffs": [
                        { "id": "h-1", "from": "cap", "to": "worker-ephem", "resources": ["src/lib.rs"], "state": "accepted", "requestedAt": "2026-01-01T00:07:00Z" }
                    ],
                    "bulletin": {
                        "versions": [
                            { "version": 1, "body": "old", "source": "cap", "ts": "2026-01-01T00:00:00Z", "acks": [] },
                            { "version": 2, "body": "release freeze", "source": "cap", "ts": "2026-01-01T00:10:00Z", "acks": [{ "agentId": "cap", "at": "2026-01-01T00:11:00Z" }] }
                        ]
                    }
                }
            ],
            "machineClaims": [
                { "agentId": "cap", "project": "/repo/app", "resource": "browser", "claimedAt": "2025-12-01T00:00:00Z" }
            ],
            "branchClaims": [
                { "repo": "/repo/.git", "branch": "feat/v2", "agentId": "cap", "project": "/repo/app", "claimedAt": "2025-12-01T00:00:00Z" }
            ]
        });
        std::fs::write(legacy_dir.join("state.json"), state_json.to_string()).unwrap();

        let tokens_json = json!({
            "tokens": [
                { "id": "tok-1", "hash": "deadbeef00112233", "room": "/repo/app", "agentPrefix": "cloud-", "createdAt": "2026-01-01T00:00:00Z" }
            ]
        });
        std::fs::write(
            legacy_dir.join("remote-tokens.json"),
            tokens_json.to_string(),
        )
        .unwrap();

        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        // Pass directory directly (not just state.json file path)
        let rep = store.migrate_from_v1_full(&legacy_dir).unwrap();

        assert_eq!(rep.rooms, 1);
        assert_eq!(rep.agents, 2);
        assert_eq!(rep.messages, 2);
        assert_eq!(rep.claims, 4); // 2 project + 1 machine + 1 branch
        assert_eq!(rep.machine_claims, 1);
        assert_eq!(rep.branch_claims, 1);
        assert_eq!(rep.work_items, 2);
        assert_eq!(rep.handoffs, 1);
        assert_eq!(rep.bulletins, 1);
        assert_eq!(rep.bulletin_acks, 1);
        assert_eq!(rep.remote_tokens, 1);
        assert!(rep.grace_until.is_some());
        assert!(legacy_dir.join("state.json.v1-backup").exists());

        // Verify mode passes and confirms ZERO delivery fan-out for historical messages
        let verified = store.verify_v1_migration(&legacy_dir).unwrap();
        assert_eq!(verified["ok"], true);
        assert_eq!(verified["database"]["deliveries"], 0);
        assert_eq!(verified["database"]["claims"], 4);
        assert_eq!(verified["database"]["workItems"], 2);
        assert_eq!(verified["database"]["remoteTokens"], 1);

        // First maintenance sweep must NOT delete migrated claims or prune migrated agents during grace period
        let sweep = store.run_maintenance_sweep(60, 24).unwrap();
        assert_eq!(sweep["migrationGraceActive"], true);
        assert_eq!(sweep["releasedClaims"], 0);
        assert_eq!(sweep["prunedAgents"], 0);

        let verified_after = store.verify_v1_migration(&legacy_dir).unwrap();
        assert_eq!(verified_after["ok"], true);
        assert_eq!(verified_after["database"]["claims"], 4);
        assert_eq!(verified_after["database"]["agents"], 2);
    }

    #[tokio::test]
    async fn group_commit_writer_coalesces_concurrent_sends() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("gc.db")).unwrap();
        let room = store.ensure_room("/tmp/gc", None).unwrap();
        let writer = GroupCommitWriter::spawn(store.clone(), 128);

        let mut handles = Vec::new();
        for i in 0..200 {
            let w = writer.clone();
            let rid = room.id.clone();
            handles.push(tokio::spawn(async move {
                w.send(rid, "cap".into(), "w1".into(), format!("msg-{i}"))
                    .await
            }));
        }
        for h in handles {
            assert!(h.await.unwrap().is_ok());
        }
        let inbox = store.fetch_inbox(&room.id, "w1", 500).unwrap();
        assert_eq!(inbox.len(), 200);
    }
}
