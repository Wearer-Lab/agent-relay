import test from 'node:test';
import assert from 'node:assert/strict';
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
const SKIP_NO_SQLITE = !DatabaseSync ? 'node:sqlite requires Node 22.5+' : false;

import { CloudflareSandboxProvider } from '../worker/sandbox-provider.mjs';
import teamWorker, { authorizeRequest, dispatchSlackWebhook, verifyTeamJwt } from '../worker/team-worker.mjs';
import { RoomDO } from '../worker/room-do.mjs';
import { injectEgressAuth, createOutboundHandler } from '../worker/outbound-proxy.mjs';
import { webcrypto } from 'node:crypto';

const httpsUrl = (hostAndPath) => ['https', '://', hostAndPath].join('');
const wssUrl = (hostAndPath) => ['wss', '://', hostAndPath].join('');

function makeSqliteRoomDO(env = {}) {
  const db = new DatabaseSync(':memory:');
  const sockets = [];
  const sentEvents = [];
  const alarms = [];
  const waits = [];
  sockets.push({ send: (msg) => sentEvents.push(JSON.parse(msg)) });
  const sql = {
    exec(query, ...params) {
      const trimmed = query.trim();
      if (/^CREATE\s+TABLE/i.test(trimmed) && params.length === 0) {
        db.exec(trimmed);
        return { toArray: () => [], one: () => null };
      }
      const stmt = db.prepare(trimmed);
      if (/^SELECT/i.test(trimmed)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, one: () => rows[0] };
      }
      stmt.run(...params);
      return { toArray: () => [], one: () => null };
    },
  };
  const ctx = {
    storage: { sql, setAlarm: async (at) => { alarms.push(at); } },
    getWebSockets: () => sockets,
    acceptWebSocket: (ws) => sockets.push(ws),
    waitUntil: (promise) => { waits.push(promise); },
  };
  return { room: new RoomDO(ctx, env), sentEvents, alarms, waits };
}

test('CloudflareSandboxProvider lifecycle: spawn -> exec -> snapshot -> resume -> kill', async () => {
  const calls = [];
  const fakeSandbox = {
    gitCheckout: async (url, opts) => calls.push(['gitCheckout', url, opts]),
    exec: async (cmd, opts) => {
      calls.push(['exec', cmd, opts]);
      return { exitCode: 0, stdout: 'ok' };
    },
    createSnapshot: async () => {
      calls.push(['createSnapshot']);
      return { id: 'snap-42' };
    },
    start: async () => calls.push(['start']),
    destroy: async () => calls.push(['destroy']),
  };

  const provider = new CloudflareSandboxProvider(
    { SANDBOX: {} },
    (_binding, id, opts) => {
      calls.push(['getSandbox', id, opts]);
      return fakeSandbox;
    },
  );

  const spawned = await provider.spawn({
    sandboxId: 'sbx-1',
    instanceType: 'standard-2',
    repoUrl: httpsUrl('github.com/Wearer-Lab/agent-relay'),
    relayUrl: wssUrl('team.example/rooms/repo'),
    roomToken: 'ar_scoped_token',
  });
  assert.equal(spawned.state, 'running');
  assert.equal(spawned.instanceType, 'standard-2');

  const execRes = await provider.exec({ sandboxId: 'sbx-1', command: 'cargo test' });
  assert.equal(execRes.exitCode, 0);

  const snap = await provider.snapshot({ sandboxId: 'sbx-1' });
  assert.equal(snap.snapshotId, 'snap-42');
  assert.equal(snap.state, 'snapshotted');

  const resumed = await provider.resume({ sandboxId: 'sbx-1', snapshotId: 'snap-42', instanceType: 'standard-4' });
  assert.equal(resumed.state, 'running');

  const killed = await provider.kill({ sandboxId: 'sbx-1' });
  assert.equal(killed.state, 'killed');
  assert.ok(calls.some(([op]) => op === 'createSnapshot'));
});

