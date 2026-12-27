import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort, socketPath, stopProcess, trackProcess } from './support/v2-client.mjs';

const DEFAULT_BIN = path.resolve('target/release', process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay');
const BIN = process.env.AGENT_RELAY_BIN || DEFAULT_BIN;
const SKIP_NO_BIN = !process.env.AGENT_RELAY_BIN && !fs.existsSync(BIN) ? 'Rust v2 binary not built (set AGENT_RELAY_BIN or run cargo build --release)' : false;

function createMcpClient(proc) {
  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  const notifications = [];
  const notifWaiters = [];

  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      } else if (msg.method) {
        notifications.push(msg);
        while (notifWaiters.length) notifWaiters.shift()(msg);
      }
    }
  });

  return {
    notifications,
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    async callTool(name, args = {}) {
      const resp = await this.request('tools/call', { name, arguments: args });
      return JSON.parse(resp.result.content[0].text);
    },
    waitForNotification(timeoutMs = 3000) {
      if (notifications.length > 0) return Promise.resolve(notifications[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP notification')), timeoutMs);
        notifWaiters.push((m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
    },
  };
}

function udsRpc(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath(sockPath));
    let buf = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(buf.trim())); } catch (error) { reject(error); }
      s.destroy();
    };
    s.setEncoding('utf8');
    s.on('connect', () => { s.write(`${JSON.stringify(payload)}\n`); });
    s.on('data', (c) => { buf += c; if (buf.includes('\n')) finish(); });
    s.on('end', finish);
    s.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
  });
}

