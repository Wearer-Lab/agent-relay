// Agent registry, liveness transitions, broadcast audience rules, pruning and adapters.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, startDaemon, startMcp, tempDir} from './support/v2-client.mjs';

test('register stores roles, parents, sessions and ephemeral flags and rejects empty ids', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const cap = await d.rpc('register', {agentId: 'captain', role: 'captain', runner: 'claude', sessionId: 'ses-cap'});
  assert.equal(cap.role, 'captain');
  assert.equal(cap.state, 'live');
  assert.equal(cap.session_id, 'ses-cap');
  const worker = await d.rpc('register', {agentId: 'worker-1', role: 'worker', parentAgentId: 'captain', runner: 'codex', ephemeral: true});
  assert.equal(worker.parent_agent_id, 'captain');
  assert.equal(worker.ephemeral, true);
  const human = await d.rpc('register', {agentId: 'serge', role: 'human'});
  assert.equal(human.role, 'human');
  const observer = await d.rpc('register', {agentId: 'watcher', role: 'observer'});
  assert.equal(observer.role, 'observer');
  const invalid = await d.request('register', {agentId: '   ', runner: 'test'});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'INVALID_INPUT');
  const agents = (await d.rpc('agents')).agents;
  assert.equal(agents.length, 4);
  assert.equal(agents.find(agent => agent.agent_id === 'worker-1').parent_agent_id, 'captain');
  // Re-registering is an upsert that reactivates and preserves unspecified fields.
  d.cliJson(['status', 'worker-1', '--status', 'paused']);
  await d.rpc('leave', {agentId: 'worker-1'});
  const rer = await d.rpc('register', {agentId: 'worker-1', role: 'worker'});
  assert.equal(rer.state, 'live');
  const persisted = (await d.rpc('agents')).agents.find(agent => agent.agent_id === 'worker-1');
  assert.equal(persisted.state, 'live');
  assert.equal(persisted.parent_agent_id, 'captain');
});

test('* broadcasts reach only live others; *all reaches dormant non-retired and excludes retired', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['sender', 'live', 'dormant', 'retired']) await d.rpc('register', {agentId: id, runner: 'test'});
  await d.rpc('leave', {agentId: 'dormant'});
  await d.rpc('retire', {agentId: 'retired'});
  await d.rpc('send', {from: 'sender', to: '*', body: 'live only', messageId: 'star-1'});
  const inboxOf = async id => (await d.rpc('inbox', {agentId: id})).messages.map(message => message.message_id);
  assert.deepEqual(await inboxOf('live'), ['star-1']);
  assert.deepEqual(await inboxOf('dormant'), []);
  assert.deepEqual(await inboxOf('retired'), []);
  await d.rpc('send', {from: 'sender', to: '*all', body: 'everyone', messageId: 'all-1'});
  assert.deepEqual(await inboxOf('dormant'), ['all-1']);
  assert.deepEqual(await inboxOf('live'), ['star-1', 'all-1']);
  assert.deepEqual(await inboxOf('retired'), []);
  // A sender is never its own recipient.
  assert.deepEqual(await inboxOf('sender'), []);
});

test('direct sends reach dormant recipients and re-registering reactivates without duplicates', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'sender', runner: 'test'});
  await d.rpc('register', {agentId: 'dormant', runner: 'test'});
  await d.rpc('leave', {agentId: 'dormant'});
  await d.rpc('send', {from: 'sender', to: 'dormant', body: 'keep this', messageId: 'dm-1'});
  assert.equal((await d.rpc('pending')).total, 1);
  const inbox = await d.rpc('inbox', {agentId: 'dormant'});
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].message_id, 'dm-1');
  await d.rpc('register', {agentId: 'dormant', runner: 'test'});
  const rows = (await d.rpc('agents')).agents.filter(agent => agent.agent_id === 'dormant');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'live');
  // A retired identity can still be registered again (upsert), preserving its single history row.
  await d.rpc('retire', {agentId: 'dormant'});
  assert.equal((await d.rpc('agents')).agents.find(agent => agent.agent_id === 'dormant').state, 'retired');
  await d.rpc('register', {agentId: 'dormant', runner: 'test'});
  assert.equal((await d.rpc('agents')).agents.find(agent => agent.agent_id === 'dormant').state, 'live');
});

test('prune and stale sweep are explicit, preserve obligations, and prune ephemeral/retired rows', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['live-holder', 'ephemeral-free', 'ephemeral-holder', 'retired']) {
    await d.rpc('register', {agentId: id, runner: 'test', ephemeral: id.startsWith('ephemeral')});
  }
  await d.rpc('claim', {agentId: 'live-holder', resource: 'src'});
  await d.rpc('claim', {agentId: 'ephemeral-holder', resource: 'build'});
  await d.rpc('retire', {agentId: 'retired'});
  // Dry-run sweep reports candidates without mutating state.
  const dry = await d.rpc('sweep_stale', {staleMinutes: -1, retire: false, apply: false});
  assert.equal(dry.dryRun, true);
  assert.ok(dry.candidates.includes('live-holder'));
  assert.equal((await d.rpc('agents')).agents.every(agent => agent.state !== 'dormant'), true);
  const applied = await d.rpc('sweep_stale', {staleMinutes: -1, retire: false, apply: true});
  assert.equal(applied.dryRun, false);
  assert.deepEqual(applied.candidates.sort(), ['ephemeral-free', 'ephemeral-holder', 'live-holder']);
  assert.equal((await d.rpc('agents')).agents.find(agent => agent.agent_id === 'live-holder').state, 'dormant');
  // Prune removes retired and ephemeral rows that hold no claims/handoffs/open work.
  const pruned = await d.rpc('prune');
  assert.equal(pruned.pruned, 2, 'ephemeral-free and retired are removed; ephemeral-holder keeps its claim');
  const remaining = (await d.rpc('agents')).agents.map(agent => agent.agent_id).sort();
  assert.deepEqual(remaining, ['ephemeral-holder', 'live-holder']);
  await d.rpc('release', {agentId: 'ephemeral-holder', resource: 'build'});
  assert.equal((await d.rpc('prune')).pruned, 1);
});

test('bulletin, usage, capabilities and CLI/MCP surfaces report the same registry rows', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-registry-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  cliJson([...base, 'register', 'worker', '--runner', 'codex', '--role', 'worker', '--parent', 'captain']);
  cliJson([...base, 'register', 'captain', '--runner', 'claude', '--role', 'captain']);
  assert.equal(cliJson([...base, 'prune']).pruned, 0);
  const usage = cliJson([...base, 'usage']);
  assert.equal(usage.agents, 2);
  assert.equal(usage.messages, 0);

  const d = await startDaemon(t, {root});
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  await mcp.request('initialize');
  const mcpAgents = await mcp.callTool('relay_agents', {});
  assert.deepEqual(mcpAgents.agents.map(agent => agent.agent_id).sort(), ['captain', 'worker']);
  // MCP broadcast and prune forward to the same table.
  const send = await mcp.callTool('relay_send', {from: 'captain', to: '*', body: 'hello', messageId: 'reg-1'});
  assert.equal(send.ok, true);
  const prunedMcp = await mcp.callTool('relay_prune', {});
  assert.equal(prunedMcp.ok, true);
  const pending = await mcp.callTool('relay_pending', {});
  assert.equal(pending.pending.total, 1);
  const history = await mcp.callTool('relay_history', {limit: 10});
  assert.equal(history.messages[0].message_id, 'reg-1');
});