test('Team worker RBAC authorization and Slack webhook dispatch', async () => {
  const noAuth = await authorizeRequest(new Request(httpsUrl('team.example/rooms/r1/rpc')), { TEAM_MASTER_TOKEN: 'sec' });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.status, 401);

  const okAuth = await authorizeRequest(
    new Request(httpsUrl('team.example/rooms/r1/rpc'), {
      headers: { authorization: 'Bearer sec', 'x-relay-role': 'owner' },
    }),
    { TEAM_MASTER_TOKEN: 'sec' },
  );
  assert.equal(okAuth.ok, true);
  assert.equal(okAuth.role, 'owner');

  let sentBody = null;
  const slackRes = await dispatchSlackWebhook(
    httpsUrl('hooks.slack.example/test'),
    { title: 'Blocker', body: 'Approve deployment?' },
    async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return { ok: true, status: 200 };
    },
  );
  assert.equal(slackRes.sent, true);
  assert.match(sentBody.text, /Blocker/);
});

test('Outbound Worker injects BYO API keys only for allowed hosts', async () => {
  const req = new Request(httpsUrl('api.anthropic.com/v1/messages'));
  const authed = injectEgressAuth(req, { ANTHROPIC_API_KEY: 'sk-ant-test' });
  assert.equal(authed.headers.get('x-api-key'), 'sk-ant-test');

  const untrusted = new Request(httpsUrl('evil.example.com/steal'));
  const untouched = injectEgressAuth(untrusted, { ANTHROPIC_API_KEY: 'sk-ant-test' });
  assert.equal(untouched.headers.get('x-api-key'), null);

  let forwarded = null;
  const handler = createOutboundHandler(async (request) => {
    forwarded = request;
    return new Response('ok');
  });
  const response = await handler(new Request(httpsUrl('api.openai.com/v1/chat')), { OPENAI_API_KEY: 'sk-openai-test' });
  assert.equal(response.status, 200);
  assert.equal(forwarded.headers.get('authorization'), 'Bearer sk-openai-test');
  const blocked = new Request(httpsUrl('api.github.com/user'));
  const unchanged = await createOutboundHandler(async (request) => request)(blocked, {});
  assert.equal(unchanged.headers.get('authorization'), null);
});

test('Team Worker /sandboxes dispatch enforces RBAC, adapter configuration and experimental status', async () => {
  const ownerHeaders = { authorization: 'Bearer team-token', 'x-relay-role': 'owner', 'content-type': 'application/json' };
  const baseEnv = { TEAM_MASTER_TOKEN: 'team-token' };
  const unauthenticated = await teamWorker.fetch(new Request(httpsUrl('team.example/sandboxes/spawn'), { method: 'POST', body: '{}' }), baseEnv);
  assert.equal(unauthenticated.status, 401);
  const observer = await teamWorker.fetch(new Request(httpsUrl('team.example/sandboxes/spawn'), {
    method: 'POST',
    headers: { authorization: 'Bearer team-token', 'x-relay-role': 'observer', 'content-type': 'application/json' },
    body: JSON.stringify({ tier: 'blaxel' }),
  }), baseEnv);
  assert.equal(observer.status, 403);

  const cloudflareUnavailable = await teamWorker.fetch(new Request(httpsUrl('team.example/sandboxes/spawn'), {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ tier: 'cloudflare-container', sandboxId: 'sbx-cf' }),
  }), baseEnv);
  assert.equal(cloudflareUnavailable.status, 501);
  const cloudflareBody = await cloudflareUnavailable.json();
  assert.equal(cloudflareBody.error.code, 'SANDBOX_RUNTIME_UNAVAILABLE');
  assert.match(cloudflareBody.error.message, /experimental|not configured/i);

  const lifoUnavailable = await teamWorker.fetch(new Request(httpsUrl('team.example/sandboxes/spawn'), {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ tier: 'lifo-node', sandboxId: 'sbx-lifo' }),
  }), baseEnv);
  assert.equal(lifoUnavailable.status, 501);
  assert.match((await lifoUnavailable.json()).error.message, /experimental|not bundled/i);

  const missingBlaxel = await teamWorker.fetch(new Request(httpsUrl('team.example/sandboxes/spawn'), {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ tier: 'blaxel', sandboxId: 'sbx-none' }),
  }), baseEnv);
  assert.equal(missingBlaxel.status, 501);
  assert.match((await missingBlaxel.json()).error.message, /BLAXEL_API_KEY/);
  const missingFly = await teamWorker.fetch(new Request(httpsUrl('team.example/sandboxes/spawn'), {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ tier: 'fly-sprites', sandboxId: 'sbx-none' }),
  }), baseEnv);
  assert.equal(missingFly.status, 501);
  assert.match((await missingFly.json()).error.message, /FLY_API_TOKEN/);

  const calls = [];
  const blaxelEnv = {
    ...baseEnv,
    BLAXEL_API_KEY: 'blk_test',
    FETCH_FN: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ id: 'sbx-b1', state: 'running' }) };
    },
  };
  const spawned = await teamWorker.fetch(new Request(httpsUrl('team.example/sandboxes/spawn'), {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ tier: 'blaxel', sandboxId: 'sbx-b1', instanceType: 'standard-1' }),
  }), blaxelEnv);
  assert.equal(spawned.status, 200);
  const spawnedBody = await spawned.json();
  assert.equal(spawnedBody.ok, true);
  assert.equal(spawnedBody.result.tier, 'blaxel');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.authorization, 'Bearer blk_test');
});

