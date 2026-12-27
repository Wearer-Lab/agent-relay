---
name: agent-relay-remote-fleet
description: Connect remote cloud agents (Claude Code cloud, Codex cloud), link multiple dev machines into a Tailscale Peer-Leader Fleet, and operate the Agent Relay v2.1.1 Mobile PWA Command Center with Web Push and opt-in --control mode.
---

# Agent Relay v2.1.1 - Remote Gateway, Tailscale Fleet & Mobile PWA Skill

Use this skill when connecting cloud sessions or secondary dev machines to your local Agent Relay v2.1.1 daemon without exposing the local broker directly.

## 1. Opt-In Remote Gateway (Claude Code & Codex Cloud Sessions)

The broker stays bound to `127.0.0.1`. Turning on the remote gateway exposes only scoped coordination operations through a tunnel you control:

```sh
# Start the restricted gateway + tunnel (defaults to Tailscale Funnel)
agent-relay remote on

# Or choose a specific tunnel provider:
#   agent-relay remote on --provider cloudflare
#   agent-relay remote on --hostname relay.example.com --access
#   agent-relay remote on --provider ngrok

# Wire the repo (.mcp.json contains the public URL only, never a token)
agent-relay remote add claude
agent-relay remote add codex

# Approve the 6-character pairing code shown by the cloud agent
agent-relay remote approve

# Check end-to-end health (tunnel -> gateway -> broker -> room)
agent-relay remote doctor

# Shut down the public URL immediately
agent-relay remote off
```

Security rules:
- Tokens are scoped to **one room** and **one agent identity**, stored only as SHA-256 hashes, expire, and can be revoked immediately (`agent-relay remote revoke`).
- Only coordination passes through the gateway (messages, claims, handoffs, tasks, branches, presence). Local paths never cross the gateway.

## 2. Multi-Machine Peer-Leader Fleet (Tailscale / LAN)

Join secondary laptops, Mac minis, or Linux workstations into your primary daemon's rooms:

```sh
# On your primary (leader) machine:
agent-relay daemon --http 127.0.0.1:47820 --control

# On each secondary dev machine over Tailscale:
# On the primary: agent-relay token-issue --role fleet --ttl-hours 720
agent-relay node-join --leader ws://<leader-tailscale-host>:47820/remote/ws --token <fleet-token>
```

## 3. Embedded Dashboard & Mobile PWA Command Center (`/pwa`)

Every v2.1.1 daemon embeds the 6-view WebSocket Dashboard (`/`) and the standalone Mobile PWA Command Center (`/pwa`) with RFC 8291/8292 Web Push notifications. Running `agent-relay dashboard` starts the daemon **detached in the background via `portless` by default** at `https://relay.localhost/` (and `https://relay.localhost/pwa`), logging to `~/.agent-relay/daemon.log`, and falls back to `http://relay.localhost:47820/` if `portless`/`npx` is unavailable or `--no-portless` is passed:

```sh
# Start detached in background via portless at https://relay.localhost/ (with Control Mode)
agent-relay dashboard --control

# Opt-out flags:
#   agent-relay dashboard --no-portless   # direct loopback http://relay.localhost:47820/
#   agent-relay dashboard --foreground    # stay attached to the terminal
#   agent-relay dashboard --name myrelay  # custom https://myrelay.localhost/

# Generate a 24-hour one-time remote dashboard link (secret stays in URL fragment)
agent-relay remote dashboard
```

- By default the dashboard is **read-only** (`403` on control actions).
- Start the daemon with `--control` to enable answering `ask-human` escalations, viewing messages, and steering agents from `/pwa`.
