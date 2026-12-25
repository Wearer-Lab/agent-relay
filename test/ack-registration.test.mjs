// Registration identity, lazy MCP identity and broadcast audience guards against the Rust daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, sleep, startDaemon, startMcp} from './support/v2-client.mjs';

test('session takeover is refused for a live identity and force registration replaces it explicitly', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const first = await d.rpc('register', {agentId: 'codex-abc', runner: 'codex', sessionId: 'session-1'});
  assert.equal(first.session_id, 'session-1');
  const hijack = await d.request('register', {agentId: 'codex-abc', runner: 'codex', sessionId: 'session-2'});
  assert.equal(hijack.ok, false);
  assert.equal(hijack.error.code, 'INVALID_INPUT');
  assert.match(hijack.error.message, /SESSION_CONFLICT|bound to another active session/i);
  const forced = await d.rpc('register', {agentId: 'codex-abc', runner: 'codex', sessionId: 'session-2', force: true});
  assert.equal(forced.session_id, 'session-2');
  // Re-registering with the same session id is idempotent.
  const again = await d.rpc('register', {agentId: 'codex-abc', runner: 'codex', sessionId: 'session-2'});
  assert.equal(again.session_id, 'session-2');
  assert.equal((await d.rpc('agents')).agents.length, 1);
});

test('a broadcast * reaches only live others and freezes its recipients; *all reaches non-retired including dormant', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'sender', runner: 'test'});
  await d.rpc('register', {agentId: 'live-peer', runner: 'test'});
  await d.rpc('register', {agentId: 'dormant-peer', runner: 'test'});
  await d.rpc('register', {agentId: 'retired-peer', runner: 'test'});
  await d.rpc('leave', {agentId: 'dormant-peer'});
  await d.rpc('retire', {agentId: 'retired-peer'});
  const live = await d.rpc('send', {from: 'sender', to: '*', body: 'live hello', messageId: 'b-live'});
  assert.equal(live.message.kind, 'broadcast');
  assert.deepEqual((await d.rpc('inbox', {agentId: 'live-peer'})).messages.map(message => message.message_id), ['b-live']);
  assert.deepEqual((await d.rpc('inbox', {agentId: 'dormant-peer'})).messages, []);
  assert.deepEqual((await d.rpc('inbox', {agentId: 'retired-peer'})).messages, []);
  // A later registrant does not receive an earlier broadcast.
  await d.rpc('register', {agentId: 'late', runner: 'test'});
  await d.rpc('leave', {agentId: 'late'});
  assert.deepEqual((await d.rpc('inbox', {agentId: 'late'})).messages, []);
  // *all includes dormant non-retired recipients but still excludes retired.
  const all = await d.rpc('send', {from: 'sender', to: '*all', body: 'all hello', messageId: 'b-all'});
  assert.equal(all.message.kind, 'broadcast');
  assert.deepEqual((await d.rpc('inbox', {agentId: 'dormant-peer'})).messages.map(message => message.message_id), ['b-all']);
  assert.deepEqual((await d.rpc('inbox', {agentId: 'retired-peer'})).messages, []);
});

test('*all is limited to five sends per sender per hour with a stable explanation', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'sender', runner: 'test'});
  await d.rpc('register', {agentId: 'peer', runner: 'test'});
  for (let i = 0; i < 5; i++) {
    const sent = await d.rpc('send', {from: 'sender', to: '*all', body: `all-${i}`, messageId: `all-${i}`});
    assert.equal(sent.message.kind, 'broadcast');
  }
  const refused = await d.request('send', {from: 'sender', to: '*all', body: 'sixth', messageId: 'all-5'});
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'RATE_LIMITED');
  assert.match(refused.error.message, /5 per hour|limit exceeded/i);
  // The per-sender budget is independent.
  await d.rpc('register', {agentId: 'other', runner: 'test'});
  const other = await d.rpc('send', {from: 'other', to: '*all', body: 'other', messageId: 'other-1'});
  assert.equal(other.message.kind, 'broadcast');
  const delivered = (await d.rpc('inbox', {agentId: 'peer'})).messages.map(message => message.message_id);
  assert.ok(delivered.includes('all-0'));
  assert.ok(delivered.includes('other-1'));
});

test('a direct message to a dormant identity is durable and re-registering reactivates the same row', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  await d.rpc('leave', {agentId: 'b'});
  assert.equal((await d.rpc('send', {from: 'a', to: 'b', body: 'for dormancy', messageId: 'd1'})).message.cursor, 1);
  assert.equal((await d.rpc('inbox', {agentId: 'b'})).messages.length, 1);
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const b = (await d.rpc('agents')).agents.find(agent => agent.agent_id === 'b');
  assert.equal(b.state, 'live');
  assert.equal((await d.rpc('agents')).agents.filter(agent => agent.agent_id === 'b').length, 1);
});

test('an MCP server with --agent lazily registers only after the first non-register tool call', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project, extraArgs: ['--agent', 'lazy-worker']});
  await mcp.request('initialize');
  await mcp.request('tools/list');
  assert.equal((await d.rpc('agents')).agents.length, 0, 'listing tools does not register');
  const response = await mcp.callTool('relay_agents', {});
  assert.equal(response.ok, true);
  const agents = (await d.rpc('agents')).agents;
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agent_id, 'lazy-worker');
  assert.equal(agents[0].status, 'lazy-registered');
  // A second tool call does not create another identity.
  await mcp.callTool('relay_pending', {});
  assert.equal((await d.rpc('agents')).agents.length, 1);
});

test('an MCP server without --agent stays read-only until relay_register is called', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  await mcp.request('initialize');
  await mcp.callTool('relay_agents', {});
  assert.equal((await d.rpc('agents')).agents.length, 0);
  const registered = await mcp.callTool('relay_register', {agentId: 'explicit', role: 'captain', runner: 'claude'});
  assert.equal(registered.ok, true);
  assert.equal((await d.rpc('agents')).agents[0].role, 'captain');
  assert.equal(registered.agent.agent_id, 'explicit');
});
