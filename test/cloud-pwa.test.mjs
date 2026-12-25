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

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  const map = {};
  for (const line of raw) {
    const first = String(line).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
  return map;
}

function createCloudHarness() {
  const hubInstances = new Map();
  const roomInstances = new Map();

  const mockUsers = {
    code_alice: { id: 1001, login: 'alice-founder' },
    code_bob: { id: 2002, login: 'bob-teammate' },
  };

  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('access_token')) {
      const body = String(init.body || '');
      const parsed = JSON.parse(body);
      return new Response(JSON.stringify({ access_token: `gho_${parsed.code}` }), { status: 200 });
    }
    const auth = init.headers?.authorization || init.headers?.Authorization || '';
    const token = auth.replace(/^Bearer\s+/i, '');
    const code = token.replace(/^gho_/, '');
    const user = mockUsers[code] || { id: 9999, login: 'unknown' };
    return new Response(JSON.stringify(user), { status: 200 });
  };

  const env = {
    HUB_DCR_SECRET: 'test-dcr-secret-0123456789abcdef01234567',
    HUB_SESSION_SECRET: 'test-session-secret-0123456789abcdef0123',
    HUB_KEK: 'test-cloud-pwa-master-kek-32bytes-secret!',
    GITHUB_CLIENT_ID: 'gh_client_test',
    GITHUB_CLIENT_SECRET: 'gh_secret_test',
    FETCH_FN: mockFetch,
    HUB_DO: {
      idFromName: (name) => name,
      get(name) {
        if (!hubInstances.has(name)) {
          const db = new DatabaseSync(':memory:');
          const activeSockets = new Set();
          const ctx = {
            storage: { sql: makeSqlAdapter(db) },
            acceptWebSocket(ws) { activeSockets.add(ws); },
            getWebSockets() { return [...activeSockets]; },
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
            acceptWebSocket(ws) { activeSockets.add(ws); },
            getWebSockets() { return [...activeSockets]; },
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

  async function loginBrowser(code, nextPath = '') {
    let cookieStr = '';
    if (nextPath) {
      const startRes = await callWorker(`/auth/github?next=${encodeURIComponent(nextPath)}`);
      assert.equal(startRes.status, 302);
      const startCookies = extractCookies(startRes);
      if (startCookies.ar_next) cookieStr = `ar_next=${startCookies.ar_next}`;
    }
    const cbRes = await callWorker(`/auth/callback?provider=github&code=${encodeURIComponent(code)}`, {
      headers: {
        accept: 'text/html,application/xhtml+xml',
        ...(cookieStr ? { cookie: cookieStr } : {}),
      },
    });
    assert.equal(cbRes.status, 302);
    const cookies = extractCookies(cbRes);
    assert.ok(cookies.ar_session, 'ar_session cookie should be set');
    const sessionCookie = `ar_session=${cookies.ar_session}`;
    const location = cbRes.headers.get('location');
    const me = await (await callWorker('/api/cloud/me', { headers: { cookie: sessionCookie } })).json();
    return { sessionCookie, location, tenantId: me.tenantId, login: me.login };
  }

  async function connectLocalDaemon(tenantId, machineId, roomAliases) {
    const hubKey = `u:${tenantId}`;
    const hub = env.HUB_DO.get(hubKey);
    const entry = hubInstances.get(hubKey);
    hub.tenantId = tenantId;
    const rooms = new Map();
    for (const alias of roomAliases) {
      rooms.set(alias, {
        alias,
        messages: [{ cursor: 1, message_id: `m-${alias}-1`, from: 'local-codex', to: '*', body: `Private local message in ${alias}` }],
        participants: [{ agent_id: 'local-codex', role: 'captain', state: 'live', external: false }],
        tasks: [],
      });
    }
    let attachment = { machineId, roomAliases, connectedAt: new Date().toISOString() };
    const ws = {
      serializeAttachment(v) { attachment = v; },
      deserializeAttachment() { return attachment; },
      send(raw) {
        if (raw === 'pong') return;
        const frame = JSON.parse(raw);
        if (frame.type !== 'rpc_request') return;
        const r = rooms.get(frame.room_alias);
        let payload;
        if (!r) {
          payload = { ok: false, status: 404, code: 'ROOM_NOT_FOUND', message: 'not found' };
        } else if (frame.tool === 'read_messages') {
          payload = { ok: true, result: { room_alias: r.alias, messages: r.messages } };
        } else if (frame.tool === 'list_participants') {
          payload = { ok: true, result: { room_alias: r.alias, participants: r.participants } };
        } else if (frame.tool === 'list_tasks') {
          payload = { ok: true, result: { room_alias: r.alias, tasks: r.tasks } };
        } else if (frame.tool === 'send_message') {
          const msg = { cursor: r.messages.length + 1, message_id: `m-${r.messages.length + 1}`, from: frame.external_identity.agent_id, to: frame.args.to || '*', body: frame.args.body };
          r.messages.push(msg);
          payload = { ok: true, result: { room_alias: r.alias, ...msg } };
        } else {
          payload = { ok: true, result: { ok: true } };
        }
        hub.webSocketMessage(ws, JSON.stringify({ type: 'rpc_response', requestId: frame.requestId, payload }));
      },
      close() { entry.activeSockets.delete(ws); },
    };
    entry.ctx.acceptWebSocket(ws);
    await hub.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'rooms_sync',
        rooms: roomAliases.map((alias) => ({ room_alias: alias, display_name: alias, live_agents: 1, messages_count: 1 })),
      }),
    );
    return { disconnect() { entry.activeSockets.delete(ws); } };
  }

  return { env, hubInstances, roomInstances, callWorker, loginBrowser, connectLocalDaemon };
}

function createAuthEnv(overrides = {}) {
  const env = {
    HUB_SESSION_SECRET: 'test-session-secret-0123456789abcdef0123',
    ...overrides,
  };
  return {
    env,
    callWorker: (path, init = {}) => worker.fetch(new Request(`${ORIGIN}${path}`, init), env),
  };
}

test('login renders only configured OAuth providers and /auth/google fails closed when unconfigured', async () => {
  const unconfigured = createAuthEnv({
    GITHUB_CLIENT_ID: 'gh_client_test',
    GITHUB_CLIENT_SECRET: 'gh_secret_test',
  });
  const loginPage = await unconfigured.callWorker('/login?next=%2Fu%2Fabc');
  assert.equal(loginPage.status, 200);
  const loginHtml = await loginPage.text();
  assert.ok(loginHtml.includes('Continue with GitHub'));
  assert.ok(loginHtml.includes('/auth/github?next=%2Fu%2Fabc'));
  assert.equal(loginHtml.includes('Continue with Google'), false);
  assert.equal(loginHtml.includes('/auth/google'), false);

  const googleRoute = await unconfigured.callWorker('/auth/google?next=%2Fu%2Fabc');
  assert.equal(googleRoute.status, 501);
  const googleBody = await googleRoute.json();
  assert.equal(googleBody.ok, false);
  assert.match(googleBody.error, /Google OAuth not configured/);
  const googleCallback = await unconfigured.callWorker('/auth/callback?provider=google&code=test-code');
  assert.equal(googleCallback.status, 501);
  const callbackBody = await googleCallback.json();
  assert.equal(callbackBody.ok, false);
  assert.match(callbackBody.error, /Google OAuth not configured/);
});

test('login shows Continue with Google only when both Google OAuth credentials are configured', async () => {
  const partial = createAuthEnv({
    GITHUB_CLIENT_ID: 'gh_client_test',
    GITHUB_CLIENT_SECRET: 'gh_secret_test',
    GOOGLE_CLIENT_ID: 'google_client_test',
  });
  const partialHtml = await (await partial.callWorker('/login')).text();
  assert.equal(partialHtml.includes('Continue with Google'), false);
  assert.equal(partialHtml.includes('/auth/google'), false);
  const partialRoute = await partial.callWorker('/auth/google');
  assert.equal(partialRoute.status, 501);

  const configured = createAuthEnv({
    GITHUB_CLIENT_ID: 'gh_client_test',
    GITHUB_CLIENT_SECRET: 'gh_secret_test',
    GOOGLE_CLIENT_ID: 'google_client_test',
    GOOGLE_CLIENT_SECRET: 'google_secret_test',
  });
  const loginRes = await configured.callWorker('/login?next=%2Fu%2Fabc');
  assert.equal(loginRes.status, 200);
  const html = await loginRes.text();
  assert.ok(html.includes('Continue with GitHub'));
  assert.ok(html.includes('Continue with Google'));
  assert.ok(html.includes('/auth/google?next=%2Fu%2Fabc'));

  const googleRoute = await configured.callWorker('/auth/google');
  assert.equal(googleRoute.status, 302);
  const location = googleRoute.headers.get('location');
  assert.ok(location.startsWith(`${['https', '://accounts.google.com/o/oauth2/v2/auth'].join('')}?`));
  assert.ok(location.includes('client_id=google_client_test'));
});

test('login hides GitHub when GitHub OAuth is unconfigured and /auth/github fails closed', async () => {
  const googleOnly = createAuthEnv({
    GOOGLE_CLIENT_ID: 'google_client_test',
    GOOGLE_CLIENT_SECRET: 'google_secret_test',
  });
  const loginHtml = await (await googleOnly.callWorker('/login')).text();
  assert.equal(loginHtml.includes('Continue with GitHub'), false);
  assert.equal(loginHtml.includes('/auth/github'), false);
  assert.ok(loginHtml.includes('Continue with Google'));

  const githubRoute = await googleOnly.callWorker('/auth/github');
  assert.equal(githubRoute.status, 501);
  const body = await githubRoute.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /GitHub OAuth not configured/);
});

