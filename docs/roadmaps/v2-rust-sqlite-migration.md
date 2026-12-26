# Agent Relay v2: Rust + SQLite (WAL) + UDS/WebSocket Migration
Status: **`v2.1.1` released and published on npm (2026-12-26)** (`Cargo.toml` + `package.json` at `2.1.1`), including the Rust + SQLite WAL core, External Agent Universal Gateway (`HubDO`), Multi-Tenant OAuth Login, AES-256-GCM Encryption at Rest, Mode 2 Team Shared Rooms (`RoomDO` cursor-delta sync), Cloud Command Center PWA (`/u/<tenantId>`), redesigned marketing site with live GitHub OAuth sign-up, published platform npm `optionalDependencies` packages plus root `@wearer-haitch/agent-relay` with Trusted Publishers configured, live Homebrew tap with real `2.1.1` SHA-256 checksums, and retirement of the legacy Node runtime (`lib/*.mjs`) with remaining tests running against the Rust binary. Verified: macOS/Linux/Windows CI matrix + Linux benchmark workflow + live Cloudflare HubDO/external pairing after quota reset + live local Portless daemon on `relay.localhost`. **Open items remaining:** real-device cross-browser voice dictation QA (`[ ]`), and Phase 7 benchmark target closure (`[-]`). **Deliberately deferred / partial scope (not shipped despite older `[x]` marks):** Phase 10 Lifo, Unkernel, Cloudflare Containers, container filesystem snapshots, and Outbound Worker deployment; Phase 8 browser `pushManager.subscribe()` wiring and additional push triggers.

**Checkbox legend (updated 2026-12-26):** `[x]` = implemented and verified (or a deliberate non-goal/integration boundary that is in place); `[-]` = partially implemented (core code exists, but stated sub-scope is unshipped, unwired, or narrower than the spec); `[ ]` = open / not implemented (includes explicitly deferred cloud sandbox tiers that are not shipped).

Labels: v2, rust, sqlite, architecture, performance, external-bridge, multi-tenant, team-sync, t3-gap, roadmap

Goal: Replace the multi-process Node.js + monolithic `state.json` + HTTP/1.1 long-poll architecture with a single static Rust binary backed by embedded SQLite (WAL mode) and persistent Unix Domain Socket / Named Pipe / WebSocket push—without breaking `npx @wearer-haitch/agent-relay`, existing runner integrations (Codex, Claude Code, OpenCode), or user data.

## Target Metrics (Baseline vs. v2 Gate vs. Measured)

| Metric | v0.9.1 Baseline (Node + `state.json`) | v2 Target (Rust + SQLite WAL + UDS/WS) | Measured v2 (Apple Silicon, Release Solo) | Status |
| --- | --- | --- | --- | --- |
| Group-commit write throughput (1,400 agents / 9k msgs) | ~118 ops/s | **20,000+ ops/s** | **73,809.5 ops/s** (p50 `10.357 ms`, p99 `25.978 ms`; +69.9% over initial v2 `43,446.5 ops/s`) | **Exceeded (3.7x target)** |
| Mixed single-op throughput (6,800 ops: send/inbox/ack/claim/pending) | ~118 ops/s | **10,000+ ops/s** | **13,422.7 ops/s** Apple solo (+41.7% over initial v2 `9,471.1 ops/s`); **8,175.4 ops/s** on Linux CI shared 4-vCPU runner | **Met on Apple solo; below target on Linux CI (`[-]` Phase 7 gate)** |
| Write p99 latency (`send` / `claim` / `ack`) | ~170 ms | **< 0.5 ms** | `send` p50 `0.045 ms` / p99 **`0.148 ms`**; `claim` p99 **`0.112 ms`**; `ack` p50 `0.026 ms` / p99 `1.403 ms` | **`send`/`claim` met; `ack` p99 1.40 ms misses `<0.5 ms` (`[-]`)** |
| `pending` SQL aggregation latency (9k msgs / 1,400 agents) | Full $O(M \times R)$ JS scan | **<= 2 ms** | p50 **`0.396 ms`** / p99 **`0.874 ms`** | **Met** |
| CLI cold-start (`--help`) + single UDS RPC | ~100–150 ms (`--help` `45.83 ms`) | **< 4 ms** (static binary + 1 UDS frame) | `--help` **`4.87 ms`** Apple solo (9.4x faster than Node) / **`2.1 ms`** on Linux CI; CLI direct SQLite **`6.14–6.55 ms`** p50; UDS RPC **`0.05–0.12 ms`** p50 | **UDS met; `--help` met on Linux CI (`2.1 ms`), 4.87 ms (> 4 ms) on Apple solo** |
| Local push delivery / UDS RPC latency | ~5–50 ms (long-poll + 2nd disk rewrite) | **< 0.1 ms** (in-memory broadcast -> UDS) | UDS RPC p50: `agents` **`0.05 ms`**, `ack` **`0.06 ms`**, `inbox` **`0.08 ms`**, `send` **`0.12 ms`** | **Mostly met (`send` p50 `0.12 ms` slightly above `0.1 ms`)** |
| Idle memory (broker + gateway + dashboard) | ~150–250 MB (3–4 Node processes) | **< 15 MB** (1 unified daemon) | Live installed daemon **4.12–6.03 MiB RSS** per process (2 daemons, 10.16 MiB total); fresh benchmark daemon **8.88 MiB idle / 10.81 MiB post-RPC** (`docs/roadmaps/reports/v2-macos-live-daemon-rss.json`, `v2-cli-uds-rss.json`) | **Met** |
| Ledger capacity ceiling (SQLite DB size at 1,400 agents / 9k msgs) | 10,000 msgs / 64 MiB hard cap | **1,000,000+ msgs / multi-GB** | **8.25 MB** (`8,249,344` bytes; `WITHOUT ROWID` + partial index `idx_deliveries_pending`) | **Schema/footprint sized for it; 1M-msg ceiling extrapolated from 9k-msg DB, not directly benchmarked** |

## Phase Status Summary (Re-audited against code, npm registry and live state 2026-12-26)

Counts below are computed from the actual checkbox lines under each phase (including nested sub-bullets and Phase 15 recap items), so they add up to the file totals.

