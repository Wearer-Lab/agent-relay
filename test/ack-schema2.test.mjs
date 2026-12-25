// v0.9 state.json -> SQLite WAL migration: preservation, backups, verification and automatic first-run upgrade.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, legacyState, migrateLegacy, runCli, startDaemon, tempDir, writeLegacyState} from './support/v2-client.mjs';

async function legacyFixture(t, name = 'relay-migrate-') {
  const root = await tempDir(t, name);
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const legacyDir = path.join(root, 'legacy');
  await fs.mkdir(legacyDir);
  const db = path.join(root, 'db', 'relay.db');
  const uds = path.join(root, 'db', 'relay.sock');
  return {root, project, realProject, legacyDir, db, uds};
}

test('explicit migration preserves every v0.9 section, writes a backup, and reports counts', {skip: SKIP_NO_BIN}, async t => {
  const f = await legacyFixture(t);
  const ts = new Date().toISOString();
  const state = {
    version: 1,
    nextCursor: 4,
    rooms: [{
      project: f.realProject,
      cursor: 3,
      agents: [
        {agentId: 'a', runner: 'codex', sessionId: 'sa', updatedAt: ts},
        {agentId: 'b', runner: 'claude', left: true, updatedAt: ts},
        {agentId: 'gone', runner: 'test', retired: true, updatedAt: ts},
      ],
      messages: [
        {messageId: 'm1', from: 'a', to: 'b', body: 'direct', createdAt: ts, recipients: ['b'], ackedBy: []},
        {messageId: 'm2', from: 'a', to: '*', body: 'broadcast', createdAt: ts, recipients: ['b']},
      ],
      claims: [
        {resource: 'src/lib.rs', agentId: 'a', scope: 'project', note: 'owned'},
        {resource: 'build', agentId: 'b', scope: 'machine'},
      ],
      handoffs: [{id: 'h1', from: 'a', to: 'b', resources: ['src/lib.rs'], reason: 'take over', state: 'pending', requestedAt: ts}],
      tasks: [
        {id: 'r', title: 'Roadmap', kind: 'roadmap', state: 'open'},
        {id: 't', title: 'Task', kind: 'task', parentId: 'r', state: 'done', owner: 'a', priority: 'p1', labels: ['x'], sortOrder: 2, branch: 'feat/x'},
      ],
      workItems: [{id: 'w', title: 'Epic', kind: 'epic', state: 'open'}],
      bulletin: {versions: [{version: 3, body: 'Stay aligned', source: 'a', ts, acks: [{agentId: 'b', at: ts}]}]},
    }],
    machineClaims: [{resource: 'native', agentId: 'a', project: f.realProject, note: 'machine-held'}],
    branchClaims: [{branch: 'feat/legacy', agentId: 'a', project: f.realProject}],
  };
  const stateFile = writeLegacyState(f.legacyDir, f.realProject, state);
  await fs.writeFile(path.join(f.legacyDir, 'remote-tokens.json'), JSON.stringify({
    tokens: [{hash: 'b'.repeat(64), room: f.realProject, role: 'collaborator', createdAt: ts}],
  }));
  const report = migrateLegacy({dbPath: f.db, project: f.realProject, from: stateFile});
  assert.equal(report.rooms, 1);
  assert.equal(report.agents, 3);
  assert.equal(report.messages, 2);
  assert.equal(report.claims, 4, 'project + machine + machineClaims + branchClaims');
  assert.equal(report.handoffs, 1);
  assert.equal(report.work_items, 3, 'tasks + workItems');
  assert.equal(report.bulletins, 1);
  assert.equal(report.bulletin_acks, 1);
  assert.equal(report.remote_tokens, 1);
  assert.ok(report.grace_until);
  const backup = await fs.readFile(report.backup_path, 'utf8');
  assert.equal(backup, JSON.stringify(state), 'the source ledger is copied byte-for-byte as the v1 backup');
  assert.equal(await fs.readFile(stateFile, 'utf8'), JSON.stringify(state), 'the original state.json is not deleted or edited');

  // Read every section back through the CLI.
  const agents = cliJson(['--db', f.db, '--project', f.realProject, 'agents']);
  assert.deepEqual(agents.map(agent => [agent.agent_id, agent.state]).sort(), [['a', 'dormant'], ['b', 'dormant'], ['gone', 'retired']]);
  const history = cliJson(['--db', f.db, '--project', f.realProject, 'history', '--limit', '10']);
  assert.deepEqual(history.map(message => [message.message_id, message.kind]), [['m1', 'direct'], ['m2', 'broadcast']]);
  const exported = cliJson(['--db', f.db, '--project', f.realProject, 'export']);
  assert.equal(exported.claims.length, 4);
  assert.deepEqual(exported.claims.map(claim => claim.scope).sort(), ['branch', 'machine', 'machine', 'project']);
  assert.equal(exported.workItems.length, 3);
  assert.equal(exported.bulletin.body, 'Stay aligned');
  assert.equal(exported.bulletin.revision, 3);
  const handoffs = cliJson(['--db', f.db, '--project', f.realProject, 'handoffs']);
  assert.equal(handoffs.handoffs[0].id, 'h1');
  const tokens = cliJson(['--db', f.db, '--project', f.realProject, 'remote', 'status']);
  assert.equal(tokens.tokens.length, 1);
  assert.equal(tokens.tokens[0].role, 'collaborator');
  assert.equal('token_hash' in tokens.tokens[0], false, 'token listing only exposes the hash prefix, never the raw value');

  const verify = runCli(['--db', f.db, '--project', f.realProject, 'migrate', '--from', stateFile, '--verify']);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).ok, true);
  // Running migrate a second time is non-destructive: row counts stay the same and no second backup appears.
  migrateLegacy({dbPath: f.db, project: f.realProject, from: stateFile});
  assert.equal(cliJson(['--db', f.db, '--project', f.realProject, 'agents']).length, 3);
  assert.equal(cliJson(['--db', f.db, '--project', f.realProject, 'history', '--limit', '10']).length, 2);
  assert.equal(await fs.stat(report.backup_path).then(() => true), true);
  assert.deepEqual((await fs.readdir(f.legacyDir)).filter(name => name.includes('backup')), ['state.json.v1-backup']);
});

