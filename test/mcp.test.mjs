// Native Rust MCP stdio server: 46-tool manifest, coordination operations, blocking
// human escalation, sandbox metadata and Claude Channel push.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, sleep, startDaemon, startMcp, tempDir} from './support/v2-client.mjs';

async function fixture(t, extraArgs = []) {
  const d = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project, extraArgs});
  const init = await mcp.request('initialize');
  assert.equal(init.protocolVersion, '2024-11-05');
  assert.equal(init.serverInfo.name, 'agent-relay-v2');
  return {d, mcp};
}

test('tools/list exposes the full coordination, work-item, sandbox and human-inbox surface', {skip: SKIP_NO_BIN}, async t => {
  const {mcp} = await fixture(t);
  const tools = (await mcp.request('tools/list')).tools;
  assert.ok(tools.length >= 44, `expected at least 44 tools, got ${tools.length}`);
  const names = tools.map(tool => tool.name);
  for (const required of [
    'relay_register', 'relay_agents', 'relay_send', 'relay_inbox', 'relay_ack', 'relay_status',
    'relay_leave', 'relay_retire', 'relay_prune', 'relay_fetch', 'relay_outbox', 'relay_receipt',
    'relay_history', 'relay_bulletin', 'relay_bulletin_get', 'relay_bulletin_ack', 'relay_claim',
    'relay_claim_narrow', 'relay_release', 'relay_handoff_request', 'relay_handoff_respond',
    'relay_handoffs', 'relay_tasks', 'relay_roadmap', 'relay_processes', 'relay_processes_list',
    'relay_group_agents', 'relay_compact', 'relay_ownership', 'relay_branch', 'relay_branches',
    'relay_pending', 'relay_read_page', 'relay_attach_codex', 'relay_ask_human', 'relay_notify_human',
    'relay_spawn_sandbox', 'relay_snapshot_sandbox', 'relay_resume_sandbox', 'relay_kill_sandbox',
  ]) {
    assert.ok(names.includes(required), `missing MCP tool ${required}`);
  }
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string');
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
  }
  const unknown = await mcp.callTool('relay_does_not_exist', {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown tool/i);
});

test('MCP coordination tools round-trip identity, messaging, acknowledgement, receipts and history', {skip: SKIP_NO_BIN}, async t => {
  const {d, mcp} = await fixture(t);
  const cap = await mcp.callTool('relay_register', {agentId: 'mcp-cap', role: 'captain', runner: 'claude', sessionId: 'cap-session'});
  assert.equal(cap.ok, true);
  assert.equal(cap.agent.agent_id, 'mcp-cap');
  assert.equal(cap.agent.role, 'captain');
  const worker = await mcp.callTool('relay_register', {agentId: 'mcp-w1', role: 'worker', parentAgentId: 'mcp-cap', runner: 'codex'});
  assert.equal(worker.agent.parent_agent_id, 'mcp-cap');
  const status = await mcp.callTool('relay_status', {agentId: 'mcp-w1', role: 'worker', parentAgentId: 'mcp-cap', status: 'coding'});
  assert.equal(status.ok, true);
  assert.equal(status.agent.status, 'coding');

  const agents = await mcp.callTool('relay_agents', {});
  assert.deepEqual(agents.agents.map(agent => agent.agent_id).sort(), ['mcp-cap', 'mcp-w1']);

  const sent = await mcp.callTool('relay_send', {from: 'mcp-cap', to: 'mcp-w1', body: 'Run tests @serge', summary: 'task', messageId: 'mcp-1'});
  assert.equal(sent.ok, true);
  assert.equal(sent.message.cursor, 1);
  assert.equal(sent.message.summary, 'task');
  const replay = await mcp.callTool('relay_send', {from: 'mcp-cap', to: 'mcp-w1', body: 'changed', messageId: 'mcp-1'});
  assert.equal(replay.message.cursor, 1);
  assert.equal(replay.message.body, 'Run tests @serge');

  const pending = await mcp.callTool('relay_pending', {});
  assert.equal(pending.pending.total, 1);
  assert.equal(pending.pending.by_recipient[0].key, 'mcp-w1');

  const inbox = await mcp.callTool('relay_inbox', {agentId: 'mcp-w1', limit: 1});
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].message_id, 'mcp-1');
  // Inbox marks delivered, not acknowledged; the receipt distinguishes the two.
  const beforeResponse = await mcp.callTool('relay_receipt', {cursor: 1});
  assert.equal(beforeResponse.receipt.recipients[0].acked_at, null);

  const notified = await mcp.callTool('relay_notified', {cursor: 1, agentId: 'mcp-w1', adapter: 'mcp-watch'});
  assert.equal(notified.ok, true);
  const acked = await mcp.callTool('relay_ack', {agentId: 'mcp-w1', through: 1, sessionNonce: 'mcp-session'});
  assert.equal(acked.acked, 1);
  const receipt = await mcp.callTool('relay_receipt', {cursor: 1});
  assert.equal(receipt.receipt.recipients[0].session_nonce, 'mcp-session');
  assert.equal(receipt.receipt.recipients[0].bound, true);
  assert.ok(receipt.receipt.recipients[0].acked_at);

  const outbox = await mcp.callTool('relay_outbox', {from: 'mcp-cap'});
  assert.equal(outbox.messages.length, 1);
  assert.equal(outbox.messages[0].message_id, 'mcp-1');
  const history = await mcp.callTool('relay_history', {limit: 10});
  assert.equal(history.messages.length, 1);
  const followup = await mcp.callTool('relay_followup', {cursor: 1, agentId: 'mcp-cap', note: 'nudge'});
  assert.equal(followup.ok, true);
  assert.ok(followup.followupId);
  assert.equal((await mcp.callTool('relay_pending', {})).pending.total, 0);
  // The daemon reads the same row.
  assert.equal((await d.rpc('outbox', {from: 'mcp-cap'})).messages[0].message_id, 'mcp-1');
});

