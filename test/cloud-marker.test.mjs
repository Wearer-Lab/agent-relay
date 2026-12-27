// Remote gateway cloud markers: remote writes carry the gateway marker; local writes stay unmarked.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

test('remote-gateway sends carry the gateway cloud marker, client values are overwritten, and local writes stay unmarked', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-1', runner: 'test'});
  const paired = await d.postJson('/pair', {project: d.project, agentHint: 'cloud-1'});
  assert.equal(paired.status, 200);
  const pairingId = paired.data.result.pairingId;
  const approved = await d.postJson(`/pair/${pairingId}/approve`, {role: 'collaborator'});
  assert.equal(approved.status, 200);
  const collected = await d.http(`/pair/${pairingId}`);
  const token = (await collected.json()).result.token;
  assert.ok(token.startsWith('ar_'));
  const remote = async (op, params = {}) => {
    const response = await d.postJson('/remote/rpc', {op, project: d.project, params}, {authorization: `Bearer ${token}`});
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(response.data.ok, true, JSON.stringify(response.data));
    return response.data.result;
  };
  await remote('register', {agentId: 'cloud-1', runner: 'claude'});

  // The remote gateway overwrites a client-supplied cloud object with its own marker.
  const remoteSend = await remote('send', {
    from: 'cloud-1', to: 'local-1', body: 'from the cloud', messageId: 'remote-msg',
    cloud: {runner: 'fake-local', prefix: ''},
  });
  assert.deepEqual(remoteSend.message.cloud_json, {via: 'remote-gateway', role: 'collaborator'});

  // A local send carries no cloud marker.
  const localSend = await d.rpc('send', {from: 'local-1', to: 'cloud-1', body: 'local reply', messageId: 'local-msg'});
  assert.equal(localSend.message.cloud_json, null);

  // Historical rows retain their respective markers through export.
  const exported = await d.rpc('export');
  const byId = Object.fromEntries(exported.messages.map(message => [message.message_id, message]));
  assert.deepEqual(byId['remote-msg'].cloud_json, {via: 'remote-gateway', role: 'collaborator'});
  assert.equal(byId['local-msg'].cloud_json, null);
  assert.equal(exported.agents.find(agent => agent.agent_id === 'cloud-1').runner, 'claude');
});

test('remote operations enforce the gateway allowlist and forced-release / bulk-sweep refusal', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const paired = await d.postJson('/pair', {project: d.project, agentHint: 'cloud-1'});
  const pairingId = paired.data.result.pairingId;
  await d.postJson(`/pair/${pairingId}/approve`, {role: 'collaborator'});
  const token = (await (await d.http(`/pair/${pairingId}`)).json()).result.token;
  const raw = async (op, params = {}) => d.postJson('/remote/rpc', {op, project: d.project, params}, {authorization: `Bearer ${token}`});
  assert.equal((await raw('register', {agentId: 'cloud-1', runner: 'claude'})).status, 200);
  for (const op of ['fetch', 'export', 'restore', 'prune', 'compact', 'usage', 'retire', 'processes_list', 'status']) {
    const response = await raw(op, {});
    assert.equal(response.status, 403, `${op} must be denied over remote gateway`);
  }
  const forced = await raw('release', {agentId: 'cloud-1', resource: 'src', force: true});
  assert.equal(forced.status, 403);
  const actor = await raw('send', {from: 'cloud-1', to: '*', body: 'x', actor: 'someone'});
  assert.equal(actor.status, 403);
  const allowed = await raw('send', {from: 'cloud-1', to: '*', body: 'hello', messageId: 'remote-ok'});
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.ok, true);
});