test('automatic first-run upgrade migrates state.json beside the configured database', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-automigrate-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const ts = new Date().toISOString();
  const state = legacyState(realProject, {
    agents: [{agentId: 'first', runner: 'codex', updatedAt: ts}],
    messages: [{messageId: 'old', from: 'first', to: 'second', body: 'history', createdAt: ts, recipients: ['second']}],
  });
  await fs.writeFile(path.join(root, 'state.json'), JSON.stringify(state));
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const agents = cliJson(['--db', db, '--uds', uds, '--project', realProject, 'agents']);
  assert.deepEqual(agents.map(agent => agent.agent_id), ['first']);
  assert.equal((await fs.stat(path.join(root, 'state.json.v1-backup'))).isFile(), true);
  assert.equal(await fs.readFile(path.join(root, 'state.json'), 'utf8'), JSON.stringify(state));
  const history = cliJson(['--db', db, '--uds', uds, '--project', realProject, 'history']);
  assert.equal(history[0].body, 'history');
});

test('a corrupted or unsupported state file fails loudly and leaves an existing database untouched', {skip: SKIP_NO_BIN}, async t => {
  const f = await legacyFixture(t, 'relay-migrate-bad-');
  const good = legacyState(f.realProject, {agents: [{agentId: 'kept', updatedAt: new Date().toISOString()}]});
  const goodFile = writeLegacyState(f.legacyDir, f.realProject, good);
  migrateLegacy({dbPath: f.db, project: f.realProject, from: goodFile});
  const before = await fs.readFile(f.db);
  const badDir = path.join(f.root, 'bad');
  await fs.mkdir(badDir);
  const badFile = path.join(badDir, 'state.json');
  await fs.writeFile(badFile, '{not valid json');
  const failed = runCli(['--db', f.db, '--project', f.realProject, 'migrate', '--from', badFile]);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /invalid|JSON|parse|expected/i);
  assert.equal(Buffer.compare(await fs.readFile(f.db), before), 0, 'the SQLite database bytes are untouched');
  const still = cliJson(['--db', f.db, '--project', f.realProject, 'agents']);
  assert.deepEqual(still.map(agent => agent.agent_id), ['kept']);
});

test('migration grace period is stored in fleet settings so a fresh daemon sweep leaves migrated data intact', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-migrate-grace-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const legacyDir = path.join(root, 'legacy');
  await fs.mkdir(legacyDir);
  const state = legacyState(realProject, {agents: [{agentId: 'migrated', updatedAt: new Date(Date.now() - 864e5 * 10).toISOString()}]});
  const stateFile = writeLegacyState(legacyDir, realProject, state);
  const db = path.join(root, 'relay.db');
  const report = migrateLegacy({dbPath: db, project: realProject, from: stateFile});
  assert.ok(report.grace_until && Date.parse(report.grace_until) > Date.now());
  const d = await startDaemon(t, {root});
  const settings = await d.rpc('fleet_settings_get');
  assert.equal(settings.settings.migration_grace_until, report.grace_until);
  // Exported state keeps migrated rows visible to the dashboard/CLI.
  const exported = await d.rpc('export');
  assert.equal(exported.agents.some(agent => agent.agent_id === 'migrated'), true);
});
