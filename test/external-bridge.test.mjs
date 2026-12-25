import test from 'node:test';
import assert from 'node:assert/strict';
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
const SKIP_NO_SQLITE = !DatabaseSync ? 'node:sqlite requires Node 22.5+' : false;

import worker from '../worker/index.mjs';
import { HubDO } from '../worker/hub-do.mjs';
import { RoomDO } from '../worker/room-do.mjs';
import { pkceS256Challenge, validateRedirectUri } from '../worker/hub-auth.mjs';
import { generateTenantToken } from '../worker/hub-crypto.mjs';

const ORIGIN = ['https', '://relay.next-notes.com'].join('');

function makeSqlAdapter(db) {
  return {
    exec(query, ...params) {
      const trimmed = query.trim();
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const stmt = db.prepare(trimmed);
        const rows = stmt.all(...params);
        return { toArray: () => rows, one: () => rows[0] };
      }
      if (params.length === 0 && trimmed.includes(';')) {
        db.exec(trimmed);
        return { toArray: () => [], one: () => undefined };
      }
      const stmt = db.prepare(trimmed);
      stmt.run(...params);
      return { toArray: () => [], one: () => undefined };
    },
  };
}

/**
 * Multi-tenant SQLite-backed Durable Object harness:
 *  - Every `HUB_DO.idFromName(name)` gets its OWN isolated `DatabaseSync(':memory:')` + `HubDO`.
 *  - Every `ROOM_DO.idFromName(name)` gets its OWN isolated `DatabaseSync(':memory:')` + `RoomDO`.
 */
