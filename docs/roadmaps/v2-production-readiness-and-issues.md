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
- [x] **Cloud login advertised unconfigured Google OAuth** (`1845dc1`)
  - *Symptom*: `/login` and the marketing site displayed **Continue with Google** even when `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` were not provisioned on the Worker.
  - *Fix*: `worker/cloud-pwa.mjs` and the site now hide the Google CTA automatically when the Worker env vars are unset while GitHub sign-in remains available; site copy and `test/cloud-pwa.test.mjs` assert the hidden-Google behavior. Provisioning real Google OAuth secrets remains optional future enablement, not required to avoid a broken button.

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
- [x] **macOS external volume AppleDouble (`._*`) packfile git errors and repo clutter** (`5dffa6d`, `e98b43b`)
  - *Symptom*: macOS created `._*` files inside `.git/objects/pack/` and beside site/config files on `/Volumes/Hard Drive`, causing git pack warnings and site-test failures; `._Cargo.lock` cluttered the repo.
  - *Fix*: Ignored `._*` in `.gitignore`; `.githooks/pre-push` removes `.git/objects/pack/._*` and runs `scripts/clean-macos-files.mjs` (now skips huge generated trees and cleans `.git/objects/pack` directly; cleans 46 stray files in ~8 s); `test/site.test.mjs` ignores `.DS_Store`/`._*` AppleDouble entries; site tests pass 13/13.
- [x] **Cloudflare Worker deployment & test suite parity** (`a4bad32`, `1fede89`, `1845dc1`)
  - *Symptom*: Needed end-to-end verification across Cloud PWA, external bridge, and static site.
  - *Fix*: Verified `test/cloud-pwa.test.mjs`, `test/external-bridge.test.mjs`, `test/site.test.mjs`, `test/voice-dictation.test.mjs`, and `test/waitlist.test.mjs` (34/34 passing locally), plus `npm run release:check`; Node 20 `node:sqlite` guards added and Google CTA defaults hidden.
- [x] **Duplicate Cloudflare deploys eliminated; `cf` 1.0 CLI migration evaluated** (`e98b43b`)
  - *Symptom*: Both the local pre-push hook and GitHub Actions `cloudflare.yml` ran `wrangler deploy`, so one push could deploy twice; Wrangler recommends `cf` 1.0.
  - *Fix*: Single canonical deploy path is local `git push origin main` -> `.githooks/pre-push` -> `scripts/deploy-cloudflare.mjs`; `.github/workflows/cloudflare.yml` is validation-only on push and only deploys on explicit `workflow_dispatch` with `deploy=true` (fails clearly if repository secrets are missing). `npx cf migrate --dry-run` was evaluated; the incomplete `cloudflare.config.ts` / `wrangler.config.ts` / `tsconfig.json` files were archived outside the repo and removed, and the project stays on Wrangler as canonical for now.
- [x] **Cleaned 5 pre-existing uncommitted local config files** (`5dffa6d`)
  - *Files*: `.gitignore`, `Cargo.lock`, `cloudflare.config.ts`, `tsconfig.json`, `wrangler.config.ts`.
  - *Action*: `.gitignore` + `Cargo.lock` committed in `5dffa6d`; the three incomplete `cf` 1.0 migration files were copied to a temp archive for reference and removed so `git status` is clean.
- [x] **Retired legacy Node runtime modules and migrated legacy test suites to the Rust binary** (`852e416`)
  - *Fix*: Removed `lib/*.mjs` broker/ledger/gateway/dashboard/MCP/remote runtime modules and all runtime npm dependencies; `bin/agent-relay.mjs` is now a zero-dependency launcher resolving `AGENT_RELAY_BIN`, a source `target/release/agent-relay`, or the platform `@wearer-haitch/agent-relay-*` package. Only `lib/opencode-shim.mjs` and Rust-embedded `lib/dashboard/assets/*` (including `voice.js`) remain. All legacy `test/*.test.mjs` suites now run against the Rust binary via `test/support/v2-client.mjs`; `npm test` 246 passing, `npm run test:v2` 75 passing, `cargo test --workspace` passing.
