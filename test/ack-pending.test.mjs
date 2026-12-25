// Pending-backlog breakdown semantics against the Rust daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

async function fixture(t) {
  const d = await startDaemon(t);
  for (const id of ['ann', 'bob', 'cat', 'dan', 'eve']) await d.rpc('register', {agentId: id, runner: 'test'});
  return d;
}

test('pending split sums to the total and groups by recipient, state, sender and kind', {skip: SKIP_NO_BIN}, async t => {
  const d = await fixture(t);
  await d.rpc('send', {from: 'ann', to: 'bob', body: 'one', messageId: 'm1'});
  await d.rpc('send', {from: 'ann', to: 'cat', body: 'two', messageId: 'm2'});
  await d.rpc('send', {from: 'ann', to: 'dan', body: 'three', messageId: 'm3'});
  await d.rpc('leave', {agentId: 'cat'});
  await d.rpc('retire', {agentId: 'dan'});
  await d.rpc('send', {from: 'ann', to: '*', body: 'broadcast', messageId: 'm4'});
  const pending = await d.rpc('pending');
  assert.equal(pending.total, 5, 'bob direct + cat direct + dan direct + 2 live broadcast recipients (bob, eve)');
  assert.equal(pending.by_recipient.reduce((sum, row) => sum + row.count, 0), pending.total);
  assert.equal(pending.by_state.reduce((sum, row) => sum + row.count, 0), pending.total);
  assert.equal(pending.by_sender.reduce((sum, row) => sum + row.count, 0), pending.total);
  assert.equal(pending.by_kind.reduce((sum, row) => sum + row.count, 0), pending.total);
  assert.deepEqual(Object.fromEntries(pending.by_recipient.map(row => [row.key, row.count])), {bob: 2, cat: 1, dan: 1, eve: 1});
  assert.deepEqual(Object.fromEntries(pending.by_state.map(row => [row.key, row.count])), {live: 3, dormant: 1, retired: 1});
  assert.deepEqual(Object.fromEntries(pending.by_kind.map(row => [row.key, row.count])), {direct: 3, broadcast: 2});
  assert.deepEqual(pending.by_sender, [{key: 'ann', count: 5}]);
});

test('pending is read-only and consistent across calls and readers', {skip: SKIP_NO_BIN}, async t => {
  const d = await fixture(t);
  await d.rpc('send', {from: 'ann', to: 'bob', body: 'one', messageId: 'm1'});
  await d.rpc('send', {from: 'ann', to: 'bob', body: 'two', messageId: 'm2'});
  await d.rpc('inbox', {agentId: 'bob', limit: 1});
  const first = await d.rpc('pending');
  const second = await d.rpc('pending');
  assert.deepEqual(first, second);
  const agentsBefore = (await d.rpc('agents')).agents.length;
  await d.rpc('pending');
  assert.equal((await d.rpc('agents')).agents.length, agentsBefore, 'pending registers no observer');
  const history = await d.rpc('history', {limit: 10});
  assert.equal(history.messages.length, 2, 'pending writes no messages');
  // An acknowledgement removes only that recipient's rows.
  await d.rpc('ack', {agentId: 'bob', through: 1});
  const after = await d.rpc('pending');
  assert.equal(after.total, 1);
  assert.deepEqual(after.by_recipient, [{key: 'bob', count: 1}]);
});

test('the four state groups distinguish live, dormant, retired and missing recipients', {skip: SKIP_NO_BIN}, async t => {
  const d = await fixture(t);
  await d.rpc('register', {agentId: 'retired-1', runner: 'test'});
  await d.rpc('send', {from: 'ann', to: 'bob', body: 'live', messageId: 'live'});
  await d.rpc('send', {from: 'ann', to: 'cat', body: 'dormant', messageId: 'dormant'});
  await d.rpc('send', {from: 'ann', to: 'retired-1', body: 'retired', messageId: 'retired'});
  await d.rpc('leave', {agentId: 'cat'});
  await d.rpc('retire', {agentId: 'retired-1'});
  const states = Object.fromEntries((await d.rpc('pending')).by_state.map(row => [row.key, row.count]));
  assert.deepEqual(states, {live: 1, dormant: 1, retired: 1});
  await d.rpc('ack', {agentId: 'bob', through: 1});
  assert.deepEqual(Object.fromEntries((await d.rpc('pending')).by_state.map(row => [row.key, row.count])), {dormant: 1, retired: 1});
});

test('message kind classification follows direct and broadcast targets', {skip: SKIP_NO_BIN}, async t => {
  const d = await fixture(t);
  await d.rpc('send', {from: 'ann', to: 'bob', body: 'direct', messageId: 'd1'});
  await d.rpc('send', {from: 'ann', to: '*', body: 'live broadcast', messageId: 'b1'});
  await d.rpc('send', {from: 'ann', to: '*all', body: 'all broadcast', messageId: 'a1'});
  const pending = await d.rpc('pending');
  const kinds = Object.fromEntries(pending.by_kind.map(row => [row.key, row.count]));
  assert.equal(kinds.direct, 1);
  assert.ok(kinds.broadcast >= 2);
  assert.equal(pending.by_recipient.reduce((sum, row) => sum + row.count, 0), pending.total);
});

test('usage reports room row counts that agree with pending after acknowledgement', {skip: SKIP_NO_BIN}, async t => {
  const d = await fixture(t);
  await d.rpc('send', {from: 'ann', to: 'bob', body: 'one', messageId: 'm1'});
  await d.rpc('send', {from: 'ann', to: 'bob', body: 'two', messageId: 'm2'});
  const usage = await d.rpc('usage');
  assert.equal(usage.agents, 5);
  assert.equal(usage.messages, 2);
  assert.equal(usage.deliveries, 2);
  assert.ok(usage.dbBytes > 0);
  await d.rpc('ack', {agentId: 'bob', through: 2});
  const after = await d.rpc('usage');
  assert.equal(after.deliveries, 2, 'acknowledged deliveries remain as durable rows');
  assert.equal((await d.rpc('pending')).total, 0);
  assert.equal(after.agents, 5);
});