test('BlaxelSandboxProvider and FlySpritesSandboxProvider lifecycle', async () => {
  const { createSandboxProvider } = await import('../worker/sandbox-provider.mjs');
  const fakeFetch = async (url, init) => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, url, method: init.method, snapshotId: 'snap-99', id: 'ckpt-77' }),
  });

  const blaxel = createSandboxProvider('blaxel', { BLAXEL_API_KEY: 'blk', FETCH_FN: fakeFetch });
  const bSpawn = await blaxel.spawn({ sandboxId: 'b-1', instanceType: 'standard-1' });
  assert.equal(bSpawn.tier, 'blaxel');
  const bSnap = await blaxel.snapshot({ sandboxId: 'b-1' });
  assert.equal(bSnap.snapshotId, 'snap-99');
  assert.equal((await blaxel.resume({ sandboxId: 'b-1', snapshotId: 'snap-99' })).state, 'running');
  assert.equal((await blaxel.kill({ sandboxId: 'b-1' })).state, 'killed');

  const fly = createSandboxProvider('fly-sprites', { FLY_API_TOKEN: 'fly', FETCH_FN: fakeFetch });
  const fSpawn = await fly.spawn({ sandboxId: 'f-1', instanceType: 'standard-2' });
  assert.equal(fSpawn.tier, 'fly-sprites');
  const fSnap = await fly.snapshot({ sandboxId: 'f-1' });
  assert.equal(fSnap.snapshotId, 'ckpt-77');
  assert.equal((await fly.resume({ sandboxId: 'f-1', snapshotId: 'ckpt-77' })).state, 'running');
  assert.equal((await fly.kill({ sandboxId: 'f-1' })).state, 'killed');
});

test('RoomDO full RPC parity backed by real SQLite', { skip: SKIP_NO_SQLITE }, () => {
  const { room } = makeSqliteRoomDO();

  assert.equal(room.handleRpc({ op: 'register', params: { agentId: 'cap', role: 'captain' } }).ok, true);
  assert.equal(room.handleRpc({ op: 'register', params: { agentId: 'w1', role: 'worker' } }).ok, true);
  const agents = room.handleRpc({ op: 'agents' });
  assert.equal(agents.result.agents.length, 2);

  const sent = room.handleRpc({ op: 'send', params: { from: 'cap', to: 'w1', body: 'ship v2' } });
  assert.equal(sent.ok, true);
  const cursor = sent.result.cursor;

  const pend1 = room.handleRpc({ op: 'pending' });
  assert.equal(pend1.result.total, 1);

  const inbox = room.handleRpc({ op: 'inbox', params: { agentId: 'w1' } });
  assert.equal(inbox.result.messages.length, 1);
  assert.equal(inbox.result.messages[0].body, 'ship v2');

  const ack = room.handleRpc({ op: 'ack', params: { agentId: 'w1', through: cursor } });
  assert.equal(ack.result.acked, 1);
  assert.equal(room.handleRpc({ op: 'pending' }).result.total, 0);

  assert.equal(room.handleRpc({ op: 'claim', params: { agentId: 'cap', resource: 'src/lib.rs' } }).ok, true);
  const hReq = room.handleRpc({ op: 'handoff_request', params: { from: 'cap', to: 'w1', resources: ['src/lib.rs'] } });
  assert.equal(hReq.ok, true);
  const hBad = room.handleRpc({ op: 'handoff_respond', params: { id: hReq.result.id, responder: 'cap', accept: true } });
  assert.equal(hBad.ok, false);
  const hOk = room.handleRpc({ op: 'handoff_respond', params: { id: hReq.result.id, responder: 'w1', accept: true } });
  assert.equal(hOk.result.state, 'accepted');
  assert.equal(room.handleRpc({ op: 'release', params: { agentId: 'w1', resource: 'src/lib.rs' } }).result.released, true);

  const wUp = room.handleRpc({ op: 'work_upsert', params: { title: 'Phase 10 parity', owner: 'w1' } });
  assert.equal(wUp.ok, true);
  assert.equal(room.handleRpc({ op: 'work_list' }).result.items.length, 1);
  assert.equal(room.handleRpc({ op: 'work_complete', params: { id: wUp.result.id } }).result.completed, true);

  assert.equal(room.handleRpc({ op: 'bulletin_set', params: { author: 'cap', body: 'Freeze main' } }).ok, true);
  assert.equal(room.handleRpc({ op: 'bulletin_get' }).result.bulletin.body, 'Freeze main');

  assert.equal(room.handleRpc({ op: 'pr_cache_set', params: { prNumber: 99, branch: 'feat/v2', title: 'v2', state: 'open' } }).ok, true);
  assert.equal(room.handleRpc({ op: 'pr_cache_list' }).result.prs[0].pr_number, 99);
});

