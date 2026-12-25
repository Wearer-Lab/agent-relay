#!/usr/bin/env node
// Rust v2 storage/migration benchmark (the legacy Node schema-2 benchmark retired with lib/schema2.mjs).
//   node scripts/bench-schema2.mjs [--agents N] [--messages N] [--broadcasts N] [--acked 0..1] [--json]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const argv = process.argv.slice(2);
const flag = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? Number(argv[i + 1]) : fallback; };
const AGENTS = flag('agents', 1971), MESSAGES = flag('messages', 6824), BROADCASTS = flag('broadcasts', 160);
const ACKED = flag('acked', 0.02), AS_JSON = argv.includes('--json');
const iso = ms => new Date(ms).toISOString();

/** A v0.9 ledger shaped like the reported room: many identities, broadcasts and a large backlog. */
export function backlogState(project, {agents = AGENTS, live = 29, messages = MESSAGES, broadcasts = BROADCASTS, acked = ACKED} = {}) {
  const now = Date.now();
  const ids = Array.from({length: agents}, (_, i) => `codex-019a${String(i).padStart(4, '0')}-5b1c-7e42-9d3f-${String(i).padStart(12, '0')}`);
  const rows = ids.map((agentId, i) => ({agentId, runner: 'codex', registeredAt: iso(now - 864e5 * 30),
    updatedAt: iso(i < live ? now : now - 864e5 * 8), status: 'idle', frozen: false, resources: [], task: null,
    ...(i >= live && i % 3 === 0 ? {left: true} : {})}));
  const active = rows.filter(agent => !agent.left).map(agent => agent.agentId);
  const msgs = [];
  for (let c = 1; c <= messages; c++) {
    const from = ids[c % live];
    const broadcast = c % Math.max(1, Math.floor(messages / broadcasts)) === 0;
    const recipients = broadcast ? active.filter(id => id !== from) : [ids[(c + 1) % live]];
    const read = broadcast ? recipients.slice(0, Math.max(1, Math.round(recipients.length * acked))) : (c % 4 ? recipients : []);
    msgs.push({messageId: `m-${c}`, from, to: broadcast ? '*' : recipients[0],
      body: broadcast ? `Bulletin ${c}: re-read the coordination notes before touching shared files.`
        : `Status ${c}: finished step ${c % 17}; next is the validator. ${'x'.repeat(240)}`,
      createdAt: iso(now - (messages - c) * 6e4), cursor: c, recipients, ackedBy: read,
      acks: read.map(agentId => ({agentId, at: iso(now - (messages - c) * 6e4 + 1000)})),
      notified: recipients.slice(0, broadcast ? live : 1).map(agentId => ({agentId, adapter: 'mcp-watch', at: iso(now - (messages - c) * 6e4)}))});
  }
  return {version: 1, nextCursor: messages + 1, rooms: [{project, agents: rows, messages: msgs, claims: [], cursor: messages}]};
}

function findBinary() {
  const exe = process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay';
  const candidates = [process.env.AGENT_RELAY_BIN,
    path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'target', 'release', exe)].filter(Boolean);
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-bench-schema2-'));
  try {
    const project = path.join(root, 'project');
    await fs.mkdir(project, {recursive: true});
    const state = backlogState(await fs.realpath(project));
    const source = path.join(root, 'state.json');
    await fs.writeFile(source, JSON.stringify(state));
    const bytes = (await fs.stat(source)).size;
    const bin = findBinary();
    let report = {engine: 'legacy-state-fixture', agents: state.rooms[0].agents.length, messages: state.rooms[0].messages.length, stateBytes: bytes, migrated: false};
    if (bin) {
      const db = path.join(root, 'relay.db');
      const t0 = performance.now();
      const result = spawnSync(bin, ['--db', db, '--project', state.rooms[0].project, 'migrate', '--from', source], {encoding: 'utf8', timeout: 120000});
      if (result.status !== 0) throw new Error(result.stderr || `migrate exited ${result.status}`);
      report = {...report, engine: 'rust-sqlite-wal', migrated: true, migrateMs: +(performance.now() - t0).toFixed(1), report: JSON.parse(result.stdout), dbBytes: (await fs.stat(db)).size};
    }
    if (AS_JSON) console.log(JSON.stringify(report));
    else console.log(`${report.engine}: ${report.agents} identities, ${report.messages} messages, ${(report.stateBytes / 1048576).toFixed(1)} MiB${report.migrated ? `, migrated in ${report.migrateMs} ms` : ' (Rust binary not built)'}`);
  } finally {
    await fs.rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  }
}