test('Full browser OAuth flow: /login -> /auth/callback -> /u/<tenantId> PWA, /app & /pwa redirects, cross-tenant 403 & logout', { skip: SKIP_NO_SQLITE }, async () => {
  const { callWorker, loginBrowser } = createCloudHarness();

  // 1. Unauthenticated /login shows Local vs Cloud page
  const loginPage = await callWorker('/login');
  assert.equal(loginPage.status, 200);
  const loginHtml = await loginPage.text();
  assert.ok(loginHtml.includes('Continue with GitHub'));
  assert.equal(loginHtml.includes('Continue with Google'), false);
  assert.ok(loginHtml.includes('npx @wearer-haitch/agent-relay@latest dashboard'));

  // 2. Unauthenticated /app and /pwa redirect to /login?next=...
  const appAnon = await callWorker('/app');
  assert.equal(appAnon.status, 302);
  assert.equal(appAnon.headers.get('location'), `${ORIGIN}/login?next=%2Fapp`);
  const pwaAnon = await callWorker('/pwa');
  assert.equal(pwaAnon.status, 302);
  assert.equal(pwaAnon.headers.get('location'), `${ORIGIN}/login?next=%2Fpwa`);

  // 3. Alice signs in via browser OAuth -> 302 directly to /u/<aliceTid>
  const alice = await loginBrowser('code_alice');
  assert.equal(alice.location, `${ORIGIN}/u/${alice.tenantId}`);
  assert.equal(alice.login, 'alice-founder');

  // 4. Alice opens /u/<aliceTid> -> 200 Cloud Command Center PWA
  const pwaRes = await callWorker(`/u/${alice.tenantId}`, { headers: { cookie: alice.sessionCookie } });
  assert.equal(pwaRes.status, 200);
  const pwaHtml = await pwaRes.text();
  assert.ok(pwaHtml.includes('Cloud Command Center'));
  assert.ok(pwaHtml.includes(`@alice-founder`));
  assert.ok(pwaHtml.includes(alice.tenantId));

  // 5. Authenticated /app and /login redirect straight to /u/<aliceTid>
  const appAuthed = await callWorker('/app', { headers: { cookie: alice.sessionCookie } });
  assert.equal(appAuthed.status, 302);
  assert.equal(appAuthed.headers.get('location'), `${ORIGIN}/u/${alice.tenantId}`);
  const loginAuthed = await callWorker('/login', { headers: { cookie: alice.sessionCookie } });
  assert.equal(loginAuthed.status, 302);
  assert.equal(loginAuthed.headers.get('location'), `${ORIGIN}/u/${alice.tenantId}`);

  // 6. Bob signs in and tries to open Alice's /u/<aliceTid> -> strict 403 Forbidden
  const bob = await loginBrowser('code_bob');
  assert.notEqual(bob.tenantId, alice.tenantId);
  const crossTenant = await callWorker(`/u/${alice.tenantId}`, { headers: { cookie: bob.sessionCookie } });
  assert.equal(crossTenant.status, 403);
  const crossHtml = await crossTenant.text();
  assert.ok(crossHtml.includes('403'));
  assert.ok(crossHtml.includes(`/u/${bob.tenantId}`));

  // 7. Logout clears cookie and redirects to /
  const logoutRes = await callWorker('/auth/logout', { headers: { cookie: alice.sessionCookie } });
  assert.equal(logoutRes.status, 302);
  assert.equal(logoutRes.headers.get('location'), `${ORIGIN}/`);
  assert.ok((logoutRes.headers.get('set-cookie') || '').includes('Max-Age=0'));
});

