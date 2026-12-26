import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { socketPath, stopProcess, trackProcess } from './support/v2-client.mjs';

const DEFAULT_BIN = path.resolve('target/release', process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay');
const BIN = process.env.AGENT_RELAY_BIN || DEFAULT_BIN;
const SKIP_NO_BIN = !process.env.AGENT_RELAY_BIN && !fs.existsSync(BIN) ? 'Rust v2 binary not built (set AGENT_RELAY_BIN or run cargo build --release)' : false;

async function waitForHealth(baseUrl, proc, stderr = () => '') {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) throw new Error(`daemon exited ${proc.exitCode}: ${stderr()}`);
    try {
      const r = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Daemon failed to become healthy: ${stderr()}`);
}

async function startDaemon(t, { env = {}, control = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-v2-remote-'));
  const dbPath = path.join(tmp, 'relay.db');
  const udsPath = socketPath(path.join(tmp, 'relay.sock'));
  const port = 49100 + Math.floor(Math.random() * 800);
  const host = `127.0.0.1:${port}`;
  const baseUrl = `http://${host}`;
  const args = ['--db', dbPath, '--uds', udsPath, 'daemon', '--http', host];
  if (control) args.push('--control');

  const proc = trackProcess(spawn(BIN, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  }));
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  proc.stdout.on('data', () => {});
  t.after(async () => {
    await stopProcess(proc);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await waitForHealth(baseUrl, proc, () => stderr);
  return { tmp, dbPath, udsPath, host, baseUrl, proc };
}

test('v2 Remote Gateway: pairing, one-time DashMap handover, auth, ALLOWED/DENIED ops, binding, path scrubbing', { skip: SKIP_NO_BIN }, async (t) => {
  const { tmp, baseUrl } = await startDaemon(t);

  // Bad Origin header rejected on /pair
  const badOrigin = await fetch(`${baseUrl}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example.com' },
    body: JSON.stringify({ project: tmp, agentHint: 'cloud-1' }),
  });
  assert.equal(badOrigin.status, 403);

  // Pairing -> pending -> approve -> one-time token collection
  const pairRes = await fetch(`${baseUrl}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: tmp, agentHint: 'cloud-1' }),
  }).then((r) => r.json());
  assert.equal(pairRes.ok, true);
  assert.match(pairRes.result.code, /^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  const pairingId = pairRes.result.pairingId;

  const beforeApprove = await fetch(`${baseUrl}/pair/${pairingId}`).then((r) => r.json());
  assert.equal(beforeApprove.result.state, 'pending');

  const approved = await fetch(`${baseUrl}/pair/${pairingId}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'collaborator' }),
  }).then((r) => r.json());
  assert.equal(approved.result.approved, true);

  const collected = await fetch(`${baseUrl}/pair/${pairingId}`).then((r) => r.json());
  assert.equal(collected.result.state, 'approved');
  const token = collected.result.token;
  assert.ok(token.startsWith('ar_'));

  // Token is handed over only once (removed from DashMap)
  const secondPoll = await fetch(`${baseUrl}/pair/${pairingId}`).then((r) => r.json());
  assert.equal(secondPoll.result.token, undefined);
  assert.equal(secondPoll.result.state, 'pending');

  // Missing or invalid bearer token -> 401
  const noAuth = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'agents', project: tmp, params: {} }),
  });
  assert.equal(noAuth.status, 401);

  const badAuth = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ar_invalid' },
    body: JSON.stringify({ op: 'agents', project: tmp, params: {} }),
  });
  assert.equal(badAuth.status, 401);

  const authHeaders = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

  // Denied ops are strictly blocked (403)
  for (const op of ['fetch', 'export', 'restore', 'prune', 'compact', 'usage', 'retire', 'processes_list', 'nonexistent_op']) {
    const r = await fetch(`${baseUrl}/remote/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ op, project: tmp, params: {} }),
    });
    assert.equal(r.status, 403, `remote op ${op} must be rejected with 403`);
  }

  // Shape checks: forced release and bulk sweep blocked (403)
  const forcedRel = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ op: 'release', project: tmp, params: { agentId: 'cloud-1', resource: 'src/a.rs', force: true } }),
  });
  assert.equal(forcedRel.status, 403);

  const bulkLeave = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ op: 'leave', project: tmp, params: { stale: true, apply: true } }),
  });
  assert.equal(bulkLeave.status, 403);

  // Single-agent identity binding on first register
  const reg1 = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ op: 'register', project: tmp, params: { agentId: 'cloud-1', runner: 'claude' } }),
  });
  assert.equal(reg1.status, 200);

  const reg2 = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ op: 'register', project: tmp, params: { agentId: 'cloud-impersonator', runner: 'claude' } }),
  });
  assert.equal(reg2.status, 403);

  // Path scrubbing: response never leaks the local project path
  const claimRes = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ op: 'claim', project: tmp, params: { agentId: 'cloud-1', resource: 'src/lib.rs' } }),
  });
  assert.equal(claimRes.status, 200);
  const claimText = await claimRes.text();
  assert.ok(!claimText.includes(tmp), 'remote response must scrub local project path');

  // Token revocation immediately invalidates token
  const tokensList = await fetch(`${baseUrl}/api/v1/tokens?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  assert.ok(tokensList.tokens.length >= 1);
  const prefix = tokensList.tokens[0].tokenHashPrefix;
  await fetch(`${baseUrl}/api/v1/tokens/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: tmp, tokenHashPrefix: prefix }),
  });
  const afterRevoke = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ op: 'agents', project: tmp, params: {} }),
  });
  assert.equal(afterRevoke.status, 401);
});

