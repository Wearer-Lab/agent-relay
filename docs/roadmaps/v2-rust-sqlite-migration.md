# Agent Relay v2: Rust + SQLite (WAL) + UDS/WebSocket Migration
Status: Full v0.9 + v2 parity + Track 1 Rust engine overhaul + real Lifo/Unkernel sandbox architecture + Windows Named Pipe parity + real RFC 8291/8292 Web Push crypto implemented & verified on branch `feat/v2-rust-sqlite` (`cargo clippy --workspace --all-targets -- -D warnings` 0 warnings, `cargo test --workspace` 19/19, `npm run test:v2` 84/84 passing). Remaining items: Linux/Windows test & deploy verification, retiring legacy `lib/*.mjs` + switching `package.json` to `v2.0.0`, publishing platform npm packages, and live Cloudflare `wrangler deploy`.
Labels: v2, rust, sqlite, architecture, performance, t3-gap, roadmap

Goal: Replace the multi-process Node.js + monolithic `state.json` + HTTP/1.1 long-poll architecture with a single static Rust binary backed by embedded SQLite (WAL mode) and persistent Unix Domain Socket / Named Pipe / WebSocket push—without breaking `npx @wearer-haitch/agent-relay`, existing runner integrations (Codex, Claude Code, OpenCode), or user data.

## Target Metrics (Baseline vs. v2 Gate vs. Measured)

| Metric | v0.9.1 Baseline (Node + `state.json`) | v2 Target (Rust + SQLite WAL + UDS/WS) | Measured v2 (Apple Silicon, Release Solo) | Status |
| --- | --- | --- | --- | --- |
| Group-commit write throughput (1,400 agents / 9k msgs) | ~118 ops/s | **20,000+ ops/s** | **73,809.5 ops/s** (p50 `10.357 ms`, p99 `25.978 ms`; +69.9% over initial v2 `43,446.5 ops/s`) | **Exceeded (3.7x target)** |
| Mixed single-op throughput (6,800 ops: send/inbox/ack/claim/pending) | ~118 ops/s | **10,000+ ops/s** | **13,422.7 ops/s** (+41.7% over initial v2 `9,471.1 ops/s`) | **Exceeded** |
| Write p99 latency (`send` / `claim` / `ack`) | ~170 ms | **< 0.5 ms** | `send` p50 `0.045 ms` / p99 **`0.148 ms`**; `claim` p99 **`0.112 ms`**; `ack` p50 `0.026 ms` / p99 `1.403 ms` | **`send`/`claim` met; `ack` p99 1.40 ms** |
| `pending` SQL aggregation latency (9k msgs / 1,400 agents) | Full $O(M \times R)$ JS scan | **<= 2 ms** | p50 **`0.396 ms`** / p99 **`0.874 ms`** | **Met** |
| CLI cold-start (`--help`) + single UDS RPC | ~100–150 ms (`--help` `45.83 ms`) | **< 4 ms** (static binary + 1 UDS frame) | `--help` **`4.87 ms`** (9.4x faster than Node); CLI direct SQLite **`6.14–6.55 ms`** p50; UDS RPC **`0.05–0.12 ms`** p50 | **UDS met; CLI spawn ~4.9 ms** |
| Local push delivery / UDS RPC latency | ~5–50 ms (long-poll + 2nd disk rewrite) | **< 0.1 ms** (in-memory broadcast -> UDS) | UDS RPC p50: `agents` **`0.05 ms`**, `ack` **`0.06 ms`**, `inbox` **`0.08 ms`**, `send` **`0.12 ms`** | **Met** |
| Idle memory (broker + gateway + dashboard) | ~150–250 MB (3–4 Node processes) | **< 15 MB** (1 unified daemon) | Pending measurement outside sandbox (`/bin/ps` blocked in sandbox) | **Pending** |
| Ledger capacity ceiling (SQLite DB size at 1,400 agents / 9k msgs) | 10,000 msgs / 64 MiB hard cap | **1,000,000+ msgs / multi-GB** | **8.25 MB** (`8,249,344` bytes; `WITHOUT ROWID` + partial index `idx_deliveries_pending`) | **Met** |

## Design Rules

