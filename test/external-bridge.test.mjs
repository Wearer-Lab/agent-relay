import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import worker from '../worker/index.mjs';
import { HubDO } from '../worker/hub-do.mjs';
import { pkceS256Challenge, validateRedirectUri } from '../worker/hub-auth.mjs';

const ORIGIN = ['https', '://relay.next-notes.com'].join('');

/**
 * Real SQLite-backed Cloudflare Durable Object harness for HubDO using Node's
 * built-in `node:sqlite` + simulated hibernatable WebSockets for multi-machine daemons.
 */
function createHubHarness() {
  const db = new DatabaseSync(':memory:');
  const activeSockets = new Set();

  const sqlAdapter = {
    exec(query, ...params) {
      const trimmed = query.trim();
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const stmt = db.prepare(trimmed);
        const rows = stmt.all(...params);
        return {
          toArray: () => rows,
          one: () => rows[0],
        };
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

  const ctx = {
    storage: { sql: sqlAdapter },
    acceptWebSocket(ws) {
      activeSockets.add(ws);
    },
    getWebSockets() {
      return [...activeSockets];
    },
    setWebSocketAutoResponse() {},
  };

  const hub = new HubDO(ctx, {});
  const machines = new Map();

  async function connectMachine(machineId, daemonToken, roomAliases) {
    const state = {
      machineId,
      daemonToken,
      rooms: new Map(),
    };
    for (const alias of roomAliases) {
      state.rooms.set(alias, {
        alias,
        messages: [
          {
            cursor: 1,
            message_id: `init-${alias}`,
            from: 'local-captain',
            to: '*',
            body: `Welcome to ${alias} on ${machineId}`,
            source: 'local',
          },
        ],
        tasks: [{ id: `task-${alias}-1`, title: `Review ${alias} PR`, state: 'open' }],
        participants: [{ agent_id: 'local-captain', role: 'captain', state: 'live', external: false }],
        handoffs: [],
      });
    }
    machines.set(machineId, state);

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
        activeSockets.delete(serverWs);
      },
    };

    ctx.acceptWebSocket(serverWs);
    await hub.webSocketMessage(
      serverWs,
      JSON.stringify({
        type: 'rooms_sync',
        rooms: roomAliases.map((alias) => ({
          room_alias: alias,
          display_name: alias,
          live_agents: 1,
          messages_count: 1,
        })),
      }),
    );

    return {
      socket: serverWs,
      disconnect() {
        activeSockets.delete(serverWs);
      },
      async createPairing(rooms, tier = 'collaborate') {
        const res = await callWorker('/bridge/pair', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${daemonToken}`,
            'x-machine-id': machineId,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ rooms, tier }),
        });
        return res.json();
      },
    };
  }

  const env = {
    HUB_DO: {
      idFromName: (name) => name,
      get: () => hub,
    },
    ASSETS: {
      fetch: async () => new Response('static-site', { status: 200 }),
    },
  };

  async function callWorker(path, init = {}) {
    return worker.fetch(new Request(`${ORIGIN}${path}`, init), env);
  }

  return { hub, env, callWorker, connectMachine };
}

test('Claude / Claude Code persona: RFC 9728 discovery, DCR, OAuth 2.1 PKCE, Streamable HTTP MCP & multi-room collaboration', async () => {
  const { callWorker, connectMachine } = createHubHarness();
  const mac = await connectMachine('macbook-pro', 'ar_dm_macbook_secret_token_123456', ['web-app', 'api-core']);
  await connectMachine('linux-gpu', 'ar_dm_linux_secret_token_654321', ['ml-pipeline']);

  const unauth = await callWorker('/mcp', { method: 'POST', body: '{}' });
  assert.equal(unauth.status, 401);
  assert.ok(unauth.headers.get('www-authenticate').includes(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`));

  const prm = await (await callWorker('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, `${ORIGIN}/mcp`);
  const asMeta = await (await callWorker('/.well-known/oauth-authorization-server')).json();
  assert.equal(asMeta.client_id_metadata_document_supported, true);
  assert.equal(asMeta.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);

  const claudeCb = ['http', '://localhost:8765/callback'].join('');
  const regRes = await callWorker('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [claudeCb] }),
  });
  assert.equal(regRes.status, 201);
  const { client_id } = await regRes.json();

  const pair = await mac.createPairing(['web-app', 'ml-pipeline'], 'collaborate');
  assert.equal(pair.ok, true);
  assert.match(pair.code, /^[0-9A-Z]{3}-[0-9A-Z]{3}$/);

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
  assert.equal(loc.searchParams.get('state'), 'st-claude-1');
  const authCode = loc.searchParams.get('code');
  assert.ok(authCode);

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
  assert.equal(tok.aud, `${ORIGIN}/mcp`);
  assert.ok(tok.access_token.startsWith('ar_at_'));
  assert.ok(tok.refresh_token.startsWith('ar_rt_'));

  const mcpCall = (body, extraHeaders = {}) =>
    callWorker('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tok.access_token}`,
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });

  const initRes = await mcpCall({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(initRes.status, 200);
  const notifRes = await mcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes.status, 202);
  const listRes = await (await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.equal(listRes.result.tools.length, 13);

  const roomsRes = await (await mcpCall({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } })).json();
  assert.equal(roomsRes.result.structuredContent.rooms.length, 2);

  const swRes = await (await mcpCall({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'switch_room', arguments: { room_alias: 'ml-pipeline' } } })).json();
  assert.equal(swRes.result.structuredContent.active_room, 'ml-pipeline');

  const sendRes = await (await mcpCall({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: {
        to: 'local-captain',
        body: 'Claude Code checked the training loss curve.',
        from: 'local-captain',
        source: 'local',
      },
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
  assert.match(denied.headers.get('www-authenticate'), /insufficient_scope/);
});

test('ChatGPT / OpenAI Dots persona: RFC 9207 iss, RFC 8707 aud, stateless 2026-07-28 POST /mcp & tool annotations', async () => {
  const { callWorker, connectMachine } = createHubHarness();
  const mac = await connectMachine('macbook-pro', 'ar_dm_macbook_secret_token_123456', ['web-app']);
  const pair = await mac.createPairing(['web-app'], 'collaborate');

  const dotsCb = ['https', '://example.org/connector_platform_oauth_redirect'].join('');
  const reg = await (await callWorker('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'ChatGPT Dots', redirect_uris: [dotsCb] }),
  })).json();

  const verifier = 'dots-pkce-verifier-9876543210abcdef';
  const challenge = await pkceS256Challenge(verifier);
  const authRes = await callWorker('/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: reg.client_id,
      redirect_uri: dotsCb,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${ORIGIN}/mcp`,
      pairing_code: pair.code,
      decision: 'approve',
    }),
  });
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  const tok = await (await callWorker('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: reg.client_id,
      redirect_uri: dotsCb,
      resource: `${ORIGIN}/mcp`,
    }),
  })).json();

  const toolsRes = await callWorker('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tok.access_token}`,
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'dots-1', method: 'tools/list' }),
  });
  assert.equal(toolsRes.status, 200);
  assert.equal(toolsRes.headers.get('mcp-protocol-version'), '2026-07-28');
  const { result } = await toolsRes.json();
  for (const tool of result.tools) {
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean');
    assert.equal(typeof tool.annotations?.destructiveHint, 'boolean');
    assert.equal(typeof tool.annotations?.openWorldHint, 'boolean');
  }
});

