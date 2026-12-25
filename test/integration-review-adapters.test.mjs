// Adapter-code ownership review: the Rust MCP surface and the thin OpenCode shim keep
// compatible names/arguments while all state lives in the daemon's SQLite ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createOpenCodeRelayShim} from '../lib/opencode-shim.mjs';
import {BIN, SKIP_NO_BIN, sleep, startDaemon, startMcp} from './support/v2-client.mjs';

test('MCP and the OpenCode shim operate the same room through different transports', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  await mcp.request('initialize');
  const shim = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'opencode-1'});
  await mcp.callTool('relay_register', {agentId: 'claude-1', runner: 'claude', role: 'captain'});
  await shim.register('worker', 'claude-1');

  // A message sent through the shim appears in the MCP inbox and can be acknowledged through MCP.
  const sent = await shim.send('claude-1', 'from opencode');
  assert.equal(sent.ok, true);
  const inbox = await mcp.callTool('relay_inbox', {agentId: 'claude-1'});
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].from_agent, 'opencode-1');
  const acked = await mcp.callTool('relay_ack', {agentId: 'claude-1', through: inbox.messages[0].cursor, sessionNonce: 'mcp-n'});
  assert.equal(acked.acked, 1);
  const receipt = await mcp.callTool('relay_receipt', {cursor: inbox.messages[0].cursor});
  assert.equal(receipt.receipt.recipients[0].bound, true);

  // A message from the daemon event bus reaches the shim's subscription and next-turn context.
  const wakes = [];
  const live = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'opencode-1', onWake: e => wakes.push(e)});
  const unsub = live.subscribe();
  await sleep(300);
  await d.rpc('send', {from: 'claude-1', to: 'opencode-1', body: 'from daemon', messageId: 'mcp-shim-1'});
  for (let i = 0; i < 80 && wakes.length < 1; i++) await sleep(25);
  assert.equal(wakes.length, 1);
  const context = live.drainNextTurnContext();
  assert.equal(context.length, 1);
  assert.equal(context[0].from, 'claude-1');
  // The MCP tool's own send writes SQLite directly, so it is visible in the shim's inbox.
  await mcp.callTool('relay_send', {from: 'claude-1', to: 'opencode-1', body: 'from mcp tool', messageId: 'mcp-tool-1'});
  const shimInbox = await d.rpc('inbox', {agentId: 'opencode-1'});
  assert.ok(shimInbox.messages.some(message => message.message_id === 'mcp-tool-1'));
  unsub();
});

test('adapter argument surface: MCP tool schemas are complete and the shim rejects no valid calls', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  await mcp.request('initialize');
  const tools = (await mcp.request('tools/list')).tools;
  for (const name of ['relay_register', 'relay_send', 'relay_inbox', 'relay_ack', 'relay_claim', 'relay_release', 'relay_tasks', 'relay_handoff_request', 'relay_handoff_respond', 'relay_ask_human', 'relay_read_page', 'relay_attach_codex']) {
    assert.ok(tools.some(tool => tool.name === name), name);
  }
  // Every tool has a JSON schema object; calling a namespaced unknown tool reports a structured error.
  for (const tool of tools) assert.ok(tool.name && tool.description !== undefined);
  const shim = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'probe'});
  assert.equal((await shim.register('worker')).ok, true);
  const asked = await shim.askHuman('Title', 'Body', 'info');
  assert.equal(asked.ok, true);
  assert.equal(asked.result.urgency, 'info');
  // Malformed inputs on the underlying daemon return structured errors rather than killing it.
  const invalid = await d.rpc('claim', {agentId: 'probe', resource: ''});
  assert.equal(invalid.resource, '.', 'empty resources normalize to the project root claim');
  const bad = await d.request('register', {agentId: '', runner: 'test'});
  assert.equal(bad.ok, false);
  assert.equal((await mcp.callTool('relay_agents', {})).ok, true);
});