test('Team Worker GitHub/Org OAuth flow + PWA Workers Assets serving', async () => {
  const fakeFetch = async (url) => {
    if (String(url).includes('/oauth/access_token')) {
      return { ok: true, json: async () => ({ access_token: 'gho_test_token' }) };
    }
    if (String(url).endsWith('/user')) {
      return { ok: true, json: async () => ({ login: 'sergekadjo', id: 7 }) };
    }
    if (String(url).endsWith('/user/orgs')) {
      return { ok: true, json: async () => [{ login: 'Wearer-Lab' }] };
    }
    return { ok: false, json: async () => ({}) };
  };

  const env = {
    GITHUB_CLIENT_ID: 'cid-123',
    GITHUB_CLIENT_SECRET: 'csec-456',
    GITHUB_ALLOWED_ORG: 'Wearer-Lab',
    TEAM_JWT_SECRET: 'jwt-secret-key',
    TEAM_OWNERS: 'sergekadjo',
    FETCH_FN: fakeFetch,
  };

  const loginRes = await teamWorker.fetch(new Request(httpsUrl('team.example/auth/github')), env);
  assert.equal(loginRes.status, 302);
  assert.match(loginRes.headers.get('location') || '', /client_id=cid-123/);

  const cbRes = await teamWorker.fetch(new Request(httpsUrl('team.example/auth/callback?code=abc')), env);
  assert.equal(cbRes.status, 200);
  const cbJson = await cbRes.json();
  assert.equal(cbJson.ok, true);
  assert.equal(cbJson.role, 'owner');
  const verified = await verifyTeamJwt(cbJson.token, env.TEAM_JWT_SECRET);
  assert.equal(verified.sub, 'sergekadjo');
  assert.equal(verified.org, 'Wearer-Lab');

  const pwaFallback = await teamWorker.fetch(new Request(httpsUrl('team.example/pwa')), env);
  assert.equal(pwaFallback.status, 200);
  assert.match(await pwaFallback.text(), /Agent Relay Team Cloud/);

  let assetsCalled = false;
  const pwaAssets = await teamWorker.fetch(new Request(httpsUrl('team.example/pwa/app.js')), {
    ...env,
    ASSETS: {
      fetch: async () => {
        assetsCalled = true;
        return new Response('console.log("pwa");', { headers: { 'content-type': 'application/javascript' } });
      },
    },
  });
  assert.equal(assetsCalled, true);
  assert.equal(pwaAssets.status, 200);
});

