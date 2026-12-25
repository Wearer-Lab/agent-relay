#!/usr/bin/env node
// Isolated CLI smoke test against the Rust binary (source checkout only).
// Uses temporary projects/data directories and ephemeral loopback ports.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';

const exec = promisify(execFile);
const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const exe = process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay';
const bin = process.env.AGENT_RELAY_BIN || path.join(rootDir, 'target', 'release', exe);

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-smoke-'));
const dataDir = path.join(root, 'data'), project = path.join(root, 'one'), other = path.join(root, 'two');
try {
  assert.ok((await fs.stat(bin).catch(() => null)), `Rust binary not found at ${bin}; set AGENT_RELAY_BIN or run cargo build --release -p relay-cli`);
  await Promise.all([dataDir, project, other].map(p => fs.mkdir(p, {recursive: true})));
  const db = path.join(dataDir, 'relay.db');
  const run = async (args, room = project) => JSON.parse((await exec(bin, ['--db', db, '--project', room, ...args], {timeout: 20000})).stdout);
  await run(['register', 'a', '--runner', 'codex']);
  await run(['register', 'b', '--runner', 'codex']);
  await run(['register', 'c', '--runner', 'codex'], other);
  const packet = path.join(root, 'packet.txt');
  await fs.writeFile(packet, 'durable smoke packet');
  await run(['send', '--from', 'a', '--to', 'b', '--message-id', 'smoke', '--summary', 'packet ready', '--attach', packet, 'body']);
  assert.equal((await run(['inbox', 'b'])).length, 1);
  await run(['ack', 'b', '--through', '1']);
  assert.equal((await run(['inbox', 'b'])).length, 0);
  const claims = await run(['claim', '--agent', 'a', '--scope', 'machine', 'native']);
  assert.equal(claims.scope, 'machine');
  const status = await run(['version', '--detail']);
  assert.equal(status.storage, 'sqlite-wal');
  console.log('Isolated two-room Rust CLI smoke passed.');
} finally {
  await fs.rm(root, {recursive: true, force: true, maxRetries: 15, retryDelay: 200});
}