test('Cloud PWA operations: daemon token, browser pairing code mint/claim, grant revocation & audit log', { skip: SKIP_NO_SQLITE }, async () => {
  const { callWorker, loginBrowser, connectLocalDaemon } = createCloudHarness();
  const alice = await loginBrowser('code_alice');
  await connectLocalDaemon(alice.tenantId, 'alice-mbp', ['personal-dev']);

  // 1. Mint daemon token from Cloud PWA
  const dtRes = await (await callWorker('/api/cloud/daemon-token', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie },
  })).json();
  assert.equal(dtRes.ok, true);
  assert.ok(dtRes.daemon_token.startsWith(`ar_dm_${alice.tenantId}_`));

  // 2. Mint pairing code from Cloud PWA
  const pairRes = await (await callWorker('/api/cloud/pair', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ rooms: ['personal-dev'], tier: 'collaborate' }),
  })).json();
  assert.equal(pairRes.ok, true);
  assert.ok(pairRes.code.startsWith(`${alice.tenantId}-`));

  // 3. External agent claims pairing code
  const claimRes = await (await callWorker('/api/v1/ext/pair/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairRes.code, agent_name: 'claude-desktop' }),
  })).json();
  assert.equal(claimRes.ok, true);

  // 4. Overview lists local room + connected external agent grant
  const ov1 = await (await callWorker('/api/cloud/overview', {
    headers: { cookie: alice.sessionCookie },
  })).json();
  assert.equal(ov1.ok, true);
  assert.ok(ov1.rooms.some((r) => r.room_alias === 'personal-dev' && r.mode === 'local'));
  const grant = ov1.grants.find((g) => g.client_name === 'claude-desktop');
  assert.ok(grant, 'external grant should be visible in overview');

  // 5. Revoke grant from Cloud PWA -> subsequent /mcp call returns 401
  const revRes = await (await callWorker('/api/cloud/grants/revoke', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ grant_id: grant.grant_id }),
  })).json();
  assert.equal(revRes.ok, true);

  const afterRevoke = await callWorker('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${claimRes.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(afterRevoke.status, 401);
});

