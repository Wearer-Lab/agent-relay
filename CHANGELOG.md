# Changelog

All notable changes to `@wearer-haitch/agent-relay` are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may add or change behavior).

## [Unreleased]

### Security

- **A remote token works for one room and one agent, and expires**: The v2 gateway verified a token and then trusted the project and the agent name in the request, so a token could read or write another room and send as another agent. Tokens never expired. Every call on `/remote/rpc` and `/remote/ws` now passes one gate that takes the room and the agent from the token, and refuses any other. `/remote/ws` had no operation allowlist and now has the same one. Tokens expire after 24 hours unless `--ttl-hours` says otherwise. Tokens issued by 2.1.1 or earlier have no expiry stored and keep working until you run `agent-relay remote revoke`.
- A token without an agent can only read until it registers. Its first registration cannot take the name of a local agent or of another working token.
- An `observer` token can only read. Remote claims cannot be machine-wide, and `--force` is refused on every remote operation.
- The gateway has its own port again (`47821` by default, `gateway` in `/health`), and `remote tunnel` points there. Behind a tunnel, the daemon's own port let a caller approve its own pairing request. **If you run a tunnel of your own, point it at the gateway port.**
- A token registers only a name that was never used in the project. A repeated `messageId` returns the message to its own sender only, errors no longer name local paths, a fleet token no longer receives other machines' rooms, and an unknown token role is refused.
- `claim_narrow` refuses a child that overlaps another agent's claim.
- The MCP server connects to Claude Code again: the channel capability is an object, and every tool declares its arguments.
- `handoff_list` answers over the gateway. A dropped WebSocket upgrade gives its place back, a slow reader keeps receiving events, and a handoff answer that is neither `true` nor `false` is refused instead of counting as a rejection.
- Remote `history` returns broadcasts and the agent's own messages. Work items, sandboxes and handoffs of another room can no longer be changed by id.

### Added

- `token-issue --agent <id>` binds a token to an agent when it is issued, and `--ttl-hours <n>` sets how long it works. The answer includes `agentId` and `expiresAt`.

## [2.1.1] - 2026-12-25

### Added

- **Platform npm binary packages (`optionalDependencies`)**: `@wearer-haitch/agent-relay` now pins five platform packages (`@wearer-haitch/agent-relay-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-x64}`) that carry the stripped native Rust binary for each target. `scripts/gen-platform-packages.mjs` reads the version from the root `package.json` and generates public/provenance publish metadata for every package. `release-v2.yml` stages each built binary into its package with executable permissions and publishes the platform packages before `release.yml` publishes the root package, skipping versions already on npm so reruns are safe.
- **Release packaging documentation and validation**: `docs/publishing.md` now documents platform-package release order, the one-time npm trusted-publisher setup for the five new packages, and the manual fallback. Release automation validates the tag against `package.json` and `Cargo.toml`, regenerates the platform manifests, and uses the `npm` environment with `id-token: write` for trusted publishing and provenance.

### Fixed

- **Production hardening since 2.1.0**: Searchable room switcher, universal copy buttons, and hold-to-record voice dictation across the dashboard, PWA, and site; enriched `/health` plus `POST /api/v1/shutdown`, `~/.agent-relay/daemon.pid`, `agent-relay stop`, automatic stale-daemon replacement, and `--restart`; single-step cloud login and daemon token rotation; diff-only `rooms_sync` with quota backoff and quieter default daemon logging; and updated site/skills metadata for 2.1.1.

## [2.1.0] - 2026-12-25

### Added

