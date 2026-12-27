import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createOpenCodeRelayShim } from '../lib/opencode-shim.mjs';
import { freePort, socketPath, stopProcess, trackProcess } from './support/v2-client.mjs';
import { verifyTeamJwt } from '../worker/team-worker.mjs';
import { createSandboxProvider, assertToSCompliantMode } from '../worker/sandbox-provider.mjs';

const DEFAULT_BIN = path.resolve('target/release', process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay');
const BIN = process.env.AGENT_RELAY_BIN || DEFAULT_BIN;
const SKIP_NO_BIN = !process.env.AGENT_RELAY_BIN && !fs.existsSync(BIN) ? 'Rust v2 binary not built (set AGENT_RELAY_BIN or run cargo build --release)' : false;

function udsRpc(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath(sockPath));
    let buf = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(buf.trim())); } catch (error) { reject(error); }
      s.destroy();
    };
    s.setEncoding('utf8');
    s.on('connect', () => { s.write(`${JSON.stringify(payload)}\n`); });
    s.on('data', (c) => { buf += c; if (buf.includes('\n')) finish(); });
    s.on('end', finish);
    s.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
  });
}

async function waitForHealth(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Daemon failed to become healthy');
}

// Every child talks to the relay of its own test, never to one that already runs on this computer.
const ownRelay = (udsPath) => { process.env.AGENT_RELAY_SOCK = udsPath; };

