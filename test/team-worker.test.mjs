import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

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

test('RoomDO full RPC parity backed by real SQLite', () => {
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
