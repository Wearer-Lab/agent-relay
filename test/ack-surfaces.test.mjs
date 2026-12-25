// CLI, MCP and OpenCode-shim surfaces against the Rust daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createOpenCodeRelayShim} from '../lib/opencode-shim.mjs';
import {SKIP_NO_BIN, cliJson, legacyState, migrateLegacy, runCli, sleep, startDaemon, startMcp, tempDir, udsSubscribe} from './support/v2-client.mjs';

test('CLI pending prints the SQL breakdown without changing the ledger', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-surfaces-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  cliJson([...base, 'join', 'a', '--runner', 'codex']);
  cliJson([...base, 'join', 'b', '--runner', 'codex']);
  cliJson([...base, 'send', '--from', 'a', '--to', 'b', '--message-id', 'm1', 'hello']);
  const before = cliJson([...base, 'history', '--limit', '10']);
  const pending = cliJson([...base, 'pending']);
  assert.equal(pending.total, 1);
  assert.deepEqual(pending.by_state, [{key: 'live', count: 1}]);
  assert.deepEqual(pending.by_kind, [{key: 'direct', count: 1}]);
  const pending2 = cliJson([...base, 'pending']);
  assert.deepEqual(pending2, pending);
  assert.deepEqual(cliJson([...base, 'history', '--limit', '10']), before);
  // --json is accepted as an explicit no-op boolean on pending for old scripts.
  assert.equal(cliJson([...base, 'pending']).total, 1);
});

test('CLI migration from a legacy directory preserves rows and creates the SQLite database', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-surfaces-mig-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const legacyDir = path.join(root, 'legacy');
  await fs.mkdir(legacyDir);
  const state = legacyState(realProject, {
    agents: [{agentId: 'a', updatedAt: new Date().toISOString()}],
    messages: [{messageId: 'm1', from: 'a', to: '*', body: 'hello everybody', createdAt: new Date().toISOString(), recipients: ['b']}],
  });
  const stateFile = path.join(legacyDir, 'state.json');
  await fs.writeFile(stateFile, JSON.stringify(state));
  const db = path.join(root, 'relay.db');
  const result = cliJson(['--db', db, '--project', realProject, 'migrate', '--from', legacyDir]);
  assert.equal(result.rooms, 1);
  assert.equal(result.messages, 1);
  assert.equal((await fs.stat(db)).isFile(), true);
  const history = cliJson(['--db', db, '--project', realProject, 'history']);
  assert.equal(history[0].message_id, 'm1');
  // Invalid source fails with a nonzero exit and no SQLite changes to the room.
  const bad = path.join(root, 'not-a-ledger.json');
  await fs.writeFile(bad, 'nope');
  const failed = runCli(['--db', db, '--project', realProject, 'migrate', '--from', bad]);
  assert.notEqual(failed.status, 0);
  assert.equal(cliJson(['--db', db, '--project', realProject, 'history'])[0].message_id, 'm1');
});

test('MCP tools expose the coordination surface and forward operations to SQLite', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  const init = await mcp.request('initialize');
  assert.equal(init.serverInfo.name, 'agent-relay-v2');
  const tools = (await mcp.request('tools/list')).tools;
  const names = tools.map(tool => tool.name);
  for (const required of ['relay_pending', 'relay_retire', 'relay_leave', 'relay_compact', 'relay_send', 'relay_inbox', 'relay_ack', 'relay_claim', 'relay_tasks', 'relay_bulletin', 'relay_processes_list', 'relay_read_page']) {
    assert.ok(names.includes(required), required);
  }
  assert.equal((await mcp.callTool('relay_register', {agentId: 'a', runner: 'codex'})).ok, true);
  assert.equal((await mcp.callTool('relay_register', {agentId: 'b', runner: 'claude'})).ok, true);
  const sent = await mcp.callTool('relay_send', {from: 'a', to: 'b', body: 'hello', summary: 'preview', messageId: 'mcp-1'});
  assert.equal(sent.ok, true);
  assert.equal(sent.message.summary, 'preview');
  const pending = await mcp.callTool('relay_pending', {by: 'state'});
  assert.equal(pending.ok, true);
  assert.equal(pending.pending.total, 1);
  const inbox = await mcp.callTool('relay_inbox', {agentId: 'b'});
  assert.equal(inbox.messages.length, 1);
  const acked = await mcp.callTool('relay_ack', {agentId: 'b', through: sent.message.cursor, sessionNonce: 'nonce-1'});
  assert.equal(acked.acked, 1);
  const receipt = await mcp.callTool('relay_receipt', {cursor: sent.message.cursor});
  assert.equal(receipt.ok, true);
  assert.equal(receipt.receipt.recipients[0].bound, true);
  const leave = await mcp.callTool('relay_leave', {agentId: 'a'});
  assert.equal(leave.ok, true);
  assert.equal(leave.updated, true);
  const retired = await mcp.callTool('relay_retire', {agentId: 'a'});
  assert.equal(retired.ok, true);
  const compacted = await mcp.callTool('relay_compact', {retentionDays: 14});
  assert.equal(compacted.ok, true);
  assert.equal(typeof compacted.report.archived_messages, 'number');
  const task = await mcp.callTool('relay_tasks', {action: 'upsert', title: 'Ship', owner: 'b'});
  assert.equal(task.ok, true);
  const bullet = await mcp.callTool('relay_bulletin', {author: 'b', body: 'All green'});
  assert.equal(bullet.ok, true);
  const unknown = await mcp.callTool('relay_does_not_exist', {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown tool/i);
  // The daemon and the MCP server see the same rows.
  assert.equal((await d.rpc('outbox', {from: 'a'})).messages[0].message_id, 'mcp-1');
});

