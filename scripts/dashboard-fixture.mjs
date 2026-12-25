#!/usr/bin/env node
// Throwaway local dashboard fixture backed by the Rust daemon.
//   node scripts/dashboard-fixture.mjs [--port N] [--empty] [--keep]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const args = new Set(process.argv.slice(2).filter(a => a.startsWith('--')));
const portIndex = process.argv.indexOf('--port');
const port = portIndex > 0 ? Number(process.argv[portIndex + 1]) : 47820;
const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const exe = process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay';
const bin = process.env.AGENT_RELAY_BIN || path.join(rootDir, 'target', 'release', exe);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-dashboard-fixture-'));
const db = path.join(root, 'relay.db'), uds = path.join(root, 'relay.sock'), project = path.join(root, 'project');
await fs.mkdir(project, {recursive: true});
const host = `127.0.0.1:${port}`, base = `http://${host}`;
const child = spawn(bin, ['--db', db, '--uds', uds, '--project', project, 'daemon', '--http', host], {stdio: ['ignore', 'inherit', 'inherit']});
const stop = async () => {
  child.kill('SIGTERM');
  if (!args.has('--keep')) await fs.rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
const rpc = async (op, params = {}) => {
  const response = await fetch(`${base}/rpc`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({op, project, params})});
  return response.json();
};
let ready = false;
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${base}/health`)).ok) { ready = true; break; } } catch {}
  await new Promise(resolve => setTimeout(resolve, 100));
}
if (!ready) { console.error('Daemon did not become healthy.'); await stop(); }
if (!args.has('--empty')) {
  await rpc('register', {agentId: 'atlas-7', role: 'captain', runner: 'claude'});
  await rpc('register', {agentId: 'nimbus-2', role: 'worker', parentAgentId: 'atlas-7', runner: 'codex'});
  await rpc('send', {from: 'atlas-7', to: 'nimbus-2', body: 'Tower is open; wire the flight plan view.', messageId: 'm1', summary: 'Tower open'});
}
console.log(`Agent Relay dashboard fixture: ${base}/ (PWA: ${base}/pwa)`);
console.log(`Data: ${root}${args.has('--keep') ? ' (kept)' : ''}`);
process.on('exit', () => { if (child.exitCode === null) child.kill('SIGTERM'); });