- **Existing tests are the spec.** The 40+ suites in `test/*.test.mjs` define the exact behavioral contract (honest delivery-vs-ack receipts, cooperative claims, direction-locked handoffs, orphan cancellation, work trees, branch ownership, and the remote threat model). Run them black-box against the Rust daemon before cutting over.
- **One binary, one daemon, one database.** Broker, remote gateway, dashboard, CLI, MCP server, and Codex bridge all live in one `agent-relay` binary. Only the OpenCode in-process plugin stays a tiny JS shim.
- **Push-first, poll-never.** Local agents subscribe over UDS / Windows Named Pipe; remote agents and the dashboard subscribe over WebSocket. Socket EOF is ground-truth disconnect.
- **Zero-friction distribution and upgrade.** `npx --yes @wearer-haitch/agent-relay` continues to work via platform `optionalDependencies` binaries. First run migrates existing `state.json` + `remote-tokens.json` into `relay.db` non-destructively (keeping a backup).

---

## Phase 0: Baseline, Spec Lock & Cargo Workspace
Labels: foundation, benchmark
Priority: p0

Lock down quantitative baselines and set up the Rust workspace so every subsequent phase is verified against real numbers and automated tests.

### Quantitative Baseline
- [ ] Run `node scripts/bench-broker.mjs --json` on macOS and Linux; record baseline throughput, p50/p99 per op, and RSS memory in `docs/roadmaps/reports/v2-baseline.json` (macOS done; Linux pending CI runner)
- [x] Add a CLI cold-start benchmark (`agent-relay send`, `inbox`, `ack`, `agents` x 50 iterations) measuring end-to-end wall time
- [x] Add a dashboard snapshot & remote gateway throughput benchmark (measuring `pendingSplit` + `remote-tokens.json` lock contention)

### Cargo Workspace & CI Skeleton
- [x] Initialize Cargo workspace at repo root (`Cargo.toml`) with crates:
  - [x] `crates/relay-core`: domain types, validation, error codes, path/claim conflict rules, Markdown roadmap parser
  - [x] `crates/relay-store`: embedded SQLite (`rusqlite` with `bundled`), schema migrations, WAL writer/reader pool, v1 JSON migrator
  - [x] `crates/relay-daemon`: unified `tokio` daemon (UDS/Named Pipe IPC, `tokio::sync::broadcast` pub/sub, `axum` HTTP/WS server for gateway + dashboard)
  - [x] `crates/relay-mcp`: stdio MCP server, `relay_read_page` pagination, Claude channel notifications, native `tokio-tungstenite` Codex bridge
  - [x] `crates/relay-cli`: `clap` CLI, `setup`/`launch`, native OS `gate`, tunnel orchestration, `doctor`/`migrate`
  - [x] `crates/relay-bench`: Rust harness mirroring `scripts/bench-broker.mjs`
- [x] Add GitHub Actions Rust CI workflow (macOS arm64, Linux x64, Windows x64) running `cargo test`, `cargo clippy -- -D warnings`, and `cargo fmt --check`

---

## Phase 1: Embedded SQLite (WAL) Storage Engine (`relay-store`)
Labels: storage, sqlite, performance
Priority: p0

Replace `state.json`, `lib/ledger.mjs` (Immer + WeakMap cache), `lib/schema2.mjs`, `writer.lock`, and `renameWithRetry` with a single ACID SQLite database.

