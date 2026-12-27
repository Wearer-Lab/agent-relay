// A remote key works for one agent in one project, and stops when it expires.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

const caller = (d, token) => (op, params = {}, project) =>
  d.postJson('/remote/rpc', {op, params, ...(project === undefined ? {} : {project})}, {authorization: `Bearer ${token}`});

test('a key issued for an agent acts only as that agent', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-1', runner: 'test'});
  await d.rpc('register', {agentId: 'local-2', runner: 'test'});
  const issued = d.cliJson(['token-issue', '--agent', 'cloud-1', '--ttl-hours', '2']);
  assert.equal(issued.agentId, 'cloud-1');
  const hours = (Date.parse(issued.expiresAt) - Date.now()) / 3_600_000;
  assert.ok(hours > 1.9 && hours <= 2, `expires in ${hours} hours`);
  const call = caller(d, issued.token);

  // Every way of naming somebody else is refused, before and after registering.
  const asSomebodyElse = [
    ['register', {agentId: 'local-1'}],
    ['send', {from: 'local-1', to: 'local-2', body: 'x'}],
    ['inbox', {agentId: 'local-1'}],
    ['ack', {agentId: 'local-1', through: 1}],
    ['claim', {agentId: 'local-1', resource: 'src/a.js'}],
    ['claim_narrow', {agentId: 'local-1', parent: 'src', child: 'src/a.js'}],
    ['release', {agentId: 'local-1', resource: 'src/a.js'}],
    ['handoff_request', {from: 'local-1', to: 'local-2', resources: []}],
    ['handoff_respond', {responder: 'local-1', id: 'x', accept: true}],
    ['bulletin_ack', {agentId: 'local-1', revision: 1}],
    ['ask_human', {from: 'local-1', title: 't', body: 'b'}],
    ['sandbox_upsert', {spawnedBy: 'local-1', id: 's'}],
  ];
  const refuseAll = async () => {
    for (const [op, params] of asSomebodyElse) {
      assert.equal((await call(op, params)).status, 403, `${op} accepted another agent's name`);
    }
  };
  await refuseAll();
  assert.equal((await call('register', {agentId: 'cloud-1', runner: 'claude'})).status, 200);
  await refuseAll();

  // A call that names nobody is made as the key's own agent.
  const sent = await call('send', {to: 'local-1', body: 'hello'});
  assert.equal(sent.data.result.message.from_agent, 'cloud-1');
  assert.equal((await call('claim', {resource: 'src/mine.js'})).data.result.agent_id, 'cloud-1');
  // A claim on the whole machine reaches past the project.
  assert.equal((await call('claim', {resource: 'build', scope: 'machine'})).status, 403);

  // History holds the agent's own conversations and the broadcasts, never what others said to each other.
  await d.rpc('send', {from: 'local-1', to: 'local-2', body: 'between us'});
  await d.rpc('send', {from: 'local-1', to: 'cloud-1', body: 'to you'});
  await d.rpc('send', {from: 'local-1', to: '*', body: 'to everyone'});
  const history = await call('history', {visibleTo: 'local-2', visible_to: 'local-2'});
  assert.deepEqual(history.data.result.messages.map(m => m.body).sort(), ['hello', 'to everyone', 'to you']);
});

test('a key works in the project it was issued for and in no other', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const {token} = d.cliJson(['token-issue', '--agent', 'cloud-1']);
  const call = caller(d, token);
  for (const own of [undefined, '.', d.project, `${d.project}/`]) {
    assert.equal((await call('agents', {}, own)).status, 200, `own project as ${own}`);
  }
  const elsewhere = await call('agents', {}, `${d.project}-other`);
  assert.equal(elsewhere.status, 403);
  assert.match(elsewhere.data.error.message, /bound to one room/);
  assert.equal(JSON.stringify(elsewhere.data).includes(d.project), false);

  await call('register', {runner: 'claude'});
  const here = await d.rpc('agents');
  assert.deepEqual(here.agents.map(a => a.agent_id), ['cloud-1']);
});

test('a key without an agent can only read until it registers, and cannot take a local name', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-1', runner: 'test'});
  const call = caller(d, d.cliJson(['token-issue']).token);
  assert.equal((await call('agents')).status, 200);
  assert.equal((await call('send', {from: 'cloud-1', to: '*', body: 'x'})).status, 403);
  assert.equal((await call('work_upsert', {title: 'x'})).status, 403);
  const taken = await call('register', {agentId: 'local-1'});
  assert.equal(taken.status, 403);
  assert.match(taken.data.error.message, /IDENTITY_TAKEOVER/);
  assert.equal((await call('register', {agentId: 'cloud-1'})).status, 200);
  assert.equal((await call('send', {from: 'cloud-1', to: '*', body: 'x'})).status, 200);
});

test('a message id, an error and a sandbox tell a remote agent nothing about others', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-1', runner: 'test'});
  await d.rpc('send', {from: 'local-1', to: 'local-2', body: 'private', messageId: 'known-id'});
  await d.rpc('claim', {agentId: 'local-1', resource: `${d.project}/src/a.js`});
  await d.rpc('sandbox_upsert', {id: 's1', spawnedBy: 'local-1'});
  const call = caller(d, d.cliJson(['token-issue', '--agent', 'cloud-1']).token);
  await call('register', {runner: 'claude'});
  for (const to of ['*', 'local-2']) {
    const copy = await call('send', {to, body: 'x', messageId: 'known-id'});
    assert.equal(copy.data.ok, false);
    assert.ok(!JSON.stringify(copy.data).includes('private'));
  }
  const held = await call('claim', {resource: `${d.project}/src`});
  assert.equal(held.data.ok, false);
  assert.ok(!JSON.stringify(held.data).toLowerCase().includes(d.project.replaceAll('\\', '/').toLowerCase()), JSON.stringify(held.data));
  assert.equal((await call('sandbox_upsert', {id: 's1', endpointUrl: 'https://cloud-1.example'})).data.ok, false);
  assert.equal((await call('sandbox_upsert', {id: 's2'})).data.ok, true);
  assert.throws(() => d.cliJson(['token-issue', '--role', 'Observer']));
});

test('a handoff is answered once, by its recipient, with a clear yes or no', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-1', runner: 'test'});
  const call = caller(d, d.cliJson(['token-issue', '--agent', 'cloud-1']).token);
  await call('register', {runner: 'claude'});
  await d.rpc('claim', {agentId: 'local-1', resource: 'src/a.js'});
  const {id} = await d.rpc('handoff_request', {from: 'local-1', to: 'cloud-1', resources: ['src/a.js']});
  assert.deepEqual((await call('handoff_list')).data.result.handoffs.map(h => h.id), [id]);
  assert.equal((await call('handoff_respond', {id, accept: 'true'})).data.ok, false);
  assert.equal((await call('handoff_respond', {id, accept: true})).data.result.state, 'accepted');
});

test('an observer key reads and never writes', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const call = caller(d, d.cliJson(['token-issue', '--role', 'observer', '--agent', 'watcher']).token);
  assert.equal((await call('agents')).status, 200);
  for (const op of ['register', 'send', 'claim', 'work_upsert']) {
    assert.equal((await call(op, {})).status, 403, op);
  }
});
