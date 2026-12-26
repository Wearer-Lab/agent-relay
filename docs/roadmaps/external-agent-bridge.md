# External Agent Bridge Roadmap (Public Domain Universal Gateway)

> **Status**: Shipped in **v2.1.1** · **Version**: v2.1.1 · **Public Domain**: `relay.next-notes.com`
>
> **v2.1.1 runtime notes**: HubDO daemon token rotation now registers SHA-256 token hashes in `daemon_tokens` (`POST /cloud/daemon-tokens/register`), the outbound daemon bridge re-reads `~/.agent-relay/hub-token` on every reconnect attempt, diff-only `rooms_sync` eliminates idle Durable Object wakeups, and quota errors back off for 5 minutes. Covered by `test/external-bridge.test.mjs`, `test/cloud-pwa.test.mjs`, `test/site.test.mjs`, `test/voice-dictation.test.mjs`, and `test/waitlist.test.mjs`; see Section 2 of `docs/roadmaps/v2-production-readiness-and-issues.md` for the verified live pairing run on 2026-12-26.
> **Target External Agents**: Claude / Claude Code, ChatGPT / OpenAI Dots, Meta Muse / Muse Code, xAI Grok / Grok Bot

---

## 1. Executive Summary & Architectural Decision

### Problem
Local coding agents (Claude Code, Codex, OpenCode) coordinate at sub-millisecond speed via Agent Relay's local Rust daemon (`relay.db` SQLite WAL + UDS IPC). External cloud AI agents — **Claude**, **ChatGPT / Dots**, **Meta Muse**, and **xAI Grokbot** — run in cloud sandboxes with no LAN/Tailscale access and speak heterogeneous remote tool protocols.

### Selected Architecture: **Cloudflare Edge Universal Gateway (`HubDO`) + Outbound Hibernatable Daemon WebSocket**
Rather than exposing inbound ports on user machines (fragile behind NAT/CGNAT, single-machine only) or migrating local `relay.db` state to the cloud (high latency for local agents, split-brain risk), we adopt **Architecture B**:

```
External Cloud Agents (Claude · ChatGPT/Dots · Meta Muse · xAI Grokbot)
                                | HTTPS (port 443)
                                v
Cloudflare Worker on relay.next-notes.com
  |-- /.well-known/oauth-protected-resource[/mcp]   (RFC 9728)
  |-- /.well-known/oauth-authorization-server       (RFC 8414 + CIMD + DCR)
  |-- /oauth/{register,authorize,token,revoke}      (OAuth 2.1 + PKCE S256)
  |-- /mcp                                          (Streamable HTTP MCP)
  |     * 2026-07-28 stateless POST + 2025-11-25 session compatibility
  |-- /openapi.json + /api/v1/ext/*                 (OpenAPI 3.1 REST API)
  |     * Mandatory for consumer Meta Muse Custom Connectors & REST bots
  +-- /bridge/ws                                    (Daemon Outbound WSS)

Durable Object: HubDO (SQLite-backed + WebSocket Hibernation)
  * Zero idle GB-s cost via acceptWebSocket() + setWebSocketAutoResponse()
  * Strongly-consistent Grants, Pairing Codes, Machines, Room Aliases
  * Multiplexes N local machines behind one public domain
                ^                                    ^
                | Outbound WSS (zero inbound ports)  | Outbound WSS
Machine A (MacBook)                          Machine B (Linux Server)
  agent-relay daemon --hub                     agent-relay daemon --hub
  SQLite WAL (System of Record)                SQLite WAL (System of Record)
  Rooms: web-app, api-core                     Rooms: ml-pipeline
```

