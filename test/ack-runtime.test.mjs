// Daemon lifecycle and auto-spawn without the retired Node runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, freePort, runCli, sleep, startDaemon, tempDir, waitForHealth} from './support/v2-client.mjs';

test('--auto-spawn starts a background Rust daemon on an isolated database and records its pid', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-autospawn-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'data', 'relay.db');
  const uds = path.join(root, 'data', 'relay.sock');
  const result = runCli(['--db', db, '--uds', uds, '--project', project, '--auto-spawn', 'send', '--from', 'a', '--to', 'b', '--message-id', 'auto-1', 'hello auto'], {timeout: 15000});
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.rpc.ok, true);
  assert.equal(parsed.rpc.result.message.body, 'hello auto');
  assert.equal(parsed.attachment, null);
  // The spawned daemon left its pid file and is running.
  const pidFile = path.join(path.dirname(db), 'daemon.pid');
  const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
  assert.ok(pid > 0);
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, true, 'auto-spawned daemon is alive');
  t.after(() => { try { process.kill(pid, 'SIGTERM'); } catch {} });
  // It can be queried and stopped cleanly through a second CLI call over the same database.
  const inbox = cliJson(['--db', db, '--uds', uds, '--project', project, 'inbox', 'b']);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].body, 'hello auto');
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); await sleep(20); } catch { break; }
  }
});

test('daemon foreground announces its listener and PID, and stop is a safe no-op with nothing running', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  // stderr and the HTTP response are different descriptors; wait briefly for the
  // listener line to arrive on slower Windows runners before asserting.
  for (let i = 0; i < 100 && !d.stderr().includes('Agent Relay listening on'); i++) await sleep(20);
  assert.match(d.stderr(), /Agent Relay listening on/);
  assert.equal(d.stderr().includes('pid=' + d.proc.pid), true);
  await d.stop();
  const emptyRoot = await tempDir(t, 'relay-stop-empty-');
  const stopped = runCli(['--db', path.join(emptyRoot, 'relay.db'), '--uds', path.join(emptyRoot, 'relay.sock'), '--project', emptyRoot, 'stop', '--http', `127.0.0.1:${await freePort()}`]);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /No running Agent Relay daemon found/);
});

test('launch registers an agent and reports the native dashboard URL without spawning a Node process', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-launch-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const port = await freePort();
  const launched = cliJson(['--db', db, '--uds', uds, '--project', project, 'launch', 'worker-1', '--role', 'worker', '--runner', 'codex', '--http', `127.0.0.1:${port}`]);
  assert.equal(launched.ok, true);
  assert.equal(launched.agent.agent_id, 'worker-1');
  assert.equal(launched.agent.status, 'launched');
  assert.equal(launched.dashboardUrl, `http://127.0.0.1:${port}/`);
  // The agent is durable in SQLite for any later CLI/daemon reader.
  const agents = cliJson(['--db', db, '--uds', uds, '--project', project, 'agents']);
  assert.equal(agents.find(agent => agent.agent_id === 'worker-1').runner, 'codex');
});

test('a second daemon on the same HTTP port fails with the actionable address message', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const root = await tempDir(t, 'relay-port-conflict-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const result = runCli(['--db', path.join(root, 'relay.db'), '--uds', path.join(root, 'relay.sock'), '--project', project, 'daemon', '--http', d.host]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already in use|failed to bind/);
  assert.equal((await fetch(`${d.baseUrl}/health`)).ok, true, 'the first daemon is unaffected');
});
