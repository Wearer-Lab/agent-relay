// Remote gateway path scrubbing: POSIX and Windows room roots never cross the wire.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

test('POSIX project paths are scrubbed to repo-relative paths in remote responses', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const paired = await d.postJson('/pair', {project: d.project, agentHint: 'cloud-1'});
  const pairingId = paired.data.result.pairingId;
  await d.postJson(`/pair/${pairingId}/approve`, {role: 'collaborator'});
  const token = (await (await d.http(`/pair/${pairingId}`)).json()).result.token;
  const headers = {authorization: `Bearer ${token}`};
  await d.postJson('/remote/rpc', {op: 'register', project: d.project, params: {agentId: 'cloud-1', runner: 'claude'}}, headers);
  const claimed = await d.postJson('/remote/rpc', {op: 'claim', project: d.project, params: {agentId: 'cloud-1', resource: `${d.project}/src/app.js`}}, headers);
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.ok, true);
  assert.equal(claimed.data.result.resource, './src/app.js');
  assert.equal(JSON.stringify(claimed.data).includes(d.project), false, 'the room root never appears in the response');
  // Another absolute path outside the room still has its local leading directories collapsed by scrubbing rules.
  const outside = await d.postJson('/remote/rpc', {op: 'claim', project: d.project, params: {agentId: 'cloud-1', resource: d.project.replace(/[^/]+$/u, '') + 'secret.txt'}}, headers);
  assert.equal(outside.status, 200);
  assert.equal(JSON.stringify(outside.data).includes(d.project), false);
});

test('Windows-style project roots are scrubbed consistently with forward and backslash requests', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const windowsRoot = 'D:\\a\\agent-relay\\proj';
  const paired = await d.postJson('/pair', {project: windowsRoot, agentHint: 'cloud-win'});
  const pairingId = paired.data.result.pairingId;
  await d.postJson(`/pair/${pairingId}/approve`, {role: 'collaborator'});
  const token = (await (await d.http(`/pair/${pairingId}`)).json()).result.token;
  const headers = {authorization: `Bearer ${token}`};
  await d.postJson('/remote/rpc', {op: 'register', project: windowsRoot, params: {agentId: 'cloud-win', runner: 'claude'}}, headers);
  const claimed = await d.postJson('/remote/rpc', {
    op: 'claim', project: windowsRoot,
    params: {agentId: 'cloud-win', resource: `${windowsRoot}\\src\\app.js`},
  }, headers);
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.result.resource, './src/app.js');
  assert.equal(JSON.stringify(claimed.data).includes('agent-relay'), false);
  // A forward-slash spelling of the same room root is also scrubbed.
  const claimedForward = await d.postJson('/remote/rpc', {
    op: 'claim', project: windowsRoot,
    params: {agentId: 'cloud-win', resource: `${windowsRoot.replaceAll('\\', '/')}/src/b.js`},
  }, headers);
  assert.equal(claimedForward.status, 200);
  assert.equal(claimedForward.data.result.resource, './src/b.js');
});