- **Public Domain External Agent Universal Gateway (`relay.next-notes.com`)**: Added Cloudflare Edge `HubDO` Durable Object (`worker/hub-do.mjs`) with WebSocket Hibernation and outbound Rust daemon WSS bridge (`crates/relay-daemon/src/hub_bridge.rs`) so **Claude / Claude Code**, **ChatGPT / OpenAI Dots**, **Meta Muse / Muse Code**, and **xAI Grok / Grokbot** can collaborate across multi-machine rooms with zero inbound ports. Exposes Streamable HTTP `/mcp` (`2026-07-28` stateless POST + `2025-11-25` session compat), OpenAPI 3.1 `/openapi.json` + `/api/v1/ext/*`, OAuth 2.1 + PKCE (`S256`) + CIMD + SSRF-proof stateless HMAC-SHA256 DCR, 6-char Crockford Base32 pairing codes, and CLI commands (`agent-relay login`, `daemon --hub`, `hub connect`, `pair`, `grants list|revoke`).
- **Multi-Tenant Per-User Isolation & Multi-User OAuth Signup**: Added `/login`, `/auth/github`, `/auth/google`, `/auth/callback`, and `/auth/me` with signed `HttpOnly; Secure; SameSite=Lax` `ar_session` cookies, deterministic `tenant_id` derivation, physically isolated `HubDO("u:<tenantId>")` SQLite Durable Objects per user, and zero-shared-DB O(1) tenant-prefixed token/code routing.
- **Per-Tenant & Per-Team AES-256-GCM Encryption at Rest**: Added `worker/hub-crypto.mjs` (`TenantCipher`) deriving per-tenant and per-team 256-bit DEKs via HKDF-SHA256 from `HUB_KEK`, encrypting stored `HubDO` metadata and `RoomDO` messages/handoffs/member names as `enc:v1:<b64url(iv||ct||tag)>` before SQLite writes.
- **Mode 2 Team Shared Rooms (`RoomDO` Cursor-Delta Sync + RBAC)**: Added isolated `RoomDO("t:<teamId>:<roomAlias>")` Durable Objects (`wrangler.jsonc` migration `v2`, `/teams/:teamId/rooms/:roomAlias/*`) with RBAC (`owner`/`collaborator`/`observer`), one-time SHA-256-hashed invites (`/members/init`, `/members/invite`, `/members/join`), incremental cursor-delta sync (`/sync`, zero DB cloning), and `HubDO` -> `RoomDO` `/ext-rpc` routing so external agents keep collaborating while teammate laptops sleep. Verified with 29/29 tests in `test/external-bridge.test.mjs` and 8/8 Rust tests.
- **Cloud Command Center PWA (`/u/<tenantId>`) & Room-Scoped Team Onboarding**: Added dedicated per-user Cloud PWA (`worker/cloud-pwa.mjs`), `/login`, `/app`, `/pwa`, `/join` invite landing page, and `/api/cloud/*` workspace management endpoints (daemon tokens, 6-char pairing codes, grant revocation, room messaging, and room-by-room Team Room invites/members), verified with `test/cloud-pwa.test.mjs`.

### Changed

- **Website Overhaul & Live Team Sign-Up**: Rewrote `site/` copy around clear user outcomes, removed all em-dashes across the site and Cloud PWA, fixed outdated local-only contradictions in Security copy, and replaced the Team waitlist form and first-visit popup with live GitHub/Google OAuth sign-up CTAs.

## [2.0.4] - 2026-12-24

### Changed

- **Background `portless` Dashboard by Default**: `agent-relay dashboard` (and `agent-relay dashboard --control`) now starts the daemon detached in the background through `portless` by default—serving trusted local HTTPS at `https://relay.localhost/` and `https://relay.localhost/pwa` and logging to `~/.agent-relay/daemon.log`—so the terminal stays free and the dashboard stays running after closing the shell. Adds `--foreground`, `--no-portless`, and `--name <alias>` opt-out flags, auto-starts the `portless` proxy interactively if not yet running, probes both `https://<name>.localhost/health` and loopback `/health` for existing instances, and falls back cleanly to `http://relay.localhost:47820/` when `portless`/`npx` is unavailable.

## [2.0.3] - 2026-12-24

### Added

- **Local `relay.localhost` Subdomain & `portless` Integration**: `agent-relay daemon` and `agent-relay dashboard` now print RFC 6761 `http://relay.localhost:<port>/` (and `/pwa`) alongside the loopback address, automatically honor `PORT`, `PORTLESS_URL`, `AGENT_RELAY_HTTP`, `AGENT_RELAY_LOCAL_HOST`, and `AGENT_RELAY_LOCAL_URL` for port-free `https://relay.localhost/` via `portless`, and `lib/dashboard.mjs` accepts `relay.localhost` (and custom `AGENT_RELAY_LOCAL_HOST`) loopback Host/Origin headers.
- **Automated Local Cloudflare Site Deployment**: Added `scripts/deploy-cloudflare.mjs` (`npm run deploy:site`) and `.githooks/pre-push` (`npm run hooks:install`) to validate worker syntax and `test/site.test.mjs`, clean macOS `._*` AppleDouble files, and deploy `site/` + `worker/index.mjs` to Cloudflare Workers on every push to `main`.

## [2.0.2] - 2026-12-24

### Security

- **Zero npm vulnerabilities (`npm audit` clean)**: Upgraded direct dependencies `cross-spawn` (`7.0.6` → `7.1.2`, Critical Windows command/argument injection), `ws` (`8.22.1` → `8.23.4`, High memory-exhaustion DoS), and `@modelcontextprotocol/sdk` (`1.32.2` → `1.32.3`), and updated transitive dependencies in `npm-shrinkwrap.json` (`body-parser`, `hono`, `@hono/node-server`, `fast-uri`, `ip-address`, `qs`) to resolve all 8 CVEs (1 Critical, 2 High, 5 Moderate).

