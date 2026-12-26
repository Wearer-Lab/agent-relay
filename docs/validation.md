# Validation

## Agent Relay v2.1.1 validation (Rust + SQLite WAL + UDS/Named Pipes + native npm packages)

Verified on Apple Silicon macOS (2026-12-26, release binary `8.4 MB` / `8,793,568` bytes before ad-hoc signing):

- **Rust workspace**: `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings` (0 findings), and `cargo test --workspace` passed locally; `.github/workflows/rust-ci.yml` runs the same across macOS, Linux and Windows.
- **Native Node/binary suites**: `npm test` **252/252** passing (all migrated legacy suites run against `target/release/agent-relay`, `134.5 s`), `npm run test:v2` **79/79** passing (`20.1 s`), and `npm run release:check` passing (`wearer-haitch-agent-relay-2.1.1.tgz`: 40 files, 243.2 KiB, zero-dependency launcher/CLI help and version checks). `cargo fmt --all -- --check` and `cargo check -p relay-cli` pass; the new Rust CLI unit test `stop_probes_portless_only_for_the_default_database` passes via `cargo test --release -p relay-cli`. The package has zero runtime npm dependencies; legacy `lib/*.mjs` modules were retired, leaving the `bin/agent-relay.mjs` launcher, `lib/opencode-shim.mjs`, and Rust-embedded `lib/dashboard/assets/*` (including `voice.js`).
- **v2.1.1 audit follow-up (2026-12-26)**: Local Dashboard Control Mode composer renders only when snapshot `control: true`, loads shared `voice.js`, and sends `POST /api/v1/control/nudge`; read-only gating and POST body/auth are covered in `test/voice-dictation.test.mjs` (`8/8`). `RoomDO` now has SQLite webhook/Slack subscriptions with HMAC-SHA256 signatures, event filtering, SSRF blocking, exponential backoff and DO alarms (`test/team-worker.test.mjs` `11/11`, Wrangler main+team dry-run bundles pass). Deferred Lifo/Unkernel/Cloudflare Containers and Outbound Worker deployment are explicitly planned/experimental in Phase 10 and `site/skills/cloud-sandboxes/SKILL.md`, while local Docker/SSH and opt-in Blaxel/Fly.io Sprites adapters are implemented and tested; the `/pwa` no longer advertises a fake Lifo browser preview. The Homebrew formula is multi-arch with release-time checksum generation, the generated formula attaches to the GitHub release, and `release-v2.yml` updates `Wearer-Lab/homebrew-tap` via the configured `HOMEBREW_TAP_DEPLOY_KEY` (tap repo created). `site/skills/**`, `site/README.md` and the formula contain zero em-dashes and carry v2.1.1; `test/site.test.mjs` enforces this (`14/14`). Secondary roadmaps were synced to v2.1.1.
- **Live local Portless (2026-12-26 02:33 UTC)**: Conflicting legacy LaunchAgent `com.wearer-lab.agent-relay` was disabled and backed up to `~/.agent-relay/launchagents-disabled/`; the installed/codesigned 2.1.1 binary was started with `agent-relay dashboard --restart --control --hub relay.next-notes.com` (no `--no-portless`, PID `58459`). `https://relay.localhost/health` reports `portless: true`, `hubConnected: true`, `control: true`, `engine: agent-relay-v2-rust`; `https://relay.localhost/` and `https://relay.localhost/pwa` return HTTP 200 with the updated voice asset and honest sandbox UI. The live daemon stayed healthy and connected after both full test suites. Isolated `agent-relay stop --db <temp> --http <random>` no longer probes the shared `relay.localhost` alias.
- **Benchmarks (`docs/roadmaps/reports/`)**: macOS fresh side-by-side (`v2-final-side-by-side.json`, `v2-cli-uds-rss.json`) and Linux GitHub Actions run `51867432350` (`v2-linux-benchmark.json`). Linux: Rust group-commit **32,924.9 ops/s** (20k target), mixed **8,175.4 ops/s** on a shared 4-vCPU runner (10k target; Apple solo historical 13,422.7), `send` p99 **0.074 ms**, `pending` p99 **0.792 ms**, CLI `--help` **2.1 ms** vs Node 37.34 ms (17.8x), UDS p50 **0.08–0.12 ms**, daemon idle RSS **11.14 MiB** (15 MB target). Live macOS daemon RSS measured 4.12–6.03 MiB (2.1.0) and ~9.9–12.7 MiB (2.1.1 with hub bridge).
- **Live Cloud Hub (2026-12-26 ~00:20 UTC)**: `/opt/homebrew/bin/agent-relay` 2.1.1 restarted with `--control --hub relay.next-notes.com`; `/health` reports `hubConnected: true`, `machineId: "sergemcair-2-local"`; `grants list` returns `{ok:true}`; 6-char pairing code → `POST /api/v1/ext/pair/claim` → scoped external Bearer token → `GET /api/v1/ext/rooms` lists **19/19 rooms online** → `ping_daemon` returns `pong: true`; smoke grant revoked immediately. Static/Worker deploy version `69829cb2-574f-4927-9638-76fa1476bc6d`.
- **CI matrix (commit `495952e`)**: `.github/workflows/ci.yml` run `51874752947` passed all 8 jobs: `test (macos-15-intel, node 20/22)`, `test (ubuntu-latest, node 20/22)`, `test (windows-latest, node 20/22)`, `packed install (ubuntu-latest)` and `packed install (windows-latest)`. Rust v2 CI run `51874752964` passed all three OS checks (`cargo fmt --check`, clippy `-D warnings`, `cargo test --workspace`).
- **Remaining external items**: npm publication of v2.1.1 + five platform `optionalDependencies` packages (no local npm auth / E404 until bootstrap); real Safari/iOS/Android voice-dictation verification.