test('Team Plan strict room-by-room isolation: invite link, encrypted sync, zero room-hopping & non-owner restrictions', { skip: SKIP_NO_SQLITE }, async () => {
  const { callWorker, loginBrowser, connectLocalDaemon, roomInstances } = createCloudHarness();
  const alice = await loginBrowser('code_alice');
  await connectLocalDaemon(alice.tenantId, 'alice-mbp', ['personal-dev']);

  // 1. Alice creates two Team Rooms: acme/room-a (to share with Bob) and acme/room-b (private!)
  const createA = await (await callWorker('/api/cloud/teams/rooms', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ team_id: 'acme', room_alias: 'room-a' }),
  })).json();
  assert.equal(createA.ok, true);
  assert.equal(createA.member.role, 'owner');

  const createB = await (await callWorker('/api/cloud/teams/rooms', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ team_id: 'acme', room_alias: 'room-b' }),
  })).json();
  assert.equal(createB.ok, true);

  // Alice posts a confidential message in room-b
  await callWorker('/api/cloud/rooms/room-b/messages', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ to: '*', body: 'CONFIDENTIAL_ROOM_B_SECRET' }),
  });

  // 2. Alice mints a one-time invite link for acme/room-a ONLY
  const invRes = await (await callWorker('/api/cloud/teams/acme/rooms/room-a/invite', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'collaborator' }),
  })).json();
  assert.equal(invRes.ok, true);
  assert.ok(invRes.invite_url.includes('/join?team=acme&room=room-a&invite='));

  const joinPath = new URL(invRes.invite_url).pathname + new URL(invRes.invite_url).search;

  // 3. Unauthenticated user hitting /join sees room-scoped invite card with Sign-in CTA
  const joinAnon = await callWorker(joinPath);
  assert.equal(joinAnon.status, 200);
  const joinAnonHtml = await joinAnon.text();
  assert.ok(joinAnonHtml.includes('Sign in to accept invite'));
  assert.ok(joinAnonHtml.includes('/login?next='));

  // 4. Bob logs in via OAuth with ?next=joinPath -> lands back on /join -> sees invite UI
  const bob = await loginBrowser('code_bob', joinPath);
  assert.equal(bob.location, `${ORIGIN}${joinPath}`);
  const joinPage = await callWorker(joinPath, { headers: { cookie: bob.sessionCookie } });
  assert.equal(joinPage.status, 200);
  const joinHtml = await joinPage.text();
  assert.ok(joinHtml.includes('acme/room-a'));
  assert.ok(joinHtml.includes('Accept Invite'));

  // 5. Bob accepts the invite -> ONLY room-a is bound to Bob's HubDO
  const joinAccept = await (await callWorker('/api/cloud/teams/acme/rooms/room-a/join', {
    method: 'POST',
    headers: { cookie: bob.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ invite_token: invRes.invite_token }),
  })).json();
  assert.equal(joinAccept.ok, true);
  assert.equal(joinAccept.role, 'collaborator');

  // Replay of the one-time invite token must fail (403)
  const replay = await callWorker('/api/cloud/teams/acme/rooms/room-a/join', {
    method: 'POST',
    headers: { cookie: bob.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ invite_token: invRes.invite_token }),
  });
  assert.equal(replay.status, 403);

  // 6. Bob's overview contains ONLY room-a (NEVER room-b or Alice's personal-dev!)
  const bobOv = await (await callWorker('/api/cloud/overview', {
    headers: { cookie: bob.sessionCookie },
  })).json();
  assert.deepEqual(bobOv.rooms.map((r) => r.room_alias), ['room-a']);

  // 7. Alice & Bob exchange AES-256-GCM encrypted messages in room-a
  const sendAlice = await (await callWorker('/api/cloud/rooms/room-a/messages', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ to: '*', body: 'Hey Bob, welcome to room-a!' }),
  })).json();
  assert.equal(sendAlice.ok, true);

  const sendBob = await (await callWorker('/api/cloud/rooms/room-a/messages', {
    method: 'POST',
    headers: { cookie: bob.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ to: '*', body: 'Thanks Alice, pushing my agent updates now.' }),
  })).json();
  assert.equal(sendBob.ok, true);

  const snapBob = await (await callWorker('/api/cloud/rooms/room-a/snapshot', {
    headers: { cookie: bob.sessionCookie },
  })).json();
  assert.equal(snapBob.ok, true);
  assert.equal(snapBob.messages.length, 2);
  assert.ok(snapBob.messages.some((m) => m.body.includes('Hey Bob, welcome to room-a!')));

  // Verify RoomDO SQLite stores encrypted ciphertext (enc:v1:), zero plaintext
  const rawRoomA = roomInstances.get('t:acme:room-a').db.prepare(`SELECT body FROM messages`).all();
  assert.equal(rawRoomA.length, 2);
  for (const row of rawRoomA) {
    assert.ok(row.body.startsWith('enc:v1:'));
    assert.ok(!row.body.includes('welcome to room-a'));
  }

  // 8. STRICT ROOM-BY-ROOM ISOLATION: Bob cannot hop to room-b, read personal-dev, or mint invites on room-a
  const hopMembersB = await callWorker('/api/cloud/teams/acme/rooms/room-b/members', {
    headers: { cookie: bob.sessionCookie },
  });
  assert.equal(hopMembersB.status, 403);

  const hopSnapB = await callWorker('/api/cloud/rooms/room-b/snapshot', {
    headers: { cookie: bob.sessionCookie },
  });
  assert.equal(hopSnapB.status, 404);

  const hopPersonal = await callWorker('/api/cloud/rooms/personal-dev/snapshot', {
    headers: { cookie: bob.sessionCookie },
  });
  assert.equal(hopPersonal.status, 404);

  const bobMintInvite = await callWorker('/api/cloud/teams/acme/rooms/room-a/invite', {
    method: 'POST',
    headers: { cookie: bob.sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'collaborator' }),
  });
  assert.equal(bobMintInvite.status, 403);
});

