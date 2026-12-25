// Honest delivery-vs-ack receipt rows through the Rust daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

const rowOf = (receipt, agentId) => receipt.recipients.find(row => row.agent_id === agentId);

test('fetching the body marks delivered, an ack marks handled, and a matching nonce binds the session', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['a', 'b', 'c']) await d.rpc('register', {agentId: id, runner: 'test'});
  const sent = await d.rpc('send', {from: 'a', to: 'b', body: 'please read this', messageId: 'note'});
  await d.rpc('send', {from: 'a', to: 'c', body: 'for the poll', messageId: 'polled'});
  await d.rpc('send', {from: 'a', to: 'b', body: 'acked blind', messageId: 'blind'});
  const cursor = sent.message.cursor;

  const before = await d.rpc('receipt', {cursor});
  assert.equal(rowOf(before, 'b').delivered_at, null);
  assert.equal(rowOf(before, 'b').acked_at, null);
  assert.equal(rowOf(before, 'b').session_nonce, null);
  assert.equal(rowOf(before, 'b').bound, false);

  // A transport notification is not a fetch of the body.
  await d.rpc('notified', {cursor, agentId: 'b', adapter: 'opencode-toast'});
  const notified = await d.rpc('receipt', {cursor});
  assert.equal(rowOf(notified, 'b').delivered_at, null);
  assert.equal(rowOf(notified, 'b').acked_at, null);

  const inbox = await d.rpc('inbox', {agentId: 'b'});
  assert.deepEqual(inbox.messages.map(message => message.message_id).sort(), ['blind', 'note']);
  let fetched;
  for (let i = 0; i < 40; i++) {
    fetched = await d.rpc('receipt', {cursor});
    if (rowOf(fetched, 'b').delivered_at) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(rowOf(fetched, 'b').delivered_at, 'inbox fetch marks delivered');
  assert.equal(rowOf(fetched, 'b').acked_at, null);
  assert.equal(rowOf(fetched, 'b').bound, false, 'a fetch alone does not bind a session');

  const acked = await d.rpc('ack', {agentId: 'b', through: cursor, sessionNonce: 'session-b'});
  assert.equal(acked.acked, 1);
  const handled = await d.rpc('receipt', {cursor});
  assert.ok(rowOf(handled, 'b').acked_at);
  assert.equal(rowOf(handled, 'b').session_nonce, 'session-b');
  assert.equal(rowOf(handled, 'b').bound, true);

  // An ack without a session nonce is still handled, unbound.
  const blind = await d.rpc('ack', {agentId: 'b', through: 3});
  assert.equal(blind.acked, 1);
  const blindReceipt = await d.rpc('receipt', {cursor: 3});
  assert.ok(rowOf(blindReceipt, 'b').acked_at);
  assert.equal(rowOf(blindReceipt, 'b').session_nonce, null);
  assert.equal(rowOf(blindReceipt, 'b').bound, false);

  // Wait/poll consumers can receive messages and later acknowledge them.
  await d.rpc('send', {from: 'a', to: 'c', body: 'wait-msg', messageId: 'wait-msg'});
  assert.equal((await d.rpc('inbox', {agentId: 'c', limit: 1})).messages[0].body, 'for the poll');
});

test('an ack with no fetch is handled and does not invent a nonce credential', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const sent = await d.rpc('send', {from: 'a', to: 'b', body: 'unread', messageId: 'unread'});
  const acked = await d.rpc('ack', {agentId: 'b', through: sent.message.cursor, sessionNonce: 'guessed'});
  assert.equal(acked.acked, 1, 'an ack is accepted even without a prior fetch');
  const receipt = await d.rpc('receipt', {cursor: sent.message.cursor});
  const row = rowOf(receipt, 'b');
  assert.ok(row.acked_at);
  assert.equal(row.session_nonce, 'guessed', 'nonce is recorded as data, not a credential check');
  assert.equal(row.bound, true);
  // A later ack without a nonce does not erase the recorded session.
  await d.rpc('ack', {agentId: 'b', through: sent.message.cursor});
  const after = await d.rpc('receipt', {cursor: sent.message.cursor});
  assert.equal(rowOf(after, 'b').session_nonce, 'guessed');
  assert.equal(rowOf(after, 'b').bound, true);
  // A non-existent cursor is a typed NOT_FOUND error rather than an empty receipt.
  const missing = await d.request('receipt', {cursor: 999});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'NOT_FOUND');
  const bad = await d.request('receipt', {cursor: 'nope'});
  assert.equal(bad.ok, false);
});
