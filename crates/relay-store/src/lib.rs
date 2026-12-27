pub mod group_commit;
pub mod ops_ext;
pub mod ops_parity;
pub mod ops_phase2;
pub mod schema;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use chrono::{DateTime, Utc};
use parking_lot::Mutex;
use relay_core::{
    normalize_resource, resources_overlap, Agent, AgentRole, AgentState, Claim, ClaimScope,
    HumanEscalation, Message, MessageKind, PendingBucket, RelayError, Result, Room, SandboxRecord,
    Urgency,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use uuid::Uuid;

const READ_POOL_SIZE: usize = 4;

/// High-throughput embedded SQLite (WAL) store for Agent Relay v2.
/// Uses a dedicated writer connection protected by a fast mutex (serialized writes, zero SQLITE_BUSY)
/// plus a 4-connection round-robin read-only WAL pool so concurrent reads never block writes.
fn parse_dt(s: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(s)
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

#[derive(Clone)]
pub struct RelayStore {
    db_path: PathBuf,
    writer: Arc<Mutex<Connection>>,
    readers: Arc<Vec<Mutex<Connection>>>,
    read_idx: Arc<AtomicUsize>,
}

/// Refuses a claim on a resource that overlaps one another agent holds.
pub(crate) fn refuse_claim_overlap(
    conn: &rusqlite::Connection,
    room_id: &str,
    scope: ClaimScope,
    resource: &str,
    agent_id: &str,
) -> Result<()> {
    let storage = |e: rusqlite::Error| RelayError::Storage(e.to_string());
    let mut stmt = conn
        .prepare_cached("SELECT resource, agent_id FROM claims WHERE room_id = ?1 AND scope = ?2")
        .map_err(storage)?;
    let existing = stmt
        .query_map(params![room_id, scope.as_str()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(storage)?;
    for row in existing {
        let (held, holder) = row.map_err(storage)?;
        if holder != agent_id && resources_overlap(resource, &held) {
            return Err(RelayError::ClaimConflict {
                resource: held,
                holder,
            });
        }
    }
    Ok(())
}

impl RelayStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::open_with_readers(path, READ_POOL_SIZE)
    }

    /// Lightweight single-connection open for short-lived CLI commands.
    /// Avoids opening 4 extra read-only WAL connections and skips DDL when schema is current.
    pub fn open_cli(path: impl AsRef<Path>) -> Result<Self> {
        Self::open_with_readers(path, 0)
    }

    pub fn open_with_readers(path: impl AsRef<Path>, reader_count: usize) -> Result<Self> {
        let db_path = path.as_ref().to_path_buf();
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| RelayError::Storage(format!("mkdir failed: {e}")))?;
        }
        let writer = Connection::open(&db_path)
            .map_err(|e| RelayError::Storage(format!("sqlite open failed: {e}")))?;

        let current_version: i32 = writer
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap_or(0);

        if current_version == schema::SCHEMA_VERSION {
            writer
                .execute_batch(schema::WRITER_PRAGMA_SQL)
                .map_err(|e| RelayError::Storage(format!("writer pragma failed: {e}")))?;
        } else {
            writer
                .execute_batch(schema::INIT_SQL)
                .map_err(|e| RelayError::Storage(format!("schema init failed: {e}")))?;
        }

        let mut readers = Vec::with_capacity(reader_count);
        for _ in 0..reader_count {
            let reader = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| RelayError::Storage(format!("reader open failed: {e}")))?;
            reader
                .execute_batch(schema::READER_PRAGMA_SQL)
                .map_err(|e| RelayError::Storage(format!("reader pragma failed: {e}")))?;
            readers.push(Mutex::new(reader));
        }

        Ok(Self {
            db_path,
            writer: Arc::new(Mutex::new(writer)),
            readers: Arc::new(readers),
            read_idx: Arc::new(AtomicUsize::new(0)),
        })
    }

    fn reader(&self) -> parking_lot::MutexGuard<'_, Connection> {
        if self.readers.is_empty() {
            return self.writer.lock();
        }
        let idx = self.read_idx.fetch_add(1, Ordering::Relaxed) % self.readers.len();
        self.readers[idx].lock()
    }

    pub fn ensure_room(&self, project_path: &str, group_id: Option<&str>) -> Result<Room> {
        // Fast read-only check avoids writer lock on every existing-room lookup
        {
            let rconn = self.reader();
            let mut stmt = rconn
                .prepare_cached(
                    "SELECT id, project_path, group_id, repo_common_dir, cursor, created_at
                     FROM rooms WHERE project_path = ?1",
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            if let Some(room) = stmt
                .query_row(params![project_path], |row| {
                    Ok(Room {
                        id: row.get(0)?,
                        project_path: row.get(1)?,
                        group_id: row.get(2)?,
                        repo_common_dir: row.get(3)?,
                        cursor: row.get(4)?,
                        created_at: parse_dt(&row.get::<_, String>(5)?),
                    })
                })
                .optional()
                .map_err(|e| RelayError::Storage(e.to_string()))?
            {
                return Ok(room);
            }
        }

        let conn = self.writer.lock();
        {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT id, project_path, group_id, repo_common_dir, cursor, created_at
                     FROM rooms WHERE project_path = ?1",
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            if let Some(room) = stmt
                .query_row(params![project_path], |row| {
                    Ok(Room {
                        id: row.get(0)?,
                        project_path: row.get(1)?,
                        group_id: row.get(2)?,
                        repo_common_dir: row.get(3)?,
                        cursor: row.get(4)?,
                        created_at: parse_dt(&row.get::<_, String>(5)?),
                    })
                })
                .optional()
                .map_err(|e| RelayError::Storage(e.to_string()))?
            {
                return Ok(room);
            }
        }

        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        conn.prepare_cached(
            "INSERT INTO rooms (id, project_path, group_id, cursor, created_at)
             VALUES (?1, ?2, ?3, 0, ?4)",
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?
        .execute(params![id, project_path, group_id, now_str])
        .map_err(|e| RelayError::Storage(e.to_string()))?;

        Ok(Room {
            id,
            project_path: project_path.to_string(),
            group_id: group_id.map(ToString::to_string),
            repo_common_dir: None,
            cursor: 0,
            created_at: now,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_agent(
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
    ) -> Result<Agent> {
        if agent_id.trim().is_empty() {
            return Err(RelayError::InvalidInput("agent_id cannot be empty".into()));
        }
        let conn = self.writer.lock();
        let now = Utc::now();
        let now_str = now.to_rfc3339();

        conn.prepare_cached(
            "INSERT INTO agents (
                room_id, agent_id, runner, session_id, state, role, parent_agent_id,
                node_id, ephemeral, status, registered_at, updated_at, status_at
            ) VALUES (?1, ?2, ?3, ?4, 'live', ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?10)
            ON CONFLICT(room_id, agent_id) DO UPDATE SET
                runner = COALESCE(excluded.runner, agents.runner),
                session_id = COALESCE(excluded.session_id, agents.session_id),
                state = 'live',
                role = excluded.role,
                parent_agent_id = COALESCE(excluded.parent_agent_id, agents.parent_agent_id),
                node_id = COALESCE(excluded.node_id, agents.node_id),
                ephemeral = excluded.ephemeral,
                status = COALESCE(excluded.status, agents.status),
                updated_at = excluded.updated_at,
                status_at = CASE WHEN excluded.status IS NOT NULL THEN excluded.status_at ELSE agents.status_at END",
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?
        .execute(params![
            room_id,
            agent_id,
            runner,
            session_id,
            role.as_str(),
            parent_agent_id,
            node_id,
            i32::from(ephemeral),
            status,
            now_str,
        ])
        .map_err(|e| RelayError::Storage(e.to_string()))?;

        let read_through: i64 = conn
            .prepare_cached(
                "SELECT read_through_cursor FROM agents WHERE room_id = ?1 AND agent_id = ?2",
            )
            .and_then(|mut s| s.query_row(params![room_id, agent_id], |r| r.get(0)))
            .unwrap_or(0);

        Ok(Agent {
            room_id: room_id.to_string(),
            agent_id: agent_id.to_string(),
            runner: runner.map(ToString::to_string),
            session_id: session_id.map(ToString::to_string),
            state: AgentState::Live,
            role,
            parent_agent_id: parent_agent_id.map(ToString::to_string),
            node_id: node_id.map(ToString::to_string),
            ephemeral,
            status: status.map(ToString::to_string),
            read_through_cursor: read_through,
            registered_at: now,
            updated_at: now,
        })
    }

    pub fn list_agents(&self, room_id: &str) -> Result<Vec<Agent>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare_cached(
                "SELECT room_id, agent_id, runner, session_id, state, role, parent_agent_id,
                        node_id, ephemeral, status, read_through_cursor, registered_at, updated_at
                 FROM agents WHERE room_id = ?1 ORDER BY updated_at DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |row| {
                Ok(Agent {
                    room_id: row.get(0)?,
                    agent_id: row.get(1)?,
                    runner: row.get(2)?,
                    session_id: row.get(3)?,
                    state: AgentState::parse(&row.get::<_, String>(4)?),
                    role: AgentRole::parse(&row.get::<_, String>(5)?),
                    parent_agent_id: row.get(6)?,
                    node_id: row.get(7)?,
                    ephemeral: row.get::<_, i32>(8)? != 0,
                    status: row.get(9)?,
                    read_through_cursor: row.get(10)?,
                    registered_at: parse_dt(&row.get::<_, String>(11)?),
                    updated_at: parse_dt(&row.get::<_, String>(12)?),
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn send_message(
        &self,
        room_id: &str,
        from_agent: &str,
        to_target: &str,
        body: &str,
        summary: Option<&str>,
        message_id: Option<&str>,
        reply_to: Option<&str>,
        cloud_json: Option<&Value>,
    ) -> Result<Message> {
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        let has_explicit_id = message_id.is_some();
        let msg_id = message_id
            .map(ToString::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        // Idempotent message_id check (only needed when caller supplies an explicit message_id)
        if has_explicit_id {
            let mut dup_stmt = tx
                .prepare_cached(
                    "SELECT cursor, room_id, message_id, from_agent, to_target, kind, summary, body, reply_to, cloud_json, created_at
                     FROM messages WHERE message_id = ?1",
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            if let Some(existing) = dup_stmt
                .query_row(params![msg_id], |row| {
                    let kind_str: String = row.get(5)?;
                    let cloud_str: Option<String> = row.get(9)?;
                    Ok(Message {
                        cursor: row.get(0)?,
                        room_id: row.get(1)?,
                        message_id: row.get(2)?,
                        from_agent: row.get(3)?,
                        to_target: row.get(4)?,
                        kind: if kind_str == "broadcast" {
                            MessageKind::Broadcast
                        } else {
                            MessageKind::Direct
                        },
                        summary: row.get(6)?,
                        body: row.get(7)?,
                        reply_to: row.get(8)?,
                        cloud_json: cloud_str.and_then(|s| serde_json::from_str(&s).ok()),
                        created_at: parse_dt(&row.get::<_, String>(10)?),
                    })
                })
                .optional()
                .map_err(|e| RelayError::Storage(e.to_string()))?
            {
                // The same sender sending again gets its message back. Anyone else learns nothing about it.
                if existing.room_id != room_id || existing.from_agent != from_agent {
                    return Err(RelayError::InvalidInput(
                        "this message id is already used".into(),
                    ));
                }
                return Ok(existing);
            }
        }

        let is_broadcast = to_target == "*" || to_target == "*all";
        let kind = if is_broadcast {
            MessageKind::Broadcast
        } else {
            MessageKind::Direct
        };
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let cloud_str = cloud_json.map(|v| v.to_string());

        tx.prepare_cached(
            "INSERT INTO messages (room_id, message_id, from_agent, to_target, kind, summary, body, reply_to, cloud_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?
        .execute(params![
            room_id,
            msg_id,
            from_agent,
            to_target,
            kind.as_str(),
            summary,
            body,
            reply_to,
            cloud_str,
            now_str
        ])
        .map_err(|e| RelayError::Storage(e.to_string()))?;

        let cursor = tx.last_insert_rowid();

        // Direct messages insert a single delivery row; broadcasts fan out only to live agents (Schema 2 hygiene)
        if !is_broadcast {
            tx.prepare_cached(
                "INSERT OR IGNORE INTO deliveries (cursor, room_id, agent_id, cloud_json)
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .execute(params![cursor, room_id, to_target, cloud_str])
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        } else if to_target == "*" {
            tx.prepare_cached(
                "INSERT OR IGNORE INTO deliveries (cursor, room_id, agent_id, cloud_json)
                 SELECT ?1, ?2, agent_id, ?3 FROM agents
                 WHERE room_id = ?2 AND state = 'live' AND agent_id != ?4",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .execute(params![cursor, room_id, cloud_str, from_agent])
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        } else {
            tx.prepare_cached(
                "INSERT OR IGNORE INTO deliveries (cursor, room_id, agent_id, cloud_json)
                 SELECT ?1, ?2, agent_id, ?3 FROM agents
                 WHERE room_id = ?2 AND state != 'retired' AND agent_id != ?4",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .execute(params![cursor, room_id, cloud_str, from_agent])
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        }

        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        Ok(Message {
            cursor,
            room_id: room_id.to_string(),
            message_id: msg_id,
            from_agent: from_agent.to_string(),
            to_target: to_target.to_string(),
            kind,
            summary: summary.map(ToString::to_string),
            body: body.to_string(),
            reply_to: reply_to.map(ToString::to_string),
            cloud_json: cloud_json.cloned(),
            created_at: now,
        })
    }

    /// Pure read-only inbox query on the WAL reader pool (never acquires the writer lock).
    /// Returns `(messages, Option<max_cursor_needing_delivered_at>)`.
    pub fn fetch_inbox_readonly(
        &self,
        room_id: &str,
        agent_id: &str,
        limit: i64,
    ) -> Result<(Vec<Message>, Option<i64>)> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare_cached(
                "SELECT m.cursor, m.room_id, m.message_id, m.from_agent, m.to_target, m.kind,
                        m.summary, m.body, m.reply_to, m.cloud_json, m.created_at, d.delivered_at
                 FROM deliveries d
                 JOIN messages m ON m.cursor = d.cursor
                 WHERE d.room_id = ?1 AND d.agent_id = ?2 AND d.acked_at IS NULL
                 ORDER BY d.cursor ASC
                 LIMIT ?3",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        let rows = stmt
            .query_map(params![room_id, agent_id, limit], |row| {
                let kind_str: String = row.get(5)?;
                let cloud_str: Option<String> = row.get(9)?;
                let delivered_at: Option<String> = row.get(11)?;
                Ok((
                    Message {
                        cursor: row.get(0)?,
                        room_id: row.get(1)?,
                        message_id: row.get(2)?,
                        from_agent: row.get(3)?,
                        to_target: row.get(4)?,
                        kind: if kind_str == "broadcast" {
                            MessageKind::Broadcast
                        } else {
                            MessageKind::Direct
                        },
                        summary: row.get(6)?,
                        body: row.get(7)?,
                        reply_to: row.get(8)?,
                        cloud_json: cloud_str.and_then(|s| serde_json::from_str(&s).ok()),
                        created_at: parse_dt(&row.get::<_, String>(10)?),
                    },
                    delivered_at.is_none(),
                ))
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        let mut messages = Vec::new();
        let mut max_unstamped: Option<i64> = None;
        for row in rows {
            let (msg, needs_stamp) = row.map_err(|e| RelayError::Storage(e.to_string()))?;
            if needs_stamp {
                max_unstamped = Some(msg.cursor);
            }
            messages.push(msg);
        }
        Ok((messages, max_unstamped))
    }

    pub fn fetch_inbox(&self, room_id: &str, agent_id: &str, limit: i64) -> Result<Vec<Message>> {
        let (messages, max_unstamped) = self.fetch_inbox_readonly(room_id, agent_id, limit)?;
        if let Some(through) = max_unstamped {
            let now_str = Utc::now().to_rfc3339();
            let conn = self.writer.lock();
            conn.prepare_cached(
                "UPDATE deliveries SET delivered_at = ?1
                 WHERE room_id = ?2 AND agent_id = ?3 AND cursor <= ?4 AND acked_at IS NULL AND delivered_at IS NULL",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .execute(params![now_str, room_id, agent_id, through])
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        }
        Ok(messages)
    }

    pub fn ack_through(&self, room_id: &str, agent_id: &str, through_cursor: i64) -> Result<usize> {
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let now_str = Utc::now().to_rfc3339();
        let changed = tx
            .prepare_cached(
                "UPDATE deliveries
                 SET acked_at = ?1, delivered_at = COALESCE(delivered_at, ?1)
                 WHERE room_id = ?2 AND agent_id = ?3 AND cursor <= ?4 AND acked_at IS NULL",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .execute(params![now_str, room_id, agent_id, through_cursor])
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        tx.prepare_cached(
            "UPDATE agents
             SET read_through_cursor = MAX(read_through_cursor, ?1), read_through_at = ?2, updated_at = ?2
             WHERE room_id = ?3 AND agent_id = ?4",
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?
        .execute(params![through_cursor, now_str, room_id, agent_id])
        .map_err(|e| RelayError::Storage(e.to_string()))?;

        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(changed)
    }

    /// O(log N) SQL-aggregated pending backlog breakdown via partial index `idx_deliveries_pending`.
    pub fn pending_by_recipient(&self, room_id: &str) -> Result<Vec<PendingBucket>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare_cached(
                "SELECT agent_id, COUNT(*) as cnt
                 FROM deliveries
                 WHERE room_id = ?1 AND acked_at IS NULL
                 GROUP BY agent_id
                 ORDER BY cnt DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |row| {
                Ok(PendingBucket {
                    key: row.get(0)?,
                    count: row.get(1)?,
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn claim_resource(
        &self,
        room_id: &str,
        scope: ClaimScope,
        resource: &str,
        agent_id: &str,
        note: Option<&str>,
    ) -> Result<Claim> {
        let norm = normalize_resource(resource);
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        refuse_claim_overlap(&tx, room_id, scope, &norm, agent_id)?;

        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        tx.prepare_cached(
            "INSERT INTO claims (id, scope, room_id, resource, agent_id, note, claimed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(room_id, scope, resource) DO UPDATE SET
                note = COALESCE(excluded.note, claims.note),
                claimed_at = excluded.claimed_at",
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?
        .execute(params![
            id,
            scope.as_str(),
            room_id,
            norm,
            agent_id,
            note,
            now_str
        ])
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        Ok(Claim {
            id,
            scope,
            room_id: room_id.to_string(),
            repo_key: None,
            resource: norm,
            agent_id: agent_id.to_string(),
            note: note.map(ToString::to_string),
            claimed_at: now,
        })
    }

    pub fn release_resource(
        &self,
        room_id: &str,
        scope: ClaimScope,
        resource: &str,
        agent_id: &str,
        force: bool,
    ) -> Result<bool> {
        let norm = normalize_resource(resource);
        let conn = self.writer.lock();
        let rows = if force {
            conn.prepare_cached(
                "DELETE FROM claims WHERE room_id = ?1 AND scope = ?2 AND resource = ?3",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .execute(params![room_id, scope.as_str(), norm])
        } else {
            conn.prepare_cached(
                "DELETE FROM claims WHERE room_id = ?1 AND scope = ?2 AND resource = ?3 AND agent_id = ?4",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .execute(params![room_id, scope.as_str(), norm, agent_id])
        }
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(rows > 0)
    }

    pub fn ask_human(
        &self,
        room_id: &str,
        from_agent: &str,
        urgency: Urgency,
        title: &str,
        body: &str,
        choices: &[String],
    ) -> Result<HumanEscalation> {
        let conn = self.writer.lock();
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let choices_json = serde_json::to_string(choices).unwrap_or_else(|_| "[]".into());
        conn.execute(
            "INSERT INTO human_inbox (id, room_id, from_agent, urgency, title, body, choices_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, room_id, from_agent, urgency.as_str(), title, body, choices_json, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;

        Ok(HumanEscalation {
            id,
            room_id: room_id.to_string(),
            from_agent: from_agent.to_string(),
            urgency,
            title: title.to_string(),
            body: body.to_string(),
            choices: choices.to_vec(),
            response_text: None,
            responded_by: None,
            responded_at: None,
            created_at: now,
        })
    }

    pub fn respond_human(&self, id: &str, responded_by: &str, response_text: &str) -> Result<bool> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        let n = conn
            .execute(
                "UPDATE human_inbox SET response_text = ?1, responded_by = ?2, responded_at = ?3
                 WHERE id = ?4 AND responded_at IS NULL",
                params![response_text, responded_by, now_str, id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(n > 0)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_sandbox(
        &self,
        id: &str,
        room_id: &str,
        spawned_by: &str,
        tier: &str,
        instance_type: &str,
        state: &str,
        snapshot_id: Option<&str>,
        endpoint_url: Option<&str>,
    ) -> Result<SandboxRecord> {
        self.write_sandbox(
            id,
            room_id,
            spawned_by,
            tier,
            instance_type,
            state,
            snapshot_id,
            endpoint_url,
            false,
        )
    }

    /// With `owner_only`, a sandbox that another agent started stays as it is. The rule is part of the
    /// write, so two first calls with one id cannot both pass it.
    #[allow(clippy::too_many_arguments)]
    pub fn write_sandbox(
        &self,
        id: &str,
        room_id: &str,
        spawned_by: &str,
        tier: &str,
        instance_type: &str,
        state: &str,
        snapshot_id: Option<&str>,
        endpoint_url: Option<&str>,
        owner_only: bool,
    ) -> Result<SandboxRecord> {
        let conn = self.writer.lock();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let written = conn.execute(
            "INSERT INTO sandboxes (id, room_id, spawned_by, tier, instance_type, state, snapshot_id, endpoint_url, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
             ON CONFLICT(id) DO UPDATE SET
                state = excluded.state,
                snapshot_id = COALESCE(excluded.snapshot_id, sandboxes.snapshot_id),
                endpoint_url = COALESCE(excluded.endpoint_url, sandboxes.endpoint_url),
                updated_at = excluded.updated_at
             WHERE sandboxes.room_id = excluded.room_id
               AND (?10 = 0 OR sandboxes.spawned_by = excluded.spawned_by)",
            params![id, room_id, spawned_by, tier, instance_type, state, snapshot_id, endpoint_url, now_str, owner_only],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        if written == 0 {
            return Err(RelayError::Unauthorized(format!(
                "sandbox '{id}' belongs to another agent or project"
            )));
        }

        Ok(SandboxRecord {
            id: id.to_string(),
            room_id: room_id.to_string(),
            spawned_by: spawned_by.to_string(),
            tier: tier.to_string(),
            instance_type: instance_type.to_string(),
            state: state.to_string(),
            snapshot_id: snapshot_id.map(ToString::to_string),
            endpoint_url: endpoint_url.map(ToString::to_string),
            created_at: now,
            updated_at: now,
        })
    }

    /// Non-destructive migration of legacy v0.9 `state.json` into SQLite WAL.
    pub fn migrate_from_v1_json(
        &self,
        state_json_path: impl AsRef<Path>,
    ) -> Result<(usize, usize)> {
        let raw = std::fs::read_to_string(state_json_path.as_ref())
            .map_err(|e| RelayError::Storage(format!("read state.json failed: {e}")))?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| RelayError::InvalidInput(format!("invalid state.json: {e}")))?;

        let mut imported_rooms = 0usize;
        let mut imported_msgs = 0usize;

        if let Some(projects) = parsed.get("projects").and_then(|v| v.as_object()) {
            for (proj_path, proj_val) in projects {
                let room = self.ensure_room(proj_path, None)?;
                imported_rooms += 1;

                if let Some(agents) = proj_val.get("agents").and_then(|v| v.as_object()) {
                    for (agent_id, agent_val) in agents {
                        let runner = agent_val.get("runner").and_then(|v| v.as_str());
                        let status = agent_val.get("status").and_then(|v| v.as_str());
                        let _ = self.register_agent(
                            &room.id,
                            agent_id,
                            runner,
                            None,
                            AgentRole::Worker,
                            None,
                            None,
                            false,
                            status,
                        );
                    }
                }

                if let Some(messages) = proj_val.get("messages").and_then(|v| v.as_array()) {
                    for msg in messages {
                        let from = msg
                            .get("from")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown");
                        let to = msg.get("to").and_then(|v| v.as_str()).unwrap_or("*");
                        let body = msg.get("body").and_then(|v| v.as_str()).unwrap_or("");
                        let summary = msg.get("summary").and_then(|v| v.as_str());
                        let mid = msg.get("id").and_then(|v| v.as_str());
                        let _ =
                            self.send_message(&room.id, from, to, body, summary, mid, None, None)?;
                        imported_msgs += 1;
                    }
                }
            }
        }

        Ok((imported_rooms, imported_msgs))
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn full_coordination_lifecycle_works() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        let room = store.ensure_room("/tmp/demo-repo", None).unwrap();

        store
            .register_agent(
                &room.id,
                "captain",
                Some("claude"),
                None,
                AgentRole::Captain,
                None,
                None,
                false,
                Some("orchestrating"),
            )
            .unwrap();
        store
            .register_agent(
                &room.id,
                "worker-1",
                Some("codex"),
                None,
                AgentRole::Worker,
                Some("captain"),
                None,
                false,
                Some("coding"),
            )
            .unwrap();

        let msg = store
            .send_message(
                &room.id,
                "captain",
                "worker-1",
                "Implement SQLite store",
                Some("task"),
                None,
                None,
                None,
            )
            .unwrap();
        let inbox = store.fetch_inbox(&room.id, "worker-1", 50).unwrap();
        assert_eq!(inbox.len(), 1);
        assert_eq!(inbox[0].cursor, msg.cursor);

        let pending = store.pending_by_recipient(&room.id).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].count, 1);

        let acked = store.ack_through(&room.id, "worker-1", msg.cursor).unwrap();
        assert_eq!(acked, 1);
        assert!(store.pending_by_recipient(&room.id).unwrap().is_empty());

        store
            .claim_resource(
                &room.id,
                ClaimScope::Project,
                "crates/relay-store",
                "worker-1",
                Some("editing"),
            )
            .unwrap();
        let conflict = store.claim_resource(
            &room.id,
            ClaimScope::Project,
            "crates/relay-store/src/lib.rs",
            "captain",
            None,
        );
        assert!(matches!(conflict, Err(RelayError::ClaimConflict { .. })));

        let esc = store
            .ask_human(
                &room.id,
                "captain",
                Urgency::Decision,
                "Deploy to Cloudflare?",
                "Ready for Team RoomDO",
                &["Yes".into(), "No".into()],
            )
            .unwrap();
        assert!(store.respond_human(&esc.id, "serge", "Yes").unwrap());
    }
}
