---
name: agent-relay-cloud-sandboxes
description: Run local Docker/SSH sandboxes and dispatch to configured Agent Relay Team Cloud provider adapters in v2.1.1. Lifo, Unkernel, Cloudflare Containers, and Outbound Worker deployment are experimental/planned and not bundled for production.
---

# Agent Relay v2.1.1 - Cloud Agents & Sandboxes Skill

Agent Relay v2.1.1 exposes sandbox operations through the `relay_spawn_sandbox`, `relay_snapshot_sandbox`, `relay_resume_sandbox`, and `relay_kill_sandbox` MCP tools and the Team Cloud Worker `/sandboxes/*` routes. This guide separates what is supported now from experimental adapters that require optional runtimes or bindings.

## 1. Supported in v2.1.1

### Local Docker and SSH (no cloud account required)
Pass `tier: "docker"` with `target: "docker:<container>"` or `tier: "ssh"` with `target: "ssh:<host>"` to the sandbox MCP tools. The local daemon runs real `docker` or `ssh` subprocesses:

- `spawn` / `exec` runs `docker exec <container> sh -lc <command>` or `ssh -o BatchMode=yes <host> <command>`.
- `snapshot` runs `docker pause <container>`; `resume` runs `docker unpause <container>`; `kill` runs `docker rm -f <container>`.
- Unknown or unconfigured tiers return an explicit `metadata-only` result instead of pretending to execute code.

### Team Cloud Worker REST dispatch
Deploy `worker/team-worker.mjs` with `wrangler.team.jsonc` (RoomDO SQLite Durable Objects and GitHub/Org SSO). Point the daemon at the Worker and provide the team bearer token:

```sh
export AGENT_RELAY_SANDBOX_API_URL="https://<your-team-worker>.workers.dev"
export AGENT_RELAY_SANDBOX_API_TOKEN="<your-team-token>"
```

`worker/sandbox-provider.mjs` includes HTTP adapters for:

- **Blaxel** (`tier: "blaxel"`): requires `BLAXEL_API_KEY` (or `BLAXEL_API_BASE` for a compatible endpoint).
- **Fly.io Sprites** (`tier: "fly-sprites"` or `"sprites"`): requires `FLY_API_TOKEN` (or `FLY_SPRITES_API_BASE`).

Both adapters support spawn, exec, snapshot/pause, resume and kill over their provider REST APIs and are covered by mocked-fetch tests in `test/team-worker.test.mjs`. Treat them as opt-in provider integrations until you have verified them against your own provider account.

### RoomDO Slack and webhook notifications
RoomDO stores room-level webhook subscriptions (Slack incoming webhooks or generic JSON receivers) with HMAC-SHA256 signatures, event filtering, SQLite-backed delivery rows, exponential retry backoff and Durable Object alarms. Manage them through RoomDO RPC operations `webhook_set`, `webhook_list`, `webhook_delete`, and inspect deliveries with `webhook_deliveries`. The receiver verifies `X-Agent-Relay-Signature: sha256=<hmac>` over `<timestamp>.<raw-body>` using the subscription secret.

## 2. Experimental / Planned (not shipped for production in v2.1.1)

These provider classes exist in `worker/sandbox-provider.mjs` behind optional runtime injection, but their native runtimes and production Wrangler bindings are **not bundled or deployed** in v2.1.1. Do not rely on them as production sandboxes:

- **Tier 1 Lifo (`@lifo-sh/core` / `@lifo-sh/ui`)**: experimental. `Lifo` can accept an injected runtime in tests, but the npm package is not a dependency of the release. RoomDO `lifo_exec`/`lifo_snapshot`/`lifo_restore` store SQLite file metadata/JSON snapshots; they are not a QuickJS Wasm runtime or portable `tar.gz` format. The `/pwa` page does not bundle a Lifo browser IDE.
- **Tier 2 Unkernel (Wasm Linux + CowDisk + AF_VSOCK)**: planned/experimental. No Wasm kernel or `kwemu` runtime is bundled. `UnkernelLocalProvider` only acts on an injected `UNKERNEL_RUNTIME`; without it, `spawn` fails explicitly instead of executing.
- **Tier 3 Cloudflare Sandboxes / Containers**: planned/experimental. `wrangler.jsonc` and `wrangler.team.jsonc` do not define a Container binding or bundle `@cloudflare/sandbox`; `CloudflareSandboxProvider` requires an injected `getSandbox` function. Container filesystem snapshots are not implemented.
- **Cloudflare Outbound Workers for Sandboxes**: `worker/outbound-proxy.mjs` implements egress credential injection for allowlisted API hosts (`api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, `api.github.com`) and is unit-tested, but it is not bound or deployed in a Wrangler config because Cloudflare Sandboxes are deferred.

## 3. Mandatory Security & ToS Invariant

Agent Relay separates two execution modes:
- **`local-brain-remote-hands` (default, subscription-safe)**: model inference stays on your machine; the sandbox receives build/test/tool commands.
- **`full-cloud-subagent` (BYO API key only)**: a cloud agent runs inside the sandbox using an explicit provider API key.
- **Hard block**: personal OAuth/session credentials (`CLAUDE_OAUTH_TOKEN`, `CODEX_OAUTH_TOKEN`, `ANTHROPIC_SESSION_COOKIE`, `OPENAI_SESSION_COOKIE`) are rejected by `assertToSCompliantMode` and must never be injected into a remote sandbox.
