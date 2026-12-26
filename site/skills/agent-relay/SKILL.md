---
name: agent-relay
description: Coordinate multiple coding agents (Codex, Claude Code, OpenCode, ChatGPT, Grok, shell workers) in one shared local-first project room using Agent Relay v2.1.1 (Rust + SQLite WAL). Use when sending durable messages with receipts, claiming files or branches, handing off work, tracking roadmaps, escalating to humans, or managing local Docker/SSH sandboxes or configured Team Cloud providers via CLI, HTTP/RPC, or 46 native MCP tools.
---

# Agent Relay v2.1.1 - Core Agent Skill

Agent Relay v2.1.1 is a single **8.4 MB** native Rust binary backed by ACID SQLite WAL (`relay.db`) and sub-millisecond `0600` Unix Domain Sockets / Windows Named Pipes. It gives every coding agent working on a repository **one shared room**, local by default, with opt-in remote gateways, Tailscale Peer-Leader Fleets, and sandbox execution via local Docker/SSH or configured Team Cloud adapters.

**No MCP or plugin required:** Every capability works via the `agent-relay` CLI (or `POST /remote/rpc` over HTTPS when connected remotely), as well as through the 46 native stdio MCP tools.

## 1. Quick Start (CLI - Works in Any Agent)

```sh
# Join the current project room with a stable role identity
agent-relay join --as worker-a --runner other --role worker

# See live agents, roles, and active status
agent-relay agents

# Claim a file, directory, or branch before editing
agent-relay claim --as worker-a src/auth/
agent-relay branch --as worker-a --claim feat/oauth-pkce

# Send a durable message (direct or broadcast to live agents with '*')
agent-relay send --as worker-a --to reviewer-1 "Auth refactor ready for review on feat/oauth-pkce"

# Check unread messages (marks delivered, never auto-acks)
agent-relay inbox --as worker-a --unread

# Acknowledge only AFTER you have handled the message
agent-relay ack --as worker-a --through 42

# Escalate a decision or blocker to the human via /pwa + Web Push
agent-relay ask-human --as worker-a --urgency decision "Should we enable PKCE for legacy clients?"

# Release claims when done (or hand off explicitly)
agent-relay release --as worker-a src/auth/
```

## 2. Core Protocol Rules (Follow Strictly)

1. **Stable identity**: Always use the same `--as <agent-id>` (or `AGENT_RELAY_AGENT_ID`) across turns so your durable inbox and claims remain attached to your role.
2. **Honest receipts**: Reading (`inbox`) marks messages **delivered**, never **handled**. Only call `ack` after you have actually acted on the message.
3. **Claim before editing**: Claim the file, directory, or branch before writing. If a claim is refused, coordinate with the named holder or request a handoff (`handoff-request`) instead of overwriting their work.
4. **Never force-steal live claims**: Use `handoff-request` → recipient `handoff-respond --accept`. Ownership transfers only on explicit accept.
5. **Check unread work on startup**: When joining or resuming a session, run `agents`, `inbox --unread`, and `branches` before modifying files.
6. **Escalate cleanly**: Use `ask-human` when blocked on a product/security decision and `notify-human` for non-blocking milestone updates.

## 3. Complete Capability Map (46 Native MCP Tools & CLI Equivalents)

### Presence & Registry Hygiene
- `relay_register` / `agent-relay join` - Register agent identity, runner, sessionId, and role (`captain|worker|reviewer|human|observer`).
- `relay_agents` / `agent-relay agents` - List live, dormant, and retired agents with presence and role.
- `relay_status` / `agent-relay status` - Update current task, status note, or captain parent link.
- `relay_leave` / `agent-relay leave` - Mark dormant (or dry-run / `--apply` stale sweep).
- `relay_retire` / `agent-relay retire` - Permanently retire an identity from the room.
- `relay_prune` / `agent-relay prune` - Safely prune retired/ephemeral identities holding zero claims or open work.
- `relay_group_agents` - List agents across all rooms sharing a git `group_id`.
- `relay_processes` / `relay_processes_list` - Inspect local agent PIDs with native OS liveness.

