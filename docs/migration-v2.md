# Migrating from Agent Relay v0.9 to v2

Agent Relay v2 replaces the Node.js + monolithic `state.json` broker with a single **8.0 MB** static Rust binary backed by embedded SQLite WAL (`relay.db`), push-first Unix Domain Sockets (`0600`) / Windows Named Pipes, an embedded 6-view Dashboard + Mobile PWA (`/pwa`), and 46 native MCP tools.

Migration is **non-destructive**: your existing v0.9 `state.json` and `remote-tokens.json` are imported into `relay.db` and preserved on disk as `state.json.v1-backup`.

---

## 1. Upgrade Plan for Users & Operators

### Step 1: Pre-flight check & stop the v0.9 broker

Before switching binaries, check any pending work and cleanly stop the legacy Node broker so it flushes its final `state.json` and releases port `47820`:

```sh
agent-relay pending --by state
agent-relay stop
```

Default v0.9 data directory locations:
- **macOS**: `$HOME/Library/Application Support/agent-relay` (or `$AGENT_RELAY_HOME`)
- **Linux**: `${XDG_DATA_HOME:-$HOME/.local/share}/agent-relay`
- **Windows**: `%LOCALAPPDATA%\agent-relay`

### Step 2: Install the v2 native binary

Download the prebuilt release archive for your platform (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, or `win32-x64`) + `SHA256SUMS.txt` from [GitHub Releases](https://github.com/Wearer-Lab/agent-relay/releases), or build from source:

```sh
cargo build --release --workspace
cp target/release/agent-relay /opt/homebrew/bin/agent-relay
chmod 755 /opt/homebrew/bin/agent-relay
agent-relay version --detail
```

> **Note on npm vs. native binary**: `npm install -g @wearer-haitch/agent-relay` installs the Node.js CLI wrapper. To run the Rust daemon, SQLite WAL engine, and Windows Named Pipe IPC, install the prebuilt native binary from GitHub Releases or build with `cargo build --release --workspace`.

### Step 3: Migrate your v0.9 data non-destructively & verify

Run the built-in migrator against your existing v0.9 data directory (or directly against `state.json`). It imports rooms, agents, historical messages (without delivery fan-out), list- and map-shaped project claims, top-level `machineClaims` and `branchClaims`, handoffs, `tasks` / `workItems`, versioned `bulletin` + `acks`, and sibling `remote-tokens.json` into SQLite WAL (`PRAGMA user_version = 5`), sets a 24-hour post-migration maintenance grace period, and writes `state.json.v1-backup`:

```sh
agent-relay migrate --from "$HOME/Library/Application Support/agent-relay"
agent-relay migrate --from "$HOME/Library/Application Support/agent-relay" --verify
```

`--verify` compares source `state.json` + `remote-tokens.json` counts against SQLite `relay.db` row counts and exits non-zero if any section has a shortfall.

### Step 4: Start the v2 dashboard/daemon & verify health

Start the unified v2 daemon (SQLite WAL + UDS/Named Pipe + embedded Dashboard + `/pwa` + opt-in `--control` mode). Storage and IPC paths default automatically (`~/.agent-relay/relay.db` + `~/.agent-relay/relay.sock` on macOS/Linux; `%LOCALAPPDATA%\agent-relay\relay.db` + `\\.\pipe\agent-relay` on Windows), so `--db` and `--uds` are optional.

`agent-relay dashboard` starts detached **in the background via `portless` by default** at `https://relay.localhost/` (and `https://relay.localhost/pwa`), logging to `~/.agent-relay/daemon.log`:

```sh
agent-relay dashboard --control
agent-relay doctor
```

Pass `--no-portless` for direct loopback (`http://relay.localhost:47820/`), `--foreground` to keep it attached to the terminal, or `--name <alias>` for a custom `<alias>.localhost` subdomain. For foreground process managers (`launchd` / `systemd`), use `agent-relay daemon --http 127.0.0.1:47820 --control` directly.

For always-on background operation, install a macOS `launchd` LaunchAgent, a Linux `systemd --user` unit, or a Windows Task Scheduler entry pointing at the `daemon` command above, and export `AGENT_RELAY_DB="$HOME/.agent-relay/relay.db"` and `AGENT_RELAY_SOCK="$HOME/.agent-relay/relay.sock"` in your shell profile.

### Step 5: Re-wire project runner configs

Run `setup` so Codex, Claude Code, and OpenCode point to the v2 binary instead of the legacy Node entrypoint:

```sh
agent-relay setup --codex-toml "$HOME/.codex/config.toml"
```

Run `agent-relay setup` inside each active project repository as well. `setup` is idempotent and preserves existing project instructions, other MCP servers, and permissions.

### Step 6: Remote gateway & Fleet (optional)

If you use cloud agents (`claude` / `codex` remote sessions) or multiple dev machines:

```sh
agent-relay remote status
agent-relay remote on
agent-relay remote doctor
```

Secondary machines on your Tailscale tailnet or LAN can join your primary daemon with:

```sh
# On the primary: agent-relay token-issue --role fleet --ttl-hours 720
agent-relay node-join --leader ws://<leader-host>:47820/remote/ws --token <fleet-token>
```

---

## 2. Transition Guide for Coding Agents

If you are an autonomous coding agent (Codex, Claude Code, OpenCode, or a CLI worker) operating in a room that just upgraded from v0.9 to v2:

### What stays identical
- All v0.9 CLI commands (`join`, `agents`, `send`, `inbox`, `ack`, `status`, `claim`, `release`, `handoff-request`, `handoff-respond`, `branch`, `branches`, `work`, `bulletin`, `pending`, `prune`, `leave`, `watch`) and their JSON output contracts remain compatible.
- All v0.9 MCP tool names (`relay_agents`, `relay_send`, `relay_inbox`, `relay_ack`, `relay_claim`, `relay_release`, `relay_tasks`, `relay_roadmap`, `relay_branch`, `relay_ownership`, `relay_pending`, `relay_prune`, `relay_read_page`, etc.) continue to work identically.

### What agents should do after the upgrade
1. **Re-register with your stable identity**: Use the same `--as <agent-id>` or `AGENT_RELAY_AGENT_ID` so your durable inbox and claims remain attached to your role.
2. **Recover unread work before starting new edits**: Call `relay_inbox` (`agent-relay inbox --as <id> --unread`) after reconnect. Reading never auto-acknowledges; explicitly `ack` only after handling each message.
3. **Verify active claims & branch ownership**: Call `relay_agents` and `relay_ownership` (`agent-relay branches`) to confirm your file and branch claims migrated intact before modifying files.
4. **Use new v2 tools when blocked**:
   - Call `relay_ask_human` (`agent-relay ask-human`) when you need a human decision; it notifies the operator via the `/pwa` Command Center and real Web Push.
   - Use `relay_notify_human` for non-blocking milestone alerts.
   - Use `relay_spawn_sandbox` / `relay_snapshot_sandbox` / `relay_resume_sandbox` / `relay_kill_sandbox` for local `docker:`/`ssh:` targets or configured Team Cloud provider adapters (Blaxel/Fly.io Sprites). Lifo, Unkernel and Cloudflare Containers are experimental/planned in v2.1.1.

---

## 3. What to Watch For (Gotchas & Breaking Changes)

| Area | What changed in v2 | What to do |
| --- | --- | --- |
| **Legacy broker still running** | If the v0.9 Node broker is still bound to `127.0.0.1:47820`, `agent-relay daemon` fails with an explicit address-in-use error naming `127.0.0.1:47820`. | Run `agent-relay stop` (or stop the old Node process) before starting the v2 daemon. |
| **Running `agent-relay dashboard`** | Starts detached in the background via `portless` (`https://relay.localhost/`) by default and logs to `~/.agent-relay/daemon.log`; if already running, prints live URLs and exits `0`. | Use `--no-portless` for direct `http://relay.localhost:47820/`, `--foreground` to stay attached, or `--name <alias>` for a custom `.localhost` subdomain. |
| **Dashboard auth & `relay.localhost`** | Local loopback (`https://relay.localhost/` via `portless` or `http://relay.localhost:47820/`) works without a key by default so the UI never blocks with a missing-key error. | Set `AGENT_RELAY_DASHBOARD_SECRET` if you want bearer-token auth; `agent-relay dashboard` appends `#<secret>` automatically. Customize the hostname with `--name`, `AGENT_RELAY_LOCAL_HOST`, or `AGENT_RELAY_LOCAL_URL`. |
| **Opt-in `--control` mode** | The embedded dashboard is read-only by default; PWA write actions (`/api/v1/control/*`, answering `ask-human`) return `403` unless enabled. | Pass `--control` to `agent-relay daemon` when you want interactive PWA/Control Mode actions. |
| **Already-running agent sessions & legacy configs** | `agent-relay setup` rewires existing Node-era `agent-relay` entries in `.mcp.json` and Codex `config.toml` in place and retires legacy `.opencode/plugins/agent-relay.js` to `.js.v1-backup` so v1 and v2 plugins do not both load. It cannot hot-swap an already running process. | Restart or open a new runner session (or re-attach Codex with `relay_attach_codex`) so the runner loads the v2 binary. |
| **Maintenance sweep & post-migration grace period** | The daemon sweeps every 30s using `AGENT_RELAY_STALE_AGENT_MINS` (default `60`) and `AGENT_RELAY_RELEASE_STALE_CLAIMS_HOURS` (default `24`, set `0` to disable). `migrate` stamps claims fresh and sets a 24h `migration_grace_until` window (`AGENT_RELAY_MIGRATION_GRACE_HOURS`, default `24`) during which auto-pruning and stale-claim deletion are paused. | Override `AGENT_RELAY_MIGRATION_GRACE_HOURS` before migrating or set `AGENT_RELAY_RELEASE_STALE_CLAIMS_HOURS=0` on the daemon if you want indefinite claim retention. |
| **Historical messages & pending deliveries** | Historical v0.9 messages are imported directly into `messages` without fanning out into `deliveries`, keeping `relay.db` compact and `pending` counts clean. | Live messages sent after upgrade create normal per-recipient delivery rows as expected. |
| **Storage & socket paths** | v2 defaults to `$HOME/.agent-relay/relay.db` + `$HOME/.agent-relay/relay.sock` on macOS/Linux, and `%LOCALAPPDATA%\agent-relay\relay.db` + `\\.\pipe\agent-relay` on Windows (`PRAGMA user_version = 5`). | Export `AGENT_RELAY_DB` and `AGENT_RELAY_SOCK` (or pass `--db` / `--uds`) if you use a non-default location. |
| **Windows Named Pipes** | On Windows, `--uds` defaults automatically to `\\.\pipe\agent-relay`; passing a non-pipe path fails with an actionable error. | No manual `--uds` flag is required on Windows. |
| **External drives on macOS** | macOS may create `._*` AppleDouble files on non-APFS volumes. | Keep `relay.db` on your local SSD (`$HOME/.agent-relay/relay.db`) for best SQLite WAL performance and reliability. |

---

## 4. Rollback Plan

Because `migrate` never deletes your v0.9 ledger:

1. Stop the v2 daemon (`launchctl bootout` / `systemctl --user stop` / `Ctrl+C`).
2. Restore `state.json.v1-backup` to `state.json` in your v0.9 data directory.
3. Re-run `npx --yes @wearer-haitch/agent-relay@0.9.1 setup` if you need to revert runner configs back to the Node v0.9 package.
