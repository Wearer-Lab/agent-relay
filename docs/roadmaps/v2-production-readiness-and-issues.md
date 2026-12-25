# Agent Relay v2: Production Readiness, User Flow & Issue Tracker

Status: Active (`v2.1.x` stabilization, updated `2026-12-25`)
Parent Roadmap: `docs/roadmaps/v2-rust-sqlite-migration.md`
Labels: production, user-flow, auth, connection, local-env, cloud-agent, issues, roadmap

This roadmap tracks every error, UX friction point, authentication issue, local-to-cloud connection failure, local environment quirk, and production blocker discovered during live end-to-end testing of Agent Relay v2 (`relay.localhost` and `relay.next-notes.com`).

## Status Summary (as of 2026-12-25)

| Category | Fixed | In Progress | Pending / Not Yet Fixed |
| --- | --- | --- | --- |
| Local Environment & Daemon Lifecycle | 4 | 1 | 2 |
| User Flow & UI/UX (Dashboard, PWA, Site) | 5 | 0 | 1 |
| Authentication & Token Management | 2 | 0 | 1 |
| Local-to-Cloud Connection & External Bridge | 3 | 1 | 0 |
| Production Infrastructure & Cloudflare Quota | 1 | 0 | 1 |
| Build, Packaging, Git & Deployment | 2 | 0 | 3 |
| Performance, QA & Tech Debt | 0 | 0 | 2 |
| **Total** | **17** | **2** | **10** |

---

## 1. Fixed Issues (Verified & Committed on `main`)

### Local Environment & Daemon Lifecycle
- [x] **Stale daemon lock-in on port `47820` causing Portless 404 on `relay.localhost`** (`a4bad32`)
  - *Symptom*: An older background `agent-relay` process held `127.0.0.1:47820` without Portless. Running `agent-relay dashboard` only probed `127.0.0.1:47820` `/health`, exited early printing port `47820`, and left `relay.localhost` showing a Portless 404.
  - *Fix*: Enriched `GET /health` (`pid`, `portless`, `control`, `hub`, `hubConnected`, `hubError`), added `POST /api/v1/shutdown` + `~/.agent-relay/daemon.pid`, added `agent-relay stop` and `--restart`, and made `agent-relay dashboard` automatically stop any stale or mismatched daemon and start fresh under Portless with zero manual `pkill`/`lsof`.
- [x] **`agent-relay dashboard` did not forward Cloud Hub flags (`--hub`, `--machine-id`, `--hub-token`)** (`c29dcf0`)
  - *Symptom*: Starting the dashboard in background mode never connected the local daemon to `relay.next-notes.com`.
  - *Fix*: Forwarded `--hub`, `--machine-id`, and `--hub-token` cleanly in both Portless and direct loopback daemon spawns.
- [x] **Redundant two-step CLI Connect flow (`login` + `daemon` `AddrInUse` crash)** (`a4bad32`)
  - *Symptom*: The Cloud Connect page instructed users to run `agent-relay login ...` followed by `agent-relay daemon --control --hub ...`, which always failed with `address already in use` on port `47820`.
  - *Fix*: `agent-relay login --hub <host> --token <token>` now saves the token and automatically restarts the local Portless daemon connected to Cloud in a single step. Updated Connect UI copy to match and switched Step B to optional `agent-relay dashboard --control --hub ...`.
- [x] **macOS Apple Silicon binary install path permission error** (`a4bad32` / release workflow)
  - *Symptom*: `install -m 755 target/release/agent-relay /usr/local/bin/agent-relay` failed with `Permission denied` because the installed binary lives in Homebrew's user-writable `/opt/homebrew/bin/agent-relay`.
  - *Fix*: Standardized local macOS install + ad-hoc `codesign --force --sign -` on `/opt/homebrew/bin/agent-relay` (zero `sudo` required).

### User Flow & UI/UX (Local Dashboard, Local PWA, Cloud PWA, Website)
- [x] **Room switcher dropdown unusable with many rooms** (`c29dcf0`)
  - *Symptom*: Users had to manually scroll through a long dropdown list to find a room.
  - *Fix*: Added real-time searchable room switcher (`rooms-search`) across Local Dashboard, Local PWA, and Cloud PWA with live filtering, match counter, Enter-to-select, and Escape-to-close.