test('LifoSandboxProvider supports browser, node, and Cloudflare DO SQLite+QuickJS modes + portable tar.gz snapshot + service swap', async () => {
  const { createSandboxProvider } = await import('../worker/sandbox-provider.mjs');
  let edgeArgs = null;
  let importedBytes = null;
  const fakeLifoRuntime = {
    durableObjectSql: (sql) => ({ wrapped: sql }),
    SqliteMountProvider: class SqliteMountProvider {
      constructor(driver) {
        this.driver = driver;
      }
    },
    createEdgeSandbox: async (opts) => {
      edgeArgs = opts;
      return {
        commands: { run: async (cmd) => ({ exitCode: 0, stdout: `quickjs:${cmd}`, stderr: '' }) },
        exportSnapshot: async () => new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
        importSnapshot: async (bytes) => {
          importedBytes = bytes;
        },
        destroy: async () => {},
      };
    },
  };

  const doProvider = createSandboxProvider('lifo-durable-object', {
    LIFO_RUNTIME: fakeLifoRuntime,
    LIFO_SQL: { exec: () => {} },
  });
  const spawned = await doProvider.spawn({ sandboxId: 'box-edge-1' });
  assert.equal(spawned.tier, 'lifo-durable-object');
  assert.equal(spawned.edgeSafe.quickjsWasm, true);
  assert.equal(spawned.edgeSafe.noEval, true);
  assert.equal(spawned.edgeSafe.sqliteBacked, true);
  assert.ok(edgeArgs.mountProvider);

  const execRes = await doProvider.exec({ sandboxId: 'box-edge-1', command: 'node -e "1+1"' });
  assert.equal(execRes.stdout, 'quickjs:node -e "1+1"');

  const swap = await doProvider.swapService({ sandboxId: 'box-edge-1', service: 'postgres', target: 'real', endpoint: 'postgres://db' });
  assert.equal(swap.activeImplementation, 'postgres-17');

  const snap = await doProvider.snapshot({ sandboxId: 'box-edge-1' });
  assert.equal(snap.format, 'tar.gz');
  assert.deepEqual(snap.portableAcross, ['browser', 'node', 'durable-object']);

  const resumed = await doProvider.resume({ sandboxId: 'box-edge-1', snapshotId: snap.snapshotId, targetMode: 'node' });
  assert.equal(resumed.mode, 'node');
  assert.equal(resumed.migratedFrom, 'durable-object');
  assert.equal(importedBytes.byteLength, 4);
  assert.equal((await doProvider.kill({ sandboxId: 'box-edge-1' })).state, 'killed');
});

test('UnkernelLocalProvider supports AF_VSOCK:1020 host commands, CowDisk N-way fork, net-policy, and kwshm', async () => {
  const { createSandboxProvider } = await import('../worker/sandbox-provider.mjs');
  const forkedIds = [];
  const fakeUnkernelRuntime = {
    createKernel: async (opts) => ({
      opts,
      exec: async (cmd) => ({ exitCode: 0, stdout: `linux7:${cmd}`, stderr: '' }),
      snapshot: async ({ forkDisks }) => ({
        id: 'uk-cow-snap-1',
        forkDisks,
        fork: async ({ id }) => {
          forkedIds.push(id);
          return { id };
        },
      }),
      kill: async () => {},
    }),
  };

  const uk = createSandboxProvider('unkernel', { UNKERNEL_RUNTIME: fakeUnkernelRuntime });
  const spawned = await uk.spawn({
    sandboxId: 'uk-base',
    memoryMiB: 48,
    netPolicy: { allowHosts: ['api.anthropic.com'], blockPrivateRanges: true },
    mounts9p: [{ host: '/repo', guest: '/workspace' }],
  });
  assert.equal(spawned.kernelArch, 'linux-7.x-wasm');
  assert.equal(spawned.vsockCommandPort, 1020);
  assert.ok(spawned.hostCommands.includes('/run/kw/bin/agent-relay'));

  const cmdRes = await uk.invokeHostCommand({ sandboxId: 'uk-base', name: 'agent-relay', args: ['pending'] });
  assert.equal(cmdRes.exitCode, 0);
  assert.match(cmdRes.stdout, /af_vsock:1020/);

  const shm = await uk.attachShm({ sandboxId: 'uk-base', name: 'relay-ring', byteLength: 4096 });
  assert.equal(shm.devicePath, '/dev/kwshm/relay-ring');
  assert.equal(shm.byteLength, 4096);

  const snap = await uk.snapshot({ sandboxId: 'uk-base', forkDisks: true });
  assert.equal(snap.diskOverlay, 'CowDisk');
  assert.equal(snap.memoryParked, true);

  const forked = await uk.fork({ snapshotId: snap.snapshotId, childSandboxIds: ['uk-w1', 'uk-w2', 'uk-w3'] });
  assert.equal(forked.forkedCount, 3);
  assert.deepEqual(forkedIds, ['uk-w1', 'uk-w2', 'uk-w3']);
  assert.equal((await uk.kill({ sandboxId: 'uk-base' })).state, 'killed');
});