test('MCP claims, narrow, handoffs, ownership, bulletin, tasks and processes work end to end', {skip: SKIP_NO_BIN}, async t => {
  const {d, mcp} = await fixture(t);
  await mcp.callTool('relay_register', {agentId: 'captain', role: 'captain', runner: 'claude'});
  await mcp.callTool('relay_register', {agentId: 'worker', role: 'worker', parentAgentId: 'captain', runner: 'codex'});
  const claim = await mcp.callTool('relay_claim', {agentId: 'captain', resource: 'crates'});
  assert.equal(claim.ok, true);
  assert.equal(claim.claim.resource, 'crates');
  const conflict = await mcp.callTool('relay_claim', {agentId: 'worker', resource: 'crates/relay-mcp'});
  assert.equal(conflict.ok, false);
  const narrow = await mcp.callTool('relay_claim_narrow', {agentId: 'captain', parent: 'crates', child: 'crates/relay-mcp'});
  assert.equal(narrow.ok, true);
  assert.equal(narrow.claim.resource, 'crates/relay-mcp');
  const ho = await mcp.callTool('relay_handoff_request', {from: 'captain', to: 'worker', resources: ['crates/relay-mcp'], reason: 'pass'});
  assert.equal(ho.ok, true);
  assert.equal(ho.handoff.state, 'pending');
  const blocked = await mcp.callTool('relay_blocked', {});
  assert.equal(blocked.blocked.pendingHandoffs.length, 1);
  const handoffs = await mcp.callTool('relay_handoffs', {});
  assert.equal(handoffs.handoffs.length, 1);
  const responded = await mcp.callTool('relay_handoff_respond', {id: ho.handoff.id, responder: 'worker', accept: true});
  assert.equal(responded.handoff.state, 'accepted');
  // Accepted handoff transferred the claim to the worker.
  const stale = await mcp.callTool('relay_stale_claims', {staleHours: 0});
  assert.equal(stale.ok, true);
  const released = await mcp.callTool('relay_release', {agentId: 'worker', resource: 'crates/relay-mcp'});
  assert.equal(released.released, true);
  const branch = await mcp.callTool('relay_branch', {claim: 'feat/mcp', agentId: 'captain'});
  assert.equal(branch.claim.resource, 'feat/mcp');
  assert.equal(branch.claim.scope, 'branch');
  const ownership = await mcp.callTool('relay_ownership', {});
  assert.equal(ownership.ok, true);
  assert.ok(ownership.branches.some(row => row.branch === 'feat/mcp'));

  const task = await mcp.callTool('relay_tasks', {action: 'upsert', title: 'Ship v2', owner: 'worker', kind: 'epic', branch: 'feat/mcp'});
  assert.equal(task.ok, true);
  const child = await mcp.callTool('relay_tasks', {action: 'upsert', title: 'Verify', parentId: task.id, kind: 'task'});
  assert.equal(child.ok, true);
  const tree = await mcp.callTool('relay_roadmap', {});
  assert.equal(tree.ok, true);
  assert.equal(tree.items.length, 2);
  assert.deepEqual(tree.items.map(item => item.kind).sort(), ['epic', 'task']);
  assert.equal(tree.progress.total, 2, 'the recursive CTE walks the parent/child work graph');
  assert.equal(tree.progress.done, 0);
  const completed = await mcp.callTool('relay_tasks', {action: 'complete', id: child.id});
  assert.equal(completed.completed, true);
  const afterComplete = await mcp.callTool('relay_tasks', {action: 'tree'});
  assert.equal(afterComplete.progress.done, 1);
  assert.equal(afterComplete.progress.total, 2);

  const bulletin = await mcp.callTool('relay_bulletin', {author: 'captain', body: 'All green'});
  assert.equal(bulletin.bulletin.body, 'All green');
  const read = await mcp.callTool('relay_bulletin_get', {});
  assert.equal(read.bulletin.body, 'All green');
  const ack = await mcp.callTool('relay_bulletin_ack', {agentId: 'worker', revision: 1});
  assert.equal(ack.acked, true);

  await d.rpc('processes_register', {pid: process.pid, agentId: 'worker', command: 'test'});
  const procs = await mcp.callTool('relay_processes_list', {});
  assert.equal(procs.processes.some(row => row.pid === process.pid && row.alive === true), true);
  const usage = await mcp.callTool('relay_usage', {});
  assert.ok(usage.usage.dbBytes > 0);
  assert.ok(usage.usage.messages >= 0);
  const compact = await mcp.callTool('relay_compact', {retentionDays: 14});
  assert.equal(compact.ok, true);
  assert.equal(typeof compact.report.archived_messages, 'number');
  // Leaving and retiring update the same row.
  assert.equal((await mcp.callTool('relay_leave', {agentId: 'worker'})).updated, true);
  assert.equal((await mcp.callTool('relay_retire', {agentId: 'worker'})).updated, true);
  assert.equal((await d.rpc('agents')).agents.find(agent => agent.agent_id === 'worker').state, 'retired');
});

