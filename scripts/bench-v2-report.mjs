#!/usr/bin/env node
// Build a combined Agent Relay v2 benchmark report from raw benchmark JSON files.
// Fresh measurements are kept separate from the historical roadmap reference.
//
// Usage:
//   node scripts/bench-v2-report.mjs --out <report.json> \
//     --baseline <node-bench-broker.json> [--baseline-meta <node.meta.json>] \
//     --rust <relay-bench.json> [--rust-meta <relay-bench.meta.json>] \
//     --cli <bench-cli-v2.json> [--cli-meta <cli.meta.json>] \
//     --gateway <bench-gateway-dashboard.json> [--gateway-meta <gw.meta.json>] \
//     --binary <agent-relay-binary> [--baseline-ref v0.9.1] \
//     [--live-rss <live-daemon-rss.json>] [--replicates <replicates.json>] [--notes-file <notes.txt>]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const outPath = arg('out');
if (!outPath) {
  console.error('usage: node scripts/bench-v2-report.mjs --out <report.json> --baseline <json> --rust <json> --cli <json> --gateway <json> --binary <path>');
  process.exit(2);
}
const required = ['baseline', 'rust', 'cli', 'gateway', 'binary'];
for (const key of required) {
  const p = arg(key);
  if (!p || !existsSync(p)) {
    console.error(`bench-v2-report: missing --${key} file${p ? ` (${p})` : ''}`);
    process.exit(2);
  }
}
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const optionalJson = (p) => (p && existsSync(p) ? readJson(p) : null);
const tryCmd = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return null; }
};

