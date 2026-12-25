// End-to-end remote pairing, gateway use, token lifecycle, artifact plans and daemon boundaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, freePort, runCli, startDaemon, tempDir} from './support/v2-client.mjs';

async function pairAndCollect(d) {
  const created = await d.postJson('/pair', {project: d.project, agentHint: 'cloud-1'});
  assert.equal(created.status, 200);
  const pairingId = created.data.result.pairingId;
  await d.postJson(`/pair/${pairingId}/approve`, {role: 'collaborator'});
  const collected = await (await d.http(`/pair/${pairingId}`)).json();
  assert.equal(collected.result.state, 'approved');
  assert.ok(collected.result.token.startsWith('ar_'));
  return {pairingId, token: collected.result.token};
}

test('pairing round trip hands a working token to the cloud agent and the token is single-use', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-1', runner: 'codex'});
  const {pairingId, token} = await pairAndCollect(d);
  const headers = {authorization: `Bearer ${token}`};
  const reg = await d.postJson('/remote/rpc', {op: 'register', project: d.project, params: {agentId: 'cloud-1', runner: 'claude'}}, headers);
  assert.equal(reg.status, 200);
  assert.equal(reg.data.result.agent_id, 'cloud-1');
  const sent = await d.postJson('/remote/rpc', {op: 'send', project: d.project, params: {from: 'cloud-1', to: 'local-1', body: 'hello from cloud', messageId: 'cloud-msg'}}, headers);
  assert.equal(sent.status, 200);
  assert.equal(sent.data.result.message.cloud_json.via, 'remote-gateway');
  const localInbox = await d.rpc('inbox', {agentId: 'local-1'});
  assert.equal(localInbox.messages.length, 1);
  assert.equal(localInbox.messages[0].body, 'hello from cloud');
  // A second polling of the pairing id does not hand the token over again.
  const second = await (await d.http(`/pair/${pairingId}`)).json();
  assert.equal(second.result.token, undefined);
  // The room comes from the request in /remote/rpc and tokens are scoped in SQLite; token status persists room id.
  const status = d.cliJson(['remote', 'status']);
  assert.equal(status.tokens[0].tokenHashPrefix.length, 12);
  assert.equal(status.tokens[0].agentId, 'cloud-1');
  // The pairing code and raw token are never stored in plaintext.
  async function scan(dir) {
    for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await scan(full);
      else if (entry.isFile()) {
        const bytes = await fs.readFile(full);
        assert.equal(bytes.includes(Buffer.from(token)), false, `${full} contains raw token`);
      }
    }
  }
  await scan(d.root);
});

test('the whole story works through a local proxy/tunnel equivalent and revokes cleanly', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-1', runner: 'codex'});
  // A local forwarding proxy stands in for a tunnel: requests hit another origin and reach the daemon.
  const http = await import('node:http');
  const proxy = http.createServer((req, res) => {
    const upstream = http.request({host: '127.0.0.1', port: d.port, method: req.method, path: req.url, headers: {...req.headers, host: d.host}}, incoming => {
      res.writeHead(incoming.statusCode ?? 502, incoming.headers);
      incoming.pipe(res);
    });
    upstream.on('error', () => { res.writeHead(502); res.end('proxy error'); });
    req.pipe(upstream);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const publicUrl = `http://127.0.0.1:${proxy.address().port}`;
  assert.notEqual(publicUrl, d.baseUrl);
  const created = await fetch(`${publicUrl}/pair`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({project: d.project, agentHint: 'cloud-1'})}).then(r => r.json());
  const pairingId = created.result.pairingId;
  await fetch(`${publicUrl}/pair/${pairingId}/approve`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({role: 'collaborator'})});
  const collected = await fetch(`${publicUrl}/pair/${pairingId}`).then(r => r.json());
  const token = collected.result.token;
  const through = (op, params = {}) => fetch(`${publicUrl}/remote/rpc`, {
    method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
    body: JSON.stringify({op, project: d.project, params}),
  });
  const reg = await (await through('register', {agentId: 'cloud-1', runner: 'claude'})).json();
  assert.equal(reg.ok, true);
  const send = await (await through('send', {from: 'cloud-1', to: 'local-1', body: 'via tunnel', messageId: 'tunnel-1'})).json();
  assert.equal(send.ok, true);
  await d.rpc('send', {from: 'local-1', to: 'cloud-1', body: 'back', messageId: 'local-2'});
  const inbox = await (await through('inbox', {agentId: 'cloud-1'})).json();
  assert.equal(inbox.result.messages[0].body, 'back');
  const claim = await (await through('claim', {agentId: 'cloud-1', resource: `${d.project}/src/app.js`})).json();
  assert.equal(claim.result.resource, './src/app.js');
  // Revoking via CLI cuts the token off at once.
  const prefix = d.cliJson(['remote', 'status']).tokens[0].tokenHashPrefix;
  assert.equal(d.cliJson(['remote', 'revoke', '--prefix', prefix]).revoked, 1);
  const after = await through('agents');
  assert.equal(after.status, 401);
});

