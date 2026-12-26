# Publishing Agent Relay to npm

The package name is `@wearer-haitch/agent-relay`; its executable is `agent-relay`.
The single bin entry also lets npm infer the command for `npx @wearer-haitch/agent-relay`.

The root package declares five platform packages as `optionalDependencies`, pinned to
the same version as the root package:

- `@wearer-haitch/agent-relay-darwin-arm64`
- `@wearer-haitch/agent-relay-darwin-x64`
- `@wearer-haitch/agent-relay-linux-arm64`
- `@wearer-haitch/agent-relay-linux-x64`
- `@wearer-haitch/agent-relay-win32-x64`

Each platform package carries only the stripped native Rust binary for its `os`/`cpu`
(`bin/agent-relay`, or `bin/agent-relay.exe` on Windows), published with executable
permissions. npm installs only the optional dependency matching the user's platform,
so the root launcher can resolve the native binary without bundling all five binaries
in the root tarball. The platform manifests are generated from the root `package.json`
version by `node scripts/gen-platform-packages.mjs` (or with an explicit version:
`node scripts/gen-platform-packages.mjs 2.1.1`); never hand-edit the version in one
manifest alone. The native binaries themselves are not committed to git.

Releases are automated. Pushing a tag `vX.Y.Z` that matches `package.json` and
`Cargo.toml` runs two workflows:

- `.github/workflows/release-v2.yml` (on `v2.*` tags or `workflow_dispatch`) validates
  the tag against `package.json` and `Cargo.toml`, regenerates and verifies the platform
  manifests, builds the stripped native Rust binaries for `darwin-arm64`, `darwin-x64`,
  `linux-x64` (musl), `linux-arm64` (musl), and `win32-x64` (`agent-relay.exe`), stages
  each binary into `packaging/npm/agent-relay-<platform>/bin/` with mode `755`
  (`chmod +x`), publishes the five platform npm packages first (skipping any version
  already on npm), and packages the binary archives with `SHA256SUMS.txt` for the
  GitHub release.
- `.github/workflows/release.yml` verifies the tag and version parity, runs the
  release checks, packs the root npm archive once, **waits until all five platform
  packages for that version are published**, then publishes that exact root archive to
  npm with provenance, and creates/updates the GitHub release with the root `.tgz`.

The root package must be published after its platform packages so that an install
never resolves an `optionalDependencies` entry that does not exist yet. Both workflows
are safe to re-run: a platform package or root version already on npm is skipped, and
an existing GitHub release only gets its assets refreshed. The GitHub release job in
`release-v2.yml` still uploads all five binary archives and `SHA256SUMS.txt` even if
npm publication needs a re-run.

The landing page is published separately: `.githooks/pre-push` is the canonical
Cloudflare Workers deploy path on `git push origin main`, `.github/workflows/pages.yml`
publishes the same `site/` directory to GitHub Pages as a mirror, and
`.github/workflows/cloudflare.yml` validates on push with an explicit manual
`workflow_dispatch` deploy fallback. The manual npm path further down remains
available as a fallback.

## One-time setup

The repository owner configures these once; nothing in the repository can do it.

Production Cloudflare Workers deployment has one canonical path: pushing `main`
locally with the pre-push hook installed runs `scripts/deploy-cloudflare.mjs` once
using local Wrangler auth. `.github/workflows/cloudflare.yml` validates `site/` and
`worker/` on push and never deploys there, so a push cannot deploy twice; its
`workflow_dispatch` job with `deploy=true` is the manual CI fallback (requires
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets).
`.github/workflows/pages.yml` publishes the same directory to GitHub Pages as a
mirror, and `.github/workflows/surveillance.yml` checks the live surfaces every six
hours and after every Cloudflare deploy.

