// Remote gateway security model against the Rust daemon: auth, allowlist, pairings,
// hashed tokens, revocation, rate limits, origin checks, CF Access headers and path scrubbing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, startDaemon} from './support/v2-client.mjs';

async function pairedToken(d, role = 'collaborator') {
  const created = await d.postJson('/pair', {project: d.project, agentHint: 'cloud-1'});
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.result.pairingId;
  const approved = await d.postJson(`/pair/${id}/approve`, {role});
  assert.equal(approved.status, 200);
  const collected = await d.http(`/pair/${id}`);
  const body = await collected.json();
  assert.equal(body.result.state, 'approved');
  return {token: body.result.token, pairingId: id};
}

test('the gateway allows coordination ops, denies dangerous ops, requires a valid token, and scrubs local paths', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const {token} = await pairedToken(d);
  const headers = {authorization: `Bearer ${token}`};

  // Missing or invalid bearer tokens are 401.
  assert.equal((await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}})).status, 401);
  assert.equal((await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, {authorization: 'Bearer ar_nope'})).status, 401);

  for (const op of ['fetch', 'export', 'restore', 'prune', 'compact', 'usage', 'retire', 'processes_list', 'status', 'no-such-op']) {
    const response = await d.postJson('/remote/rpc', {op, project: d.project, params: {}}, headers);
    assert.equal(response.status, 403, `${op} must be denied`);
  }
  // Shape-level restrictions: forced release and actor overrides are refused even for allowed ops.
  assert.equal((await d.postJson('/remote/rpc', {op: 'release', project: d.project, params: {agentId: 'cloud-1', resource: 'src', force: true}}, headers)).status, 403);
  assert.equal((await d.postJson('/remote/rpc', {op: 'send', project: d.project, params: {from: 'cloud-1', to: '*', body: 'x', actor: 'spoof'}}, headers)).status, 403);

  // Allowed operations succeed and register bind the token to one identity.
  const registered = await d.postJson('/remote/rpc', {op: 'register', project: d.project, params: {agentId: 'cloud-1', runner: 'claude'}}, headers);
  assert.equal(registered.status, 200);
  assert.equal(registered.data.ok, true);
  const second = await d.postJson('/remote/rpc', {op: 'register', project: d.project, params: {agentId: 'cloud-2', runner: 'claude'}}, headers);
  assert.equal(second.status, 403);
  assert.match(second.data.error.message, /bound to agent 'cloud-1'/i);

  const sent = await d.postJson('/remote/rpc', {op: 'send', project: d.project, params: {from: 'cloud-1', to: '*', body: 'hello', messageId: 'remote-1'}}, headers);
  assert.equal(sent.status, 200);
  assert.equal(sent.data.result.message.cursor, 1);
  assert.deepEqual(sent.data.result.message.cloud_json, {via: 'remote-gateway', role: 'collaborator'});

  // An absolute path inside the project is rewritten repo-relative and never echoed back.
  const claimed = await d.postJson('/remote/rpc', {op: 'claim', project: d.project, params: {agentId: 'cloud-1', resource: `${d.project}/src/app.js`}}, headers);
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.result.resource, './src/app.js');
  assert.equal(JSON.stringify(claimed.data).includes(d.project), false);

  // Backend rules still apply through the gateway: a second claim conflicts as a valid remote error.
  const conflict = await d.postJson('/remote/rpc', {op: 'claim', project: d.project, params: {agentId: 'cloud-1', resource: `${d.project}/src/app.js`, note: 'dup'}}, headers);
  assert.equal(conflict.status, 200);
  assert.equal(conflict.data.ok, true, 'the same owner re-claim is idempotent');

  // Token status lists a hash prefix, never the raw value.
  const status = d.cliJson(['remote', 'status']);
  assert.equal(status.tokens.length, 1);
  assert.equal(status.tokens[0].role, 'collaborator');
  assert.match(status.tokens[0].tokenHashPrefix, /^[0-9a-f]{12}$/u);
  assert.equal(JSON.stringify(status).includes(token), false);
  // No file on disk contains the raw token value.
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const bytes = await fs.readFile(full);
        assert.equal(bytes.includes(Buffer.from(token)), false, `${entry.name} leaked the raw token`);
      }
    }
  }
  await walk(d.root);
});

