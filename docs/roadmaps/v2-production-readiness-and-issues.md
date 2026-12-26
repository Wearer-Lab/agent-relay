# Agent Relay v2: Production Readiness, User Flow & Issue Tracker

Status: Active (`v2.1.x` stabilization; audit follow-ups and npm `v2.1.1` distribution completed `2026-12-26`; only real-device cross-browser voice QA remains open, plus partial cloud sandbox / benchmark scope tracked in the parent roadmap)
Parent Roadmap: `docs/roadmaps/v2-rust-sqlite-migration.md`
Labels: production, user-flow, auth, connection, local-env, cloud-agent, issues, roadmap

This roadmap tracks every error, UX friction point, authentication issue, local-to-cloud connection failure, local environment quirk, and production blocker discovered during live end-to-end testing of Agent Relay v2 (`relay.localhost` and `relay.next-notes.com`).

## Status Summary (Re-audited against code and live state 2026-12-26)

Checkbox legend:
- `[x]` = implemented and verified (or a completed scope/governance decision).
- `[-]` = partially implemented (core code is present, but part of the stated implementation scope is unshipped, unwired, or narrower than the original spec).
- `[ ]` = open (not implemented, or implementation exists but the stated verification step has not been performed).

| Section / Category | Done `[x]` | Partial `[-]` | Open `[ ]` |
| --- | --- | --- | --- |
| §1 Local Environment & Daemon Lifecycle | 4 | 0 | 0 |
| §1 User Flow & UI/UX (Dashboard, PWA, Site) | 5 | 0 | 0 |
| §1 Authentication & Token Management | 3 | 0 | 0 |
| §1 Local-to-Cloud Connection & External Bridge | 4 | 0 | 0 |
| §1 Production Infrastructure & Cloudflare Quota | 2 | 0 | 0 |
| §1 Build, Packaging, Git & Deployment | 8 | 0 | 0 |
| §1 Performance, QA & Tech Debt | 2 | 0 | 0 |
| §2 Audit Follow-Up Findings (items 1-7) | 6 | 1 | 0 |
| §3 P1 Distribution (npm `v2.1.1` + platform packages) | 1 | 0 | 0 |
| §3 P2 UX QA (cross-browser voice dictation) | 0 | 0 | 1 |
| **Total (37 tracked items)** | **35** | **1** | **1** |

> Cross-reference not duplicated as a checkbox below: the parent roadmap Phase 7 final side-by-side benchmark gate is `- [-]` partial (Linux CI mixed throughput `8,175.4` vs `10,000 ops/s` target on a shared 4-vCPU runner, plus `ack` p99 and `--help` targets noted in `v2-rust-sqlite-migration.md`).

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
- [x] **Hold-to-record SVG voice UX across Local Dashboard, Local PWA and Cloud PWA** (`c29dcf0`, `1845dc1`, resolved `2026-12-26`)
  - *Done*: Shared `lib/dashboard/assets/voice.js` is wired into Local PWA (`lib/dashboard/pwa.html`, `pwa.js`), Cloud PWA (`worker/cloud-pwa.mjs`), and now Local Dashboard (`lib/dashboard/index.html`, `assets/dashboard.js`, `assets/dashboard.css`). The Local Dashboard Control Mode composer appears only when `/api/v1/snapshot` reports `control: true` (daemon `--control`) and sends through the existing authenticated `POST /api/v1/control/nudge` endpoint. The default read-only dashboard stays read-only; `test/dashboard-views.test.mjs` permits exactly that one POST gated by `snapshot?.control`. Voice coverage: 8/8 tests in `test/voice-dictation.test.mjs` (including DOM binding, read-only gating and actual nudge POST body).
- [x] **Website copy contradictions, em-dashes, and obsolete Team waitlist popup** (`dd0c969`, resolved `2026-12-26`)
  - *Done*: All `site/*.html`, `site/*/*.html`, `site/*.js`, `site/*.css`, `worker/cloud-pwa.mjs`, `site/skills/**/*.md`, `site/README.md`, and `packaging/homebrew/agent-relay.rb` have zero em-dashes and carry current `v2.1.1` version text; live GitHub OAuth CTAs remain. `test/site.test.mjs` now asserts no em-dashes across skills/README/formula-facing docs, v2.1.1 skill/version consistency, and the explicit experimental/planned sandbox scope.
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

