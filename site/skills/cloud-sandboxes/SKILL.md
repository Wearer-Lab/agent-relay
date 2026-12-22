---
name: agent-relay-cloud-sandboxes
description: Deploy, spawn, snapshot, fork, and manage Agent Relay v2.0 cloud and local sandboxes using Tier 1 Lifo (@lifo-sh/core & @lifo-sh/ui), Tier 2 Unkernel (Linux 7.x Wasm + CowDisk + AF_VSOCK), and Tier 3 Cloudflare Team Cloud / Containers, Blaxel, Fly Sprites, and Docker/SSH.
---

# Agent Relay v2.0 — Cloud Agents & 3-Tier Sandboxes Skill

Agent Relay v2.0 includes a pluggable 3-tier sandbox architecture (`worker/sandbox-provider.mjs` + `relay_*_sandbox` MCP tools) so coding agents can execute untrusted code, run parallel test forks, or operate continuously in the cloud while staying coordinated in the same project room.

## 1. Choosing the Right Sandbox Tier

| Tier | Engine | Boot / Footprint | Best For | Where It Runs |
| --- | --- | --- | --- | --- |
| **Tier 1** | **Lifo** (`@lifo-sh/core`, `@lifo-sh/ui`) | `< 1 ms` JS-object-graph OS | Instant previews, Node/Python Wasm tasks, portable `tar.gz` snapshots | Browser (`/pwa`), Local Node.js, Cloudflare Durable Objects |
| **Tier 2** | **Unkernel** (`pithings/unkernel`) | `~70 ms` `/init`, `~0.3 s` Alpine shell, `48 MiB` RAM | Real Linux 7.x kernel isolation, N-way `CowDisk` worker forks, strict host egress policy | Local host or Wasm runtime |
| **Tier 3** | **Cloudflare Containers** (plus Blaxel, Fly Sprites, Docker/SSH) | Full OCI container (`lite` to `standard-4`) | Heavy builds, multi-GB repos, native toolchains, `$0` idle snapshots | Cloudflare Team Cloud, Blaxel, Fly.io, or local Docker/SSH |

## 2. Tier 1: Deploying with Lifo (`@lifo-sh/core` & `@lifo-sh/ui`)

Lifo runs across **all three environments** and supports portable `tar.gz` snapshots (`exportSnapshot` / `importSnapshot`) that move seamlessly between browser, Node.js, and Cloudflare Durable Objects:

1. **Browser Preview (`lifo-browser`)**: Built directly into the embedded `/pwa` Command Center (`@lifo-sh/ui` client-side xterm.js + file explorer + preview). Zero server compute.
2. **Local Node.js (`lifo-node`)**: Run locally with native host mounts:
   ```sh
   npx lifo-sh
   ```
   Or dispatch via `relay_spawn_sandbox` with `{"tier": "lifo-node", "id": "sbx-lifo-1"}`.
3. **Cloudflare Durable Object Edge Sandbox (`lifo-durable-object`)**: Uses `SqliteMountProvider(durableObjectSql(ctx.storage.sql))` + `createEdgeSandbox({ quickjs: true })` (QuickJS Wasm, zero `eval`, zero runtime Wasm compilation — production Cloudflare Workers safe).
   - Stand-in services (`lifo-text-browser`, `pg-mem`/`PGlite`, `ffmpeg.wasm`) can be swapped at runtime for real services (`headless-chromium`, `postgres-17`, `native-ffmpeg`) via `swapService`.

## 3. Tier 2: Deploying with Unkernel (`pithings/unkernel`)

Unkernel runs a real **Linux 7.x kernel compiled to ~10 MB Wasm** (`arch/wasm`, Sv48 MMU, ext4, overlayfs, FUSE, 9p, cgroups, namespaces, TCP/IP) with the `kwemu` AArch64 JIT:

- **Zero-token, zero-network relay bridge**: `createKernel({ commands })` automatically exposes `/run/kw/bin/agent-relay` inside the Linux guest over `AF_VSOCK:1020` (`kwcmd`) with real PIDs, stdio, and exit codes.
- **Instant N-way worker forking**: Park a warm VM with `snapshot({ forkDisks: true })` (`arch/wasm/kernel/park.c` + `CowDisk`), then call `fork({ snapshotId, childSandboxIds: ["w1", "w2", "w3"] })` to spawn parallel worker VMs in milliseconds.
- **Host-enforced security**: Configure `netPolicy` (`allowHosts`), `9p` host mounts (`mounts9p`), zero-copy `SharedArrayBuffer` IPC (`/dev/kwshm/<name>`), and optional Tailscale WireGuard/DERP networking.
- **MCP dispatch**:
  ```json
  {
    "id": "sbx-unkernel-1",
    "tier": "unkernel-wasm",
    "executionMode": "local-brain-remote-hands"
  }
  ```

## 4. Tier 3: Deploying Cloudflare Team Cloud (`wrangler.team.jsonc`)

Deploy an always-on Cloudflare Workers Team Cloud (`worker/team-worker.mjs` + `RoomDO` SQLite Durable Objects + `/sandboxes/*` + GitHub Org SSO):

```sh
# 1. Configure secrets on the Team Cloud worker
npx --yes wrangler@4 secret put TEAM_MASTER_TOKEN --config wrangler.team.jsonc
npx --yes wrangler@4 secret put TEAM_JWT_SECRET --config wrangler.team.jsonc

# Optional: GitHub Org SSO
npx --yes wrangler@4 secret put GITHUB_CLIENT_ID --config wrangler.team.jsonc
npx --yes wrangler@4 secret put GITHUB_CLIENT_SECRET --config wrangler.team.jsonc

# 2. Deploy the Team Cloud Worker + RoomDO SQLite Durable Object
npx --yes wrangler@4 deploy --config wrangler.team.jsonc

# 3. Point your local daemon/MCP at the sandbox dispatch API
export AGENT_RELAY_SANDBOX_API_URL="https://<your-team-worker>.workers.dev"
export AGENT_RELAY_SANDBOX_API_TOKEN="<your-team-token>"
```

Supported instance tiers: `lite` (256 MiB), `basic` (1 GiB), `standard-1` (4 GiB, default), `standard-2` (6 GiB), `standard-3` (8 GiB), `standard-4` (12 GiB).

### Local Docker / SSH Execution (No Cloud Account Required)
Pass `tier: "docker"` with `target: "docker:<container>"` or `tier: "ssh"` with `target: "ssh:<host>"` to `relay_spawn_sandbox`, `relay_snapshot_sandbox`, `relay_resume_sandbox`, or `relay_kill_sandbox`.

## 5. Mandatory Security & ToS Invariant

Agent Relay strictly separates two execution modes:
- **`local-brain-remote-hands` (default, subscription-safe)**: Your local coding agent keeps model inference on your machine and dispatches only build/test/tool commands to the sandbox.
- **`full-cloud-subagent` (BYO API key only)**: A cloud agent runs inside the sandbox using an explicit API key.
- **Hard block**: Personal OAuth/session credentials (`CLAUDE_OAUTH_TOKEN`, `CODEX_OAUTH_TOKEN`, `ANTHROPIC_SESSION_COOKIE`, `OPENAI_SESSION_COOKIE`) are rejected by `assertToSCompliantMode` and must never be injected into a remote sandbox.
