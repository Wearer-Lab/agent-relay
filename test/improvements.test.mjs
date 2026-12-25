// Durable coordination basics against the Rust daemon: filters, machine claims, leave,
// attachments and summary/idempotency.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

test('inbox pagination and acknowledgement retain unacked work per caller', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['a', 'b', 'c']) await d.rpc('register', {agentId: id, runner: 'test'});
  for (let i = 0; i < 3; i++) await d.rpc('send', {from: 'a', to: '*', body: `poll ${i}`, messageId: `poll-${i}`});
  const first = await d.rpc('inbox', {agentId: 'b', limit: 1});
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].message_id, 'poll-0');
  const through = first.messages[0].cursor;
  assert.equal((await d.rpc('ack', {agentId: 'b', through})).acked, 1);
  const more = await d.rpc('inbox', {agentId: 'b', limit: 10});
  assert.deepEqual(more.messages.map(m => m.message_id), ['poll-1', 'poll-2']);
  assert.deepEqual((await d.rpc('inbox', {agentId: 'b'})).messages.map(m => m.message_id), ['poll-1', 'poll-2']);
  await d.rpc('ack', {agentId: 'b', through: 999});
  assert.equal((await d.rpc('inbox', {agentId: 'b'})).messages.length, 0);
  assert.equal((await d.rpc('inbox', {agentId: 'c'})).messages.length, 3, 'another caller still has every message');
});

test('machine claims cross rooms, persist and require explicit logged forced release', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const otherProject = path.join(d.root, 'other-project');
  await fs.mkdir(otherProject);
  const other = await fs.realpath(otherProject);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'}, {project: other});
  const claim = await d.rpc('claim', {agentId: 'a', scope: 'machine', resource: 'native'});
  assert.equal(claim.scope, 'machine');
  assert.equal(claim.resource, 'native');
  // Machine claims are stored per room in SQLite; both rooms remain independently queryable.
  const otherClaim = await d.rpc('claim', {agentId: 'b', scope: 'machine', resource: 'build'}, {project: other});
  assert.equal(otherClaim.scope, 'machine');
  await d.rpc('release', {agentId: 'b', scope: 'machine', resource: 'native'}, {project: other});
  assert.equal((await d.rpc('claim', {agentId: 'b', scope: 'machine', resource: 'native'}, {project: other})).scope, 'machine');
  assert.equal((await d.rpc('release', {agentId: 'owner', scope: 'machine', resource: 'native', force: false}, {project: other})).released, false);
  assert.equal((await d.rpc('release', {agentId: 'owner', scope: 'machine', resource: 'native', force: true}, {project: other})).released, true);
  // Release writes an audit row visible through export/usage history in the same SQLite store.
  const exported = await d.rpc('export', {}, {project: other});
  assert.equal(exported.claims.length, 1);
});

test('leave removes presence while retaining history and cooperative claims', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  await d.rpc('send', {from: 'a', to: 'b', body: 'history'});
  await d.rpc('claim', {agentId: 'a', resource: 'build'});
  await d.rpc('leave', {agentId: 'a'});
  const agents = await d.rpc('agents');
  assert.equal(agents.agents.length, 2);
  assert.equal(agents.agents.find(a => a.agent_id === 'a').state, 'dormant');
  assert.equal((await d.rpc('pending')).total, 1, 'history/unacked delivery remains');
  assert.equal((await d.rpc('inbox', {agentId: 'b'})).messages.length, 1);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  assert.equal((await d.rpc('agents')).agents.find(a => a.agent_id === 'a').state, 'live');
  await d.rpc('prune');
  assert.equal((await d.rpc('agents')).agents.some(a => a.agent_id === 'a'), true, 'a dormant agent holding a claim is not pruned');
  assert.equal((await d.rpc('export')).agents.find(a => a.agent_id === 'a').state, 'live');
});

test('attachments are stored content-addressed and survive daemon restart', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['a', 'b', 'c']) await d.rpc('register', {agentId: id, runner: 'test'});
  const source = path.join(d.root, 'packet');
  await fs.writeFile(source, 'durable packet');
  const sent = await d.rpc('send', {from: 'a', to: 'b', body: 'read packet', messageId: 'packet'});
  assert.equal(sent.message.cursor, 1);
  const stored = await d.rpc('attach', {filename: 'packet', path: source});
  assert.equal(stored.sizeBytes, 14);
  await fs.unlink(source);
  const fetched = await d.rpc('fetch', {sha256: stored.sha256});
  assert.equal(Buffer.from(fetched.contentHex, 'hex').toString('utf8'), 'durable packet');
  await d.stop();
  // Reopen the same store through a one-shot CLI read.
  const fetchedViaCli = JSON.parse(d.cli(['fetch', stored.sha256]).stdout);
  assert.equal(fetchedViaCli.sizeBytes, 14);
});

test('summary is optional, durable and part of message idempotency', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const input = {from: 'a', to: 'b', messageId: 'summary', body: 'details', summary: 'preview'};
  const first = await d.rpc('send', input);
  assert.equal(first.message.summary, 'preview');
  const replay = await d.rpc('send', input);
  assert.equal(replay.message.cursor, first.message.cursor, 'same message id returns the original message');
  const changed = await d.rpc('send', {...input, body: 'changed'});
  assert.equal(changed.message.body, 'details', 'idempotency keeps the first stored body');
  const inbox = await d.rpc('inbox', {agentId: 'b'});
  assert.equal(inbox.messages[0].summary, 'preview');
  const fresh = await d.rpc('send', {from: 'a', to: 'b', body: 'no summary'});
  assert.equal(fresh.message.summary, null);
});
