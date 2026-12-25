// Ownership resolution: git worktrees joined with SQLite claims/branch claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {SKIP_NO_BIN, cliJson, startDaemon, startMcp, tempDir} from './support/v2-client.mjs';

const run = promisify(execFile);
const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => run('git', [...identity, ...args], {cwd});
let gitAvailable = true;
try { await run('git', ['--version']); } catch { gitAvailable = false; }
const gitTest = (name, fn) => test(name, {skip: SKIP_NO_BIN || !gitAvailable ? (gitAvailable ? 'Rust binary missing' : 'git is unavailable') : false}, fn);

async function world(t) {
  const root = await tempDir(t, 'relay-own-');
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await git(repo, 'init', '-b', 'main');
  await fs.writeFile(path.join(repo, 'file.txt'), 'x');
  await git(repo, 'add', 'file.txt');
  await git(repo, 'commit', '-m', 'init');
  await git(repo, 'worktree', 'add', path.join(root, 'wt-feature'), '-b', 'feature');
  await git(repo, 'branch', 'unused-branch');
  const d = await startDaemon(t, {root});
  return {root, repo: await fs.realpath(repo), feature: await fs.realpath(path.join(root, 'wt-feature')), d};
}

gitTest('detect-group reports the shared repository group for the checkout and linked worktrees', async t => {
  const w = await world(t);
  const cli = (...args) => cliJson(['--db', w.d.dbPath, '--uds', w.d.udsPath, '--project', w.repo, ...args]);
  const main = cli('detect-group');
  assert.equal(main.git, true);
  assert.match(main.groupId, /^[0-9a-f]{16}$/u);
  const linked = cliJson(['--db', w.d.dbPath, '--uds', w.d.udsPath, '--project', w.feature, 'detect-group']);
  assert.equal(linked.git, true);
  assert.equal(linked.groupId, main.groupId);
  const none = cliJson(['--db', w.d.dbPath, '--uds', w.d.udsPath, '--project', w.root, 'detect-group']);
  assert.equal(none.git, false);
  assert.equal(none.groupId, null);
});

gitTest('ownership joins worktrees and branch claims into explicit rows with stale/missing states', async t => {
  const w = await world(t);
  const base = ['--db', w.d.dbPath, '--uds', w.d.udsPath, '--project', w.repo];
  cliJson([...base, 'register', 'atlas', '--runner', 'claude']);
  cliJson([...base, 'register', 'vector', '--runner', 'codex']);
  const claim = cliJson([...base, 'branches', '--claim', 'feature', '--agent', 'atlas', '--note', 'auth work']);
  assert.equal(claim.resource, 'feature');
  assert.equal(claim.scope, 'branch');
  // A branch with a claim but no worktree is reported as missing_worktree.
  cliJson([...base, 'branches', '--claim', 'ghost-branch', '--agent', 'vector', '--note', 'planned']);
  const rows = cliJson([...base, 'ownership']);
  const byBranch = Object.fromEntries(rows.map(row => [row.branch, row]));
  assert.equal(byBranch.main.status, 'unclaimed');
  assert.equal(byBranch.main.worktree_path, w.repo);
  assert.equal(byBranch.feature.status, 'owned');
  assert.equal(byBranch.feature.claimed_by, 'atlas');
  assert.equal(byBranch.feature.worktree_path, w.feature);
  assert.equal(byBranch['ghost-branch'].status, 'missing_worktree');
  assert.equal(byBranch['ghost-branch'].claimed_by, 'vector');
  assert.equal(byBranch['ghost-branch'].worktree_path, null);
  // Commands are read-only: ownership never changes claims or worktrees.
  assert.equal((await w.d.rpc('export', {}, {project: w.repo})).claims.length, 2);
  // Releasing the branch removes the ownership marker immediately.
  assert.equal(cliJson([...base, 'release', '--agent', 'atlas', '--scope', 'branch', 'feature']).released, true);
  const after = cliJson([...base, 'ownership']).find(row => row.branch === 'feature');
  assert.equal(after.status, 'unclaimed');
  assert.equal(after.claimed_by, null);
});

gitTest('claiming the same branch for two agents in one room conflicts; another room is isolated', async t => {
  const w = await world(t);
  const base = ['--db', w.d.dbPath, '--uds', w.d.udsPath, '--project', w.repo];
  cliJson([...base, 'register', 'a', '--runner', 'claude']);
  cliJson([...base, 'register', 'b', '--runner', 'codex']);
  cliJson([...base, 'branches', '--claim', 'feature', '--agent', 'a']);
  const conflict = await import('node:child_process').then(({spawnSync}) => spawnSync(
    path.resolve('target/release', process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay'),
    [...base, 'branches', '--claim', 'feature', '--agent', 'b'], {encoding: 'utf8'}));
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /conflict|claimed/i);
  // The same branch is a separate room claim when registered under the worktree room.
  const otherBase = ['--db', w.d.dbPath, '--uds', w.d.udsPath, '--project', w.feature];
  cliJson([...otherBase, 'register', 'b', '--runner', 'codex']);
  const other = cliJson([...otherBase, 'branches', '--claim', 'feature', '--agent', 'b']);
  assert.equal(other.agent_id, 'b');
  assert.equal(other.room_id === cliJson([...base, 'branches', '--claim', 'feature', '--agent', 'a']).room_id, false);
});

gitTest('MCP relay_branch and relay_ownership expose branch ownership over the daemon', async t => {
  const w = await world(t);
  // Register via the daemon for the git repo room.
  await w.d.rpc('register', {agentId: 'atlas', runner: 'claude'}, {project: w.repo});
  const mcp = startMcp(t, {dbPath: w.d.dbPath, udsPath: w.d.udsPath, project: w.repo});
  await mcp.request('initialize');
  const claim = await mcp.callTool('relay_branch', {claim: 'feature', agentId: 'atlas', note: 'route owner'});
  assert.equal(claim.ok, true);
  assert.equal(claim.claim.resource, 'feature');
  assert.equal(claim.claim.scope, 'branch');
  const ownership = await mcp.callTool('relay_ownership', {});
  assert.equal(ownership.ok, true);
  const row = ownership.branches.find(entry => entry.branch === 'feature');
  assert.ok(row);
  assert.equal(row.claimed_by, 'atlas');
  assert.equal(row.status, 'owned');
  const plain = await mcp.callTool('relay_branches', {});
  assert.equal(plain.ok, true);
  assert.equal(plain.branches.length, ownership.branches.length);
});

test('ownership and detect-group fail closed in a non-git directory and missing room data', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-own-nogit-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  assert.deepEqual(cliJson([...base, 'detect-group']), {git: false, groupId: null});
  const rows = cliJson([...base, 'ownership']);
  assert.deepEqual(rows, []);
  const missing = await fs.stat(path.join(root, 'nope')).then(() => true, () => false);
  assert.equal(missing, false);
});