- [x] **Missing copy buttons on code snippets and CLI commands** (`c29dcf0`)
  - *Symptom*: Users had to manually highlight and copy CLI commands, tokens, invite URLs, and code blocks across the site and apps.
  - *Fix*: Added universal one-click `Copy` buttons (with `Copied` feedback and clipboard fallback) on every command and snippet across Local Dashboard, Local PWA, Cloud PWA (`/login`, `#connect`, `#external`, `#team`), and the marketing site (`site/`).
- [x] **Text-only `mic` button without hold-to-record voice UX** (`c29dcf0`)
  - *Symptom*: The microphone button rendered as plain `mic` text without intuitive hold-to-record feedback or live transcription preview.
  - *Fix*: Replaced text with an SVG microphone icon and implemented hold-to-record (`pointerdown` to record, pulsing recording state, live interim transcript preview, `pointerup` to finalize into the message input) across Local Dashboard, Local PWA, and Cloud PWA.
- [x] **Website copy contradictions, em-dashes, and obsolete Team waitlist popup** (`dd0c969`)
  - *Symptom*: Marketing pages contradicted Cloud Workspace with "no cloud / no account" statements, contained 26 em-dashes, and displayed an old Team waitlist modal.
  - *Fix*: Rewrote website copy for clarity, removed all em-dashes across `site/` and `worker/cloud-pwa.mjs`, and replaced the waitlist form/popup with live GitHub/Google OAuth sign-up CTAs.
- [x] **Missing Cloud Command Center PWA & room-by-room Team invite UI** (`3c3973c`)
  - *Symptom*: Users signing in via OAuth had no dedicated per-tenant browser workspace or invite acceptance page.
  - *Fix*: Shipped `/login`, `/u/<tenantId>` Cloud Command Center PWA (with strict cross-tenant `403` isolation), and `/join?team=...&room=...&invite=...` one-time invite flow.

### Authentication & Token Management
- [x] **Cloud Hub daemon token rotation lockout (`403 Daemon token mismatch`)** (`a4bad32`)
  - *Symptom*: Generating a new daemon token in `#connect` minted a random `ar_dm_<tid>_...` token without registering it in `HubDO`. Reconnecting a previously seen machine failed with HTTP 403 `Daemon token mismatch`.
  - *Fix*: Added `daemon_tokens` table + `POST /cloud/daemon-tokens/register` in `HubDO`; `POST /api/cloud/daemon-token` now registers each token's SHA-256 hash so `HubDO.authenticateDaemon` rotates the machine's stored hash automatically and closes any stale socket for that `machine_id`. Added regression test in `test/cloud-pwa.test.mjs`.
- [x] **Stale daemon token cached in memory across reconnects** (`a4bad32`)
  - *Symptom*: `hub_bridge.rs` kept using the initial token string even after the user saved a new token to `~/.agent-relay/hub-token`.
  - *Fix*: `run_hub_bridge_with_status` now re-reads `~/.agent-relay/hub-token` on every reconnect attempt.

### Local-to-Cloud Connection & External Agent Bridge (`HubDO`)
- [x] **Silent `hub_bridge` connection errors in `daemon.log`** (`a4bad32`)
  - *Symptom*: `tracing_subscriber` defaulted to `ERROR` when `RUST_LOG` was unset, hiding why the outbound WebSocket to `relay.next-notes.com` was failing.
  - *Fix*: Defaulted daemon log filter to `info`, logged explicit `[hub-bridge]` HTTP status and response bodies to stderr/`daemon.log`, and waited up to 3.5 seconds in `agent-relay dashboard` to print live `Cloud Hub: ... (connected | error: ...)` immediately.
