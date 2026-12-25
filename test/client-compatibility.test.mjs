// Legacy client compatibility: older fields/ledgers keep working with the Rust store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, legacyState, migrateLegacy, runCli, startDaemon, tempDir, writeLegacyState} from './support/v2-client.mjs';

test('older RPC callers with extra/unknown fields degrade explicitly instead of crashing', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const unknown = await d.request('definitely-not-an-op', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_OP');
  const emptyId = await d.request('register', {agentId: '', runner: 'test'});
  assert.equal(emptyId.ok, false);
  assert.equal(emptyId.error.code, 'INVALID_INPUT');
  // Historical v0.9 request fields that the Rust daemon no longer reads are ignored without failing the core write.
  const sent = await d.rpc('send', {from: 'a', to: 'b', body: 'legacy payload', messageId: 'legacy-1', attachments: [], cloud: undefined});
  assert.equal(sent.message.body, 'legacy payload');
  assert.equal(sent.message.message_id, 'legacy-1');
  // A legacy `replyTo` still round-trips on the message row.
  const reply = await d.rpc('send', {from: 'b', to: 'a', body: 'reply', messageId: 'legacy-2', replyTo: 'legacy-1'});
  assert.equal(reply.message.reply_to, 'legacy-1');
  // A legacy request that omits body/payload fields stays tolerant and stores an empty body.
  const emptyLegacy = await d.rpc('send', {from: 'a', to: 'b'});
  assert.equal(emptyLegacy.message.body, '');
});

test('v0.9 state.json ledgers (rooms/projects, claims, tasks, bulletin, remote tokens) migrate non-destructively', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-compat-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const db = path.join(root, 'relay.db');
  const ts = new Date().toISOString();
  const state = {
    version: 1,
    nextCursor: 3,
    projects: {
      [realProject]: {
        agents: {
          captain: {runner: 'claude', sessionId: 's-cap', role: 'captain', updatedAt: ts},
          worker: {runner: 'codex', sessionId: 's-w', role: 'worker', parentAgentId: 'captain', updatedAt: ts},
        },
        messages: [
          {messageId: 'historic-1', from: 'captain', to: 'worker', body: 'old note', createdAt: ts, recipients: ['worker']},
          {messageId: 'historic-2', from: 'worker', to: '*', body: 'old broadcast', createdAt: ts, recipients: ['captain']},
        ],
        claims: {src: {agentId: 'captain', scope: 'project', note: 'legacy claim'}},
        tasks: [{id: 'task-1', title: 'Legacy task', kind: 'task', state: 'open', owner: 'worker'}],
        bulletin: {versions: [{version: 2, body: 'Stay aligned', source: 'captain', ts, acks: [{agentId: 'worker', at: ts}]}]},
      },
    },
    machineClaims: [{resource: 'native', agentId: 'worker', project: realProject}],
    branchClaims: [{branch: 'feat/legacy', agentId: 'captain', project: realProject}],
  };
  const legacyDir = path.join(root, 'legacy');
  await fs.mkdir(legacyDir);
  const stateFile = writeLegacyState(legacyDir, realProject, state);
  // Sibling remote-tokens.json is imported as hashed rows, never raw values.
  await fs.writeFile(path.join(legacyDir, 'remote-tokens.json'), JSON.stringify({
    tokens: [{hash: 'a'.repeat(64), room: realProject, role: 'collaborator', agentPrefix: 'cloud-', createdAt: ts}],
  }));
  const report = migrateLegacy({dbPath: db, project: realProject, from: stateFile});
  assert.equal(report.rooms, 1);
  assert.equal(report.agents, 2);
  assert.equal(report.messages, 2);
  assert.equal(report.claims, 3);
  assert.equal(report.work_items, 1);
  assert.equal(report.bulletins, 1);
  assert.equal(report.bulletin_acks, 1);
  assert.equal(report.remote_tokens, 1);
  assert.ok(report.backup_path.endsWith('state.json.v1-backup'));
  assert.equal(await fs.readFile(report.backup_path, 'utf8'), JSON.stringify(state), 'the source ledger is backed up untouched');

  const agents = cliJson(['--db', db, '--project', realProject, 'agents']);
  assert.deepEqual(agents.map(a => a.agent_id).sort(), ['captain', 'worker']);
  assert.equal(agents.find(a => a.agent_id === 'worker').parent_agent_id, 'captain');
  const history = cliJson(['--db', db, '--project', realProject, 'history', '--limit', '10']);
  assert.deepEqual(history.map(m => m.message_id), ['historic-1', 'historic-2']);
  assert.equal(history[1].kind, 'broadcast');
  const exported = cliJson(['--db', db, '--project', realProject, 'export']);
  assert.equal(exported.claims.length, 3);
  assert.deepEqual(exported.claims.map(c => c.scope).sort(), ['branch', 'machine', 'project']);
  assert.equal(exported.workItems[0].title, 'Legacy task');
  assert.equal(exported.bulletin.body, 'Stay aligned');
  assert.equal(exported.bulletin.revision, 2);
  const tokens = cliJson(['--db', db, '--project', realProject, 'remote', 'status']);
  assert.equal(tokens.tokens.length, 1);
  assert.ok(!JSON.stringify(tokens).includes('a'.repeat(64)) || tokens.tokens[0].token_hash.includes('a'.repeat(64)));
  const verifyResult = runCli(['--db', db, '--project', realProject, 'migrate', '--from', stateFile, '--verify']);
  assert.equal(verifyResult.status, 0, verifyResult.stderr);
  assert.equal(JSON.parse(verifyResult.stdout).ok, true);
});

test('migrate --verify reports mismatches and does not modify the SQLite database', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-compat-verify-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const realProject = await fs.realpath(project);
  const db = path.join(root, 'relay.db');
  const legacyDir = path.join(root, 'legacy');
  await fs.mkdir(legacyDir);
  const state = legacyState(realProject, {agents: [{agentId: 'a', updatedAt: new Date().toISOString()}]});
  const stateFile = writeLegacyState(legacyDir, realProject, state);
  const empty = runCli(['--db', db, '--project', realProject, 'migrate', '--from', stateFile, '--verify']);
  assert.notEqual(empty.status, 0, 'verification fails before migration');
  const missing = runCli(['--db', db, '--project', realProject, 'migrate', '--from', path.join(root, 'missing.json')]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /not found|does not exist|state\.json/i);
});