| Phase | Done `[x]` | Partial `[-]` | Open `[ ]` | Implementation summary |
| --- | --- | --- | --- | --- |
| Phase 0 (Baseline & Cargo workspace) | 11 | 0 | 0 | Complete |
| Phase 1 (SQLite WAL `relay-store`) | 16 | 0 | 0 | Complete; Phase 1 exit gate met |
| Phase 2 (Coordination & conformance) | 8 | 0 | 0 | Complete; `npm test` / `test:v2` on Rust binary green |
| Phase 3 (UDS / Named Pipe IPC) | 7 | 0 | 0 | Complete (NDJSON framing; MessagePack deferred by design) |
| Phase 4 (Embedded remote gateway) | 15 | 0 | 0 | Complete |
| Phase 5 (Live-push dashboard) | 5 | 0 | 0 | Complete |
| Phase 6 (CLI, MCP, Codex, OpenCode) | 9 | 0 | 0 | Complete; 46 MCP tools in `tools/list` (line text updated from stale "29 + attach") |
| Phase 7 (Packaging, npm & release) | 10 | 1 | 0 | 5 platform npm packages + root `2.1.1` now **published on npm** and Homebrew tap live with real SHA-256s; `- [-]` final side-by-side benchmark misses listed targets |
| Phase 8 (Orchestration UX & PWA) | 7 | 1 | 0 | Hierarchy, `ask_human` and Control Mode done; `- [-]` Web Push: server VAPID/AES-GCM + SW handler done, but `pwa.js` `subscribeWebPush` is stubbed (no `pushManager.subscribe()`) and push triggers only cover `ask_human` |
| Phase 9 (Fleet & multiplayer rooms) | 5 | 0 | 0 | Complete |
| Phase 10 (Team Cloud & sandboxes) | 10 | 4 | 4 | Hosted `RoomDO` team rooms/webhooks done. Sandboxes **partial/not shipped**: `[-]` on `SandboxProvider` (`attach_ws` missing, Docker `exec`/`pause` semantics, no auto-spillover daemon loop), Tier 3 header, Outbound Workers routing (unbound handler), execution-mode enforcement (JS adapters only); `[ ]` unshipped on Lifo, Unkernel, Cloudflare Containers, and container filesystem snapshots |
| Phase 11 (`relay.localhost` / portless) | 8 | 0 | 0 | Complete; live Portless daemon re-verified healthy |
| Phase 12 (External Agent Gateway) | 9 | 0 | 0 | Complete; live `hubConnected: true` on `relay.next-notes.com` |
| Phase 13 (Multi-tenant, AES-GCM, Mode 2) | 14 | 0 | 0 | Complete (Google OAuth code exists but hidden until env vars provisioned) |
| Phase 14 (Cloud PWA & website) | 6 | 0 | 0 | Complete |
| Phase 15 (Production hardening tracker) | 16 | 2 | 1 | Recap items (counts above include recaps of earlier phases): P1 npm distribution done; `- [-]` sandbox recap and benchmark cross-ref; `[ ]` real-device cross-browser voice QA |
| **Total (169 checkbox lines)** | **156** | **8** | **5** | Only **1 unique open QA task** (real-browser voice verification) plus the Phase 7 benchmark gate (`[-]`); deferred sandbox cloud tiers are tracked explicitly as unshipped (`[ ]`) or partial (`[-]`) |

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
- [x] Run `node scripts/bench-broker.mjs --json` on macOS and Linux; record baseline throughput, p50/p99 per op, and RSS memory in `docs/roadmaps/reports/v2-baseline.json` (macOS baseline recorded 2026-12-25 under shared-machine load: mixed 23.4/47.0 ops/s, peak RSS 611.47 MiB / footprint 722.24 MiB; Linux baseline from `.github/workflows/bench.yml` run 51867432350 recorded in the `linux` section: mixed 63.7/84.8 ops/s, peak RSS 944.74 MiB, full report in `docs/roadmaps/reports/v2-linux-benchmark.json`)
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
- [x] Wire a test harness flag (`AGENT_RELAY_BIN=/path/to/target/release/agent-relay`) via `npm run test:v2` running black-box V2 suites (`v2-cli`, `v2-remote`, `v2-mcp`, `v2-conformance`, `team-worker`, `dashboard*`, `theme`, `site` — 79/79 passing) while migrating legacy `npm test` suites to the same Rust binary (252/252 passing)
- [x] **Phase 2 Exit Gate**: 100% of coordination, ack/receipts, claims/handoffs, workitems, ownership, registry, attachments, and migration tests pass on macOS (`cargo test --workspace` verified locally; `npm test` 252 passing and `npm run test:v2` 79 passing locally after all legacy suites were migrated to the Rust binary) and across Linux & Windows GitHub Actions CI — run `51874752947` (commit `495952e`) passed all 8 CI matrix/package jobs on macOS 15 Intel, Ubuntu and Windows with Node 20 and 22; Rust v2 CI run `51874752964` passed macOS/Linux/Windows.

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
- [x] Implement stdio MCP JSON-RPC 2.0 server in Rust exposing all 46 `relay_*` MCP tools (verified count in `tools/list` in `crates/relay-mcp/src/lib.rs`, including `relay_attach_codex`, `relay_ask_human`/`relay_notify_human`, `relay_read_page`, and the 4 `relay_*_sandbox` tools), lazy registration on first MCP message, and 64 KiB response pagination (`relay_read_page`)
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
- [x] Publish platform npm packages (`@wearer-haitch/agent-relay-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-x64}`) as `optionalDependencies` of `@wearer-haitch/agent-relay`, with a thin zero-dependency JS bin launcher that `execFileSync`s the matching binary (0 runtime npm dependencies) *(Completed and published 2026-12-26)*
  - *Published and verified*: All five `@wearer-haitch/agent-relay-*@2.1.1` platform packages and root `@wearer-haitch/agent-relay@2.1.1` (`latest`) are live on npm; `npx --yes @wearer-haitch/agent-relay@2.1.1 --version` returns `agent-relay 2.1.1`. Manifests are generated by `scripts/gen-platform-packages.mjs`; `release-v2.yml` stages and publishes platform packages first and `release.yml` waits for them before publishing root; `release-check.mjs` validates manifests/lockfiles/launcher/archive. `bin/agent-relay.mjs` resolves `AGENT_RELAY_BIN`, source `target/release`, or the matching platform package.
  - *Bootstrap + OIDC*: The five brand-new package names were bootstrap-published once by maintainer `haitch.diy` from the CI-built `npm-package-*` artifacts of run `51886607411` (npm OIDC trusted publishing cannot debut a new package name; unset `NODE_AUTH_TOKEN` had turned `setup-node` npmrc placeholder into a literal bearer token and caused `E404` on `PUT`). Each platform package now has a Trusted Publisher (`release-v2.yml`, environment `npm`, `npm publish` allowed via `npm trust --allow-publish`). Root `2.1.1` published via `release.yml` with OIDC and provenance. Re-runs of `release-v2.yml` (`51886607411`) and `release.yml` (`51886607405`) concluded `success`. Hardening in `d5b0edc` adds fail-fast unpublished-package preflight, explicit `NODE_AUTH_TOKEN` handling, `upload-artifact@v7`/`download-artifact@v8`, and `scripts/bootstrap-npm-platforms.mjs`.
