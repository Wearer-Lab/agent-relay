// Native OS hardware gate tests against the Rust `gate` CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {BIN, REPO_ROOT, SKIP_NO_BIN, runCli, tempDir} from './support/v2-client.mjs';

test('gate measures CPU, memory, swap, load and free disk and reports a JSON verdict', {skip: SKIP_NO_BIN}, async () => {
  const result = runCli(['gate'], {cwd: REPO_ROOT});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.breaches, []);
  assert.ok(Number.isInteger(report.cpus) && report.cpus > 0);
  assert.ok(typeof report.totalMemoryMb === 'number' && report.totalMemoryMb > 0);
  assert.ok(typeof report.availableMemoryMb === 'number' && report.availableMemoryMb >= 0);
  assert.ok(typeof report.usedSwapGb === 'number' && report.usedSwapGb >= 0);
  assert.ok(typeof report.loadAvg1m === 'number' && report.loadAvg1m >= 0);
  assert.ok(typeof report.freeDiskGb === 'number' && report.freeDiskGb > 0);
  assert.equal(report.path, await fs.realpath(REPO_ROOT));
  assert.equal(typeof report.recommendCloudSpillover, 'boolean');
});

test('gate refuses each exceeded threshold with exit code 1 and meaningful breaches', {skip: SKIP_NO_BIN}, () => {
  const disk = runCli(['gate', '--min-free-gb', '1000000000'], {cwd: REPO_ROOT});
  assert.equal(disk.status, 1);
  const diskReport = JSON.parse(disk.stdout);
  assert.equal(diskReport.ok, false);
  assert.ok(diskReport.breaches.some(line => /free disk .* below --min-free-gb/.test(line)), disk.stdout);
  assert.equal(diskReport.recommendCloudSpillover, true);

  const load = runCli(['gate', '--max-load=-1'], {cwd: REPO_ROOT});
  assert.equal(load.status, 1);
  const loadReport = JSON.parse(load.stdout);
  assert.ok(loadReport.breaches.some(line => /load .* exceeds --max-load/.test(line)), load.stdout);

  const swap = runCli(['gate', '--max-swap-gb=-1'], {cwd: REPO_ROOT});
  assert.equal(swap.status, 1);
  const swapReport = JSON.parse(swap.stdout);
  assert.ok(swapReport.breaches.some(line => /swap .* exceeds --max-swap-gb/.test(line)), swap.stdout);
});

test('gate accepts generous bounds, canonicalizes --path, and reports every breach together', {skip: SKIP_NO_BIN}, async t => {
  const dir = await tempDir(t, 'relay-gate-');
  const sub = path.join(dir, 'nested');
  await fs.mkdir(sub);
  const pass = runCli(['gate', '--max-swap-gb', '1000000', '--max-load', '1000000', '--min-free-gb', '0', '--path', sub], {cwd: REPO_ROOT});
  assert.equal(pass.status, 0, pass.stderr);
  const report = JSON.parse(pass.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.path, await fs.realpath(sub));
  assert.deepEqual(report.breaches, []);

  const both = runCli(['gate', '--min-free-gb', '1000000000', '--max-load=-1', '--max-swap-gb=-1'], {cwd: REPO_ROOT});
  assert.equal(both.status, 1);
  const failed = JSON.parse(both.stdout);
  assert.equal(failed.ok, false);
  assert.equal(failed.breaches.length, 3);
  assert.ok(failed.breaches.some(line => line.startsWith('swap ')));
  assert.ok(failed.breaches.some(line => line.startsWith('load ')));
  assert.ok(failed.breaches.some(line => line.startsWith('free disk ')));
});

test('gate rejects invalid numeric flags through clap instead of fabricating numbers', {skip: SKIP_NO_BIN}, () => {
  const invalid = runCli(['gate', '--max-swap-gb', 'not-a-number']);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /invalid value|invalid digit/i);
  assert.ok(BIN);
});
