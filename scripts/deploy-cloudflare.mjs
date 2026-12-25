#!/usr/bin/env node
// Deploys site/ + worker/index.mjs to Cloudflare Workers using local Wrangler auth.
//
// Canonical production path: local `git push origin main` invokes this once via
// .githooks/pre-push (enable with `npm run hooks:install`). The GitHub Actions
// Cloudflare workflow validates on push and does not deploy, so a push cannot
// trigger two deploys. Wrangler is retained for now; `cf` 1.0 migration is
// deferred (no cf config files).
//
// Manual runs are for explicit recovery or verification (avoid running a real
// deploy and then pushing the same commit):
//   node scripts/deploy-cloudflare.mjs --dry-run
//   npm run deploy:site
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');

if (process.env.SKIP_CLOUDFLARE_DEPLOY === '1' || process.env.SKIP_CLOUDFLARE_DEPLOY === 'true') {
  console.log('[cloudflare] SKIP_CLOUDFLARE_DEPLOY is set; skipping deploy.');
  process.exit(0);
}

// Never remove a path git tracks, even if someone force-added a ._* file.
const trackedFiles = (() => {
  const listed = spawnSync('git', ['ls-files', '-z', '--', 'site', 'worker'], {cwd: root, encoding: 'utf8'});
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return new Set();
  return new Set(listed.stdout.split('\0').filter(Boolean).map(file => path.resolve(root, file)));
})();

async function cleanAppleDouble(dir) {
  let removed = 0;
  let skippedTracked = 0;
  async function walk(current) {
    let entries;
    try {
      entries = await fs.readdir(current, {withFileTypes: true});
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.startsWith('._')) {
        if (trackedFiles.has(path.resolve(full))) {
          skippedTracked += 1;
          continue;
        }
        await fs.rm(full, {force: true});
        removed += 1;
      }
    }
  }
  await walk(dir);
  return {removed, skippedTracked};
}

function run(cmd, cmdArgs, label) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: root,
    stdio: 'inherit',
    env: {...process.env, COPYFILE_DISABLE: '1'},
  });
  if (res.error) {
    console.error(`[cloudflare] ${label} failed to start: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[cloudflare] ${label} failed with exit code ${res.status}`);
    process.exit(res.status ?? 1);
  }
}

let cleaned = 0;
let skippedTracked = 0;
for (const area of ['site', 'worker']) {
  const result = await cleanAppleDouble(path.join(root, area));
  cleaned += result.removed;
  skippedTracked += result.skippedTracked;
  if (result.removed > 0) {
    console.log(`[cloudflare] Cleaned ${result.removed} macOS AppleDouble (._*) file(s) from ${area}/.`);
  }
}
if (skippedTracked > 0) {
  console.log(`[cloudflare] Skipped ${skippedTracked} tracked macOS-named file(s) in deployed areas.`);
}

console.log('[cloudflare] Validating worker syntax and site tests...');
for (const file of ['worker/index.mjs', 'worker/team-worker.mjs', 'worker/room-do.mjs']) {
  run(process.execPath, ['--check', file], `syntax check (${file})`);
}
run(process.execPath, ['--test', 'test/site.test.mjs'], 'site test suite');

const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const wranglerArgs = ['--yes', 'wrangler@4', 'deploy', ...(dryRun ? ['--dry-run'] : [])];
console.log(`[cloudflare] Running ${npxCmd} ${wranglerArgs.join(' ')}...`);
run(npxCmd, wranglerArgs, 'wrangler deploy');

console.log(dryRun
  ? '[cloudflare] Dry-run deploy succeeded.'
  : '[cloudflare] Site deployed to Cloudflare Workers.');
