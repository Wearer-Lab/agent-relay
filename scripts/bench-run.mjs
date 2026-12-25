#!/usr/bin/env node
// Run a benchmark command, save its JSON stdout to a file, and record wall time
// plus sampled peak RSS for the spawned process (Linux /proc first, then ps).
//
// Usage:
//   node scripts/bench-run.mjs --out <file.json> [--meta <meta.json>] [--label <name>] -- <command> [args...]
//
// Example (legacy Node baseline from a v0.9.1 checkout):
//   node scripts/bench-run.mjs --out ../bench-artifacts/v2-baseline-node.json \
//     --meta ../bench-artifacts/v2-baseline-node.meta.json -- node scripts/bench-broker.mjs --json
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) {
  console.error('usage: node scripts/bench-run.mjs --out <file.json> [--meta <meta.json>] [--label <name>] -- <command> [args...]');
  process.exit(2);
}
const flags = argv.slice(0, sep);
const command = argv.slice(sep + 1);
const flag = (name, fallback) => {
  const i = flags.indexOf(name);
  return i >= 0 && i + 1 < flags.length ? flags[i + 1] : fallback;
};
const outPath = flag('--out');
if (!outPath) {
  console.error('bench-run: --out <file.json> is required');
  process.exit(2);
}
const metaPath = flag('--meta', outPath.replace(/\.json$/i, '') + '.meta.json');
const label = flag('--label', path.basename(command[0]));
const intervalMs = Math.max(10, Number(flag('--interval-ms', 25)) || 25);

function rssKb(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    if (m) return { kb: Number(m[1]), source: '/proc/status' };
  } catch {}
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const kb = Number(out);
    if (Number.isFinite(kb) && kb > 0) return { kb, source: 'ps' };
  } catch {}
  return null;
}

mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
mkdirSync(path.dirname(path.resolve(metaPath)), { recursive: true });
const fd = openSync(outPath, 'w');
const startedAt = new Date().toISOString();
const t0 = process.hrtime.bigint();
const child = spawn(command[0], command.slice(1), { stdio: ['ignore', fd, 'inherit'] });
let peak = { kb: 0, source: null };
let samples = 0;
const sample = () => {
  if (!child.pid) return;
  const r = rssKb(child.pid);
  if (!r) return;
  samples++;
  if (r.kb > peak.kb) peak = r;
};
const timer = setInterval(sample, intervalMs);
sample();
const finish = (exitCode, signal, error) => {
  clearInterval(timer);
  try { closeSync(fd); } catch {}
  const durationSeconds = +(Number(process.hrtime.bigint() - t0) / 1e9).toFixed(3);
  const meta = {
    label,
    command,
    startedAt,
    endedAt: new Date().toISOString(),
    durationSeconds,
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    exitCode,
    signal: signal ?? null,
    peakRssKb: peak.kb || null,
    peakRssMb: peak.kb ? +(peak.kb / 1024).toFixed(2) : null,
    rssSamples: samples,
    rssSource: peak.source,
    ...(error ? { error: String(error) } : {}),
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  console.log(JSON.stringify(meta));
  process.exit(error ? 1 : (exitCode ?? 1));
};
child.on('error', (err) => finish(null, null, err));
child.on('close', (code, signal) => finish(code, signal));
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { child.kill(sig); } catch {} });
}