## Agent Relay v2.0.0 validation (Rust + SQLite WAL + UDS/Named Pipes)

Run the v2 verification suite from a source checkout:

```sh
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
npm run test:v2
```

Verified on Apple Silicon macOS (2026-12-21, release binary `8.0 MB`):

- **Rust workspace**: `cargo clippy --workspace --all-targets -- -D warnings` (0 warnings), `cargo test --workspace` (**19/19** passing across `relay-core`, `relay-store`, `relay-daemon`, `relay-mcp`, `relay-cli`).
- **Black-box v2 suite (`npm run test:v2`)**: **84/84** passing across CLI, Remote Gateway, MCP (46 tools), Conformance, Team Worker (`RoomDO` + `SandboxProvider` + `Outbound Workers` helpers; cloud sandbox tiers experimental/planned), Embedded Dashboard, and static website (`test/site.test.mjs`).
- **Live macOS E2E**: **65/65** CLI & MCP commands verified against a live SQLite WAL store + **17/17** live daemon, UDS (`0600`), HTTP, Dashboard, PWA (`/pwa`), P-256 ES256 VAPID + RFC 8291 Web Push, `--control` (`ask-human`, `/api/v1/captains`), Remote Gateway (`/pair`), Fleet (`node-join`), and `watch` checks passing.

## Legacy v0.9 npm validation

Run the repeatable release checks:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run release:check
```

The current automated suite has **518 passing tests for 0.9.0** on macOS, Linux and Windows. The
CI (`.github/workflows/ci.yml`, see [CI workflow](./ci-workflow.md)) runs the suite and the release
checks on macOS,
Linux, and Windows with Node.js 20 and 22 for every pull request and push to `main`.
Every job, including the Windows test suite and the packed Windows installation, is
required to pass. POSIX file-mode assertions are skipped on Windows, which has no
POSIX permission bits, and the signal-flush watch test is skipped there because
Windows cannot deliver a catchable SIGINT or SIGTERM to a child process.
CI results are not recorded in the matrix below, which lists live runner behavior only.

The suite covers project isolation, durable message delivery, acknowledgements,
replies, cooperative claims, restart retention, writer ownership, authentication,
corrupt-store handling, and runner configuration preservation. Adapter tests
exercise MCP transports, existing-thread delivery, OpenCode hooks, and safe
handling of uncertain notifications without launching a vendor model.

Dashboard tests cover project discovery, bounded snapshots, read-only observation,
authentication, origin checks, legacy-broker compatibility, HTTP assets, and
light/dark/system preferences. Test brokers and projects use disposable temporary
directories. Public-release checks have also verified a fresh npm installation,
two project rooms, history isolation, and the packaged dashboard assets.

The release checker inspects archive contents and checks help/version from the
extracted package. Runtime behavior in an actual vendor session depends on that
runner's supported interfaces and account policies. Transport success is separate
from model acknowledgement. Cloud-model behavior and cross-platform live runner
integrations are not established by these tests.

Local session evidence, machine-specific logs, and message histories are not part
of this public repository.

## Validation matrix

This matrix describes the baseline evidence behind the support claims for version 0.9.0
of the npm package. It is versioned: every release that claims platform or
runner support must update it to match its own evidence. "Automated" means the
repeatable test suite or release checker; "live-verified" means observed in a
real runner session; "not-verified" means no evidence exists in this
environment, so support is not established.

| Check type | Platform | Runner | Evidence status |
| --- | --- | --- | --- |
| basic messaging | macOS | Codex | automated + live-verified (two existing sessions, two-way) |
| adapter activation | macOS | Codex | live-verified |
| context insertion | macOS | Codex | live-verified (delivery steers the attached thread's turn) |
| explicit acknowledgement | macOS | Codex | live-verified |
| nonempty reply | macOS | Codex | live-verified |
| basic messaging | macOS | Claude Code | automated |
| adapter activation | macOS | Claude Code | live-verified (channel initialized, notification written) |
| context insertion | macOS | Claude Code | not-verified |
| explicit acknowledgement | macOS | Claude Code | not-verified (upstream rate-limit rejection before any tool call) |
| nonempty reply | macOS | Claude Code | not-verified |
| basic messaging | macOS | OpenCode | automated + live-verified (isolated runtime) |
| adapter activation | macOS | OpenCode | live-verified (plugin loaded in an actual OpenCode 1.18.34 runtime) |
| context insertion | macOS | OpenCode | live-verified (scripted local provider; cloud-model behavior unverified) |
| explicit acknowledgement | macOS | OpenCode | live-verified (scripted local provider) |
| nonempty reply | macOS | OpenCode | live-verified (scripted local provider joins reply; model understanding unverified) |
| basic messaging | macOS | other MCP/CLI agents | automated (tool/transport tests) |
| basic messaging | Linux | any | not-verified (CI runs the automated suite only, not live runners) |
| adapter activation | Linux | any | not-verified |
| context insertion | Linux | any | not-verified |
| explicit acknowledgement | Linux | any | not-verified |
| nonempty reply | Linux | any | not-verified |
| basic messaging | Windows | any | not-verified (CI runs the automated suite only, not live runners) |
| adapter activation | Windows | Codex | not-verified — default control attachment is known-broken (probe fails `EACCES`); the explicit `--url ws://127.0.0.1:PORT` path is documented but unverified |
| adapter activation | Windows | Claude Code / OpenCode | not-verified |
| context insertion | Windows | any | not-verified |
| explicit acknowledgement | Windows | any | not-verified |
| nonempty reply | Windows | any | not-verified |

