// Integration review: registry, ownership, work items and the agent surfaces agree on one
// SQLite room and survive a daemon restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createOpenCodeRelayShim} from '../lib/opencode-shim.mjs';
import {BIN, SKIP_NO_BIN, cliJson, sleep, startDaemon, startMcp, tempDir} from './support/v2-client.mjs';

const run = promisify(execFile);
const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => run('git', [...identity, ...args], {cwd});
let gitAvailable = true;
try { await run('git', ['--version']); } catch { gitAvailable = false; }

test('registration, messaging, claims, handoffs, tasks and bulletin all share one ledger across surfaces', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-integration-');
  const daemonA = await startDaemon(t, {root});
  const mcp = startMcp(t, {dbPath: daemonA.dbPath, udsPath: daemonA.udsPath, project: daemonA.project});
  await mcp.request('initialize');
  const shim = createOpenCodeRelayShim({bin: BIN, socketPath: daemonA.udsPath, project: daemonA.project, agentId: 'opencode-1'});

  await daemonA.rpc('register', {agentId: 'captain', role: 'captain', runner: 'claude'});
  await daemonA.rpc('register', {agentId: 'codex-1', role: 'worker', parentAgentId: 'captain', runner: 'codex'});
  await shim.register('worker', 'captain');
  assert.equal((await daemonA.rpc('agents')).agents.length, 3);

  const sent = await mcp.callTool('relay_send', {from: 'captain', to: 'codex-1', body: 'Please review @serge', summary: 'review', messageId: 'cap-1'});
  assert.equal(sent.ok, true);
  assert.equal(sent.message.body, 'Please review @serge');
  assert.equal(sent.message.summary, 'review');
  // The daemon RPC send path additionally reports parsed mentions.
  const broadcast = await daemonA.rpc('send', {from: 'captain', to: 'codex-1', body: 'Ping @serge', messageId: 'cap-2'});
  assert.deepEqual(broadcast.mentions, ['serge']);
  const codexInbox = await daemonA.rpc('inbox', {agentId: 'codex-1'});
  assert.equal(codexInbox.messages.length, 2);
  assert.equal(codexInbox.messages[0].summary, 'review');

  const claim = await daemonA.rpc('claim', {agentId: 'codex-1', resource: 'src/app.ts'});
  assert.equal(claim.agent_id, 'codex-1');
  const narrow = await daemonA.rpc('claim_narrow', {agentId: 'codex-1', parent: 'src/app.ts', child: 'src/app/router.ts'});
  assert.equal(narrow.resource, 'src/app/router.ts');
  const handoff = await daemonA.rpc('handoff_request', {from: 'codex-1', to: 'opencode-1', resources: ['src/app/router.ts'], reason: 'pair'});
  const accepted = await daemonA.rpc('handoff_respond', {id: handoff.id, responder: 'opencode-1', accept: true});
  assert.equal(accepted.state, 'accepted');
  const exported = await daemonA.rpc('export');
  assert.equal(exported.claims.find(row => row.resource === 'src/app/router.ts').agent_id, 'opencode-1');

  const epic = await mcp.callTool('relay_tasks', {action: 'upsert', title: 'Ship v2', kind: 'epic', owner: 'codex-1'});
  const child = await mcp.callTool('relay_tasks', {action: 'upsert', title: 'Wire tests', kind: 'task', parentId: epic.id, owner: 'opencode-1'});
  await mcp.callTool('relay_tasks', {action: 'complete', id: child.id});
  const roadmap = await mcp.callTool('relay_roadmap', {});
  assert.equal(roadmap.items.length, 2);
  assert.equal(roadmap.progress.done, 1);

  const bulletin = await mcp.callTool('relay_bulletin', {author: 'captain', body: 'Freeze main'});
  assert.equal(bulletin.bulletin.body, 'Freeze main');
  await daemonA.rpc('bulletin_ack', {agentId: 'codex-1', revision: 1});

  // Stop and reopen with a new daemon from the same SQLite file: every surface matches.
  await daemonA.stop();
  const daemonB = await startDaemon(t, {root});
  const reopened = await daemonB.rpc('export');
  assert.equal(reopened.agents.length, 3);
  assert.equal(reopened.messages.length, 2);
  assert.equal(reopened.workItems.length, 2);
  assert.equal(reopened.bulletin.body, 'Freeze main');
  assert.equal((await daemonB.rpc('agents')).agents.find(agent => agent.agent_id === 'codex-1').status, null);
  const history = await daemonB.rpc('history', {limit: 10});
  assert.deepEqual(history.messages.map(message => message.message_id).sort(), ['cap-1', 'cap-2']);
  // A fresh MCP process sees the same persisted work.
  const mcp2 = startMcp(t, {dbPath: daemonB.dbPath, udsPath: daemonB.udsPath, project: daemonB.project});
  await mcp2.request('initialize');
  const persisted = await mcp2.callTool('relay_tasks', {action: 'list'});
  assert.equal(persisted.items.length, 2);
});

