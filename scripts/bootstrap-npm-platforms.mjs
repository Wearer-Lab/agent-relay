#!/usr/bin/env node
// One-time bootstrap for new platform npm packages that do not exist on the registry yet.
//
// npm trusted publishing (OIDC) cannot publish a package name that has never been
// published, because a Trusted Publisher can only be configured on an existing
// package. Run this once from a maintainer account that owns the npm scope (after
// `npm login`), then CI uses OIDC trusted publishing on subsequent releases.
//
// Usage:
//   node scripts/bootstrap-npm-platforms.mjs --run-id <release-v2-run-id> [options]
//   node scripts/bootstrap-npm-platforms.mjs --artifacts-dir <dir> [options]
//
// Options:
//   --version <x.y.z>        Package version (defaults to root package.json version)
//   --run-id <id>            Download npm-package-* artifacts from this GitHub Actions run
//   --artifacts-dir <dir>    Use already-downloaded npm-package-* directories in <dir>
//   --trust-only             Skip publishing and only (re)register Trusted Publishers
//   --skip-trust             Publish only; do not run `npm trust github`
//   --workflow <file>        Workflow filename for Trusted Publisher (default: release-v2.yml)
//   --env <name>             GitHub environment for Trusted Publisher (default: npm)
//   --otp <code>             One-time password for non-interactive npm publish / npm trust
//   --dry-run                Print planned actions without packing, publishing, or trusting
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);

function optionValue(flag) {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith('--')) {
    console.error(`${flag} requires a value`);
    process.exit(2);
  }
  return value;
}

const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = optionValue('--version') || rootPkg.version;
const runId = optionValue('--run-id');
const artifactsDir = optionValue('--artifacts-dir');
const workflow = optionValue('--workflow') || 'release-v2.yml';
const environment = optionValue('--env') || 'npm';
const otp = optionValue('--otp') || process.env.NPM_OTP || '';
const trustOnly = args.includes('--trust-only');
const skipTrust = args.includes('--skip-trust');
const dryRun = args.includes('--dry-run');
const registry = 'https://registry.npmjs.org';

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Invalid version: ${version}`);
  process.exit(2);
}
if (runId && artifactsDir) {
  console.error('Pass either --run-id or --artifacts-dir, not both.');
  process.exit(2);
}

const npmTag = version.includes('-') ? 'next' : 'latest';
const optionalDeps = rootPkg.optionalDependencies || {};
const entries = Object.keys(optionalDeps).map(name => {
  const shortName = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
  return {name, shortName};
});

if (entries.length === 0) {
  console.error('Root package.json has no optionalDependencies platform packages.');
  process.exit(1);
}

function run(cmd, cmdArgs, {inherit = true} = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: root,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: process.env,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

const repoSlug = run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {inherit: false});
const ghRepo = repoSlug.ok ? repoSlug.stdout.trim() : 'Wearer-Lab/agent-relay';

let downloadedDir = null;
if (runId && !dryRun) {
  downloadedDir = fs.mkdtempSync(path.join(os.tmpdir(), `relay-npm-bootstrap-${runId}-`));
  console.log(`Downloading npm-package-* artifacts from run ${runId} (${ghRepo})...`);
  const dl = run('gh', ['run', 'download', String(runId), '--repo', ghRepo, '--pattern', 'npm-package-*', '--dir', downloadedDir]);
  if (!dl.ok) {
    console.error(`Could not download artifacts from run ${runId} with gh. Pass --artifacts-dir or stage binaries manually.`);
    process.exit(1);
  }
}

function findPackageDir(entry) {
  if (downloadedDir) {
    return path.join(downloadedDir, `npm-package-${entry.shortName.replace(/^agent-relay-/, '')}`);
  }
  if (artifactsDir) {
    const base = path.resolve(artifactsDir);
    const candidates = [path.join(base, `npm-package-${entry.shortName.replace(/^agent-relay-/, '')}`), path.join(base, entry.shortName)];
    for (const candidate of candidates) {
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    }
    console.error(`Could not find staged package directory for ${entry.name} under ${base}`);
    process.exit(1);
  }
  return path.join(root, 'packaging', 'npm', entry.shortName);
}

function assertCleanAuth() {
  if (dryRun) return;
  const whoami = run('npm', ['whoami', `--registry=${registry}`], {inherit: false});
  if (!whoami.ok) {
    console.error(`Not logged in to ${registry}. Run \`npm login --registry=${registry}\` (or pass NODE_AUTH_TOKEN) first.`);
    process.exit(1);
  }
  console.log(`Authenticated to npm as: ${whoami.stdout.trim()}`);
}

