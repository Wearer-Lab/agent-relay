// Thin OpenCode v2 plugin shim: UDS RPC, live subscription push, next-turn context
// and CLI fallback for a stopped daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createOpenCodeRelayShim} from '../lib/opencode-shim.mjs';
import {BIN, SKIP_NO_BIN, runCli, sleep, startDaemon, tempDir, udsSubscribe} from './support/v2-client.mjs';

test('shim register, send, claim and askHuman use UDS RPC and hit the real daemon', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const shim = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'ses_abc'});
  const reg = await shim.register('worker', 'captain');
  assert.equal(reg.ok, true);
  assert.equal(reg.result.agent_id, 'ses_abc');
  assert.equal(reg.result.parent_agent_id, 'captain');
  assert.equal(reg.result.runner, 'opencode');
  const sent = await shim.send('cap', 'hello from opencode');
  assert.equal(sent.ok, true);
  assert.equal(sent.result.message.from_agent, 'ses_abc');
  assert.equal(sent.result.message.to_target, 'cap');
  assert.equal(sent.result.message.body, 'hello from opencode');
  const claim = await shim.claim('src/main.ts', 'project');
  assert.equal(claim.ok, true);
  assert.equal(claim.result.resource, 'src/main.ts');
  assert.equal(claim.result.agent_id, 'ses_abc');
  const conflict = await shim.claim('src/main.ts', 'project');
  // Re-claiming the same resource by the same owner is allowed/updated; a different agent conflicts.
  assert.equal(conflict.ok, true);
  const other = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'ses_other'});
  await other.register('worker');
  const refused = await other.claim('src/main.ts', 'project');
  assert.equal(refused.ok, false);
  const asked = await shim.askHuman('Need review', 'Please look at the PR', 'decision');
  assert.equal(asked.ok, true);
  assert.equal(asked.result.urgency, 'decision');
  assert.equal(asked.result.from_agent, 'ses_abc');
  assert.equal(asked.result.title, 'Need review');
  const inbox = await d.rpc('human_inbox', {onlyOpen: true});
  assert.equal(inbox.escalations.length, 1);
});

test('shim subscription turns message_created events into target-filtered toasts, context and wake callbacks', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['peer', 'other']) await d.rpc('register', {agentId: id, runner: 'test'});
  const toasts = [], wakes = [];
  const shim = createOpenCodeRelayShim({
    bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'opencode-self',
    onToast: message => toasts.push(message), onWake: event => wakes.push(event),
  });
  await shim.register('worker');
  const unsub = shim.subscribe();
  await sleep(250);
  // A direct message addressed to this agent notifies and queues context.
  const direct = await d.rpc('send', {from: 'peer', to: 'opencode-self', body: 'direct one', messageId: 'direct-1'});
  // A broadcast is tagged '*' and is delivered to the subscription as a wildcard target.
  await d.rpc('send', {from: 'peer', to: '*', body: 'broadcast', messageId: 'cast-1'});
  // A direct message to somebody else must not toast or queue context.
  await d.rpc('send', {from: 'peer', to: 'other', body: 'not mine', messageId: 'other-1'});
  for (let i = 0; i < 80 && wakes.length < 2; i++) await sleep(25);
  assert.equal(wakes.length, 2, 'only addressed and broadcast messages wake the shim');
  assert.equal(wakes.some(event => event.cursor === direct.message.cursor), true);
  assert.equal(wakes.some(event => event.to === 'other'), false);
  assert.equal(toasts.length, 2);
  assert.ok(toasts.every(line => /Relay message from peer/.test(line) && /cursor \d+/.test(line)));
  const context = shim.drainNextTurnContext();
  assert.equal(context.length, 2);
  assert.deepEqual(context.map(event => event.from), ['peer', 'peer']);
  assert.deepEqual(shim.drainNextTurnContext(), []);
  // The shim only observes; it never acknowledges or removes the inbox row.
  const receipt = await d.rpc('receipt', {cursor: direct.message.cursor});
  assert.equal(receipt.recipients[0].acked_at, null);
  unsub();
  // After unsubscribing no further events arrive.
  await d.rpc('send', {from: 'peer', to: 'opencode-self', body: 'after close', messageId: 'after'});
  await sleep(150);
  assert.equal(wakes.length, 2);
  assert.equal(shim.drainNextTurnContext().length, 0);
});

test('shim can share the UDS stream with a second subscriber and exits cleanly when disposed', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const first = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'a'});
  const second = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'b'});
  await first.register('worker');
  await second.register('worker');
  const eventsA = [], eventsB = [];
  const a = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'a', onWake: e => eventsA.push(e)});
  const b = createOpenCodeRelayShim({bin: BIN, socketPath: d.udsPath, project: d.project, agentId: 'b', onWake: e => eventsB.push(e)});
  const subA = a.subscribe();
  const subB = b.subscribe();
  await sleep(250);
  await d.rpc('send', {from: 'bridge', to: 'a', body: 'to a', messageId: 'a1'});
  await d.rpc('send', {from: 'bridge', to: 'b', body: 'to b', messageId: 'b1'});
  for (let i = 0; i < 80 && (eventsA.length < 1 || eventsB.length < 1); i++) await sleep(25);
  assert.deepEqual(eventsA.map(event => event.cursor), [1]);
  assert.deepEqual(eventsB.map(event => event.cursor), [2]);
  subA(); subB();
  // A disposed subscription does not break the daemon for later readers.
  assert.equal((await d.rpc('agents')).agents.length, 2);
});

test('shim CLI fallback operates on an isolated database when the UDS socket is absent', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-shim-fallback-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const missingSocket = path.join(root, 'missing.sock');
  const previous = {db: process.env.AGENT_RELAY_DB, sock: process.env.AGENT_RELAY_SOCK};
  process.env.AGENT_RELAY_DB = db;
  process.env.AGENT_RELAY_SOCK = missingSocket;
  t.after(() => {
    if (previous.db === undefined) delete process.env.AGENT_RELAY_DB; else process.env.AGENT_RELAY_DB = previous.db;
    if (previous.sock === undefined) delete process.env.AGENT_RELAY_SOCK; else process.env.AGENT_RELAY_SOCK = previous.sock;
  });
  const shim = createOpenCodeRelayShim({bin: BIN, socketPath: missingSocket, project, agentId: 'fallback-agent'});
  const reg = await shim.register('worker');
  assert.equal(reg.agent_id, 'fallback-agent');
  assert.equal(reg.runner, 'opencode');
  const sent = await shim.send('other', 'hello via cli');
  assert.equal(sent.body, 'hello via cli');
  const claim = await shim.claim('build', 'machine');
  assert.equal(claim.resource, 'build');
  assert.equal(claim.scope, 'machine');
  const asked = await shim.askHuman('Review', 'Please inspect', 'blocker');
  assert.equal(asked.title, 'Review');
  assert.equal(asked.urgency, 'blocker');
  // A second identity trying the same claim gets a nonzero CLI exit surfaced as a rejection.
  const conflictShim = createOpenCodeRelayShim({bin: BIN, socketPath: missingSocket, project, agentId: 'second-agent'});
  await conflictShim.register('worker');
  await assert.rejects(conflictShim.claim('build', 'machine'), /conflict|claimed/i);
  // The fallback wrote only into this test's isolated database.
  const agents = JSON.parse(runCli(['--db', db, '--project', project, 'agents']).stdout);
  assert.deepEqual(agents.map(agent => agent.agent_id).sort(), ['fallback-agent', 'second-agent']);
  await assert.rejects(fs.stat(missingSocket));
  assert.ok(os.tmpdir().length > 0);
});