- [x] **Live end-to-end `Connected Machines` and external cloud agent pairing on `relay.next-notes.com`** (verified 2026-12-26 00:20–00:22 UTC)
  - *Verified*: Installed 2.1.1 binary restarted with `--control --hub relay.next-notes.com`; `/health` reports `hubConnected: true`, `machineId: "sergemcair-2-local"`, `hubError: null`; `/opt/homebrew/bin/agent-relay grants list --hub relay.next-notes.com` returns `{ok: true}`; `agent-relay pair --hub relay.next-notes.com --tier read-only` minted a 6-char code; `POST /api/v1/ext/pair/claim` returned 200 with a scoped external Bearer token; `GET /api/v1/ext/rooms` listed **19/19 rooms online** for the machine; `GET /api/v1/ext/rooms/relay-cli-bench-9nnpbb/ping` returned `{"ok": true, "data": {"pong": true, ...}}`; the smoke-test grant was revoked immediately afterward. No token or pairing code is retained in this document.

### Production Infrastructure & Cloudflare Quota
- [x] **Excessive Durable Object idle requests from 30s `rooms_sync` and 5s PWA polling** (`1fede89`)
  - *Symptom*: Every connected local daemon sent `rooms_sync` every 30s unconditionally (~2,880 DO requests/day per machine while idle), and the Cloud PWA polled `/api/cloud/overview` every 5s.
  - *Fix*: Made `build_rooms_sync_frame` deterministic and diff-only (zero idle DO wakeups; Cloudflare Hibernation handles `"ping"`/`"pong"`), added 5-minute reconnect backoff on DO quota errors, and limited Cloud PWA auto-refresh to 10s on `#connect` only while no machine is connected (pausing automatically once connected or on 5xx/quota errors).
- [x] **Cloudflare Durable Objects Free Tier daily quota outage resolved and verified live** (2026-12-26 ~00:20 UTC; root cause externally in Cloudflare free-tier accounting; mitigation kept in `1fede89`)
  - *Symptom*: From 2026-12-25 until after the documented 00:00 UTC reset, `relay.next-notes.com` DO routes returned `HTTP 500 HUB_DO_ERROR: Exceeded allowed volume of requests in Durable Objects free tier`, blocking `/bridge/ws`, `/mcp`, and `/api/cloud/overview`; static site routes stayed 200. A fresh push/deploy at 00:20 UTC (Worker version `69829cb2-574f-4927-9638-76fa1476bc6d`) restored DO operations: `POST /mcp` now answers `401 Missing Bearer token` instead of 500, and the live daemon WebSocket + grants/pairing/ping checks above all succeed.
  - *Ongoing practice*: Keep diff-only `rooms_sync` and 5-minute quota backoff; monitor daily DO usage on the free plan. If the free-tier limit recurs, upgrading to Workers Paid ($5/month, 1M DO requests included) remains the account-level fix; no billing change was made here.

### Build, Packaging, Git & Deployment
- [x] **macOS external volume AppleDouble (`._*`) packfile git errors and repo clutter** (`5dffa6d`, `e98b43b`)
  - *Symptom*: macOS created `._*` files inside `.git/objects/pack/` and beside site/config files on `/Volumes/Hard Drive`, causing git pack warnings and site-test failures; `._Cargo.lock` cluttered the repo.
  - *Fix*: Ignored `._*` in `.gitignore`; `.githooks/pre-push` removes `.git/objects/pack/._*` and runs `scripts/clean-macos-files.mjs` (now skips huge generated trees and cleans `.git/objects/pack` directly; cleans 46 stray files in ~8 s); `test/site.test.mjs` ignores `.DS_Store`/`._*` AppleDouble entries; site tests pass 14/14 (re-verified 2026-12-26).