## [2.0.1] - 2026-12-24

### Fixed

- **v0.9.1 Ledger Migrator (`migrate --from`)**: Accepts either a data directory or a direct `state.json` path; imports list- and map-shaped `claims` (stamped fresh at import), `tasks` and `workItems`, top-level `machineClaims` and `branchClaims`, `bulletin.versions[]` + `acks`, and sibling `remote-tokens.json` (`hash` + `room` path or `tokenHash` + `roomId`); inserts historical messages directly into `messages` with zero delivery fan-out; reports accurate `imported` / `skipped` / `failed` per-section counts; and adds `agent-relay migrate --from <path> --verify`.
- **Post-Migration Maintenance Grace Period**: `migrate` writes a 24-hour `migration_grace_until` window (configurable via `AGENT_RELAY_MIGRATION_GRACE_HOURS`) so the first daemon maintenance sweep does not release migrated claims or cascade-prune migrated agents, and drops the aggressive non-live-holder claim deletion clause.
- **In-Place `setup` Rewiring**: `agent-relay setup` rewires legacy Node/`npx` `agent-relay` entries in `.mcp.json` and Codex `config.toml` in place (preserving `env` and sibling servers) and retires legacy `.opencode/plugins/agent-relay.js` to `agent-relay.js.v1-backup` before writing `.mjs`.
- **Windows & Home-Directory Defaults**: CLI defaults resolve to `~/.agent-relay/relay.db` + `~/.agent-relay/relay.sock` on macOS/Linux and `%LOCALAPPDATA%\agent-relay\relay.db` + `\\.\pipe\agent-relay` on Windows instead of CWD-relative paths, with an actionable error if a Windows `--uds` path omits `\\.\pipe\`.
- **Redesigned Command Center PWA in npm & Node Dashboard**: `lib/dashboard.mjs` and `lib/remote.mjs` now serve the redesigned `/pwa` (`lib/dashboard/pwa.html`, `/assets/pwa.css`, `/assets/pwa.js`) matching the official Dashboard & Site design system.
- **End-to-End Native Binary Release Pipeline**: `.github/workflows/release-v2.yml` builds and uploads all 5 static native binaries (macOS `arm64`/`x86_64`, Linux `x86_64`/`arm64`, Windows `x86_64` `agent-relay.exe`) plus `SHA256SUMS.txt` directly to GitHub Releases on `v*` tags and `workflow_dispatch`.
- **Docs Schema Version**: Corrected `PRAGMA user_version` references from `4` to `5` across `README.md`, `docs/migration-v2.md`, and `docs/broker-notes.md`.

## [2.0.0] - 2026-12-21

### Added

- **Single Static Rust Binary (`agent-relay`, 8.0 MB LTO) + Embedded SQLite WAL (`relay-store`)**: Replaces monolithic `state.json` rewrites with a 24-table ACID SQLite WAL engine (`PRAGMA journal_mode=WAL`, `PRAGMA user_version=4`, `mmap_size=256MB`), a 4-connection round-robin read pool, a Track 1 `mpsc` `GroupCommitWriter` with cached prepared statements and batched transactions, non-destructive automatic v1 `state.json` + `remote-tokens.json` migration (`state.json.v1-backup`), and `O(log N)` SQL-aggregated `pending` breakdowns.
- **Push-First Local UDS (`0600`), Windows Named Pipes & WebSocket Transport (`relay-daemon`)**: Single-frame UDS (`relay.sock`) / Windows Named Pipe (`\\.\pipe\agent-relay`) RPC with auto-spawn, persistent `subscribe` streams with ground-truth EOF disconnect detection, per-room `tokio::sync::broadcast` pub/sub, and clean TCP-first binding with exact address reporting on port conflicts.
- **Unified Remote Gateway & Threat Model**: Embedded `/pair`, `/pair/:id` (in-memory `DashMap` one-time token handover), `/remote/rpc`, `/remote/ws`, constant-time SHA-256 token verification, single-agent identity binding, CF Access service-token headers, per-token/per-IP rate limiting (`429` + `Retry-After`), debounced `last_used_at` flush, bidirectional POSIX/Windows path scrubbing, tunnel manager (`tailscale`/`cloudflare`/`ngrok`), and `remote host` / `remote persist` generators.
- **Embedded 6-View Dashboard + Opt-In Control Mode + Zero-App-Store PWA**: Compile-time `rust-embed` of `lib/dashboard/*` on all 6 canonical routes with `ETag` / `304`, live `/api/v1/ws` push with polling fallback, unauthenticated loopback default (with optional `AGENT_RELAY_DASHBOARD_SECRET` bearer enforcement), `agent-relay dashboard` live-instance URL detection, standalone `/pwa` Command Center with real P-256 ES256 VAPID + RFC 8291 AES-128-GCM Web Push and browser dictation, Captain/Worker hierarchy rollup (`/api/v1/captains`), `ask-human` / `relay_ask_human`, and `--control` endpoints.
- **Native Rust MCP Server (`relay-mcp`) & Runner Bridges**: All 46 MCP tools (100% v0.9 + v2 parity) over stdio JSON-RPC 2.0, 64 KiB `relay_read_page` pagination, `mcp --channel` emitting `notifications/claude/channel`, native `tokio-tungstenite` Codex `thread/steer` bridge, and a thin UDS-backed `lib/opencode-shim.mjs`.
- **Peer-Leader Fleet (`node-join`) & Cloudflare Team Cloud (`worker/`)**: Outbound WebSocket fleet node syncing `fleet_settings`, `RoomDO` Durable Object (SQLite + WebSocket Hibernation), WebCrypto HS256 Org/GitHub SSO JWT auth, webhook-driven GitHub PR status cache (`/webhooks/github`), Outbound Worker zero-trust credential injection, and a pluggable 3-tier `SandboxProvider` with real `Lifo` browser preview, `Unkernel` local Wasm Linux, and Cloudflare Sandboxes / Containers + Docker/SSH backends with ToS OAuth guard.

### Verification & Benchmarks (Apple Silicon macOS, release build, 1,400 agents / 9,000 seeded messages)

- **Group-Commit Burst (2,000 concurrent sends)**: **73,809.5 ops/s**, p50 **10.357 ms**, p99 **25.978 ms** (+69.9% over initial v2 `43,446.5 ops/s`).
- **Mixed Single-Op Throughput**: **13,422.7 ops/s** (+41.7% over initial v2 `9,471.1 ops/s`, >110x over v0.9 `117.9 ops/s`).
- **Per-Op Latency**: `send` p50 **0.045 ms** / p99 **0.148 ms**; `claim` p99 **0.112 ms**; `ack` p50 **0.026 ms** / p99 **1.403 ms**; `pending` p50 **0.396 ms** / p99 **0.874 ms** (`dbBytes`: 8.25 MB).
- **CLI & UDS RPC**: CLI `--help` **4.87 ms** vs. 45.83 ms Node (**9.4x** faster); UDS RPC p50: `agents` **0.05 ms**, `ack` **0.06 ms**, `inbox` **0.08 ms**, `send` **0.12 ms**.
- **Test & Live Suite**: `cargo clippy --workspace --all-targets -- -D warnings` (0 warnings), `cargo test --workspace` (**19/19**), `npm run test:v2` (**84/84**), and live macOS E2E (**65/65** CLI/MCP commands + **17/17** live daemon/UDS/HTTP/Dashboard/PWA/Web Push/Control/Remote/Fleet checks).

## [0.9.1] - 2026-10-29

### Fixed

- **Remote agents on a Windows host lost the folders in claim paths.** The broker reports Windows paths with backslashes, but the gateway only recognised the room root in forward-slash form. A claim on `src/app.js` came back to cloud agents as `./app.js`. Paths inside the room now keep their folders in either separator style, and other local paths still never cross the gateway.
- **Windows CI.** The schema-2 backup test no longer checks POSIX permission bits on Windows, which has none. All eight CI jobs are green again; they had been red on `main` since 0.9.0.

### Changed

- The landing site reflects 0.5 to 0.9: cloud agents through the remote gateway, connectors and remote mode, reliability at scale, and an updated security page.
- The home page hero has a self-hosted looping film behind it (963 KB H.264, with a poster frame). Visitors who ask for reduced motion see only the poster, and the film pauses when it is off screen.

## [0.9.0] - 2026-10-28

A receipt now says whether a message was delivered or handled, and a stale claim names the state of its owner.

### Added

- A receipt now separates **delivered** (an adapter or poll fetched the body) from **handled** (the agent acked). An optional session nonce, presented by the session that fetched the body, records which session read it. An ack without that nonce still counts as handled, and the receipt says the session is unbound.

### Changed

- Stale claims listed by `agents`, `blocked` and the dashboard include the claim's age and the owner's state (left, retired, idle, or missing), using the same liveness classification as the stale-claim list.
- A gateway token may hold four long polls; another is `429` with `Retry-After`. Always-on tokens expire, and each use renews the window (24 hours, or `--ttl-hours`); a paired session keeps a fixed 24 hour expiry. An uncollected token is handed to the gateway in memory and is not written to disk. Approval names the checkout, and a named branch with no checkout is not approved into main. A token that names another room or another agent is refused. Ledger writes from the gateway carry the cloud marker.
- The host plan runs the gateway in the broker's network namespace, so a container reaches the broker on `127.0.0.1`, and the tunnel command is separate arguments.

## [0.8.0] - 2026-10-26

A busy room now cleans itself, and the numbers people read describe what actually needs attention.

### Added

- `agent-relay pending [--by recipient|state|age|sender|kind]` breaks the pending deliveries down into the ones a live agent can still read, the ones held for a dormant identity, the ones held for a retired one and the ones that expired. The `relay_pending` MCP and OpenCode tools do the same.
- `agent-relay leave --stale --idle-hours N` and `agent-relay retire --stale` sweep many idle identities at once. They are a dry run until `--apply`, they report what they kept and why, and every applied run is written to an audit log.
- A delivery expires on its own: a broadcast after seven days, a direct message after thirty. An expired delivery is written to the archive with its recipient and its reason, so the history stays explainable. `compact --broadcast-ttl-days` and `--direct-ttl-days` tune it.
- `agent-relay migrate --to 2` converts a ledger to schema 2 offline: a broadcast is stored once with its audience rule, and each agent keeps a `readThrough` cursor instead of a row per reader. On the room from the 2026-10-25 investigation that is 671,074 delivery rows down to 243,746 and 42.54 MiB down to 15.34 MiB; a bulk ack of a whole backlog costs 61 bytes instead of 5,360.
- `agent-relay remote host` prints the deployment artifacts and the steps for an always-on host, so cloud agents keep working while this computer sleeps. The plan it writes is for a Linux host: systemd units, a compose file and the amd64 `cloudflared` binary.
- The dashboard marks cloud agents with a runner badge, and the Overview view lists the pairing requests that wait for a human, read-only.
- `docs/large-rooms.md`, `docs/runbook-backlog.md`, `docs/trust-model.md` and `docs/threat-model.md`.

### Changed

- **A connected transport is a claim, not a fact.** An identity counts as live only while its transport report is fresh (five minutes by default) or it was seen in the same window. An old `connected` report no longer keeps an identity alive, the sweep rewrites it to the truth, and `*` broadcasts stop reaching it.
- The headline is "awaiting live agents". The other groups are shown beside it, with a tooltip that explains why a durable inbox is not a bug.
- `agent-relay compact` and `agent-relay prune` name the identities that block compaction, with their age and their transport age.
- The broker spawns on a real Node runtime, not on whatever binary happens to host it, and the data directory is cleaned at startup: stale temporary files go, the log is timestamped and rotated, and a refusal to start is written down once.

### Fixed

- The pairing code was a bearer secret: `GET /pair/<code>` handed a token to whoever guessed it. The public endpoint now takes the request id only.
- The value of an approved token was written to the token store in plain text. It now waits in a short-lived handover file that is emptied the moment the agent collects it.
- The `send` operation checked the agent id against the token but not the sender, so a cloud agent could post as a local one.
- The dashboard served through the public URL was missing the Roadmap and Branches views, and `/dashboard` itself.
- A process that never touched the relay left an identity behind; the adapters now register on the first call, and a fallback identity is remembered for the session.
- `*all` reached every identity including one that had just registered and proved nothing. A fresh probe is skipped, and `*all` is limited to five an hour per sender, with an error that suggests a bulletin.

### Numbers

The room on the machine where this was built held 4,016 pending deliveries before the operator cleanup and 3,979 after it; `state.json` went from 903,911 to 714,094 bytes. With the delivery TTL in place the same room now resolves to 851 pending deliveries on its own: 3,128 deliveries expire and 118 messages are archived, with no manual step. The investigation that started this work describes a larger room (166,526 pending deliveries, 1,971 identities) that is not on this machine.

## [0.7.3] - 2026-10-24

### Added

- `agent-relay remote on --persist` installs the job that brings the gateway back when the machine boots: a launchd job on macOS, a systemd user unit on Linux, a Task Scheduler entry on Windows. `remote off --persist` removes it again.
- `agent-relay remote on --access` puts a Cloudflare Access service token in front of the gateway: every request must carry `CF-Access-Client-Id` and `CF-Access-Client-Secret`, and the gateway refuses everything else. The values come from `AGENT_RELAY_ACCESS_CLIENT_ID` and `AGENT_RELAY_ACCESS_CLIENT_SECRET`.

## [0.7.2] - 2026-10-24

### Fixed

- **The gateway no longer returns a local path.** A response that named the room's directory is rewritten so the room reads as `.` and everything inside it becomes repo-relative, in both directions.
- The gateway's audit log rotates once it passes a megabyte, keeping one previous file beside it.
- `remote add --url-in-env` now really keeps the URL out of the repository: nothing in the configuration points at it, and it is printed for the cloud environment instead.
- A token obtained by pairing is kept in memory for the session, so a cloud agent pairs once rather than on every call.
- `remote approve` without a code shows the room each waiting request would join.
- A named Cloudflare tunnel now logs in, creates the tunnel when it is not there, routes the hostname to it and keeps its configuration under the data directory.

## [0.7.1] - 2026-10-24

### Fixed

- The machine gate measured free disk and page-file usage with a five second timeout, which PowerShell start-up can exceed on a loaded Windows machine. A missing measurement let the gate pass, so the timeout is now twenty seconds.

## [0.7.0] - 2026-10-24

### Added

- **Remote agents** ([docs/remote-agents.md](docs/remote-agents.md)). A Claude Code cloud session or a Codex cloud task can now join the same relay room as your local agents.
  - `lib/gateway.mjs`: a restricted HTTP front for the local broker on `127.0.0.1:47820`. It forwards only coordination operations (register, agents, send, inbox, ack, wait, status, claim, release, tasks, branches, ownership, history, receipt, outbox, bulletin, handoffs, blocked, leave) and refuses everything else by name, with the reason. Requests carrying a local path are refused; claims inside the room are rewritten to repo-relative paths in both directions.
  - Tokens are 256-bit random values stored only as SHA-256 hashes, compared in constant time, scoped to one room and optionally one agent-ID prefix, and never written to a log. They expire, and `remote revoke` drops them at once.
  - Pairing: a cloud agent posts its repository, branch and runner, gets a six-character code, and waits. `agent-relay remote approve` lists what is waiting and asks about each one; the waiting agent then receives a token, once. Requests expire after ten minutes and at most five may wait.
  - Rooms are resolved from the cloud agent's git remote, preferring the requested branch and otherwise the main checkout. `agent-relay remote room add` sets an alias by hand when nothing matches.
  - Rate limits per token and per address return `429` with `Retry-After`, and an audit log under the data directory records the token id, runner, room, operation and result.
  - `lib/tunnels/`: one interface for Tailscale Funnel (the default, a stable URL with no domain of your own), Cloudflare quick and named tunnels, and ngrok. `remote on` picks the first one that is installed.
  - `agent-relay remote on|off|status|doctor|approve|deny|revoke|add|test|room` drives it all. `remote test` pairs, approves and calls through the public URL, then revokes the test token.
  - Remote client mode: with `AGENT_RELAY_URL` set, `lib/client.mjs` talks to the gateway and never starts or discovers a local broker. Without a token it pairs and waits, and the errors name the command that fixes them.
  - The read-only dashboard rides on the same public URL: `agent-relay remote dashboard` prints a one-time link, the secret sits in the URL fragment as it does locally, and the feeds under `/api/v1/` need it.

### Changed

- The site is now served from **https://relay.next-notes.com** (Cloudflare Workers static assets, custom domain bound), with GitHub Pages keeping the same files as a mirror. The canonical, Open Graph, Twitter, sitemap, robots and 404 URLs moved with `scripts/set-site-origin.mjs`, one command. Two workflows now run in parallel: **Cloudflare** publishes the site, and **Surveillance** watches every public page, the crawler's files, the styled 404 and the published npm version every six hours.

## [0.6.0] - 2026-10-24

### Changed

- **One design language for the website, the dashboard and the mark.** The landing page, the dashboard and the favicon now share one design system: a black canvas, floating white pills, a dot-matrix display face for headings (Bubbledot, with Geist Pixel Circle as the local fallback), Inter for prose and a monospaced face for data. Every font is self-hosted, so nothing is fetched from a third party. The mark is an SVG (a white relay cross on black) instead of an inline radar drawing.
- **The tower vocabulary is gone.** The dashboard views are now **Overview** (`/`), **Roadmap** (`/roadmap/`), **Branches** (`/branches/`), **Agents** (`/agents/`), **Messages** (`/messages/`) and **Claims** (`/claims/`). The room picker says *Project*, the clock says *UTC*, and "on the air" is now "running". The product name, Agent Relay, is unchanged: a relay is a relay.
- **Real URLs everywhere.**
  - The website is six pages instead of one long page: `/`, `/product/`, `/dashboard/`, `/architecture/`, `/security/` and `/start/`. It is still a static site with no build step and no router.
  - Every dashboard view is its own path: `/`, `/roadmap/`, `/branches/`, `/agents/`, `/messages/` and `/claims/`. The shell is served for all of them, so a reload, a copied link and browser Back and Forward land on the same view. A path without its trailing slash redirects to the canonical one.
  - The dashboard serves its assets from `/assets/*` and its read-only feeds from `/api/v1/*` (`projects`, `snapshot`, `history`, `work`, `ownership`, `usage`).
  - The broker answers `POST /api/v1/rpc`. `/rpc` still works, so a broker started by an older release keeps serving the clients it already has; the discovery file records which endpoint a broker speaks and the CLI follows it.

### Added

- `site/assets/logo.svg` and `lib/dashboard/assets/logo.svg`: the Agent Relay mark, used by the page header, the dashboard header and the favicon.
- Three landing page directions under `site/variants/` for review: problem-first, the first-person story, and one-workspace. They are marked `noindex` and are drafts, not published pages.

## [0.5.0] - 2026-10-17

### Changed

- **Broker write path** ([docs/broker-notes.md](docs/broker-notes.md#write-path-and-durability)). Writes are batched: mutations apply in memory on copy-on-write drafts and share one atomic `state.json` replacement, and every response, reads included, is released only once the state it observed is durable. Per-message validation and serialization are cached for unchanged messages, presence refreshes no longer write on their own (they ride along with the next write or a 30-second flush), and long-poll wakes scan only new messages. On a 16 MB ledger with 25 polling agents, throughput rose from 9 to 118 ops/s and `send` p99 fell from 5.0 s to 0.17 s (`node scripts/bench-broker.mjs`).
- Ledgers must keep each room's messages in ascending cursor order, which every broker-written ledger already does.

### Added

- **Compaction** (`compact`, `agent-relay compact`). Archives finished message history older than `olderThanDays` into fsynced JSONL files under `<dataDir>/archive/` and records the archived range on the room. Optionally (`--drop-identities`) it deletes dormant identities that nothing references. The maintenance sweep compacts automatically (`compactAfterDays`, default 14, `--compact-after-days`, `AGENT_RELAY_COMPACT_AFTER_DAYS`). On the benchmark ledger, prune plus compaction shrank `state.json` from 16.5 MiB to 4.3 MiB.
- `scripts/bench-broker.mjs`: a reproducible write-path benchmark on a large ledger.
- Runtime dependency `immer` (MIT, no dependencies) for copy-on-write mutations.

### Fixed

- **Windows.** The full test suite now passes on Windows with Node 20 and 22, and Windows CI is required again. Two product fixes came out of that port:
  - Task blocker references now resolve junctions and symlinks the same way claims do (`realpathSync.native`).
  - Replacing `state.json` while another process has it open is retried briefly instead of failing.
- **Presence.** A failed write no longer loses in-memory presence, and presence-only writes never hold up or fail a response.
- **Release workflow.** It waits up to five minutes for npm to serve a fresh version before creating the GitHub release.
- **Test hygiene.**
  - Test fixtures stop CLI-started brokers before deleting their data directories, so test runs no longer leave broker daemons running.
  - `npm test` runs with a five-minute per-test timeout, so a hang fails with the test's name.

## [0.4.0] - 2026-10-15

### Added

- **Registry hygiene** ([docs/registry.md](docs/registry.md)). Broadcast `*` now reaches only live agents (connected, or seen within `--within` minutes, default 120); `*all` keeps the old "every non-left agent" meaning. Send results report the audience and how many agents were skipped, and `NO_RECIPIENTS` explains how to widen it. Direct messages to a dormant identity (left but not retired) are stored in its durable inbox until it registers again. Ephemeral registrations (`join --ephemeral`, `mcp --ephemeral`, `AGENT_RELAY_EPHEMERAL=1`, or a temporary session ID) leave on exit when idle and are kept while they hold claims, handoffs, process records or open tasks. `AGENT_RELAY_AGENT_ID` (or `--as` on `agent-relay mcp`) gives pooled workers a stable identity. The new `prune` operation (`agent-relay prune`, `relay_prune`) is a dry run unless `--apply`; the broker also sweeps automatically (`pruneAfterMinutes` default 1440, `ephemeralPruneMinutes` default 15, tunable with `--prune-after-minutes`, `--ephemeral-prune-minutes` or the matching environment variables). `agents` counts and `snapshot` carry `live`, `dormant`, `retired`, `ephemeral` and `prunable`.
- **Branch ownership** ([docs/branches.md](docs/branches.md)). Repo-scoped branch claims shared by all worktrees of one repository (`agent-relay branch claim|release|list|force-release`, `agent-relay branches`, `relay_branch`), an optional per-agent git report on `status` (sent automatically by the MCP adapter and OpenCode plugin), and a read-only ownership view (`relay_ownership`) that joins git worktrees and branches, claims, live agents and tasks and flags `orphaned`, `contested`, `unclaimed` and `missing` branches. Retiring an agent now treats branch claims as obligations.
- **Work items and roadmaps** ([docs/work-items.md](docs/work-items.md)). The task ledger is now a tree of `roadmap > phase > epic > task > todo` with status `todo | in-progress | blocked | review | done | cancelled`, `parentId`, `priority`, `labels`, `branch`, `artifacts`, `dueAt` and rolled-up progress. New actions `tree`, `move`, `remove` and `import` (markdown roadmap import, atomic and re-runnable), `agent-relay work ...` commands, and the `relay_roadmap` tool. Flat tasks from earlier versions keep working unchanged.
- **Release and site automation.** GitHub Actions now run CI on macOS, Linux and Windows with Node 20 and 22 plus a packed-install check; pushing a `vX.Y.Z` tag publishes the exact packed archive to npm with provenance (trusted publishing) and creates the GitHub release; a Pages workflow publishes the landing page. Added release-note categories, Dependabot (npm and GitHub Actions, weekly), issue templates and a pull request template. See [docs/publishing.md](docs/publishing.md).
- `package.json` now sets `publishConfig.provenance` and points `homepage` at the landing page; `release-check` verifies the changelog entry, lockfile versions and provenance setting.

### Changed

- **Dashboard redesign** ([docs/dashboard.md](docs/dashboard.md)). The dashboard is now an air traffic control tower with six views: Tower, Flight plan, Runways, Strips, Radio log and Claims (keys `1` to `6`, `?view=` deep links), Dark ("night tower"), Light and System themes, and a layout that works down to 375 pixels. It stays read-only and degrades with a clear message on brokers that lack the new operations (`/api/work`, `/api/ownership`, `/api/usage`). `scripts/dashboard-fixture.mjs` seeds a throwaway broker for previewing.
- `send --to '*'` no longer reaches idle agents; use `--to '*all'` for the previous behavior.

### Security

- Dropped the `@opencode-ai/plugin` runtime dependency. The OpenCode tools now use
  Zod directly with the same `tool()` contract, which removes `effect` (a beta),
  `msgpackr` (flagged by Socket as a potential vulnerability) and the native
  `msgpackr-extract` from the installed tree (runtime packages in the shrinkwrap: 123 to 97).

## [0.3.2] - 2026-10-13

### Fixed

- Windows swap measurement for `gate` sums `Win32_PageFileUsage` instead of using commit charge, which made an idle machine report far more swap than it used and refused every heavy check.

## [0.3.1] - 2026-10-12

### Fixed

- Addressed the 0.3.0 code review: verified shutdown ownership; waiter-safe and offline restore with attachment verification; `relay_read_page` continuation that retrieves every omitted row within the 64 KiB response limit; an honest receipt ladder with missing states; direction-locked handoffs; version-bound bulletin acknowledgements; retire preflight; per-room usage; exact TOML table parsing during setup; full feature-set negotiation; CLI, MCP and OpenCode tool parity; and Unicode-safe bounded context.
- Machine-specific operational reports moved to `docs/internal/`, which is never published.

## [0.3.0] - 2026-10-11

### Added

- Capacity split between active and retained sessions, with a `retire` lifecycle.
- Sender receipts, outbox and full history search; pinned policy bulletins with per-session acknowledgement.
- Claim narrowing with a handoff workflow, claim provenance metadata, process records and structured tasks.
- Storage maintenance (`usage`, `export`, `restore`, `audit-attachments`) and broker `doctor`, `stop` and `restart`.
- Adapter reconnect with backoff, Windows attachment diagnostics, setup diagnostics, and honest gate measurement.

## [0.2.0] - 2026-10-05

### Added

- Pollable inbox (`--unread`, `--since`, `--from`, `--limit`) and resilient `watch --json-lines`.
- Machine-scope claims with audited forced release, and `gate` swap, load and disk preflight.
- Last-seen presence, `agents --active`, and explicit `leave`.
- Message summaries and durable attachments verified by SHA-256 on `fetch`.

[Unreleased]: https://github.com/Wearer-Lab/agent-relay/compare/v2.1.1...HEAD
[2.1.1]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v2.1.1
[2.1.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v2.1.0
[2.0.4]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v2.0.4
[2.0.3]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v2.0.3
[2.0.2]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v2.0.2
[2.0.1]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v2.0.1
[2.0.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v2.0.0
[0.9.1]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.9.1
[0.9.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.9.0
[0.8.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.8.0
[0.7.3]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.7.3
[0.7.2]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.7.2
[0.7.1]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.7.1
[0.7.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.7.0
[0.6.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.6.0
[0.5.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.5.0
[0.4.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.4.0
[0.3.2]: https://www.npmjs.com/package/@wearer-haitch/agent-relay/v/0.3.2
[0.3.1]: https://www.npmjs.com/package/@wearer-haitch/agent-relay/v/0.3.1
[0.3.0]: https://github.com/Wearer-Lab/agent-relay/commit/f41e531
[0.2.0]: https://github.com/Wearer-Lab/agent-relay/releases/tag/v0.2.0
