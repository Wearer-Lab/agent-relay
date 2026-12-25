#!/usr/bin/env node
// Thin zero-dependency npm bin launcher for Agent Relay v2 native Rust binaries.
// Resolution order: AGENT_RELAY_BIN, a source-checkout release build, then the
// platform-specific optional dependency package.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ext = process.platform === 'win32' ? '.exe' : '';
const explicit = process.env.AGENT_RELAY_BIN;
const localRelease = join(here, '..', 'target', 'release', `agent-relay${ext}`);
const pkgName = `@wearer-haitch/agent-relay-${process.platform}-${process.arch}`;

let binPath = null;
if (explicit) {
  if (existsSync(explicit)) {
    binPath = explicit;
  } else {
    console.error(`AGENT_RELAY_BIN points at '${explicit}', which does not exist.`);
    console.error('Build locally with: cargo build --release -p relay-cli');
    process.exit(1);
  }
} else if (existsSync(localRelease)) {
  binPath = localRelease;
} else {
  try {
    binPath = fileURLToPath(import.meta.resolve(`${pkgName}/bin/agent-relay${ext}`));
  } catch {
    console.error(`No prebuilt Agent Relay v2 binary found for ${process.platform}-${process.arch} (${pkgName}).`);
    console.error('Build locally with: cargo build --release -p relay-cli');
    console.error('Or set AGENT_RELAY_BIN to an existing agent-relay binary.');
    process.exit(1);
  }
}

try {
  execFileSync(binPath, process.argv.slice(2), { stdio: 'inherit' });
} catch (error) {
  if (error?.code === 'ENOENT') {
    console.error(`Agent Relay binary could not be executed: ${binPath}`);
    process.exit(127);
  }
  if (typeof error?.status === 'number') process.exit(error.status);
  if (error?.signal) process.kill(process.pid, error.signal);
  process.exit(1);
}
