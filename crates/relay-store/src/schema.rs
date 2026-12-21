pub const SCHEMA_VERSION: i32 = 5;

/// Fast connection-level PRAGMAs applied on every writer open (takes <0.2ms, skips DDL when schema is current).
pub const WRITER_PRAGMA_SQL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;
PRAGMA cache_size = -65536;
PRAGMA wal_autocheckpoint = 4000;
"#;

/// Fast connection-level PRAGMAs applied on read-only WAL pool connections.
pub const READER_PRAGMA_SQL: &str = r#"
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;
PRAGMA cache_size = -16384;
PRAGMA query_only = ON;
"#;

pub const INIT_SQL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;
PRAGMA cache_size = -65536;
PRAGMA wal_autocheckpoint = 4000;

CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    project_path TEXT NOT NULL UNIQUE,
    group_id TEXT,
    repo_common_dir TEXT,
    cursor INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    runner TEXT,
    session_id TEXT,
    state TEXT NOT NULL DEFAULT 'live',
    role TEXT NOT NULL DEFAULT 'worker',
    parent_agent_id TEXT,
    node_id TEXT,
    ephemeral INTEGER NOT NULL DEFAULT 0,
    test INTEGER NOT NULL DEFAULT 0,
    status TEXT,
    frozen INTEGER NOT NULL DEFAULT 0,
    task_json TEXT,
    resources_json TEXT,
    transport_json TEXT,
    git_json TEXT,
    cloud_json TEXT,
    read_through_cursor INTEGER NOT NULL DEFAULT 0,
    read_through_at TEXT,
    registered_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    status_at TEXT,
    PRIMARY KEY (room_id, agent_id),
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_agents_room_state ON agents(room_id, state);
CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(room_id, parent_agent_id);

CREATE TABLE IF NOT EXISTS messages (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    from_agent TEXT NOT NULL,
    to_target TEXT NOT NULL,
    kind TEXT NOT NULL,
    audience_json TEXT,
    summary TEXT,
    body TEXT NOT NULL,
    reply_to TEXT,
    attachments_json TEXT,
    cloud_json TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_room_cursor ON messages(room_id, cursor);
CREATE INDEX IF NOT EXISTS idx_messages_room_from ON messages(room_id, from_agent, cursor);

CREATE TABLE IF NOT EXISTS deliveries (
    cursor INTEGER NOT NULL,
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    delivered_at TEXT,
    session_nonce TEXT,
    bound INTEGER NOT NULL DEFAULT 0,
    acked_at TEXT,
    expires_at TEXT,
    cloud_json TEXT,
    PRIMARY KEY (cursor, agent_id),
    FOREIGN KEY (cursor) REFERENCES messages(cursor) ON DELETE CASCADE,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_deliveries_inbox
    ON deliveries(room_id, agent_id, acked_at, cursor);

CREATE INDEX IF NOT EXISTS idx_deliveries_pending
    ON deliveries(room_id, agent_id, cursor)
    WHERE acked_at IS NULL;

CREATE TABLE IF NOT EXISTS notified_markers (
    cursor INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    adapter TEXT NOT NULL,
    at TEXT NOT NULL,
    cloud_json TEXT,
    PRIMARY KEY (cursor, agent_id, adapter)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS followups (
    id TEXT PRIMARY KEY,
    cursor INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    note TEXT,
    at TEXT NOT NULL,
    cloud_json TEXT
);

CREATE TABLE IF NOT EXISTS human_inbox (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    from_agent TEXT NOT NULL,
    urgency TEXT NOT NULL DEFAULT 'decision',
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    choices_json TEXT,
    response_text TEXT,
    responded_by TEXT,
    responded_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_human_inbox_open
    ON human_inbox(room_id, responded_at, urgency, created_at);

CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    room_id TEXT NOT NULL,
    repo_key TEXT,
    resource TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    note TEXT,
    meta_json TEXT,
    transferred_from TEXT,
    transferred_at TEXT,
    claimed_at TEXT NOT NULL,
    cloud_json TEXT,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_unique_scope
    ON claims(room_id, scope, resource);

CREATE TABLE IF NOT EXISTS handoffs (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL,
    offered_by TEXT,
    offered_to TEXT,
    resources_json TEXT NOT NULL,
    generations_json TEXT,
    reason TEXT,
    state TEXT NOT NULL,
    responded_by TEXT,
    responded_at TEXT,
    cancellation_reason TEXT,
    preserved_owner TEXT,
    transferred_json TEXT,
    meta_json TEXT,
    cloud_json TEXT,
    requested_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS work_items (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    parent_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    state TEXT NOT NULL DEFAULT 'open',
    status TEXT,
    creator TEXT,
    owner TEXT,
    priority TEXT,
    labels_json TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    branch TEXT,
    artifacts_json TEXT,
    blocked_by_json TEXT,
    resources_json TEXT,
    source_revision TEXT,
    verification TEXT,
    expected_recipient TEXT,
    handoff_id TEXT,
    completion_ack INTEGER NOT NULL DEFAULT 0,
    due_at TEXT,
    cloud_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_work_items_room_parent
    ON work_items(room_id, parent_id, sort_order);

CREATE TABLE IF NOT EXISTS bulletins (
    room_id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS bulletin_acks (
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    acked_at TEXT NOT NULL,
    PRIMARY KEY (room_id, agent_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS remote_tokens (
    token_hash TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    agent_id TEXT,
    role TEXT NOT NULL DEFAULT 'collaborator',
    label TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    last_used_at TEXT,
    revoked_at TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS remote_pairings (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    agent_hint TEXT,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fleet_nodes (
    node_id TEXT PRIMARY KEY,
    hostname TEXT NOT NULL,
    platform TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'online'
);

CREATE TABLE IF NOT EXISTS fleet_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sandboxes (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    spawned_by TEXT NOT NULL,
    tier TEXT NOT NULL,
    instance_type TEXT NOT NULL,
    state TEXT NOT NULL,
    snapshot_id TEXT,
    endpoint_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sandboxes_room_state
    ON sandboxes(room_id, state);

CREATE TABLE IF NOT EXISTS processes (
    pid INTEGER NOT NULL,
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    command TEXT,
    started_at TEXT NOT NULL,
    PRIMARY KEY (room_id, pid),
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS release_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT NOT NULL,
    previous_owner TEXT NOT NULL,
    released_by TEXT NOT NULL,
    forced INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    released_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS attachments (
    sha256 TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    mime_type TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    details_json TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pr_cache (
    room_id TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    branch TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    url TEXT,
    checks_state TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (room_id, pr_number),
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

PRAGMA user_version = 5;
"#;