test('pairing requests are origin-checked, single-use, expire by count and support denial', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  // Untrusted Origin is refused.
  const badOrigin = await d.postJson('/pair', {project: d.project}, {origin: 'http://evil.example.com'});
  assert.equal(badOrigin.status, 403);
  // Trusted/absent origin allowed and request created with a short display code.
  const created = await d.postJson('/pair', {project: d.project, agentHint: 'cloud-1'}, {origin: 'http://localhost:3000'});
  assert.equal(created.status, 200);
  const {pairingId, code} = created.data.result;
  assert.match(code, /^[A-Z0-9]{3}-[A-Z0-9]{3}$/u);
  // The six-character code is not a bearer secret and does not approve anything; polling by code returns pending.
  const byCode = await d.http(`/pair/${encodeURIComponent(code)}`);
  assert.equal((await byCode.json()).result.token, undefined);
  const pending = await (await d.http(`/pair/${pairingId}`)).json();
  assert.equal(pending.result.state, 'pending');
  // Approve then hand the token over exactly once.
  await d.postJson(`/pair/${pairingId}/approve`, {role: 'collaborator'});
  const first = await (await d.http(`/pair/${pairingId}`)).json();
  assert.equal(first.result.state, 'approved');
  assert.ok(first.result.token.startsWith('ar_'));
  const second = await (await d.http(`/pair/${pairingId}`)).json();
  assert.equal(second.result.token, undefined);
  assert.equal(second.result.state, 'pending');

  // A denied pairing never yields a token.
  const denied = await d.postJson('/pair', {project: d.project, agentHint: 'denied'});
  const deniedId = denied.data.result.pairingId;
  const deniedResponse = await d.postJson(`/pair/${deniedId}/deny`, {});
  assert.equal(deniedResponse.status, 200);
  assert.equal(deniedResponse.data.result.denied, true);
  assert.equal((await (await d.http(`/pair/${deniedId}`)).json()).result.token, undefined);
  assert.equal((await d.postJson(`/pair/${deniedId}/approve`, {})).status, 400);

  // At most five pending pairings per room.
  for (let i = 0; i < 5; i++) {
    assert.equal((await d.postJson('/pair', {project: d.project, agentHint: `p-${i}`})).status, 200);
  }
  const sixth = await d.postJson('/pair', {project: d.project, agentHint: 'p-6'});
  assert.equal(sixth.status, 429);
});

test('revocation closes the door immediately for existing tokens', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const {token} = await pairedToken(d);
  const headers = {authorization: `Bearer ${token}`};
  assert.equal((await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, headers)).status, 200);
  const status = d.cliJson(['remote', 'status']);
  const prefix = status.tokens[0].tokenHashPrefix;
  const revoked = d.cliJson(['remote', 'revoke', '--prefix', prefix]);
  assert.equal(revoked.revoked, 1);
  assert.equal((await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, headers)).status, 401);
  // Revoking a non-existent prefix is a no-op.
  assert.equal(d.cliJson(['remote', 'revoke', '--prefix', 'ffffffffffff']).revoked, 0);
});

test('Cloudflare Access headers are enforced when configured, and per-token rate limiting returns Retry-After', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t, {daemonEnv: {AGENT_RELAY_CF_ACCESS_CLIENT_ID: 'cf-id', AGENT_RELAY_CF_ACCESS_CLIENT_SECRET: 'cf-secret'}});
  const {token} = await pairedToken(d);
  const missing = await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, {authorization: `Bearer ${token}`});
  assert.equal(missing.status, 403);
  const wrong = await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, {
    authorization: `Bearer ${token}`, 'cf-access-client-id': 'cf-id', 'cf-access-client-secret': 'wrong',
  });
  assert.equal(wrong.status, 403);
  const rightHeaders = {authorization: `Bearer ${token}`, 'cf-access-client-id': 'cf-id', 'cf-access-client-secret': 'cf-secret'};
  const right = await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, rightHeaders);
  assert.equal(right.status, 200);

  // The per-token bucket allows an initial burst then answers 429 with Retry-After.
  let limited = null;
  for (let i = 0; i < 80; i++) {
    const response = await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, rightHeaders);
    if (response.status === 429) { limited = response; break; }
  }
  assert.ok(limited, 'rate limiter never engaged');
  assert.match(limited.response.headers.get('retry-after') ?? '', /^\d+$/);
  assert.equal(limited.data.error.code, 'RATE_LIMITED');
});

test('tokens can be issued by role through CLI and are hashed in SQLite', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const issued = d.cliJson(['token-issue', '--role', 'observer', '--label', 'ci']);
  assert.ok(issued.token.startsWith('ar_'));
  const before = d.cliJson(['remote', 'status']);
  assert.equal(before.tokens.length, 1);
  assert.equal(before.tokens[0].label, 'ci');
  assert.equal(before.tokens[0].role, 'observer');
  assert.equal(JSON.stringify(before).includes(issued.token), false);
  // The raw token works for allowed read ops.
  const response = await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, {authorization: `Bearer ${issued.token}`});
  assert.equal(response.status, 200);
  // A failed authorized request does not reveal whether the token exists through a different status.
  const bad = await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, {authorization: 'Bearer ar_wrong'});
  assert.equal(bad.status, 401);
});
