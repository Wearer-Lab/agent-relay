// Codex bridge diagnostics and MCP Codex tool through the Rust binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, runCli, socketPath, startDaemon, startMcp, tempDir} from './support/v2-client.mjs';

test('diagnose-codex reports a missing socket as ENOENT with next steps and an existing socket as ok', {skip: SKIP_NO_BIN}, async t => {
  const dir = await tempDir(t, 'relay-codex-');
  const missing = path.join(dir, 'absent.sock');
  const report = cliJson(['diagnose-codex', '--socket', missing]);
  assert.equal(report.ok, false);
  assert.equal(report.socket, missing);
  assert.equal(report.errorCategory, 'ENOENT');
  assert.ok(Array.isArray(report.nextSteps));
  assert.ok(report.nextSteps.some(step => /relay_attach_codex/.test(step)));

  const server = net.createServer();
  const sock = socketPath(path.join(dir, 'present.sock'));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const present = cliJson(['diagnose-codex', '--socket', sock]);
  assert.equal(present.ok, true);
  assert.equal(present.errorCategory, null);
});

test('MCP relay_attach_codex reports the native tokio-tungstenite bridge and validates attached metadata', {skip: SKIP_NO_BIN}, async t => {
  const daemon = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: daemon.dbPath, udsPath: daemon.udsPath, project: daemon.project});
  const init = await mcp.request('initialize');
  assert.equal(init.serverInfo.name, 'agent-relay-v2');
  const metadata = await mcp.callTool('relay_attach_codex', {threadId: 'thread-1'});
  assert.equal(metadata.ok, true);
  assert.equal(metadata.bridge, 'tokio-tungstenite');
  assert.equal(metadata.attached, false);
  assert.equal(metadata.roomId.length > 0, true);
  assert.equal(metadata.threadId, 'thread-1');
  const withWs = await mcp.callTool('relay_attach_codex', {threadId: 'thread-2', wsUrl: 'ws://127.0.0.1:1'});
  assert.equal(withWs.attached, true);
  assert.equal(withWs.wsUrl, 'ws://127.0.0.1:1');
  const tools = (await mcp.request('tools/list')).tools;
  assert.ok(tools.some(tool => tool.name === 'relay_attach_codex'));
});

test('CLI reconcile marks a delivered cursor adapter and remains idempotent', {skip: SKIP_NO_BIN}, async t => {
  const dir = await tempDir(t, 'relay-codex-reconcile-');
  const project = path.join(dir, 'project');
  await fs.mkdir(project);
  const db = path.join(dir, 'relay.db');
  const uds = path.join(dir, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  cliJson([...base, 'register', 'a', '--runner', 'codex']);
  cliJson([...base, 'register', 'b', '--runner', 'codex']);
  const sent = cliJson([...base, 'send', '--from', 'a', '--to', 'b', '--message-id', 'm1', 'hello']);
  const first = cliJson([...base, 'reconcile', '--cursor', String(sent.cursor), '--agent', 'b', '--adapter', 'codex-reconciled-missing']);
  assert.equal(first.marker, 'codex-reconciled-missing');
  const again = cliJson([...base, 'reconcile', '--cursor', String(sent.cursor), '--agent', 'b', '--adapter', 'codex-reconciled-missing']);
  assert.equal(again.marker, 'codex-reconciled-missing');
  const receipt = cliJson([...base, 'receipt', String(sent.cursor)]);
  assert.equal(receipt.recipients[0].acked_at, null, 'reconcile never auto-acknowledges');
  const invalid = runCli([...base, 'reconcile', '--cursor', 'not-a-number', '--agent', 'b']);
  assert.notEqual(invalid.status, 0);
});
