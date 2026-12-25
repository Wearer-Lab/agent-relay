// Delivery hygiene, ephemeral identities, compaction, orphan cancellation and maintenance against Rust SQLite.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, legacyState, migrateLegacy, startDaemon, tempDir, writeLegacyState} from './support/v2-client.mjs';

test('ephemeral and retired identities are pruned only when they hold no obligations', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'ephemeral-free', runner: 'test', ephemeral: true});
  await d.rpc('register', {agentId: 'ephemeral-busy', runner: 'test', ephemeral: true});
  await d.rpc('register', {agentId: 'live-holder', runner: 'test'});
  await d.rpc('register', {agentId: 'old-retired', runner: 'test'});
  await d.rpc('claim', {agentId: 'ephemeral-busy', resource: 'build'});
  await d.rpc('claim', {agentId: 'live-holder', resource: 'src'});
  await d.rpc('retire', {agentId: 'old-retired'});
  const result = await d.rpc('prune');
  assert.equal(result.pruned, 2, 'the free ephemeral identity and the retired one are pruned');
  const ids = (await d.rpc('agents')).agents.map(agent => agent.agent_id);
  assert.ok(ids.includes('ephemeral-busy'), 'an ephemeral identity holding a claim survives');
  assert.ok(ids.includes('live-holder'));
  assert.ok(!ids.includes('ephemeral-free'));
  assert.ok(!ids.includes('old-retired'));
  // Releasing the obligation makes the ephemeral identity eligible on the next pass.
  await d.rpc('release', {agentId: 'ephemeral-busy', resource: 'build'});
  assert.equal((await d.rpc('prune')).pruned, 1);
});

test('a leave-then-send direct message stays durable for a dormant recipient and is kept until acked', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  await d.rpc('leave', {agentId: 'b'});
  const sent = await d.rpc('send', {from: 'a', to: 'b', body: 'for later', messageId: 'dm'});
  assert.equal(sent.message.cursor, 1);
  await d.rpc('leave', {agentId: 'a'});
  // The dormant recipient still has a pending delivery until acknowledged.
  assert.equal((await d.rpc('pending')).total, 1);
  const inbox = await d.rpc('inbox', {agentId: 'b'});
  assert.deepEqual(inbox.messages.map(message => message.message_id), ['dm']);
  await d.rpc('ack', {agentId: 'b', through: 1});
  assert.equal((await d.rpc('pending')).total, 0);
  // Re-registering reactivates the identity without duplicates.
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const live = (await d.rpc('agents')).agents.filter(agent => agent.agent_id === 'b');
  assert.equal(live.length, 1);
  assert.equal(live[0].state, 'live');
});

test('compaction archives only old completed history and reports explicit expired deliveries', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-compact-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const legacyDir = path.join(root, 'legacy');
  await fs.mkdir(legacyDir);
  const old = new Date(Date.now() - 30 * 864e5).toISOString();
  const now = new Date().toISOString();
  const state = legacyState(realProject, {
    agents: [{agentId: 'a', updatedAt: now}, {agentId: 'b', updatedAt: now}],
    messages: [
      {messageId: 'old-read', from: 'a', to: 'b', body: 'old', createdAt: old, recipients: ['b'], ackedBy: ['b']},
      {messageId: 'new-read', from: 'a', to: 'b', body: 'new', createdAt: now, recipients: ['b'], ackedBy: ['b']},
    ],
  });
  migrateLegacy({dbPath: path.join(root, 'relay.db'), project: realProject, from: writeLegacyState(legacyDir, realProject, state)});
  const d = await startDaemon(t, {root});
  await d.rpc('send', {from: 'a', to: 'b', body: 'unacked', messageId: 'unacked'});
  const report = await d.rpc('compact', {retentionDays: 1, archiveDir: path.join(root, 'archive')});
  assert.equal(report.archived_messages, 1);
  assert.equal(report.expired_deliveries, 0);
  assert.equal(report.pruned_agents, 0);
  assert.ok(report.archive_path.endsWith('.jsonl'));
  const lines = (await fs.readFile(report.archive_path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines[0].messageId, 'old-read');
  const messages = (await d.rpc('history', {limit: 100})).messages;
  assert.deepEqual(messages.map(message => message.message_id), ['new-read', 'unacked']);
  const again = await d.rpc('compact', {retentionDays: 1, archiveDir: path.join(root, 'archive')});
  assert.equal(again.archived_messages, 0, 'already archived rows are not archived twice');
  assert.equal(again.archive_path, null);
});

test('compaction with retention 0 leaves only unacknowledged deliveries and preserves a resumable cursor', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const one = await d.rpc('send', {from: 'a', to: 'b', body: 'ack me', messageId: 'one'});
  await d.rpc('send', {from: 'a', to: 'b', body: 'keep me', messageId: 'two'});
  await d.rpc('inbox', {agentId: 'b'});
  await d.rpc('ack', {agentId: 'b', through: one.message.cursor});
  const report = await d.rpc('compact', {retentionDays: 0, archiveDir: path.join(d.root, 'archive')});
  assert.equal(report.archived_messages, 1);
  const history = (await d.rpc('history', {limit: 10})).messages;
  assert.deepEqual(history.map(message => message.message_id), ['two']);
  const next = await d.rpc('send', {from: 'a', to: 'b', body: 'after compact', messageId: 'three'});
  assert.equal(next.message.cursor, 3, 'cursors keep increasing after archived rows are removed');
  assert.equal((await d.rpc('pending')).total, 2);
});