Notes kept deliberately separate from the matrix:

- Machine measurement (the `gate` preflight) reads swap, load, and free disk with
  read-only OS probes: macOS uses `sysctl vm.swapusage`/`vm.loadavg` with an
  `os.loadavg` fallback plus `df -Pk`; Linux uses `/proc/meminfo` plus `df -Pk`;
  Windows uses PowerShell `Win32_PageFileUsage.CurrentUsage` (MB, summed across page
  files) for swap in use,
  `Win32_PerfFormattedData_PerfOS_System.ProcessorQueueLength` for load, and
  `Win32_LogicalDisk` free space for the selected drive. The default permissive
  gate passes with unknown measurements unless a measured value breaches its
  limit; the strict gate (`--gate-strict`) refuses when any required measurement
  is unavailable. The result reports `mode`, per-key `coverage` (`measured` or
  `unknown` for `swap`/`load`/`disk`), `assessed` (`pass`,
  `insufficient-evidence`, or `refusal`), the unknown sources in `unknown`, and
  per-measurement value/source/timestamp/error records. A pass with
  `assessed:insufficient-evidence` is not a measured capacity assessment.
- Claude's channel is a research-preview capability subject to account and
  organization policy. An OpenCode row verified with a scripted local provider
  does not establish cloud-model behavior.

## Release gate

Platform and runner acceptance **should be a release gate wherever support is
claimed**: before a release advertises live support for a platform/runner pair,
perform nonempty send, explicit acknowledgement, and reply checks between real
existing sessions on that platform, and record the outcome in the matrix above.
Include disconnect/restart, unavailable endpoint, worktree binding, and capacity
cases in that acceptance run. Claims without such evidence must remain marked
not-verified.

Release validation must also run the same packed artifact users install:
`npm pack`, install the resulting `.tgz` in a disposable project outside the
source checkout, and execute setup, launch, and the smoke checks from that
installation — not from the checkout's dependencies. The
[publishing guide](./publishing.md) includes this as an explicit step; treat it
as part of validation, not an optional extra.

## 0.3.1 review regression checks

The full release suite passes 510 tests on macOS with Node.js 26.5.0. It includes
the eight latest review reproductions: real offline CLI dry-run/schema/new-directory
workflows, complete collection and marker retrieval, MCP initialization/closure,
valid TOML bindings, and unchanged authenticated HTTP snapshot caching.

Both adapters share a 64 KiB response limiter with lossless response snapshots.
Tests cover full snapshot reconstruction, Unicode/control characters, byte counts
including metadata, token/session isolation, retries, expiry, eviction, and source
mutation after capture. These checks do not wake a vendor model.

For a separate fresh dependency installation of the packed artifact, run:

```sh
node docs/reviews/2026-10-12-packed-smoke.mjs   # from a source checkout
```

That smoke checks all runner bindings, CLI message/claim workflows, the installed
MCP SDK, offline maintenance, and relative links in the shipped Markdown. It uses
disposable storage and stops only its own broker. It requires npm registry access.