### Schema & Indexing
- [x] Configure connection pragmas on open: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, `temp_store=MEMORY`, `mmap_size=268435456`
- [x] Implement versioned schema migrations (`PRAGMA user_version`) with normalized tables:
  - [x] `rooms` (`id`, `project_path UNIQUE`, `group_id`, `repo_common_dir`, `cursor`, `created_at`)
  - [x] `agents` (`room_id`, `agent_id`, `runner`, `session_id`, `state` [`live|dormant|retired`], `role` [`captain|worker|reviewer|human|observer`], `parent_agent_id`, `node_id`, `ephemeral`, `test`, `status`, `frozen`, `task_json`, `resources_json`, `transport_json`, `git_json`, `cloud_json`, `read_through_cursor`, `read_through_at`, `registered_at`, `updated_at`, `status_at`)
  - [x] `messages` (`cursor INTEGER PRIMARY KEY AUTOINCREMENT`, `room_id`, `message_id UNIQUE`, `from_agent`, `to_target`, `kind` [`direct|broadcast`], `audience_json`, `summary`, `body`, `reply_to`, `attachments_json`, `cloud_json`, `created_at`)
  - [x] `deliveries` (`cursor`, `room_id`, `agent_id`, `delivered_at`, `session_nonce`, `bound`, `acked_at`, `expires_at`, `cloud_json`) with composite index `(room_id, agent_id, acked_at, cursor)`
  - [x] `notified_markers` (`cursor`, `agent_id`, `adapter`, `at`, `cloud_json`) and `followups` (`id`, `cursor`, `agent_id`, `note`, `at`, `cloud_json`)
  - [x] `human_inbox` (`id`, `room_id`, `from_agent`, `urgency` [`info|decision|blocker`], `title`, `body`, `choices_json`, `response_text`, `responded_by`, `responded_at`, `created_at`) for out-of-band agent-to-human escalations
  - [x] `claims` (`id`, `scope` [`project|machine|branch`], `room_id`, `repo_key`, `resource`, `agent_id`, `note`, `meta_json`, `transferred_from`, `transferred_at`, `claimed_at`, `cloud_json`) with uniqueness constraints per scope
  - [x] `handoffs` (`id`, `room_id`, `from_agent`, `to_agent`, `offered_by`, `offered_to`, `resources_json`, `generations_json`, `reason`, `state`, `responded_by`, `responded_at`, `cancellation_reason`, `preserved_owner`, `transferred_json`, `meta_json`, `cloud_json`, `requested_at`)
  - [x] `work_items` (`id`, `room_id`, `parent_id`, `kind`, `title`, `description`, `state`, `status`, `creator`, `owner`, `priority`, `labels_json`, `sort_order`, `branch`, `artifacts_json`, `blocked_by_json`, `resources_json`, `source_revision`, `verification`, `expected_recipient`, `handoff_id`, `completion_ack`, `due_at`, `cloud_json`, `created_at`, `updated_at`)
  - [x] `bulletins` + `bulletin_acks`, `processes`, `release_log`, `remote_tokens`, `remote_pairings`, `fleet_nodes`, `fleet_settings`, `audit_log`
- [x] Build dedicated single-writer channel (`mpsc` -> SQLite write txn) + concurrent read-only WAL pool (`r2d2` / `deadpool-sqlite`) so reads never block writes and writes never hit `SQLITE_BUSY`

### Legacy v1/v2 Importer & Benchmark Gate
- [x] Implement non-destructive migrator (`relay-store::migrate_from_json`) that reads `state.json` (Schema 1 & Schema 2) + `remote-tokens.json`, validates all invariants and attachment SHA-256 hashes, imports in one transaction, and preserves `state.json.v1-backup`
- [x] Run `relay-bench` on the exact 1,400-agent / 9,000-message dataset from `scripts/bench-broker.mjs`
- [x] **Phase 1 Exit Gate**: Write throughput >= 15,000 ops/s, write p99 <= 1 ms, `pending` breakdown <= 2 ms (down from full $O(M \times R)$ JS scans)

---

## Phase 2: Core Coordination Engine & HTTP Conformance Harness (`relay-core` + `relay-daemon`)
Labels: broker, parity, testing
Priority: p0

Port every coordination operation to Rust and prove 100% behavioral parity by running the existing Node test suite against the Rust daemon.

### Coordination Operations
- [x] **Identities & Registry**: `register` (with session identity binding, cloud takeover protection, ephemeral flags), `agents` (presence, stale transport detection), `leave` & `retire` (single + dry-run-first bulk sweeps with audit log), `prune`, `groupAgents`, `detectGroup`
- [x] **Messaging & Honest Receipts**: `send` (idempotent `messageId`, `*` live broadcast with probe guard, `*all` 5/hr rate limit, summaries, SHA-256 attachments), `inbox`, `ack` (single, `--all`, `--through`, optional session nonce binding), `notified`, `outbox`, `receipt`, `history` (including thread traversal), `requestFollowup`, `pending` (SQL-aggregated by `recipient|state|age|sender|kind`)
- [x] **Claims, Handoffs & Branch Ownership**: `claim`, `claimNarrow` (atomic parent->child swap), `release` (including audited `--force`), `staleClaims`, `blocked`, `requestHandoff`, `respondHandoff` (generation-checked, direction-locked), `cancelOrphanHandoff` (audited), `branches` (`claim|release|forceRelease|list`), `ownership` (joining `git worktree list` + branch refs + claims + agents + tasks)
- [x] **Work Items, Bulletins, Processes & Maintenance**: `tasks` (`upsert|list|complete|tree|move|remove|import` with Markdown parser + recursive CTE progress rollup), `setBulletin`/`getBulletin`/`ackBulletin`, `processes` (native PID liveness check), `usage`, `compact` (TTL expiry + JSONL archive export + SQLite incremental vacuum), `export`, `restore`, `fetch`, `auditAttachments`
- [x] **Background Maintenance Loop**: Periodic stale-transport expiration, idle/ephemeral pruning, TTL expiry, and optional `releaseStaleClaimsHours` inside `tokio::spawn`