### Why This Wins Under Code Review
1. **Zero Inbound Ports / Zero Firewall Config**: Every local Rust daemon dials outbound WebSocket TLS to `/bridge/ws` on `relay.next-notes.com` (mirroring `fleet.rs`). Works behind NAT, CGNAT, hotel Wi-Fi, and corporate proxies.
2. **Multi-Machine Multiplexing Behind One Public Domain**: A single external agent session can call `list_rooms`, inspect rooms across MacBook + Linux workstation, and `switch_room` seamlessly within its approved `allowed_room_aliases`.
3. **Local Machine Remains System of Record (SoR)**: Local agents suffer **0 ms** added latency. `HubDO` caches room metadata (`<15ms` `list_rooms`) and forwards live read/write RPCs to the authoritative daemon, failing fast with deterministic `503` / JSON-RPC `-32001 MACHINE_OFFLINE` if a machine sleeps.
4. **WebSocket Hibernation Cost Floor**: `HubDO` uses `ctx.acceptWebSocket(server)`, `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`, and `ws.serializeAttachment({ machineId, daemonTokenHash, roomAliases })` so idle connections incur **0 GB-s** duration charges.
5. **Dual-Protocol Surface Covers All 4 Target Agents**:
   - **Claude / Claude Code**: Streamable HTTP `/mcp` + OAuth 2.1 PKCE (`S256`) + CIMD & strict DCR + Bearer fallback.
   - **ChatGPT / OpenAI Dots**: Streamable HTTP `/mcp` (`2026-07-28` stateless POST) + OAuth 2.1 PKCE + RFC 9207 `iss` + RFC 8707 `resource` (`aud` binding) + required tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`).
   - **Meta Muse / Muse Code**: OpenAPI 3.1 `/openapi.json` + `/api/v1/ext/*` with static Bearer token (for Consumer Muse Custom Connectors) AND `/mcp` (for Muse Code CLI & Directory Connectors).
   - **xAI Grok / Grokbot**: Streamable HTTP `/mcp` with OAuth 2.1 OR static `Authorization: Bearer` key (tight 13-tool surface avoids context bloat).

---

## 2. Security Threat Model & Hard Invariants

| # | Threat | Hard Invariant / Mitigation |
|---|--------|-----------------------------|
| **S1** | **Prompt Injection / Local Agent Impersonation** | Edge AND local daemon strip any caller-supplied `from`, `source`, `role`, `trust_level`, or `cloud` fields. Every external write is immutably stamped `{ source: "external", trust_level: "untrusted_external", agent_id: "ext:<client>:<grant_short>" }`. |
| **S2** | **Filesystem / Host Path Leakage** | Local paths (`/Users/...`, `/Volumes/...`) NEVER cross the daemon-to-edge boundary. Every room is mapped to an opaque `room_alias` (`^[a-z0-9][a-z0-9-]{1,39}$`). Daemon applies `scrub_paths()` to every outbound payload and error. |
| **S3** | **Local Execution / Lateral Movement** | External surface exposes ONLY room coordination tools (read/send/reply/search messages, list/claim/complete tasks, handoff, participants, status). Shell exec, file read/write, git ops, sandbox spawn, and daemon config are strictly absent from the allowlist. |
| **S4** | **Open DCR Abuse & SSRF** | `/oauth/register` validates `redirect_uris`: HTTPS only (or loopback `localhost` / `127.0.0.1` for local CLIs like Claude Code); rejects non-loopback IP literals, private/RFC1918/link-local/cloud-metadata IPs, `javascript:`, and `data:`. Supports CIMD (`client_id_metadata_document_supported: true`) without fetching private IPs. |
| **S5** | **Cross-Room Privilege Escalation** | Every grant stores an immutable JSON allowlist `allowed_room_aliases` and `tier` (`read-only` or `collaborate`). Every `/mcp` tool call and `/api/v1/ext/*` request verifies `room_alias ∈ grant.allowed_room_aliases` and `tier` before forwarding to the daemon (`403` / `insufficient_scope` otherwise). |
| **S6** | **Token Theft & Replay** | 256-bit CSPRNG tokens (`ar_ext_...`, `ar_at_...`, `ar_rt_...`, `ar_dm_...`) stored **only as SHA-256 hashes** in `HubDO` SQLite. Access tokens expire in 60 min; refresh tokens rotate on every use and **reuse of a rotated refresh token immediately revokes the entire grant family**. |
| **S7** | **Pairing Code Brute-Force** | 6-char Crockford Base32 pairing codes (`XXX-XXX`, excluding `I/L/O/U`), 10-minute TTL, single-use, hard 5-attempt lockout per code + per-IP rate limit. Proves physical presence on the user's local machine without requiring a cloud password account. |
| **S8** | **DoS / Abuse** | Per-token sliding-window rate limits in `HubDO` (60 req/min read, 15 req/min write), 64 KB max JSON request body, deterministic `429 Retry-After` and `413 Payload Too Large`. |
| **S9** | **Audience Confusion (RFC 8707)** | Access tokens bind `aud` to the canonical resource URI (`/mcp` or `/api/v1/ext` on the public origin). Requests with mismatched `aud` are rejected with `401`. |

---

## 3. Unified Consent & Pairing Flow

A single `grants` table in `HubDO` SQLite backs both OAuth 2.1 and direct API-key pairing:

1. **User starts local daemon connected to the public hub**:
   ```zsh
   agent-relay daemon --control --hub relay.next-notes.com
   ```
   (Or connects a running daemon via `agent-relay hub connect relay.next-notes.com`.)
2. **User generates a 6-character pairing code locally** (proving machine ownership & selecting allowed rooms + tier):
   ```zsh
   agent-relay pair --rooms web-app,api-core --tier collaborate
   ```
   The daemon registers the hashed 6-char code (`K7M-9PX`, 10-min TTL) with `HubDO` over its authenticated outbound WSS channel and prints:
   - Pairing code: `K7M-9PX`
   - MCP endpoint (Claude / ChatGPT / Grokbot): `/mcp` on `relay.next-notes.com`
   - OpenAPI spec (Meta Muse): `/openapi.json` on `relay.next-notes.com`
3. **External agent connects**:
   - **OAuth 2.1 flow** (Claude, ChatGPT/Dots, Grokbot OAuth): Client discovers `/.well-known/oauth-protected-resource/mcp` -> `/.well-known/oauth-authorization-server` -> redirects user to `/oauth/authorize` -> user enters `K7M-9PX`, reviews/narrows rooms & tier, clicks Approve -> `/oauth/token` exchanges PKCE `code_verifier` (`S256`) for `access_token` + rotating `refresh_token` + RFC 9207 `iss` + RFC 8707 `aud`.
   - **Direct Pairing flow** (Meta Muse Custom Connector, Grokbot API-key mode, scripts): `POST /api/v1/ext/pair/claim` with `{ "code": "K7M-9PX", "agent_name": "muse-reviewer" }` -> returns scoped `ar_ext_...` Bearer token + `allowed_rooms` + `tier`.
4. **Instant Revocation**:
   - `agent-relay grants list` / `agent-relay grants revoke <grant_id>` (or `POST /oauth/revoke`) revokes the grant in `HubDO` SQLite immediately (strong consistency, zero propagation delay).

---

## 4. Curated External Tool Surface (13 Tools)

Every MCP tool carries explicit MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) and maps 1:1 to the OpenAPI 3.1 REST facade at `/api/v1/ext/*`:

| # | MCP Tool Name | REST Endpoint | Tier | Annotations (`readOnly` / `destructive` / `openWorld`) |
|---|---|---|---|---|
| 1 | `list_rooms` | `GET /api/v1/ext/rooms` | `read-only` | `true / false / false` |
| 2 | `get_room_status` | `GET /api/v1/ext/rooms/{alias}/status` | `read-only` | `true / false / false` |
| 3 | `switch_room` | `POST /api/v1/ext/session/room` | `read-only` | `false / false / false` |
| 4 | `read_messages` | `GET /api/v1/ext/rooms/{alias}/messages` | `read-only` | `true / false / false` |
| 5 | `send_message` | `POST /api/v1/ext/rooms/{alias}/messages` | `collaborate` | `false / false / false` |
| 6 | `reply_in_thread` | `POST /api/v1/ext/rooms/{alias}/messages/{message_id}/reply` | `collaborate` | `false / false / false` |
| 7 | `search_messages` | `GET /api/v1/ext/rooms/{alias}/messages/search` | `read-only` | `true / false / false` |
| 8 | `list_tasks` | `GET /api/v1/ext/rooms/{alias}/tasks` | `read-only` | `true / false / false` |
| 9 | `claim_task` | `POST /api/v1/ext/rooms/{alias}/tasks/{task_id}/claim` | `collaborate` | `false / false / false` |
| 10 | `release_or_complete_task` | `POST /api/v1/ext/rooms/{alias}/tasks/{task_id}/status` | `collaborate` | `false / false / false` |
| 11 | `post_handoff` | `POST /api/v1/ext/rooms/{alias}/handoffs` | `collaborate` | `false / false / false` |
| 12 | `list_participants` | `GET /api/v1/ext/rooms/{alias}/participants` | `read-only` | `true / false / false` |
| 13 | `ping_daemon` | `GET /api/v1/ext/rooms/{alias}/ping` | `read-only` | `true / false / false` |

---

## 5. Phased Implementation Plan

### Phase 1: Cloudflare Edge `HubDO` & Worker Routing [x] Complete
- **Files**: `worker/hub-do.mjs`, `worker/hub-auth.mjs`, `worker/hub-mcp.mjs`, `worker/hub-openapi.mjs`, `worker/index.mjs`, `wrangler.jsonc`
- **Deliverables**:
  - [x] `HubDO` Durable Object with SQLite schema (`machines`, `rooms_cache`, `pairing_codes`, `oauth_clients`, `auth_codes`, `grants`, `refresh_tokens`, `audit_log`).
  - [x] WebSocket Hibernation (`/bridge/ws`) with `ctx.acceptWebSocket()`, `setWebSocketAutoResponse("ping" -> "pong")`, `ws.serializeAttachment()`, and correlation-ID RPC multiplexer (`requestId` -> Promise with timeout & `503 MACHINE_OFFLINE` fail-fast).
  - [x] `wrangler.jsonc` updated with `HUB_DO` (`v1`) + `ROOM_DO` (`v2`) Durable Object bindings + `run_worker_first` routes for `/mcp`, `/.well-known/*`, `/oauth/*`, `/openapi.json`, `/bridge/*`, `/login`, `/auth/*`, `/teams/*`, `/api/*`.

### Phase 2: Unified OAuth 2.1 + PKCE + CIMD/DCR + 6-Char Pairing Code Consent [x] Complete
- **Files**: `worker/hub-auth.mjs`, `worker/hub-do.mjs`
- **Deliverables**:
  - [x] `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`.
  - [x] `POST /oauth/register` (stateless HMAC-SHA256 DCR with SSRF-proof `redirect_uri` validation) + CIMD metadata support.
  - [x] `GET /oauth/authorize` & `POST /oauth/authorize` (clean dark-mode consent page matching Agent Relay design system: enter 6-char pairing code, review/select rooms & tier, approve/deny; returns RFC 9207 `iss`).
  - [x] `POST /oauth/token` (PKCE `S256`, RFC 8707 `resource`/`aud`, 60-min access token, rotating refresh token with reuse-detection family revocation).
  - [x] `POST /oauth/revoke` (RFC 7009 instant revocation).
  - [x] `POST /api/v1/ext/pair/claim` (6-char Crockford Base32 direct pairing for Meta Muse / Grokbot / scripts, 5-attempt lockout, 10-min TTL).

### Phase 3: Dual Protocol Surface (`/mcp` Streamable HTTP + `/api/v1/ext/*` OpenAPI 3.1) [x] Complete
- **Files**: `worker/hub-mcp.mjs`, `worker/hub-openapi.mjs`, `worker/hub-do.mjs`
- **Deliverables**:
  - [x] `POST /mcp` (and `GET`/`DELETE`/`OPTIONS /mcp`) supporting MCP `2026-07-28` stateless POST and `2025-11-25` session compatibility (`initialize`, `notifications/initialized` -> `202 Accepted`, `tools/list`, `tools/call`, `ping`).
  - [x] `401` with `WWW-Authenticate: Bearer resource_metadata="...", scope="..."`, `403` with `error="insufficient_scope"`.
  - [x] `/openapi.json` (valid OpenAPI 3.1.0 spec for Meta Muse Custom Connectors) + `/api/v1/ext/*` REST endpoints sharing the exact same authorization, rate-limiting, and RPC forwarding layer as `/mcp`.
  - [x] Immutable `source: "external"`, `trust_level: "untrusted_external"`, `agent_id: "ext:<client>:<grant_short>"` stamping on all writes.

### Phase 4: Rust Local Daemon & CLI Hub Bridge [x] Complete
- **Files**: `crates/relay-daemon/src/hub_bridge.rs`, `crates/relay-daemon/src/lib.rs`, `crates/relay-cli/src/main.rs`
- **Deliverables**:
  - [x] Outbound persistent WSS bridge (`hub_bridge.rs`) with exponential backoff, heartbeat pings, opaque `room_alias` generation/mapping (`slugify`), strict `scrub_paths()` on every outbound payload/error, and local `RelayStore` dispatch for all 13 external operations.
  - [x] Double-enforcement of `source: "external"` & `trust_level: "untrusted_external"` inside the Rust daemon (defense in depth even if edge were compromised).
  - [x] CLI commands:
    - `agent-relay login --hub <url> [--token <ar_dm_...>]`
    - `agent-relay daemon --hub <url> [--machine-id <id>] [--hub-token <tok>]`
    - `agent-relay hub connect <url> [--machine-id <id>]`
    - `agent-relay pair --rooms <a,b> --tier <read-only|collaborate> [--hub <url>]`
    - `agent-relay grants list|revoke <id> [--hub <url>]`

### Phase 5: End-to-End Verification & Multi-Agent Test Suite [x] Complete
- **Files**: `test/external-bridge.test.mjs`, Rust unit tests in `crates/relay-daemon/src/hub_bridge.rs`
- **Test Matrix**:
  1. **Claude / Claude Code Persona**: RFC 9728 discovery -> DCR (loopback & HTTPS callback) -> OAuth 2.1 PKCE `S256` consent with 6-char pairing code -> `POST /mcp` (`initialize` -> `notifications/initialized` 202 -> `tools/list` -> `list_rooms` -> `switch_room` -> `send_message` -> `read_messages` -> `claim_task` -> `post_handoff`).
  2. **ChatGPT / OpenAI Dots Persona**: OAuth 2.1 with RFC 9207 `iss` + RFC 8707 `resource` (`aud` check) -> `2026-07-28` stateless `POST /mcp` (no session ID) -> verifies all 13 tools expose `readOnlyHint`, `destructiveHint`, `openWorldHint`.
  3. **Meta Muse Persona**: Fetches `/openapi.json` (validates OpenAPI 3.1.0 structure) -> claims 6-char code via `POST /api/v1/ext/pair/claim` -> calls `GET /api/v1/ext/rooms`, `POST /api/v1/ext/rooms/:alias/messages`, `GET /api/v1/ext/rooms/:alias/messages` across multiple connected machines.
  4. **xAI Grok / Grokbot Persona**: Static Bearer key on `POST /mcp` -> collaborates across Room A (Machine 1) and Room B (Machine 2) with local agents.
  5. **Adversarial Security Suite**:
     - Unapproved room access -> `403` / `insufficient_scope`.
     - Read-only grant attempting `send_message` -> `403` / `insufficient_scope`.
     - Spoofed `from: "captain"` / `source: "local"` -> stripped and overwritten with `ext:<client>:<grant_short>` + `untrusted_external`.
     - Filesystem path leakage check (`/Users/...` never appears in any response).
     - SSRF / bad `redirect_uri` in `/oauth/register` -> `400`.
     - Refresh token reuse -> revokes entire grant family immediately.
     - 5 failed pairing code guesses -> locked out (`429`/`403`).
     - Disconnected machine -> deterministic `503` / JSON-RPC `-32001 MACHINE_OFFLINE` while `list_rooms` still succeeds from cache.
     - Rate limiting (`429 Retry-After`) and oversized body (`413`).

---

## 6. Multi-Tenant Isolation, Encryption at Rest & Mode 2 Team Shared Rooms

### 6.1 Physical Per-User Isolation (`HubDO` per `tenant_id`)
- Every user signs in via GitHub or Google OAuth (`/login` -> `/auth/github` or `/auth/google` -> `/auth/callback` -> `/auth/me`), deriving a deterministic 16-char `tenant_id` (`sha256("agent-relay:tenant:v1:<provider>:<sub_or_id>").slice(0, 16)`) and an `HttpOnly; Secure; SameSite=Lax` `ar_session` cookie plus a tenant-bound daemon token (`ar_dm_<tenantId>_<random>`) saved via `agent-relay login --hub relay.next-notes.com --token <ar_dm_...>`.
- Each user gets their own physically isolated Cloudflare Durable Object (`env.HUB_DO.idFromName("u:" + tenantId)`) with its own SQLite database, WebSocket pool, room namespace, and grants table. Two users hosting a room named `web-app` never share a database or collide.
- **Zero-Shared-DB O(1) Edge Routing**: All tokens (`ar_at_<tid>_...`, `ar_rt_<tid>_...`, `ar_ac_<tid>_...`, `ar_ext_<tid>_...`, `ar_dm_<tid>_...`) and pairing codes (`<tid>-XXX-XXX`) embed `tenant_id` in the prefix so `worker/index.mjs` routes directly to `u:<tid>` with zero central lookup table.
- **Stateless HMAC-SHA256 DCR**: `POST /oauth/register` mints tamper-proof `ar_cli_<b64url(payload)>.<b64url(sig)>` client IDs verified cryptographically inside any user's `HubDO` with zero shared DCR database.

### 6.2 Per-Tenant & Per-Team AES-256-GCM Encryption at Rest
- `worker/hub-crypto.mjs` implements `TenantCipher`: derives a distinct 256-bit AES-GCM Data Encryption Key via HKDF-SHA256 from the Cloudflare Worker secret `HUB_KEK` + `salt = "tenant:" + tenantId` (or `salt = "team:" + teamRoomKey` for Mode 2 rooms).
- Stored metadata in `HubDO` (`machines.hostname`, `rooms_cache.display_name`, `grants.client_name`, `grants.allowed_rooms_json`, `audit_log.details_json`) and message/task payloads in `RoomDO` (`messages.body`, `messages.summary`, `members.display_name`, `handoffs.reason`) are encrypted as `enc:v1:<b64url(iv||ct||tag)>` before hitting SQLite.
- Raw SQLite inspection returns ciphertext only; plaintext is never written to disk when `HUB_KEK` is configured.

### 6.3 Two Collaboration Modes Side-by-Side
1. **Mode 1 — Personal / Solo (`mode: "local"`)**: Local Mac SQLite (`relay.db`) is the sole system of record. `HubDO("u:<tenantId>")` stores zero messages and forwards external agent RPCs over the daemon's outbound WebSocket.
2. **Mode 2 — Team Shared Room (`mode: "shared"`)**: One isolated `RoomDO("t:<teamId>:<roomAlias>")` SQLite instance at the edge acts as the authoritative sync middle ground (`/teams/:teamId/rooms/:roomAlias/*`).
   - **Membership & RBAC**: Room creator bootstraps as `owner` (`POST .../members/init`), mints one-time SHA-256-hashed invite tokens (`POST .../members/invite`), and teammates join (`POST .../members/join`) as `collaborator` or `observer`. Non-members receive `403`.
   - **Cursor-Based Delta Sync (Zero DB Cloning)**: Teammate daemons call `POST .../sync` with `{ since_cursor, push_events }` to push local writes and pull **only** events with `cursor > since_cursor`, keeping a fast local SQLite mirror without ever cloning full databases.
   - **Offline Resilience**: When bound on a user's `HubDO` (`POST /bridge/team-rooms/bind`), external agents (Claude, ChatGPT/Dots, Meta Muse, Grokbot) route directly from `HubDO` -> `RoomDO` (`/ext-rpc`), so team collaboration continues even when one teammate's laptop sleeps.

### 6.4 Cloud Command Center PWA & Live Team Onboarding [x] Complete
- **Files**: `worker/cloud-pwa.mjs`, `worker/index.mjs`, `worker/hub-do.mjs`, `test/cloud-pwa.test.mjs`, `site/index.html`, `site/app.js`
- [x] Dedicated per-user Cloud PWA at `/u/<tenantId>` (with `/app` and `/pwa` redirects, strict cross-tenant `403` isolation, and 6-view Command Center matching the local PWA design system).
- [x] In-browser controls via `/api/cloud/*` for daemon token generation, 6-char external agent pairing & grant revocation, live room messages/participants/tasks, and room-by-room Team Room creation, one-time invite links (`/join`), and member inspection.
- [x] Website updated with direct GitHub/Google OAuth sign-in CTAs in the header, hero, popup modal, and Team section (replacing the obsolete waitlist form).
