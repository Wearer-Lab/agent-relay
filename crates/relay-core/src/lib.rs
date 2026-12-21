pub mod roadmap;
pub mod security;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum RelayError {
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("claim conflict on '{resource}': held by '{holder}'")]
    ClaimConflict { resource: String, holder: String },
    #[error("handoff conflict: {0}")]
    HandoffConflict(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("rate limited: {0}")]
    RateLimited(String),
    #[error("storage error: {0}")]
    Storage(String),
}

impl RelayError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidInput(_) => "INVALID_INPUT",
            Self::NotFound(_) => "NOT_FOUND",
            Self::ClaimConflict { .. } => "CLAIM_CONFLICT",
            Self::HandoffConflict(_) => "HANDOFF_CONFLICT",
            Self::Unauthorized(_) => "UNAUTHORIZED",
            Self::RateLimited(_) => "RATE_LIMITED",
            Self::Storage(_) => "STORAGE_ERROR",
        }
    }
}

pub type Result<T> = std::result::Result<T, RelayError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentState {
    Live,
    Dormant,
    Retired,
}

impl AgentState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Dormant => "dormant",
            Self::Retired => "retired",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "dormant" => Self::Dormant,
            "retired" => Self::Retired,
            _ => Self::Live,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentRole {
    Captain,
    Worker,
    Reviewer,
    Human,
    Observer,
}

impl AgentRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Captain => "captain",
            Self::Worker => "worker",
            Self::Reviewer => "reviewer",
            Self::Human => "human",
            Self::Observer => "observer",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "captain" => Self::Captain,
            "reviewer" => Self::Reviewer,
            "human" => Self::Human,
            "observer" => Self::Observer,
            _ => Self::Worker,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageKind {
    Direct,
    Broadcast,
}

impl MessageKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Broadcast => "broadcast",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClaimScope {
    Project,
    Machine,
    Branch,
}

impl ClaimScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Machine => "machine",
            Self::Branch => "branch",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "machine" => Self::Machine,
            "branch" => Self::Branch,
            _ => Self::Project,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Urgency {
    Info,
    Decision,
    Blocker,
}

impl Urgency {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Decision => "decision",
            Self::Blocker => "blocker",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "decision" => Self::Decision,
            "blocker" => Self::Blocker,
            _ => Self::Info,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxTier {
    LifoPwa,
    UnkernelLocal,
    CloudflareContainer,
    Blaxel,
    FlySprites,
    SshDocker,
}

impl SandboxTier {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::LifoPwa => "lifo-pwa",
            Self::UnkernelLocal => "unkernel-local",
            Self::CloudflareContainer => "cloudflare-container",
            Self::Blaxel => "blaxel",
            Self::FlySprites => "fly-sprites",
            Self::SshDocker => "ssh-docker",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxState {
    Starting,
    Running,
    Snapshotted,
    Sleeping,
    Killed,
}

impl SandboxState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Snapshotted => "snapshotted",
            Self::Sleeping => "sleeping",
            Self::Killed => "killed",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Room {
    pub id: String,
    pub project_path: String,
    pub group_id: Option<String>,
    pub repo_common_dir: Option<String>,
    pub cursor: i64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Agent {
    pub room_id: String,
    pub agent_id: String,
    pub runner: Option<String>,
    pub session_id: Option<String>,
    pub state: AgentState,
    pub role: AgentRole,
    pub parent_agent_id: Option<String>,
    pub node_id: Option<String>,
    pub ephemeral: bool,
    pub status: Option<String>,
    pub read_through_cursor: i64,
    pub registered_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub cursor: i64,
    pub room_id: String,
    pub message_id: String,
    pub from_agent: String,
    pub to_target: String,
    pub kind: MessageKind,
    pub summary: Option<String>,
    pub body: String,
    pub reply_to: Option<String>,
    pub cloud_json: Option<serde_json::Value>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claim {
    pub id: String,
    pub scope: ClaimScope,
    pub room_id: String,
    pub repo_key: Option<String>,
    pub resource: String,
    pub agent_id: String,
    pub note: Option<String>,
    pub claimed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HumanEscalation {
    pub id: String,
    pub room_id: String,
    pub from_agent: String,
    pub urgency: Urgency,
    pub title: String,
    pub body: String,
    pub choices: Vec<String>,
    pub response_text: Option<String>,
    pub responded_by: Option<String>,
    pub responded_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandboxRecord {
    pub id: String,
    pub room_id: String,
    pub spawned_by: String,
    pub tier: String,
    pub instance_type: String,
    pub state: String,
    pub snapshot_id: Option<String>,
    pub endpoint_url: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingBucket {
    pub key: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RoomEvent {
    MessageCreated {
        room_id: String,
        cursor: i64,
        from: String,
        to: String,
    },
    MessageAcked {
        room_id: String,
        agent_id: String,
        cursor: i64,
    },
    AgentUpdated {
        room_id: String,
        agent_id: String,
        state: String,
        role: String,
    },
    ClaimChanged {
        room_id: String,
        scope: String,
        resource: String,
        agent_id: Option<String>,
    },
    HumanEscalationCreated {
        room_id: String,
        id: String,
        from_agent: String,
        urgency: String,
        title: String,
    },
    HumanEscalationResolved {
        room_id: String,
        id: String,
        responded_by: String,
    },
    SandboxUpdated {
        room_id: String,
        sandbox_id: String,
        state: String,
    },
}

/// Normalize a resource path for deterministic claim comparison.
pub fn normalize_resource(raw: &str) -> String {
    let trimmed = raw.trim().replace('\\', "/");
    let stripped = trimmed.trim_start_matches("./").trim_end_matches('/');
    if stripped.is_empty() {
        ".".to_string()
    } else {
        stripped.to_string()
    }
}

/// Returns true if two normalized resource claims overlap (exact match or directory ancestor/descendant).
pub fn resources_overlap(a: &str, b: &str) -> bool {
    let na = normalize_resource(a);
    let nb = normalize_resource(b);
    if na == nb || na == "." || nb == "." {
        return true;
    }
    (na.len() > nb.len() && na.starts_with(&nb) && na.as_bytes()[nb.len()] == b'/')
        || (nb.len() > na.len() && nb.starts_with(&na) && nb.as_bytes()[na.len()] == b'/')
}

/// Compute SHA-256 hex digest of a bearer token or attachment payload.
pub fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_overlap_handles_nested_paths() {
        assert!(resources_overlap("src/lib", "src/lib/broker.rs"));
        assert!(resources_overlap("./src/lib/", "src/lib/broker.rs"));
        assert!(!resources_overlap("src/lib", "src/library/foo.rs"));
        assert!(resources_overlap(".", "anything/at/all.rs"));
    }

    #[test]
    fn sha256_hex_is_deterministic() {
        assert_eq!(
            sha256_hex(b"agent-relay"),
            sha256_hex(b"agent-relay")
        );
        assert_eq!(sha256_hex(b"agent-relay").len(), 64);
    }
}
