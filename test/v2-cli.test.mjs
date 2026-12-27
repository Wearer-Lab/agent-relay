import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { socketPath } from './support/v2-client.mjs';

const DEFAULT_BIN = path.resolve('target/release', process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay');
const BIN = process.env.AGENT_RELAY_BIN || DEFAULT_BIN;
const SKIP_NO_BIN = !process.env.AGENT_RELAY_BIN && !fs.existsSync(BIN) ? 'Rust v2 binary not built (set AGENT_RELAY_BIN or run cargo build --release)' : false;

function runCli(args, { env = {} } = {}) {
  const out = execFileSync(BIN, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return out.trim();
}

function runJson(args, opts) {
  return JSON.parse(runCli(args, opts));
}

test('v2 CLI: full v0.9 + v2 lifecycle, messaging, claims, handoffs, tasks, processes, bulletin, backup/restore', { skip: SKIP_NO_BIN }, (t) => {
  assert.ok(fs.existsSync(BIN), `Release binary must exist at ${BIN}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-cli-'));
  const project = path.join(tmp, 'proj');
  fs.mkdirSync(project);
  const db = path.join(tmp, 'relay.db');
  const uds = path.join(tmp, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];

  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Version (--version, version, version --detail) & doctor
  const pkgVersion = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
  assert.ok(runCli(['--version']).startsWith(`agent-relay ${pkgVersion}`));
  assert.equal(runCli(['version']), pkgVersion);
  const vDetail = runJson([...base, 'version', '--detail']);
  assert.equal(vDetail.version, pkgVersion);
  assert.equal(vDetail.storage, 'sqlite-wal');

  const docBefore = runJson([...base, 'doctor']);
  assert.equal(docBefore.storage, 'sqlite-wal');
  assert.equal(docBefore.version, pkgVersion);

  // Register (and v0.9 alias `join`) + status update
  const cap = runJson([...base, 'register', 'cap', '--role', 'captain', '--runner', 'claude', '--session-id', 'ses-cap']);
  assert.equal(cap.agent_id, 'cap');
  assert.equal(cap.role, 'captain');

  const w1 = runJson([...base, 'join', 'w1', '--role', 'worker', '--parent', 'cap', '--runner', 'codex', '--session-id', 'ses-w1']);
  assert.equal(w1.agent_id, 'w1');
  assert.equal(w1.parent_agent_id, 'cap');

  const st = runJson([...base, 'status', 'w1', '--status', 'building', '--role', 'worker', '--parent', 'cap']);
  assert.equal(st.status, 'building');

  const agents = runJson([...base, 'agents']);
  assert.equal(agents.length, 2);

  // Send direct message with --summary and --message-id
  const sent = runJson([...base, 'send', '--from', 'cap', '--to', 'w1', '--summary', 'kickoff', '--message-id', 'msg-k1', 'Hello @serge please review']);
  assert.ok(sent.cursor >= 1);
  assert.equal(sent.summary, 'kickoff');
  assert.equal(sent.message_id, 'msg-k1');

  // Inbox delivers without auto-acking
  const inbox1 = runJson([...base, 'inbox', 'w1']);
  assert.equal(inbox1.length, 1);
  assert.equal(inbox1[0].body, 'Hello @serge please review');

  const pendingBefore = runJson([...base, 'pending']);
  assert.equal(pendingBefore.total, 1);

  // Outbox, receipt, history, followup, reconcile
  const outbox = runJson([...base, 'outbox', 'cap']);
  assert.equal(outbox.length, 1);

  const receiptBefore = runJson([...base, 'receipt', String(sent.cursor)]);
  assert.equal(receiptBefore.cursor, sent.cursor);

  const hist = runJson([...base, 'history', '--limit', '10']);
  assert.equal(hist.length, 1);

  const fu = runJson([...base, 'followup', '--cursor', String(sent.cursor), '--agent', 'cap', '--note', 'nudge']);
  assert.equal(fu.ok, true);

  const rec = runJson([...base, 'reconcile', '--cursor', String(sent.cursor), '--agent', 'w1']);
  assert.equal(rec.ok, true);

  // Ack & verify pending clears
  const acked = runJson([...base, 'ack', 'w1', '--through', String(sent.cursor)]);
  assert.equal(acked.acked, 1);

  const pendingAfter = runJson([...base, 'pending']);
  assert.equal(pendingAfter.total, 0);

  // Claims + conflict + narrow + handoff-request/handoffs/blocked/handoff-respond/release
  const c1 = runJson([...base, 'claim', '--agent', 'cap', 'src']);
  assert.equal(c1.resource, 'src');

  assert.throws(() => runCli([...base, 'claim', '--agent', 'w1', 'src/index.ts']), /conflict|claimed|owned/i);

  const narrowed = runJson([...base, 'claim-narrow', '--agent', 'cap', '--parent', 'src', '--child', 'src/core.rs']);
  assert.equal(narrowed.resource, 'src/core.rs');

  const hoReq = runJson([...base, 'handoff-request', '--from', 'cap', '--to', 'w1', '--reason', 'take core', 'src/core.rs']);
  assert.equal(hoReq.state, 'pending');

  const hoList = runJson([...base, 'handoffs']);
  assert.ok(hoList.handoffs.some((h) => h.id === hoReq.id));

  const blocked = runJson([...base, 'blocked']);
  assert.equal(blocked.pendingHandoffs.length, 1);

  const hoAcc = runJson([...base, 'handoff-respond', '--id', hoReq.id, '--responder', 'w1', '--accept']);
  assert.equal(hoAcc.state, 'accepted');

  const rel = runJson([...base, 'release', '--agent', 'w1', 'src/core.rs']);
  assert.equal(rel.released, true);

  const orphanCancel = runJson([...base, 'handoff-cancel-orphan']);
  assert.equal(orphanCancel.cancelled, 0);

  // Machine-scope browser slot claim (Phase 10) + branch ownership
  const browserClaim = runJson([...base, 'claim', '--scope', 'machine', '--agent', 'w1', 'browser']);
  assert.equal(browserClaim.scope, 'machine');
  runJson([...base, 'release', '--scope', 'machine', '--agent', 'w1', 'browser']);

  const brClaim = runJson([...base, 'branch', '--claim', 'feat/v2', '--agent', 'w1']);
  assert.equal(brClaim.resource, 'feat/v2');
  const brList = runJson([...base, 'branches']);
  assert.ok(Array.isArray(brList.branches));

  // Detect-group & group-agents
  const dg = runJson([...base, 'detect-group']);
  assert.equal(typeof dg.git, 'boolean');
  const ga = runJson([...base, 'group-agents', '--group-id', 'g-none']);
  assert.ok(Array.isArray(ga.agents));

  // Processes register + liveness list
  const procReg = runJson([...base, 'processes', '--register', '--pid', String(process.pid), '--agent', 'w1', '--command', 'node-test']);
  assert.equal(procReg.ok, true);
  const procList = runJson([...base, 'processes']);
  assert.ok(procList.processes.some((p) => p.pid === process.pid && p.alive === true));

  // Bulletin set, get & ack
  const bul = runJson([...base, 'bulletin', '--set', 'Freeze main branch before release']);
  assert.equal(bul.body, 'Freeze main branch before release');
  const bulGet = runJson([...base, 'bulletin']);
  assert.equal(bulGet.body, 'Freeze main branch before release');
  const bulAck = runJson([...base, 'bulletin', '--ack-agent', 'w1', '--revision', '1']);
  assert.equal(bulAck.acked, true);

  // Markdown work-import, task-upsert, task-complete, tasks & alias `work`
  const roadmapFile = path.join(tmp, 'roadmap.md');
  fs.writeFileSync(roadmapFile, '## Phase A\n- [x] Done item\n- [ ] Open item\n');
  const imported = runJson([...base, 'work-import', roadmapFile]);
  assert.ok(imported.imported >= 2);
  const upserted = runJson([...base, 'task-upsert', '--title', 'Manual task', '--owner', 'w1']);
  assert.equal(upserted.ok, true);
  const doneTask = runJson([...base, 'task-complete', '--id', upserted.id]);
  assert.equal(doneTask.completed, true);
  const taskList = runJson([...base, 'work']);
  assert.ok(Array.isArray(taskList.items) && taskList.items.length >= 3);

  // Attachments + fetch + audit
  const attPath = path.join(tmp, 'spec.txt');
  fs.writeFileSync(attPath, 'binary-safe-payload');
  const attSend = runJson([...base, 'send', '--from', 'cap', '--to', 'w1', '--attach', attPath, 'attached']);
  const sha = attSend.attachment.sha256;
  const fetchDir = path.join(tmp, 'out');
  const fetched = runJson([...base, 'fetch', sha, '--out', fetchDir]);
  assert.equal(fs.readFileSync(fetched.path, 'utf8'), 'binary-safe-payload');
  const audit = runJson([...base, 'audit-attachments']);
  assert.equal(audit.verified, 1);
  assert.equal(audit.corrupted.length, 0);

  // Usage, export, restore, compact
  const usage = runJson([...base, 'usage']);
  assert.ok(usage.dbBytes > 0);
  const exportFile = path.join(tmp, 'snapshot.json');
  fs.writeFileSync(exportFile, runCli([...base, 'export']));
  const restored = runJson([...base, 'restore', exportFile]);
  assert.ok(restored.agents >= 2);
  const compacted = runJson([...base, 'compact', '--days', '0']);
  assert.equal(typeof compacted, 'object');

  // Ask human escalation & diagnose-codex
  const esc = runJson([...base, 'ask-human', '--from', 'cap', '--urgency', 'blocker', '--title', 'Need review', 'Check PR']);
  assert.equal(esc.urgency, 'blocker');
  const diag = runJson([...base, 'diagnose-codex', '--socket', path.join(tmp, 'absent.sock')]);
  assert.equal(diag.errorCategory, 'ENOENT');

  // Token issue + remote management
  const tok = runJson([...base, 'token-issue', '--role', 'collaborator']);
  assert.ok(tok.token.startsWith('ar_'));
  const remOn = runJson([...base, 'remote', 'on']);
  assert.equal(remOn.remoteEnabled, true);
  const remStatus = runJson([...base, 'remote', 'status']);
  assert.ok(remStatus.tokens.length >= 1);
  const remOff = runJson([...base, 'remote', 'off']);
  assert.equal(remOff.remoteEnabled, false);

  // Retire & prune (w1 holds branch claim so prune_safe preserves it; temp-w has no obligations so prune removes it)
  runJson([...base, 'register', 'temp-w', '--role', 'worker']);
  const retTemp = runJson([...base, 'retire', 'temp-w']);
  assert.equal(retTemp.retired, 'temp-w');
  const ret = runJson([...base, 'retire', 'w1']);
  assert.equal(ret.retired, 'w1');
  const pruned = runJson([...base, 'prune']);
  assert.ok(pruned.pruned >= 1);
});

test('v2 CLI: setup, launch, gate thresholds, and non-destructive v1 state.json migration', { skip: SKIP_NO_BIN }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-cli-mig-'));
  const project = path.join(tmp, 'proj');
  fs.mkdirSync(project);
  const db = path.join(tmp, 'relay.db');
  const uds = path.join(tmp, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];

  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Gate passes under generous thresholds and fails when min-free-gb is unreachable
  const gateOk = runJson(['gate', '--max-swap-gb', '9999', '--max-load', '9999', '--min-free-gb', '0']);
  assert.equal(gateOk.ok, true);
  assert.ok(gateOk.cpus >= 1);
  assert.throws(() => runCli(['gate', '--min-free-gb', '999999999']), { status: 1 });

  // Setup idempotency
  const codexToml = path.join(project, 'codex.toml');
  const setup1 = runJson([...base, 'setup', '--codex-toml', codexToml]);
  assert.equal(setup1.ok, true);
  assert.ok(fs.existsSync(path.join(project, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(project, 'CLAUDE.md')));
  assert.ok(fs.existsSync(path.join(project, '.mcp.json')));
  assert.ok(fs.existsSync(path.join(project, '.opencode', 'plugins', 'agent-relay.mjs')));
  assert.ok(fs.existsSync(codexToml));

  // Launch registers agent
  const launch = runJson([...base, 'launch', 'auto-worker']);
  assert.equal(launch.ok, true);

  // Non-destructive v1 state.json migration (v0.9 rooms-array format)
  const legacyDir = path.join(tmp, 'legacy');
  fs.mkdirSync(legacyDir);
  const legacyState = path.join(legacyDir, 'state.json');
  fs.writeFileSync(legacyState, JSON.stringify({
    version: 1,
    nextCursor: 2,
    rooms: [{
      project,
      agents: [{ agentId: 'legacy-a', runner: 'claude', state: 'live' }],
      messages: [{
        cursor: 1,
        id: 'm-legacy-1',
        from: 'legacy-a',
        to: '*',
        body: 'migrated hello',
        createdAt: new Date().toISOString(),
      }],
      claims: [],
    }],
  }));
  const migDb = path.join(legacyDir, 'relay.db');
  const mig = runJson(['--db', migDb, 'migrate', '--from', legacyState]);
  assert.equal(mig.rooms, 1);
  assert.equal(mig.agents, 1);
  assert.equal(mig.messages, 1);
  assert.ok(fs.existsSync(`${legacyState}.v1-backup`), 'legacy state.json must be preserved as .v1-backup');
});

test('a command that starts the relay returns, and the relay stays', { skip: SKIP_NO_BIN }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-cold-'));
  const udsPath = socketPath(path.join(root, 'relay.sock'));
  let relay = 0;
  t.after(() => {
    try { process.kill(relay || Number(fs.readFileSync(path.join(root, 'daemon.pid'), 'utf8'))); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
  });
  const out = execFileSync(
    BIN,
    ['--db', path.join(root, 'relay.db'), '--uds', udsPath, '--project', root, '--auto-spawn', 'launch', 'first'],
    { encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(JSON.parse(out).daemonActive, true);
  relay = Number(fs.readFileSync(path.join(root, 'daemon.pid'), 'utf8'));
  process.kill(relay, 0);
});
