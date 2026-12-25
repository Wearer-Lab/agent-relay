#!/usr/bin/env node
// Phase 0/7 CLI & Daemon RSS Benchmark: v0.9 Node CLI vs. v2.0 Rust static binary
// Measures send, inbox, ack, agents (50 iterations each) over SQLite WAL and live UDS,
// plus idle daemon RSS memory.
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';

const ITERATIONS = 50;
const tmp = mkdtempSync(path.join(tmpdir(), 'relay-cli-bench-'));
const db = path.join(tmp, 'relay.db');
const sock = path.join(tmp, 'relay.sock');
const bin = path.resolve(process.env.RELAY_BIN || 'target/release/agent-relay');
const rustOnly = process.argv.includes('--rust-only') || process.env.RELAY_BENCH_RUST_ONLY === '1';
const legacyCli = path.resolve(process.env.BENCH_LEGACY_CLI || 'bin/agent-relay.mjs');

function rssKb(pid) {
  // `ps` is available on macOS and Linux runners, but a sandbox can deny it.
  // Fall back to procfs on Linux so the idle RSS field is populated wherever possible.
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const kb = Number(out);
    if (Number.isFinite(kb) && kb > 0) return { rssKb: kb, source: 'ps' };
  } catch {}
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    if (match) return { rssKb: Number(match[1]), source: '/proc/status' };
  } catch {}
  return null;
}

function stats(label, times) {
  const sorted = [...times].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];
  return { label, iterations: sorted.length, p50Ms: +p50.toFixed(2), p99Ms: +p99.toFixed(2) };
}

function benchExec(label, cmd, args) {
  const times = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    execFileSync(cmd, args, { stdio: 'ignore' });
    times.push(performance.now() - t0);
  }
  return stats(label, times);
}

function udsRpc(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(sockPath);
    let buf = '';
    s.on('connect', () => s.end(`${JSON.stringify(payload)}\n`));
    s.on('data', (c) => { buf += c.toString('utf8'); });
    s.on('end', () => resolve(JSON.parse(buf.trim())));
    s.on('error', reject);
  });
}

async function benchUds(label, makePayload) {
  const times = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    await udsRpc(sock, makePayload(i));
    times.push(performance.now() - t0);
  }
  return stats(label, times);
}

async function main() {
  if (!existsSync(bin)) {
    throw new Error(`agent-relay binary not found at ${bin}; build it or set RELAY_BIN`);
  }
  const nodeHelp = rustOnly || !existsSync(legacyCli)
    ? null
    : benchExec('v0.9 Node CLI (--help)', process.execPath, [legacyCli, '--help']);
  const rustHelp = benchExec('v2.0 Rust CLI (--help)', bin, ['--help']);

  // Seed agents for direct CLI bench
  execFileSync(bin, ['--db', db, '--project', tmp, 'register', 'cap', '--role', 'captain'], { stdio: 'ignore' });
  execFileSync(bin, ['--db', db, '--project', tmp, 'register', 'w1', '--role', 'worker'], { stdio: 'ignore' });

  const rustCliSend = benchExec('v2.0 Rust CLI send (SQLite WAL)', bin, ['--db', db, '--project', tmp, 'send', '--from', 'cap', '--to', 'w1', 'ping']);
  const rustCliInbox = benchExec('v2.0 Rust CLI inbox (SQLite WAL)', bin, ['--db', db, '--project', tmp, 'inbox', 'w1']);
  const rustCliAck = benchExec('v2.0 Rust CLI ack (SQLite WAL)', bin, ['--db', db, '--project', tmp, 'ack', 'w1']);
  const rustCliAgents = benchExec('v2.0 Rust CLI agents (SQLite WAL)', bin, ['--db', db, '--project', tmp, 'agents']);

  // Start unified daemon on UDS + HTTP ephemeral port for UDS RPC bench + idle RSS
  const daemon = spawn(bin, ['--db', db, '--uds', sock, 'daemon', '--http', '127.0.0.1:0'], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  let uds = null;
  let idle = null;
  let daemonIdleRssMb = null;
  let daemonPostBenchRssMb = null;
  let daemonRssSource = null;
  try {
    for (let i = 0; i < 60 && !existsSync(sock); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!existsSync(sock)) throw new Error('daemon failed to create its UDS socket');
    // Idle sample is taken before any UDS RPC traffic, after the socket is ready.
    await new Promise((r) => setTimeout(r, 250));
    idle = rssKb(daemon.pid);
    if (idle) {
      daemonIdleRssMb = +(idle.rssKb / 1024).toFixed(2);
      daemonRssSource = idle.source;
    }

    uds = {
      send: await benchUds('v2.0 UDS RPC send', (i) => ({ op: 'send', project: tmp, params: { from: 'cap', to: 'w1', body: `uds-${i}` } })),
      inbox: await benchUds('v2.0 UDS RPC inbox', () => ({ op: 'inbox', project: tmp, params: { agentId: 'w1', limit: 20 } })),
      ack: await benchUds('v2.0 UDS RPC ack', () => ({ op: 'ack', project: tmp, params: { agentId: 'w1', through: 999999 } })),
      agents: await benchUds('v2.0 UDS RPC agents', () => ({ op: 'agents', project: tmp, params: {} })),
    };

    const post = rssKb(daemon.pid);
    if (post) daemonPostBenchRssMb = +(post.rssKb / 1024).toFixed(2);
  } finally {
    daemon.kill('SIGTERM');
    await new Promise((resolve) => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) return resolve();
      const timer = setTimeout(() => { try { daemon.kill('SIGKILL'); } catch {} resolve(); }, 2000);
      daemon.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(JSON.stringify({
    measuredAt: new Date().toISOString(),
    binary: bin,
    legacyCli: nodeHelp ? legacyCli : null,
    nodeVersion: process.version,
    nodeHelp,
    rustHelp,
    coldStartSpeedup: nodeHelp ? +(nodeHelp.p50Ms / rustHelp.p50Ms).toFixed(1) : null,
    cliDirectSqlite: {
      send: rustCliSend,
      inbox: rustCliInbox,
      ack: rustCliAck,
      agents: rustCliAgents,
    },
    udsDaemonRpc: uds,
    daemonIdleRssMb,
    daemonPostBenchRssMb,
    daemonRssSource,
    daemonPidObserved: daemon.pid,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
