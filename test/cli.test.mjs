// End-to-end Rust CLI lifecycle: isolated join/send/ack, work items, processes, maintenance,
// version/doctor/migrate and daemon start/stop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {BIN, SKIP_NO_BIN, cliJson, freePort, runCli, sleep, socketPath, startDaemon, tempDir, trackProcess, waitForHealth} from './support/v2-client.mjs';

async function isolated(t, name = 'relay-cli-') {
  const root = await tempDir(t, name);
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  await fs.mkdir(path.join(root, 'data'), {recursive: true});
  const db = path.join(root, 'data', 'relay.db');
  const uds = socketPath(path.join(root, 'data', 'relay.sock'));
  const base = ['--db', db, '--uds', uds, '--project', project];
  const run = (...args) => cliJson([...base, ...args]);
  const raw = (...args) => runCli([...base, ...args]);
  return {root, project, db, uds, base, run, raw};
}

test('real CLI starts one database under concurrent clients and reuses an isolated project', {skip: SKIP_NO_BIN}, async t => {
  const f = await isolated(t);
  // Initialize the schema/room once; subsequent concurrent clients share SQLite WAL safely.
  f.run('agents');
  const joined = await Promise.all(['a', 'b', 'c', 'd'].map(id => new Promise((resolve, reject) => {
    const child = spawn(BIN, [...f.base, 'register', id, '--runner', 'codex'], {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
  })));
  assert.equal(joined.length, 4);
  const agents = f.run('agents');
  assert.deepEqual(agents.map(agent => agent.agent_id).sort(), ['a', 'b', 'c', 'd']);
  const sent = f.run('send', '--from', 'a', '--to', 'b', '--message-id', 'cli-message', '--summary', 's1', 'Ping from one peer');
  assert.equal(sent.message_id, 'cli-message');
  const replay = f.run('send', '--from', 'a', '--to', 'b', '--message-id', 'cli-message', 'Ping again');
  assert.equal(replay.cursor, sent.cursor);
  assert.equal(f.run('inbox', 'b').length, 1);
  f.run('ack', 'b', '--through', String(sent.cursor));
  assert.equal(f.run('inbox', 'b').length, 0);
  f.run('claim', '--agent', 'a', 'build');
  const refused = f.raw('claim', '--agent', 'b', 'build');
  assert.notEqual(refused.status, 0);
  f.run('release', '--agent', 'a', 'build');
  assert.equal(f.run('claim', '--agent', 'b', 'build').agent_id, 'b');
});

test('real CLI exposes receipts, history, claims, handoffs, work items, processes, bulletin and maintenance', {skip: SKIP_NO_BIN}, async t => {
  const f = await isolated(t, 'relay-cli-wide-');
  f.run('join', 'a', '--runner', 'codex', '--session-id', 'ses_a');
  f.run('join', 'b', '--runner', 'claude', '--session-id', 'ses_b');
  const jsonOut = (...args) => {
    const result = f.raw(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const sent = jsonOut('send', '--from', 'a', '--to', 'b', '--message-id', 'm1', '--summary', 's1', 'hello');
  assert.equal(sent.cursor, 1);
  const outbox = jsonOut('outbox', 'a');
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].message_id, 'm1');
  assert.equal(outbox[0].total_recipients, 1);
  assert.equal(outbox[0].acked_count, 0);
  const inbox = jsonOut('inbox', 'b');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].message_id, 'm1');
  assert.equal(inbox[0].summary, 's1');
  // Delivery reads are tracked asynchronously through the commit lane; wait for the receipt to reflect it.
  let receipt;
  for (let attempt = 0; attempt < 40; attempt++) {
    receipt = jsonOut('receipt', '1');
    if (receipt.recipients[0].delivered_at) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(receipt.message_id, 'm1');
  assert.equal(receipt.recipients[0].agent_id, 'b');
  assert.ok(receipt.recipients[0].delivered_at, 'inbox marked the delivery');
  assert.equal(jsonOut('history', '--limit', '10').length, 1);
  const followup = jsonOut('followup', '--cursor', '1', '--agent', 'a', '--note', 'nudge');
  assert.equal(followup.ok, true);
  const reconciled = jsonOut('reconcile', '--cursor', '1', '--agent', 'b', '--adapter', 'codex-reconciled');
  assert.equal(reconciled.marker, 'codex-reconciled');
  assert.equal(jsonOut('pending').total, 1);

  f.run('claim', '--agent', 'a', 'src');
  const narrow = f.run('claim-narrow', '--agent', 'a', '--parent', 'src', '--child', 'src/a.ts');
  assert.equal(narrow.resource, 'src/a.ts');
  const requested = f.run('handoff-request', '--from', 'a', '--to', 'b', '--reason', 'take it', 'src/a.ts');
  assert.equal(requested.state, 'pending');
  assert.equal(f.run('blocked').pendingHandoffs.length, 1);
  assert.equal(f.run('handoffs').handoffs.length, 1);
  assert.equal(f.run('handoff-respond', '--id', requested.id, '--responder', 'b', '--accept').state, 'accepted');
  // The accepted handoff transfers the claim atomically.
  const exported = f.run('export');
  assert.equal(exported.claims.find(claim => claim.resource === 'src/a.ts').agent_id, 'b');

  const task = f.run('task-upsert', '--title', 'Fix', '--owner', 'b', '--kind', 'epic', '--branch', 'feat/fix');
  assert.equal(task.ok, true);
  assert.equal(f.run('task-complete', '--id', task.id).completed, true);
  const tasks = f.run('tasks');
  assert.equal(tasks.items.length, 1);
  assert.equal(tasks.items[0].state, 'done');
  const roadmap = path.join(f.root, 'ROADMAP.md');
  await fs.writeFile(roadmap, '# Plan\n## Phase\n- [ ] one\n- [x] two\n');
  assert.equal(f.run('work-import', roadmap).imported, 4);

  assert.equal(f.run('bulletin', '--set', 'Stay coherent', '--author', 'a').body, 'Stay coherent');
  const bulletin = f.run('bulletin');
  assert.equal(bulletin.revision, 1);
  assert.equal(f.run('bulletin', '--ack-agent', 'b', '--revision', '1').acked, true);

  assert.equal(f.run('processes', '--register', '--pid', String(process.pid), '--agent', 'b', '--command', 'test-proc').ok, true);
  const processes = f.run('processes').processes;
  assert.equal(processes[0].pid, process.pid);
  assert.equal(processes[0].alive, true);
  // A dead pid is reported not alive without signalling it.
  assert.equal(f.run('processes', '--register', '--pid', '2147483647', '--agent', 'b').ok, true);
  assert.equal(f.run('processes').processes.find(row => row.pid === 2147483647).alive, false);

  const esc = f.run('ask-human', '--from', 'a', '--urgency', 'blocker', '--title', 'Need review', 'Check PR');
  assert.equal(esc.urgency, 'blocker');
  assert.equal(f.run('ask-human', '--from', 'a', '--urgency', 'info', '--title', 'FYI', 'Done').urgency, 'info');

  const usage = f.run('usage');
  assert.ok(usage.dbBytes > 0);
  assert.equal(usage.agents, 2);
  assert.equal(usage.messages, 1);
  const exportedFile = path.join(f.root, 'backup.json');
  await fs.writeFile(exportedFile, JSON.stringify(exported));
  const restored = f.run('restore', exportedFile);
  assert.equal(restored.agents, 2);
  assert.equal(restored.messages, 1);

  const group = f.run('detect-group');
  assert.equal(group.git, false);
  const token = f.run('token-issue', '--role', 'collaborator');
  assert.ok(token.token.startsWith('ar_'));
  assert.equal(f.run('remote', 'on', '--hostname', 'relay.example').remoteEnabled, true);
  assert.equal(f.run('remote', 'status').remoteSettings.remote_enabled, true);
  assert.equal(f.run('remote', 'off').remoteEnabled, false);
  const detail = runCli(['--db', f.db, '--uds', f.uds, 'version', '--detail']);
  const parsed = JSON.parse(detail.stdout);
  assert.equal(parsed.storage, 'sqlite-wal');
  const doctor = f.run('doctor');
  assert.equal(doctor.ok, true);
  assert.equal(doctor.storage, 'sqlite-wal');
  assert.equal(JSON.stringify(doctor).includes(token.token), false, 'doctor never prints a bearer token');
});

test('daemon starts, serves health/RPC, and stop terminates it cleanly', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-cli-daemon-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = socketPath(path.join(root, 'relay.sock'));
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const proc = trackProcess(spawn(BIN, ['--db', db, '--uds', uds, '--project', project, 'daemon', '--http', host], {stdio: 'ignore'}));
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); });
  const health = await waitForHealth(`http://${host}`, proc);
  assert.equal(health.engine, 'agent-relay-v2-rust');
  assert.equal(health.storage, 'sqlite-wal');
  assert.equal(health.pid, proc.pid);
  const response = await fetch(`http://${host}/rpc`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({op: 'register', project, params: {agentId: 'daemon-agent', runner: 'test'}}),
  });
  assert.equal((await response.json()).ok, true);
  const stop = runCli(['--db', db, '--uds', uds, '--project', project, 'stop', '--http', host]);
  assert.equal(stop.status, 0, stop.stderr);
  assert.match(stop.stdout, /stopped/i);
  const exited = await Promise.race([
    new Promise(resolve => proc.once('exit', code => resolve(code))),
    sleep(5000).then(() => 'timeout'),
  ]);
  assert.notEqual(exited, 'timeout', 'daemon exited after stop');
  await assert.rejects(fetch(`http://${host}/health`, {signal: AbortSignal.timeout(300)}));
});

test('CLI surfaces invalid arguments and missing files with non-zero exits and useful stderr', {skip: SKIP_NO_BIN}, async t => {
  const f = await isolated(t, 'relay-cli-errors-');
  assert.notEqual(f.raw('does-not-exist').status, 0);
  assert.notEqual(f.raw('work-import', path.join(f.root, 'missing.md')).status, 0);
  assert.notEqual(f.raw('restore', path.join(f.root, 'missing.json')).status, 0);
  assert.notEqual(runCli(['--db', f.db, '--uds', f.uds, 'claim']).status, 0);
  const startDaemonResult = await startDaemon(t);
  await startDaemonResult.stop();
});
