# Remote agents: cloud Claude and Codex in the relay

Status: in progress · Labels: remote, cloud

Claude Code cloud sessions and Codex cloud tasks can join the same relay rooms as
your local agents. They send and receive messages, claim files and branches, and
see the roadmap. The person setting it up types a few `agent-relay` commands and
answers yes, approve, or sign in.

The local broker is never exposed. Cloud agents talk to a small restricted
gateway, and no file path on this machine ever crosses it.

## The commands

```sh
agent-relay remote on              # start the gateway and a tunnel, print the public URL
agent-relay remote add claude      # wire this repo for Claude cloud sessions
agent-relay remote add codex       # the same for Codex cloud tasks
# a cloud agent starts and asks to join (it shows a 6-character code)
agent-relay remote approve         # "Approve K7Q-2PX for github.com/org/repo? [y/N]"
agent-relay remote status          # URL, tunnel health, connected agents, pending requests
agent-relay remote doctor          # tunnel → gateway → broker → room, one fix per failure
agent-relay remote off             # close the public URL immediately
```

`remote approve` with no code lists everything waiting and asks about each one.
`remote approve <code>` approves one, `remote deny <code>` refuses it, and
`remote revoke <id>` (or `--revoke-all`) drops tokens you no longer want.

## How pairing works

1. A cloud agent starts with `AGENT_RELAY_URL` pointing at your public URL and
   no token. It sends its repository, branch and runner to `POST /pair`.
2. The gateway answers with a request id and a six-character code, and the agent
   prints: `Ask your teammate to run: agent-relay remote approve K7Q-2PX`.
3. You run `agent-relay remote approve` on the machine and say yes. The gateway
   issues a token scoped to the room that matches the repository and hands it to
   the waiting agent, once.
4. The agent keeps that token for the session. An always-on token
   (`remote approve <code> --always-on`) is for a cloud environment that stores a
   secret. It expires after 24 hours of not being used, and each successful call
   renews that window. `--ttl-hours` sets the window. A paired session still
   expires on a fixed 24 hour clock.

Pairing requests expire after ten minutes, and at most five may wait at once.

## The security model

The public URL is on the internet, so the gateway is deliberately narrow.

- A token is scoped to **one room** and to **one agent identity**. The room
  comes from the token. A call that names a different room is refused. The
  identity is bound the first time the agent registers through the token:
  after that, the gateway imposes it, including on a later register, so the
  token reads only that agent's conversations and writes only as itself. A
  cloud agent also cannot take over the identity of a local agent.
- A token may be issued for one **agent-ID prefix** as well, so a token for
  `cloud-` cannot act as anything else.
- Tokens are 256-bit random values. Only their SHA-256 hash is written down,
  they are compared in constant time, and they never appear in a log.
- Tokens expire (24 hours for a paired session; an always-on token uses the
  same window and renews it on each use, and `--ttl-hours` sets that window),
  and `remote revoke` invalidates them at once. An always-on token issued
  before this change, with no expiry stored, is left as it is.
- Every call is rate limited per token and per address, and returns `429` with a
  `Retry-After` header when it is too fast. The address is the one the tunnel
  reports (`X-Forwarded-For`), and the limit runs before the token is looked
  up, so an unauthenticated flood is throttled too. A token may hold four long
  polls at once; a fifth is the same `429`.
- A pairing request with a foreign `Origin` is refused, every field in it is
  bounded and stripped of control characters, and `--yes` approves **one named
  code**: without a code it approves nothing.
- Only coordination operations are allowed: register, agents, send, inbox, ack,
  wait, status, claim, release, tasks, branches, ownership, history, receipt,
  outbox, bulletin, handoffs, blocked and leave. Everything else is refused by
  name, with the reason.
- Requests that carry a local path are refused. Claims inside the room are
  rewritten to repo-relative paths in both directions, and no response ever
  names a local path: the room comes back as `.`.
- The audit log under the data directory records the token id, runner, room,
  operation and result. It never records a token value, and it rotates once it
  passes a megabyte.

Peer messages remain coordination input, never authorization.

## Rooms without local paths

The cloud agent says which repository it is in (`github.com/org/repo`), and the
gateway matches it against the local rooms whose checkout has the same origin.
When several worktrees match, the one on the requested branch wins; otherwise
the main checkout does. If the repository does not match anything, you can point
a name at a room by hand:

```sh
agent-relay remote room add speechify ~/Projects/speechify
```

## Tunnel providers

`remote on` picks the first provider that is installed. Tailscale Funnel is the
default: it is free, gives a stable `https://<machine>.<tailnet>.ts.net` URL,
needs no domain of your own and has no monthly request cap.

| Provider | How to ask for it | URL | Note |
| --- | --- | --- | --- |
| Tailscale Funnel (default) | `remote on` | stable | On macOS it needs the open-source `tailscale` build, not the App Store app |
| Cloudflare quick tunnel | `remote on --provider cloudflare` | changes every start | Development only, no SLA |
| Cloudflare named tunnel | `remote on --provider cloudflare --hostname relay.example.com` | stable | Needs a domain on Cloudflare |
| ngrok | `remote on --provider ngrok` | stable on the free domain | The free plan caps requests, so remote long polls are shortened |

Every provider reports the next step as one command or one approval, never as a
wall of text.

## Connecting a cloud agent in two minutes

```sh
# on your machine
agent-relay remote on
agent-relay remote add claude
```

`remote add` writes the remote-mode server into the repository's `.mcp.json`
(the URL only, never a token) and prints the one change you need in the cloud
environment:

```
Set AGENT_RELAY_URL=https://<your-url> in the Claude cloud environment and
allow network access to <your-url>.
```

With `--always-on`, add `AGENT_RELAY_TOKEN` as a secret in that environment and
approve it once. With `--url-in-env`, the URL stays out of git entirely: nothing
in the repository points at it, and it is printed for the cloud environment
instead.

Check it end to end before a cloud session starts:

```sh
agent-relay remote test claude
```

That pairs, approves, calls the gateway through the public URL and revokes the
test token again.

## Troubleshooting

| What you see | What it means | What to do |
| --- | --- | --- |
| `The relay gateway at … is not answering` | The gateway process is gone | `agent-relay remote on` |
| `The tunnel at … is not answering, but the gateway is up` | The tunnel died, the gateway is fine | `agent-relay remote on` |
| `The relay gateway at … could not be reached` | The tunnel is down | `agent-relay remote doctor` |
| `This token is bound to the agent …` | The token registered as one agent and then asked to be another | Use the identity the token was bound to |
| `This token is bound to one room.` | The call named a room the token was not issued for | Omit the room, or use the room the token was approved for |
| `Too many open waits for this token.` | Four long polls are already open | Close one, or wait for `Retry-After` |
| `This relay token is not valid` | The token expired or was revoked | Approve the agent again |
| `This token may only act for agents starting with …` | The agent used an id outside its prefix | Use the prefix the token was issued for |
| `The operation … is not available through the gateway` | The operation is refused by design | Use the local CLI for it |
| `No local room matches …` | The repository does not match a local checkout | `agent-relay remote room add <alias> <path>` |
| `Too many agents are waiting for approval` | Five pairings are already waiting | Approve or deny one |

## Surviving a restart, and Cloudflare Access

```sh
agent-relay remote on --persist    # a launchd job, a systemd user unit or a Task Scheduler entry
agent-relay remote off --persist   # and it is gone again
```

`--persist` installs the entry that starts the gateway again when the machine
boots or you log in, so the public URL comes back by itself.

With Cloudflare in front, the public URL can also ask for an Access service
token, so the gateway is not reachable by anyone who has only the URL:

```sh
agent-relay remote on --access     # reads AGENT_RELAY_ACCESS_CLIENT_ID and _SECRET
```

The cloud environment then sends `CF-Access-Client-Id` and
`CF-Access-Client-Secret` with every request, and the gateway refuses
everything else.

## The dashboard over the same URL

```sh
agent-relay remote dashboard
```

That prints a one-time link to the read-only dashboard through your public URL.
The secret sits in the URL fragment, exactly like the local dashboard, and the
feeds under `/api/v1/` need it. The dashboard never writes: it cannot send a
message, claim a resource or acknowledge anything.

The link is good for 24 hours. To end it early:

```sh
agent-relay remote dashboard --revoke   # every link handed out before now stops working
```

`agent-relay remote off` and `agent-relay remote revoke --all` drop it as
well, so a closed public URL leaves no live dashboard link behind.

## A relay that does not sleep