test('MCP human escalation supports async and blocking wait; sandbox tools persist metadata', {skip: SKIP_NO_BIN}, async t => {
  const {d, mcp} = await fixture(t);
  await mcp.callTool('relay_register', {agentId: 'captain', role: 'captain', runner: 'claude'});
  const notice = await mcp.callTool('relay_notify_human', {from: 'captain', title: 'FYI', body: 'Done'});
  assert.equal(notice.ok, true);
  assert.equal(notice.escalation.urgency, 'info');
  const asyncAsk = await mcp.callTool('relay_ask_human', {from: 'captain', urgency: 'decision', title: 'Deploy?', body: 'Ready to ship', choices: ['yes', 'no']});
  assert.equal(asyncAsk.ok, true);
  assert.deepEqual(asyncAsk.escalation.choices, ['yes', 'no']);
  const inbox = await d.rpc('human_inbox', {onlyOpen: true});
  assert.equal(inbox.escalations.length, 2);
  await d.rpc('respond_human', {id: asyncAsk.escalation.id, respondedBy: 'human', response: 'yes'});
  assert.equal((await d.rpc('human_inbox', {onlyOpen: true})).escalations.length, 1);

  // Blocking wait resolves when a human responds while the MCP call is pending.
  const waiting = mcp.callTool('relay_ask_human', {from: 'captain', urgency: 'blocker', title: 'Approve?', body: 'Needs a human', wait: true, timeoutSecs: 5});
  let escalationId = null;
  for (let i = 0; i < 60 && !escalationId; i++) {
    const open = await d.rpc('human_inbox', {onlyOpen: true});
    escalationId = open.escalations.find(row => row.title === 'Approve?')?.id ?? null;
    if (!escalationId) await sleep(25);
  }
  assert.ok(escalationId, 'the blocking tool created the escalation row');
  await d.rpc('respond_human', {id: escalationId, respondedBy: 'serge', response: 'approved'});
  const waited = await waiting;
  assert.equal(waited.ok, true);
  assert.equal(waited.waited, true);
  assert.equal(waited.timedOut, false);
  assert.equal(waited.escalation.response_text, 'approved');

  // Sandbox tools write durable metadata rows without launching a cloud provider when unconfigured.
  const spawned = await mcp.callTool('relay_spawn_sandbox', {id: 'sbx-1', spawnedBy: 'captain', tier: 'cloudflare-container', instanceType: 'standard-2'});
  assert.equal(spawned.ok, true);
  assert.equal(spawned.sandbox.id, 'sbx-1');
  assert.equal(spawned.sandbox.state, 'running');
  assert.equal(spawned.providerDispatch.mode, 'metadata-only');
  const snapshot = await mcp.callTool('relay_snapshot_sandbox', {id: 'sbx-1', snapshotId: 'snap-42'});
  assert.equal(snapshot.sandbox.state, 'snapshotted');
  assert.equal(snapshot.sandbox.snapshot_id, 'snap-42');
  const killed = await mcp.callTool('relay_kill_sandbox', {id: 'sbx-1'});
  assert.equal(killed.sandbox.state, 'killed');
  const listed = await d.rpc('sandbox_list', {});
  assert.equal(listed.sandboxes.length, 1);
  assert.equal(listed.sandboxes[0].state, 'killed');
});