- [x] Add Homebrew formula (`Wearer-Lab/homebrew-tap`) and direct binary archives on GitHub Releases *(Completed 2026-12-26: `packaging/homebrew/agent-relay.rb` has `on_macos`/`on_arm`/`on_intel`/`on_linux` blocks, versioned GitHub Release archive URLs, four `sha256` fields, no em-dash and a `--version` test. `scripts/update-homebrew-formula.mjs` regenerates it from `SHA256SUMS.txt`; `.github/workflows/release-v2.yml` validates/builds archives, regenerates the formula, attaches it to the release, and pushes `Formula/agent-relay.rb` to `Wearer-Lab/homebrew-tap` via `HOMEBREW_TAP_DEPLOY_KEY`/`HOMEBREW_TAP_TOKEN`. The tap repo exists and the deploy-key secret is configured; the `v2.1.1` release computed real SHA-256 checksums, verified in both the GitHub Release `agent-relay.rb` asset and `Wearer-Lab/homebrew-tap`. The checked-in `packaging/homebrew/agent-relay.rb` on `main` still has placeholder `000...` hashes until regenerated from a release `SHA256SUMS.txt`; install via the tap or release asset.)*

### Safe Upgrade, Cutover & Docs
- [x] Implement automatic first-run upgrade in `agent-relay`: when `state.json` exists and `relay.db` does not, stop any legacy broker cleanly (or prompt), migrate into `relay.db`, verify row/attachment counts, and keep `state.json.v1-backup`
- [-] Run final side-by-side benchmark (`v0.9.1` vs `v2.0.0`) confirming all Target Metrics (verified solo on Apple Silicon post-Track 1: group-commit `73,809.5 ops/s` [p50 `10.357 ms`, p99 `25.978 ms`], mixed single-op `13,422.7 ops/s`, `send` p50 `0.045 ms`/p99 `0.148 ms`, `ack` p50 `0.026 ms`/p99 `1.403 ms`, `pending` p50 `0.396 ms`/p99 `0.874 ms`, CLI `--help` `4.87 ms` vs `45.83 ms` Node [9.4x], CLI direct SQLite `6.14–6.55 ms` p50, UDS RPC `0.05–0.12 ms` p50. Fresh macOS side-by-side reports recorded 2026-12-25 in `docs/roadmaps/reports/v2-final-side-by-side.json` and `v2-cli-uds-rss.json` under shared-machine load ~10–33: 4,179.5 mixed ops/s, RSS 8.88–10.81 MiB; Linux CI run 51867432350 (`docs/roadmaps/reports/v2-linux-benchmark.json`): group-commit **32,924.9 ops/s** vs 20,000 target, mixed **8,175.4 ops/s** vs 10,000 target, `send` p99 **0.074 ms**, `pending` p99 **0.792 ms**, CLI `--help` **2.1 ms** vs Node 37.34 ms (17.8x), UDS RPC p50 **0.08–0.12 ms**, idle daemon RSS **11.14 MiB** vs 15 MB target, legacy Node mixed 63.7/84.8 ops/s. Remaining to close this `[-]` gate (re-checked against Target Metrics 2026-12-26): (1) Linux fresh mixed throughput is below 10k (`8,175.4 ops/s` vs `10,000`) on the shared 4-vCPU runner, so a quiet/dedicated Linux run is needed; (2) `ack` p99 `1.403 ms` misses `<0.5 ms`; (3) `send` UDS RPC p50 `0.12 ms` slightly misses `<0.1 ms`; (4) Apple solo `--help` `4.87 ms` misses `<4 ms` (Linux CI `--help` `2.1 ms` does meet it); additionally the 1,000,000-message ceiling is extrapolated from the 9k-message DB rather than directly benchmarked.)
- [x] Remove retired Node runtime modules (`lib/broker.mjs`, `lib/ledger.mjs`, `lib/schema2.mjs`, `lib/gateway.mjs`, `lib/dashboard.mjs`, `lib/mcp.mjs`, `lib/codex.mjs`, `lib/runtime.mjs`, `immer`, `ws`, `@modelcontextprotocol/sdk`, etc.) while keeping the Cloudflare Worker (`worker/index.mjs`) and marketing site (`site/`) intact (`852e416`: thin zero-dependency `bin/agent-relay.mjs` launcher, only `lib/opencode-shim.mjs` + Rust-embedded `lib/dashboard/assets/*` retained; all migrated legacy tests run against `target/release/agent-relay`; `npm test` 252 passing, `npm run test:v2` 79 passing, `cargo test --workspace` passing)
- [x] Update `README.md`, `CHANGELOG.md`, `docs/threat-model.md`, `docs/broker-notes.md`, and `site/` architecture/benchmark/security/start pages (verified via `test/site.test.mjs` and released through `v2.0.4`)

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
- [-] Package the dashboard as an installable **Progressive Web App (PWA)** with Web Push notifications (VAPID keys stored in `relay.db`) for `relay_ask_human` blockers, finished captains, and pairing requests *(Partial - server crypto/storage and SW handler exist; browser subscription and extra triggers not wired)*
  - *Implemented*: `/pwa` installable PWA (`pwa.html`, `pwa.css`, `pwa.js`); `vapid_keys` and `push_subscriptions` tables in `relay.db`; RFC 8292 ES256 VAPID JWT signing and RFC 8291 `aes128gcm` payload encryption in `crates/relay-daemon/src/web_push.rs` (unit-tested); endpoints `/api/v1/vapid-public-key` and `/api/v1/push/subscriptions` (+ `/api/v1/push/subscribe`); inline service worker `PWA_SW` served at `/sw.js` with a `'push'` -> `showNotification` listener (`lib.rs`); server push fan-out invoked on `HumanEscalationCreated` (`relay_ask_human`).
  - *Not implemented / unwired (why `[-]`)*: `subscribeWebPush` in `lib/dashboard/assets/pwa.js` does **not** call `pushManager.subscribe()`. It POSTs a placeholder subscription (`endpoint: location.origin + '/sw-push-local'`, `p256dh` set to the server's own VAPID public key, `auth: 'pwa'`), so no real browser push subscription is ever created and server push POSTs cannot reach a real push service/device end-to-end today. Server push fan-out is also only wired for `relay_ask_human` escalations, not for finished captains or pairing requests.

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
- [x] Configure and implement `RoomDO` Durable Object per shared team room in `wrangler.jsonc` (`ROOM_DO` binding + SQLite migration `v2`) and `worker/room-do.mjs` backed by Durable Objects **SQLite storage** with AES-256-GCM encryption, RBAC membership/invites, and cursor-delta sync (live `wrangler deploy` tracked in Phase 13)
- [x] Enable **WebSocket Hibernation** on `RoomDO` so local agents, cloud sub-agents, and teammate dashboards stay connected in real time at near-zero idle cost and survive laptop sleep or hardware failure
- [x] Support seamless endpoint switching in `relay-cli` / `relay-mcp` between local (`unix://.../relay.sock`) and hosted Team rooms (`wss://<team-host>/rooms/<repo-id>`)
- [x] Implement Team Plan governance directly in `RoomDO`: org/GitHub SSO auth, room RBAC (`owner | collaborator | observer`) for approving cloud agents, append-only `audit_log` of claims/handovers, Team PWA served via Workers Assets, and Slack/webhook notifications *(Completed 2026-12-26: `worker/room-do.mjs` adds `webhooks` + `webhook_deliveries` SQLite tables, `webhook_set`/`webhook_list`/`webhook_delete`/`webhook_deliveries` RPCs, event filtering, HMAC-SHA256 signatures (`X-Agent-Relay-Signature`), Slack and generic payload formatting (`worker/webhooks.mjs`), exponential retry backoff persisted in SQLite, and Durable Object alarms; unit-tested in `test/team-worker.test.mjs`. No Cloudflare Queues binding was required.)*

### Pluggable `SandboxProvider` & Captain Hardware-Spillover (Local Docker/SSH + Opt-In Adapters; Cloud Tiers Experimental/Planned)
- [-] Define a `SandboxProvider` interface (`spawn`, `exec`, `attach_ws`, `snapshot`, `resume`, `kill`) plus Captain MCP/CLI tools (`relay_spawn_sandbox`, `relay_snapshot_sandbox`, `relay_resume_sandbox`, `relay_kill_sandbox`) so Captains can offload tasks when local CPU/RAM is constrained or when fanning out parallel workers *(Partial - core tools and adapters implemented; `attach_ws` and container-create semantics missing)*
  - *Implemented*: The 4 Captain MCP sandbox tools exist in `crates/relay-mcp/src/lib.rs`; `worker/sandbox-provider.mjs` providers implement `spawn`, `exec`, `snapshot`, `resume`, `kill`; `dispatch_sandbox_provider` runs real local `docker:`/`ssh:` subprocesses or posts to a Team Cloud Worker (`AGENT_RELAY_SANDBOX_API_URL` / `AGENT_RELAY_SANDBOX_API_TOKEN`) via `worker/team-worker.mjs` RBAC-checked `/sandboxes/*`, and returns explicit `metadata-only` or `501 SANDBOX_RUNTIME_UNAVAILABLE` when no provider/credentials are configured.
  - *Gaps (why `[-]`)*: `attach_ws` is not implemented in any provider. Local Docker targets an already-running container (`docker exec` for spawn/exec, `docker pause` for snapshot, `docker unpause` for resume, `docker rm -f` for kill; no `docker run` create-on-spawn or filesystem snapshot). Offload is invoked explicitly through the MCP tools; `dispatch_sandbox_provider` is only called from `relay-mcp` (there is no autonomous CPU/RAM spillover scheduler inside `relay-daemon`).
  - [ ] **Tier 1 (Portable JS-Object-Graph OS: `Lifo` / `@lifo-sh/core` + `@lifo-sh/ui`) - Not shipped (experimental/planned scope decision; recorded 2026-12-26)**: `worker/sandbox-provider.mjs` accepts an injected optional Lifo runtime, but `@lifo-sh/core`/`@lifo-sh/ui`, QuickJS Wasm and real `tar.gz` snapshots are not bundled or deployed. `RoomDO`'s `lifo_exec`/`lifo_snapshot`/`lifo_restore` are explicitly experimental SQLite key-value/JSON envelopes (`format: lifo-sqlite-json-v1`), not a production sandbox. Documented in `site/skills/cloud-sandboxes/SKILL.md`. (`[ ]` instead of `[x]`: the runtime itself is not implemented/shipped.)
  - [ ] **Tier 2 (Zero-Install Local Linux 7.x Wasm VM: `Unkernel`) - Not shipped (planned/experimental scope decision; recorded 2026-12-26)**: only the `UnkernelLocal` metadata/enum stub and an adapter accepting an injected runtime exist; no Wasm Linux kernel, `kwemu`, `AF_VSOCK` or `CowDisk` runtime is bundled. Documented in `site/skills/cloud-sandboxes/SKILL.md`. (`[ ]` because the VM is not shipped.)
  - [-] **Tier 3 (Elastic Cloud Sandboxes: `Cloudflare Sandboxes` / Containers, `Blaxel`, `Fly.io Sprites`, `Docker`, `SSH`) - Partial: Docker/SSH + Blaxel/Fly adapters implemented; Cloudflare Containers and its snapshots not shipped**:
    - [ ] Primary cloud backend via `@cloudflare/sandbox` + Cloudflare Containers controlled from `RoomDO` - **Not shipped / planned-experimental**: no `@cloudflare/sandbox` dependency or Container binding is added to `wrangler.jsonc`/`wrangler.team.jsonc` (keeps the free-plan Worker deployable); `CloudflareSandboxProvider` only works with an injected `getSandbox` runtime and is documented as experimental.
    - [ ] Persist repo state, dependencies, and build caches across kills using Cloudflare Container filesystem snapshots - **Not implemented** (depends on deferred Cloudflare Containers binding). Provider-API snapshot/resume calls exist for Blaxel/Fly adapters.
    - [x] Extensible provider adapters: real local `docker:`/`ssh:` subprocess execution in `crates/relay-mcp/src/lib.rs` (with the `exec`/`pause` semantics noted above), generic `AGENT_RELAY_SANDBOX_API_URL` Team Cloud HTTP POST, and dedicated Blaxel + Fly.io Sprites REST adapters in `worker/sandbox-provider.mjs` (spawn/exec/snapshot/resume/kill) covered by `test/team-worker.test.mjs` with mocked `fetch` (live provider accounts require `BLAXEL_API_KEY` / `FLY_API_TOKEN`).

### Zero-Trust Credential Isolation & Provider ToS Compliance
- [-] Route all cloud sandbox egress through **Cloudflare Outbound Workers for Sandboxes** to inject GitHub tokens and BYO LLM API keys outside the container - **Handler implemented and unit-tested, routing NOT deployed/bound (partial)**: `worker/outbound-proxy.mjs` implements allowlist-only host injection and a sandbox outbound handler export, is unit-tested in `test/team-worker.test.mjs`, and is documented in `site/skills/cloud-sandboxes/SKILL.md`; it is intentionally not bound or deployed in Wrangler because Cloudflare Sandboxes/Containers are deferred, so live sandbox egress is not currently routed through it.
- [-] Enforce two strictly separated cloud execution modes *(Partial coverage: enforced in JS `SandboxProvider` adapters, not in Rust local `docker:`/`ssh:` dispatch)*:
  - [x] **Local Brain + Remote Hands (Subscription-safe)** (`local-brain-remote-hands`): Local Claude Code / Codex runs on the user's machine and dispatches commands into a cloud sandbox without copying OAuth credentials; supported in `worker/sandbox-provider.mjs` mode validation.
  - [x] **Full Cloud Sub-Agent (API-key / Official Cloud only)** (`full-cloud-subagent`): Sub-agent runs using explicit BYO API keys (Anthropic/OpenAI/Gemini API) or official provider cloud sessions - never cloned personal OAuth subscriptions. `assertToSCompliantMode` in `worker/sandbox-provider.mjs` rejects invalid mode names and blocks forbidden OAuth credential env keys (`CLAUDE_OAUTH_TOKEN`, `CODEX_OAUTH_TOKEN`, `ANTHROPIC_SESSION_COOKIE`, `OPENAI_SESSION_COOKIE`) on JS provider `spawn` calls. **Gap (why parent is `[-]`)**: Rust's local `docker:`/`ssh:` subprocess path in `dispatch_sandbox_provider` does not call `assertToSCompliantMode`.

### Deliberate Scope Boundaries (Where Relay Integrates Instead of Rebuilding)
- [x] **Computer Use / Browser Slots**: Do not build a custom GUI driver; expose `relay_claim --scope machine browser` (and `display`) so multiple agents using Cua, Playwright, or CLI-controlled browsers never collide on the same screen/browser
- [x] **GitHub Rate Limits**: Keep branch/worktree ownership 100% local via `git` (zero GitHub API calls); add optional webhook-driven PR status caching in `relay.db` / `RoomDO` rather than polling GitHub GraphQL
- [x] **Voice Input**: Rely on OS dictation / Web Speech API in the PWA rather than operating paid cloud GPU voice infrastructure

---

## Phase 11: Local Hostname (`relay.localhost`), Background `portless` Dashboard & Release Hardening (`v2.0.1`–`v2.0.4`)
Labels: dx, localhost, portless, pwa, skills, security, release
Priority: p1

Polish daily developer ergonomics, eliminate npm CVEs, ship a redesigned Command Center PWA, and make the local dashboard zero-friction and port-free.

### Friendly Local Hostname & Detached `portless` Dashboard
- [x] Add RFC 6761 `relay.localhost` subdomain support across Rust `relay-daemon` and `relay-cli` (originally also Node `lib/dashboard.mjs`, later retired) (honoring `PORT`, `PORTLESS_URL`, `AGENT_RELAY_HTTP`, `AGENT_RELAY_LOCAL_HOST`, `AGENT_RELAY_LOCAL_URL`)
- [x] Make `agent-relay dashboard [--control]` start **detached in the background via `portless` by default** (trusted local HTTPS at `relay.localhost/` and `relay.localhost/pwa`, logging to `~/.agent-relay/daemon.log`), auto-detecting already-running instances via `/health`, auto-starting the `portless` proxy when needed, and falling back cleanly to `relay.localhost:47820` when `--no-portless` or `portless`/`npx` is unavailable
- [x] Add `--foreground`, `--no-portless`, and `--name <alias>` opt-out/customization flags
- [x] Make local loopback dashboard unauthenticated by default while enforcing optional `AGENT_RELAY_DASHBOARD_SECRET` bearer auth when configured

### PWA Redesign, `SKILL.md` Catalog & CI/Security Hardening
- [x] Redesign standalone Command Center `/pwa` (`lib/dashboard/pwa.html`, `pwa.css`, `pwa.js`) using the official Dashboard & Site design system and serve it consistently from both the Rust binary and the npm package
- [x] Ship downloadable `SKILL.md` catalog (`agent-relay`, `cloud-sandboxes`, `remote-fleet`) on `site/skills/` and Worker endpoints `GET /api/skills` + `GET /api/skills/:id`
- [x] Fix v0.9.1 migrator edge cases (`--verify`, 24-hour `migration_grace_until` window, zero historical delivery fan-out), in-place `setup` rewiring (`.mcp.json`, Codex `config.toml`, `.opencode/plugins/`), and Windows/home-directory path defaults (`PRAGMA user_version = 5`)
- [x] Resolve all 8 npm CVEs (`npm audit` clean in `v2.0.2`), pin GitHub Actions Rust CI macOS runner (`macos-15-intel`), and add automated local Cloudflare site deployment (`scripts/deploy-cloudflare.mjs` + `.githooks/pre-push`)

---

## Phase 12: Public Domain External Agent Universal Gateway (`relay.next-notes.com`)
Labels: external-bridge, mcp, openapi, oauth21, cloudflare, security
Priority: p0

Enable external cloud AI agents — **Claude / Claude Code**, **ChatGPT / OpenAI Dots**, **Meta Muse / Muse Code**, and **xAI Grok / Grokbot** — to collaborate directly with local coding agents across multiple machines behind one public domain (`relay.next-notes.com`), with zero inbound ports on user hardware. Full architecture spec: `docs/roadmaps/external-agent-bridge.md`.

### Cloudflare Edge `HubDO` & Outbound Hibernatable Daemon Bridge
- [x] Implement `HubDO` SQLite-backed Durable Object (`worker/hub-do.mjs`) with WebSocket Hibernation (`acceptWebSocket`, `setWebSocketAutoResponse("ping" -> "pong")`, `serializeAttachment`) and correlation-ID RPC multiplexing across N connected local machines
- [x] Implement outbound persistent WSS bridge in the Rust daemon (`crates/relay-daemon/src/hub_bridge.rs`) with exponential backoff, heartbeat pings, opaque `room_alias` slug mapping, and local `RelayStore` dispatch for all 13 external coordination tools
- [x] Wire CLI commands in `crates/relay-cli/src/main.rs`: `agent-relay daemon --hub <host>`, `agent-relay hub connect`, `agent-relay pair --rooms <a,b> --tier <read-only|collaborate>`, and `agent-relay grants list|revoke`

### Dual-Protocol Surface & Unified OAuth 2.1 + Pairing Consent
- [x] Implement Streamable HTTP `/mcp` (`worker/hub-mcp.mjs`) supporting MCP `2026-07-28` stateless POST + `2025-11-25` session compatibility with all 13 curated room tools (`list_rooms`, `switch_room`, `get_room_status`, `read_messages`, `send_message`, `reply_in_thread`, `search_messages`, `list_tasks`, `claim_task`, `release_or_complete_task`, `post_handoff`, `list_participants`, `ping_daemon`) and required tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`)
- [x] Implement OpenAPI 3.1.0 `/openapi.json` and REST facade `/api/v1/ext/*` (`worker/hub-openapi.mjs`) for Meta Muse Custom Connectors and REST bots
- [x] Implement OAuth 2.1 + PKCE (`S256`) + CIMD + SSRF-proof DCR (`/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`), RFC 9728 / RFC 8414 discovery (`/.well-known/*`), RFC 9207 `iss`, RFC 8707 `resource`/`aud` binding, rotating refresh tokens with reuse-detection family revocation, and 6-char Crockford Base32 pairing codes (`POST /api/v1/ext/pair/claim` with 10-min TTL and 5-attempt lockout)

### Defense-in-Depth Security & Multi-Agent Verification
- [x] Enforce immutable `ext:<client>:<grant_short>` identity and `source: "external"` / `trust_level: "untrusted_external"` stamping at **both** edge (`HubDO`) and local Rust daemon (`hub_bridge.rs`), stripping any spoofed caller fields
- [x] Enforce strict `scrub_paths()` on all outbound payloads/errors, 64 KB body cap (`413`), sliding-window per-token rate limits (`429 Retry-After`), and deterministic `503` / `-32001 MACHINE_OFFLINE` fail-fast while serving cached `list_rooms`
- [x] Verify all 4 target agent personas (Claude, ChatGPT/Dots, Meta Muse, Grokbot) plus adversarial security tests in `test/external-bridge.test.mjs` and Rust unit tests in `crates/relay-daemon/src/hub_bridge.rs`

---

## Phase 13: Multi-Tenant Per-User Isolation, Multi-User OAuth Signup, AES-256-GCM Encryption & Mode 2 Team Shared Rooms
Labels: multi-tenant, oauth, encryption, team-sync, durable-objects, security
Priority: p0

Guarantee zero shared-database leakage between independent users on `relay.next-notes.com`, encrypt stored edge metadata/messages at rest with per-tenant/per-team keys, and cleanly support both solo local-first workflows (Mode 1) and multi-user remote team rooms (Mode 2).

### Multi-User Signup & Physically Isolated Per-User `HubDO`
- [x] Implement multi-user account sign-in (`worker/index.mjs`): `/login`, `/auth/github`, `/auth/google`, `/auth/callback`, `/auth/me` with signed `HttpOnly; Secure; SameSite=Lax` `ar_session` cookie and deterministic `tenant_id` (`sha256("agent-relay:tenant:v1:<provider>:<sub_or_id>").slice(0, 16)`)
- [x] Add `agent-relay login --hub <host> [--token <ar_dm_...>]` in `crates/relay-cli/src/main.rs` to persist tenant-scoped daemon credentials (`ar_dm_<tenantId>_...`) under `~/.agent-relay/hub-auth.json` (`0600`)
- [x] Isolate every user into a dedicated `HubDO` Durable Object (`env.HUB_DO.idFromName("u:" + tenantId)`) with its own SQLite database, WebSocket pool, room namespace, and grants table
- [x] Implement zero-shared-DB O(1) edge routing via tenant-prefixed tokens (`ar_at_<tid>_...`, `ar_rt_<tid>_...`, `ar_ac_<tid>_...`, `ar_ext_<tid>_...`, `ar_dm_<tid>_...`) and pairing codes (`<tid>-XXX-XXX`), plus stateless HMAC-SHA256 DCR client IDs (`ar_cli_<payload>.<sig>`)

### Per-Tenant & Per-Team AES-256-GCM Encryption at Rest
- [x] Implement `worker/hub-crypto.mjs` (`TenantCipher`) deriving 256-bit AES-GCM Data Encryption Keys via HKDF-SHA256 from Worker secret `HUB_KEK` + unique tenant/team salt (`tenant:<tid>` or `team:<teamRoomKey>`)
- [x] Encrypt sensitive `HubDO` metadata (`machines.hostname`, `rooms_cache.display_name`, `grants.client_name`, `grants.allowed_rooms_json`, `audit_log.details_json`) and `RoomDO` payloads (`messages.body`, `messages.summary`, `members.display_name`, `handoffs.reason`) as `enc:v1:<b64url(iv||ct||tag)>` before SQLite writes

### Mode 1 (Solo Local-First) vs. Mode 2 (Team Shared `RoomDO` Cursor-Delta Sync)
- [x] Preserve **Mode 1 (`local`)** as default: local SQLite (`relay.db`) is the sole system of record; `HubDO` stores zero messages
- [x] Implement **Mode 2 (`shared`)** in `worker/room-do.mjs` + `worker/index.mjs` (`/teams/:teamId/rooms/:roomAlias/*`) with isolated `RoomDO("t:<teamId>:<roomAlias>")` SQLite Durable Objects:
  - [x] Membership RBAC (`owner`, `collaborator`, `observer`) with `POST .../members/init`, one-time SHA-256-hashed invite minting (`POST .../members/invite`), and teammate onboarding (`POST .../members/join`)
  - [x] Cursor-based delta sync (`POST .../sync` with `{ since_cursor, push_events }`) so teammates sync only incremental events (`cursor > since_cursor`) without cloning full databases
  - [x] Offline resilience via `POST /bridge/team-rooms/bind` routing `HubDO` -> `RoomDO` `/ext-rpc` directly when a teammate's laptop is offline
- [x] Verify end-to-end multi-tenant isolation, raw-SQLite ciphertext checks, OAuth login, stateless DCR, and Mode 2 team invite/RBAC/sync/offline-external-agent collaboration (`test/external-bridge.test.mjs`: 29/29 passing)

### Production Cutover (Cloudflare `relay.next-notes.com`)
- [x] Provision Cloudflare Worker secrets (`HUB_KEK`, `SESSION_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`) via `npx wrangler secret put` (optional `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` ready whenever Google OAuth is enabled)
- [x] Validate production bundle & Durable Object migrations (`HUB_DO` `v1`, `ROOM_DO` `v2`, static `site/` assets) with `npx wrangler deploy --dry-run` for `v2.1.0` cutover

---

## Phase 14: Cloud Command Center PWA (`/u/<tenantId>`), Live Team Sign-Up & Website Overhaul (`v2.1.0`)
Labels: cloud-pwa, onboarding, website, ux, release
Priority: p0

Deliver a complete end-to-end user journey on `relay.next-notes.com` from landing page to either zero-account local install or dedicated Cloud Workspace + room-by-room Team collaboration.

### Dedicated Per-User Cloud PWA & Management API
- [x] Build `worker/cloud-pwa.mjs` matching the official Agent Relay design system (dark/light theme, 6-view Command Center rail, gauges, strips, and live room radio log) served at `/u/<tenantId>` (with `/app` and `/pwa` redirects and strict cross-tenant `403` isolation)
- [x] Add authenticated browser API (`/api/cloud/overview`, `/api/cloud/daemon-token`, `/api/cloud/pair`, `/api/cloud/grants/revoke`, `/api/cloud/rooms/:alias/snapshot`, `/api/cloud/rooms/:alias/messages`, `/api/cloud/teams/rooms`, `/api/cloud/teams/:teamId/rooms/:roomAlias/{invite,join,members}`)
- [x] Add `/join?team=...&room=...&invite=...` one-time room-scoped invite landing page that enforces OAuth login before redeeming a single shared room without exposing private rooms
- [x] Verify end-to-end OAuth login -> `/u/<tenantId>` -> daemon token -> pairing -> Team Room invite/isolation in `test/cloud-pwa.test.mjs`

### Website Content Audit, Em-Dash Removal & Live Team Sign-Up
- [x] Audit and rewrite `site/index.html`, `site/product/`, `site/dashboard/`, `site/architecture/`, and `site/security/` to lead with clear user value, fix outdated "no cloud / no account" contradictions, and remove all 26 em-dashes across the site and Cloud PWA
- [x] Replace the obsolete Team waitlist form (`#team`) and first-visit waitlist popup (`site/app.js`) with live GitHub/Google OAuth sign-up CTAs

---

## Phase 15: Production Hardening, Automated Daemon Lifecycle & Issue Tracking (`v2.1.1`)
Labels: production, user-flow, auth, connection, local-env, cloudflare, tracking
Priority: p0

Track and resolve every local environment, user flow, authentication, connection, and production issue discovered during live end-to-end testing of `relay.localhost/` and `relay.next-notes.com`. Full itemized tracker (Fixed / In Progress / Pending): `docs/roadmaps/v2-production-readiness-and-issues.md`.

### Fixed (`c29dcf0`, `a4bad32`, `1fede89`, `e98b43b`, `1845dc1`, `a808557`, `852e416`, `ce28713`, `909974a`, `e8ef410`)
- [x] **UX & Ergonomics**: Searchable real-time room switcher, universal one-click copy buttons on all snippets/commands, and hold-to-record SVG microphone with live transcription preview across Local Dashboard (`--control` composer only), Local PWA, and Cloud PWA (`site/` hosts the shared `site/assets/voice.js` module loaded by Cloud PWA; marketing HTML pages do not mount a voice composer)
- [x] **Zero-Friction Local Daemon Lifecycle**: Enriched `/health` (`pid`, `portless`, `control`, `hub`, `hubConnected`, `hubError`), `POST /api/v1/shutdown`, `~/.agent-relay/daemon.pid`, `agent-relay stop`, `--restart`, and automatic stale/mismatched daemon replacement (eliminates manual `pkill`/`lsof` and Portless 404s on `relay.localhost/`)
- [x] **Single-Step Cloud Login & Token Rotation**: `agent-relay login --hub <host> --token <token>` saves the token and automatically restarts the Portless daemon connected to Cloud; `HubDO` registers newly minted tokens in `daemon_tokens` to rotate machine auth cleanly without `403 Daemon token mismatch`
- [x] **Bridge Diagnostics & Durable Objects Quota Hardening**: Default daemon log level to `info`, surface exact `[hub-bridge]` HTTP status/body errors, preserve WebSocket upgrade headers in Worker `/bridge/ws` forwarding, switch `rooms_sync` to deterministic diff-only updates, add 5-minute backoff on DO quota errors, and throttle Cloud PWA polling to `#connect` only while awaiting a machine
- [x] **Local 2.1.1 rebuild, install, Cloudflare deploy and live verification** (2026-12-26 ~00:20–00:22 UTC): Built/installed/codesigned `/opt/homebrew/bin/agent-relay` 2.1.1, restarted daemon connected to `relay.next-notes.com` (`hubConnected: true`, `machineId: sergemcair-2-local`, 19/19 rooms online), verified external pairing claim via 6-char code → scoped bearer token → `/api/v1/ext/rooms` + `ping_daemon` `pong:true` → grant revoked. Worker version `69829cb2-574f-4927-9638-76fa1476bc6d` deployed by pre-push; Durable Objects Free-tier quota block cleared after the post-00:00 UTC redeploy. Latest rebuilt binary (with delivery-flush and auto-spawn fixes) reinstalled and daemon restarted as PID 90209 with `hubConnected: true`.
- [x] **Google OAuth CTA safely hidden when unconfigured**: `worker/cloud-pwa.mjs` and site hide Google sign-in unless env vars are provisioned; tests cover the hidden behavior.
- [x] **Packaging, deployment hygiene, AppleDouble cleanup, Node runtime retirement, benchmarks**: v2.1.1 platform `optionalDependencies` packaging + release workflows + `release-check`; single pre-push Cloudflare deploy path with validation-only workflow and `cf 1.0` migration decision; `._*`/`.DS_Store` cleanup and `.gitignore`; legacy `lib/*.mjs` removed and all legacy suites migrated to Rust (`npm test` 252/252, `npm run test:v2` 79/79); idle RSS measured 4.1–6.0 MiB live / 8.9–11.7 MiB benchmark (< 15 MB); Linux benchmark CI recorded (`docs/roadmaps/reports/v2-linux-benchmark.json`: group commit 32,924.9 ops/s, idle RSS 11.14 MiB, 17.8x CLI `--help` speedup).

- [x] **CI matrix, Windows parity and branch protection**: CI run `51874752947` passed all 8 jobs (macOS 15 Intel, Ubuntu, Windows; Node 20 & 22; packed install); Rust v2 CI `51874752964` passed all three OS checks; branch protection required contexts updated from stale `macos-latest` names to `macos-15-intel` + current Ubuntu/Windows matrix contexts.
- [x] **Windows test/CLI parity fixes** (`e8ef410`, `f994039`, `caee399`, `495952e`): named-pipe path mapping and cleanup-before-removal ordering, newline-based UDS clients avoiding Windows half-close truncation, `gate` verbatim-path/mount matching, `ownership` native path separators, `diagnose-codex` named-pipe probe, clearer `work-import` missing-file error, and dynamic free-port allocation.

### Completed Audit Follow-Up (Audit Findings from 2026-12-25, Resolved 2026-12-26)
Full details and acceptance evidence are tracked in `docs/roadmaps/v2-production-readiness-and-issues.md` (Section 2). Six of the seven audited items are fully done (`[x]`); item 3 (sandboxes) is `[-]` because its documentation/honesty audit finding is closed while the deferred cloud sandbox runtimes remain unshipped.
- [x] **Local Dashboard (`/`) voice dictation**: `/assets/voice.js` is loaded before `dashboard.js`; `lib/dashboard/index.html`, `dashboard.js`, and `dashboard.css` implement the `--control`-only composer with hold-to-record SVG mic, live transcript, and authenticated `POST /api/v1/control/nudge`; snapshot reports `control`; `test/voice-dictation.test.mjs` (8/8) and dashboard suites cover binding, POST body/auth, and read-only refusal.
- [x] **Local daemon Portless verification**: Disabled the conflicting direct-port LaunchAgent (backed up), fixed isolated `stop` so it never probes the shared Portless alias, installed/codesigned the latest 2.1.1 binary and restarted with `agent-relay dashboard --restart --control --hub relay.next-notes.com` (no `--no-portless`); `/health` reports `portless: true`, `hubConnected: true`, `control: true`; `https://relay.localhost/` and `https://relay.localhost/pwa` return HTTP 200.
- [-] **Phase 10 Sandboxes (partial implementation; cloud tiers not shipped)**: Local `docker:`/`ssh:` and generic Team Cloud dispatch are supported; opt-in Blaxel/Fly.io Sprites REST adapters are implemented and tested with mocked fetch. Lifo QuickJS/DO, Unkernel Wasm, Cloudflare Containers, container filesystem snapshots, and Outbound Worker deployment are explicitly rescoped as planned/experimental (not bundled/deployed in 2.1.1), with explicit unavailable errors, `lifo-sqlite-json-v1` KV envelopes, and updated PWA copy. Additional partial gaps: `attach_ws` unimplemented, Docker uses `exec`/`pause` on an existing container, and ToS OAuth-key checks only run in JS adapters. Documented in Phase 10, `site/skills/cloud-sandboxes/SKILL.md`, README, threat model, and engine docs.
- [x] **Phase 10 `RoomDO` notifications**: Implemented SQLite-backed room webhooks (`webhooks`/`webhook_deliveries`), HMAC-SHA256 signatures, Slack/generic formatting, event filtering, SSRF URL blocking, exponential backoff, DO alarms, and `webhook_set`/`webhook_list`/`webhook_delete`/`webhook_deliveries` RPCs (`worker/webhooks.mjs`, `worker/room-do.mjs`), covered in `test/team-worker.test.mjs`.
- [x] **Homebrew formula completion**: Multi-arch `on_macos`/`on_linux` URL + `sha256` formula, em-dash removed, generator `scripts/update-homebrew-formula.mjs`, `release-v2.yml` regeneration + GitHub Release attachment + `Wearer-Lab/homebrew-tap` publish, tap repo created and `HOMEBREW_TAP_DEPLOY_KEY` configured; `scripts/release-check.mjs` validates formula and generator. Real `v2.1.1` SHA-256 checksums are live on GitHub Release `v2.1.1` and in `Wearer-Lab/homebrew-tap` (checked-in source file keeps placeholder hashes until regenerated).
- [x] **Site skills & README hygiene**: All em-dashes removed from `site/skills/**/*.md`, `site/README.md`, site HTML and Homebrew formula; skills and index updated to `v2.1.1` with accurate scope; `test/site.test.mjs` recursively enforces no em-dashes, version consistency, and experimental sandbox wording.
- [x] **Secondary roadmap version sync**: `docs/roadmaps/external-agent-bridge.md`, `docs/roadmaps/remote-agents.md`, and `docs/roadmaps/ack-backlog.md` updated to `v2.1.1` with daemon token rotation, reconnect token re-read, diff-only `rooms_sync`, quota backoff and live verification notes.

### Distribution Status & Remaining Open / Partial Blockers
- [x] **P1 Distribution (completed 2026-12-26)**: Published `@wearer-haitch/agent-relay@2.1.1` (via `release.yml` OIDC with provenance) and all five platform `optionalDependencies` packages at `2.1.1` to npm (`dist-tag latest = 2.1.1`). The five new platform names were bootstrap-published once from CI-built artifacts of run `51886607411` and now have Trusted Publishers configured (`release-v2.yml`, environment `npm`, `npm publish` allowed). Both release workflows re-ran green; `npx` install verified. Also note Phase 8's separate Web Push item in this file is `- [-]` (browser `pushManager.subscribe` stubbed).
- [ ] **P2/P3 QA & Cleanup**: Cross-browser hold-to-record voice verification on real macOS Chrome/Safari and iOS/Android PWA browsers.
- [-] **Benchmark target closure (cross-reference to Phase 7 `[-]` gate, counted once in totals for this subsection)**: Remaining metric misses listed in Phase 7 (`ack` p99, `send` UDS p50, Apple solo `--help` p50, Linux shared-runner mixed throughput).
