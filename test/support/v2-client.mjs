// Shared black-box client helpers for the migrated legacy suites.
// Every test runs against the compiled Rust binary (AGENT_RELAY_BIN or target/release/agent-relay).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const EXE = process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay';
export const DEFAULT_BIN = path.join(REPO_ROOT, 'target', 'release', EXE);
export const BIN = process.env.AGENT_RELAY_BIN || DEFAULT_BIN;
export const SKIP_NO_BIN = !process.env.AGENT_RELAY_BIN && !fs.existsSync(BIN)
  ? 'Rust v2 binary not built (set AGENT_RELAY_BIN or run cargo build --release)' : false;

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Windows IPC needs a named-pipe path; translate filesystem-style test paths
// deterministically so CLI, daemon and Node clients all agree on the same pipe.
export function socketPath(p) {
  if (process.platform !== 'win32') return p;
  const raw = String(p);
  if (raw.toLowerCase().startsWith('\\\\.\\pipe\\')) return raw;
  const digest = crypto.createHash('sha1')
    .update(raw.toLowerCase().replaceAll('/', '\\'))
    .digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\agent-relay-${digest}`;
}

const trackedChildren = new Set();

export function trackProcess(proc) {
  trackedChildren.add(proc);
  proc.once('exit', () => trackedChildren.delete(proc));
  return proc;
}

export async function stopProcess(proc, graceMs = 2500) {
  if (!proc) return;
  trackedChildren.delete(proc);
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill('SIGTERM'); } catch {}
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      try { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); } catch {}
      resolve();
    }, graceMs);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function stopTrackedChildren() {
  await Promise.all([...trackedChildren].map(proc => stopProcess(proc)));
}

export async function tempDir(t, prefix = 'relay-v2-') {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await fsp.realpath(raw);
  // Stop daemons before removing their directory: on Windows open SQLite files
  // cannot be unlinked and rm retries would stall the whole test file.
  t.after(async () => {
    await stopTrackedChildren();
    try {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  });
  return dir;
}

export async function makeProject(t, root, name = 'project') {
  const project = path.join(root, name);
  await fsp.mkdir(project, { recursive: true });
  return fsp.realpath(project);
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function waitForHealth(baseUrl, proc, stderr = () => '', timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) throw new Error(`daemon exited ${proc.exitCode}: ${stderr()}`);
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      if (response.ok) return await response.json();
    } catch {}
    await sleep(40);
  }
  throw new Error(`daemon failed to become healthy at ${baseUrl}: ${stderr()}`);
}

export function runCli(args, { env = {}, cwd = REPO_ROOT, timeout = 30000, input } = {}) {
  const mergedEnv = { ...process.env, ...env };
  const hasUdsArg = args.some(arg => arg === '--uds' || String(arg).startsWith('--uds='));
  if (!hasUdsArg && !Object.prototype.hasOwnProperty.call(env, 'AGENT_RELAY_SOCK')) {
    // Never accidentally talk to a daemon running on the developer's real socket.
    mergedEnv.AGENT_RELAY_SOCK = path.join(os.tmpdir(), `relay-test-no-socket-${process.pid}.sock`);
  }
  if (mergedEnv.AGENT_RELAY_SOCK) mergedEnv.AGENT_RELAY_SOCK = socketPath(mergedEnv.AGENT_RELAY_SOCK);
  const mappedArgs = args.map((arg, index) => {
    if (index > 0 && args[index - 1] === '--uds') return socketPath(arg);
    if (String(arg).startsWith('--uds=')) return `--uds=${socketPath(String(arg).slice(6))}`;
    return arg;
  });
  return spawnSync(BIN, mappedArgs, {
    encoding: 'utf8',
    cwd,
    env: mergedEnv,
    timeout,
    input,
  });
}

export function cliJson(args, opts = {}) {
  const result = runCli(args, opts);
  assert.equal(result.status, 0, `CLI failed (${result.status}): ${args.join(' ')}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

export function cliText(args, opts = {}) {
  const result = runCli(args, opts);
  return result;
}

export function udsRpc(socketPathArg, payload) {
  const resolved = socketPath(socketPathArg);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(resolved);
    let buffer = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(buffer.trim())); } catch (error) { reject(error); }
      socket.destroy();
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => { socket.write(`${JSON.stringify(payload)}\n`); });
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.includes('\n')) finish();
    });
    socket.on('end', finish);
    socket.on('error', error => { if (!settled) { settled = true; reject(error); } });
  });
}