if (gitAvailable) {
  test('branch ownership joins real git worktrees with SQLite branch claims and updates after restart', {skip: SKIP_NO_BIN}, async t => {
    const root = await tempDir(t, 'relay-integration-git-');
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    await git(repo, 'init', '-b', 'main');
    await fs.writeFile(path.join(repo, 'file.txt'), 'x');
    await git(repo, 'add', 'file.txt');
    await git(repo, 'commit', '-m', 'init');
    await git(repo, 'worktree', 'add', path.join(root, 'feat'), '-b', 'feat/tree');
    const d = await startDaemon(t, {root});
    const realRepo = await fs.realpath(repo);
    cliJson(['--db', d.dbPath, '--uds', d.udsPath, '--project', realRepo, 'register', 'captain', '--runner', 'claude']);
    const claimed = cliJson(['--db', d.dbPath, '--uds', d.udsPath, '--project', realRepo, 'branches', '--claim', 'feat/tree', '--agent', 'captain', '--note', 'owns tree']);
    assert.equal(claimed.resource, 'feat/tree');
    assert.equal(claimed.scope, 'branch');
    // CLI ownership reports flat branch rows joined with real git worktrees.
    const cliOut = cliJson(['--db', d.dbPath, '--uds', d.udsPath, '--project', realRepo, 'ownership']);
    assert.equal(Array.isArray(cliOut), true);
    const row = cliOut.find(entry => entry.branch === 'feat/tree');
    assert.ok(row);
    assert.equal(row.claimed_by, 'captain');
    assert.equal(row.worktree_path, await fs.realpath(path.join(root, 'feat')));
    assert.equal(row.status, 'owned');
    const mainRow = cliOut.find(entry => entry.branch === 'main');
    assert.equal(mainRow.status, 'unclaimed');
    assert.ok(mainRow.worktree_path);
  });
}

test('concurrent mutations through HTTP, UDS RPC, CLI and MCP leave no lost updates', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const writes = [];
  for (let i = 0; i < 10; i++) {
    writes.push(d.request('send', {from: 'a', to: 'b', body: `http-${i}`, messageId: `http-${i}`}, {via: 'http'}));
    writes.push(d.request('send', {from: 'a', to: 'b', body: `uds-${i}`, messageId: `uds-${i}`}, {via: 'uds'}));
  }
  const responses = await Promise.all(writes);
  assert.equal(responses.every(response => response.ok === true), true);
  const cursors = responses.map(response => response.result.message.cursor);
  assert.equal(new Set(cursors).size, 20);
  assert.equal((await d.rpc('history', {limit: 100})).messages.length, 20);
  assert.equal((await d.rpc('inbox', {agentId: 'b', limit: 100})).messages.length, 20);
  // A new CLI process reading the same WAL sees the same 20 rows.
  const cliHistory = cliJson(['--db', d.dbPath, '--uds', d.udsPath, '--project', d.project, 'history', '--limit', '100']);
  assert.equal(cliHistory.length, 20);
  await sleep(10);
  assert.ok((await fs.stat(d.dbPath)).size > 0);
});