function createHubHarness(extraEnv = {}) {
  const hubInstances = new Map();
  const roomInstances = new Map();

  const env = {
    HUB_DCR_SECRET: 'test-dcr-hmac-secret-0123456789abcdef',
    HUB_SESSION_SECRET: 'test-session-hmac-secret-0123456789abcdef',
    ...extraEnv,
    HUB_DO: {
      idFromName: (name) => name,
      get(name) {
        if (!hubInstances.has(name)) {
          const db = new DatabaseSync(':memory:');
          const activeSockets = new Set();
          const ctx = {
            storage: { sql: makeSqlAdapter(db) },
            acceptWebSocket(ws) {
              activeSockets.add(ws);
            },
            getWebSockets() {
              return [...activeSockets];
            },
            setWebSocketAutoResponse() {},
          };
          const hub = new HubDO(ctx, env);
          hubInstances.set(name, { hub, db, ctx, activeSockets });
        }
        return hubInstances.get(name).hub;
      },
    },
    ROOM_DO: {
      idFromName: (name) => name,
      get(name) {
        if (!roomInstances.has(name)) {
          const db = new DatabaseSync(':memory:');
          const activeSockets = new Set();
          const ctx = {
            storage: { sql: makeSqlAdapter(db) },
            acceptWebSocket(ws) {
              activeSockets.add(ws);
            },
            getWebSockets() {
              return [...activeSockets];
            },
          };
          const room = new RoomDO(ctx, env);
          roomInstances.set(name, { room, db, ctx, activeSockets });
        }
        return roomInstances.get(name).room;
      },
    },
    ASSETS: {
      fetch: async () => new Response('static-site', { status: 200 }),
    },
  };

  async function callWorker(path, init = {}) {
    return worker.fetch(new Request(`${ORIGIN}${path}`, init), env);
  }

  async function connectMachine(machineId, daemonToken, roomAliases, tenantId = 'default') {
    const hubKey = tenantId === 'default' ? 'default' : `u:${tenantId}`;
    const hub = env.HUB_DO.get(hubKey);
    const entry = hubInstances.get(hubKey);
    hub.tenantId = tenantId;

    const state = { machineId, daemonToken, rooms: new Map() };
    for (const alias of roomAliases) {
      state.rooms.set(alias, {
        alias,
        messages: [
          {
            cursor: 1,
            message_id: `init-${tenantId}-${alias}`,
            from: 'local-captain',
            to: '*',
            body: `Welcome to ${alias} on ${machineId} (${tenantId})`,
            source: 'local',
          },
        ],
        tasks: [{ id: `task-${alias}-1`, title: `Review ${alias} PR`, state: 'open' }],
        participants: [{ agent_id: 'local-captain', role: 'captain', state: 'live', external: false }],
        handoffs: [],
      });
    }

    let attachment = { machineId, roomAliases, connectedAt: new Date().toISOString() };
    const serverWs = {
      serializeAttachment(val) {
        attachment = val;
      },
      deserializeAttachment() {
        return attachment;
      },
      send(raw) {
        if (raw === 'pong') return;
        const frame = JSON.parse(raw);
        if (frame.type === 'rpc_request') {
          const r = state.rooms.get(frame.room_alias);
          let payload;
          if (!r) {
            payload = { ok: false, status: 404, code: 'ROOM_NOT_FOUND', message: 'room missing' };
          } else if (frame.tool === 'ping_daemon') {
            payload = { ok: true, result: { pong: true, room_alias: r.alias, machine_id: machineId } };
          } else if (frame.tool === 'get_room_status') {
            payload = { ok: true, result: { room_alias: r.alias, online: true, messages: r.messages.length } };
          } else if (frame.tool === 'list_participants') {
            payload = { ok: true, result: { room_alias: r.alias, participants: r.participants } };
          } else if (frame.tool === 'read_messages') {
            payload = { ok: true, result: { room_alias: r.alias, messages: r.messages } };
          } else if (frame.tool === 'search_messages') {
            const q = String(frame.args.query || '').toLowerCase();
            payload = {
              ok: true,
              result: {
                room_alias: r.alias,
                matches: r.messages.filter((m) => m.body.toLowerCase().includes(q)),
              },
            };
          } else if (frame.tool === 'send_message' || frame.tool === 'reply_in_thread') {
            const msg = {
              cursor: r.messages.length + 1,
              message_id: frame.args.message_id || `m-${r.messages.length + 1}`,
              from: frame.external_identity.agent_id,
              to: frame.args.to || '*',
              body: frame.args.body,
              reply_to: frame.tool === 'reply_in_thread' ? frame.args.message_id : null,
              source: frame.external_identity.source,
              trust_level: frame.external_identity.trust_level,
            };
            r.messages.push(msg);
            if (!r.participants.some((p) => p.agent_id === msg.from)) {
              r.participants.push({ agent_id: msg.from, role: 'worker', state: 'live', external: true });
            }
            payload = { ok: true, result: { room_alias: r.alias, ...msg } };
          } else if (frame.tool === 'list_tasks') {
            payload = { ok: true, result: { room_alias: r.alias, tasks: r.tasks } };
          } else if (frame.tool === 'claim_task') {
            payload = {
              ok: true,
              result: { room_alias: r.alias, task_id: frame.args.task_id, claimed_by: frame.external_identity.agent_id },
            };
          } else if (frame.tool === 'release_or_complete_task') {
            payload = {
              ok: true,
              result: { room_alias: r.alias, task_id: frame.args.task_id, action: frame.args.action, completed: frame.args.action === 'complete' },
            };
          } else if (frame.tool === 'post_handoff') {
            const h = {
              handoff_id: `ho-${r.handoffs.length + 1}`,
              from: frame.external_identity.agent_id,
              to: frame.args.to_agent,
              summary: frame.args.summary,
              source: 'external',
            };
            r.handoffs.push(h);
            payload = { ok: true, result: { room_alias: r.alias, ...h } };
          }
          hub.webSocketMessage(serverWs, JSON.stringify({ type: 'rpc_response', requestId: frame.requestId, payload }));
        }
      },
      close() {
        entry.activeSockets.delete(serverWs);
      },
    };

    entry.ctx.acceptWebSocket(serverWs);
    await hub.webSocketMessage(
      serverWs,
      JSON.stringify({
        type: 'rooms_sync',
        rooms: roomAliases.map((alias) => ({
          room_alias: alias,
          display_name: `${alias} (${tenantId})`,
          live_agents: 1,
          messages_count: 1,
        })),
      }),
    );

    return {
      socket: serverWs,
      disconnect() {
        entry.activeSockets.delete(serverWs);
      },
      async createPairing(rooms, tier = 'collaborate') {
        const res = await callWorker('/bridge/pair', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${daemonToken}`,
            'x-machine-id': machineId,
            'x-hostname': `${machineId}.local`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ rooms, tier }),
        });
        return res.json();
      },
      async bindTeamRoom(roomAlias, teamId) {
        const res = await callWorker('/bridge/team-rooms/bind', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${daemonToken}`,
            'x-machine-id': machineId,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ room_alias: roomAlias, team_id: teamId }),
        });
        return res.json();
      },
    };
  }

  return { env, hubInstances, roomInstances, callWorker, connectMachine };
}

