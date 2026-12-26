# CI workflow

GitHub Actions CI is enabled in the source repository
(https://github.com/Wearer-Lab/agent-relay) by `.github/workflows/ci.yml`. It runs on
pushes to `main`, pull requests and manual dispatch, with read-only repository
permissions, and cancels superseded pull request runs. This page is a copy for
reference and for reuse in other repositories; the file in `.github/workflows/` is
the one that runs, and `release:check` fails if the copy in
`docs/ci-workflow.yml` drifts from it.

```yaml
name: CI
# Tests the package on macOS, Linux and Windows with Node 20 and 22, then
# installs the packed archive and its matching native platform package into an empty project.
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: ci-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs:
  test:
    name: test (${{ matrix.os }}, node ${{ matrix.node }})
    strategy:
      fail-fast: false
      matrix:
        os: [macos-15-intel, ubuntu-latest, windows-latest]
        node: [20, 22]
    runs-on: ${{ matrix.os }}
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: ${{ matrix.node }}
          cache: npm
      - uses: dtolnay/rust-toolchain@stable
      - uses: Swatinem/rust-cache@v2
      - name: Build Rust CLI
        run: cargo build --release --locked -p relay-cli
      - run: npm ci --ignore-scripts --no-audit --no-fund
      - run: npm test
      - run: npm run release:check
      - run: npm publish --dry-run --ignore-scripts --provenance=false
  package:
    name: packed install (${{ matrix.os }})
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, windows-latest]
    runs-on: ${{ matrix.os }}
    timeout-minutes: 30
    defaults:
      run:
        shell: bash
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - uses: dtolnay/rust-toolchain@stable
      - uses: Swatinem/rust-cache@v2
      - name: Pack and install into an empty project
        run: |
          set -euo pipefail
          case "${{ matrix.os }}" in
            ubuntu-latest) pkg="linux-x64"; bin="agent-relay" ;;
            windows-latest) pkg="win32-x64"; bin="agent-relay.exe" ;;
            *) echo "::error::unsupported package platform: ${{ matrix.os }}"; exit 1 ;;
          esac
          cargo build --release --locked -p relay-cli
          mkdir -p pack-out consumer "packaging/npm/agent-relay-$pkg/bin"
          cp "target/release/$bin" "packaging/npm/agent-relay-$pkg/bin/$bin"
          chmod +x "packaging/npm/agent-relay-$pkg/bin/$bin" || true
          npm pack --ignore-scripts --pack-destination pack-out
          npm pack --ignore-scripts --pack-destination pack-out "./packaging/npm/agent-relay-$pkg"
          cd consumer
          npm init -y >/dev/null
          npm install --ignore-scripts --no-audit --no-fund ../pack-out/*.tgz
          expected="$(node -p "require('../package.json').version")"
          actual="$(npx --no-install agent-relay --version)"
          case "$actual" in
            "agent-relay $expected"|"$expected") ;;
            *) echo "::error::agent-relay reports $actual, expected agent-relay $expected or $expected"; exit 1 ;;
          esac
          help="$(npx --no-install agent-relay --help)"
          printf '%s\n' "$help" | grep -q 'daemon'
          printf '%s\n' "$help" | grep -q 'mcp'
```

Jobs:

- **test** builds the Rust CLI, then runs `npm test` and `npm run release:check`
  (the automated suite, then lockfile, version, changelog, platform-package and
  published-file checks on a packed archive, with launcher help and version run
  from the extracted package) on macOS, Linux and Windows with Node.js 20 and 22,
  followed by `npm publish --dry-run`. The dry run takes no
  archive path, so it repacks the checkout: it validates that the checkout packs
  and would publish, not the exact archive `release:check` examined. It passes
  `--provenance=false` because provenance is generated only by the release
  workflow, which has the `id-token` permission.
- **package** builds the native Rust CLI for the runner, stages and packs the matching
  platform package alongside the root `.tgz`, installs both into an empty project on
  Linux and Windows (so optionalDependency resolution and the thin launcher are
  exercised), and checks `agent-relay --version` and `--help`.

Publishing is a separate workflow (`.github/workflows/release.yml`, triggered by a
`vX.Y.Z` tag). The landing page is deployed to Cloudflare Workers by the local
`.githooks/pre-push` hook on `git push origin main` (the single canonical path);
`.github/workflows/cloudflare.yml` validates on push and offers a manual
`workflow_dispatch` deploy fallback, and `.github/workflows/pages.yml` publishes the
same directory to GitHub Pages as a mirror. `.github/workflows/surveillance.yml`
watches the live surfaces every six hours and after every Cloudflare deploy.
see [publishing](./publishing.md). Dependabot proposes weekly npm and GitHub
Actions updates (`.github/dependabot.yml`); a dependency bump that changes only
one of `package-lock.json` and `npm-shrinkwrap.json` fails `release:check`.

The `test/` and `scripts/` directories the workflow runs live in the source
repository, not in the npm package.

The workflow exercises the automated suite only. It does not establish live
runner attachment, context insertion, acknowledgement, or reply on each
platform; see [validation](./validation.md) for the current validation matrix
and release-gate policy.
