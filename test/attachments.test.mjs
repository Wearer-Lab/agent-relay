// Release attachment storage/fetch/audit semantics through the Rust binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, runCli, tempDir} from './support/v2-client.mjs';

async function fixture(t) {
  const uid = await tempDir(t, 'relay-files-');
  const project = path.join(uid, 'project');
  await fs.mkdir(project);
  const db = path.join(uid, 'relay.db');
  const uds = path.join(uid, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  cliJson([...base, 'register', 'sender', '--runner', 'test']);
  cliJson([...base, 'register', 'receiver', '--runner', 'test']);
  return {root: uid, project, db, base, attachmentsDir: path.join(uid, 'attachments')};
}

test('durable attachments survive source removal and fetch detects corrupted content', {skip: SKIP_NO_BIN}, async t => {
  const f = await fixture(t);
  const source = path.join(f.root, 'packet');
  await fs.writeFile(source, 'packet bytes');
  const sent = cliJson([...f.base, 'send', '--from', 'sender', '--to', 'receiver', '--message-id', 'p1', '--attach', source, 'read packet']);
  const sha = sent.attachment.sha256;
  assert.equal(sha.length, 64);
  await fs.unlink(source);
  await fs.access(path.join(f.attachmentsDir, sha));
  const audit = cliJson([...f.base, 'audit-attachments']);
  assert.equal(audit.verified, 1);
  assert.deepEqual(audit.corrupted, []);
  assert.deepEqual(audit.missing, []);

  const out = path.join(f.root, 'out');
  const fetched = cliJson([...f.base, 'fetch', sha, '--out', out]);
  assert.equal(await fs.readFile(fetched.path, 'utf8'), 'packet bytes');
  assert.equal(fetched.sizeBytes, 12);

  await fs.writeFile(path.join(f.attachmentsDir, sha), 'corrupt');
  const failed = runCli([...f.base, 'fetch', sha, '--out', path.join(f.root, 'bad')]);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /mismatch/i);
  const corruptAudit = cliJson([...f.base, 'audit-attachments']);
  assert.equal(corruptAudit.verified, 0);
  assert.equal(corruptAudit.corrupted.length, 1);
});

test('attachment capacity rejects oversized files and full storage without deleting data', {skip: SKIP_NO_BIN}, async t => {
  const f = await fixture(t);
  const large = path.join(f.root, 'large');
  await fs.writeFile(large, '');
  await fs.truncate(large, 25 * 1024 * 1024 + 1);
  const oversized = runCli([...f.base, 'send', '--from', 'sender', '--to', 'receiver', '--message-id', 'big', '--attach', large, 'too large']);
  assert.notEqual(oversized.status, 0);
  assert.match(oversized.stderr, /25 MB/);
  assert.equal((await cliJson([...f.base, 'audit-attachments'])).verified, 0);

  const small = path.join(f.root, 'small');
  await fs.writeFile(small, 'x');
  await fs.mkdir(f.attachmentsDir, {recursive: true});
  const retained = path.join(f.attachmentsDir, 'retained');
  await fs.writeFile(retained, '');
  await fs.truncate(retained, 100 * 1024 * 1024);
  const full = runCli([...f.base, 'send', '--from', 'sender', '--to', 'receiver', '--message-id', 'full', '--attach', small, 'full']);
  assert.notEqual(full.status, 0);
  assert.match(full.stderr, /100 MB/);
  assert.equal((await fs.stat(retained)).size, 100 * 1024 * 1024, 'existing data is never deleted to make room');
});

test('fetching an unknown digest or without a room fails closed', {skip: SKIP_NO_BIN}, async t => {
  const f = await fixture(t);
  const unknown = runCli([...f.base, 'fetch', '0'.repeat(64)]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /not found/i);
  const mixed = runCli([...f.base, 'send', '--from', 'sender', '--to', 'receiver', 'body-without-id']);
  assert.equal(mixed.status, 0, mixed.stderr);
  const sent = cliJson([...f.base, 'outbox', 'sender']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body, 'body-without-id');
  assert.match(sent[0].message_id, /^[0-9a-f-]{36}$/u);
});
