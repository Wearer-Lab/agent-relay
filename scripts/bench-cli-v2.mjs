#!/usr/bin/env node
// Phase 0 CLI Cold-Start Benchmark: v0.9 Node CLI vs. v2.0 Rust static binary (50 iterations).
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { rmSync } from 'node:fs';

const ITERATIONS = 50;
const tmpDb = `/tmp/relay-cli-bench-${process.pid}.db`;

function bench(label, cmd, args) {
  const times = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    execFileSync(cmd, args, { stdio: 'ignore' });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length * 0.5)];
  const p99 = times[Math.floor(times.length * 0.99)];
  return { label, iterations: ITERATIONS, p50Ms: +p50.toFixed(2), p99Ms: +p99.toFixed(2) };
}

const nodeHelp = bench('v0.9 Node CLI (--help)', process.execPath, ['bin/agent-relay.mjs', '--help']);
const rustHelp = bench('v2.0 Rust CLI (--help)', './target/release/agent-relay', ['--help']);
const rustSend = bench('v2.0 Rust CLI (send -> SQLite WAL)', './target/release/agent-relay', [
  '--db', tmpDb, 'send', '--from', 'cap', '--to', 'w1', 'ping',
]);

for (const ext of ['', '-wal', '-shm']) {
  try { rmSync(`${tmpDb}${ext}`, { force: true }); } catch {}
}

console.log(JSON.stringify({
  nodeHelp,
  rustHelp,
  rustSend,
  coldStartSpeedup: +(nodeHelp.p50Ms / rustHelp.p50Ms).toFixed(1),
}, null, 2));