test('Agent Relay v2 end-to-end conformance across Phases 1–10', { skip: SKIP_NO_BIN }, async (t) => {
  assert.ok(fs.existsSync(BIN), `Release binary must exist at ${BIN}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-e2e-'));
  const dbPath = path.join(tmp, 'relay.db');
  const udsPath = socketPath(path.join(tmp, 'relay.sock'));
  ownRelay(udsPath);
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const baseUrl = ['http', '://', host].join('');
  const wsUrl = ['ws', '://', host, '/ws'].join('');

  const daemon = trackProcess(spawn(BIN, ['--db', dbPath, '--uds', udsPath, 'daemon', '--http', host, '--control'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  t.after(async () => {
    await stopProcess(daemon);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const health = await waitForHealth(baseUrl);
  assert.equal(health.engine, 'agent-relay-v2-rust');

  // Phase 3: UDS socket 0600 permissions + single-frame RPC
  if (process.platform !== 'win32') {
    const stat = fs.statSync(udsPath);
    assert.equal(stat.mode & 0o777, 0o600, 'UDS socket should be mode 0600');
  }

  const regCap = await udsRpc(udsPath, {
    op: 'register',
    project: tmp,
    params: { agentId: 'captain', role: 'captain', sessionId: 'sess-cap-1', runner: 'claude' },
  });
  assert.equal(regCap.ok, true);

  // Phase 2: Session takeover protection
  const hijack = await udsRpc(udsPath, {
    op: 'register',
    project: tmp,
    params: { agentId: 'captain', role: 'captain', sessionId: 'sess-evil' },
  });
  assert.equal(hijack.ok, false);

  await udsRpc(udsPath, {
    op: 'register',
    project: tmp,
    params: { agentId: 'worker-1', role: 'worker', parentAgentId: 'captain', runner: 'codex' },
  });

  // Phase 3 & 6: Live UDS push + OpenCode shim subscribe/toast/drain
  const toasts = [];
  const shim = createOpenCodeRelayShim({
    bin: BIN,
    socketPath: udsPath,
    project: tmp,
    agentId: 'worker-1',
    onToast: (m) => toasts.push(m),
  });
  const unsub = shim.subscribe();
  await new Promise((r) => setTimeout(r, 80));

  const sent = await udsRpc(udsPath, {
    op: 'send',
    project: tmp,
    params: { from: 'captain', to: 'worker-1', body: 'Hello @serge from v2' },
  });
  assert.equal(sent.ok, true);
  assert.deepEqual(sent.result.mentions, ['serge']);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(toasts.length, 1);
  assert.equal(shim.drainNextTurnContext().length, 1);
  unsub();

  // Phase 2: Honest receipt + nonce-bound ack + pending split
  const cursor = sent.result.message.cursor;
  const pendBefore = await udsRpc(udsPath, { op: 'pending', project: tmp, params: {} });
  assert.equal(pendBefore.result.total, 1);

  await udsRpc(udsPath, { op: 'ack', project: tmp, params: { agentId: 'worker-1', through: cursor, sessionNonce: 'n-1' } });
  const rcpt = await udsRpc(udsPath, { op: 'receipt', project: tmp, params: { cursor } });
  assert.equal(rcpt.result.recipients[0].bound, true);

  // Phase 4: Pairing -> Approve -> One-time DashMap handover -> Remote Threat Model
  const pairRes = await fetch(`${baseUrl}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: tmp, agentHint: 'cloud-worker' }),
  }).then((r) => r.json());
  assert.equal(pairRes.ok, true);
  const pairingId = pairRes.result.pairingId;

  await fetch(`${baseUrl}/pair/${pairingId}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'collaborator' }),
  });
  const collected = await fetch(`${baseUrl}/pair/${pairingId}`).then((r) => r.json());
  assert.equal(collected.result.state, 'approved');
  const remoteToken = collected.result.token;
  assert.ok(remoteToken.startsWith('ar_'));

  // Remote threat model blocks `prune`
  const deniedPrune = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${remoteToken}` },
    body: JSON.stringify({ op: 'prune', project: tmp, params: {} }),
  });
  assert.equal(deniedPrune.status, 403);

  // Single-agent identity binding on first remote register
  const okReg = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${remoteToken}` },
    body: JSON.stringify({ op: 'register', project: tmp, params: { agentId: 'cloud-1' } }),
  });
  assert.equal(okReg.status, 200);
  const impersonate = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${remoteToken}` },
    body: JSON.stringify({ op: 'register', project: tmp, params: { agentId: 'cloud-2' } }),
  });
  assert.equal(impersonate.status, 403);

  // Phase 5 & 8: All 6 embedded dashboard views + ETag 304 + PWA + Captain Rollup + Control Mode
  for (const route of ['/', '/roadmap/', '/branches/', '/agents/', '/messages/', '/claims/']) {
    const r = await fetch(`${baseUrl}${route}`);
    assert.equal(r.status, 200, `Route ${route} should return 200`);
    const etag = r.headers.get('etag');
    assert.ok(etag, `Route ${route} should emit ETag`);
    const r304 = await fetch(`${baseUrl}${route}`, { headers: { 'if-none-match': etag } });
    assert.equal(r304.status, 304);
  }
  const pwaRes = await fetch(`${baseUrl}/pwa`);
  assert.equal(pwaRes.status, 200);
  const vapid = await fetch(`${baseUrl}/api/v1/vapid-public-key`).then((r) => r.json());
  assert.ok(vapid.publicKey);

  const caps = await fetch(`${baseUrl}/api/v1/captains?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.equal(caps.captains.length, 1);
  assert.equal(caps.captains[0].workers.length, 1);

  const esc = await udsRpc(udsPath, {
    op: 'ask_human',
    project: tmp,
    params: { from: 'captain', urgency: 'blocker', title: 'Approve deploy?', body: 'All tests green' },
  });
  const resolved = await fetch(`${baseUrl}/api/v1/control/respond-human`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: esc.result.id, response: 'Approved', respondedBy: 'serge' }),
  }).then((r) => r.json());
  assert.equal(resolved.result.resolved, true);

  // Phase 6: Native CLI setup, gate, doctor, and MCP stdio server (38 tools)
  const gateOut = JSON.parse(execFileSync(BIN, ['gate'], { encoding: 'utf8' }));
  assert.equal(gateOut.ok, true);
  assert.ok(gateOut.cpus >= 1);

  const setupDir = path.join(tmp, 'proj-setup');
  fs.mkdirSync(setupDir);
  const setupOut = JSON.parse(execFileSync(BIN, ['--project', setupDir, 'setup', '--codex-toml', path.join(setupDir, 'config.toml')], { encoding: 'utf8' }));
  assert.equal(setupOut.ok, true);
  assert.ok(fs.existsSync(path.join(setupDir, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(setupDir, '.mcp.json')));
  assert.ok(fs.existsSync(path.join(setupDir, 'config.toml')));

  // MCP stdio tools/list check
  const mcpProc = spawn(BIN, ['--db', dbPath, '--uds', udsPath, '--project', tmp, 'mcp'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const mcpResp = await new Promise((resolve) => {
    let out = '';
    mcpProc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('\n')) resolve(JSON.parse(out.split('\n')[0]));
    });
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  });
  await stopProcess(mcpProc);
  assert.ok(mcpResp.result.tools.length >= 34);

  // Phase 9: Fleet node join over WebSocket syncing fleet_settings
  await udsRpc(udsPath, { op: 'fleet_settings_set', project: tmp, params: { key: 'default_model', value: 'claude-opus-4' } });
  const followerDb = path.join(tmp, 'follower.db');
  execFileSync(BIN, ['--db', followerDb, 'node-join', wsUrl, '--node-id', 'mac-secondary', '--once'], { encoding: 'utf8' });
  const nodes = await udsRpc(udsPath, { op: 'fleet_nodes', project: tmp, params: {} });
  assert.ok(nodes.result.nodes.some((n) => n.node_id === 'mac-secondary'));

  // Phase 10: GitHub Webhook PR Cache + SandboxProvider scope (local Docker/SSH + opt-in adapters; Lifo/Unkernel/Cloudflare experimental) + ToS OAuth Guard
  const wh = await fetch(`${baseUrl}/webhooks/github`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: tmp, pull_request: { number: 42, title: 'v2 Rust', state: 'open', head: { ref: 'feat/v2' } } }),
  }).then((r) => r.json());
  assert.equal(wh.result.cached, true);
  const prs = await udsRpc(udsPath, { op: 'pr_cache_list', project: tmp, params: {} });
  assert.equal(prs.result.prs[0].prNumber, 42);

  assert.throws(() => assertToSCompliantMode({ executionMode: 'full-cloud-subagent', envVars: { CLAUDE_OAUTH_TOKEN: 'secret' } }));
  const lifo = createSandboxProvider('lifo');
  await assert.rejects(() => lifo.spawn({ sandboxId: 'lifo-1' }), /experimental|not bundled/i);
  const lifoBrowser = createSandboxProvider('lifo-browser');
  await assert.rejects(() => lifoBrowser.spawn({ sandboxId: 'lifo-b1' }), /experimental|not bundled/i);
  const unkernel = createSandboxProvider('unkernel');
  await assert.rejects(() => unkernel.spawn({ sandboxId: 'unk-1' }), /experimental|not bundled/i);
  const cloudflare = createSandboxProvider('cloudflare', {});
  await assert.rejects(() => cloudflare.spawn({ sandboxId: 'cf-1' }), /experimental|not configured/i);

  // Phase 5 & 8: Exact v0.9 Dashboard Parity Routes + Web Push Subscribe + honest Sandboxes PWA + Tokens
  const projRes = await fetch(`${baseUrl}/api/v1/projects`).then((r) => r.json());
  assert.ok(Array.isArray(projRes.projects) && projRes.projects.length >= 1);

  const snapRes = await fetch(`${baseUrl}/api/v1/snapshot?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.ok(snapRes.overview && Array.isArray(snapRes.messages));

  const workRes = await fetch(`${baseUrl}/api/v1/work?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.ok(Array.isArray(workRes.items));

  const ownRes = await fetch(`${baseUrl}/api/v1/ownership?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.ok(Array.isArray(ownRes.branches));

  const usageRes = await fetch(`${baseUrl}/api/v1/usage?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.ok(usageRes.dbBytes > 0);

  const histRes = await fetch(`${baseUrl}/api/v1/history?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.ok(Array.isArray(histRes.messages));

  const subRes = await fetch(`${baseUrl}/api/v1/push/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: tmp, endpoint: 'push-test-endpoint', p256dh: 'k1', auth: 'a1' }),
  }).then((r) => r.json());
  assert.equal(subRes.result.subscribed, true);

  const subsList = await fetch(`${baseUrl}/api/v1/push/subscriptions?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.equal(subsList.subscriptions.length, 1);

  const pwaBody = await (await fetch(`${baseUrl}/pwa`)).text();
  assert.match(pwaBody, /Experimental sandbox tiers/);
  assert.doesNotMatch(pwaBody, /Launch Lifo Browser Preview/);
  assert.match(pwaBody, /Enable Web Push/);

  // Phase 6: New CLI parity subcommands (launch, bulletin, outbox, receipt, history, usage, claim-narrow, remote status/tokens)
  const launchOut = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'launch', 'cli-worker'], { encoding: 'utf8' }));
  assert.equal(launchOut.ok, true);

  const bulSet = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'bulletin', '--set', 'Release v2.0'], { encoding: 'utf8' }));
  assert.equal(bulSet.body, 'Release v2.0');

  const outboxOut = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'outbox', 'captain'], { encoding: 'utf8' }));
  assert.ok(outboxOut.length >= 1);

  const rcptOut = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'receipt', String(cursor)], { encoding: 'utf8' }));
  assert.equal(rcptOut.cursor, cursor);

  const histOut = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'history', '--limit', '10'], { encoding: 'utf8' }));
  assert.ok(histOut.length >= 1);

  const usageOut = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'usage'], { encoding: 'utf8' }));
  assert.ok(usageOut.agents >= 3);

  execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'claim', '--agent', 'cli-worker', 'crates'], { encoding: 'utf8' });
  const narrowed = JSON.parse(
    execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'claim-narrow', '--agent', 'cli-worker', '--parent', 'crates', '--child', 'crates/relay-cli'], { encoding: 'utf8' })
  );
  assert.equal(narrowed.resource, 'crates/relay-cli');

  const remStatus = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'remote', 'status'], { encoding: 'utf8' }));
  assert.ok(Array.isArray(remStatus.tokens) && remStatus.tokens.length >= 1);

  // WebCrypto HS256 JWT verification in team-worker.mjs
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = b64u({ alg: 'HS256', typ: 'JWT' });
  const payload = b64u({ sub: 'serge', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('super-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${header}.${payload}`))).toString('base64url');
  const verified = await verifyTeamJwt(`${header}.${payload}.${sig}`, 'super-secret');
  assert.equal(verified.sub, 'serge');
  assert.equal(verified.role, 'owner');

  // Phase 2 & 3: Binary attachments roundtrip + SHA-256 corrupt-file rejection + audit
  const attSrc = path.join(tmp, 'sample.txt');
  fs.writeFileSync(attSrc, 'agent-relay-v2-attachment-payload');
  const sendAtt = JSON.parse(
    execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'send', '--from', 'captain', '--to', 'worker-1', '--attach', attSrc, 'with file'], { encoding: 'utf8' }),
  );
  assert.ok(sendAtt.attachment?.sha256);
  const sha = sendAtt.attachment.sha256;
  const fetchOutDir = path.join(tmp, 'fetched');
  const fetchOut = JSON.parse(
    execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'fetch', sha, '--out', fetchOutDir], { encoding: 'utf8' }),
  );
  assert.equal(fetchOut.sha256, sha);
  assert.equal(fs.readFileSync(fetchOut.path, 'utf8'), 'agent-relay-v2-attachment-payload');

  const auditClean = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'audit-attachments'], { encoding: 'utf8' }));
  assert.equal(auditClean.verified, 1);
  assert.equal(auditClean.corrupted.length, 0);

  // Corrupt the attachment on disk and confirm fetch refuses it
  const attDiskPath = path.join(path.dirname(dbPath), 'attachments', sha);
  fs.writeFileSync(attDiskPath, 'corrupted-bytes');
  assert.throws(() => execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'fetch', sha, '--out', fetchOutDir], { stdio: 'pipe' }));

  // Phase 6: OpenCode plugin installation in setup + gate threshold breach exit code 1
  assert.ok(fs.existsSync(path.join(setupDir, '.opencode', 'plugins', 'agent-relay.mjs')));
  assert.throws(() => execFileSync(BIN, ['gate', '--min-free-gb', '999999999'], { stdio: 'pipe' }));

  // Phase 4: Remote CLI parity (on, off, dashboard, access)
  const remOn = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'remote', 'on'], { encoding: 'utf8' }));
  assert.equal(remOn.remoteEnabled, true);
  const remDash = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'remote', 'dashboard'], { encoding: 'utf8' }));
  assert.ok(remDash.dashboardUrl);
  const remAccess = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'remote', 'access'], { encoding: 'utf8' }));
  assert.ok(Array.isArray(remAccess.requiredEnvVars));
  const remOff = JSON.parse(execFileSync(BIN, ['--db', dbPath, '--project', tmp, 'remote', 'off'], { encoding: 'utf8' }));
  assert.equal(remOff.remoteEnabled, false);

  // Phase 8: PWA controls & sub-agent chatter toggle present
  assert.match(pwaBody, /Hide sub-agent chatter/);
  assert.match(pwaBody, /approvePairBtn/);
  assert.match(pwaBody, /Nudge/);

  // Phase 9: Fleet sync RPC op
  const fleetSync = await udsRpc(udsPath, {
    op: 'fleet_sync',
    project: tmp,
    params: { nodeId: 'mac-secondary', rooms: [{ id: 'r1' }], agents: [] },
  });
  assert.equal(fleetSync.ok, true);
  assert.equal(fleetSync.result.synced, true);
});

