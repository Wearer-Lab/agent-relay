// Core broker semantics through the Rust daemon/CLI: health, parallel delivery, rooms,
// restart durability, claims/handoffs, receipts, bulletins, processes and backup/restore.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, runCli, startDaemon, tempDir} from './support/v2-client.mjs';

test('health is loopback metadata-only and invalid RPC input returns typed errors', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const health = await (await fetch(`${d.baseUrl}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.engine, 'agent-relay-v2-rust');
  assert.equal(health.storage, 'sqlite-wal');
  assert.equal(health.pid, d.proc.pid);
  assert.equal(JSON.stringify(health).includes(d.root), false, 'health never leaks the project path');
  const unknown = await d.request('no-such-op', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_OP');
  const empty = await d.request('register', {agentId: '', runner: 'test'});
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, 'INVALID_INPUT');
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  assert.equal(d.cliJson(['status', 'a', '--status', 'busy']).status, 'busy');
  // The daemon logs no raw token in its health JSON.
  assert.equal(JSON.stringify(health).includes('token'), false);
});

test('parallel bidirectional delivery preserves every message, cursor and reply identity', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const sends = await Promise.all(Array.from({length: 24}, (_, i) => d.rpc('send', {
    from: i % 2 ? 'a' : 'b', to: i % 2 ? 'b' : 'a', body: `parallel-${i}`, messageId: `m-${i}`,
  })));
  assert.equal(new Set(sends.map(result => result.message.cursor)).size, 24);
  const [inboxA, inboxB] = await Promise.all(['a', 'b'].map(agentId => d.rpc('inbox', {agentId, limit: 50})));
  assert.equal(inboxA.messages.length, 12);
  assert.equal(inboxB.messages.length, 12);
  assert.deepEqual(inboxA.messages.map(message => message.body).sort(), Array.from({length: 12}, (_, i) => `parallel-${i * 2}`).sort());
  const reply = await d.rpc('send', {from: 'a', to: 'b', body: 'reply', replyTo: 'm-0', messageId: 'reply'});
  assert.equal(reply.message.reply_to, 'm-0');
  const bInbox = await d.rpc('inbox', {agentId: 'b', limit: 50});
  assert.equal(bInbox.messages.find(message => message.message_id === 'reply').reply_to, 'm-0');
  const acked = await d.rpc('ack', {agentId: 'b', through: reply.message.cursor});
  assert.equal(acked.acked >= 13, true);
  assert.equal((await d.rpc('inbox', {agentId: 'b'})).messages.length, 0);
  assert.equal((await d.rpc('inbox', {agentId: 'a', limit: 50})).messages.length, 12, 'acknowledging b never touches a');
});

test('separate rooms isolate history and claims, and broadcasts freeze recipients at send time', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const otherDir = path.join(d.root, 'other-room');
  await fs.mkdir(otherDir);
  const other = await fs.realpath(otherDir);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  await d.rpc('register', {agentId: 'a', runner: 'test'}, {project: other});
  await d.rpc('register', {agentId: 'b', runner: 'test'}, {project: other});
  await d.rpc('claim', {agentId: 'a', resource: 'build'});
  await d.rpc('claim', {agentId: 'b', resource: 'build'}, {project: other});
  const broadcast = await d.rpc('send', {from: 'a', to: '*', body: 'frozen recipients', messageId: 'broadcast'});
  assert.equal(broadcast.message.kind, 'broadcast');
  assert.equal((await d.rpc('inbox', {agentId: 'b'})).messages.length, 1);
  await d.rpc('register', {agentId: 'c', runner: 'test'});
  assert.equal((await d.rpc('inbox', {agentId: 'c'})).messages.length, 0, 'a later registrant is not retroactively a recipient');
  assert.equal((await d.rpc('inbox', {agentId: 'b'}, {project: other})).messages.length, 0, 'rooms do not share messages');
  const otherHistory = await d.rpc('history', {limit: 10}, {project: other});
  assert.equal(otherHistory.messages.length, 0);
  assert.equal((await d.rpc('export', {}, {project: other})).claims.length, 1);
  // A duplicate message id in the same room is idempotent; message ids are globally unique in SQLite.
  const replay = await d.rpc('send', {from: 'a', to: 'b', body: 'changed', messageId: 'broadcast'});
  assert.equal(replay.message.body, 'frozen recipients');
  const crossRoom = await d.request('send', {from: 'a', to: 'b', body: 'dup in other', messageId: 'broadcast'}, {project: other});
  assert.equal(crossRoom.ok, false);
  assert.equal(crossRoom.error.code, 'STORAGE_ERROR');
});

test('restart retains messages, acknowledgements, notices, claims, tokens and status', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-broker-restart-');
  const first = await startDaemon(t, {root});
  await first.rpc('register', {agentId: 'a', runner: 'test', sessionId: 'ses-a'});
  await first.rpc('register', {agentId: 'b', runner: 'test'});
  const acked = await first.rpc('send', {from: 'a', to: 'b', body: 'acknowledged', messageId: 'acked'});
  await first.rpc('inbox', {agentId: 'b'});
  await first.rpc('ack', {agentId: 'b', through: acked.message.cursor, sessionNonce: 'bound-nonce'});
  const pending = await first.rpc('send', {from: 'a', to: 'b', body: 'pending after delivery', messageId: 'pending'});
  await first.rpc('inbox', {agentId: 'b'});
  await first.rpc('notified', {cursor: pending.message.cursor, agentId: 'b', adapter: 'opencode'});
  await first.rpc('claim', {agentId: 'a', resource: 'native'});
  await first.rpc('claim', {agentId: 'a', resource: 'new/future.swift'});
  first.cliJson(['status', 'a', '--status', 'offline', '--role', 'worker']);
  const token = first.cliJson(['token-issue', '--role', 'collaborator']);
  await first.stop();

  const second = await startDaemon(t, {root});
  const inbox = await second.rpc('inbox', {agentId: 'b'});
  assert.deepEqual(inbox.messages.map(message => message.message_id), ['pending'], 'only the unacknowledged row remains');
  assert.equal(inbox.messages[0].body, 'pending after delivery');
  const replay = await second.rpc('send', {from: 'a', to: 'b', body: 'different', messageId: 'pending'});
  assert.equal(replay.message.cursor, pending.message.cursor);
  const receipt = await second.rpc('receipt', {cursor: acked.message.cursor});
  assert.ok(receipt.recipients[0].acked_at);
  assert.equal(receipt.recipients[0].session_nonce, 'bound-nonce');
  assert.equal(receipt.recipients[0].bound, true);
  const state = await second.rpc('export');
  assert.equal(state.claims.length, 2);
  const agent = state.agents.find(row => row.agent_id === 'a');
  assert.equal(agent.status, 'offline');
  assert.equal(agent.state, 'live');
  // A persisted claim conflicts exactly as before restart.
  const conflict = await second.request('claim', {agentId: 'b', resource: 'native'});
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'CLAIM_CONFLICT');
  const status = second.cliJson(['remote', 'status']);
  assert.ok(status.tokens.length >= 1);
  assert.equal(JSON.stringify(status).includes(token.token), false, 'the raw token value is never stored or listed');
});

test('concurrent claims are all-or-nothing and exact release cannot free another owner', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const results = await Promise.all(['a', 'b'].map(agentId => d.request('claim', {agentId, resource: 'src/lib.rs'})));
  assert.equal(results.filter(row => row.ok).length, 1);
  assert.equal(results.filter(row => row.ok === false && row.error.code === 'CLAIM_CONFLICT').length, 1);
  // Overlapping ancestor/descendant claims also conflict.
  const winnerId = results.find(row => row.ok).result.agent_id;
  const loserId = winnerId === 'a' ? 'b' : 'a';
  const nested = await d.request('claim', {agentId: loserId, resource: 'src/lib.rs/feature'});
  assert.equal(nested.ok, false);
  assert.equal(nested.error.code, 'CLAIM_CONFLICT');
  // Claiming the same resource by the current owner is idempotent; ownership never weakens.
  assert.equal((await d.rpc('claim', {agentId: winnerId, resource: 'src/lib.rs'})).agent_id, winnerId);
  assert.equal((await d.rpc('release', {agentId: loserId, resource: 'src/lib.rs'})).released, false);
  // Forced release works and lets the other agent claim it.
  assert.equal((await d.rpc('release', {agentId: loserId, resource: 'src/lib.rs', force: true})).released, true);
  assert.equal((await d.rpc('claim', {agentId: loserId, resource: 'src/lib.rs'})).agent_id, loserId);
});

test('claim_narrow atomically replaces an owned parent claim and refuses unowned parents', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('claim', {agentId: 'a', resource: 'src'});
  const child = await d.rpc('claim_narrow', {agentId: 'a', parent: 'src', child: 'src/app.ts'});
  assert.equal(child.resource, 'src/app.ts');
  const exported = await d.rpc('export');
  assert.deepEqual(exported.claims.map(claim => claim.resource), ['src/app.ts'], 'the parent claim is replaced');
  const again = await d.request('claim_narrow', {agentId: 'a', parent: 'src', child: 'src/b.ts'});
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'NOT_FOUND');
  // Another owner can now claim a sibling under the released parent.
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  assert.equal((await d.rpc('claim', {agentId: 'b', resource: 'src/b.ts'})).agent_id, 'b');
  const wrongAgent = await d.request('claim_narrow', {agentId: 'b', parent: 'src/app.ts', child: 'src/app/router.ts'});
  assert.equal(wrongAgent.ok, false, 'another agent cannot narrow a claim it does not own');
});

test('handoffs transfer claims only with the recipient consent and lock direction', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['a', 'b', 'c']) await d.rpc('register', {agentId: id, runner: 'test'});
  await d.rpc('claim', {agentId: 'a', resource: 'src'});
  const handoff = await d.rpc('handoff_request', {from: 'a', to: 'b', resources: ['src'], reason: 'take over'});
  assert.equal(handoff.state, 'pending');
  assert.equal(handoff.from_agent, 'a');
  assert.equal(handoff.to_agent, 'b');
  const wrongResponder = await d.request('handoff_respond', {id: handoff.id, responder: 'c', accept: true});
  assert.equal(wrongResponder.ok, false);
  assert.equal(wrongResponder.error.code, 'HANDOFF_CONFLICT');
  const accepted = await d.rpc('handoff_respond', {id: handoff.id, responder: 'b', accept: true});
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.responded_by, 'b');
  const exported = await d.rpc('export');
  assert.equal(exported.claims.find(claim => claim.resource === 'src').agent_id, 'b');
  const second = await d.request('handoff_respond', {id: handoff.id, responder: 'b', accept: false});
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'HANDOFF_CONFLICT');
  // A rejected handoff leaves the owner in place.
  const reject = await d.rpc('handoff_request', {from: 'b', to: 'a', resources: ['src'], reason: 'back'});
  assert.equal((await d.rpc('handoff_respond', {id: reject.id, responder: 'a', accept: false})).state, 'rejected');
  assert.equal((await d.rpc('export')).claims[0].agent_id, 'b');
});

test('outbox counts, receipts, followups, history limits and history ordering stay honest', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  for (let i = 0; i < 5; i++) await d.rpc('send', {from: 'a', to: 'b', body: `m${i}`, messageId: `m-${i}`, summary: i === 0 ? 'first' : undefined});
  const outbox0 = await d.rpc('outbox', {from: 'a', limit: 10});
  assert.equal(outbox0.messages.length, 5);
  assert.equal(outbox0.messages[0].total_recipients, 1);
  assert.equal(outbox0.messages[0].delivered_count, 0);
  assert.equal(outbox0.messages[0].acked_count, 0);
  assert.equal(outbox0.messages.at(-1).summary, 'first');
  const history5 = await d.rpc('history', {limit: 5});
  assert.deepEqual(history5.messages.map(message => message.message_id), ['m-0', 'm-1', 'm-2', 'm-3', 'm-4']);
  const history2 = await d.rpc('history', {limit: 2});
  assert.deepEqual(history2.messages.map(message => message.message_id), ['m-3', 'm-4'], 'history returns the latest window in order');
  await d.rpc('inbox', {agentId: 'b'});
  const outbox1 = await d.rpc('outbox', {from: 'a'});
  assert.equal(outbox1.messages.every(message => message.delivered_count === 1), true);
  assert.equal(outbox1.messages.every(message => message.acked_count === 0), true);
  const receipt = await d.rpc('receipt', {cursor: 1});
  assert.equal(receipt.message_id, 'm-0');
  assert.equal(receipt.recipients.length, 1);
  assert.ok(receipt.recipients[0].delivered_at);
  assert.equal(receipt.recipients[0].acked_at, null);
  await d.rpc('ack', {agentId: 'b', through: 3});
  const outboxAfterAck = await d.rpc('outbox', {from: 'a'});
  assert.equal(outboxAfterAck.messages.filter(message => message.acked_count === 1).length, 3);
  const followup = await d.rpc('followup', {cursor: 4, agentId: 'b', note: 'why?'});
  assert.equal(typeof followup.followupId, 'string');
  const outboxPage = await d.rpc('outbox', {from: 'a', limit: 2});
  assert.equal(outboxPage.messages.length, 2);
  // Receipt for an empty/unknown cursor fails closed.
  const missing = await d.request('receipt', {cursor: 999});
  assert.equal(missing.ok, false);
});

test('bulletin versioning, process liveness, usage and attachments persist across restart', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-broker-misc-');
  const first = await startDaemon(t, {root});
  await first.rpc('register', {agentId: 'a', runner: 'test'});
  await first.rpc('bulletin_set', {author: 'a', body: 'Policy v1'});
  assert.equal((await first.rpc('bulletin_get')).bulletin.revision, 1);
  await first.rpc('bulletin_ack', {agentId: 'a', revision: 1});
  await first.rpc('processes_register', {pid: process.pid, agentId: 'a', command: 'test-proc'});
  await first.rpc('processes_register', {pid: 2147483647, agentId: 'a', command: 'dead-proc'});
  const attachment = await first.rpc('attach', {filename: 'spec.txt', contentHex: Buffer.from('payload').toString('hex')});
  await first.rpc('send', {from: 'a', to: 'a', body: 'with attachment', messageId: 'att-msg'});
  await first.stop();

  const second = await startDaemon(t, {root});
  const bulletin = await second.rpc('bulletin_get');
  assert.equal(bulletin.bulletin.body, 'Policy v1');
  assert.equal(bulletin.bulletin.revision, 1);
  const processes = (await second.rpc('processes_list')).processes;
  assert.equal(processes.find(row => row.pid === process.pid).alive, true);
  assert.equal(processes.find(row => row.pid === 2147483647).alive, false);
  const fetched = await second.rpc('fetch', {sha256: attachment.sha256});
  assert.equal(Buffer.from(fetched.contentHex, 'hex').toString('utf8'), 'payload');
  const audit = await second.rpc('auditAttachments');
  assert.equal(audit.verified, 1);
  assert.deepEqual(audit.corrupted, []);
  const usage = await second.rpc('usage');
  assert.equal(usage.agents, 1);
  assert.equal(usage.messages, 1);
  assert.equal(usage.workItems, 0);
});

test('export/restore round-trips history into a second database and retains attachment metadata', {skip: SKIP_NO_BIN}, async t => {
  const first = await startDaemon(t);
  await first.rpc('register', {agentId: 'a', runner: 'test'});
  await first.rpc('register', {agentId: 'b', runner: 'test'});
  const sent = await first.rpc('send', {from: 'a', to: 'b', body: 'backup me', messageId: 'backup-1'});
  await first.rpc('claim', {agentId: 'a', resource: 'src'});
  await first.rpc('work_upsert', {id: 't1', title: 'Task', state: 'open', owner: 'a'});
  const snapshot = await first.rpc('export');
  assert.equal(snapshot.version, 2);
  const file = path.join(first.root, 'export.json');
  await fs.writeFile(file, JSON.stringify(snapshot));
  const secondRoot = await tempDir(t, 'relay-broker-import-');
  const second = await startDaemon(t, {root: secondRoot});
  const result = second.cliJson(['restore', file]);
  assert.equal(result.agents, 2);
  assert.equal(result.messages, 1);
  assert.equal(result.claims, 1);
  const history = await second.rpc('history', {limit: 10});
  assert.equal(history.messages[0].message_id, 'backup-1');
  const inbox = await second.rpc('inbox', {agentId: 'b'});
  assert.equal(inbox.messages.length, 1, 'restored messages fan out live deliveries');
  assert.equal(sent.message.body, 'backup me');
  // A malformed file is rejected by the CLI parse layer.
  const bad = path.join(first.root, 'bad.json');
  await fs.writeFile(bad, '{not json');
  const refused = runCli(['--db', second.dbPath, '--uds', second.udsPath, '--project', second.project, 'restore', bad]);
  assert.notEqual(refused.status, 0);
});