test('RoomDO supports lifo_exec, lifo_snapshot, lifo_restore, and sandbox_fork backed by SQLite', { skip: SKIP_NO_SQLITE }, () => {
  const { room, sentEvents } = makeSqliteRoomDO();

  assert.equal(
    room.handleRpc({ op: 'lifo_exec', params: { boxId: 'b1', action: 'writeFile', path: '/workspace/app.js', content: 'console.log(42);' } }).ok,
    true,
  );
  const readRes = room.handleRpc({ op: 'lifo_exec', params: { boxId: 'b1', action: 'readFile', path: '/workspace/app.js' } });
  assert.equal(readRes.result.content, 'console.log(42);');

  const snapRes = room.handleRpc({ op: 'lifo_snapshot', params: { boxId: 'b1' } });
  assert.equal(snapRes.ok, true);
  assert.equal(snapRes.result.fileCount, 1);
  assert.equal(snapRes.result.format, 'lifo-sqlite-json-v1');
  assert.equal(snapRes.result.experimental, true);
  const listed = room.handleRpc({ op: 'lifo_exec', params: { boxId: 'b1', action: 'ls' } });
  assert.equal(listed.result.experimental, true);
  assert.match(listed.result.note, /no QuickJS/i);

  const restoreRes = room.handleRpc({ op: 'lifo_restore', params: { snapshotId: snapRes.result.snapshotId, targetBoxId: 'b2' } });
  assert.equal(restoreRes.result.restoredFiles, 1);
  assert.equal(
    room.handleRpc({ op: 'lifo_exec', params: { boxId: 'b2', action: 'readFile', path: '/workspace/app.js' } }).result.content,
    'console.log(42);',
  );

  const forkRes = room.handleRpc({
    op: 'sandbox_fork',
    params: { snapshotId: 'uk-cow-snap-1', tier: 'unkernel-wasm', childSandboxIds: ['w1', 'w2'] },
  });
  assert.equal(forkRes.ok, true);
  assert.equal(forkRes.result.forkedCount, 2);
  assert.ok(sentEvents.some((e) => e.type === 'sandbox_forked' && e.children.length === 2));
});