test('Claude / Claude Code persona: RFC 9728 discovery, stateless DCR, OAuth 2.1 PKCE, Streamable HTTP MCP & multi-room collaboration', { skip: SKIP_NO_SQLITE }, async () => {
  const { callWorker, connectMachine } = createHubHarness();
  const tid = 'aaaa1111bbbb2222';
  const macTok = generateTenantToken('ar_dm', tid);
  const linTok = generateTenantToken('ar_dm', tid);
  const mac = await connectMachine('macbook-pro', macTok, ['web-app', 'api-core'], tid);
  await connectMachine('linux-gpu', linTok, ['ml-pipeline'], tid);

  const unauth = await callWorker('/mcp', { method: 'POST', body: '{}' });
  assert.equal(unauth.status, 401);
  assert.ok(unauth.headers.get('www-authenticate').includes(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`));

  const prm = await (await callWorker('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, `${ORIGIN}/mcp`);
  const asMeta = await (await callWorker('/.well-known/oauth-authorization-server')).json();
  assert.equal(asMeta.client_id_metadata_document_supported, true);
  assert.equal(asMeta.authorization_response_iss_parameter_supported, true);

  const claudeCb = ['http', '://localhost:8765/callback'].join('');
  const regRes = await callWorker('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [claudeCb] }),
  });
  assert.equal(regRes.status, 201);
  const { client_id } = await regRes.json();
  assert.ok(client_id.startsWith('ar_cli_') && client_id.includes('.'));

  const pair = await mac.createPairing(['web-app', 'ml-pipeline'], 'collaborate');
  assert.equal(pair.ok, true);
  assert.ok(pair.code.startsWith(`${tid}-`));

  const verifier = 'claude-code-pkce-verifier-0123456789abcdef';
  const challenge = await pkceS256Challenge(verifier);
  const authRes = await callWorker('/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id,
      redirect_uri: claudeCb,
      state: 'st-claude-1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${ORIGIN}/mcp`,
      pairing_code: pair.code,
      tier: 'collaborate',
      decision: 'approve',
    }),
  });
  assert.equal(authRes.status, 302);
  const loc = new URL(authRes.headers.get('location'));
  assert.equal(loc.searchParams.get('iss'), ORIGIN);
  const authCode = loc.searchParams.get('code');
  assert.ok(authCode.startsWith(`ar_ac_${tid}_`));

  const tokRes = await callWorker('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: authCode,
      code_verifier: verifier,
      client_id,
      redirect_uri: claudeCb,
      resource: `${ORIGIN}/mcp`,
    }),
  });
  assert.equal(tokRes.status, 200);
  const tok = await tokRes.json();
  assert.ok(tok.access_token.startsWith(`ar_at_${tid}_`));
  assert.ok(tok.refresh_token.startsWith(`ar_rt_${tid}_`));

  const mcpCall = (body) =>
    callWorker('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tok.access_token}`,
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify(body),
    });

  const initRes = await mcpCall({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(initRes.status, 200);
  const notifRes = await mcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes.status, 202);
  const listRes = await (await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.equal(listRes.result.tools.length, 13);

  const swRes = await (await mcpCall({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'switch_room', arguments: { room_alias: 'ml-pipeline' } } })).json();
  assert.equal(swRes.result.structuredContent.active_room, 'ml-pipeline');

  const sendRes = await (await mcpCall({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: { to: 'local-captain', body: 'Claude Code checked the training loss curve.', from: 'local-captain', source: 'local' },
    },
  })).json();
  assert.match(sendRes.result.structuredContent.from, /^ext:claude-code:/);
  assert.equal(sendRes.result.structuredContent.source, 'external');
  assert.equal(sendRes.result.structuredContent.trust_level, 'untrusted_external');

  const denied = await mcpCall({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'read_messages', arguments: { room_alias: 'api-core' } },
  });
  assert.equal(denied.status, 403);
});