test('Phase 5: Dashboard bearer-secret auth enforced across /api/v1/* read routes', { skip: SKIP_NO_BIN }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-auth-'));
  const dbPath = path.join(tmp, 'relay.db');
  const udsPath = socketPath(path.join(tmp, 'relay.sock'));
  ownRelay(udsPath);
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const baseUrl = ['http', '://', host].join('');
  const secret = 'dash-super-secret-token';

  const daemon = trackProcess(spawn(BIN, ['--db', dbPath, '--uds', udsPath, 'daemon', '--http', host], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AGENT_RELAY_DASHBOARD_SECRET: secret },
  }));
  t.after(async () => {
    await stopProcess(daemon);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await waitForHealth(baseUrl);

  for (const ep of ['/api/v1/overview', '/api/v1/projects', '/api/v1/agents', '/api/v1/messages', '/api/v1/tokens']) {
    const unauth = await fetch(`${baseUrl}${ep}?project=${encodeURIComponent(tmp)}`);
    assert.equal(unauth.status, 401, `${ep} must reject unauthenticated requests when dashboard secret is set`);
    const authed = await fetch(`${baseUrl}${ep}?project=${encodeURIComponent(tmp)}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(authed.status, 200, `${ep} must accept valid Bearer dashboard secret`);
  }
});