async function hmacHex(secret, text) {
  const key = await webcrypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await webcrypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

test('RoomDO queues signed webhook and Slack notifications with event filtering, HMAC and retry backoff', { skip: SKIP_NO_SQLITE }, async () => {
  const calls = [];
  let failGenericOnce = true;
  const env = {
    WEBHOOK_RETRY_BASE_MS: 1000,
    WEBHOOK_RETRY_MAX_MS: 300000,
    FETCH_FN: async (url, init) => {
      calls.push({ url, init });
      if (url.includes('hooks.example/generic') && failGenericOnce) {
        failGenericOnce = false;
        return { ok: false, status: 500 };
      }
      return { ok: true, status: 204 };
    },
  };
  const { room, waits, alarms } = makeSqliteRoomDO(env);

  const generic = room.handleRpc({
    op: 'webhook_set',
    params: { id: 'generic', url: 'https://hooks.example/generic', kind: 'generic', secret: 'whsec_test', events: ['message'] },
  });
  assert.equal(generic.ok, true);
  assert.equal(generic.result.secret, 'whsec_test');
  const slack = room.handleRpc({
    op: 'webhook_set',
    params: { id: 'slack', url: 'https://hooks.slack.example/services/T/B/X', kind: 'slack', secret: 'slack_test', events: ['message', 'human_escalation'] },
  });
  assert.equal(slack.ok, true);
  const claimHook = room.handleRpc({
    op: 'webhook_set',
    params: { id: 'claim', url: 'https://hooks.example/claim', kind: 'generic', secret: 'claim_test', events: ['claim'] },
  });
  assert.equal(claimHook.ok, true);
  for (const blockedUrl of [
    'http://127.0.0.1/hook',
    'http://10.0.0.8/hook',
    'http://192.168.1.4/hook',
    'http://169.254.169.254/latest/meta-data',
    'http://localhost/hook',
    'http://api.internal/hook',
    'http://[::1]/hook',
    'http://[fd00::1]/hook',
    'http://[fe80::1]/hook',
    'http://[::ffff:127.0.0.1]/hook',
    'http://[::ffff:10.0.0.1]/hook',
    'http://[::ffff:192.168.1.1]/hook',
    'http://[::ffff:169.254.169.254]/hook',
  ]) {
    const invalid = room.handleRpc({ op: 'webhook_set', params: { url: blockedUrl } });
    assert.equal(invalid.ok, false, `webhook URL should be rejected: ${blockedUrl}`);
    assert.match(invalid.error.message, /private|loopback|credentials|valid/i);
  }

  const listed = room.handleRpc({ op: 'webhook_list' });
  assert.equal(listed.result.webhooks.length, 3);
  assert.ok(listed.result.webhooks.every((webhook) => !('secret' in webhook)), 'webhook_list must not leak signing secrets');

  const sent = room.handleRpc({
    op: 'send',
    params: { from: 'atlas', to: '*', body: 'ship v2', summary: 'Release', messageId: 'msg-1' },
  });
  assert.equal(sent.ok, true);
  assert.equal(waits.length, 1, 'one coalesced flush is scheduled for the message');
  await waits[0];

  assert.equal(calls.length, 2, 'message event notifies generic and Slack, not the claim-only webhook');
  const genericCall = calls.find((call) => call.url.includes('hooks.example/generic'));
  const slackCall = calls.find((call) => call.url.includes('hooks.slack.example'));
  assert.ok(genericCall && slackCall);
  assert.equal(genericCall.init.headers['x-agent-relay-event'], 'message');
  assert.equal(slackCall.init.headers['x-agent-relay-event'], 'message');
  const timestamp = genericCall.init.headers['x-agent-relay-timestamp'];
  const expectedSig = `sha256=${await hmacHex('whsec_test', `${timestamp}.${genericCall.init.body}`)}`;
  assert.equal(genericCall.init.headers['x-agent-relay-signature'], expectedSig);
  const genericPayload = JSON.parse(genericCall.init.body);
  assert.equal(genericPayload.event, 'message');
  assert.equal(genericPayload.data.from, 'atlas');
  assert.equal(genericPayload.data.body, 'ship v2');
  const slackPayload = JSON.parse(slackCall.init.body);
  assert.match(slackPayload.text, /Agent Relay/);
  assert.match(slackPayload.text, /Release/);
  assert.match(slackPayload.text, /ship v2/);

  const deliveries = room.handleRpc({ op: 'webhook_deliveries', params: { webhookId: 'generic' } }).result.deliveries;
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].attempts, 1);
  assert.equal(deliveries[0].delivered_at, null);
  assert.equal(deliveries[0].last_status, 500);
  assert.ok(Date.parse(deliveries[0].next_attempt_at) > Date.parse(deliveries[0].last_attempt_at));
  assert.ok(alarms.length >= 1, 'failed delivery schedules a Durable Object alarm for backoff');

  const retryAt = Date.parse(deliveries[0].next_attempt_at) + 1;
  const retried = await room.flushWebhookDeliveries(retryAt);
  assert.equal(retried.delivered, 1);
  const afterRetry = room.handleRpc({ op: 'webhook_deliveries', params: { webhookId: 'generic' } }).result.deliveries[0];
  assert.ok(afterRetry.delivered_at);
  assert.equal(afterRetry.attempts, 2);
  assert.equal(afterRetry.last_status, 204);

  const claimed = room.handleRpc({ op: 'claim', params: { agentId: 'atlas', resource: 'src/a.ts', note: 'owner' } });
  assert.equal(claimed.ok, true);
  await waits[waits.length - 1];
  const claimCalls = calls.filter((call) => call.url.includes('hooks.example/claim'));
  assert.equal(claimCalls.length, 1, 'claim event only reaches the claim-filtered webhook');
  const claimPayload = JSON.parse(claimCalls[0].init.body);
  assert.equal(claimPayload.event, 'claim');
  assert.equal(claimPayload.data.resource, 'src/a.ts');

  room.handleRpc({ op: 'ask_human', params: { from: 'atlas', urgency: 'blocker', title: 'Need approval', body: 'Ship it?' } });
  await waits[waits.length - 1];
  const humanCall = calls.find((call) => call.url.includes('hooks.slack.example') && call.init.headers['x-agent-relay-event'] === 'human_escalation');
  assert.ok(humanCall);
  const humanPayload = JSON.parse(humanCall.init.body);
  assert.match(humanPayload.text, /BLOCKER/);
  assert.match(humanPayload.text, /Need approval/);
  assert.equal(humanPayload.delivery_id.length > 0, true);

  const deleted = room.handleRpc({ op: 'webhook_delete', params: { id: 'claim' } });
  assert.equal(deleted.ok, true);
  assert.equal(room.handleRpc({ op: 'webhook_list' }).result.webhooks.length, 2);
  assert.equal(room.handleRpc({ op: 'webhook_deliveries', params: { webhookId: 'claim' } }).result.deliveries.length, 0);
});
