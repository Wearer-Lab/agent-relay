#!/usr/bin/env node
// Benchmarks Agent Relay v2 daemon HTTP/WS gateway & embedded dashboard routes (Phase 4 & 5).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const bin = path.resolve(process.env.RELAY_BIN || 'target/release/agent-relay');
const outPath = process.env.BENCH_OUT || 'docs/roadmaps/reports/v2-gateway-dashboard-bench.json';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-gw-bench-'));
const dbPath = path.join(tmpDir, 'relay.db');
const udsPath = path.join(tmpDir, 'relay.sock');
const port = Number(process.env.BENCH_PORT || 48921);
const baseUrl = ['http', '://127.0.0.1:', port].join('');

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.round((s.length - 1) * p));
  return Math.round(s[idx] * 1000) / 1000;
}

if (!fs.existsSync(bin)) throw new Error(`agent-relay binary not found at ${bin}; build it or set RELAY_BIN`);
const daemon = spawn(bin, ['--db', dbPath, '--uds', udsPath, 'daemon', '--http', `127.0.0.1:${port}`, '--control'], {
  stdio: 'ignore',
});

async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    if (daemon.exitCode !== null) throw new Error(`daemon exited early with code ${daemon.exitCode}`);
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('daemon failed to start');
}

try {
  await waitHealth();

  // Issue a remote token via CLI
  const { execFileSync } = await import('node:child_process');
  const tokOut = JSON.parse(
    execFileSync(bin, ['--db', dbPath, '--project', tmpDir, 'token-issue', '--role', 'collaborator'], { encoding: 'utf8' })
  );
  const token = tokOut.token;

  // Seed 20 agents + 100 messages via /rpc
  for (let i = 0; i < 20; i++) {
    await fetch(`${baseUrl}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'register', project: tmpDir, params: { agentId: `a-${i}`, role: i === 0 ? 'captain' : 'worker' } }),
    });
  }
  for (let i = 0; i < 100; i++) {
    await fetch(`${baseUrl}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'send', project: tmpDir, params: { from: `a-${i % 10}`, to: `a-${(i + 1) % 10}`, body: `seed-${i}` } }),
    });
  }

  const N = 200;
  const snapLat = [];
  const dashLat = [];
  const rpcLat = [];

  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    const r = await fetch(`${baseUrl}/api/v1/snapshot?project=${encodeURIComponent(tmpDir)}`);
    await r.json();
    snapLat.push(performance.now() - t0);
  }

  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    const r = await fetch(`${baseUrl}/`);
    await r.text();
    dashLat.push(performance.now() - t0);
  }

  // Remote RPC (40 requests within default 60 burst token bucket)
  const M = 40;
  for (let i = 0; i < M; i++) {
    const t0 = performance.now();
    const r = await fetch(`${baseUrl}/remote/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ op: 'agents', project: tmpDir, params: {} }),
    });
    await r.json();
    rpcLat.push(performance.now() - t0);
  }

  const report = {
    engine: 'agent-relay-v2-rust-axum',
    measuredAt: new Date().toISOString(),
    binary: bin,
    nodeVersion: process.version,
    dashboardHtml: { count: N, p50Ms: pct(dashLat, 0.5), p99Ms: pct(dashLat, 0.99) },
    apiV1Snapshot: { count: N, p50Ms: pct(snapLat, 0.5), p99Ms: pct(snapLat, 0.99) },
    remoteRpcAuth: { count: M, p50Ms: pct(rpcLat, 0.5), p99Ms: pct(rpcLat, 0.99) },
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  daemon.kill('SIGTERM');
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