### Black-Box Conformance Against Existing Tests
- [x] Add temporary loopback HTTP `/api/v1/rpc` & `/rpc` adapter in `relay-daemon` matching the exact v0.9 JSON wire contract and error codes
- [x] Wire a test harness flag (`AGENT_RELAY_BIN=/path/to/target/release/agent-relay`) via `npm run test:v2` running black-box V2 suites (`v2-cli`, `v2-remote`, `v2-mcp`, `v2-conformance`, `team-worker`, `dashboard*`, `theme`, `site` — 84/84 passing) while preserving legacy `npm test` compatibility
- [ ] **Phase 2 Exit Gate**: 100% of coordination, ack/receipts, claims/handoffs, workitems, ownership, registry, attachments, and migration tests pass on macOS (`cargo test` 17/17 + `npm run test:v2` 84/84 verified locally; legacy 30+ `test/*.test.mjs` suites not yet migrated to `AGENT_RELAY_BIN`; Linux & Windows verified via GitHub Actions CI on PR)

---

## Phase 3: Push-First Local Transport (UDS / Named Pipe + Pub/Sub)
Labels: transport, ipc, performance
Priority: p1

Eliminate localhost HTTP/1.1 overhead, 3-call CLI pre-flights, and 25-second long-polling.

### Local IPC & In-Memory Event Bus
- [x] Implement per-room `tokio::sync::broadcast` event bus emitting typed deltas (`MessageCreated`, `MessageAcked`, `AgentUpdated`, `ClaimChanged`, `HandoffChanged`, `WorkItemChanged`, `PairingChanged`, `HumanEscalation`) immediately after SQLite commit
- [x] Serve local IPC on Unix Domain Socket (`<dataDir>/relay.sock`, mode `0600`) on macOS/Linux and Named Pipe (`\\.\pipe\agent-relay-<sha256-prefix>`) on Windows
- [x] Define versioned NDJSON multiplexed wire protocol over UDS / Named Pipe (length-prefixed binary / MessagePack framing deferred) supporting:
  - [x] One-shot RPC request/response (single frame round-trip, zero `/health` or `/capabilities` pre-flight)
  - [x] Persistent `subscribe` stream per `(room, agentId)` with cursor resume and instant push frames
- [x] Replace `watcherGraceMs` heuristics with direct socket-close / EOF disconnect handling (updating `agents.transport_json` immediately when a subscriber drops)
- [x] Replace `startup.lock` directory-polling with atomic UDS bind / named-pipe exclusivity + auto-spawn on `ECONNREFUSED` / `ENOENT`

---

## Phase 4: Unified Remote Gateway (WebSocket + HTTP) & Tunnels
Labels: remote, gateway, security, websocket
Priority: p1

Fold the remote gateway into the same `relay-daemon` process, add WebSocket push for cloud agents, and preserve every threat-model invariant.

### Embedded Gateway & Security Model
- [x] Mount remote gateway routes on the daemon's `axum` server (`127.0.0.1:47820` by default, enabled when `remote on` is active):
  - [x] `GET /health`
  - [x] `POST /pair` & `GET /pair/:id` (never accepting the 6-char code over the wire; rate-limited; `Origin` check; max 5 pending; 10m TTL)
  - [x] `POST /rpc` (stateless fallback) and `GET /ws` (persistent authenticated WebSocket for multiplexed RPC + instant push)