test('ChatGPT / OpenAI Dots, Meta Muse & xAI Grokbot personas across machines', { skip: SKIP_NO_SQLITE }, async () => {
  const { callWorker, connectMachine } = createHubHarness();
  const tid = 'cccc3333dddd4444';
  const mac = await connectMachine('macbook-pro', generateTenantToken('ar_dm', tid), ['web-app'], tid);
  await connectMachine('linux-gpu', generateTenantToken('ar_dm', tid), ['ml-pipeline'], tid);

  const specRes = await callWorker('/openapi.json');
  assert.equal(specRes.status, 200);
  const spec = await specRes.json();
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.paths['/api/v1/ext/rooms/{alias}/messages'].post['x-muse-access'], 'write');

  // ChatGPT / OpenAI Dots (2026-07-28 stateless POST + tool annotations)
  const dotsPair = await mac.createPairing(['web-app'], 'collaborate');
  const dotsCb = ['https', '://example.org/connector_platform_oauth_redirect'].join('');
  const reg = await (await callWorker('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'ChatGPT Dots', redirect_uris: [dotsCb] }),
  })).json();
  const verifier = 'dots-pkce-verifier-9876543210abcdef';
  const authRes = await callWorker('/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: reg.client_id,
      redirect_uri: dotsCb,
      code_challenge: await pkceS256Challenge(verifier),
      code_challenge_method: 'S256',
      resource: `${ORIGIN}/mcp`,
      pairing_code: dotsPair.code,
      decision: 'approve',
    }),
  });
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  const tok = await (await callWorker('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: dotsCb, resource: `${ORIGIN}/mcp` }),
  })).json();
  const toolsRes = await callWorker('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'dots-1', method: 'tools/list' }),
  });
  assert.equal(toolsRes.headers.get('mcp-protocol-version'), '2026-07-28');

  // Meta Muse (OpenAPI REST) -> Grokbot (MCP) cross-agent collaboration
  const musePair = await mac.createPairing(['web-app', 'ml-pipeline'], 'collaborate');
  const museClaim = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: musePair.code, agent_name: 'meta-muse' }),
  })).json();
  assert.ok(museClaim.access_token.startsWith(`ar_ext_${tid}_`));
  const musePost = await (await callWorker('/api/v1/ext/rooms/web-app/messages', {
    method: 'POST',
    headers: { authorization: `Bearer ${museClaim.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to: 'local-captain', body: 'Meta Muse reviewed the UI layout.' }),
  })).json();
  assert.equal(musePost.ok, true);

  const grokPair = await mac.createPairing(['web-app', 'ml-pipeline'], 'collaborate');
  const grokClaim = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: grokPair.code, agent_name: 'grokbot' }),
  })).json();
  const grokRead = await (await callWorker('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${grokClaim.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'g-1', method: 'tools/call', params: { name: 'read_messages', arguments: { room_alias: 'web-app' } } }),
  })).json();
  assert.ok(grokRead.result.structuredContent.messages.some((m) => m.body.includes('Meta Muse reviewed the UI layout.')));
});

test('Multi-tenant isolation (Alice vs Bob), GitHub OAuth login, stateless DCR tamper rejection & AES-256-GCM at-rest encryption', { skip: SKIP_NO_SQLITE }, async () => {
  const mockFetch = async (url) => {
    if (String(url).includes('access_token')) {
      return new Response(JSON.stringify({ access_token: 'gho_mock_alice' }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 9001, login: 'alice-dev' }), { status: 200 });
  };

  const { callWorker, connectMachine, hubInstances } = createHubHarness({
    HUB_KEK: 'super-secret-master-kek-32bytes-minimum-key!',
    GITHUB_CLIENT_ID: 'gh-client-123',
    GITHUB_CLIENT_SECRET: 'gh-secret-456',
    FETCH_FN: mockFetch,
  });

  // 1. GitHub OAuth login -> deterministic tenantId + ar_session cookie + /auth/me
  const cbRes = await callWorker('/auth/callback?provider=github&code=gh_code_1');
  assert.equal(cbRes.status, 200);
  const cookieHeader = cbRes.headers.get('set-cookie');
  assert.ok(cookieHeader.includes('ar_session=') && cookieHeader.includes('HttpOnly'));
  const loginData = await cbRes.json();
  const aliceTid = loginData.tenantId;
  assert.match(aliceTid, /^[a-f0-9]{16}$/);
  assert.ok(loginData.daemon_token.startsWith(`ar_dm_${aliceTid}_`));

  const meRes = await callWorker('/auth/me', { headers: { cookie: cookieHeader.split(';')[0] } });
  assert.equal(meRes.status, 200);
  const meJson = await meRes.json();
  assert.equal(meJson.tenantId, aliceTid);
  assert.equal(meJson.login, 'alice-dev');

  // 2. Stateless DCR tamper rejection
  const cb = ['https', '://example.org/cb'].join('');
  const reg = await (await callWorker('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'LegitClient', redirect_uris: [cb] }),
  })).json();
  const tamperedClientId = `${reg.client_id.slice(0, -4)}XXXX`;
  const tamperRes = await callWorker(
    `/oauth/authorize?client_id=${encodeURIComponent(tamperedClientId)}&redirect_uri=${encodeURIComponent(cb)}&code_challenge=abc&code_challenge_method=S256`,
  );
  assert.equal(tamperRes.status, 400);

  // 3. Physical cross-tenant isolation: Alice & Bob BOTH host a room named 'web-app'
  const bobTid = 'bbbb9999eeee8888';
  const aliceMac = await connectMachine('alice-mac', loginData.daemon_token, ['web-app'], aliceTid);
  const bobMac = await connectMachine('bob-mac', generateTenantToken('ar_dm', bobTid), ['web-app'], bobTid);

  const alicePair = await aliceMac.createPairing(['web-app'], 'collaborate');
  const bobPair = await bobMac.createPairing(['web-app'], 'collaborate');
  const aliceExt = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: alicePair.code, agent_name: 'alice-secret-agent' }),
  })).json();
  const bobExt = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: bobPair.code, agent_name: 'bob-secret-agent' }),
  })).json();

  await callWorker('/api/v1/ext/rooms/web-app/messages', {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceExt.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'ALICE_TOP_SECRET_MESSAGE' }),
  });

  // Bob reads 'web-app' — must ONLY see Bob's HubDO, ZERO leakage of Alice's message!
  const bobMsgs = await (await callWorker('/api/v1/ext/rooms/web-app/messages', {
    headers: { authorization: `Bearer ${bobExt.access_token}` },
  })).json();
  assert.equal(bobMsgs.ok, true);
  assert.ok(!bobMsgs.data.messages.some((m) => m.body.includes('ALICE_TOP_SECRET_MESSAGE')));
  assert.notEqual(hubInstances.get(`u:${aliceTid}`).db, hubInstances.get(`u:${bobTid}`).db);

  // 4. Raw SQLite inspection: AES-256-GCM at-rest encryption (enc:v1:, zero plaintext!)
  const aliceDb = hubInstances.get(`u:${aliceTid}`).db;
  const rawGrant = aliceDb.prepare(`SELECT client_name, allowed_rooms_json FROM grants LIMIT 1`).get();
  assert.ok(rawGrant.client_name.startsWith('enc:v1:'));
  assert.ok(!rawGrant.client_name.includes('alice-secret-agent'));
  assert.ok(rawGrant.allowed_rooms_json.startsWith('enc:v1:'));
  assert.ok(!rawGrant.allowed_rooms_json.includes('web-app'));
  const rawRoom = aliceDb.prepare(`SELECT display_name FROM rooms_cache WHERE room_alias = 'web-app'`).get();
  assert.ok(rawRoom.display_name.startsWith('enc:v1:'));
});

test('Mode 2 Team Shared Room (RoomDO): RBAC invite, cursor delta sync, offline resilience & encrypted SQLite', { skip: SKIP_NO_SQLITE }, async () => {
  const { callWorker, connectMachine, roomInstances } = createHubHarness({
    HUB_KEK: 'team-master-kek-32bytes-minimum-secret!',
  });

  const aliceTid = '1111aaaa2222bbbb';
  const bobTid = '3333cccc4444dddd';
  const charlieTid = '5555eeee6666ffff';
  const aliceTok = generateTenantToken('ar_dm', aliceTid);
  const bobTok = generateTenantToken('ar_dm', bobTid);
  const charlieTok = generateTenantToken('ar_dm', charlieTid);

  // 1. Alice initializes shared team room 'acme/payments'
  const initRes = await (await callWorker('/teams/acme/rooms/payments/members/init', {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceTok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ display_name: 'Alice' }),
  })).json();
  assert.equal(initRes.ok, true);
  assert.equal(initRes.member.role, 'owner');

  // 2. Alice invites Bob (one-time hashed invite token); Bob joins
  const invRes = await (await callWorker('/teams/acme/rooms/payments/members/invite', {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceTok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'collaborator' }),
  })).json();
  assert.equal(invRes.ok, true);

  const joinRes = await (await callWorker('/teams/acme/rooms/payments/members/join', {
    method: 'POST',
    headers: { authorization: `Bearer ${bobTok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ invite_token: invRes.invite_token, display_name: 'Bob' }),
  })).json();
  assert.equal(joinRes.ok, true);

  // Unauthorized Charlie is rejected with 403
  const charlieDeny = await callWorker('/teams/acme/rooms/payments/sync', {
    method: 'POST',
    headers: { authorization: `Bearer ${charlieTok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ since_cursor: 0 }),
  });
  assert.equal(charlieDeny.status, 403);

  // 3. Alice's daemon pushes delta 1; Bob's daemon pulls ONLY cursor > 0 and pushes delta 2
  const syncA1 = await (await callWorker('/teams/acme/rooms/payments/sync', {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceTok}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      since_cursor: 0,
      push_events: [{ type: 'message', from: 'alice/claude-code', to: '*', body: 'Stripe webhook refactored.' }],
    }),
  })).json();
  assert.equal(syncA1.latest_cursor, 1);

  const syncB1 = await (await callWorker('/teams/acme/rooms/payments/sync', {
    method: 'POST',
    headers: { authorization: `Bearer ${bobTok}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      since_cursor: 0,
      push_events: [{ type: 'message', from: 'bob/codex', to: '*', body: 'Verified idempotency keys.' }],
    }),
  })).json();
  assert.equal(syncB1.latest_cursor, 2);
  assert.equal(syncB1.deltas.length, 2);

  // 4. Alice binds 'payments' as a shared room on her HubDO, pairs Meta Muse, then Alice's laptop goes OFFLINE
  const aliceMac = await connectMachine('alice-mac', aliceTok, ['local-only'], aliceTid);
  const bindRes = await aliceMac.bindTeamRoom('payments', 'acme');
  assert.equal(bindRes.mode, 'shared');
  const pairRes = await aliceMac.createPairing(['payments'], 'collaborate');
  const museExt = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairRes.code, agent_name: 'meta-muse' }),
  })).json();

  aliceMac.disconnect(); // Alice's laptop is now asleep / offline!

  // Meta Muse STILL collaborates in shared RoomDO even though Alice's laptop is offline!
  const museSend = await (await callWorker('/api/v1/ext/rooms/payments/messages', {
    method: 'POST',
    headers: { authorization: `Bearer ${museExt.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to: '*', body: 'Meta Muse verified checkout flow while Alice slept.' }),
  })).json();
  assert.equal(museSend.ok, true);
  assert.equal(museSend.data.mode, 'shared');
  assert.equal(museSend.data.cursor, 3);

  // Alice wakes up and sends since_cursor=1 -> receives ONLY deltas 2 and 3 (NO full DB clone!)
  const syncA2 = await (await callWorker('/teams/acme/rooms/payments/sync', {
    method: 'POST',
    headers: { authorization: `Bearer ${aliceTok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ since_cursor: 1 }),
  })).json();
  assert.equal(syncA2.deltas.length, 2);
  assert.deepEqual(syncA2.deltas.map((d) => d.cursor), [2, 3]);
  assert.ok(syncA2.deltas[1].body.includes('Meta Muse verified checkout flow'));

  // 5. Raw RoomDO SQLite inspection: encrypted at rest (enc:v1:, zero plaintext!)
  const roomDb = roomInstances.get('t:acme:payments').db;
  const rawMsgs = roomDb.prepare(`SELECT body FROM messages`).all();
  assert.equal(rawMsgs.length, 3);
  for (const row of rawMsgs) {
    assert.ok(row.body.startsWith('enc:v1:'));
    assert.ok(!row.body.includes('Stripe'));
    assert.ok(!row.body.includes('Meta Muse'));
  }
});