- [x] **Idle daemon RSS measured below the `< 15 MB` target** (`5357e10`)
  - *Measured*: Live installed 2.1.0 daemons on Apple Silicon sampled at **4.12 MiB and 6.03 MiB RSS** (10.16 MiB total for two daemons; `docs/roadmaps/reports/v2-macos-live-daemon-rss.json`); fresh benchmark daemon **8.88 MiB idle / 10.81 MiB after 200 UDS RPCs** (`docs/roadmaps/reports/v2-cli-uds-rss.json`); Linux CI benchmark daemon **11.14 MiB idle / 11.70 MiB post-RPC**.
- [x] **Linux benchmark workflow validated** (GitHub Actions run `51867432350`; `.github/workflows/bench.yml`)
  - *Measured*: `v0.9.1` Node baseline checked out separately via `v0.9.1` ref; Rust v2 group-commit **32,924.9 ops/s** (target 20k), `send` p99 **0.074 ms**, `pending` p99 **0.792 ms**, CLI `--help` **2.1 ms** vs Node 37.34 ms (17.8x), UDS p50 **0.08–0.12 ms**, idle RSS **11.14 MiB**; mixed throughput **8,175.4 ops/s** on the shared 4-vCPU runner (below 10k target; Apple solo historical 13,422.7). Full report: `docs/roadmaps/reports/v2-linux-benchmark.json`; Linux baseline merged into `docs/roadmaps/reports/v2-baseline.json`.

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

### P1 - Distribution
- [ ] **Publish npm `@wearer-haitch/agent-relay` `v2.1.1` + platform `optionalDependencies` binary packages**
  - *Implemented*: Version bumped to `2.1.1` across `package.json`, both lockfiles, `Cargo.toml`/`Cargo.lock`, platform manifests and `CHANGELOG.md`; `scripts/gen-platform-packages.mjs` + `packaging/npm/*` + `release-v2.yml` (builds and publishes five platform packages first) + `release.yml` (waits for them then publishes root) + `docs/publishing.md` + `release:check` validation are complete and `npm run release:check` passes locally (`Verified wearer-haitch-agent-relay-2.1.1.tgz: 40 files, 238.7 KiB, zero-dependency launcher/CLI help and version pass`).
  - *Blocked externally*: Local `npm whoami` returns E401 (no npm auth) and `npm view` returns E404 for the five `@wearer-haitch/agent-relay-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-x64}` packages. First publish needs an npm automation token (`NPM_TOKEN` secret) or a manual authenticated `npm publish` for each platform package (bootstrap), then configure npm Trusted Publishers (`release-v2.yml`, environment `npm`) and remove the token. Tag `v2.1.1` only after that bootstrap is ready.

### P2 - UX, Deploy Pipeline & Performance QA
- [ ] **Cross-browser verification of hold-to-record voice dictation**
  - *Impact*: `SpeechRecognition` / `webkitSpeechRecognition` works in Chromium/Safari but is unavailable in Firefox and some embedded WebViews (currently falls back to a toast advising OS dictation).
  - *Verified so far*: Shared module `lib/dashboard/assets/voice.js` wired into Local Dashboard, Local PWA and Cloud PWA; 7 deterministic Node DOM tests in `test/voice-dictation.test.mjs` cover hold/cancel/keyboard/missing-SpeechRecognition/error cleanup/mobile touch guards.
  - *Action*: Test hold-to-record mic on real macOS Chrome, macOS Safari, iOS Safari PWA, and Android Chrome PWA; refine mobile touch/scroll conflict handling if needed.
- [ ] **GitHub branch protection status checks on `main`**
  - *Impact*: Direct pushes report `Bypassed rule violations for refs/heads/main: 8 of 8 required status checks are expected.`
  - *Action*: Confirm GitHub Actions CI checks pass cleanly on the push to `main` and update branch protection required contexts from stale `macos-latest` names to the actual workflow contexts (e.g. `test (macos-15-intel, node 20)` etc.).