- [x] **Cloudflare Worker deployment & test suite parity** (`a4bad32`, `1fede89`, `1845dc1`)
  - *Symptom*: Needed end-to-end verification across Cloud PWA, external bridge, and static site.
  - *Fix*: Verified `test/cloud-pwa.test.mjs`, `test/external-bridge.test.mjs`, `test/site.test.mjs`, `test/voice-dictation.test.mjs`, and `test/waitlist.test.mjs` (34/34 passing locally), plus `npm run release:check`; Node 20 `node:sqlite` guards added and Google CTA defaults hidden.
- [x] **Local 2.1.1 rebuild, install, Portless restart, and Cloudflare deploy** (resolved `2026-12-26`)
  - *Done*: Built stripped release `target/release/agent-relay` (2.1.1) with embedded dashboard/PWA asset updates, installed to `/opt/homebrew/bin/agent-relay` + ad-hoc `codesign --force --sign -`, and pushed `main` so `.githooks/pre-push` deployed `site/` + `worker/` to Cloudflare. Restarted with the default Portless path (`agent-relay dashboard --restart --control --hub relay.next-notes.com`, no `--no-portless`). `GET /health` reports `portless: true`, `hubConnected: true`, `control: true`, `engine: agent-relay-v2-rust`; `https://relay.localhost/` and `https://relay.localhost/pwa` both return HTTP 200.
- [x] **Duplicate Cloudflare deploys eliminated; `cf` 1.0 CLI migration evaluated** (`e98b43b`)
  - *Symptom*: Both the local pre-push hook and GitHub Actions `cloudflare.yml` ran `wrangler deploy`, so one push could deploy twice; Wrangler recommends `cf` 1.0.
  - *Fix*: Single canonical deploy path is local `git push origin main` -> `.githooks/pre-push` -> `scripts/deploy-cloudflare.mjs`; `.github/workflows/cloudflare.yml` is validation-only on push and only deploys on explicit `workflow_dispatch` with `deploy=true` (fails clearly if repository secrets are missing). `npx cf migrate --dry-run` was evaluated; the incomplete `cloudflare.config.ts` / `wrangler.config.ts` / `tsconfig.json` files were archived outside the repo and removed, and the project stays on Wrangler as canonical for now.
- [x] **Cleaned 5 pre-existing uncommitted local config files** (`5dffa6d`)
  - *Files*: `.gitignore`, `Cargo.lock`, `cloudflare.config.ts`, `tsconfig.json`, `wrangler.config.ts`.
  - *Action*: `.gitignore` + `Cargo.lock` committed in `5dffa6d`; the three incomplete `cf` 1.0 migration files were copied to a temp archive for reference and removed so `git status` is clean.
- [x] **Retired legacy Node runtime modules and migrated legacy test suites to the Rust binary** (`852e416`)
  - *Fix*: Removed `lib/*.mjs` broker/ledger/gateway/dashboard/MCP/remote runtime modules and all runtime npm dependencies; `bin/agent-relay.mjs` is now a zero-dependency launcher resolving `AGENT_RELAY_BIN`, a source `target/release/agent-relay`, or the platform `@wearer-haitch/agent-relay-*` package. Only `lib/opencode-shim.mjs` and Rust-embedded `lib/dashboard/assets/*` (including `voice.js`) remain. All legacy `test/*.test.mjs` suites now run against the Rust binary via `test/support/v2-client.mjs`; `npm test` 252 passing, `npm run test:v2` 79 passing, Rust workspace tests passing.
- [x] **GitHub branch protection status checks on `main`** (verified 2026-12-26 ~01:10 UTC)
  - *Fix*: Required contexts updated from stale `macos-latest` labels to the actual CI matrix names: `test (macos-15-intel, node 20)`, `test (macos-15-intel, node 22)`, plus the Ubuntu/Windows test and packed-install contexts. All 8 checks passed in CI run `51874752947` (commit `495952e`), Rust v2 CI run `51874752964` passed on macOS/Linux/Windows, and the latest Linux benchmark workflow run passed (`51872716741` / `51867432350`).