1. **npm trusted publishers** (preferred, no stored secret). On npmjs.com open each
   package > Settings > Trusted Publisher > GitHub Actions and enter organization or
   user `Wearer-Lab`, repository `agent-relay`, environment `npm`, and the workflow
   filename:

   - Root `@wearer-haitch/agent-relay`: workflow filename `release.yml` (already
     configured; keep the existing 0.1.0-and-later package setup).
   - `@wearer-haitch/agent-relay-darwin-arm64`: workflow filename `release-v2.yml`.
   - `@wearer-haitch/agent-relay-darwin-x64`: workflow filename `release-v2.yml`.
   - `@wearer-haitch/agent-relay-linux-arm64`: workflow filename `release-v2.yml`.
   - `@wearer-haitch/agent-relay-linux-x64`: workflow filename `release-v2.yml`.
   - `@wearer-haitch/agent-relay-win32-x64`: workflow filename `release-v2.yml`.

   npm only exposes package settings, including the Trusted Publisher form, after a
   package exists on the registry. The five platform packages do not exist yet, so
   bootstrap them once before relying on OIDC/trusted publishing: either publish a
   first version locally (for example `npm publish packaging/npm/agent-relay-<platform>
   --access public --provenance=false --registry=https://registry.npmjs.org/` after
   staging the built binary and running `chmod +x`), or set the repository/environment
   secret `NPM_TOKEN` to an npm automation token with permission to publish under the
   `wearer-haitch` scope and run `release-v2.yml` once. Once each of the five packages
   exists, add its Trusted Publisher entry above (workflow `release-v2.yml`, environment
   `npm`) and remove `NPM_TOKEN` so later releases use short-lived OIDC credentials and
   provenance. The root package's trusted publisher was already configured earlier and
   needs no change.

