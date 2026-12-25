// Delete the hidden files macOS writes next to real ones: `._name` AppleDouble
// files (on external and network drives) and `.DS_Store`. They break the site
// tests, end up in Cloudflare uploads, and the ones inside .git/objects/pack
// make every git command print "non-monotonic index" errors.
//
//   node scripts/clean-macos-files.mjs            # delete them under the repository
//   node scripts/clean-macos-files.mjs --dry-run  # list them, delete nothing
//   node scripts/clean-macos-files.mjs <dir>      # clean another directory
//
// Only untracked files are removed, never directories, and symbolic links are
// not followed. macOS writes them again when it touches the files, so rerun
// this before tests or a deploy from a drive that is not APFS.
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const root = path.resolve(args.find(arg => !arg.startsWith('--')) ?? fileURLToPath(new URL('../', import.meta.url)));

export const isMacJunk = name => name === '.DS_Store' || name.startsWith('._');

function trackedPaths(dir) {
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {encoding: 'utf8'});
  if (top.status !== 0) return new Set();
  const topLevel = top.stdout.trim();
  const listed = spawnSync('git', ['-C', topLevel, 'ls-files', '-z'], {encoding: 'utf8'});
  if (listed.status !== 0) return new Set();
  return new Set(listed.stdout.split('\0').filter(Boolean).map(file => path.resolve(topLevel, file)));
}

// Huge generated trees (Cargo target, npm deps) and .git objects would make
// the walk take minutes on an external drive. .git/objects/pack is cleaned
// directly below; macOS only writes AppleDouble there.
const SKIP_DIRS = new Set(['.git', 'target', 'node_modules']);

async function* walk(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, {withFileTypes: true});
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(full);
    } else if (entry.isFile() && isMacJunk(entry.name)) yield full;
  }
}

const tracked = trackedPaths(root);
const gitPack = spawnSync('git', ['-C', root, 'rev-parse', '--git-path', 'objects/pack'], {encoding: 'utf8'});
if (gitPack.status === 0) {
  const packDir = path.resolve(root, gitPack.stdout.trim());
  try {
    for (const name of await fs.readdir(packDir)) {
      if (!isMacJunk(name)) continue;
      if (dryRun) console.log(path.relative(root, path.join(packDir, name)));
      else await fs.rm(path.join(packDir, name), {force: true});
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
  }
}
let count = 0;
let skippedTracked = 0;
for await (const file of walk(root)) {
  if (tracked.has(path.resolve(file))) {
    skippedTracked += 1;
    continue;
  }
  if (dryRun) console.log(path.relative(root, file));
  else await fs.rm(file, {force: true});
  count++;
}
if (skippedTracked > 0) {
  console.log(`Skipped ${skippedTracked} tracked macOS-named file${skippedTracked === 1 ? '' : 's'} under ${root}`);
}
console.log(`${dryRun ? 'Would delete' : 'Deleted'} ${count} macOS hidden file${count === 1 ? '' : 's'} under ${root}`);
