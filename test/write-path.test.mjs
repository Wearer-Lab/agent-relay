// SQLite WAL write path, concurrent commits, durability and compaction through the Rust daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, legacyState, migrateLegacy, runCli, startDaemon, tempDir, writeLegacyState} from './support/v2-client.mjs';

test('concurrent sends get unique committed cursors and are durable in a fresh reader', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['a', 'b']) await d.rpc('register', {agentId: id, runner: 'test'});
  const sends = await Promise.all(Array.from({length: 40}, (_, i) =>
    d.rpc('send', {from: 'a', to: 'b', body: `concurrent-${i}`, messageId: `id-${i}`})));
  const cursors = sends.map(result => result.message.cursor).sort((x, y) => x - y);
  assert.deepEqual(cursors, Array.from({length: 40}, (_, i) => i + 1));
  // A separate process sees every committed message without restarting the daemon.
  const out = d.cli(['history', '--limit', '100']);
  assert.equal(out.status, 0, out.stderr);
  const history = JSON.parse(out.stdout);
  assert.equal(history.length, 40);
  assert.equal((await d.rpc('inbox', {agentId: 'b', limit: 100})).messages.length, 40);
  assert.equal(await fs.stat(path.join(d.root, 'state.json')).then(() => true, () => false), false, 'v2 stores SQLite WAL, not state.json');
});

test('acknowledgements and claims survive daemon restart', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-write-restart-');
  const first = await startDaemon(t, {root});
  await first.rpc('register', {agentId: 'a', runner: 'test'});
  await first.rpc('register', {agentId: 'b', runner: 'test'});
  const sent = await first.rpc('send', {from: 'a', to: 'b', body: 'keep me', messageId: 'keep'});
  await first.rpc('ack', {agentId: 'b', through: sent.message.cursor});
  await first.rpc('claim', {agentId: 'a', resource: 'src'});
  const status = first.cliJson(['status', 'a', '--status', 'busy']);
  assert.equal(status.status, 'busy');
  await first.stop();

  const second = await startDaemon(t, {root});
  assert.deepEqual((await second.rpc('inbox', {agentId: 'b'})).messages, []);
  const receipt = await second.rpc('receipt', {cursor: sent.message.cursor});
  assert.equal(receipt.recipients[0].acked_at?.length > 0, true);
  const agents = await second.rpc('agents');
  assert.equal(agents.agents.find(a => a.agent_id === 'a').status, 'busy');
  const exported = await second.rpc('export');
  assert.equal(exported.claims.length, 1);
  assert.equal(exported.messages.length, 1);
  assert.equal(exported.agents.length, 2);
});

test('compact archives only old messages with no pending deliveries, and is idempotent', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-write-compact-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const db = path.join(root, 'relay.db');
  const old = new Date(Date.now() - 30 * 864e5).toISOString();
  const now = new Date().toISOString();
  const state = legacyState(realProject, {
    agents: [
      {agentId: 'a', runner: 'test', updatedAt: now},
      {agentId: 'b', runner: 'test', updatedAt: now},
    ],
    messages: [
      {messageId: 'old-read', from: 'a', to: 'b', body: 'old read', createdAt: old, cursor: 1, recipients: ['b'], ackedBy: ['b']},
      {messageId: 'old-unread', from: 'a', to: 'b', body: 'old unread', createdAt: old, cursor: 2, recipients: ['b'], ackedBy: []},
      {messageId: 'new-read', from: 'a', to: 'b', body: 'new read', createdAt: now, cursor: 3, recipients: ['b'], ackedBy: ['b']},
    ],
  });
  migrateLegacy({dbPath: db, project: realProject, from: writeLegacyState(root, realProject, state)});
  const d = await startDaemon(t, {root});
  await d.rpc('send', {from: 'a', to: 'b', body: 'live-unread', messageId: 'live-unread'});
  const before = await d.rpc('history', {limit: 100});
  assert.equal(before.messages.length, 4);
  const report = await d.rpc('compact', {retentionDays: 0, archiveDir: path.join(root, 'archive')});
  assert.equal(report.archived_messages, 3);
  const after = await d.rpc('history', {limit: 100});
  assert.deepEqual(after.messages.map(message => message.message_id), ['live-unread']);
  const archivePath = report.archive_path;
  assert.ok(archivePath && archivePath.endsWith('.jsonl'));
  const lines = (await fs.readFile(archivePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.ok(lines.some(line => line.messageId === 'old-read'));
  // Running compaction again does not duplicate the already archived rows.
  const again = await d.rpc('compact', {retentionDays: 0, archiveDir: path.join(root, 'archive-2')});
  assert.equal(again.archived_messages, 0);
  assert.equal(again.archive_path, null);
});

test('export/restore preserves room history and rejects malformed snapshots', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-write-export-');
  const d = await startDaemon(t, {root});
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  await d.rpc('send', {from: 'a', to: 'b', body: 'export me', messageId: 'm1'});
  await d.rpc('claim', {agentId: 'a', resource: 'src'});
  const exported = await d.rpc('export');
  assert.equal(exported.version, 2);
  assert.equal(exported.messages.length, 1);
  assert.equal(exported.claims.length, 1);
  const file = path.join(root, 'export.json');
  await fs.writeFile(file, JSON.stringify(exported));
  const restored = cliJson(['--db', d.dbPath, '--uds', d.udsPath, '--project', d.project, 'restore', file]);
  assert.equal(restored.messages, 1);
  assert.equal(restored.agents, 2);
  assert.equal(restored.claims, 1);
  const bad = path.join(root, 'bad.json');
  await fs.writeFile(bad, 'not valid json');
  const refused = runCli(['--db', path.join(root, 'other.db'), '--uds', path.join(root, 'other.sock'), '--project', d.project, 'restore', bad]);
  assert.notEqual(refused.status, 0);
  const usage = await d.rpc('usage');
  assert.ok(usage.dbBytes > 0);
  assert.equal(usage.messages, 1);
  const legacy = legacyState(d.project);
  assert.equal(legacy.version, 1);
});