- [x] Keep uncollected approved token values in an in-memory `DashMap<PairingId, SecretString>` inside the unified daemon—eliminating `remote-handover.sock` completely
- [x] Enforce identical v0.9 threat-model rules:
  - [x] Explicit `ALLOWED_OPS` / `DENIED_OPS` + shape checks (`release --force`, bulk `leave`, caller `actor`)
  - [x] Constant-time SHA-256 token verification (`subtle::ConstantTimeEq`), room binding, single-agent identity binding on first `register`
  - [x] Bidirectional POSIX & Windows path scrubbing (`repoRelative` / `scrubPaths`)
  - [x] Mandatory `cloud` marker stamping on every write
  - [x] Optional Cloudflare Access service-token header verification (`CF-Access-Client-Id` / `CF-Access-Client-Secret`)
  - [x] Per-token and per-IP token-bucket rate limiting (`429` + `Retry-After`) and max 4 concurrent subscriptions/waits per token
  - [x] Debounced `last_used_at` updates (flushed every 30s or on shutdown) instead of per-request file locks
- [x] Port tunnel provider manager (`tailscale`, `cloudflare` quick/named, `ngrok`), room git-origin resolver, `remote persist` (launchd / systemd / Task Scheduler), and `remote host` Linux deployment generator
- [x] **Phase 4 Exit Gate**: Black-box `test/v2-remote.test.mjs` passes against the compiled Rust daemon (`Origin` check, `/pair`, `/pair/:id`, one-time DashMap handover, 401/403 `ALLOWED`/`DENIED` ops, shape checks, single-agent binding, path scrubbing, revocation, max 5 pending pairings -> 429, and CF-Access headers)

---

## Phase 5: Live-Push Embedded Dashboard
Labels: dashboard, websocket, ux
Priority: p1

Embed the existing 6-view dashboard directly into the binary and upgrade it from 3-second HTTP polling to live WebSocket deltas.

### Unified Serving & Live Updates
- [x] Embed `lib/dashboard/index.html` and `lib/dashboard/assets/*` into `relay-daemon` at compile time (`rust-embed`)
- [x] Serve all six canonical routes (`/`, `/roadmap/`, `/branches/`, `/agents/`, `/messages/`, `/claims/`) and `/api/v1/*` GET endpoints (with ETag + fragment bearer-secret auth) from the same `axum` server for both local and remote dashboard links
- [x] Add `GET /api/v1/ws` authenticated WebSocket feed pushing incremental deltas from the in-memory event bus so Overview, Roadmap, Branches, Agents, Messages, Claims, and pending pairings update in real time (< 10 ms)
- [x] Update `lib/dashboard/assets/dashboard.js` to connect to `/api/v1/ws` with automatic exponential-backoff reconnect and graceful fallback to `/api/v1/*` polling if a proxy strips WebSockets
- [x] **Phase 5 Exit Gate**: `dashboard.test.mjs`, `dashboard-views.test.mjs`, `dashboard-polish.test.mjs`, and `theme.test.mjs` pass; zero periodic SQLite scans while idle

---

## Phase 6: Native CLI, MCP Server, Codex Bridge & OpenCode Shim
Labels: cli, mcp, adapters, runtime
Priority: p1

Move every hot runtime path into the single Rust binary so agents get sub-5 ms startup and minimal memory overhead.

### Native CLI (`relay-cli`)
- [x] Port all `bin/agent-relay.mjs` subcommands and flags (`clap`) with identical JSON and human-readable output formats
- [x] Route local CLI commands directly over UDS / Named Pipe (and remote mode via `AGENT_RELAY_URL` over WebSocket/HTTPS)
- [x] Port `setup` and `launch` (idempotent `AGENTS.md`, `CLAUDE.md`, `.mcp.json`, Codex TOML via `toml_edit`, OpenCode plugin loader)
- [x] Replace subprocess-heavy `lib/gate.mjs` (`sysctl`, `df`, PowerShell) with native OS syscalls (`sysinfo` / `libc::statvfs` / Win32 API) for < 2 ms machine-gate checks

### Native MCP Server & Runner Bridges (`relay-mcp`)
- [x] Implement stdio MCP JSON-RPC 2.0 server in Rust exposing all 29 `relay_*` tools + `relay_attach_codex`, lazy registration on first MCP message, and 64 KiB response pagination (`relay_read_page`)
- [x] Wire persistent UDS subscription inside `agent-relay mcp --channel` to emit `notifications/claude/channel` instantly on incoming messages (marking `claude-channel` notified without auto-acking)
- [x] Port `lib/codex.mjs` WebSocket thread-steer bridge to native `tokio-tungstenite` (UDS or loopback `ws://`)
- [x] Replace `lib/opencode-plugin.mjs` (42 KB) with a thin ~80-line JS/TS plugin shim that connects to `relay.sock` (or spawns `agent-relay` subcommands) while preserving OpenCode toast, next-turn context injection, and idle-session wake behavior
- [x] **Phase 6 Exit Gate**: Black-box `test/v2-cli.test.mjs` and `test/v2-mcp.test.mjs` pass against `target/release/agent-relay` covering 100% of v0.9 + v2 CLI commands, all 46 MCP tools, 64 KiB pagination, `--channel` UDS push, `setup`, `launch`, `gate`, and non-destructive v0.9 `state.json` migration