test('v2 MCP stdio server: initialize, tools/list, coordination tools, pagination, and unknown tool handling', { skip: SKIP_NO_BIN }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-mcp-'));
  const dbPath = path.join(tmp, 'relay.db');
  const project = path.join(tmp, 'proj');
  fs.mkdirSync(project);

  const proc = spawn(BIN, ['--db', dbPath, '--project', project, 'mcp'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  t.after(async () => {
    await stopProcess(proc);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const mcp = createMcpClient(proc);

  // Handshake & tool definitions
  const init = await mcp.request('initialize');
  assert.equal(init.result.serverInfo.name, 'agent-relay-v2');

  const list = await mcp.request('tools/list');
  const names = list.result.tools.map((tool) => tool.name);
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} needs an input schema`);
    for (const name of tool.inputSchema.required) assert.ok(tool.inputSchema.properties[name], `${tool.name} requires ${name}`);
  }
  assert.deepEqual(list.result.tools.find((tool) => tool.name === 'relay_send').inputSchema.required, ['from', 'to', 'body']);
  assert.ok(names.length >= 44, `Expected >= 44 MCP tools (all v0.9 + v2), got ${names.length}`);
  for (const required of [
    'relay_register', 'relay_agents', 'relay_send', 'relay_inbox', 'relay_ack',
    'relay_status', 'relay_leave', 'relay_retire', 'relay_prune', 'relay_fetch',
    'relay_outbox', 'relay_receipt', 'relay_history', 'relay_bulletin_get',
    'relay_bulletin_ack', 'relay_claim', 'relay_claim_narrow', 'relay_release',
    'relay_handoff_request', 'relay_handoff_respond', 'relay_handoffs',
    'relay_tasks', 'relay_roadmap', 'relay_processes_list', 'relay_group_agents',
    'relay_compact', 'relay_ownership', 'relay_branch', 'relay_pending',
    'relay_read_page', 'relay_attach_codex', 'relay_ask_human', 'relay_notify_human',
    'relay_spawn_sandbox', 'relay_snapshot_sandbox', 'relay_resume_sandbox', 'relay_kill_sandbox',
  ]) {
    assert.ok(names.includes(required), `Missing required MCP tool: ${required}`);
  }

  // End-to-end tool calls
  const regA = await mcp.callTool('relay_register', { agentId: 'mcp-cap', role: 'captain', runner: 'claude' });
  assert.equal(regA.ok, true);
  const regB = await mcp.callTool('relay_register', { agentId: 'mcp-w1', role: 'worker', parentAgentId: 'mcp-cap' });
  assert.equal(regB.ok, true);

  const agents = await mcp.callTool('relay_agents');
  assert.equal(agents.agents.length, 2);

  const sent = await mcp.callTool('relay_send', { from: 'mcp-cap', to: 'mcp-w1', body: 'Run tests' });
  assert.equal(sent.ok, true);
  const cursor = sent.message.cursor;

  const inbox = await mcp.callTool('relay_inbox', { agentId: 'mcp-w1' });
  assert.equal(inbox.messages.length, 1);

  const pending1 = await mcp.callTool('relay_pending');
  assert.equal(pending1.pending.total, 1);

  const ack = await mcp.callTool('relay_ack', { agentId: 'mcp-w1', through: cursor, sessionNonce: 'mcp-n1' });
  assert.equal(ack.acked, 1);

  const pending2 = await mcp.callTool('relay_pending');
  assert.equal(pending2.pending.total, 0);

  // Claims, narrow, handoff, release
  assert.equal((await mcp.callTool('relay_claim', { agentId: 'mcp-cap', resource: 'crates' })).ok, true);
  assert.equal((await mcp.callTool('relay_claim_narrow', { agentId: 'mcp-cap', parent: 'crates', child: 'crates/relay-mcp' })).ok, true);
  const ho = await mcp.callTool('relay_handoff_request', { from: 'mcp-cap', to: 'mcp-w1', resources: ['crates/relay-mcp'], reason: 'pass' });
  assert.equal(ho.ok, true);
  const hoResp = await mcp.callTool('relay_handoff_respond', { id: ho.handoff.id, responder: 'mcp-w1', accept: true });
  assert.equal(hoResp.handoff.state, 'accepted');
  assert.equal((await mcp.callTool('relay_release', { agentId: 'mcp-w1', resource: 'crates/relay-mcp' })).released, true);

  // Tasks & bulletin
  const task = await mcp.callTool('relay_tasks', { action: 'upsert', title: 'Ship v2', owner: 'mcp-w1' });
  assert.equal(task.ok, true);
  const completed = await mcp.callTool('relay_tasks', { action: 'complete', id: task.id });
  assert.equal(completed.completed, true);

  const bul = await mcp.callTool('relay_bulletin', { author: 'mcp-cap', body: 'All green' });
  assert.equal(bul.ok, true);

  // 64 KiB pagination + relay_read_page
  const bigBody = 'Z'.repeat(20_000);
  for (let i = 0; i < 4; i++) {
    await mcp.callTool('relay_send', { from: 'mcp-cap', to: 'mcp-w1', body: `${bigBody}-${i}` });
  }
  const paged = await mcp.callTool('relay_history', { limit: 20 });
  assert.equal(paged.paginated, true);
  assert.ok(paged.totalPages >= 2);
  const page2 = await mcp.callTool('relay_read_page', { pageId: paged.pageId, page: 2 });
  assert.equal(page2.ok, true);
  assert.ok(page2.text.length > 0);

  // Unknown tool returns structured error
  const unknown = await mcp.callTool('relay_does_not_exist');
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown tool/i);
});

test('v2 MCP --channel mode pushes notifications/claude/channel over UDS without auto-acking', { skip: SKIP_NO_BIN }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-mcp-chan-'));
  const dbPath = path.join(tmp, 'relay.db');
  const udsPath = socketPath(path.join(tmp, 'relay.sock'));
  const project = path.join(tmp, 'proj');
  fs.mkdirSync(project);
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const baseUrl = `http://${host}`;

  const daemon = trackProcess(spawn(BIN, ['--db', dbPath, '--uds', udsPath, 'daemon', '--http', host], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  let mcpProc;
  t.after(async () => {
    if (mcpProc) await stopProcess(mcpProc);
    await stopProcess(daemon);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // Wait for daemon health
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2500) })).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  await udsRpc(udsPath, { op: 'register', project, params: { agentId: 'sender', role: 'captain' } });
  await udsRpc(udsPath, { op: 'register', project, params: { agentId: 'claude-chan', role: 'worker' } });

  mcpProc = trackProcess(spawn(BIN, ['--db', dbPath, '--uds', udsPath, '--project', project, 'mcp', '--channel', '--agent', 'claude-chan'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  }));
  const mcp = createMcpClient(mcpProc);
  const init = await mcp.request('initialize');
  assert.deepEqual(init.result.capabilities.experimental['claude/channel'], {});

  // Give UDS subscriber a moment to connect
  await new Promise((r) => setTimeout(r, 120));

  const sent = await udsRpc(udsPath, {
    op: 'send',
    project,
    params: { from: 'sender', to: 'claude-chan', body: 'Wake up over channel' },
  });
  assert.equal(sent.ok, true);

  const notif = await mcp.waitForNotification(4000);
  assert.equal(notif.method, 'notifications/claude/channel');
  assert.equal(notif.params.adapter, 'claude-channel');
  assert.equal(notif.params.acked, false);

  // Verify message is still pending (never auto-acked)
  const pending = await udsRpc(udsPath, { op: 'pending', project, params: {} });
  assert.equal(pending.result.total, 1);
});