test('OpenCode shim speaks UDS RPC and subscription push, and falls back to CLI on an absent socket', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const toasts = [];
  const woken = [];
  const events = [];
  const shim = createOpenCodeRelayShim({
    bin: process.env.AGENT_RELAY_BIN || path.resolve('target/release/agent-relay'),
    socketPath: d.udsPath, project: d.project, agentId: 'opencode-1',
    onToast: message => toasts.push(message),
    onWake: event => woken.push(event),
  });
  const registered = await shim.register('worker');
  assert.equal(registered.ok, true);
  assert.equal(registered.result.agent_id, 'opencode-1');
  const sent = await shim.send('peer', 'hello from opencode');
  assert.equal(sent.ok, true);
  assert.equal(sent.result.message.body, 'hello from opencode');
  const claim = await shim.claim('src/app.ts', 'machine');
  assert.equal(claim.ok, true);
  assert.equal(claim.result.scope, 'machine');
  const asked = await shim.askHuman('Review PR', 'Please check', 'blocker');
  assert.equal(asked.ok, true);
  assert.equal(asked.result.urgency, 'blocker');

  const unsub = shim.subscribe();
  // Wait for the UDS subscribe handshake before sending the live event.
  await sleep(300);
  const daemonSend = await d.rpc('send', {from: 'peer', to: 'opencode-1', body: 'ping', messageId: 'sub-1'});
  assert.equal(daemonSend.message.body, 'ping');
  for (let i = 0; i < 80 && toasts.length === 0; i++) await sleep(25);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /Relay message from peer/);
  assert.equal(woken.length, 1);
  const context = shim.drainNextTurnContext();
  assert.equal(context.length, 1);
  assert.equal(context[0].cursor, daemonSend.message.cursor);
  assert.deepEqual(shim.drainNextTurnContext(), []);
  unsub();

  // CLI fallback when the UDS socket is missing: isolate the database/socket via env so the
  // test can never touch a developer's real store.
  const root = await tempDir(t, 'relay-shim-cli-');
  const db = path.join(root, 'relay.db');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const previous = {db: process.env.AGENT_RELAY_DB, sock: process.env.AGENT_RELAY_SOCK};
  process.env.AGENT_RELAY_DB = db;
  process.env.AGENT_RELAY_SOCK = path.join(root, 'missing.sock');
  t.after(() => {
    if (previous.db === undefined) delete process.env.AGENT_RELAY_DB; else process.env.AGENT_RELAY_DB = previous.db;
    if (previous.sock === undefined) delete process.env.AGENT_RELAY_SOCK; else process.env.AGENT_RELAY_SOCK = previous.sock;
  });
  const bin = process.env.AGENT_RELAY_BIN || path.resolve('target/release/agent-relay');
  const fallback = createOpenCodeRelayShim({bin, socketPath: path.join(root, 'missing.sock'), project, agentId: 'fallback-agent'});
  const fbReg = await fallback.register('worker');
  assert.equal(fbReg.agent_id, 'fallback-agent');
  assert.equal(fbReg.session_id, null);
  const fbSent = await fallback.send('other', 'via cli');
  assert.equal(fbSent.body, 'via cli');
  const fbClaim = await fallback.claim('build', 'project');
  assert.equal(fbClaim.resource, 'build');
  const fbAsk = await fallback.askHuman('Need input', 'Quick question', 'decision');
  assert.equal(fbAsk.title, 'Need input');
});
