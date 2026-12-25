// Orphan handoff cancellation, stale-claim surfacing, bulk sweeps and pruning through the Rust daemon/CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

test('orphan handoff cancellation runs only while the requester is not live and is idempotent', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['requester', 'holder', 'operator']) await d.rpc('register', {agentId: id, runner: 'test'});
  await d.rpc('claim', {agentId: 'holder', resource: 'file.js'});
  const handoff = await d.rpc('handoff_request', {from: 'requester', to: 'holder', resources: ['file.js'], reason: 'original request'});
  await d.rpc('release', {agentId: 'holder', resource: 'file.js'});
  // While the requester is live, cancellation reports nothing.
  assert.equal((await d.rpc('handoff_cancel_orphan')).cancelled, 0);
  assert.equal(d.cliJson(['handoffs']).handoffs[0].state, 'pending');
  await d.rpc('retire', {agentId: 'requester'});
  await d.rpc('leave', {agentId: 'holder'});
  assert.equal((await d.rpc('handoff_cancel_orphan')).cancelled, 1);
  const listed = d.cliJson(['handoffs']).handoffs.find(row => row.id === handoff.id);
  assert.equal(listed.state, 'cancelled');
  assert.equal((await d.rpc('handoff_cancel_orphan')).cancelled, 0, 'a second run is a no-op');
  // Claim held by successor is preserved; prune/retire obligations are explicit.
  await d.rpc('register', {agentId: 'successor', runner: 'test'});
  await d.rpc('claim', {agentId: 'successor', resource: 'file.js'});
  assert.equal((await d.rpc('claim', {agentId: 'successor', resource: 'file.js'})).agent_id, 'successor');
});

test('orphan cancellation refuses live parties and requires an existing handoff', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['requester', 'holder']) await d.rpc('register', {agentId: id, runner: 'test'});
  const handoff = await d.rpc('handoff_request', {from: 'requester', to: 'holder', resources: ['unfinished/file.js'], reason: 'review'});
  assert.equal((await d.rpc('handoff_cancel_orphan')).cancelled, 0);
  await d.rpc('handoff_respond', {id: handoff.id, responder: 'holder', accept: false});
  assert.equal(d.cliJson(['handoffs']).handoffs[0].state, 'rejected');
  // A closed handoff is never reopened by the orphan sweep.
  await d.rpc('retire', {agentId: 'requester'});
  assert.equal((await d.rpc('handoff_cancel_orphan')).cancelled, 0);
  assert.equal(d.cliJson(['handoffs']).handoffs[0].state, 'rejected');
});

test('bulk sweeps across a ledger are dry-run first and preserve obligated identities', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const id of ['holder', 'idle', 'retired']) await d.rpc('register', {agentId: id, runner: 'test'});
  await d.rpc('claim', {agentId: 'holder', resource: 'build'});
  await d.rpc('retire', {agentId: 'retired'});
  // stale sweep dry run (negative threshold makes every fresh row old enough without touching the clock).
  const dry = await d.rpc('sweep_stale', {staleMinutes: -1, retire: false, apply: false});
  assert.equal(dry.dryRun, true);
  assert.ok(dry.candidates.includes('idle'));
  assert.equal((await d.rpc('agents')).agents.find(agent => agent.agent_id === 'idle').state, 'live', 'dry run changes nothing');
  const applied = await d.rpc('sweep_stale', {staleMinutes: -1, retire: false, apply: true});
  assert.equal(applied.dryRun, false);
  assert.deepEqual(applied.candidates.sort(), ['holder', 'idle']);
  const states = Object.fromEntries((await d.rpc('agents')).agents.map(agent => [agent.agent_id, agent.state]));
  assert.equal(states.idle, 'dormant');
  assert.equal(states.holder, 'dormant');
  assert.equal(states.retired, 'retired');
  // Prune removes retired/unreferenced identities only; releasing the dormant holder's claim clears it.
  await d.rpc('release', {agentId: 'holder', resource: 'build'});
  const pruned = await d.rpc('prune');
  assert.equal(pruned.pruned, 1);
  const remaining = (await d.rpc('agents')).agents.map(agent => agent.agent_id);
  assert.ok(!remaining.includes('retired'));
});

test('stale claims and forced release are observable and audited by state', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'holder', runner: 'test'});
  await d.rpc('claim', {agentId: 'holder', resource: 'native', scope: 'machine'});
  await d.rpc('leave', {agentId: 'holder'});
  const stale = await d.rpc('stale_claims', {staleHours: 24});
  assert.equal(stale.staleClaims.length, 1);
  assert.equal(stale.staleClaims[0].agent_id, 'holder');
  assert.equal(stale.staleClaims[0].agent_state, 'dormant');
  assert.equal(stale.staleClaims[0].resource, 'native');
  // Exact release by another agent fails; forced release by an owner succeeds.
  assert.equal((await d.rpc('release', {agentId: 'other', resource: 'native', scope: 'machine'})).released, false);
  assert.equal((await d.rpc('release', {agentId: 'other', resource: 'native', scope: 'machine', force: true})).released, true);
  assert.equal((await d.rpc('stale_claims', {staleHours: 24})).staleClaims.length, 0);
  // Blocked view reports pending handoffs/escalations but no stale claims after release.
  const blocked = await d.rpc('blocked');
  assert.deepEqual(blocked.pendingHandoffs, []);
  assert.deepEqual(blocked.openEscalations, []);
});
