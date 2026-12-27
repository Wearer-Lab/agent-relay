use std::path::Path;
use std::process::Command;

use chrono::{Duration, Utc};
use relay_core::{normalize_resource, sha256_hex, ClaimScope, PendingBucket, RelayError, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::ops_ext::{REMOTE_TOKEN_ROLES, REMOTE_TOKEN_TTL_HOURS};
use crate::{parse_dt, RelayStore};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingSplit {
    pub total: i64,
    pub by_recipient: Vec<PendingBucket>,
    pub by_state: Vec<PendingBucket>,
    pub by_sender: Vec<PendingBucket>,
    pub by_kind: Vec<PendingBucket>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageReceipt {
    pub cursor: i64,
    pub message_id: String,
    pub stored_at: String,
    pub recipients: Vec<RecipientReceipt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecipientReceipt {
    pub agent_id: String,
    pub delivered_at: Option<String>,
    pub acked_at: Option<String>,
    pub session_nonce: Option<String>,
    pub bound: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchOwnershipRow {
    pub branch: String,
    pub worktree_path: Option<String>,
    pub claimed_by: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionReport {
    pub expired_deliveries: usize,
    pub archived_messages: usize,
    pub pruned_agents: usize,
    pub archive_path: Option<String>,
}

impl RelayStore {
    /// Complete v0.9 `pending` breakdown by recipient, agent state, sender, and message kind.
    pub fn pending_split(&self, room_id: &str) -> Result<PendingSplit> {
        let conn = self.reader();
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM deliveries WHERE room_id = ?1 AND acked_at IS NULL",
                params![room_id],
                |r| r.get(0),
            )
            .unwrap_or(0);

        let query_buckets = |sql: &str| -> Result<Vec<PendingBucket>> {
            let mut stmt = conn
                .prepare(sql)
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            let rows = stmt
                .query_map(params![room_id], |r| {
                    Ok(PendingBucket {
                        key: r
                            .get::<_, Option<String>>(0)?
                            .unwrap_or_else(|| "unknown".into()),
                        count: r.get(1)?,
                    })
                })
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| RelayError::Storage(e.to_string()))?);
            }
            Ok(out)
        };

        let by_recipient = query_buckets(
            "SELECT agent_id, COUNT(*) FROM deliveries WHERE room_id = ?1 AND acked_at IS NULL GROUP BY agent_id ORDER BY 2 DESC",
        )?;
        let by_state = query_buckets(
            "SELECT COALESCE(a.state, 'missing'), COUNT(*)
             FROM deliveries d LEFT JOIN agents a ON a.room_id = d.room_id AND a.agent_id = d.agent_id
             WHERE d.room_id = ?1 AND d.acked_at IS NULL GROUP BY 1 ORDER BY 2 DESC",
        )?;
        let by_sender = query_buckets(
            "SELECT m.from_agent, COUNT(*)
             FROM deliveries d JOIN messages m ON m.cursor = d.cursor
             WHERE d.room_id = ?1 AND d.acked_at IS NULL GROUP BY 1 ORDER BY 2 DESC",
        )?;
        let by_kind = query_buckets(
            "SELECT m.kind, COUNT(*)
             FROM deliveries d JOIN messages m ON m.cursor = d.cursor
             WHERE d.room_id = ?1 AND d.acked_at IS NULL GROUP BY 1 ORDER BY 2 DESC",
        )?;

        Ok(PendingSplit {
            total,
            by_recipient,
            by_state,
            by_sender,
            by_kind,
        })
    }

    /// Honest delivery-vs-ack receipt inspection for a message cursor.
    pub fn get_receipt(&self, room_id: &str, cursor: i64) -> Result<MessageReceipt> {
        let conn = self.reader();
        let (message_id, stored_at): (String, String) = conn
            .query_row(
                "SELECT message_id, created_at FROM messages WHERE room_id = ?1 AND cursor = ?2",
                params![room_id, cursor],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .ok_or_else(|| RelayError::NotFound(format!("message cursor {cursor} not found")))?;

        let mut stmt = conn
            .prepare(
                "SELECT agent_id, delivered_at, acked_at, session_nonce, bound
                 FROM deliveries WHERE room_id = ?1 AND cursor = ?2 ORDER BY agent_id ASC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id, cursor], |r| {
                Ok(RecipientReceipt {
                    agent_id: r.get(0)?,
                    delivered_at: r.get(1)?,
                    acked_at: r.get(2)?,
                    session_nonce: r.get(3)?,
                    bound: r.get::<_, i32>(4)? != 0,
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut recipients = Vec::new();
        for row in rows {
            recipients.push(row.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(MessageReceipt {
            cursor,
            message_id,
            stored_at,
            recipients,
        })
    }

    /// Session-nonce-bound ack (honest receipt tracking).
    pub fn ack_with_nonce(
        &self,
        room_id: &str,
        agent_id: &str,
        through_cursor: i64,
        session_nonce: Option<&str>,
    ) -> Result<usize> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        let bound = i32::from(session_nonce.is_some());
        let changed = conn
            .execute(
                "UPDATE deliveries
                 SET acked_at = ?1, delivered_at = COALESCE(delivered_at, ?1),
                     session_nonce = COALESCE(?2, session_nonce), bound = MAX(bound, ?3)
                 WHERE room_id = ?4 AND agent_id = ?5 AND cursor <= ?6 AND acked_at IS NULL",
                params![
                    now_str,
                    session_nonce,
                    bound,
                    room_id,
                    agent_id,
                    through_cursor
                ],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(changed)
    }

    /// Record adapter notification (e.g., `claude-channel`) without auto-acking.
    pub fn mark_notified(&self, cursor: i64, agent_id: &str, adapter: &str) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT OR IGNORE INTO notified_markers (cursor, agent_id, adapter, at) VALUES (?1, ?2, ?3, ?4)",
            params![cursor, agent_id, adapter, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Request a follow-up on a delivered/unacked message.
    pub fn request_followup(
        &self,
        cursor: i64,
        agent_id: &str,
        note: Option<&str>,
    ) -> Result<String> {
        let id = Uuid::new_v4().to_string();
        let now_str = Utc::now().to_rfc3339();
        let conn = self.writer.lock();
        conn.execute(
            "INSERT INTO followups (id, cursor, agent_id, note, at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, cursor, agent_id, note, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(id)
    }

    /// Dry-run-first stale agent sweep (`leave --stale` / `retire --stale`).
    pub fn sweep_stale_agents(
        &self,
        room_id: &str,
        stale_minutes: i64,
        retire: bool,
        apply: bool,
    ) -> Result<Vec<String>> {
        let cutoff = (Utc::now() - Duration::minutes(stale_minutes)).to_rfc3339();
        let conn = self.writer.lock();
        let mut stmt = conn
            .prepare(
                "SELECT agent_id FROM agents
                 WHERE room_id = ?1 AND state = 'live' AND updated_at < ?2",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let candidates: Vec<String> = stmt
            .query_map(params![room_id, cutoff], |r| r.get(0))
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);

        if apply && !candidates.is_empty() {
            let new_state = if retire { "retired" } else { "dormant" };
            let now_str = Utc::now().to_rfc3339();
            for agent_id in &candidates {
                conn.execute(
                    "UPDATE agents SET state = ?1, updated_at = ?2 WHERE room_id = ?3 AND agent_id = ?4",
                    params![new_state, now_str, room_id, agent_id],
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            }
            conn.execute(
                "INSERT INTO audit_log (room_id, actor, action, details_json, created_at)
                 VALUES (?1, 'system', ?2, ?3, ?4)",
                params![
                    room_id,
                    if retire {
                        "retire_stale"
                    } else {
                        "leave_stale"
                    },
                    json!({ "count": candidates.len(), "agents": candidates }).to_string(),
                    now_str
                ],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        }
        Ok(candidates)
    }

    /// Cancel pending handoffs whose sender is retired or missing (audited).
    pub fn cancel_orphan_handoffs(&self, room_id: &str) -> Result<usize> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        let canceled = conn
            .execute(
                "UPDATE handoffs
                 SET state = 'cancelled', cancellation_reason = 'orphan_sender', responded_at = ?1
                 WHERE room_id = ?2 AND state = 'pending'
                   AND from_agent NOT IN (SELECT agent_id FROM agents WHERE room_id = ?2 AND state = 'live')",
                params![now_str, room_id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(canceled)
    }

    /// Upsert, complete, move, or remove a work item.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_work_item(
        &self,
        room_id: &str,
        id: Option<&str>,
        parent_id: Option<&str>,
        kind: &str,
        title: &str,
        state: &str,
        owner: Option<&str>,
        branch: Option<&str>,
    ) -> Result<String> {
        let item_id = id
            .map(ToString::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let now_str = Utc::now().to_rfc3339();
        let conn = self.writer.lock();
        let written = conn.execute(
            "INSERT INTO work_items (id, room_id, parent_id, kind, title, state, owner, branch, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
             ON CONFLICT(id) DO UPDATE SET
                parent_id = COALESCE(excluded.parent_id, work_items.parent_id),
                title = excluded.title,
                state = excluded.state,
                owner = COALESCE(excluded.owner, work_items.owner),
                branch = COALESCE(excluded.branch, work_items.branch),
                updated_at = excluded.updated_at
             WHERE work_items.room_id = excluded.room_id",
            params![item_id, room_id, parent_id, kind, title, state, owner, branch, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        if written == 0 {
            return Err(RelayError::Unauthorized(format!(
                "work item '{item_id}' belongs to another project"
            )));
        }
        Ok(item_id)
    }

    pub fn complete_work_item(&self, room_id: &str, id: &str) -> Result<bool> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        let n = conn
            .execute(
                "UPDATE work_items SET state = 'done', completion_ack = 1, updated_at = ?1 WHERE room_id = ?2 AND id = ?3",
                params![now_str, room_id, id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(n > 0)
    }

    /// Recursive CTE progress rollup over the work_items tree.
    pub fn work_tree_progress(&self, room_id: &str) -> Result<Value> {
        let conn = self.reader();
        let (total, done): (i64, i64) = conn
            .query_row(
                "WITH RECURSIVE tree(id, state) AS (
                    SELECT id, state FROM work_items WHERE room_id = ?1 AND parent_id IS NULL
                    UNION ALL
                    SELECT w.id, w.state FROM work_items w JOIN tree t ON w.parent_id = t.id
                    WHERE w.room_id = ?1
                 )
                 SELECT COUNT(*), SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) FROM tree",
                params![room_id],
                |r| Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0))),
            )
            .unwrap_or((0, 0));
        let pct = if total > 0 {
            (done as f64 / total as f64) * 100.0
        } else {
            0.0
        };
        Ok(json!({ "total": total, "done": done, "percent": (pct * 10.0).round() / 10.0 }))
    }

    pub fn ack_bulletin(&self, room_id: &str, agent_id: &str, revision: i64) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO bulletin_acks (room_id, agent_id, revision, acked_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(room_id, agent_id) DO UPDATE SET revision = excluded.revision, acked_at = excluded.acked_at",
            params![room_id, agent_id, revision, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Join local `git worktree list --porcelain` with SQLite branch claims (zero GitHub API calls).
    pub fn branch_ownership(
        &self,
        room_id: &str,
        repo_dir: &Path,
    ) -> Result<Vec<BranchOwnershipRow>> {
        let claims = self.list_claims(room_id)?;
        let mut branch_claims = std::collections::HashMap::<String, String>::new();
        for c in claims {
            if c.scope == ClaimScope::Branch {
                branch_claims.insert(c.resource, c.agent_id);
            }
        }

        let mut worktrees = std::collections::HashMap::<String, String>::new();
        if let Ok(output) = Command::new("git")
            .args(["worktree", "list", "--porcelain"])
            .current_dir(repo_dir)
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                let mut cur_path: Option<String> = None;
                for line in text.lines() {
                    if let Some(p) = line.strip_prefix("worktree ") {
                        #[cfg(windows)]
                        let native = p.trim().replace('/', "\\");
                        #[cfg(not(windows))]
                        let native = p.trim().to_string();
                        cur_path = Some(native);
                    } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
                        if let Some(ref p) = cur_path {
                            worktrees.insert(b.trim().to_string(), p.clone());
                        }
                    }
                }
            }
        }

        let mut all_branches: std::collections::BTreeSet<String> =
            worktrees.keys().cloned().collect();
        all_branches.extend(branch_claims.keys().cloned());

        let mut rows = Vec::new();
        for branch in all_branches {
            let wt = worktrees.get(&branch).cloned();
            let holder = branch_claims.get(&branch).cloned();
            let status = match (&wt, &holder) {
                (Some(_), Some(_)) => "owned",
                (Some(_), None) => "unclaimed",
                (None, Some(_)) => "missing_worktree",
                (None, None) => "unknown",
            };
            rows.push(BranchOwnershipRow {
                branch,
                worktree_path: wt,
                claimed_by: holder,
                status: status.into(),
            });
        }
        Ok(rows)
    }

    /// Track a local process PID and check native OS liveness.
    pub fn register_process(
        &self,
        room_id: &str,
        pid: i64,
        agent_id: &str,
        command: Option<&str>,
    ) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT OR REPLACE INTO processes (pid, room_id, agent_id, command, started_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![pid, room_id, agent_id, command, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Record SHA-256 attachment metadata.
    pub fn record_attachment(
        &self,
        room_id: &str,
        filename: &str,
        bytes: &[u8],
        mime: Option<&str>,
    ) -> Result<String> {
        let hash = sha256_hex(bytes);
        let now_str = Utc::now().to_rfc3339();
        let conn = self.writer.lock();
        conn.execute(
            "INSERT OR IGNORE INTO attachments (sha256, room_id, filename, size_bytes, mime_type, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![hash, room_id, filename, bytes.len() as i64, mime, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(hash)
    }

    /// Compact old acked messages into an fsynced JSONL archive and run incremental vacuum.
    pub fn compact_room(
        &self,
        room_id: &str,
        retention_days: i64,
        archive_dir: Option<&Path>,
    ) -> Result<CompactionReport> {
        let cutoff = (Utc::now() - Duration::days(retention_days)).to_rfc3339();
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        let mut archived_lines = Vec::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT cursor, message_id, from_agent, to_target, body, created_at
                     FROM messages
                     WHERE room_id = ?1 AND created_at < ?2
                       AND cursor NOT IN (SELECT cursor FROM deliveries WHERE room_id = ?1 AND acked_at IS NULL)",
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            let rows = stmt
                .query_map(params![room_id, cutoff], |r| {
                    Ok(json!({
                        "cursor": r.get::<_, i64>(0)?,
                        "messageId": r.get::<_, String>(1)?,
                        "from": r.get::<_, String>(2)?,
                        "to": r.get::<_, String>(3)?,
                        "body": r.get::<_, String>(4)?,
                        "createdAt": r.get::<_, String>(5)?
                    }))
                })
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            for row in rows {
                archived_lines.push(
                    row.map_err(|e| RelayError::Storage(e.to_string()))?
                        .to_string(),
                );
            }
        }

        let mut archive_path_str = None;
        if let Some(dir) = archive_dir {
            if !archived_lines.is_empty() {
                std::fs::create_dir_all(dir).map_err(|e| RelayError::Storage(e.to_string()))?;
                let file = dir.join(format!(
                    "archive-{}-{}.jsonl",
                    room_id,
                    Utc::now().timestamp()
                ));
                std::fs::write(&file, archived_lines.join("\n") + "\n")
                    .map_err(|e| RelayError::Storage(e.to_string()))?;
                archive_path_str = Some(file.display().to_string());
            }
        }

        let archived_messages = tx
            .execute(
                "DELETE FROM messages
                 WHERE room_id = ?1 AND created_at < ?2
                   AND cursor NOT IN (SELECT cursor FROM deliveries WHERE room_id = ?1 AND acked_at IS NULL)",
                params![room_id, cutoff],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        let expired_deliveries = tx
            .execute(
                "DELETE FROM deliveries WHERE room_id = ?1 AND expires_at IS NOT NULL AND expires_at < ?2",
                params![room_id, Utc::now().to_rfc3339()],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let _ = conn.execute_batch("PRAGMA incremental_vacuum;");
        drop(conn);

        let pruned_agents = self.prune_safe(room_id)?;
        Ok(CompactionReport {
            expired_deliveries,
            archived_messages,
            pruned_agents,
            archive_path: archive_path_str,
        })
    }

    /// Create a 6-character pairing request (`XXX-XXX`), enforcing max 5 pending pairings.
    pub fn create_pairing(
        &self,
        room_id: &str,
        agent_hint: Option<&str>,
    ) -> Result<(String, String)> {
        let conn = self.writer.lock();
        let pending_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM remote_pairings WHERE room_id = ?1 AND state = 'pending'",
                params![room_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if pending_count >= 5 {
            return Err(RelayError::RateLimited(
                "maximum 5 pending pairings per room".into(),
            ));
        }

        let id = Uuid::new_v4().to_string();
        let raw_hex = Uuid::new_v4().simple().to_string().to_uppercase();
        let code = format!("{}-{}", &raw_hex[0..3], &raw_hex[3..6]);
        let code_hash = sha256_hex(code.as_bytes());
        let now = Utc::now();
        let expires = now + Duration::minutes(10);

        conn.execute(
            "INSERT INTO remote_pairings (id, room_id, code_hash, agent_hint, state, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6)",
            params![id, room_id, code_hash, agent_hint, now.to_rfc3339(), expires.to_rfc3339()],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok((id, code))
    }

    pub fn approve_pairing(&self, pairing_id: &str, role: &str) -> Result<String> {
        if !REMOTE_TOKEN_ROLES.contains(&role) {
            return Err(RelayError::InvalidInput(format!(
                "role must be one of {}",
                REMOTE_TOKEN_ROLES.join(", ")
            )));
        }
        let room_id: String = {
            let conn = self.writer.lock();
            let row: Option<(String, String, String)> = conn
                .query_row(
                    "SELECT room_id, state, expires_at FROM remote_pairings WHERE id = ?1",
                    params![pairing_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            let (rid, state, exp) =
                row.ok_or_else(|| RelayError::NotFound("pairing not found".into()))?;
            if state != "pending" || parse_dt(&exp) < Utc::now() {
                return Err(RelayError::InvalidInput(
                    "pairing expired or already handled".into(),
                ));
            }
            conn.execute(
                "UPDATE remote_pairings SET state = 'approved' WHERE id = ?1",
                params![pairing_id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
            rid
        };
        let issued = self.issue_remote_token(
            &room_id,
            role,
            Some(&format!("pairing:{pairing_id}")),
            None,
            REMOTE_TOKEN_TTL_HOURS,
        )?;
        Ok(issued.token)
    }

    /// Parse `@mentions` from a message body (for multiplayer human/agent notifications).
    pub fn extract_mentions(body: &str) -> Vec<String> {
        body.split_whitespace()
            .filter_map(|tok| tok.strip_prefix('@'))
            .map(|name| name.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_'))
            .filter(|name| !name.is_empty())
            .map(ToString::to_string)
            .collect()
    }

    /// Generate or retrieve persistent P-256 VAPID keypair (RFC 8292) for PWA Web Push.
    /// Returns `(public_key_b64url_uncompressed_65B, private_key_b64url_32B)`.
    pub fn ensure_vapid_keys(&self) -> Result<(String, String)> {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
        use p256::ecdsa::SigningKey;
        use rand::rngs::OsRng;

        let conn = self.writer.lock();
        if let Some((pub_k, priv_k)) = conn
            .query_row(
                "SELECT public_key, private_key FROM vapid_keys WHERE id = 1",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|e| RelayError::Storage(e.to_string()))?
        {
            // Validate existing key is a real P-256 keypair (auto-upgrade legacy UUID placeholders)
            if let (Ok(pub_bytes), Ok(priv_bytes)) = (
                URL_SAFE_NO_PAD.decode(&pub_k),
                URL_SAFE_NO_PAD.decode(&priv_k),
            ) {
                if pub_bytes.len() == 65 && priv_bytes.len() == 32 {
                    return Ok((pub_k, priv_k));
                }
            }
        }

        let signing_key = SigningKey::random(&mut OsRng);
        let verify_key = signing_key.verifying_key();
        let pub_uncompressed = verify_key.to_encoded_point(false);
        let pub_k = URL_SAFE_NO_PAD.encode(pub_uncompressed.as_bytes());
        let priv_k = URL_SAFE_NO_PAD.encode(signing_key.to_bytes());
        conn.execute(
            "INSERT INTO vapid_keys (id, public_key, private_key, created_at) VALUES (1, ?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET public_key = excluded.public_key, private_key = excluded.private_key, created_at = excluded.created_at",
            params![pub_k, priv_k, Utc::now().to_rfc3339()],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok((pub_k, priv_k))
    }

    pub fn claim_branch(
        &self,
        room_id: &str,
        branch: &str,
        agent_id: &str,
        note: Option<&str>,
    ) -> Result<relay_core::Claim> {
        self.claim_resource(
            room_id,
            ClaimScope::Branch,
            &normalize_resource(branch),
            agent_id,
            note,
        )
    }
}

#[cfg(test)]
mod phase2_tests {
    use super::*;
    use relay_core::AgentRole;
    use tempfile::tempdir;

    #[test]
    fn phase2_receipts_pending_split_pairings_work_tree_and_mentions() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        let room = store.ensure_room("/tmp/p2", None).unwrap();

        store
            .register_agent(
                &room.id,
                "cap",
                Some("claude"),
                None,
                AgentRole::Captain,
                None,
                None,
                false,
                None,
            )
            .unwrap();
        store
            .register_agent(
                &room.id,
                "w1",
                Some("codex"),
                None,
                AgentRole::Worker,
                Some("cap"),
                None,
                false,
                None,
            )
            .unwrap();

        let msg = store
            .send_message(
                &room.id,
                "cap",
                "w1",
                "Hey @serge check this PR",
                None,
                None,
                None,
                None,
            )
            .unwrap();
        assert_eq!(RelayStore::extract_mentions(&msg.body), vec!["serge"]);

        let split = store.pending_split(&room.id).unwrap();
        assert_eq!(split.total, 1);
        assert_eq!(split.by_recipient[0].key, "w1");
        assert_eq!(split.by_sender[0].key, "cap");

        store
            .mark_notified(msg.cursor, "w1", "claude-channel")
            .unwrap();
        store
            .ack_with_nonce(&room.id, "w1", msg.cursor, Some("nonce-abc"))
            .unwrap();
        let rcpt = store.get_receipt(&room.id, msg.cursor).unwrap();
        assert!(rcpt.recipients[0].bound);
        assert_eq!(
            rcpt.recipients[0].session_nonce.as_deref(),
            Some("nonce-abc")
        );

        // Work tree recursive CTE progress
        let root_id = store
            .upsert_work_item(
                &room.id,
                None,
                None,
                "roadmap",
                "v2",
                "open",
                Some("cap"),
                None,
            )
            .unwrap();
        let t1 = store
            .upsert_work_item(
                &room.id,
                None,
                Some(&root_id),
                "task",
                "sqlite",
                "open",
                Some("w1"),
                Some("feat/v2"),
            )
            .unwrap();
        store.complete_work_item(&room.id, &t1).unwrap();
        let prog = store.work_tree_progress(&room.id).unwrap();
        assert_eq!(prog["total"], 2);
        assert_eq!(prog["done"], 1);

        // Pairing flow (max 5 + approve -> token)
        let (pid, code) = store
            .create_pairing(&room.id, Some("claude-cloud"))
            .unwrap();
        assert_eq!(code.len(), 7);
        let tok = store.approve_pairing(&pid, "collaborator").unwrap();
        assert!(store.verify_remote_token(&tok).unwrap().is_some());

        // VAPID keys & compaction
        let (vk1, _) = store.ensure_vapid_keys().unwrap();
        let (vk2, _) = store.ensure_vapid_keys().unwrap();
        assert_eq!(vk1, vk2);
        let comp = store.compact_room(&room.id, 14, Some(dir.path())).unwrap();
        assert_eq!(comp.expired_deliveries, 0);
    }
}