- [x] **Worker `/bridge/ws` WebSocket upgrade forwarding** (`a4bad32`)
  - *Symptom*: Forwarding `/bridge/ws` to `HubDO` reconstructed a fresh `Request` with `body: undefined`, risking dropped WebSocket upgrade headers on `GET`.
  - *Fix*: Cloned `GET`/`HEAD` requests directly via `new Request(request, { headers })` to preserve Cloudflare WebSocket upgrade semantics.
- [x] **Edge `/openapi.json` routing error & opaque 500s** (`f76755b`)
  - *Symptom*: `/openapi.json` routed through `HubDO` unnecessarily and Durable Object errors returned opaque 500 responses.
  - *Fix*: Served `/openapi.json` statelessly at the Worker edge and surfaced structured `HUB_DO_ERROR` JSON messages.

### Production Infrastructure & Cloudflare Quota
- [x] **Excessive Durable Object idle requests from 30s `rooms_sync` and 5s PWA polling** (`1fede89`)
  - *Symptom*: Every connected local daemon sent `rooms_sync` every 30s unconditionally (~2,880 DO requests/day per machine while idle), and the Cloud PWA polled `/api/cloud/overview` every 5s.
  - *Fix*: Made `build_rooms_sync_frame` deterministic and diff-only (zero idle DO wakeups; Cloudflare Hibernation handles `"ping"`/`"pong"`), added 5-minute reconnect backoff on DO quota errors, and limited Cloud PWA auto-refresh to 10s on `#connect` only while no machine is connected (pausing automatically once connected or on 5xx/quota errors).

### Build, Packaging, Git & Deployment
- [x] **macOS external volume AppleDouble (`._*`) packfile git errors** (`a4bad32`)
  - *Symptom*: macOS created `._*` files inside `.git/objects/pack/` on `/Volumes/Hard Drive`, causing git object/pack warnings.
  - *Fix*: Cleaned `.git/objects/pack/._*` before staging/pushing.
- [x] **Cloudflare Worker deployment & test suite parity** (`a4bad32`, `1fede89`)
  - *Symptom*: Needed end-to-end verification across Cloud PWA, external bridge, and static site.
  - *Fix*: Verified all 21 tests in `test/cloud-pwa.test.mjs`, `test/external-bridge.test.mjs`, and `test/site.test.mjs`, plus `npm run release:check`.

---

## 2. In Progress (Committed or Built, Pending Final Live Verification)

- [-] **Local rebuild & deploy of quota-optimization commit (`1fede89`)**
  - *Current state*: Committed on `main` (`1fede89`), 21/21 JS tests passing.
  - *Remaining step*: Build release binary (`cargo build --release -p relay-cli`), install/codesign `/opt/homebrew/bin/agent-relay`, `git push origin main` (triggers `wrangler deploy` via `pre-push` hook), and run `agent-relay dashboard --restart --control --hub relay.next-notes.com`.
- [-] **Live end-to-end verification of `Connected Machines` and external cloud agent pairing on `relay.next-notes.com`**
  - *Current state*: Local Portless dashboard is verified live on `relay.localhost` (`/pwa`, PID `16011`). Cloud WebSocket handshake is blocked by Cloudflare Durable Objects Free tier quota (see Pending #1 below).
  - *Remaining step*: Once Cloudflare DO quota is unblocked, confirm local Mac appears `online` under `/u/<tenantId>#connect`, rooms sync to Cloud PWA, and an external agent (Claude / ChatGPT / Muse / Grokbot) pairs via 6-char code and exchanges messages with a local room.

---

## 3. Pending / Not Yet Fixed (Open Blockers & Backlog)

### P0 - Production Blocker
- [ ] **Cloudflare Durable Objects Free Tier Daily Request Cap Exhausted (`relay.next-notes.com`)**
  - *Error*: `HTTP 500 Internal Server Error: {"ok":false,"error":{"code":"HUB_DO_ERROR","message":"Exceeded allowed volume of requests in Durable Objects free tier."}}`
  - *Impact*: Rejects `/bridge/ws` daemon connections and `/api/cloud/overview` requests until quota resets at `00:00 UTC` or account upgrades.
  - *Action*: Upgrade Cloudflare account to **Workers Paid** ($5/month, 1M Durable Object requests/month included) under **Workers & Pages -> Plans**, or verify automatic reconnect after the `00:00 UTC` reset.

### P1 - Authentication & Distribution
- [ ] **Google OAuth production secrets not yet provisioned (`relay.next-notes.com`)**
  - *Impact*: `/login` shows a **Continue with Google** button, but only `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are currently provisioned on the Worker.
  - *Action*: Either provision `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` via `npx wrangler secret put` or hide the Google CTA automatically when those env vars are unset in `worker/cloud-pwa.mjs`.
- [ ] **Publish npm `@wearer-haitch/agent-relay` `v2.1.1` + platform `optionalDependencies` binary packages**
  - *Impact*: `npx @wearer-haitch/agent-relay@latest` does not yet include the latest UI/UX (`c29dcf0`), daemon lifecycle (`a4bad32`), and quota-hardening (`1fede89`) fixes, and platform-specific prebuilt binary packages (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`) are not yet published.
  - *Action*: Bump version to `v2.1.1`, run `npm run release:check`, publish to npm, and ship platform `optionalDependencies` packages via GitHub Actions release matrix.

