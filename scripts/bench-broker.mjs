#!/usr/bin/env node
// Rust v2 storage/coordination benchmark driver.
// The legacy Node broker benchmark retired with lib/broker.mjs and lib/ledger.mjs;
// this keeps the fixture export and delegates measurement to the Rust relay-bench crate.
//   node scripts/bench-broker.mjs [--agents N] [--seed-messages N] [--ops N] [--json]
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const argv = process.argv.slice(2);

/** Generate a realistic v0.9-shaped fixture for tests or offline inspection. */
export function largeState(project, {agents = 1400, live = 25, messages = 9000, broadcasts = 200} = {}) {
  const now = Date.now(), iso = ms => new Date(ms).toISOString();
  const ids = Array.from({length: agents}, (_, i) => `codex-019a${String(i).padStart(4, '0')}-5b1c-7e42-9d3f-${String(i).padStart(12, '0')}`);
  const rows = ids.map((agentId, i) => ({agentId, runner: 'codex', registeredAt: iso(now - 864e5 * 3), updatedAt: iso(i < live ? now : now - 864e5 * 2),
    status: i < live ? 'working' : 'idle', frozen: false, resources: [], task: i < live ? `Task ${i}` : null,
    ...(i >= live && i % 3 === 0 ? {left: true} : {})}));
  const active = rows.filter(a => !a.left).map(a => a.agentId);
  const msgs = [];
  for (let c = 1; c <= messages; c++) {
    const from = ids[c % live], broadcast = c % Math.floor(messages / broadcasts) === 0;
    const recipients = broadcast ? active.filter(id => id !== from) : [ids[(c + 1) % live]];
    const acked = broadcast ? recipients.slice(0, live) : c % 4 ? recipients : [];
    msgs.push({messageId: `m-${c}`, from, to: broadcast ? '*' : recipients[0],
      body: broadcast ? `Bulletin ${c}: please re-read the coordination notes before touching shared files.`
        : `Status ${c}: finished step ${c % 17} of the migration; next is the validator. ${'x'.repeat(240)}`,
      createdAt: iso(now - (messages - c) * 6e4), cursor: c, recipients, ackedBy: acked,
      acks: acked.map(agentId => ({agentId, at: iso(now - (messages - c) * 6e4 + 1000)})),
      notified: recipients.slice(0, broadcast ? live : 1).map(agentId => ({agentId, adapter: 'mcp-watch', at: iso(now - (messages - c) * 6e4)}))});
  }
  return {version: 1, nextCursor: messages + 1, rooms: [{project, agents: rows, messages: msgs, claims: [], cursor: messages}]};
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const exe = process.platform === 'win32' ? 'relay-bench.exe' : 'relay-bench';
  const prebuilt = path.join(root, 'target', 'release', exe);
  const args = argv.filter(arg => arg !== '--json');
  const result = existsSync(prebuilt)
    ? spawnSync(prebuilt, args, {stdio: 'inherit'})
    : spawnSync('cargo', ['run', '--release', '-p', 'relay-bench', '--', ...args], {cwd: root, stdio: 'inherit'});
  if (result.error) {
    console.error('relay-bench is unavailable; build it with: cargo build --release -p relay-bench');
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