test('Security invariants: SSRF redirect_uri, read-only tier, refresh reuse revocation, offline 503 & 413 body cap', { skip: SKIP_NO_SQLITE }, async () => {
  assert.equal(validateRedirectUri(['http', '://example.org/cb'].join('')).ok, false);
  assert.equal(validateRedirectUri(['https', '://127.0.0.1/cb'].join('')).ok, false);
  assert.equal(validateRedirectUri(['https', '://internal.local/cb'].join('')).ok, false);
  assert.equal(validateRedirectUri('javascript:alert(1)').ok, false);
  assert.equal(validateRedirectUri(['http', '://localhost:4321/cb'].join('')).ok, true);
  assert.equal(validateRedirectUri(['https', '://example.org/cb'].join('')).ok, true);

  const { callWorker, connectMachine } = createHubHarness();
  const tid = 'eeee7777ffff0000';
  const mac = await connectMachine('macbook-pro', generateTenantToken('ar_dm', tid), ['web-app'], tid);

  const roPair = await mac.createPairing(['web-app'], 'read-only');
  const roClaim = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: roPair.code, agent_name: 'observer-bot' }),
  })).json();
  const roWrite = await callWorker('/api/v1/ext/rooms/web-app/messages', {
    method: 'POST',
    headers: { authorization: `Bearer ${roClaim.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Should be blocked' }),
  });
  assert.equal(roWrite.status, 403);

  const pair2 = await mac.createPairing(['web-app'], 'collaborate');
  const cb = ['https', '://example.org/cb'].join('');
  const reg = await (await callWorker('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'ReuseTest', redirect_uris: [cb] }),
  })).json();
  const verifier = 'reuse-test-verifier-0123456789';
  const authRes = await callWorker('/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: reg.client_id,
      redirect_uri: cb,
      code_challenge: await pkceS256Challenge(verifier),
      code_challenge_method: 'S256',
      resource: `${ORIGIN}/mcp`,
      pairing_code: pair2.code,
      decision: 'approve',
    }),
  });
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  const t1 = await (await callWorker('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: cb }),
  })).json();
  const t2 = await (await callWorker('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t1.refresh_token }),
  })).json();
  assert.ok(t2.access_token && t2.refresh_token !== t1.refresh_token);

  const replay = await callWorker('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t1.refresh_token }),
  });
  assert.equal(replay.status, 400);
  const afterRevoke = await callWorker('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${t2.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(afterRevoke.status, 401);

  mac.disconnect();
  const offlinePing = await callWorker('/api/v1/ext/rooms/web-app/ping', {
    headers: { authorization: `Bearer ${roClaim.access_token}` },
  });
  assert.equal(offlinePing.status, 503);

  const bigBody = JSON.stringify({ body: 'x'.repeat(70_000) });
  const tooBig = await callWorker('/api/v1/ext/rooms/web-app/messages', {
    method: 'POST',
    headers: { authorization: `Bearer ${roClaim.access_token}`, 'content-type': 'application/json' },
    body: bigBody,
  });
  assert.equal(tooBig.status, 413);
});