### P2 - UX, Deploy Pipeline & Performance QA
- [ ] **Cross-browser verification of hold-to-record voice dictation**
  - *Impact*: `SpeechRecognition` / `webkitSpeechRecognition` works in Chromium/Safari but is unavailable in Firefox and some embedded WebViews (currently falls back to a toast advising OS dictation).
  - *Action*: Test hold-to-record mic on macOS Chrome, macOS Safari, iOS Safari PWA, and Android Chrome PWA; refine mobile touch/scroll conflict handling if needed.
- [ ] **Eliminate duplicate Cloudflare deploys & evaluate `cf` 1.0 CLI migration**
  - *Impact*: `.githooks/pre-push` already runs `wrangler deploy` on `git push origin main`, so manual `npx wrangler deploy` deploys twice. Wrangler also emits a deprecation notice recommending `cf` 1.0.
  - *Action*: Standardize deployment on `git push origin main` (no manual `wrangler deploy`) and test `npx cf migrate --dry-run`.
- [ ] **GitHub branch protection status checks on `main`**
  - *Impact*: Direct pushes report `Bypassed rule violations for refs/heads/main: 8 of 8 required status checks are expected.`
  - *Action*: Confirm all 8 GitHub Actions CI checks pass cleanly on a PR/push and remove stale required check names if any were renamed.
- [ ] **Idle daemon RSS memory (`< 15 MB` target) & Linux benchmark verification**
  - *Impact*: Apple Silicon throughput/latency targets are met, but idle daemon RSS and Linux `relay-bench` metrics remain unmeasured outside the macOS sandbox.
  - *Action*: Measure RSS of PID `agent-relay daemon` on macOS and run `scripts/bench-broker.mjs` + `relay-bench` on Linux CI.

### P3 - Local Environment & Tech Debt
- [ ] **Prevent macOS external-drive AppleDouble (`._*`) clutter in repo**
  - *Impact*: `/Volumes/Hard Drive/agent-relay` generates `._Cargo.lock` and `.git/objects/pack/._*` files on macOS.
  - *Action*: Add `._*` to `.gitignore` and add `rm -f .git/objects/pack/._*` to `.githooks/pre-push`.
- [ ] **Commit or clean up 5 pre-existing uncommitted local config files**
  - *Files*: `M .gitignore`, `M Cargo.lock`, `?? cloudflare.config.ts`, `?? tsconfig.json`, `?? wrangler.config.ts`.
  - *Action*: Decide whether to keep `cloudflare.config.ts` / `wrangler.config.ts` / `tsconfig.json` for `cf` 1.0 migration or remove them to keep `git status` clean.
- [ ] **Retire legacy Node runtime modules (`lib/*.mjs`) and migrate remaining 30+ legacy test suites to `AGENT_RELAY_BIN`**
  - *Action*: After platform npm binary packages are live and verified, remove retired Node broker/ledger/gateway fallback modules while keeping `worker/` and `site/` intact.