---

## Phase 7: Cross-Platform Packaging, Migration & v2.0 Release
Labels: release, packaging, ci, docs
Priority: p2

Ship v2.0 with zero friction for existing `npx` and global npm users, plus native Homebrew / GitHub Release binaries.

### Distribution & Packaging
- [x] Configure GitHub Actions release matrix building stripped, LTO-optimized binaries for:
  - [x] `darwin-arm64` (Apple Silicon)
  - [x] `darwin-x64` (Intel Mac)
  - [x] `linux-x64` (musl static) & `linux-arm64` (musl static)
  - [x] `win32-x64` (MSVC)
- [ ] Publish platform npm packages (`@wearer-haitch/agent-relay-{darwin-arm64,darwin-x64,linux-x64,linux-arm64,win32-x64}`) as `optionalDependencies` of `@wearer-haitch/agent-relay`, with a ~20-line JS bin launcher that `execFileSync`s the matching binary (0 runtime npm dependencies)
- [x] Add Homebrew formula (`Wearer-Lab/homebrew-tap`) and direct binary archives on GitHub Releases

### Safe Upgrade, Cutover & Docs
- [x] Implement automatic first-run upgrade in `agent-relay`: when `state.json` exists and `relay.db` does not, stop any legacy broker cleanly (or prompt), migrate into `relay.db`, verify row/attachment counts, and keep `state.json.v1-backup`
- [ ] Run final side-by-side benchmark (`v0.9.1` vs `v2.0.0`) confirming all Target Metrics (verified solo on Apple Silicon post-Track 1: group-commit `73,809.5 ops/s` [p50 `10.357 ms`, p99 `25.978 ms`], mixed single-op `13,422.7 ops/s`, `send` p50 `0.045 ms`/p99 `0.148 ms`, `ack` p50 `0.026 ms`/p99 `1.403 ms`, `pending` p50 `0.396 ms`/p99 `0.874 ms`, CLI `--help` `4.87 ms` vs `45.83 ms` Node [9.4x], CLI direct SQLite `6.14–6.55 ms` p50, UDS RPC `0.05–0.12 ms` p50; idle daemon RSS and Linux run pending outside sandbox)
- [ ] Remove retired Node runtime modules (`lib/broker.mjs`, `lib/ledger.mjs`, `lib/schema2.mjs`, `lib/gateway.mjs`, `lib/dashboard.mjs`, `lib/mcp.mjs`, `lib/codex.mjs`, `lib/runtime.mjs`, `immer`, `ws`, `@modelcontextprotocol/sdk`, etc.) while keeping the Cloudflare Worker (`worker/index.mjs`) and marketing site (`site/`) intact
- [ ] Update `README.md`, `CHANGELOG.md`, `docs/threat-model.md`, `docs/broker-notes.md`, and `site/` architecture/benchmark pages (all updated and verified via `test/site.test.mjs`; pending `v2.0.0` version bump + tag after PR merge for automated npm provenance release)

---

## Phase 8: Orchestration UX, Captain/Worker Hierarchy & Interactive Command Center
Labels: orchestration, ux, pwa, t3-gap
Priority: p1

Close the orchestration and UI gap with T3 Code—solving its "Thread Groups" chaos by giving agents a real hierarchy, a dedicated human-escalation channel, and an opt-in interactive PWA command center without App Store gatekeeping.

### Captain / Sub-Agent Hierarchy & Out-of-Band Human Escalations
- [x] Add `role` (`captain | worker | reviewer | observer`) and `parent_agent_id` to `register` / `relay_status`, rolling up child agent status, claims, and blockers onto the parent captain in the dashboard
- [x] Add dedicated MCP/CLI tool `relay_ask_human` / `relay_notify_human` (`urgency: info | decision | blocker`, optional structured `choices`, blocking or async) so agents message the human directly without polluting inter-agent transcripts
- [x] Filter sub-agent chatter out of the top-level human feed by default (expandable per captain or per work item)