export function udsSubscribe(socketPathArg, { project, agentId, onEvent } = {}) {
  const resolved = socketPath(socketPathArg);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(resolved);
    const events = [];
    const waiters = [];
    let buffer = '';
    let subscribed = false;
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ op: 'subscribe', project, params: { agentId } })}\n`);
    });
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (!subscribed && message.subscribed) {
          subscribed = true;
          resolve({
            events,
            close: () => socket.destroy(),
            next: (predicate = () => true, timeoutMs = 4000) => {
              const found = events.find(predicate);
              if (found) { events.splice(events.indexOf(found), 1); return Promise.resolve(found); }
              return new Promise((resolveNext, rejectNext) => {
                const timer = setTimeout(() => {
                  waiters.splice(waiters.indexOf(waiter), 1);
                  rejectNext(new Error('timed out waiting for UDS event'));
                }, timeoutMs);
                const waiter = { predicate, resolve: event => { clearTimeout(timer); resolveNext(event); } };
                waiters.push(waiter);
              });
            },
          });
          continue;
        }
        events.push(message);
        onEvent?.(message);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(message)) {
            const waiter = waiters.splice(i, 1)[0];
            events.splice(events.indexOf(message), 1);
            waiter.resolve(message);
          }
        }
      }
    });
  });
}

/** Start an isolated Rust daemon (SQLite WAL + UDS + loopback HTTP). */
export async function startDaemon(t, { root, env = {}, control = false, extraArgs = [], daemonEnv = {} } = {}) {
  assert.ok(fs.existsSync(BIN), `Rust binary must exist at ${BIN}`);
  const dir = root || await tempDir(t, 'relay-daemon-');
  const project = await makeProject(t, dir, 'project');
  const dbPath = path.join(dir, 'relay.db');
  const udsPath = socketPath(path.join(dir, 'relay.sock'));
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const baseUrl = `http://${host}`;
  const args = ['--db', dbPath, '--uds', udsPath, '--project', project, 'daemon', '--http', host];
  if (control) args.push('--control');
  args.push(...extraArgs);
  const proc = trackProcess(spawn(BIN, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, ...daemonEnv },
  }));
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  proc.stdout.on('data', () => {});
  const stop = async () => {
    await stopProcess(proc);
  };
  t.after(stop);
  await waitForHealth(baseUrl, proc, () => stderr);

  const request = async (op, params = {}, { project: room = project, via = 'http' } = {}) => {
    const payload = typeof op === 'string' ? { op, project: room, params } : { project: room, ...op };
    if (via === 'uds') return udsRpc(udsPath, payload);
    const response = await fetch(`${baseUrl}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return response.json();
  };
  const rpc = async (op, params = {}, options = {}) => {
    const response = await request(op, params, options);
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.result;
  };
  const cli = (args, options = {}) => {
    const global = ['--db', dbPath, '--uds', udsPath, '--project', project];
    return runCli([...global, ...args], options);
  };
  return {
    root: dir, project, dbPath, udsPath, host, baseUrl, proc, port, stop,
    stderr: () => stderr,
    request, rpc, cli,
    cliJson: args => { const result = cli(args); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); },
    http: (pathname, init) => fetch(`${baseUrl}${pathname}`, init),
    postJson: async (pathname, body, headers = {}) => {
      const response = await fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { response, data, status: response.status };
    },
  };
}

/** Raw stdio MCP JSON-RPC client (no npm SDK dependency). */
export function startMcp(t, { dbPath, udsPath, project, extraArgs = [], env = {} } = {}) {
  assert.ok(fs.existsSync(BIN), `Rust binary must exist at ${BIN}`);
  const args = ['--db', dbPath, '--uds', socketPath(udsPath), '--project', project, 'mcp', ...extraArgs];
  const proc = trackProcess(spawn(BIN, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } }));
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const waiters = [];
  let stderr = '';
  // Decode streams across chunk boundaries so multi-byte UTF-8 is not corrupted
  // when a large JSON-RPC line spans multiple pipe reads.
  proc.stderr.setEncoding('utf8');
  proc.stdout.setEncoding('utf8');
  proc.stderr.on('data', chunk => { stderr += chunk; });
  proc.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && message.id !== null && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      } else if (message.method) {
        notifications.push(message);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(message)) {
            const waiter = waiters.splice(i, 1)[0];
            clearTimeout(waiter.timer);
            waiter.resolve(message);
          }
        }
      }
    }
  });
  const exited = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    await stopProcess(proc);
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const callTool = async (name, args = {}) => {
    const result = await request('tools/call', { name, arguments: args });
    const text = result?.content?.[0]?.text;
    try { return JSON.parse(text); } catch { return text; }
  };
  return {
    proc, request, callTool, notifications, stderr: () => stderr, exited,
    call: (name, args = {}) => callTool(name, args),
    waitForNotification: (predicate = () => true, timeoutMs = 4000) => {
      const predicateFn = typeof predicate === 'string' ? message => message.method === predicate : predicate;
      const found = notifications.find(predicateFn);
      if (found) { notifications.splice(notifications.indexOf(found), 1); return Promise.resolve(found); }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex(waiter => waiter.resolve === resolve);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`timed out waiting for MCP notification (${stderr()})`));
        }, timeoutMs);
        waiters.push({ predicate: predicateFn, resolve, timer });
      });
    },
    close: () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM'); },
  };
}

/** Build a v0.9 JSON ledger around the given project for the Rust migrator. */
export function legacyState(project, { agents = [], messages = [], claims = [], handoffs = [], tasks = [], workItems = [], bulletin = null } = {}) {
  return {
    version: 1,
    nextCursor: messages.length + 1,
    rooms: [{
      project,
      agents,
      messages,
      claims,
      handoffs,
      tasks,
      workItems,
      ...(bulletin ? { bulletin } : {}),
      cursor: messages.length,
    }],
  };
}

export function writeLegacyState(root, project, state) {
  const file = path.join(root, 'state.json');
  // The migrator accepts either a state.json path or a data directory containing it.
  fs.writeFileSync(file, JSON.stringify(state));
  return file;
}

export function migrateLegacy({ dbPath, project, from }) {
  const result = runCli(['--db', dbPath, '--project', project, 'migrate', '--from', from]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