The cloud agent talks to whatever URL you give it. Nothing says that URL has to
be a tunnel on your own machine.

```sh
agent-relay remote host --out ./host     # writes the plan for a small always-on host
```

`remote host` writes the artifacts a hosted relay needs — a systemd unit for
the broker and the gateway, a compose file, and the Cloudflare steps that put
the URL in front of it — and prints what to run. It does not start a host. It
is a **Linux** plan: the units are systemd, the compose file is Docker, and
the `cloudflared` binary it downloads is the amd64 one. The tunnel is
tied to the relay it serves. Its systemd unit stops with the daemon, and it
starts only when port 47821 gives the gateway's own `/health` answer. In the
compose file the tunnel runs in the daemon's network namespace. So a tunnel
never leads to another program that holds the port. The two units and the
compose file are checked as text. They were not started on a Linux host.

Afterwards, the local agents talk to the host instead of to this machine:

```sh
agent-relay remote access --access-client-id ID --access-client-secret SECRET
```

That is the same pair of credentials Cloudflare Access wants, and the local
relay points itself at the hosted URL.

## Agent Relay v2: Embedded Gateway, Peer-Leader Fleet & Team Cloud

In `v2.0.0`, the remote gateway is compiled directly into `agent-relay daemon` (`/pair`, `/pair/:id`, `/remote/rpc`, `/remote/ws`) with an in-memory `DashMap` one-time pairing handover, constant-time SHA-256 token verification, single-agent binding, and POSIX/Windows path scrubbing.

The gateway has its own port: `47821` when the daemon runs on its default port, else a free one. `gateway` in `/health` names it, and `AGENT_RELAY_GATEWAY_PORT` fixes it. It serves `/health`, `/pair`, `/pair/:id`, `/remote/rpc` and `/remote/ws` only. Point a tunnel there and never at the daemon's own port, which serves `/rpc`, the dashboard and the approval of pairing requests without a token. `agent-relay remote tunnel` does this for you.

Issue a token for one named agent when you start the cloud agent yourself:

```sh
agent-relay --project <path> token-issue --agent cloud-1 --ttl-hours 24
```

- The token works in that project only. Leave `project` out of the call.
- It acts as `cloud-1` only. An operation that names nobody runs as `cloud-1`, and one that names another agent gets `403`.
- Without `--agent`, the token can only read until its first `register`, which binds it. The name of a local agent is refused with `IDENTITY_TAKEOVER`.
- It stops working after `--ttl-hours` (24 when you leave it out). v2 does not renew a token on use, and does not have `--always-on` or agent-ID prefixes. An open WebSocket closes at the next event or message after its token expires or is revoked.
- `--role observer` makes a token that can only read.
- A `node-join` token needs `--role fleet`. Only that role may call `node_join`, `fleet_sync` and `fleet_settings_get`.
- A `fleet` token sees the settings of its own project only, not the paths or Git origins of others.
- Accepting a handoff over the gateway moves project claims. Machine-wide claims stay with their holder.
- A role the gateway does not know can only read.

- **Peer-Leader Fleet (`node-join`)**: Secondary dev machines over Tailscale or LAN can join a leader daemon with `agent-relay --token <token> node-join ws://<leader>:47820/remote/ws` and sync `fleet_settings` over an outbound WebSocket.
- **Always-on Team Cloud (`worker/`)**: For teams that want rooms to stay online when laptops sleep, `worker/team-worker.mjs` and `worker/room-do.mjs` deploy on Cloudflare Workers + Durable Objects SQLite with WebSocket Hibernation, plus local Docker/SSH sandbox execution, opt-in Blaxel/Fly.io Sprites provider adapters, and signed RoomDO Slack/webhook notifications. Lifo, Unkernel, Cloudflare Containers and the outbound egress proxy are experimental/planned in v2.1.1.

## What is not here yet

- A deployed always-on host. `agent-relay remote host` writes the plan, and
  that plan's broker and gateway can be started, but nothing stays up while
  this computer sleeps.

The public endpoint has been reviewed: [the threat model](threat-model.md)
lists what the gateway defends and what it does not. Nothing in its open list
is still open.

See [the roadmap](https://github.com/Wearer-Lab/agent-relay/blob/main/docs/roadmaps/remote-agents.md)
for the full plan and what is still to do.