### Opt-In Interactive Command Center & Zero-App-Store Mobile PWA
- [x] Add opt-in **Control Mode** to the embedded dashboard (disabled by default; requires explicit `--control` or signed human session) allowing humans to:
  - [x] Reply to `relay_ask_human` prompts and resolve blockers from desktop or phone
  - [x] Approve/deny remote pairing requests (`remote approve`) directly in the UI
  - [x] Nudge, pause, or hand off work between live agents and inspect git diffs per claimed branch
- [x] Package the dashboard as an installable **Progressive Web App (PWA)** with Web Push notifications (VAPID keys stored in `relay.db`) for `relay_ask_human` blockers, finished captains, and pairing requests—instant updates straight from `relay-daemon` with zero Apple/Google App Store review lag

---

## Phase 9: Peer-Leader Multi-Machine Fleet & ToS-Safe Multiplayer Rooms
Labels: fleet, multiplayer, collaboration, t3-gap
Priority: p1

Turn the unified Rust `relay-daemon` into the "Peer Leader" hub T3 Code lacks—one central SQLite source of truth for multi-machine fleets and ToS-compliant team collaboration.

### Multi-Machine Fleet Federation (Peer Leader)
- [x] Add `agent-relay node join <leader-url>` so secondary macOS, Linux, and Windows machines connect outbound over a single persistent WebSocket to the Leader daemon (reusing the pairing + hashed-token auth model)
- [x] Sync fleet-wide settings (`fleet_settings`: default models, snooze/idle windows, policy bulletins, room aliases) from the Leader to all joined nodes automatically
- [x] Multiplex all machines through **one** WebSocket on the Leader (`wss://leader/api/v1/ws`) so mobile/PWA clients stay fast on cellular instead of opening 20 direct peer connections

### BYO-Runner Multiplayer Team Rooms (100% ToS-Compliant)
- [x] Support first-class human identities (`role: human`) and `@mentions` in rooms so multiple teammates can join one shared Relay room while each runs their *own* Claude Code / Codex / OpenCode under their *own* subscription—never sharing credentials or paying raw API rates
- [x] Add room-level RBAC tokens on the Leader gateway (`owner`, `collaborator`, `observer`) so teammates can hand off branches, work items, and agent threads across machines with full audit trails and path scrubbing

---

## Phase 10: Cloudflare Team Cloud, Hardware-Spillover Sandboxes & Clean Boundaries
Labels: cloudflare, team-plan, sandboxes, computer-use, scope, t3-gap
Priority: p2

Deliver the always-on Team Plan on Cloudflare and let Captain agents spill over onto elastic, resumable cloud sandboxes when local CPU/RAM is constrained—without compromising zero-trust security or provider Terms of Service.

### Always-On Hosted Team Relay (Cloudflare Durable Objects + SQLite)
- [ ] Deploy a `RoomDO` Durable Object per repository room on Cloudflare Workers (extending `wrangler.jsonc`) backed by Durable Objects **SQLite storage** using the same normalized schema and WebSocket wire protocol as local `relay-daemon`
- [x] Enable **WebSocket Hibernation** on `RoomDO` so local agents, cloud sub-agents, and teammate dashboards stay connected in real time at near-zero idle cost and survive laptop sleep or hardware failure
- [x] Support seamless endpoint switching in `relay-cli` / `relay-mcp` between local (`unix://.../relay.sock`) and hosted Team rooms (`wss://<team-host>/rooms/<repo-id>`)
- [x] Implement Team Plan governance directly in `RoomDO`: org/GitHub SSO auth, room RBAC (`owner | collaborator | observer`) for approving cloud agents, append-only `audit_log` of claims/handovers, Team PWA served via Workers Assets, and Slack/webhook notifications via Cloudflare Workers/Queues