test('MCP fetch writes an attachment to an explicit output directory', {skip: SKIP_NO_BIN}, async t => {
  const {d, mcp} = await fixture(t);
  const attached = await d.rpc('attach', {filename: 'spec.txt', contentText: 'binary-safe-payload'});
  const out = await tempDir(t, 'relay-mcp-fetch-');
  const fetched = await mcp.callTool('relay_fetch', {sha256: attached.sha256, out});
  assert.equal(fetched.ok, true);
  assert.equal(fetched.filename, 'spec.txt');
  assert.equal(await fs.readFile(fetched.path, 'utf8'), 'binary-safe-payload');
  const missing = await mcp.callTool('relay_fetch', {sha256: '0'.repeat(64)});
  assert.equal(missing.ok, false);
});

test('MCP --channel pushes notifications/claude/channel over UDS without auto-acking', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'peer', runner: 'test'});
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project, extraArgs: ['--channel', '--agent', 'claude-ch']});
  const init = await mcp.request('initialize');
  assert.deepEqual(init.capabilities.experimental['claude/channel'], {});
  await sleep(250);
  const sent = await d.rpc('send', {from: 'peer', to: 'claude-ch', body: 'Channel push works', messageId: 'chan-1'});
  const notification = await mcp.waitForNotification(message => message.method === 'notifications/claude/channel', 5000);
  assert.equal(notification.params.adapter, 'claude-channel');
  assert.equal(notification.params.acked, false);
  assert.equal(notification.params.event.cursor, sent.message.cursor);
  assert.equal(notification.params.event.to, 'claude-ch');
  // The channel notification does not acknowledge the message: the receipt still shows unacked.
  const receipt = await d.rpc('receipt', {cursor: sent.message.cursor});
  assert.equal(receipt.recipients[0].acked_at, null);
  const inbox = await mcp.callTool('relay_inbox', {agentId: 'claude-ch'});
  assert.equal(inbox.messages.some(message => message.message_id === 'chan-1'), true);
  const acked = await mcp.callTool('relay_ack', {agentId: 'claude-ch', through: sent.message.cursor});
  assert.equal(acked.acked, 1);
});