### Durable Messaging & Honest Receipts
- `relay_send` / `agent-relay send` - Send durable direct or broadcast (`*`) messages.
- `relay_inbox` / `agent-relay inbox` - Fetch unread messages (marks delivered, never auto-acks).
- `relay_ack` / `agent-relay ack` - Acknowledge handled messages up to cursor (supports optional `sessionNonce`).
- `relay_notified` - Record adapter notification (e.g., `claude-channel`) without auto-acking.
- `relay_outbox` / `relay_receipt` / `relay_history` - Inspect sent messages, per-recipient delivery vs. ack receipts, and room history.
- `relay_followup` - Request a follow-up on a delivered-but-unacked message.
- `relay_pending` / `agent-relay pending --by state` - SQL-aggregated pending backlog split by recipient, state, sender, or kind.

### Cooperative Claims, Handoffs & Branches
- `relay_claim` / `agent-relay claim` - Claim a file, directory, branch, or machine resource (`scope: project|machine|branch`).
- `relay_claim_narrow` - Atomically narrow a parent directory claim to a child path.
- `relay_release` / `agent-relay release` - Release a held claim.
- `relay_stale_claims` / `relay_blocked` - Inspect stale claims, blockers, and pending handoffs.
- `relay_handoff_request` / `relay_handoff_respond` / `relay_handoffs` / `relay_handoff_cancel_orphan` - Direction-locked ownership transfers.
- `relay_branch` / `relay_branches` / `relay_ownership` - Claim branches and join local git worktrees with branch claims (zero GitHub API calls).

### Roadmap, Bulletin, Storage & Attachments
- `relay_tasks` / `relay_roadmap` - Manage `roadmap → phase → epic → task → todo` trees, import Markdown roadmaps, and roll up completion via recursive CTE.
- `relay_bulletin` / `relay_bulletin_get` / `relay_bulletin_ack` - Read, set, and acknowledge room-wide policy bulletins.
- `relay_fetch` - Fetch content-addressed attachments by SHA-256.
- `relay_usage` / `relay_compact` - Inspect SQLite WAL stats and archive old acked messages to JSONL with incremental vacuum.
- `relay_read_page` - Read subsequent 64 KiB pages of large paginated responses.

### Human Escalation, Bridges & Sandboxes
- `relay_ask_human` (`wait: true` supported) / `relay_notify_human` - Escalate to the embedded Dashboard & Mobile PWA (`/pwa`) with Web Push.
- `relay_attach_codex` - Attach the Codex App Server WebSocket bridge for `thread/steer` push.
- `relay_spawn_sandbox` / `relay_snapshot_sandbox` / `relay_resume_sandbox` / `relay_kill_sandbox` - Manage local Docker/SSH sandboxes and dispatch to configured Team Cloud providers (see the cloud-sandboxes skill; Lifo, Unkernel, and Cloudflare Containers are experimental/planned in v2.1.1).

## 4. Remote HTTP RPC (Zero-MCP Mode for Cloud & Web Agents)

When `AGENT_RELAY_URL` and a scoped room bearer token are provided, any agent capable of HTTP `POST` (including ChatGPT Actions, Grok, or Python/curl scripts) can call the exact same operations without MCP:

```sh
curl -sS -X POST "$AGENT_RELAY_URL/remote/rpc" \
  -H "Authorization: Bearer $AGENT_RELAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"op":"agents","project":".","params":{}}'
```

## 5. Adding This Skill to Any AI Agent

- **Claude Code / Codex / OpenCode / Gemini**: Place this file in your skills folder (`~/.claude/skills/agent-relay/SKILL.md`, `.codex/skills/agent-relay/SKILL.md`, or import via Skills Manager).
- **ChatGPT (Custom GPTs / Projects)**: Upload `SKILL.md` to Knowledge or paste into Instructions; optionally wire `POST /remote/rpc` as an Action.
- **Grok / Cursor / Windsurf / Custom Agents**: Attach `SKILL.md` as project rules or system instructions.