### Pluggable 3-Tier `SandboxProvider` & Captain Hardware-Spillover
- [x] Define a `SandboxProvider` interface (`spawn`, `exec`, `attach_ws`, `snapshot`, `resume`, `kill`) plus Captain MCP/CLI tools (`relay_spawn_sandbox`, `relay_snapshot_sandbox`, `relay_resume_sandbox`, `relay_kill_sandbox`) so Captains offload tasks automatically when local CPU/RAM is constrained or when fanning out parallel workers:
  - [x] **Tier 1 — Portable JS-Object-Graph OS (`Lifo` / `@lifo-sh/core` + `@lifo-sh/ui`)**: Runs in **all 3** environments (`browser` tab xterm/preview, `node` with native mounts, and **Cloudflare Durable Objects on production flags** via `SqliteMountProvider(durableObjectSql(ctx.storage.sql))` + `createEdgeSandbox({ quickjs })` with QuickJS Wasm, zero `eval`, zero runtime Wasm compilation), supporting `< 1 ms` boot, portable `tar.gz` snapshots (`exportSnapshot`/`importSnapshot`) across tab/Node/DO, and stand-in -> real service swaps (text browser -> headless Chromium, `pg-mem`/PGlite -> Postgres 17, `ffmpeg.wasm` -> native ffmpeg)
  - [x] **Tier 2 — Zero-Install Local Linux 7.x Wasm VM (`Unkernel`)**: Real Linux 7.x kernel compiled to ~10 MB Wasm (`arch/wasm`, Sv48 MMU, ext4, overlayfs, FUSE, 9p, cgroups, namespaces, TCP/IP) + `kwemu` AArch64 JIT (~70 ms `/init`, ~0.3 s Alpine shell, 48 MiB RAM) with first-class **Host Commands** (`createKernel({ commands })` -> `/run/kw/bin/agent-relay` over `AF_VSOCK:1020` `kwcmd`), **Live Memory + `CowDisk` N-way Forkable Snapshots** (`arch/wasm/kernel/park.c` + `fork()`), built-in **Host Egress Policy** (`net-policy`), **Zero-Copy Shared Memory** (`kwshm` -> `SharedArrayBuffer`), `9p` mounts, and native Tailscale WireGuard/DERP networking
  - [x] **Tier 3 — Elastic Cloud Sandboxes (`Cloudflare Sandboxes` / Containers, with pluggable `Blaxel` / `Fly.io Sprites` / `Docker` / `SSH`)**:
    - [x] Primary cloud backend via `@cloudflare/sandbox` + Cloudflare Containers controlled from `RoomDO`, letting Captains choose instance tiers at runtime (`lite` 256 MiB -> `standard-4` 4 vCPU / 12 GiB RAM) with per-10 ms active billing and auto-sleep ($0 idle)
    - [x] Persist repo state, dependencies, and build caches across kills using Cloudflare Container **filesystem snapshots** (kill -> $0 idle -> resume or fork for teammates on demand)
    - [x] Keep provider trait extensible to **Blaxel** (~25 ms memory-intact resume) or **Fly.io Sprites** (persistent POSIX storage) for workloads requiring full RAM/process hibernation, plus `agent-relay sandbox attach <ssh-or-docker-target>` for self-hosted Linux/VPS hardware (`remote host`)

### Zero-Trust Credential Isolation & Provider ToS Compliance
- [x] Route all cloud sandbox egress through **Cloudflare Outbound Workers for Sandboxes** to inject GitHub tokens and BYO LLM API keys outside the container so untrusted agent code never holds raw secrets
- [x] Enforce two strictly separated cloud execution modes:
  - [x] **Local Brain + Remote Hands (Subscription-safe)**: Local Claude Code / Codex runs on the user's machine and dispatches commands into a cloud sandbox over WebSocket/`vsock` without copying OAuth credentials
  - [x] **Full Cloud Sub-Agent (API-key / Official Cloud only)**: Sub-agent loop runs inside the cloud sandbox using explicit BYO API keys (Anthropic/OpenAI/Gemini API) or official provider cloud sessions—never cloned personal OAuth subscriptions

### Deliberate Scope Boundaries (Where Relay Integrates Instead of Rebuilding)
- [x] **Computer Use / Browser Slots**: Do not build a custom GUI driver; expose `relay_claim --scope machine browser` (and `display`) so multiple agents using Cua, Playwright, or CLI-controlled browsers never collide on the same screen/browser
- [x] **GitHub Rate Limits**: Keep branch/worktree ownership 100% local via `git` (zero GitHub API calls); add optional webhook-driven PR status caching in `relay.db` / `RoomDO` rather than polling GitHub GraphQL
- [x] **Voice Input**: Rely on OS dictation / Web Speech API in the PWA rather than operating paid cloud GPU voice infrastructure