- [x] **Windows test/CLI parity fixes** (`e8ef410`, `f994039`, `caee399`, `495952e`)
  - *Fix*: Windows named-pipe path mapping in test helpers (`\\.\pipe\agent-relay-<hash>`) and direct spawns, daemon cleanup ordered before temp-directory removal (preventing 300s file timeouts), newline-based UDS RPC clients avoiding Windows half-close truncation, `socketPath` in `diagnose-codex` (real named-pipe connection probe), native Windows path normalization in `gate` (`\\?\` verbatim prefix stripped, mount-point matching) and `ownership` worktree paths, clearer `work-import` missing-file error, and ephemeral free-port allocation in gateway tests. Windows Node 20 and 22 now pass all 246 tests in CI run `51874752947`.

### Performance, QA & Tech Debt
- [x] **Idle daemon RSS measured below the `< 15 MB` target** (`5357e10`)
  - *Measured*: Live installed 2.1.0 daemons on Apple Silicon sampled at **4.12 MiB and 6.03 MiB RSS** (10.16 MiB total for two daemons; `docs/roadmaps/reports/v2-macos-live-daemon-rss.json`); fresh benchmark daemon **8.88 MiB idle / 10.81 MiB after 200 UDS RPCs** (`docs/roadmaps/reports/v2-cli-uds-rss.json`); Linux CI benchmark daemon **11.14 MiB idle / 11.70 MiB post-RPC**.
- [x] **Linux benchmark workflow validated** (GitHub Actions run `51867432350`; `.github/workflows/bench.yml`)
  - *Measured*: `v0.9.1` Node baseline checked out separately via `v0.9.1` ref; Rust v2 group-commit **32,924.9 ops/s** (target 20k), `send` p99 **0.074 ms**, `pending` p99 **0.792 ms**, CLI `--help` **2.1 ms** vs Node 37.34 ms (17.8x), UDS p50 **0.08–0.12 ms**, idle RSS **11.14 MiB**; mixed throughput **8,175.4 ops/s** on the shared 4-vCPU runner (below 10k target; Apple solo historical 13,422.7). Full report: `docs/roadmaps/reports/v2-linux-benchmark.json`; Linux baseline merged into `docs/roadmaps/reports/v2-baseline.json`. *(Caveat: Linux mixed throughput `8,175.4 ops/s` is below the `10,000 ops/s` target on the shared 4-vCPU runner; closing that benchmark gate is tracked as `- [-]` in parent roadmap Phase 7, not as an open workflow-validation bug here.)*

---

## 2. Audit Findings Resolved in v2.1.1 (2026-12-25 → 2026-12-26)

Six of the seven items reopened by the 2026-12-25 audit are fully implemented/resolved (`[x]`). Item 3 is `- [-]` partial implementation: its *claim-honesty* audit finding is resolved (local Docker/SSH + opt-in adapters shipped, unsupported cloud tiers explicitly rescoped as planned/experimental in both roadmap Phase 10 and `site/skills/cloud-sandboxes/SKILL.md`, and PWA copy corrected), while the deferred cloud sandbox tiers themselves remain unimplemented. Item 2 is live-verified (re-confirmed `2026-12-26` on the running daemon). Of the two items in Section 3, npm `v2.1.1` publication is now complete (`[x]`) and only real-device browser voice QA remains open (`[ ]`).

- [x] **1. Local Dashboard (`/`) hold-to-record voice dictation** *(Resolved)*
  - `lib/dashboard/index.html` loads `/assets/voice.js` before `dashboard.js` and includes the Control Mode composer (`#control-composer`, recipient, message input, SVG hold-to-record mic, live transcript, send status).
  - `lib/dashboard/assets/dashboard.js` reuses `AgentRelayVoice.bindHoldToRecordVoice`, shows the composer only when `snapshot.control === true`, and sends via authenticated `POST /api/v1/control/nudge` (the daemon enforces `--control` too). `crates/relay-daemon/src/lib.rs` includes `"control": state.control_mode` in `/api/v1/snapshot`.
  - `test/voice-dictation.test.mjs` covers script order, composer wiring, DOM binding, nudge POST body/auth and read-only refusal; `test/dashboard-views.test.mjs` keeps the default dashboard read-only with exactly one gated POST exception; `test/dashboard.test.mjs` asserts the real Rust snapshot reports `control: false` normally and `control: true` under `--control`.

- [x] **2. Local daemon restarted with `--no-portless` instead of default Portless (`relay.localhost`)** *(Resolved)*
  - Rebuilt/installed `/opt/homebrew/bin/agent-relay` with the updated embedded assets, disabled/backed up the conflicting legacy LaunchAgent (`com.wearer-lab.agent-relay`, now preserved at `~/.agent-relay/launchagents-disabled/`; it kept respawning a direct `--http 127.0.0.1:47820` daemon and overwriting `daemon.pid`), then ran `agent-relay dashboard --restart --control --hub relay.next-notes.com` without `--no-portless`. Also fixed `stop` so an isolated `--db`/`--http` invocation never probes the shared `relay.localhost` Portless alias (regression pinned by a Rust CLI unit test; previously a test `stop` could terminate the live dashboard daemon).
  - Verified live: `/health` reports `portless: true`, `hubConnected: true`, `control: true`, `hubError: null`, `engine: agent-relay-v2-rust`; `curl -sk https://relay.localhost/` and `https://relay.localhost/pwa` both return HTTP 200 (no Portless 404).

- [-] **3. Phase 10 Sandboxes (`Lifo`, `Unkernel`, `Cloudflare Sandboxes`, `Blaxel`, `Fly.io Sprites`, `Outbound Worker`)** *(Audit honesty finding resolved; implementation partial: local/adapters shipped, cloud tiers deferred and not shipped)*
  - *Supported now*: `crates/relay-mcp/src/lib.rs::dispatch_sandbox_provider` runs real local `docker:`/`ssh:` subprocesses and dispatches configured Team Cloud HTTP (`AGENT_RELAY_SANDBOX_API_URL` / token) to `worker/team-worker.mjs` RBAC-checked `/sandboxes/*`; `worker/sandbox-provider.mjs` includes working opt-in REST adapters for Blaxel (`BLAXEL_API_KEY`) and Fly.io Sprites (`FLY_API_TOKEN`), tested with mocked fetch. Missing provider credentials return an explicit `SANDBOX_RUNTIME_UNAVAILABLE` (501) instead of pretending to run.
  - *Explicitly planned/experimental (not bundled/deployed in v2.1.1, why this item is `[-]`)*: Tier 1 Lifo QuickJS/DO runtime (`@lifo-sh/core`/`@lifo-sh/ui`), Tier 2 Unkernel Wasm Linux (`unkernel`), Tier 3 Cloudflare Containers (`@cloudflare/sandbox` + Container binding), Cloudflare Container filesystem snapshots, and Cloudflare Outbound Worker deployment. Their adapters fail explicitly without an injected optional runtime/binding; `RoomDO` `lifo_exec`/`lifo_snapshot`/`lifo_restore` are labeled SQLite key-value/JSON envelopes (`format: lifo-sqlite-json-v1`), not tar.gz or QuickJS. `worker/outbound-proxy.mjs` exports a testable allowlist-only handler but is intentionally unwired because Sandboxes/Containers are deferred. Documented in `docs/roadmaps/v2-rust-sqlite-migration.md` Phase 10, `site/skills/cloud-sandboxes/SKILL.md`, `README.md`, `docs/threat-model.md`, and engine docs; the PWA no longer advertises a fake Lifo Browser Preview.
  - *Additional verified limitations in the shipped parts (2026-12-26 code audit)*: `SandboxProvider` `attach_ws` is not implemented in `worker/sandbox-provider.mjs`; local Docker dispatch targets an already-running container (`docker exec` for spawn/exec, `docker pause`/`docker unpause` for snapshot/resume, `docker rm -f` for kill); Blaxel/Fly adapters are unit-tested with mocked fetch; `assertToSCompliantMode` OAuth-key blocking runs in the JS `SandboxProvider` adapters but is not applied in Rust's local `docker:`/`ssh:` subprocess path. The documentation/claim-honesty audit finding itself is closed.

- [x] **4. Phase 10 `RoomDO` Slack and webhook notifications** *(Resolved)*
  - `worker/webhooks.mjs` validates public HTTP(S) webhook URLs (blocks loopback/private IPv4/IPv6/link-local/internal), formats generic and Slack payloads, signs `X-Agent-Relay-Signature: sha256=<hmac>` over `<timestamp>.<raw-body>`, and computes exponential backoff.
  - `worker/room-do.mjs` adds SQLite `webhooks` and `webhook_deliveries` tables, `webhook_set`/`webhook_register`, `webhook_list` (never returns secrets), `webhook_delete`, and `webhook_deliveries` RPCs, queues message/claim/claim_released/handoff_request/handoff_response/human_escalation events (plus delta-sync and external RPC messages) with event filtering, persists attempts/status errors, and retries via Durable Object alarms with backoff. `test/team-worker.test.mjs` verifies HMAC, Slack/generic payloads, filtering, secret redaction, failure retry scheduling, successful retry, deletion and SSRF rejection.

- [x] **5. Homebrew formula (`packaging/homebrew/agent-relay.rb`) incomplete and unusable** *(Resolved)*
  - Formula now has `on_macos` (`on_arm`/`on_intel`) and `on_linux` (`on_intel`/`on_arm`) blocks, versioned GitHub Release tarball URLs, four 64-hex `sha256` fields, no em-dash, and a `--version` test.
  - `scripts/update-homebrew-formula.mjs` regenerates the formula from the release job's `SHA256SUMS.txt` and fails if any archive checksum is missing. `.github/workflows/release-v2.yml` validates the generator in `prepare`, regenerates the formula from built archives in `release`, attaches it to the GitHub release, and publishes `Formula/agent-relay.rb` to `Wearer-Lab/homebrew-tap` via `HOMEBREW_TAP_DEPLOY_KEY` (or `HOMEBREW_TAP_TOKEN`). The public tap repository now exists, a write-enabled deploy key secret is configured, and docs/publishing.md documents the setup/fallback. The `v2.1.1` tag release (`2026-12-26`) generated real archive hashes: `agent-relay.rb` on GitHub Release `v2.1.1` and `Formula/agent-relay.rb` in `Wearer-Lab/homebrew-tap` both carry the four real `2.1.1` SHA-256 checksums (verified). The checked-in `packaging/homebrew/agent-relay.rb` on `main` still carries placeholder `000...` hashes (release jobs attach/upload the generated formula without committing back to `main`), so install via the tap or the release-attached formula rather than the raw checked-in file.
  - `scripts/release-check.mjs` validates formula structure, version URL sync, four checksums, release workflow wiring and the generator's checksum coverage/failure behavior.

- [x] **6. Em-dashes and stale `v2.0` text in `site/skills/` and `site/README.md`** *(Resolved)*
  - Removed all em-dashes across `site/README.md`, `site/skills/agent-relay/SKILL.md`, `site/skills/cloud-sandboxes/SKILL.md`, `site/skills/remote-fleet/SKILL.md`, site HTML variants and the Homebrew formula; updated skills/index/marketing copy to `v2.1.1` and accurate sandbox scope.
  - `test/site.test.mjs` now recursively asserts zero em-dashes across `site/skills/**` and `site/README.md`, v2.1.1 skill/index consistency, and explicit experimental/planned sandbox wording.

- [x] **7. Secondary roadmaps stale at `v2.1.0`** *(Resolved)*
  - `docs/roadmaps/external-agent-bridge.md`, `docs/roadmaps/remote-agents.md`, and `docs/roadmaps/ack-backlog.md` status headers/notes now cite `v2.1.1` and record daemon token rotation via `HubDO.daemon_tokens`, reconnect token re-read, diff-only `rooms_sync`, quota backoff, and live verification.

---

## 3. Distribution & Remaining Backlog (Status per item)

### P0 - Production Blocker
None currently open. The Durable Objects free-tier quota block cleared after the 00:20 UTC push/deploy; if it recurs during a future UTC day, upgrade to Workers Paid or wait for the next reset/redeploy.

### P1 - Distribution
- [x] **Publish npm `@wearer-haitch/agent-relay` `v2.1.1` + platform `optionalDependencies` binary packages** *(Completed 2026-12-26)*
  - *Published*: All five `@wearer-haitch/agent-relay-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-x64}@2.1.1` packages and root `@wearer-haitch/agent-relay@2.1.1` (`dist-tag latest = 2.1.1`) are live on npm and verified via `npm view` and `npx --yes @wearer-haitch/agent-relay@2.1.1 --version` (returns `agent-relay 2.1.1`). Published `darwin-arm64` tarball verified to contain `bin/agent-relay` with mode `0755`.
  - *How the OIDC bootstrap blocker was cleared*: `release-v2.yml` run `51886607411` initially failed `E404` on `PUT` because npm Trusted Publishing (OIDC) cannot create a package name that has never existed on npm (OIDC token exchange 404s for unregistered package names, and npm then sent `setup-node`'s unset `${NODE_AUTH_TOKEN}` `.npmrc` placeholder as a literal bearer token). A maintainer (`haitch.diy`) logged in via `npm login` and bootstrap-published the five missing platform packages from the exact CI-built `npm-package-*` artifacts of run `51886607411` (local publishes use `--provenance=false`), then registered a Trusted Publisher on each via `npm trust github ... --file release-v2.yml --repo Wearer-Lab/agent-relay --env npm --allow-publish` (grants both `publish` and `stage publish`). Root `2.1.1` was published by `release.yml` via OIDC trusted publishing with provenance.
  - *Workflows green*: Re-ran failed jobs; `release-v2.yml` run `51886607411` and `release.yml` run `51886607405` both concluded `success`. GitHub Release `v2.1.1` holds all five binary archives, `SHA256SUMS.txt`, generated `agent-relay.rb` (also pushed to `Wearer-Lab/homebrew-tap`), and `wearer-haitch-agent-relay-2.1.1.tgz`. No `NPM_TOKEN` secret is needed for future releases.
  - *CI hardening committed on `main` (`d5b0edc`)*: `release-v2.yml` now fails fast with an actionable error if a brand-new platform package is unpublished without `NPM_TOKEN`; publish steps set `NODE_AUTH_TOKEN` explicitly (empty when unset) so `.npmrc` never sends literal `${NODE_AUTH_TOKEN}`; bumped `upload-artifact@v7` and `download-artifact@v8` (removes the Node 20 deprecation warnings); added `scripts/bootstrap-npm-platforms.mjs` and corrected `docs/publishing.md` (`--allow-publish` default and tag-ref `workflow_dispatch` rules).

### P2 - UX, Deploy Pipeline & Performance QA
- [ ] **Cross-browser verification of hold-to-record voice dictation** *(Still open - only remaining open item in this file)*
  - *Impact*: `SpeechRecognition` / `webkitSpeechRecognition` works in Chromium/Safari but is unavailable in Firefox and some embedded WebViews (currently falls back to a toast advising OS dictation).
  - *Verified so far*: Shared module `lib/dashboard/assets/voice.js` wired into Local Dashboard (`--control` composer only), Local PWA, and Cloud PWA (`site/` hosts `site/assets/voice.js` as the shared static module; marketing HTML pages do not mount a voice composer). 8 deterministic Node DOM tests in `test/voice-dictation.test.mjs` cover hold/cancel/keyboard/missing-SpeechRecognition/error cleanup/mobile touch guards, Local Dashboard binding and Control Mode nudge gating.
  - *Action*: Test hold-to-record mic on real macOS Chrome, macOS Safari, iOS Safari PWA, and Android Chrome PWA; refine mobile touch/scroll conflict handling if needed.
  - *Related partial benchmark item (tracked in parent Phase 7, not counted in totals above)*: closing the remaining benchmark target misses (`ack` p99 `1.403 ms` vs `<0.5 ms`, `send` UDS p50 `0.12 ms` vs `<0.1 ms`, Apple solo `--help` `4.87 ms` vs `<4 ms`, and Linux shared-runner mixed throughput `8,175.4` vs `10,000 ops/s`).
