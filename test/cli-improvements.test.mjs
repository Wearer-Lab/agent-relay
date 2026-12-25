// CLI options, isolated storage and the native gate through the Rust binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, runCli, tempDir} from './support/v2-client.mjs';

async function fixture(t) {
  const root = await tempDir(t, 'relay-cli-options-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  const run = (...args) => cliJson([...base, ...args]);
  const raw = (...args) => runCli([...base, ...args]);
  return {root, project, db, uds, base, run, raw};
}

test('CLI forwards attachments, summaries, ack cursors, machine scope and forced release', {skip: SKIP_NO_BIN}, async t => {
  const f = await fixture(t);
  f.run('register', 'a', '--runner', 'test');
  f.run('register', 'b', '--runner', 'test');
  const file = path.join(f.root, 'note.txt');
  await fs.writeFile(file, 'payload');
  const sent = f.run('send', '--from', 'a', '--to', 'b', '--message-id', 'm1', '--summary', 'preview', '--attach', file, 'body');
  assert.equal(sent.attachment.filename, 'note.txt');
  assert.equal(sent.message.summary, 'preview');
  assert.equal(sent.message.message_id, 'm1');
  const acked = f.run('ack', 'b', '--through', '1');
  assert.equal(acked.acked, 1);
  assert.deepEqual(f.run('pending').total, 0);
  const claim = f.run('claim', '--agent', 'a', '--scope', 'machine', 'native');
  assert.equal(claim.scope, 'machine');
  // Exact release refuses another agent; --force records release.
  assert.equal(f.run('release', '--agent', 'b', '--scope', 'machine', 'native').released, false);
  assert.equal(f.run('release', '--agent', 'human', '--force', '--scope', 'machine', 'native').released, true);
  const inbox = f.run('inbox', 'b');
  assert.equal(inbox.length, 0);
});

test('a claim refused by conflicting ownership names the conflict and leaves the ledger intact', {skip: SKIP_NO_BIN}, async t => {
  const f = await fixture(t);
  f.run('register', 'a', '--runner', 'test');
  f.run('register', 'b', '--runner', 'test');
  f.run('claim', '--agent', 'a', 'src');
  const refused = f.raw('claim', '--agent', 'b', 'src');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /conflict|claimed/i);
  assert.equal(f.run('agents').some(agent => agent.agent_id === 'b'), true);
});

test('gated native gate refuses before any claim mutation when the disk threshold fails', {skip: SKIP_NO_BIN}, async t => {
  const f = await fixture(t);
  f.run('register', 'a', '--runner', 'test');
  const gate = runCli(['gate', '--min-free-gb', '1000000']);
  assert.equal(gate.status, 1);
  const report = JSON.parse(gate.stdout);
  assert.ok(report.breaches.some(line => /free disk .* below --min-free-gb/.test(line)));
  assert.equal(f.run('claim', '--agent', 'a', 'native').resource, 'native');
});

test('help and version are reachable through the package launcher and include the native surface', {skip: SKIP_NO_BIN}, async t => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: agent-relay/);
  assert.match(help.stdout, /daemon/);
  assert.match(help.stdout, /mcp/);
  const version = runCli(['--version']);
  assert.match(version.stdout, /^agent-relay \d+\.\d+\.\d+/);
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(runCli(['version']).stdout.trim(), pkg.version);
  const detail = cliJson(['version', '--detail']);
  assert.equal(detail.version, pkg.version);
  assert.equal(detail.storage, 'sqlite-wal');
});