test('hosted relay artifacts are generated locally and never deploy or contain token values', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-remote-host-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  const plan = cliJson([...base, 'remote', 'host', '--hostname', 'relay.example', '--port', '47820']);
  const serialized = JSON.stringify(plan);
  assert.match(plan.dockerCompose, /agent-relay/);
  assert.match(plan.systemdUnit, /daemon --http 127\.0\.0\.1:47820/);
  assert.match(plan.cloudflared, /relay\.example/);
  assert.equal(serialized.includes('eyJ'), false, 'no bearer token material in generated artifacts');
  const persisted = cliJson([...base, 'remote', 'persist', '--port', '47820']);
  assert.match(persisted.linuxSystemdUnit, /ExecStart=/);
  assert.match(persisted.macosLaunchdPlist, /com\.wearer-lab\.agent-relay/);
  assert.match(persisted.windowsTaskCommand, /AgentRelayV2/);
  // `remote add` stores an alias in fleet settings, never writing into the repo.
  const added = cliJson([...base, 'remote', 'add', '--alias', 'repo-alias', '--path', project]);
  assert.equal(added.ok, true);
  await assert.rejects(fs.stat(path.join(project, '.mcp.json')), {code: 'ENOENT'});
  assert.equal(cliJson([...base, 'remote', 'status']).remoteSettings['remote_room:repo-alias'].path, project);
});

test('a cloud agent cannot take over a local identity session and forced local registrations are explicit', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'local-codex-1', runner: 'codex', sessionId: 'local-session'});
  const takeover = await d.request('register', {agentId: 'local-codex-1', runner: 'claude', sessionId: 'cloud-session'});
  assert.equal(takeover.ok, false);
  assert.equal(takeover.error.code, 'INVALID_INPUT');
  assert.match(takeover.error.message, /SESSION_CONFLICT|bound to another active session/i);
  const forced = await d.rpc('register', {agentId: 'local-codex-1', runner: 'claude', sessionId: 'cloud-session', force: true});
  assert.equal(forced.session_id, 'cloud-session');
  const listed = (await d.rpc('agents')).agents.filter(agent => agent.agent_id === 'local-codex-1');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].runner, 'claude');
});

test('control mode enables explicit human actions only when started with --control', {skip: SKIP_NO_BIN}, async t => {
  const readonly = await startDaemon(t);
  const denied = await readonly.postJson('/api/v1/control/nudge', {to: '*', body: 'hello'});
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error.code, 'READ_ONLY');

  const controlled = await startDaemon(t, {control: true});
  await controlled.rpc('register', {agentId: 'worker', runner: 'codex'});
  const nudged = await controlled.postJson('/api/v1/control/nudge', {project: controlled.project, to: 'worker', body: 'Please continue'});
  assert.equal(nudged.status, 200);
  assert.equal(nudged.data.ok, true);
  assert.equal(nudged.data.result.message.body, 'Please continue');
  assert.equal((await controlled.rpc('inbox', {agentId: 'worker'})).messages.length, 1);
  const human = await controlled.rpc('ask_human', {from: 'worker', urgency: 'decision', title: 'Proceed?', body: 'ok?'});
  const responded = await controlled.postJson('/api/v1/control/respond-human', {id: human.id, respondedBy: 'serge', response: 'yes'});
  assert.equal(responded.status, 200);
  assert.equal(responded.data.ok, true);
  const resolved = (await controlled.rpc('human_inbox', {onlyOpen: false})).escalations.find(row => row.id === human.id);
  assert.equal(resolved.response_text, 'yes');
});
