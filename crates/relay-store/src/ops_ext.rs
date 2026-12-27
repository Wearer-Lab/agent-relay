use chrono::{DateTime, Utc};
use relay_core::{
    normalize_resource, roadmap::parse_markdown_roadmap, security::verify_token_constant_time,
    sha256_hex, AgentState, Claim, ClaimScope, HumanEscalation, Message, MessageKind, RelayError,
    Result, SandboxRecord, Urgency,
};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{parse_dt, RelayStore};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Handoff {
    pub id: String,
    pub room_id: String,
    pub from_agent: String,
    pub to_agent: String,
    pub resources: Vec<String>,
    pub reason: Option<String>,
    pub state: String,
    pub responded_by: Option<String>,
    pub responded_at: Option<DateTime<Utc>>,
    pub requested_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkItem {
    pub id: String,
    pub room_id: String,
    pub parent_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub state: String,
    pub owner: Option<String>,
    pub priority: Option<String>,
    pub labels: Vec<String>,
    pub sort_order: i64,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bulletin {
    pub room_id: String,
    pub body: String,
    pub author: String,
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FleetNode {
    pub node_id: String,
    pub hostname: String,
    pub platform: String,
    pub last_seen_at: DateTime<Utc>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub id: i64,
    pub room_id: Option<String>,
    pub actor: String,
    pub action: String,
    pub target: Option<String>,
    pub details: Option<Value>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifiedToken {
    pub room_id: String,
    pub agent_id: Option<String>,
    pub role: String,
    /// The project the token was issued for. A remote call always runs here.
    pub project_path: String,
}

/// What a token may do: write as its agent, read only, or join another machine to the fleet.
pub const REMOTE_TOKEN_ROLES: &[&str] = &["collaborator", "observer", "fleet"];

/// How long a remote token works when nobody says otherwise.
pub const REMOTE_TOKEN_TTL_HOURS: i64 = 24;
const REMOTE_TOKEN_MAX_TTL_HOURS: i64 = 24 * 365;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedToken {
    pub token: String,
    pub agent_id: Option<String>,
    pub expires_at: DateTime<Utc>,
}

/// A stored expiry that cannot be read counts as expired. A token stored without one never expires.
pub(crate) fn token_expired(expires_at: Option<&str>) -> bool {
    expires_at.is_some_and(|raw| {
        DateTime::parse_from_rfc3339(raw).map_or(true, |at| at.with_timezone(&Utc) <= Utc::now())
    })
}

impl RelayStore {
    pub fn leave_or_retire(&self, room_id: &str, agent_id: &str, retire: bool) -> Result<bool> {
        let conn = self.writer.lock();
        let target_state = if retire {
            AgentState::Retired.as_str()
        } else {
            AgentState::Dormant.as_str()
        };
        let now_str = Utc::now().to_rfc3339();
        let changed = conn
            .execute(
                "UPDATE agents SET state = ?1, updated_at = ?2 WHERE room_id = ?3 AND agent_id = ?4",
                params![target_state, now_str, room_id, agent_id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(changed > 0)
    }

    /// Prunes retired/ephemeral agents that hold NO claims, NO pending handoffs, and NO open work items.
    pub fn prune_safe(&self, room_id: &str) -> Result<usize> {
        let conn = self.writer.lock();
        let deleted = conn
            .execute(
                "DELETE FROM agents
                 WHERE room_id = ?1
                   AND (state = 'retired' OR ephemeral = 1)
                   AND agent_id NOT IN (SELECT agent_id FROM claims WHERE room_id = ?1)
                   AND agent_id NOT IN (SELECT from_agent FROM handoffs WHERE room_id = ?1 AND state = 'pending')
                   AND agent_id NOT IN (SELECT to_agent FROM handoffs WHERE room_id = ?1 AND state = 'pending')
                   AND agent_id NOT IN (SELECT owner FROM work_items WHERE room_id = ?1 AND owner IS NOT NULL AND state != 'done')",
                params![room_id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(deleted)
    }

    pub fn message_history(&self, room_id: &str, limit: i64) -> Result<Vec<Message>> {
        self.message_history_visible_to(room_id, None, limit)
    }

    /// Room history. With an agent, only broadcasts and the messages that agent sent or received. An
    /// empty agent is nobody yet: it reads broadcasts, not the messages stored with an empty name.
    pub fn message_history_visible_to(
        &self,
        room_id: &str,
        agent_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<Message>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT cursor, room_id, message_id, from_agent, to_target, kind,
                        summary, body, reply_to, cloud_json, created_at
                 FROM messages
                 WHERE room_id = ?1
                   AND (?3 IS NULL OR kind = 'broadcast'
                        OR (?3 <> '' AND (from_agent = ?3 OR to_target = ?3)))
                 ORDER BY cursor DESC LIMIT ?2",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id, limit, agent_id], |row| {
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
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        out.reverse();
        Ok(out)
    }

    pub fn list_claims(&self, room_id: &str) -> Result<Vec<Claim>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT id, scope, room_id, repo_key, resource, agent_id, note, claimed_at
                 FROM claims WHERE room_id = ?1 ORDER BY claimed_at ASC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |row| {
                Ok(Claim {
                    id: row.get(0)?,
                    scope: ClaimScope::parse(&row.get::<_, String>(1)?),
                    room_id: row.get(2)?,
                    repo_key: row.get(3)?,
                    resource: row.get(4)?,
                    agent_id: row.get(5)?,
                    note: row.get(6)?,
                    claimed_at: parse_dt(&row.get::<_, String>(7)?),
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    /// Atomically narrows a parent directory claim to a specific child path.
    pub fn claim_narrow(
        &self,
        room_id: &str,
        scope: ClaimScope,
        parent_resource: &str,
        child_resource: &str,
        agent_id: &str,
    ) -> Result<Claim> {
        let parent_norm = normalize_resource(parent_resource);
        let child_norm = normalize_resource(child_resource);
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        crate::refuse_claim_overlap(&tx, room_id, scope, &child_norm, agent_id)?;
        let removed = tx
            .execute(
                "DELETE FROM claims WHERE room_id = ?1 AND scope = ?2 AND resource = ?3 AND agent_id = ?4",
                params![room_id, scope.as_str(), parent_norm, agent_id],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        if removed == 0 {
            return Err(RelayError::NotFound(format!(
                "parent claim '{parent_norm}' not held by '{agent_id}'"
            )));
        }
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        tx.execute(
            "INSERT INTO claims (id, scope, room_id, resource, agent_id, claimed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, scope.as_str(), room_id, child_norm, agent_id, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        Ok(Claim {
            id,
            scope,
            room_id: room_id.to_string(),
            repo_key: None,
            resource: child_norm,
            agent_id: agent_id.to_string(),
            note: None,
            claimed_at: now,
        })
    }

    pub fn request_handoff(
        &self,
        room_id: &str,
        from_agent: &str,
        to_agent: &str,
        resources: &[String],
        reason: Option<&str>,
    ) -> Result<Handoff> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let norm_resources: Vec<String> = resources.iter().map(|r| normalize_resource(r)).collect();
        let res_json = serde_json::to_string(&norm_resources).unwrap_or_else(|_| "[]".into());
        let conn = self.writer.lock();
        conn.execute(
            "INSERT INTO handoffs (id, room_id, from_agent, to_agent, resources_json, reason, state, requested_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7)",
            params![id, room_id, from_agent, to_agent, res_json, reason, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(Handoff {
            id,
            room_id: room_id.to_string(),
            from_agent: from_agent.to_string(),
            to_agent: to_agent.to_string(),
            resources: norm_resources,
            reason: reason.map(ToString::to_string),
            state: "pending".into(),
            responded_by: None,
            responded_at: None,
            requested_at: now,
        })
    }

    /// Direction-locked handoff response: only `to_agent` can accept/reject; accept atomically transfers claims.
    pub fn respond_handoff(
        &self,
        handoff_id: &str,
        responder: &str,
        accept: bool,
    ) -> Result<Handoff> {
        self.answer_handoff(handoff_id, responder, accept, false)
    }

    /// With `project_only`, accepting moves project claims and leaves machine-wide claims where they are.
    pub fn answer_handoff(
        &self,
        handoff_id: &str,
        responder: &str,
        accept: bool,
        project_only: bool,
    ) -> Result<Handoff> {
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let (room_id, from_agent, to_agent, res_json, reason, state, req_at): (
            String,
            String,
            String,
            String,
            Option<String>,
            String,
            String,
        ) = tx
            .query_row(
                "SELECT room_id, from_agent, to_agent, resources_json, reason, state, requested_at
                 FROM handoffs WHERE id = ?1",
                params![handoff_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| RelayError::Storage(e.to_string()))?
            .ok_or_else(|| RelayError::NotFound(format!("handoff '{handoff_id}' not found")))?;

        if state != "pending" {
            return Err(RelayError::HandoffConflict(format!(
                "handoff already in state '{state}'"
            )));
        }
        if responder != to_agent {
            return Err(RelayError::HandoffConflict(format!(
                "only recipient '{to_agent}' may respond to handoff"
            )));
        }

        let resources: Vec<String> = serde_json::from_str(&res_json).unwrap_or_default();
        let new_state = if accept { "accepted" } else { "rejected" };
        let now = Utc::now();
        let now_str = now.to_rfc3339();

        if accept {
            for res in &resources {
                tx.execute(
                    "UPDATE claims
                     SET agent_id = ?1, transferred_from = ?2, transferred_at = ?3
                     WHERE room_id = ?4 AND resource = ?5 AND agent_id = ?2
                       AND (?6 = 0 OR scope = 'project')",
                    params![to_agent, from_agent, now_str, room_id, res, project_only],
                )
                .map_err(|e| RelayError::Storage(e.to_string()))?;
            }
        }

        tx.execute(
            "UPDATE handoffs SET state = ?1, responded_by = ?2, responded_at = ?3 WHERE id = ?4",
            params![new_state, responder, now_str, handoff_id],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;

        Ok(Handoff {
            id: handoff_id.to_string(),
            room_id,
            from_agent,
            to_agent,
            resources,
            reason,
            state: new_state.into(),
            responded_by: Some(responder.to_string()),
            responded_at: Some(now),
            requested_at: parse_dt(&req_at),
        })
    }

    pub fn import_markdown_roadmap(&self, room_id: &str, markdown: &str) -> Result<usize> {
        let parsed = parse_markdown_roadmap(markdown);
        let mut conn = self.writer.lock();
        let tx = conn
            .transaction()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let now_str = Utc::now().to_rfc3339();
        let mut id_map = std::collections::HashMap::<String, String>::new();

        for item in &parsed {
            let real_id = Uuid::new_v4().to_string();
            let parent_real = item
                .parent_temp_id
                .as_ref()
                .and_then(|p| id_map.get(p))
                .cloned();
            let labels_json = serde_json::to_string(&item.labels).unwrap_or_else(|_| "[]".into());
            tx.execute(
                "INSERT INTO work_items (id, room_id, parent_id, kind, title, state, priority, labels_json, sort_order, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
                params![
                    real_id,
                    room_id,
                    parent_real,
                    item.kind,
                    item.title,
                    item.state,
                    item.priority,
                    labels_json,
                    item.sort_order,
                    now_str
                ],
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
            id_map.insert(item.temp_id.clone(), real_id);
        }
        tx.commit()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(parsed.len())
    }

    pub fn list_work_items(&self, room_id: &str) -> Result<Vec<WorkItem>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT id, room_id, parent_id, kind, title, state, owner, priority, labels_json, sort_order, branch
                 FROM work_items WHERE room_id = ?1 ORDER BY sort_order ASC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                let labels_str: Option<String> = r.get(8)?;
                Ok(WorkItem {
                    id: r.get(0)?,
                    room_id: r.get(1)?,
                    parent_id: r.get(2)?,
                    kind: r.get(3)?,
                    title: r.get(4)?,
                    state: r.get(5)?,
                    owner: r.get(6)?,
                    priority: r.get(7)?,
                    labels: labels_str
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default(),
                    sort_order: r.get(9)?,
                    branch: r.get(10)?,
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn set_bulletin(&self, room_id: &str, author: &str, body: &str) -> Result<Bulletin> {
        let conn = self.writer.lock();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        conn.execute(
            "INSERT INTO bulletins (room_id, body, author, revision, updated_at)
             VALUES (?1, ?2, ?3, 1, ?4)
             ON CONFLICT(room_id) DO UPDATE SET
                body = excluded.body,
                author = excluded.author,
                revision = bulletins.revision + 1,
                updated_at = excluded.updated_at",
            params![room_id, body, author, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        let revision: i64 = conn
            .query_row(
                "SELECT revision FROM bulletins WHERE room_id = ?1",
                params![room_id],
                |r| r.get(0),
            )
            .unwrap_or(1);
        Ok(Bulletin {
            room_id: room_id.to_string(),
            body: body.to_string(),
            author: author.to_string(),
            revision,
            updated_at: now,
        })
    }

    pub fn get_bulletin(&self, room_id: &str) -> Result<Option<Bulletin>> {
        let conn = self.reader();
        conn.query_row(
            "SELECT room_id, body, author, revision, updated_at FROM bulletins WHERE room_id = ?1",
            params![room_id],
            |r| {
                Ok(Bulletin {
                    room_id: r.get(0)?,
                    body: r.get(1)?,
                    author: r.get(2)?,
                    revision: r.get(3)?,
                    updated_at: parse_dt(&r.get::<_, String>(4)?),
                })
            },
        )
        .optional()
        .map_err(|e| RelayError::Storage(e.to_string()))
    }

    pub fn list_human_inbox(&self, room_id: &str, only_open: bool) -> Result<Vec<HumanEscalation>> {
        let conn = self.reader();
        let sql = if only_open {
            "SELECT id, room_id, from_agent, urgency, title, body, choices_json, response_text, responded_by, responded_at, created_at
             FROM human_inbox WHERE room_id = ?1 AND responded_at IS NULL ORDER BY created_at DESC"
        } else {
            "SELECT id, room_id, from_agent, urgency, title, body, choices_json, response_text, responded_by, responded_at, created_at
             FROM human_inbox WHERE room_id = ?1 ORDER BY created_at DESC"
        };
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                let choices_str: Option<String> = r.get(6)?;
                let resp_at: Option<String> = r.get(9)?;
                Ok(HumanEscalation {
                    id: r.get(0)?,
                    room_id: r.get(1)?,
                    from_agent: r.get(2)?,
                    urgency: Urgency::parse(&r.get::<_, String>(3)?),
                    title: r.get(4)?,
                    body: r.get(5)?,
                    choices: choices_str
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default(),
                    response_text: r.get(7)?,
                    responded_by: r.get(8)?,
                    responded_at: resp_at.map(|s| parse_dt(&s)),
                    created_at: parse_dt(&r.get::<_, String>(10)?),
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn list_sandboxes(&self, room_id: &str) -> Result<Vec<SandboxRecord>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare(
                "SELECT id, room_id, spawned_by, tier, instance_type, state, snapshot_id, endpoint_url, created_at, updated_at
                 FROM sandboxes WHERE room_id = ?1 ORDER BY updated_at DESC",
            )
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map(params![room_id], |r| {
                Ok(SandboxRecord {
                    id: r.get(0)?,
                    room_id: r.get(1)?,
                    spawned_by: r.get(2)?,
                    tier: r.get(3)?,
                    instance_type: r.get(4)?,
                    state: r.get(5)?,
                    snapshot_id: r.get(6)?,
                    endpoint_url: r.get(7)?,
                    created_at: parse_dt(&r.get::<_, String>(8)?),
                    updated_at: parse_dt(&r.get::<_, String>(9)?),
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn issue_remote_token(
        &self,
        room_id: &str,
        role: &str,
        label: Option<&str>,
        agent_id: Option<&str>,
        ttl_hours: i64,
    ) -> Result<IssuedToken> {
        // The gate lets a role it does not know only read, so a misspelt one is refused here.
        if !REMOTE_TOKEN_ROLES.contains(&role) {
            return Err(RelayError::InvalidInput(format!(
                "role must be one of {}",
                REMOTE_TOKEN_ROLES.join(", ")
            )));
        }
        if !(1..=REMOTE_TOKEN_MAX_TTL_HOURS).contains(&ttl_hours) {
            return Err(RelayError::InvalidInput(format!(
                "ttl must be between 1 and {REMOTE_TOKEN_MAX_TTL_HOURS} hours"
            )));
        }
        let agent_id = agent_id.map(str::trim);
        if agent_id == Some("") {
            return Err(RelayError::InvalidInput("agent id is empty".into()));
        }
        let raw_token = format!("ar_{}", Uuid::new_v4().simple());
        let hash = sha256_hex(raw_token.as_bytes());
        let now = Utc::now();
        let expires_at = now + chrono::Duration::hours(ttl_hours);
        let conn = self.writer.lock();
        conn.execute(
            "INSERT INTO remote_tokens (token_hash, room_id, agent_id, role, label, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                hash,
                room_id,
                agent_id,
                role,
                label,
                now.to_rfc3339(),
                expires_at.to_rfc3339()
            ],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(IssuedToken {
            token: raw_token,
            agent_id: agent_id.map(ToString::to_string),
            expires_at,
        })
    }

    /// The room, agent and role a token stands for. Nothing for a token that is unknown, revoked,
    /// expired or issued for a room that no longer exists.
    pub fn verify_remote_token(&self, raw_token: &str) -> Result<Option<VerifiedToken>> {
        let hash = sha256_hex(raw_token.as_bytes());
        let conn = self.reader();
        let row: Option<(String, Option<String>, VerifiedToken)> = conn
            .query_row(
                "SELECT t.token_hash, t.expires_at, t.room_id, t.agent_id, t.role, r.project_path
                 FROM remote_tokens t JOIN rooms r ON r.id = t.room_id
                 WHERE t.token_hash = ?1 AND t.revoked_at IS NULL",
                params![hash],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        VerifiedToken {
                            room_id: r.get(2)?,
                            agent_id: r.get(3)?,
                            role: r.get(4)?,
                            project_path: r.get(5)?,
                        },
                    ))
                },
            )
            .optional()
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(row.and_then(|(stored_hash, expires_at, verified)| {
            (verify_token_constant_time(raw_token, &stored_hash)
                && !token_expired(expires_at.as_deref()))
            .then_some(verified)
        }))
    }

    pub fn upsert_fleet_node(
        &self,
        node_id: &str,
        hostname: &str,
        platform: &str,
    ) -> Result<FleetNode> {
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let conn = self.writer.lock();
        conn.execute(
            "INSERT INTO fleet_nodes (node_id, hostname, platform, last_seen_at, status)
             VALUES (?1, ?2, ?3, ?4, 'online')
             ON CONFLICT(node_id) DO UPDATE SET
                hostname = excluded.hostname,
                platform = excluded.platform,
                last_seen_at = excluded.last_seen_at,
                status = 'online'",
            params![node_id, hostname, platform, now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(FleetNode {
            node_id: node_id.to_string(),
            hostname: hostname.to_string(),
            platform: platform.to_string(),
            last_seen_at: now,
            status: "online".into(),
        })
    }

    pub fn list_fleet_nodes(&self) -> Result<Vec<FleetNode>> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare("SELECT node_id, hostname, platform, last_seen_at, status FROM fleet_nodes ORDER BY last_seen_at DESC")
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(FleetNode {
                    node_id: r.get(0)?,
                    hostname: r.get(1)?,
                    platform: r.get(2)?,
                    last_seen_at: parse_dt(&r.get::<_, String>(3)?),
                    status: r.get(4)?,
                })
            })
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| RelayError::Storage(e.to_string()))?);
        }
        Ok(out)
    }

    pub fn set_fleet_setting(&self, key: &str, value: &Value) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO fleet_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![key, value.to_string(), now_str],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Fleet settings without the entries that describe other projects (their paths and Git origins).
    pub fn fleet_settings_of_room(&self, room_id: &str) -> Result<Value> {
        let mut settings = self.get_fleet_settings()?;
        if let Some(map) = settings.as_object_mut() {
            map.retain(|key, value| {
                !key.starts_with("remote_room:") || value["roomId"].as_str() == Some(room_id)
            });
        }
        Ok(settings)
    }

    pub fn get_fleet_settings(&self) -> Result<Value> {
        let conn = self.reader();
        let mut stmt = conn
            .prepare("SELECT key, value_json FROM fleet_settings")
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        let mut map = serde_json::Map::new();
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| RelayError::Storage(e.to_string()))?;
        for row in rows {
            let (k, v) = row.map_err(|e| RelayError::Storage(e.to_string()))?;
            map.insert(k, serde_json::from_str(&v).unwrap_or(Value::String(v)));
        }
        Ok(Value::Object(map))
    }

    pub fn append_audit(
        &self,
        room_id: Option<&str>,
        actor: &str,
        action: &str,
        target: Option<&str>,
        details: Option<&Value>,
    ) -> Result<()> {
        let conn = self.writer.lock();
        let now_str = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO audit_log (room_id, actor, action, target, details_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                room_id,
                actor,
                action,
                target,
                details.map(|d| d.to_string()),
                now_str
            ],
        )
        .map_err(|e| RelayError::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn room_overview(&self, room_id: &str) -> Result<Value> {
        let agents = self.list_agents(room_id)?;
        let claims = self.list_claims(room_id)?;
        let pending = self.pending_by_recipient(room_id)?;
        let open_escalations = self.list_human_inbox(room_id, true)?;
        let sandboxes = self.list_sandboxes(room_id)?;
        let work_items = self.list_work_items(room_id)?;
        let done_work = work_items.iter().filter(|w| w.state == "done").count();
        Ok(json!({
            "roomId": room_id,
            "agents": agents,
            "claims": claims,
            "pendingByRecipient": pending,
            "openEscalations": open_escalations,
            "sandboxes": sandboxes,
            "workSummary": { "total": work_items.len(), "done": done_work }
        }))
    }
}

#[cfg(test)]
mod ext_tests {
    use super::*;
    use relay_core::AgentRole;
    use tempfile::tempdir;

    #[test]
    fn handoffs_roadmap_tokens_and_fleet_work_end_to_end() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("relay.db")).unwrap();
        let room = store.ensure_room("/tmp/ext-repo", None).unwrap();

        store
            .register_agent(
                &room.id,
                "alice",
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
                "bob",
                Some("codex"),
                None,
                AgentRole::Worker,
                Some("alice"),
                None,
                false,
                None,
            )
            .unwrap();

        // Claim -> narrow -> handoff -> accept transfers ownership
        store
            .claim_resource(&room.id, ClaimScope::Project, "crates", "alice", None)
            .unwrap();
        store
            .claim_narrow(
                &room.id,
                ClaimScope::Project,
                "crates",
                "crates/relay-core",
                "alice",
            )
            .unwrap();
        let h = store
            .request_handoff(
                &room.id,
                "alice",
                "bob",
                &["crates/relay-core".into()],
                Some("your turn"),
            )
            .unwrap();
        assert!(store.respond_handoff(&h.id, "alice", true).is_err()); // direction-locked
        let accepted = store.respond_handoff(&h.id, "bob", true).unwrap();
        assert_eq!(accepted.state, "accepted");
        let claims = store.list_claims(&room.id).unwrap();
        assert_eq!(claims[0].agent_id, "bob");

        // Markdown roadmap import
        let count = store
            .import_markdown_roadmap(&room.id, "# v2\n## Phase 1\n- [x] SQLite\n- [ ] Daemon\n")
            .unwrap();
        assert_eq!(count, 4);
        assert_eq!(store.list_work_items(&room.id).unwrap().len(), 4);

        // Remote token constant-time verification
        let tok = store
            .issue_remote_token(&room.id, "collaborator", Some("ci"), Some("cloud-1"), 1)
            .unwrap();
        let verified = store.verify_remote_token(&tok.token).unwrap().unwrap();
        assert_eq!(verified.room_id, room.id);
        assert_eq!(verified.role, "collaborator");
        assert_eq!(verified.agent_id.as_deref(), Some("cloud-1"));
        assert_eq!(verified.project_path, room.project_path);
        for ttl in [0, -1, 9000] {
            assert!(store
                .issue_remote_token(&room.id, "collaborator", None, None, ttl)
                .is_err());
        }

        // Fleet node & settings
        store
            .upsert_fleet_node("mac-1", "serge-mbp", "macos-arm64")
            .unwrap();
        store
            .set_fleet_setting("default_model", &json!("claude-opus-4"))
            .unwrap();
        assert_eq!(store.list_fleet_nodes().unwrap().len(), 1);
        assert_eq!(
            store.get_fleet_settings().unwrap()["default_model"],
            "claude-opus-4"
        );
    }

    #[test]
    fn a_remote_token_stops_working_when_it_expires() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("expiry.db")).unwrap();
        let room = store.ensure_room("/tmp/expiry", None).unwrap();
        let tok = store
            .issue_remote_token(&room.id, "collaborator", None, Some("cloud-1"), 24)
            .unwrap()
            .token;
        let set_expiry = |value: Option<&str>| {
            store
                .writer
                .lock()
                .execute("UPDATE remote_tokens SET expires_at = ?1", params![value])
                .unwrap();
        };
        assert!(store.verify_remote_token(&tok).unwrap().is_some());
        for past in ["2026-01-01T00:00:00Z", "not a date"] {
            set_expiry(Some(past));
            assert!(store.verify_remote_token(&tok).unwrap().is_none(), "{past}");
        }
        // A token stored before expiry existed keeps working until it is revoked.
        set_expiry(None);
        assert!(store.verify_remote_token(&tok).unwrap().is_some());
    }

    #[test]
    fn the_first_bind_cannot_take_over_another_agent() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("bind.db")).unwrap();
        let room = store.ensure_room("/tmp/bind", None).unwrap();
        let issue = || {
            store
                .issue_remote_token(&room.id, "collaborator", None, None, 24)
                .unwrap()
                .token
        };
        store
            .register_agent(
                &room.id,
                "local-1",
                None,
                None,
                AgentRole::Worker,
                None,
                None,
                false,
                None,
            )
            .unwrap();
        let first = issue();
        let taken = store.bind_token_agent(&first, "local-1").unwrap_err();
        assert!(taken.to_string().contains("IDENTITY_TAKEOVER"));
        assert!(store.bind_token_agent(&first, " ").is_err());
        store.bind_token_agent(&first, "cloud-1").unwrap();
        store.bind_token_agent(&first, "cloud-1").unwrap();
        assert!(store.bind_token_agent(&first, "cloud-2").is_err());

        // A used name stays taken, also once its token stopped working. Only `token-issue --agent` hands it on.
        let second = issue();
        assert!(store.bind_token_agent(&second, "cloud-1").is_err());
        let prefix = &sha256_hex(first.as_bytes())[..12];
        assert_eq!(store.revoke_remote_token(&room.id, prefix).unwrap(), 1);
        assert!(store.bind_token_agent(&second, "cloud-1").is_err());
        let handed_on = store
            .issue_remote_token(&room.id, "collaborator", None, Some("cloud-1"), 24)
            .unwrap();
        store.bind_token_agent(&handed_on.token, "cloud-1").unwrap();

        // An agent that was pruned, or never registered, still owns its messages.
        store
            .send_message(&room.id, "local-1", "helper", "x", None, None, None, None)
            .unwrap();
        assert!(store.bind_token_agent(&second, "helper").is_err());
        store.bind_token_agent(&second, "cloud-2").unwrap();
        assert!(store.bind_token_agent("ar_unknown", "cloud-1").is_err());
    }

    #[test]
    fn work_items_and_sandboxes_of_another_room_cannot_be_overwritten() {
        let dir = tempdir().unwrap();
        let store = RelayStore::open(dir.path().join("rooms.db")).unwrap();
        let a = store.ensure_room("/tmp/room-a", None).unwrap();
        let b = store.ensure_room("/tmp/room-b", None).unwrap();
        let write = |room: &str, title: &str| {
            store.upsert_work_item(room, Some("w1"), None, "task", title, "open", None, None)
        };
        write(&a.id, "mine").unwrap();
        assert!(write(&b.id, "theirs").is_err());
        write(&a.id, "mine again").unwrap();
        let sandbox = |room: &str| {
            store.upsert_sandbox("s1", room, "x", "docker", "small", "running", None, None)
        };
        sandbox(&a.id).unwrap();
        assert!(sandbox(&b.id).is_err());
        sandbox(&a.id).unwrap();
    }
}