const baseline = readJson(arg('baseline'));
const rust = readJson(arg('rust'));
const cli = readJson(arg('cli'));
const gateway = readJson(arg('gateway'));
const baselineMeta = optionalJson(arg('baseline-meta'));
const rustMeta = optionalJson(arg('rust-meta'));
const cliMeta = optionalJson(arg('cli-meta'));
const gatewayMeta = optionalJson(arg('gateway-meta'));
const liveRss = optionalJson(arg('live-rss'));
const replicates = optionalJson(arg('replicates'));
const notesFile = arg('notes-file');
const notes = notesFile && existsSync(notesFile)
  ? readFileSync(notesFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  : [];
const binaryPath = path.resolve(arg('binary'));
const binaryBytes = readFileSync(binaryPath);
const binaryInfo = {
  path: binaryPath,
  sizeBytes: binaryBytes.length,
  sha256: createHash('sha256').update(binaryBytes).digest('hex'),
  version: tryCmd(binaryPath, ['--version']),
  mtimeUtc: statSync(binaryPath).mtime.toISOString(),
};
const baselineRef = arg('baseline-ref');
const git = {
  commit: tryCmd('git', ['rev-parse', 'HEAD']),
  branch: tryCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD']),
};
const osVersion = process.platform === 'darwin'
  ? [tryCmd('sw_vers', ['-productName']), tryCmd('sw_vers', ['-productVersion']), tryCmd('sw_vers', ['-buildVersion'])].filter(Boolean).join(' ')
  : os.release();
const provenance = {
  platform: `${process.platform}-${process.arch}`,
  os: `${os.type()} ${os.release()} ${os.arch()}`,
  osVersion,
  kernel: tryCmd('uname', ['-srm']),
  nodeVersion: process.version,
  rustcVersion: tryCmd('rustc', ['--version']),
  cargoVersion: tryCmd('cargo', ['--version']),
  sourceCommit: git.commit,
  sourceBranch: git.branch,
  binary: binaryInfo,
  baseline: {
    label: baselineRef ? `legacy Node runtime (${baselineRef})` : 'legacy Node runtime in worktree',
    ref: baselineRef,
    nodeVersion: baselineMeta?.nodeVersion || process.version,
  },
  ci: process.env.GITHUB_ACTIONS === 'true'
    ? {
        workflow: process.env.GITHUB_WORKFLOW || null,
        runId: process.env.GITHUB_RUN_ID || null,
        runAttempt: process.env.GITHUB_RUN_ATTEMPT || null,
        sha: process.env.GITHUB_SHA || null,
        runnerOs: process.env.RUNNER_OS || null,
        runnerImage: process.env.ImageOS || null,
      }
    : null,
};

const round = (n, d = 3) => (typeof n === 'number' && Number.isFinite(n) ? +n.toFixed(d) : null);
const statusMin = (actual, min) => (typeof actual === 'number' ? (actual >= min ? 'met' : 'missed') : 'unmeasured');
const statusMax = (actual, max) => (typeof actual === 'number' ? (actual <= max ? 'met' : 'missed') : 'unmeasured');

const nodeLoad = baseline.load || {};
const nodeAfter = baseline.loadAfterCompaction || {};
const rustOps = rust.ops || {};
const cliSqlite = cli.cliDirectSqlite || {};
const uds = cli.udsDaemonRpc || {};

const idleRss = {
  benchmarkDaemon: {
    daemonIdleRssMb: cli.daemonIdleRssMb ?? null,
    daemonPostBenchRssMb: cli.daemonPostBenchRssMb ?? null,
    rssSource: cli.daemonRssSource ?? null,
    targetMaxMb: 15,
    idleStatus: statusMax(cli.daemonIdleRssMb, 15),
  },
  liveInstalledDaemon: liveRss || null,
};
const statuses = {
  groupCommitOpsPerSec: { target: '>= 20000', fresh: rust.groupCommit?.throughputOpsPerSec ?? null, status: statusMin(rust.groupCommit?.throughputOpsPerSec, 20000) },
  mixedOpsPerSec: { target: '>= 10000', fresh: rust.throughputOpsPerSec ?? null, status: statusMin(rust.throughputOpsPerSec, 10000) },
  sendP99Ms: { target: '<= 0.5', fresh: rustOps.send?.p99Ms ?? null, status: statusMax(rustOps.send?.p99Ms, 0.5) },
  claimP99Ms: { target: '<= 0.5', fresh: rustOps.claim?.p99Ms ?? null, status: statusMax(rustOps.claim?.p99Ms, 0.5) },
  ackP99Ms: { target: '<= 0.5', fresh: rustOps.ack?.p99Ms ?? null, status: statusMax(rustOps.ack?.p99Ms, 0.5) },
  pendingP99Ms: { target: '<= 2', fresh: rustOps.pending?.p99Ms ?? null, status: statusMax(rustOps.pending?.p99Ms, 2) },
  cliHelpP50Ms: { target: '< 4', fresh: cli.rustHelp?.p50Ms ?? null, status: statusMax(cli.rustHelp?.p50Ms, 4) },
  cliHelpSpeedup: {
    fresh: cli.coldStartSpeedup ?? null,
    nodeHelpP50Ms: cli.nodeHelp?.p50Ms ?? null,
    rustHelpP50Ms: cli.rustHelp?.p50Ms ?? null,
    status: 'informational',
  },
  cliDirectSqliteP50Ms: {
    send: cliSqlite.send?.p50Ms ?? null,
    inbox: cliSqlite.inbox?.p50Ms ?? null,
    ack: cliSqlite.ack?.p50Ms ?? null,
    agents: cliSqlite.agents?.p50Ms ?? null,
    target: 'spawn + 1 SQLite operation; no fixed numeric target',
    status: 'informational',
  },
  udsRpcP50Ms: Object.fromEntries(Object.entries(uds).map(([name, row]) => [name, {
    fresh: row?.p50Ms ?? null,
    p99: row?.p99Ms ?? null,
    target: '< 0.1',
    status: statusMax(row?.p50Ms, 0.1),
  }])),
  idleDaemonRssMb: idleRss.benchmarkDaemon,
};

const sideBySide = {
  targets: {
    groupCommitOpsPerSec: 20000,
    mixedOpsPerSec: 10000,
    writeP99Ms: 0.5,
    pendingP99Ms: 2,
    cliColdStartHelpP50Ms: 4,
    udsRpcP50Ms: 0.1,
    idleDaemonRssMb: 15,
  },
  freshNodeBaseline: {
    mixedOpsPerSecBeforeCompaction: nodeLoad.throughputOpsPerSec ?? null,
    mixedOpsPerSecAfterCompaction: nodeAfter.throughputOpsPerSec ?? null,
    ops: nodeLoad.ops ?? null,
    afterCompactionOps: nodeAfter.ops ?? null,
    errors: nodeLoad.errors ?? null,
    afterCompactionErrors: nodeAfter.errors ?? null,
    peakRssMb: baselineMeta?.peakRssMb ?? null,
    durationSeconds: baselineMeta?.durationSeconds ?? null,
    measuredAt: baselineMeta?.startedAt ?? null,
    note: 'Node baseline load is the legacy broker mixed-load bench (15 s, 25 long-pollers); throughput is total ops/s over that window. Peak RSS is the whole Node bench-broker process (fixture build, in-process broker and client traffic), not a steady-state idle daemon RSS.',
  },
  freshV2: {
    relayBench: rust,
    cli,
    gatewayDashboard: gateway,
    idleDaemonRss: idleRss,
    relayBenchMeta: rustMeta,
    cliMeta,
    gatewayMeta,
  },
  comparison: {
    mixedOpsPerSec: {
      nodeBaselineBeforeCompaction: nodeLoad.throughputOpsPerSec ?? null,
      nodeBaselineAfterCompaction: nodeAfter.throughputOpsPerSec ?? null,
      rustRelayBench: rust.throughputOpsPerSec ?? null,
      nodeBaselineNote: 'Legacy Node bench-broker reports mixed workload total ops/s over its 15 s window; Rust relay-bench throughputOpsPerSec is the sequential 6,800-op mixed loop average.',
      targetMin: 10000,
      status: statusMin(rust.throughputOpsPerSec, 10000),
      speedupVsNodeBeforeCompaction: nodeLoad.throughputOpsPerSec && rust.throughputOpsPerSec ? round(rust.throughputOpsPerSec / nodeLoad.throughputOpsPerSec, 1) : null,
      speedupVsNodeAfterCompaction: nodeAfter.throughputOpsPerSec && rust.throughputOpsPerSec ? round(rust.throughputOpsPerSec / nodeAfter.throughputOpsPerSec, 1) : null,
    },
    writeLatencyP99Ms: {
      send: { node: nodeLoad.ops?.send?.p99Ms ?? null, rust: rustOps.send?.p99Ms ?? null, targetMax: 0.5, status: statusMax(rustOps.send?.p99Ms, 0.5) },
      claim: { node: nodeLoad.ops?.claim?.p99Ms ?? null, rust: rustOps.claim?.p99Ms ?? null, targetMax: 0.5, status: statusMax(rustOps.claim?.p99Ms, 0.5) },
      ack: { node: nodeLoad.ops?.ack?.p99Ms ?? null, rust: rustOps.ack?.p99Ms ?? null, targetMax: 0.5, status: statusMax(rustOps.ack?.p99Ms, 0.5) },
      pending: { node: nodeLoad.ops?.pending?.p99Ms ?? null, rust: rustOps.pending?.p99Ms ?? null, targetMax: 2, status: statusMax(rustOps.pending?.p99Ms, 2), nodeNote: 'Legacy bench-broker does not expose a standalone pending aggregation op; the full JS scan is part of its mixed workload.' },
    },
    cliHelp: {
      nodeP50Ms: cli.nodeHelp?.p50Ms ?? null,
      rustP50Ms: cli.rustHelp?.p50Ms ?? null,
      speedup: cli.coldStartSpeedup ?? null,
      targetMaxMs: 4,
      status: statusMax(cli.rustHelp?.p50Ms, 4),
    },
    idleRssMb: {
      nodeBaselinePeakMb: baselineMeta?.peakRssMb ?? null,
      rustBenchmarkDaemonIdleMb: cli.daemonIdleRssMb ?? null,
      rustBenchmarkDaemonPostBenchMb: cli.daemonPostBenchRssMb ?? null,
      targetMaxMb: 15,
      status: statusMax(cli.daemonIdleRssMb, 15),
    },
  },
  statuses,
};

const historicalReference = {
  source: 'docs/roadmaps/v2-rust-sqlite-migration.md (Target Metrics table) and CHANGELOG.md',
  note: 'Historical solo Apple Silicon figures recorded in the roadmap/CHANGELOG. Not measurements from this run; kept for comparison only.',
  legacyNodeBaselineOpsPerSecApprox: 118,
  legacyNodeBaselineSendP99MsApprox: 170,
  groupCommitOpsPerSec: 73809.5,
  groupCommitP50Ms: 10.357,
  groupCommitP99Ms: 25.978,
  mixedOpsPerSec: 13422.7,
  sendP50Ms: 0.045,
  sendP99Ms: 0.148,
  claimP99Ms: 0.112,
  ackP50Ms: 0.026,
  ackP99Ms: 1.403,
  pendingP50Ms: 0.396,
  pendingP99Ms: 0.874,
  cliHelpNodeP50Ms: 45.83,
  cliHelpRustP50Ms: 4.87,
  cliHelpSpeedup: 9.4,
  cliDirectSqliteP50RangeMs: [6.14, 6.55],
  udsRpcP50Ms: { agents: 0.05, ack: 0.06, inbox: 0.08, send: 0.12 },
  idleDaemonRssMb: null,
  linuxBenchmark: 'pending CI runner',
};

const report = {
  schema: 'agent-relay-benchmark-report/v1',
  generatedAt: new Date().toISOString(),
  provenance,
  notes: notes.length ? notes : undefined,
  freshMeasurements: {
    legacyNodeBaseline: { raw: baseline, meta: baselineMeta },
    v2Rust: {
      relayBench: { raw: rust, meta: rustMeta },
      cli: { raw: cli, meta: cliMeta },
      gatewayDashboard: { raw: gateway, meta: gatewayMeta },
      liveRss: liveRss || undefined,
    },
    replicates: replicates || undefined,
  },
  sideBySide,
  historicalReference,
};
mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = [
    ['Group-commit ops/s (target >= 20000)', statuses.groupCommitOpsPerSec.fresh, statuses.groupCommitOpsPerSec.status],
    ['Mixed ops/s (target >= 10000)', statuses.mixedOpsPerSec.fresh, statuses.mixedOpsPerSec.status],
    ['send p99 ms (target <= 0.5)', statuses.sendP99Ms.fresh, statuses.sendP99Ms.status],
    ['claim p99 ms (target <= 0.5)', statuses.claimP99Ms.fresh, statuses.claimP99Ms.status],
    ['ack p99 ms (target <= 0.5)', statuses.ackP99Ms.fresh, statuses.ackP99Ms.status],
    ['pending p99 ms (target <= 2)', statuses.pendingP99Ms.fresh, statuses.pendingP99Ms.status],
    ['Rust CLI --help p50 ms (target < 4)', statuses.cliHelpP50Ms.fresh, statuses.cliHelpP50Ms.status],
    ['CLI --help speedup vs Node', statuses.cliHelpSpeedup.fresh, statuses.cliHelpSpeedup.status],
    ['Idle benchmark daemon RSS MB (target < 15)', idleRss.benchmarkDaemon.daemonIdleRssMb, idleRss.benchmarkDaemon.idleStatus],
  ];
  const lines = [
    '## Agent Relay v2 benchmark',
    '',
    `- commit: \`${provenance.sourceCommit}\``,
    `- binary: \`${provenance.binary.version}\` sha256 \`${provenance.binary.sha256.slice(0, 12)}…\``,
    `- OS: ${provenance.osVersion} (${provenance.platform})`,
    `- baseline: ${provenance.baseline.label}`,
    '',
    '| Metric | Fresh | Status |',
    '| --- | ---: | --- |',
    ...rows.map(([label, value, status]) => `| ${label} | ${value ?? 'n/a'} | ${status} |`),
    '',
    `Full JSON is in the \`v2-linux-benchmark\` workflow artifact.`,
    '',
  ];
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
}
console.log(`bench-v2-report: wrote ${outPath}`);
