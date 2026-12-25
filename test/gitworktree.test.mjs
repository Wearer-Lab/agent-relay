// Git worktree grouping through the Rust `detect-group` and `group-agents` CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {SKIP_NO_BIN, cliJson, runCli, startDaemon, tempDir} from './support/v2-client.mjs';

const run = promisify(execFile);

test('detect-group resolves one common directory for a checkout, its linked worktrees and group-agents', {skip: SKIP_NO_BIN}, async t => {
  try { await run('git', ['--version']); } catch { t.skip('git is unavailable'); return; }
  const root = await tempDir(t, 'relay-git-');
  const db = path.join(root, 'relay.db');
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'wt');
  await fs.mkdir(repo);
  await run('git', ['init'], {cwd: repo});
  await fs.writeFile(path.join(repo, 'file.txt'), 'x');
  await run('git', ['add', 'file.txt'], {cwd: repo});
  await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], {cwd: repo});
  await run('git', ['worktree', 'add', worktree, '-b', 'feature'], {cwd: repo});

  const main = cliJson(['--db', db, '--project', repo, 'detect-group']);
  const linked = cliJson(['--db', db, '--project', worktree, 'detect-group']);
  assert.equal(main.git, true);
  assert.equal(linked.git, true);
  assert.match(main.groupId, /^[0-9a-f]{16}$/u);
  assert.equal(linked.groupId, main.groupId, 'linked worktrees share their repository group id');

  const outside = cliJson(['--db', db, '--project', root, 'detect-group']);
  assert.equal(outside.git, false);
  assert.equal(outside.groupId, null);
  const missing = cliJson(['--db', db, '--project', path.join(root, 'missing'), 'detect-group']);
  assert.equal(missing.git, false);
  assert.equal(missing.groupId, null);

  // Register an agent in each worktree room through the daemon, which records the shared group_id.
  const daemon = await startDaemon(t);
  await daemon.rpc('register', {agentId: 'main-agent', runner: 'codex'}, {project: repo});
  await daemon.rpc('register', {agentId: 'wt-agent', runner: 'codex'}, {project: worktree});
  const grouped = await daemon.rpc('group_agents', {groupId: main.groupId}, {project: repo});
  assert.equal(grouped.groupId, main.groupId);
  assert.deepEqual(grouped.agents.map(row => row.agentId).sort(), ['main-agent', 'wt-agent']);
  assert.deepEqual(grouped.agents.map(row => row.project).sort(), [repo, worktree].sort());
  const otherGroup = await daemon.rpc('group_agents', {groupId: 'not-a-group'}, {project: repo});
  assert.deepEqual(otherGroup.agents, []);
});

test('detect-group fails closed outside git and on a non-directory path', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-nogit-');
  const db = path.join(root, 'relay.db');
  const file = path.join(root, 'plain.txt');
  await fs.writeFile(file, 'not a repo');
  for (const project of [root, file]) {
    const result = runCli(['--db', db, '--project', project, 'detect-group']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.git, false);
    assert.equal(report.groupId, null);
  }
});