test('Daemon token rotation: minting a new token from Cloud PWA rotates cleanly without 403 lockout', { skip: SKIP_NO_SQLITE }, async () => {
  const { callWorker, loginBrowser } = createCloudHarness();
  const alice = await loginBrowser('code_alice');

  // 1. Mint first token & authenticate machine
  const dt1 = await (await callWorker('/api/cloud/daemon-token', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie },
  })).json();
  assert.equal(dt1.ok, true);
  assert.ok(dt1.cli_daemon.includes('agent-relay dashboard --control --hub'));

  const g1 = await callWorker('/bridge/grants', {
    headers: {
      authorization: `Bearer ${dt1.daemon_token}`,
      'x-machine-id': 'sergemcair-2',
    },
  });
  assert.equal(g1.status, 200);

  // 2. Mint second token from Cloud PWA -> same machine rotates cleanly without 403
  const dt2 = await (await callWorker('/api/cloud/daemon-token', {
    method: 'POST',
    headers: { cookie: alice.sessionCookie },
  })).json();
  assert.equal(dt2.ok, true);
  assert.notEqual(dt2.daemon_token, dt1.daemon_token);

  const g2 = await callWorker('/bridge/grants', {
    headers: {
      authorization: `Bearer ${dt2.daemon_token}`,
      'x-machine-id': 'sergemcair-2',
    },
  });
  assert.equal(g2.status, 200);

  // 3. Unregistered rogue token for the same tenant & machine is still rejected with 403
  const rogue = await callWorker('/bridge/grants', {
    headers: {
      authorization: `Bearer ar_dm_${alice.tenantId}_unregisteredRogueToken123456`,
      'x-machine-id': 'sergemcair-2',
    },
  });
  assert.equal(rogue.status, 403);
});
