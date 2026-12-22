#!/usr/bin/env node
// Thin zero-dependency npm bin launcher for Agent Relay v2 native Rust binaries.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ext = process.platform === 'win32' ? '.exe' : '';
const localRelease = join(__dirname, '..', 'target', 'release', `agent-relay${ext}`);
const pkgName = `@wearer-haitch/agent-relay-${process.platform}-${process.arch}`;

let binPath = existsSync(localRelease) ? localRelease : null;
if (!binPath) {
  try {
    binPath = fileURLToPath(import.meta.resolve(`${pkgName}/bin/agent-relay${ext}`));
  } catch {
    console.error(`No prebuilt Agent Relay v2 binary found for ${process.platform}-${process.arch} (${pkgName}).`);
    console.error('Build locally with: cargo build --release -p relay-cli');
    process.exit(1);
  }
}

try {
  execFileSync(binPath, process.argv.slice(2), { stdio: 'inherit' });
} catch (err) {
  process.exit(typeof err?.status === 'number' ? err.status : 1);
}