2. **GitHub environment.** In the repository, Settings > Environments > New
   environment named `npm`. Optionally require a reviewer to approve every release,
   and restrict deployment to tags matching `v*`. Both release workflows use this
   environment for their npm publish jobs; the workflows also need `id-token: write`
   (already set) for trusted publishing and provenance. Note that a tag-restricted
   environment evaluates the workflow run's `github.ref`, so `workflow_dispatch`
   releases should be dispatched from the `main` branch with the tag input after the
   tag exists (or adjust the environment's protection rules for manual dispatches).

3. **The site.** The canonical site is **https://relay.next-notes.com**, served
   by Cloudflare Workers static assets (`wrangler.jsonc` holds the custom
   domain route). Run `npm run hooks:install` once locally to enable
   `.githooks/pre-push`, the single canonical deploy path: every `git push
   origin main` runs `npm run deploy:site` using your local Wrangler login
   (set `SKIP_CLOUDFLARE_DEPLOY=1` to bypass a single push). The **Cloudflare**
   workflow only validates on push and offers a manual `workflow_dispatch`
   deploy fallback with `deploy=true`, which requires `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID` repository secrets and checks that the domain answers.
   The **Pages** workflow publishes the same `site/` directory to GitHub Pages as
   a mirror (https://wearer-lab.github.io/agent-relay/), so the site is still
   reachable if Cloudflare is down. To move the site to another domain, run
   `node scripts/set-site-origin.mjs <origin>` and update the route in
   `wrangler.jsonc`.
4. **Optional fallback token.** If trusted publishing is not configured, add a
   repository (or `npm` environment) secret named `NPM_TOKEN` holding an npm
   automation token with publish permission on all six packages (root plus the five
   platform packages). Both release workflows use it only when the secret exists.
   Remove it once trusted publishing works for every package.
5. **Homebrew tap.** Keep the public `Wearer-Lab/homebrew-tap` repository present and
   configure ONE of these repository secrets for `release-v2.yml`:
   - `HOMEBREW_TAP_DEPLOY_KEY`: a write-enabled SSH deploy key on
     `Wearer-Lab/homebrew-tap` (preferred; no broad account token), or
   - `HOMEBREW_TAP_TOKEN`: a fine-grained token with contents write access to that
     tap repository.
   Without either secret the release still uploads the generated formula and
   `SHA256SUMS.txt` to the GitHub release, but cannot push to the tap.

The publish jobs need npm 11.5.1 or later for trusted publishing; both workflows
install it. Provenance (`--provenance`, also set by `publishConfig.provenance`)
requires the public repository and the GitHub-hosted runner the workflows use.

## Release steps

From an up-to-date `main` checkout:

```sh
npm version 2.1.1 --no-git-tag-version      # updates package.json, package-lock.json and npm-shrinkwrap.json
# bump Cargo.toml [workspace.package] version and Cargo.lock workspace crate versions to match
node scripts/gen-platform-packages.mjs      # regenerates packaging/npm/*/package.json from package.json
# edit CHANGELOG.md: move Unreleased entries under "## [2.1.1] - 2026-12-25"
npm test && npm run release:check             # automated suite, then lock/version/changelog/platform checks and packed-archive checks
git add -A
git commit -m "Release 2.1.1"
git push origin main                          # merge through a pull request if main is protected
git tag v2.1.1
git push origin v2.1.1
```

`npm version --no-git-tag-version` updates both lockfiles. `release:check` fails
if they differ or disagree with `package.json`, if `Cargo.toml` or the platform
manifests disagree with the root version, or if the root `optionalDependencies` are
missing their lockfile entries; if the lockfiles differ, copy `package-lock.json`
over `npm-shrinkwrap.json`. The platform lock entries are marked optional and point
at the registry tarball for the pinned version; the first install after publication
records their integrity in any consumer's own lockfile. The tag must point to a
commit that is reachable from `main`.

Pushing the tag starts both release workflows. `release-v2.yml` builds and publishes
the five platform npm packages; `release.yml`:

1. Checks the tag format, that it equals `v` plus the `package.json` version, and
   that its commit is on `main`.
2. Waits until every `optionalDependencies` platform package for that version is
   listed on npm (the platform workflow publishes them first; this step fails with
   a clear re-run instruction if they do not appear within 30 minutes), so npm ci
   and the release checks install the matching platform package.
3. Runs `npm ci`, `npm test`, and `npm run release:check` (archive inspection).
4. Packs one archive with `npm pack`.
5. Skips publication if that root version is already on npm (a registry error other
   than "not found" fails the job rather than guessing), otherwise runs
   `npm publish <archive> --access public --provenance`. Versions with a
   pre-release suffix (for example `0.5.0-rc.1`) publish under the `next`
   dist-tag and create a GitHub pre-release.
6. Waits for the registry to list the version, then creates the GitHub release
   with generated notes (grouped by `.github/release.yml`) and the `.tgz`
   attached, or uploads the archive to the existing release.

To release an existing tag by hand without a push, dispatch `release-v2.yml` for the
tag first so the platform packages and binary archives are built, then dispatch
`release.yml` for the same tag. If npm publication failed after a platform package
was published, re-run `release-v2.yml`: already published platform versions are
skipped and the missing ones are published. Re-running `release.yml` is also safe;
if npm succeeded but the release step failed, the re-run skips publishing and finishes
the release. A published name/version can never be reused; fix forward with a new
version.

CI (`.github/workflows/ci.yml`) runs on pull requests and `main` and should be
green before tagging; the release workflow does not wait for it.

## Homebrew formula

`packaging/homebrew/agent-relay.rb` is a multi-arch Homebrew formula for macOS
(`on_macos` with `on_arm` and `on_intel`) and Linux (`on_linux` with `on_intel`
and `on_arm`). It downloads the versioned GitHub Release archive for the host
and verifies its SHA-256 checksum. `scripts/update-homebrew-formula.mjs`
regenerates the formula from the release job's `SHA256SUMS.txt`.

`release-v2.yml` runs that generator after building all five platform archives,
verifies every archive has a checksum, attaches the generated formula to the GitHub
release, and pushes `Formula/agent-relay.rb` to `Wearer-Lab/homebrew-tap` using the
configured `HOMEBREW_TAP_DEPLOY_KEY` (write deploy key) or `HOMEBREW_TAP_TOKEN`
contents-write token. Without either secret the release job warns and skips only
the tap push; the attached formula and checksums are still published. The
checked-in formula carries placeholder checksums until a release build replaces
them; `brew install` becomes installable once the GitHub release assets exist.

## Verify the public installation

From a directory outside this source checkout:

```sh
npm view @wearer-haitch/agent-relay version dist.integrity
for pkg in darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-x64; do
  npm view "@wearer-haitch/agent-relay-$pkg@<version>" version dist.integrity
done
npm audit signatures    # in a project that installed it; checks registry signatures and provenance
npx --yes @wearer-haitch/agent-relay@<version> --version
npx --yes @wearer-haitch/agent-relay@<version> --help
# From a real project:
npx --yes @wearer-haitch/agent-relay@<version> launch codex
```

The root install should automatically pull the matching platform package (for example
`@wearer-haitch/agent-relay-linux-x64` on an x64 Linux host); the other platform
packages are skipped by npm's `os`/`cpu` filtering. You can inspect the root manifest
with `npm view @wearer-haitch/agent-relay@<version> optionalDependencies`. The package
page on npmjs.com shows the provenance statement linking the version to the workflow
run. Launch performs setup automatically. Global installation is optional:
`npm install --global @wearer-haitch/agent-relay`.

## Manual path (fallback)

Use this when the workflow cannot run. It publishes from your machine with your
own npm session, so it carries no provenance. Publish the platform packages first,
then the root package.

### Build and stage the platform binaries

Build each target (or download the matching binary from the GitHub release), copy it
into its platform package, and make sure the executable bit is set before packing:

```sh
cargo build --release -p relay-cli --target x86_64-unknown-linux-musl
install -m 755 target/x86_64-unknown-linux-musl/release/agent-relay \
  packaging/npm/agent-relay-linux-x64/bin/agent-relay
# Repeat for darwin-arm64, darwin-x64, linux-arm64 and win32-x64 (bin/agent-relay.exe).
node scripts/gen-platform-packages.mjs
```

`npm pack` preserves the file mode, so `chmod +x` / `install -m 755` is required
before publishing Unix binaries. Keep the staged binaries out of git.

### Prepare and validate

From this package directory:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run release:check
npm publish --dry-run --ignore-scripts
```

`release:check` checks that `package.json`, both lockfiles,
`Cargo.toml`, the five `packaging/npm/*/package.json` manifests, the root
`optionalDependencies` and `CHANGELOG.md` agree on the version, packs an archive in a
temporary directory, checks the published file list, and runs help/version from the
extracted package. It uses the checkout's installed dependencies; it does not
prove fresh dependency installation (CI's packed-install job does). Runtime
source, Markdown documentation, the changelog, license, and dependency
shrinkwrap are included. Local proof JSON, release history, tests, and scripts
are excluded. Machine-specific operational reports live under `docs/internal/`, which is never published (`docs/*.md` matches top-level files only).

Because `publishConfig.provenance` is on, a real publish from a laptop needs
`--provenance=false` (provenance can only be generated inside a supported CI
provider, which is why the manual publish command below passes it).

Check the name and authenticate separately:

```sh
npm view @wearer-haitch/agent-relay name version --registry=https://registry.npmjs.org/
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
```

The packages are scoped to the `wearer-haitch` npm organization. Your publishing
account must belong to that organization and have permission to publish these
packages.

A registry E404 means the name is currently unpublished, not reserved for you.
If it exists, verify your account has ownership before publishing. For a taken
name, choose an owned scope and update package.json, both lockfiles, and the
installation examples. Network or authentication failures do not establish
name availability.

### Check a clean npx installation before publishing

Release validation must run the same packed artifact users install (see
[validation](./validation.md)):

```sh
npm pack --pack-destination /tmp
npx --yes --package /tmp/wearer-haitch-agent-relay-<version>.tgz agent-relay --version
npx --yes --package /tmp/wearer-haitch-agent-relay-<version>.tgz agent-relay --help
```

To test the native launcher locally before the platform packages are on npm, pack
each platform package after staging its binary and pass all tarballs together with
`--package`, or install from the platform package directory:

```sh
(cd packaging/npm/agent-relay-linux-x64 && npm pack --pack-destination /tmp)
```

In a disposable project, try `setup` and then `launch codex` using the same
`--package` form. The runner must already be installed. Setup writes project
configuration and starts a broker. Use `--data-dir /tmp/relay-smoke-data` to
keep broker history separate from your normal installation.

### Publish the reviewed platform packages, then the root archive

Publish in this order (platform packages first):

```sh
version="$(node -p "require('./package.json').version")"
for pkg in agent-relay-darwin-arm64 agent-relay-darwin-x64 agent-relay-linux-arm64 agent-relay-linux-x64 agent-relay-win32-x64; do
  dir="packaging/npm/$pkg"
  npm pack "$dir" --pack-destination /tmp
  npm publish "/tmp/wearer-haitch-${pkg}-${version}.tgz" \
    --access public --provenance=false --registry=https://registry.npmjs.org/
done
npm pack --pack-destination /tmp
npm publish "/tmp/wearer-haitch-agent-relay-${version}.tgz" --access public --provenance=false --registry=https://registry.npmjs.org/
```

Publishing a packed archive sends the exact packed artifact. Archive publication
does not run this checkout's `prepublishOnly`; run `release:check` first.
Publishing the directory with `npm publish` runs `prepublishOnly` automatically.
Complete npm's account/2FA flow when prompted. Never put a token in this project.
Then create the GitHub release yourself (`gh release create v<version> /tmp/wearer-haitch-agent-relay-<version>.tgz --generate-notes --verify-tag`)
and update archive names in these examples for later versions.

Reference: https://docs.npmjs.com/trusted-publishers and https://docs.npmjs.com/cli/commands/npm-publish/
