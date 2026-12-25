#!/usr/bin/env node
// Deploys site/ + worker/index.mjs to Cloudflare Workers using local Wrangler auth.
// Invoked automatically by .githooks/pre-push on pushes to main, or manually via:
//   npm run deploy:site
//   node scripts/deploy-cloudflare.mjs [--dry-run]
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

async function cleanAppleDouble(dir) {
  let removed = 0;
  async function walk(current) {
    let entries;
    try {
      entries = await fs.readdir(current, {withFileTypes: true});
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.name.startsWith('._')) {
        await fs.rm(full, {force: true});
        removed += 1;
      } else if (entry.isDirectory()) {
        await walk(full);
      }
    }
  }
  await walk(dir);
  return removed;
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

const cleaned = await cleanAppleDouble(path.join(root, 'site'));
if (cleaned > 0) {
  console.log(`[cloudflare] Cleaned ${cleaned} macOS AppleDouble (._*) file(s) from site/.`);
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