test('v2 Remote Gateway: max 5 pending pairings limit and Cloudflare Access header enforcement', { skip: SKIP_NO_BIN }, async (t) => {
  const { tmp, baseUrl } = await startDaemon(t, {
    env: {
      AGENT_RELAY_CF_ACCESS_CLIENT_ID: 'cf-test-id',
      AGENT_RELAY_CF_ACCESS_CLIENT_SECRET: 'cf-test-secret',
    },
  });

  // Create 5 pending pairings -> 6th must return 429
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${baseUrl}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: tmp, agentHint: `p-${i}` }),
    });
    assert.equal(r.status, 200, `pairing ${i + 1} should succeed`);
  }
  const sixth = await fetch(`${baseUrl}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: tmp, agentHint: 'p-6' }),
  });
  assert.equal(sixth.status, 429);

  // Approve first pairing to get a valid token, then verify CF-Access enforcement
  const pairings = await fetch(`${baseUrl}/api/v1/pairings?project=${encodeURIComponent(tmp)}`).then((r) => r.json());
  const pid = pairings.pairings[0].id;
  await fetch(`${baseUrl}/pair/${pid}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'collaborator' }),
  });
  const { result: { token } } = await fetch(`${baseUrl}/pair/${pid}`).then((r) => r.json());

  // Missing CF-Access headers -> 403
  const missingCf = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ op: 'agents', project: tmp, params: {} }),
  });
  assert.equal(missingCf.status, 403);

  // Wrong CF-Access secret -> 403
  const wrongCf = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'cf-access-client-id': 'cf-test-id',
      'cf-access-client-secret': 'wrong',
    },
    body: JSON.stringify({ op: 'agents', project: tmp, params: {} }),
  });
  assert.equal(wrongCf.status, 403);

  // Valid CF-Access headers -> 200
  const okCf = await fetch(`${baseUrl}/remote/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'cf-access-client-id': 'cf-test-id',
      'cf-access-client-secret': 'cf-test-secret',
    },
    body: JSON.stringify({ op: 'agents', project: tmp, params: {} }),
  });
  assert.equal(okCf.status, 200);
});