let packDir = null;
const failures = [];

assertCleanAuth();

for (const entry of entries) {
  const pkgDir = findPackageDir(entry);
  const manifestPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    failures.push(`${entry.name}: missing ${manifestPath}`);
    continue;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.name !== entry.name || manifest.version !== version) {
    failures.push(`${entry.name}: manifest has ${manifest.name}@${manifest.version}, expected ${entry.name}@${version}`);
    continue;
  }

  const binRel = (manifest.files || []).find(f => /^bin\/agent-relay(?:\.exe)?$/.test(f));
  const binPath = binRel ? path.join(pkgDir, binRel) : null;
  if (!binPath || !fs.existsSync(binPath)) {
    failures.push(`${entry.name}: binary ${binRel || 'bin/agent-relay'} is not staged in ${pkgDir}`);
    continue;
  }
  fs.chmodSync(binPath, 0o755);

  console.log(`\n=== ${entry.name}@${version} ===`);
  const view = run('npm', ['view', `${entry.name}@${version}`, 'version', `--registry=${registry}`], {inherit: false});
  const alreadyPublished = view.ok;

  if (!trustOnly && !alreadyPublished) {
    if (dryRun) {
      console.log(`[dry-run] Would pack ${pkgDir} and publish to npm with tag ${npmTag} (--provenance=false).`);
    } else {
      if (!packDir) packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-npm-pack-'));
      const pack = run('npm', ['pack', pkgDir, '--ignore-scripts', '--pack-destination', packDir], {inherit: false});
      if (!pack.ok) {
        failures.push(`${entry.name}: npm pack failed: ${pack.stderr.trim()}`);
        continue;
      }
      const filename = pack.stdout.trim().split(/\r?\n/).pop().trim();
      const tgz = path.join(packDir, filename);

      if (process.platform !== 'win32') {
        const listing = run('tar', ['-tvf', tgz], {inherit: false});
        const binLine = listing.stdout.split(/\r?\n/).find(l => l.includes(binRel)) || '';
        if (!/^-rwx/.test(binLine.trim())) {
          failures.push(`${entry.name}: packed binary is not executable (mode 0755 required): ${binLine}`);
          continue;
        }
      }

      const publishArgs = ['publish', tgz, '--access', 'public', '--tag', npmTag, '--provenance=false', `--registry=${registry}`];
      if (otp) publishArgs.push(`--otp=${otp}`);
      console.log(`Publishing ${filename} to npm (tag ${npmTag})...`);
      const pub = run('npm', publishArgs);
      if (!pub.ok) {
        failures.push(`${entry.name}: npm publish failed (if 2FA prompted for EOTP, re-run with --otp <code>; already-published versions are skipped).`);
        continue;
      }
    }
  } else {
    console.log(alreadyPublished || trustOnly
      ? `${entry.name}@${version} is already on npm (or --trust-only); skipping publish.`
      : '');
  }

  if (!skipTrust) {
    const trustArgs = [
      'trust', 'github', entry.name,
      '--file', workflow,
      '--repo', ghRepo,
      '--env', environment,
      '--allow-publish',
      '--yes',
      `--registry=${registry}`,
    ];
    if (otp) trustArgs.push(`--otp=${otp}`);
    if (dryRun) {
      console.log(`[dry-run] Would run npm ${trustArgs.join(' ')}`);
    } else {
      console.log(`Registering Trusted Publisher (${workflow}, env ${environment}, allow npm publish) for ${entry.name}...`);
      const trust = run('npm', trustArgs);
      if (!trust.ok) {
        console.warn(`npm trust returned a non-zero exit for ${entry.name}; checking existing trusted publishers with npm trust list...`);
        run('npm', ['trust', 'list', entry.name, `--registry=${registry}`]);
        failures.push(`${entry.name}: verify Trusted Publisher via \`npm trust list ${entry.name}\` (must list ${workflow}, environment ${environment}, npm publish allowed). If missing, add it on npmjs.com > Package > Settings > Trusted Publisher and tick "Allow npm publish".`);
      }
    }
  }
}

console.log('');
if (failures.length) {
  console.error('Completed with issues that need attention:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log('Bootstrap finished. Verify and resume the release with:');
for (const entry of entries) {
  console.log(`  npm view ${entry.name}@${version} version`);
}
console.log(`  gh run rerun --repo ${ghRepo} <release-v2-run-id> --failed`);
console.log(`  gh workflow run release.yml --repo ${ghRepo} --ref v${version} -f tag=v${version}   # or: gh run rerun <release-run-id> --failed`);
