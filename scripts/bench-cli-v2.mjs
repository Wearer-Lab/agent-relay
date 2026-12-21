#!/usr/bin/env node
// Phase 0/7 CLI & Daemon RSS Benchmark: v0.9 Node CLI vs. v2.0 Rust static binary
// Measures send, inbox, ack, agents (50 iterations each) over SQLite WAL and live UDS,
// plus idle daemon RSS memory.
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';

const ITERATIONS = 50;
const tmp = mkdtempSync(path.join(tmpdir(), 'relay-cli-bench-'));
const db = path.join(tmp, 'relay.db');
const sock = path.join(tmp, 'relay.sock');
const bin = path.resolve('target/release/agent-relay');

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
  const nodeHelp = benchExec('v0.9 Node CLI (--help)', process.execPath, ['bin/agent-relay.mjs', '--help']);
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
  for (let i = 0; i < 60 && !existsSync(sock); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }

  let uds = null;
  let daemonIdleRssMb = null;
  try {
    uds = {
      send: await benchUds('v2.0 UDS RPC send', (i) => ({ op: 'send', project: tmp, params: { from: 'cap', to: 'w1', body: `uds-${i}` } })),
      inbox: await benchUds('v2.0 UDS RPC inbox', () => ({ op: 'inbox', project: tmp, params: { agentId: 'w1', limit: 20 } })),
      ack: await benchUds('v2.0 UDS RPC ack', () => ({ op: 'ack', project: tmp, params: { agentId: 'w1', through: 999999 } })),
      agents: await benchUds('v2.0 UDS RPC agents', () => ({ op: 'agents', project: tmp, params: {} })),
    };

    try {
      const rssKb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(daemon.pid)], { encoding: 'utf8' }).trim());
      if (Number.isFinite(rssKb) && rssKb > 0) daemonIdleRssMb = +(rssKb / 1024).toFixed(2);
    } catch {}
  } finally {
    daemon.kill('SIGTERM');
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(JSON.stringify({
    nodeHelp,
    rustHelp,
    coldStartSpeedup: +(nodeHelp.p50Ms / rustHelp.p50Ms).toFixed(1),
    cliDirectSqlite: {
      send: rustCliSend,
      inbox: rustCliInbox,
      ack: rustCliAck,
      agents: rustCliAgents,
    },
    udsDaemonRpc: uds,
    daemonIdleRssMb,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