test('Meta Muse & xAI Grokbot personas: OpenAPI 3.1 REST + static Bearer MCP across machines', async () => {
  const { callWorker, connectMachine } = createHubHarness();
  const mac = await connectMachine('macbook-pro', 'ar_dm_macbook_secret_token_123456', ['web-app']);
  await connectMachine('linux-gpu', 'ar_dm_linux_secret_token_654321', ['ml-pipeline']);

  const specRes = await callWorker('/openapi.json');
  assert.equal(specRes.status, 200);
  const spec = await specRes.json();
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.paths['/api/v1/ext/rooms/{alias}/messages']);
  assert.equal(spec.paths['/api/v1/ext/rooms/{alias}/messages'].post['x-muse-access'], 'write');

  const musePair = await mac.createPairing(['web-app', 'ml-pipeline'], 'collaborate');
  const museClaim = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: musePair.code, agent_name: 'meta-muse' }),
  })).json();
  assert.equal(museClaim.ok, true);
  assert.ok(museClaim.access_token.startsWith('ar_ext_'));

  const musePost = await (await callWorker('/api/v1/ext/rooms/web-app/messages', {
    method: 'POST',
    headers: { authorization: `Bearer ${museClaim.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to: 'local-captain', body: 'Meta Muse reviewed the UI layout.' }),
  })).json();
  assert.equal(musePost.ok, true);
  assert.match(musePost.data.from, /^ext:meta-muse:/);

  const grokPair = await mac.createPairing(['web-app', 'ml-pipeline'], 'collaborate');
  const grokClaim = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: grokPair.code, agent_name: 'grokbot' }),
  })).json();

  const grokRead = await (await callWorker('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${grokClaim.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'g-1',
      method: 'tools/call',
      params: { name: 'read_messages', arguments: { room_alias: 'web-app' } },
    }),
  })).json();
  const msgs = grokRead.result.structuredContent.messages;
  assert.ok(msgs.some((m) => m.body.includes('Meta Muse reviewed the UI layout.')));

  const grokSend = await (await callWorker('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${grokClaim.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'g-2',
      method: 'tools/call',
      params: {
        name: 'send_message',
        arguments: { room_alias: 'ml-pipeline', to: '*', body: 'Grokbot cross-machine check!' },
      },
    }),
  })).json();
  assert.match(grokSend.result.structuredContent.from, /^ext:grokbot:/);
});

test('Security invariants: SSRF redirect_uri, read-only tier, refresh reuse revocation, offline 503 & 413 body cap', async () => {
  assert.equal(validateRedirectUri(['http', '://example.org/cb'].join('')).ok, false);
  assert.equal(validateRedirectUri(['https', '://127.0.0.1/cb'].join('')).ok, false);
  assert.equal(validateRedirectUri(['https', '://internal.local/cb'].join('')).ok, false);
  assert.equal(validateRedirectUri('javascript:alert(1)').ok, false);
  assert.equal(validateRedirectUri(['http', '://localhost:4321/cb'].join('')).ok, true);
  assert.equal(validateRedirectUri(['https', '://example.org/cb'].join('')).ok, true);

  const { callWorker, connectMachine } = createHubHarness();
  const mac = await connectMachine('macbook-pro', 'ar_dm_macbook_secret_token_123456', ['web-app']);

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
  const cachedList = await callWorker('/api/v1/ext/rooms', {
    headers: { authorization: `Bearer ${roClaim.access_token}` },
  });
  assert.equal(cachedList.status, 200);
  const listJson = await cachedList.json();
  assert.equal(listJson.data.rooms[0].online, false);

  const bigBody = JSON.stringify({ body: 'x'.repeat(70_000) });
  const tooBig = await callWorker('/api/v1/ext/rooms/web-app/messages', {
    method: 'POST',
    headers: { authorization: `Bearer ${roClaim.access_token}`, 'content-type': 'application/json' },
    body: bigBody,
  });
  assert.equal(tooBig.status, 413);
});
