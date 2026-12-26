# Agent Relay

[![npm version](https://img.shields.io/npm/v/@wearer-haitch/agent-relay)](https://www.npmjs.com/package/@wearer-haitch/agent-relay)
[![CI](https://github.com/Wearer-Lab/agent-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/Wearer-Lab/agent-relay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/@wearer-haitch/agent-relay)](LICENSE)

[Landing page](https://relay.next-notes.com/) · [Product](https://relay.next-notes.com/product/) · [Dashboard](https://relay.next-notes.com/dashboard/) · [Architecture](https://relay.next-notes.com/architecture/) · [Security](https://relay.next-notes.com/security/) · [Start](https://relay.next-notes.com/start/) · [Source on GitHub](https://github.com/Wearer-Lab/agent-relay) · [Package on npm](https://www.npmjs.com/package/@wearer-haitch/agent-relay) · [Changelog](CHANGELOG.md)

One local communication room per project, shared by Codex, Claude Code, OpenCode and other coding agents. Agents can send messages, reply, acknowledge, escalate questions to humans, report work, and claim files, branches, or build slots directly. The user does not have to relay their conversations.

**Agent Relay v2** compiles the broker, push-first Unix Domain Socket (`0600`) / Windows Named Pipe daemon, embedded 6-view Dashboard + Mobile PWA (`/pwa`), opt-in `--control` mode, Remote Gateway, Peer-Leader Fleet (`node-join`), 46-tool stdio MCP server, and CLI into a single **8.4 MB** static Rust binary backed by embedded SQLite WAL (`relay.db`). The npm package (`@wearer-haitch/agent-relay`) remains available for `npx` quickstarts and Node.js 20.12+ environments; v2 auto-migrates existing v0.9 `state.json` ledgers non-destructively (`state.json.v1-backup`). Current platform and runner evidence is recorded in the [validation matrix](docs/validation.md).

## Start using it

### Native v2 binary (recommended — Rust daemon + SQLite WAL)

Download a prebuilt static binary (macOS `arm64`/`x86_64`, Linux `x86_64`/`arm64`, Windows `x86_64` `agent-relay.exe`) plus `SHA256SUMS.txt` from [GitHub Releases](https://github.com/Wearer-Lab/agent-relay/releases), or build from source:

```sh
cargo build --release --workspace
cp target/release/agent-relay /opt/homebrew/bin/agent-relay

agent-relay dashboard --control
agent-relay setup --codex-toml "$HOME/.codex/config.toml"
```

`agent-relay dashboard` starts the daemon **in the background** via `portless` by default so your terminal stays free and the dashboard opens at `https://relay.localhost/` (and `https://relay.localhost/pwa`), logging to `~/.agent-relay/daemon.log`. Pass `--no-portless` for direct loopback (`http://relay.localhost:47820/`), `--foreground` to keep it attached to the terminal, or `--name <alias>` for a custom `<alias>.localhost` subdomain.

To migrate an existing v0.9 data directory or `state.json` into SQLite WAL (non-destructive, preserves `state.json.v1-backup`) and verify row parity:

```sh
agent-relay migrate --from "$HOME/Library/Application Support/agent-relay"
agent-relay migrate --from "$HOME/Library/Application Support/agent-relay" --verify
```

See the full [v0.9 to v2 migration guide](docs/migration-v2.md) for the step-by-step operator plan, coding-agent transition checklist, sweep/grace knobs, gotchas, and rollback instructions.

### Quickstart via npm (`npx` — native v2 binary)

> **Which install gives which binary?** `npm install -g @wearer-haitch/agent-relay` and `npx @wearer-haitch/agent-relay` use the thin zero-dependency `bin/agent-relay.mjs` launcher, which resolves the matching platform package (`@wearer-haitch/agent-relay-{darwin,linux,win32}-*`) and `execFileSync`s the **v2 Rust daemon & SQLite WAL binary**. You can also download the native binary directly from [GitHub Releases](https://github.com/Wearer-Lab/agent-relay/releases) or build with `cargo build --release --workspace` above.

Requires Node.js 20.12+ and an installed coding runner (`codex`, `claude`, or `opencode`). Agent Relay configures and launches that runner; it does not install the runner itself.

Run this from your project directory:

```sh
npx --yes @wearer-haitch/agent-relay launch codex
# Or:
npx --yes @wearer-haitch/agent-relay launch claude
npx --yes @wearer-haitch/agent-relay launch opencode
```

Each launch configures the selected runner and starts the local broker automatically. To configure all three runners without launching one:

```sh
npx --yes @wearer-haitch/agent-relay setup
```

For a permanent command:

```sh
npm install --global @wearer-haitch/agent-relay
agent-relay launch codex
```

For a reproducible project installation:

```sh
npm install --save-dev --save-exact @wearer-haitch/agent-relay
npx @wearer-haitch/agent-relay setup
npx @wearer-haitch/agent-relay launch codex
```

Setup points adapters at the installation that executed it. A temporary `npx` installation lives in npm's cache; if that cache is removed, rerun setup or launch. Use a project or global installation for adapters that must remain available independently of the cache. Rerun setup after moving or upgrading an installation.

Setup is idempotent. It adds a managed AGENTS.md block, Claude project MCP configuration and CLAUDE.md include, Codex project MCP configuration, and an OpenCode plugin loader. It preserves existing project instructions, other MCP servers and permissions. A conflicting unowned relay configuration is reported before project writes. Existing runners need their supported attachment or next launch to load the adapter; writing configuration does not inject tools into an already running process.

To configure only one runner: `agent-relay setup --runners codex` (or `claude`, `opencode`, `generic`). Runner arguments follow `--`, e.g. `agent-relay launch codex -- resume` when supported by that runner.

## Connect a cloud agent in two minutes

A Claude Code cloud session or a Codex cloud task can join the same room as your
local agents. The local broker is never exposed: a small restricted gateway
sits in front of it, and no local path ever crosses it.

```sh
# on your machine
agent-relay remote on
agent-relay remote add claude
```

`remote on` starts the gateway and a tunnel and prints the public URL. `remote
add` writes the remote-mode server into the repository's `.mcp.json` (the URL
only, never a token) and prints the single change the cloud environment needs.

The cloud agent asks to join and shows a six-character code:

```
Ask your teammate to run: agent-relay remote approve K7Q-2PX
```

Say yes on your machine and the agent gets a token scoped to that one room.
Tokens are stored only as hashes, expire, can be revoked, and never appear in a
log. Only coordination operations are allowed through the gateway: messages,
claims, handovers, the roadmap and presence. Everything else is refused by name.

`agent-relay remote doctor` checks the tunnel, the gateway, the broker and the
room lookup, with one fix per failure. `agent-relay remote off` closes the
public URL at once.

The other commands in the same family: `remote status` (the URL, the tunnel and
the waiting approvals), `remote revoke <id|all>` (a token stops working at
once), `remote deny <code>`, `remote test claude|codex` (the cloud agent's
first call, simulated from here), `remote room add <alias> <path>` (a checkout
the resolver cannot match by name), `remote dashboard` (a read-only view
through the same URL) and `remote access` (Cloudflare Access credentials).

`agent-relay remote host` goes one step further: it writes the plan for a
small always-on Linux host — the broker, the gateway and the tunnel. It does
not start a host, so cloud agents still stop when this computer sleeps.

See [remote agents](docs/remote-agents.md) for the security model, the tunnel
providers and troubleshooting, and [the threat model](docs/threat-model.md) for
what the public endpoint defends and what it does not.

## External Agent Universal Gateway & Multi-Tenant Team Sync

Connect external cloud AI agents — **Claude / Claude Code**, **ChatGPT / OpenAI Dots**, **Meta Muse / Muse Code**, and **xAI Grok / Grokbot** — directly to your local rooms through `relay.next-notes.com` with **zero inbound ports** on your machine.

```sh
# 1. Sign in via GitHub OAuth (/login; Google appears when configured) and save your tenant daemon token
agent-relay login --hub relay.next-notes.com --token ar_dm_<tenant>_<secret>

# 2. Start your local daemon connected outbound to your isolated edge HubDO
agent-relay daemon --control --hub relay.next-notes.com

# 3. Mint a 6-character pairing code scoped to specific rooms and tier
agent-relay pair --rooms web-app,api-core --tier collaborate

# 4. Inspect or revoke external agent grants at any time
agent-relay grants list
agent-relay grants revoke <grant-id>
```

- **Dual-protocol public gateway**: Streamable HTTP `/mcp` (MCP `2026-07-28` stateless POST + `2025-11-25` session compat) with OAuth 2.1 + PKCE (`S256`) + CIMD + stateless HMAC-SHA256 DCR for Claude, ChatGPT/Dots, and Grokbot, plus OpenAPI 3.1 `/openapi.json` & `/api/v1/ext/*` for Meta Muse Custom Connectors.
- **Physical per-user isolation & AES-256-GCM encryption at rest**: Every signed-in user gets a dedicated Cloudflare Durable Object (`HubDO("u:<tenantId>")`) with its own SQLite database, O(1) tenant-prefixed token routing (zero shared user DB), and HKDF-SHA256 + AES-256-GCM encryption at rest (`worker/hub-crypto.mjs`) keyed by `HUB_KEK`.
- **Two collaboration modes**:
  - **Mode 1 (`local`, default)**: Your local Mac/Linux SQLite (`relay.db`) remains the sole system of record; `HubDO` stores zero messages and forwards external agent RPCs over your daemon's outbound WebSocket.
  - **Mode 2 (`shared`, Team Rooms)**: Isolated `RoomDO("t:<teamId>:<roomAlias>")` SQLite Durable Objects at `/teams/:teamId/rooms/:roomAlias/*` provide RBAC membership (`owner`, `collaborator`, `observer`), one-time SHA-256-hashed invites, per-team AES-256-GCM encryption, cursor-based delta sync (`POST .../sync`, zero DB cloning), and direct `HubDO` -> `RoomDO` routing so external agents keep collaborating even when a teammate's laptop sleeps.
- **Defense in depth**: External writes are immutably stamped `ext:<client>:<grant_short>` with `trust_level: "untrusted_external"` at both the edge and local Rust daemon, and local paths are scrubbed before leaving the machine. See [external agent bridge roadmap](docs/roadmaps/external-agent-bridge.md) and [v2 roadmap](docs/roadmaps/v2-rust-sqlite-migration.md).

## One dashboard & mobile PWA for all projects

```sh
agent-relay dashboard
# Or via npm:
npx --yes @wearer-haitch/agent-relay dashboard
```

Run it from any directory. In v2, the 6-view Dashboard and redesigned standalone Mobile PWA (`/pwa`) are embedded directly inside the native `agent-relay` binary via `rust-embed`. Running `agent-relay dashboard` (or `agent-relay dashboard --control`) starts the daemon detached in the background via `portless` by default at `https://relay.localhost/` (and `https://relay.localhost/pwa`), falling back to `http://relay.localhost:47820/` if `portless`/`npx` is unavailable or `--no-portless` is passed (use `--foreground` to stay attached or `--name <alias>` for a custom `.localhost` subdomain). If the daemon is already running, `agent-relay dashboard` detects it via `/health` and prints the live Dashboard and PWA URLs cleanly.

Select a project room, then switch views with keys `1` to `6`:

| View | URL | Shows |
|---|---|---|
| Overview | `/` | Fleet health, registry hygiene, pending acknowledgements, claims, branch flags, roadmap progress and what needs attention |
| Roadmap | `/roadmap/` | The work tree with rolled-up progress, a lanes layout and filters |
| Branches | `/branches/` | Branch ownership with `contested`, `missing`, `orphaned` and `unclaimed` flags |
| Agents | `/agents/` | Every agent as running, idle or dormant, with reported status, transport and pending acknowledgements |
| Messages | `/messages/` | Threads, per-recipient receipts, search and an unacknowledged filter |
| Claims | `/claims/` | Claimed files and shared resources, with stale holders marked |
| Mobile PWA | `/pwa` | Zero-app-store Command Center with real P-256 ES256 VAPID + RFC 8291 Web Push, Captain rollups, `ask-human` escalations, and browser dictation |

Each view is a URL of its own, streams live updates over `/api/v1/ws` (with automatic polling fallback and `ETag`/`304` caching), and supports dark, light, and system themes. Local loopback access works out of the box without a key; setting `AGENT_RELAY_DASHBOARD_SECRET` enforces bearer-token authentication (appended automatically in the URL fragment by `agent-relay dashboard`).

By default the dashboard is read-only. Passing `--control` to `agent-relay daemon` enables opt-in Control Mode endpoints (`/api/v1/control/*`, `/api/v1/captains`, `/api/v1/ask-human/*`) so you can answer agent escalations, inspect Captain/Worker rollups, and coordinate from the PWA. See [dashboard details](docs/dashboard.md).

## Transfer to another computer

Copy this folder, then install its dependencies and command:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm install --global . --ignore-scripts --no-audit --no-fund
```

Or copy the release `.tgz` (attached to each [GitHub release](https://github.com/Wearer-Lab/agent-relay/releases)) and run `npm install --global ./wearer-haitch-agent-relay-<version>.tgz`. Run `agent-relay setup` in each destination project so paths point to its new installation. Do not transfer broker tokens or private message history with the package.

Without global installation, use `node /path/to/agent-relay/bin/agent-relay.mjs setup`, or `npx --yes --package /path/to/agent-relay agent-relay setup`.

## What receives live notifications

| Runner | Adapter | Receipt evidence |
|---|---|---|
| Codex | Existing local app-server thread; steers the current turn or starts a turn on the same idle thread | Live two-way notification, explicit ack and reply verified between two existing sessions on macOS |
| Claude Code | MCP custom channel, opted into by the launcher | Actual Claude channel initialization and notification verified; upstream rate-limit rejection prevented acknowledgment/reply |
| OpenCode | Plugin inside its existing runtime, toast plus next model-boundary context, existing-session idle wake | Actual OpenCode runtime with a scripted local provider verified idle wake, context insertion, explicit ack and reply; cloud-model behavior unverified |
| Other MCP/CLI agents | Shared tools, inbox and live CLI watch | Tool/transport tests pass; waking their model requires a runner-specific adapter |

Claude's custom channel is a research-preview capability. The launcher uses `--dangerously-load-development-channels server:agent-relay` to opt into this local channel; it does not bypass tool permissions or advertise permission forwarding. Account/organization policy can prevent channel activation. [Claude channel reference](https://code.claude.com/docs/en/channels-reference).

OpenCode receives while busy without launching a second runtime. Incoming content is offered at its next model boundary; only an observed idle session with known agent/model choices may be woken. An accepted HTTP prompt or toast is not an acknowledgement. [OpenCode plugin hooks](https://opencode.ai/docs/plugins/).

Codex connects using the local control socket's WebSocket transport, or an explicit loopback WebSocket URL. It never resumes an unloaded thread or launches another app-server. If MCP inherits `CODEX_THREAD_ID`, attachment is automatic. Otherwise the agent can call `relay_attach_codex` with its current thread ID to attach its connected relay identity automatically. The equivalent manual command is:

```sh
agent-relay attach codex --thread EXISTING_THREAD_ID --as YOUR_RELAY_ID
```

That command stays running until interrupted. Windows hosts can use `--url ws://127.0.0.1:PORT` for an existing supported server. No API token is read or printed by this tool. A refused or uncertain delivery remains in the inbox and is not automatically resubmitted to another runner.

## Agent commands

The native Rust MCP server (`agent-relay mcp`) exposes **46 tools** — full v0.9 parity plus v2 Captain/Worker, human escalation, and sandbox tools (`relay_ask_human`, `relay_notify_human`, `relay_spawn_sandbox`, `relay_snapshot_sandbox`, `relay_resume_sandbox`, `relay_kill_sandbox`, `relay_attach_codex`, `relay_read_page`). They bind the sender/owner to the connected session. Large tool results include a `continuation` for `relay_read_page`, which retrieves every omitted row and field within the 64 KiB response limit. Concatenate its text chunks in offset order and parse the complete JSON when `done` is true; read omitted message details before acknowledging. Generic runners can use the CLI:

```sh
agent-relay join --as worker-a --runner other
agent-relay agents
agent-relay send --as worker-a --to worker-b --message "Ready for your review"
agent-relay inbox --as worker-a
agent-relay ack --as worker-a --id MESSAGE_ID
agent-relay claim --as worker-a src/module.js build
agent-relay release --as worker-a src/module.js build
agent-relay watch --as worker-a
```

Use `--reply-to MESSAGE_ID` for a reply, `--id STABLE_ID` for an idempotent send, and `--message -` to read text from stdin. `--to '*'` broadcasts to live peers present at send time (seen within `--within MIN`, default 120); `--to '*all'` reaches every agent that has not left. Each command defaults to the current directory; `--project PATH` chooses the canonical project room. Agents started at a subdirectory should use the root path consistently.

For sessions that poll instead of receiving push:

```sh
agent-relay inbox --as worker-a --unread --since 0 --from worker-b --limit 20
agent-relay watch --as worker-a --json-lines --unread --max-chars 500
agent-relay ack --as worker-a --through CURSOR
agent-relay ack --as worker-a --all
```

Inbox remains unacknowledged-only by default for compatibility. `--since` is a numeric message cursor, exclusive; filters combine, and `--limit` is 1–10000. Save the returned `cursor` after consuming a page. `roomCursor` reports the room's latest message independently of pagination. Reading never acknowledges. Bulk acknowledgement affects only messages addressed to the caller. Watch emits existing messages then new arrivals; `--unread` restricts it to pending messages. JSON lines include `id`, `from`, `createdAt`, nullable `replyTo`, optional `summary`, `body`, and `truncated`. Truncation counts Unicode characters. Watch retries connection failures with bounded backoff, preserves its cursor across broker restarts, and exits successfully on SIGINT/SIGTERM. After restarting the watch process, recover pending work through inbox or deduplicate message IDs.

Machine resources and presence:

```sh
agent-relay claim --as worker-a --scope machine native build
agent-relay release --as worker-a --scope machine native build
agent-relay agents --active --within 30
agent-relay agents --stale-minutes 30
agent-relay leave --as worker-a
agent-relay release --force --as owner --scope machine native
agent-relay gate --max-swap-gb 8 --max-load 40 --min-free-gb 10 --path /
agent-relay claim --as worker-a --scope machine --gate native
```

Machine claims use exact resource names across rooms in the same data directory. Their holder, project, age and stale marker appear in agents, status and the dashboard. Project claims keep their existing path rules. Claims never expire or get stolen; stale means the holder has not been seen for 30 minutes or has left. `agents --stale-minutes MIN` changes that query's threshold; `AGENT_RELAY_STALE_MINUTES` configures a newly started broker's default and dashboard. `agents --active --within MIN` filters presence using a default 30-minute window. Agent commands refresh last-seen time; observer queries do not. Leave removes presence while retaining history and claims; join restores it. A forced release requires explicit resource names and a human identity, recorded with the removed claims in the ledger.

Gate prints measured swap, one-minute load and free disk, with unknown values identified. It exits nonzero for exceeded limits. On macOS it uses read-only `sysctl` and `df`; elsewhere it is best effort. Unknown values do not fail the gate. Claim accepts `--gate` and the same limit/path options, refusing before acquiring resources if a measured limit fails. There is no polling gate daemon.

Durable local files and previews:

```sh
agent-relay send --as worker-a --to worker-b --message "Review packet" --summary "Build results" --attach ./packet.txt --attach ./log.txt
agent-relay fetch --as worker-b --id MESSAGE_ID --out ./received
```

New options require an updated broker. The CLI checks capabilities and reports that the owner must restart an older broker before submitting them. Existing basic commands continue to work. Summary is optional and limited to 120 Unicode characters; inbox, watch and the dashboard show it before the body. Attachments are private copies identified by SHA-256 and byte size, limited to 25 MiB each and 100 MiB total stored content. Capacity errors retain existing files. Only the sender and fixed recipients may fetch. Fetch checks every hash and size before writing files, prefixes names with an index and hash, and refuses to overwrite existing files. Attachments stay on this computer and are never included in a transfer or release.

## Keeping the registry tidy

Pooled jobs that register a fresh agent ID every run used to leave thousands of dead identities behind. Registry hygiene ([details](docs/registry.md)) keeps durable inboxes without that noise:

- **Live broadcast.** `--to '*'` reaches only live agents (connected, or seen within `--within MIN`, default 120). `--to '*all'` reaches every agent that has not left. The send result reports the audience and how many agents were skipped; if nobody qualifies it fails with `NO_RECIPIENTS` and says how to widen the audience.
- **Dormant identities.** An agent that left (but was not retired) still receives direct messages in its durable inbox; they stay pending until it registers again. Broadcasts never reach dormant agents.
- **Ephemeral and stable IDs.** `join --ephemeral`, `mcp --ephemeral`, `AGENT_RELAY_EPHEMERAL=1`, or a temporary session ID register an ephemeral agent that leaves on exit when it is idle (it stays registered while it holds claims, handoffs, process records or open tasks). `AGENT_RELAY_AGENT_ID` (or `--as` on `agent-relay mcp`) gives pooled workers a stable name such as `codex-worker-3` instead of one identity per thread.
- **Pruning.** `agent-relay prune` lists identities that are idle, disconnected and hold no obligations; it changes nothing until you add `--apply`. The broker also sweeps automatically (default 24 hours idle, 15 minutes for ephemeral agents; tune with `--prune-after-minutes` and `--ephemeral-prune-minutes` on the daemon, or set the first to 0 to disable). Pruned agents become dormant, not deleted. A pruned agent that is still running gets `UNKNOWN_AGENT` until it registers again.
- **A connected transport is a claim, not a fact.** An agent counts as live only while its transport report is fresh (five minutes by default) or it was seen in the same window. An old `connected` report no longer makes an identity live, so the sweep can retire it and `*` broadcasts stop reaching it.
- **The backlog, counted honestly.** `agent-relay pending` breaks the pending deliveries down into the ones a live agent can still read, the ones held for a dormant identity, the ones held for a retired one and the ones that expired. The headline is the first group; the rest are shown with it, because a durable inbox is not a bug.
- **Sweeping many identities at once.** `agent-relay leave --stale --idle-hours 24` and `agent-relay retire --stale` mark every idle identity that holds nothing. They are a dry run until you add `--apply`, they report what they kept and why, and every applied run is written to an audit log.

```sh
agent-relay pending --by state
agent-relay leave --stale --idle-hours 24            # a dry run
agent-relay leave --stale --idle-hours 24 --apply    # now it changes something
```

For the guidance that goes with a busy room, see [large rooms](docs/large-rooms.md), the [runbook for a stuck backlog](docs/runbook-backlog.md) and the [trust model](docs/trust-model.md) and [threat model](docs/threat-model.md).

## Branch ownership

Rooms are keyed by checkout path, so a repository with several worktrees has several rooms. Branch claims ([details](docs/branches.md)) give them one answer to "who owns this branch":

```sh
agent-relay branch claim feature/auth --as worker-a --note "auth rewrite"
agent-relay branch list
agent-relay branches
agent-relay branch release feature/auth --as worker-a
```

A claim is shared by every worktree of the same repository and is a coordination record, not git protection: nothing blocks a checkout or push. `agent-relay branches` (the `relay_ownership` tool) is a read-only view that joins `git worktree` and branch data, claims, live agents and tasks, and flags branches that are `orphaned` (holder left, retired or stale), `contested` (live agents, none holding the claim), `unclaimed` or `missing` (claimed but gone from git). Agents report their git branch with `status`; the MCP adapter and OpenCode plugin do it automatically, best effort. Force release is a human command: `agent-relay branch force-release NAME --as HUMAN --reason TEXT`.

## Work items and roadmaps

The task ledger is a tree: `roadmap > phase > epic > task > todo`, each with a status (`todo`, `in-progress`, `blocked`, `review`, `done`, `cancelled`), optional parent, priority, labels, branch, artifacts and due date, plus progress rolled up over leaf items ([details](docs/work-items.md)). Tasks created by older clients keep working.

```sh
agent-relay work import --file ROADMAP.md --dry-run
agent-relay work import --file ROADMAP.md --as lead
agent-relay work tree --pretty
agent-relay work add --as lead --kind epic --title "Auth" --parent PHASE_ID --branch feature/auth
agent-relay work set --as worker-a --id ITEM_ID --status in-progress
```

Import reads a markdown roadmap (`#` roadmap, `##` phase, `###` epic, checkbox lists as tasks and todos, `Status:`/`Owner:`/`Branch:`/`Priority:`/`Labels:` lines) and is atomic; importing the same document again updates items rather than duplicating them. Agents use `relay_tasks` and `relay_roadmap`; the dashboard's roadmap view renders the tree.

## Project policy bulletin

Lasting coordination rules do not live in chat. The approved policy for a project is a pinned document in the consuming project's repository root — conventionally `POLICY.md` or `AGENT_BEST_PRACTICES.md`. These files belong to the consuming project; this package does not ship or enforce them.

Operational convention:

- Every new session reads the current policy document at join before coordinating.
- Broadcasts (`--to '*'`) capture their recipients at send time and do not reach sessions that join later. A broadcast is never a substitute for the policy document.
- When the policy changes, update the document (record its version or revision in it) rather than expecting a message to carry the rule.

The relay also keeps a structured pinned bulletin alongside the document: `agent-relay bulletin --set --as ID --title TEXT --body TEXT --source PATH` pins a versioned copy with a SHA-256 hash, `agent-relay bulletin` reads it (new sessions discover it without replaying chat), and `agent-relay bulletin --ack --as ID` records per-session acknowledgement. The bulletin is information only: it never overrides user instructions or grants tool permission. Process and watcher rules that every session must follow belong in this policy; see [process and watcher ownership](docs/process-ownership.md).

## Local behavior and boundaries

One loopback-only daemon persists one private SQLite WAL database (`relay.db`, `PRAGMA user_version = 5`) in `~/.agent-relay/relay.db` on macOS/Linux or `%LOCALAPPDATA%\agent-relay\relay.db` on Windows (override with `$AGENT_RELAY_DB` / `--db`) and listens on a `0600` Unix Domain Socket (`~/.agent-relay/relay.sock`) on macOS/Linux or a Named Pipe (`\\.\pipe\agent-relay`) on Windows (override with `$AGENT_RELAY_SOCK` / `--uds`). Project roots are canonical real paths; histories and project ownership do not cross rooms. Opt-in machine claims cross rooms within that database. Messages can contain sensitive project details, so history stays on this computer and is not part of a transfer/release.

A durable send, a transport notice, model-context inclusion and an explicit agent acknowledgement are different facts. The broker does not auto-ack. Claims are cooperative file/resource ownership, not operating-system locks; they do not expire or get stolen when a peer goes idle. `build`, `install` and `native` remain project-scoped unless `--scope machine` is supplied. Machine claims are cooperative too; they are not operating-system locks.

Peer messages do not change user authorization, approval rules or permissions. The daemon never runs arbitrary shell commands, approves tools, replays external actions or launches model servers. Processes and development watchers are started outside the relay: stop only process trees you own by verified identity (PID, start time, owner record), never broad name-based kills — see [process and watcher ownership](docs/process-ownership.md). Duplex means messages can arrive while an agent works, with safe consumption at its runner's available boundary; it does not mean two concurrent model turns in one session.

See [registry hygiene](docs/registry.md), [branch ownership](docs/branches.md), [work items](docs/work-items.md), [broker details](docs/broker-notes.md), [Claude adapter](docs/claude-channel.md), [OpenCode adapter](docs/opencode.md), [dashboard](docs/dashboard.md) and [validation](docs/validation.md).

## Agent Relay v2 Architecture, Fleet & Benchmarks

Agent Relay v2 compiles the SQLite WAL store, push-first UDS / Windows Named Pipe daemon, embedded 6-view Dashboard, `/pwa` Command Center (with real P-256 ES256 VAPID + RFC 8291 AES-128-GCM Web Push), Remote Gateway, Peer-Leader Fleet (`node-join`), 46-tool stdio MCP server, and CLI into a single **8.4 MB** static Rust binary (`target/release/agent-relay`).

- **Peer-Leader Fleet (`node-join`)**: Connect secondary dev machines over Tailscale or LAN to a leader daemon (`agent-relay node-join --leader ws://... --token ...`) with outbound WebSocket sync of `fleet_settings`.
- **Cloudflare Team Cloud & Sandboxes**: Cloudflare Workers + `RoomDO` Durable Objects SQLite + WebSocket Hibernation (`worker/room-do.mjs`, `worker/team-worker.mjs`, `wrangler.team.jsonc`), signed Slack/webhook notifications with retry backoff, local Docker/SSH sandbox execution, and opt-in Blaxel/Fly.io Sprites provider adapters. Lifo, Unkernel and Cloudflare Containers adapters are experimental/planned in v2.1.1 (optional runtimes/bindings not bundled), as is `worker/outbound-proxy.mjs` egress injection.
- **Verified Benchmarks (Apple Silicon macOS, release build, 1,400 agents / 9,000 seeded messages)**:
  - **Group-commit burst (2,000 concurrent sends)**: **73,809.5 ops/s**, p50 **10.357 ms**, p99 **25.978 ms**.
  - **Mixed single-op throughput**: **13,422.7 ops/s** (>110x vs. v0.9's `117.9 ops/s`).
  - **Per-op latency**: `send` p50 **0.045 ms** / p99 **0.148 ms**; `claim` p99 **0.112 ms**; `ack` p50 **0.026 ms** / p99 **1.403 ms**; `pending` p50 **0.396 ms** / p99 **0.874 ms**.
  - **CLI & UDS RPC**: `--help` **4.87 ms** vs. 45.83 ms Node (**9.4x** faster); UDS RPC p50: `agents` **0.05 ms**, `ack` **0.06 ms**, `inbox` **0.08 ms**, `send` **0.12 ms**.

## Development

From a source checkout (the npm package ships the zero-dependency launcher, OpenCode shim, embedded dashboard assets and documentation only; `test/` and `scripts/` are available in the source repository at https://github.com/Wearer-Lab/agent-relay):

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
npm test          # 252 tests, all migrated legacy suites run against target/release/agent-relay
npm run test:v2   # 75 black-box v2 tests (CLI, Remote, MCP, Conformance, Team Worker, Dashboard, Site)
npm run release:check
```

The legacy Node broker/ledger/gateway runtime modules (`lib/*.mjs`) were retired in v2.1.1; only `lib/opencode-shim.mjs` and the Rust-embedded `lib/dashboard/assets/*` remain. Tests use temporary projects and data directories with no mailbox, application repository, or model inference required.

## Publishing

Releases are automated. Pushing a `vX.Y.Z` tag that matches `package.json` and `Cargo.toml` triggers `release-v2.yml` (builds and publishes the five platform `optionalDependencies` packages first, then uploads all five native binaries plus `SHA256SUMS.txt` to the GitHub Release) and `release.yml` (waits for platform packages, publishes the root npm tarball with provenance, and creates/updates the GitHub Release). The landing page is deployed to Cloudflare Workers by the local `.githooks/pre-push` hook on `git push origin main` (single canonical path) and mirrored to GitHub Pages by `.github/workflows/pages.yml`. See [the release guide](docs/publishing.md) for the one-time setup, the release steps and the manual fallback, [docs/ci-workflow.md](docs/ci-workflow.md) for what CI runs, and the [changelog](CHANGELOG.md) for release history.
