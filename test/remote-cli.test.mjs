// Remote CLI management commands against the Rust binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, runCli, startDaemon, tempDir} from './support/v2-client.mjs';

test('help lists remote commands and remote status reports an idle instance', {skip: SKIP_NO_BIN}, async t => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /remote/);
  const root = await tempDir(t, 'relay-remote-cli-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const status = cliJson(['--db', db, '--uds', uds, '--project', project, 'remote', 'status']);
  assert.equal(status.udsExists, false);
  assert.deepEqual(status.pairings, []);
  assert.deepEqual(status.tokens, []);
  assert.deepEqual(status.remoteSettings, {});
  assert.equal(typeof status.roomId, 'string');
});

test('CLI approve/deny/revoke drive the persisted pairing and token store', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const created = await d.postJson('/pair', {project: d.project, agentHint: 'cloud-1'});
  const pairingId = created.data.result.pairingId;
  const approved = d.cliJson(['remote', 'approve', '--id', pairingId, '--role', 'collaborator']);
  assert.equal(approved.approved, true);
  assert.equal(approved.pairingId, pairingId);
  assert.ok(approved.token.startsWith('ar_'));
  // The CLI-issued token is verified by the already-running daemon from the same SQLite store.
  const used = await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, {authorization: `Bearer ${approved.token}`});
  assert.equal(used.status, 200);
  const status = d.cliJson(['remote', 'status']);
  const token = status.tokens[0];
  assert.equal(token.role, 'collaborator');
  assert.equal(token.agentId, null);
  const revoked = d.cliJson(['remote', 'revoke', '--prefix', token.tokenHashPrefix]);
  assert.equal(revoked.revoked, 1);
  assert.equal((await d.postJson('/remote/rpc', {op: 'agents', project: d.project, params: {}}, {authorization: `Bearer ${approved.token}`})).status, 401);

  const denyCreated = await d.postJson('/pair', {project: d.project, agentHint: 'denied'});
  const denied = d.cliJson(['remote', 'deny', '--id', denyCreated.data.result.pairingId]);
  assert.equal(denied.denied, true);
  // A denied pairing cannot later be approved.
  const late = runCli(['--db', d.dbPath, '--uds', d.udsPath, '--project', d.project, 'remote', 'approve', '--id', denyCreated.data.result.pairingId]);
  assert.notEqual(late.status, 0);
  assert.match(late.stderr, /expired|handled|not found/i);
  const known = d.cliJson(['remote', 'status']).pairings.find(row => row.id === denyCreated.data.result.pairingId);
  assert.equal(known.state, 'denied');
});

test('remote on/off, add/room-add, host, persist, dashboard and access report structured data', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-remote-ops-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];

  const on = cliJson([...base, 'remote', 'on', '--hostname', 'relay.example', '--port', '47820']);
  assert.equal(on.ok, true);
  assert.equal(on.remoteEnabled, true);
  assert.equal(on.hostname, 'relay.example');
  assert.equal(on.localPort, 47820);
  assert.equal(on.dashboardUrl, 'http://127.0.0.1:47820/');
  const statusOn = cliJson([...base, 'remote', 'status']);
  assert.equal(statusOn.remoteSettings.remote_enabled, true);
  assert.equal(statusOn.remoteSettings.remote_hostname, 'relay.example');
  const off = cliJson([...base, 'remote', 'off']);
  assert.equal(off.remoteEnabled, false);
  assert.equal(cliJson([...base, 'remote', 'status']).remoteSettings.remote_enabled, false);

  const added = cliJson([...base, 'remote', 'add', '--alias', 'ops', '--path', other]);
  assert.equal(added.ok, true);
  assert.equal(added.alias, 'ops');
  assert.equal(added.path, other);
  const roomAdded = cliJson([...base, 'remote', 'room-add', '--alias', 'second', '--path', other]);
  assert.equal(roomAdded.ok, true);
  assert.equal(roomAdded.alias, 'second');
  assert.equal(cliJson([...base, 'remote', 'status']).remoteSettings['remote_room:ops'].alias, 'ops');

  const host = cliJson([...base, 'remote', 'host', '--hostname', 'relay.example', '--port', '47820']);
  assert.match(host.cloudflared, /cloudflared tunnel/);
  assert.match(host.dockerCompose, /agent-relay/);
  assert.match(host.systemdUnit, /ExecStart=.*daemon --http 127\.0\.0\.1:47820/);
  assert.match(host.systemdUnit, /AGENT_RELAY_GATEWAY_PORT=47821/);
  assert.match(host.dockerCompose, /AGENT_RELAY_GATEWAY_PORT: "47821"/);
  const persist = cliJson([...base, 'remote', 'persist', '--port', '47820']);
  assert.match(persist.linuxSystemdUnit, /daemon --http 127\.0\.0\.1:47820/);
  assert.match(persist.macosLaunchdPlist, /agent-relay/);
  assert.match(persist.windowsTaskCommand, /schtasks/);

  const dash = cliJson([...base, 'remote', 'dashboard', '--port', '47820']);
  assert.equal(dash.dashboardUrl, 'http://127.0.0.1:47820/');
  assert.equal(dash.pwaUrl, 'http://127.0.0.1:47820/pwa');
  const access = cliJson([...base, 'remote', 'access']);
  assert.equal(access.cloudflareAccessConfigured, false);
  assert.deepEqual(access.requiredEnvVars, ['AGENT_RELAY_CF_ACCESS_CLIENT_ID', 'AGENT_RELAY_CF_ACCESS_CLIENT_SECRET']);
});

test('remote test probes the configured health endpoint and reports failures structurally', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-remote-test-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  const d = await startDaemon(t);
  const ok = cliJson([...base, '--url', d.baseUrl, 'remote', 'test']);
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  assert.equal(ok.url, `${d.baseUrl}/health`);
  const down = cliJson([...base, '--url', 'http://127.0.0.1:1', 'remote', 'test']);
  assert.equal(down.ok, false);
  assert.equal(typeof down.error, 'string');
  assert.equal(down.url, 'http://127.0.0.1:1/health');
});

test('remote CLI rejects unknown actions and missing required arguments', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-remote-invalid-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const base = ['--db', path.join(root, 'relay.db'), '--uds', path.join(root, 'relay.sock'), '--project', project];
  const bad = runCli([...base, 'remote', 'definitely-not-an-action']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown remote action/);
  const missingId = runCli([...base, 'remote', 'revoke']);
  assert.notEqual(missingId.status, 0);
  assert.match(missingId.stderr, /--prefix/);
  const missingApprove = runCli([...base, 'remote', 'approve']);
  assert.notEqual(missingApprove.status, 0);
  assert.match(missingApprove.stderr, /--id/);
});
