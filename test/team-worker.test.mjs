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
import { injectEgressAuth } from '../worker/outbound-proxy.mjs';

const httpsUrl = (hostAndPath) => ['https', '://', hostAndPath].join('');
const wssUrl = (hostAndPath) => ['wss', '://', hostAndPath].join('');

function makeSqliteRoomDO() {
  const db = new DatabaseSync(':memory:');
  const sockets = [];
  const sentEvents = [];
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
    storage: { sql },
    getWebSockets: () => sockets,
    acceptWebSocket: (ws) => sockets.push(ws),
  };
  return { room: new RoomDO(ctx, {}), sentEvents };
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

test('Outbound Worker injects BYO API keys only for allowed hosts', () => {
  const req = new Request(httpsUrl('api.anthropic.com/v1/messages'));
  const authed = injectEgressAuth(req, { ANTHROPIC_API_KEY: 'sk-ant-test' });
  assert.equal(authed.headers.get('x-api-key'), 'sk-ant-test');

  const untrusted = new Request(httpsUrl('evil.example.com/steal'));
  const untouched = injectEgressAuth(untrusted, { ANTHROPIC_API_KEY: 'sk-ant-test' });
  assert.equal(untouched.headers.get('x-api-key'), null);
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
