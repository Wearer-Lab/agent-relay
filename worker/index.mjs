// Cloudflare Worker entrypoint for Agent Relay (relay.next-notes.com):
//  - Static marketing site & skills catalog (site/ + /api/skills + /api/waitlist)
//  - Stateless OAuth 2.1 Discovery, OpenAPI 3.1 spec, and HMAC-signed DCR (/oauth/register)
//  - User Account OAuth Login (/login, /auth/github, /auth/google, /auth/callback, /auth/me)
//  - Zero-shared-DB O(1) multi-tenant routing to per-user HubDO (`idFromName("u:" + tenantId)`)
//  - Mode 2 Team Shared Room routing to per-room RoomDO (`idFromName("t:" + teamId + ":" + roomAlias)`)

import { HubDO } from './hub-do.mjs';
import { RoomDO } from './room-do.mjs';
import {
  renderCloudPwa,
  renderForbiddenPage,
  renderJoinPage,
  renderLoginPage,
} from './cloud-pwa.mjs';
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  sanitizeRoomAlias,
  sha256Hex,
  validateRedirectUri,
} from './hub-auth.mjs';
import { buildOpenApiSpec } from './hub-openapi.mjs';
import {
  buildSessionCookie,
  deriveTenantId,
  generateTenantToken,
  isValidTenantId,
  parseCookie,
  parseTenantFromPairingCode,
  parseTenantFromToken,
  signDcrClientId,
  signEnvelope,
  verifyEnvelope,
} from './hub-crypto.mjs';

export { HubDO, RoomDO };

const TEAM_SIZES = new Set(['1', '2-5', '6-20', '21+']);
const AGENTS = new Set(['claude', 'codex', 'opencode', 'other']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_BODY = 8 * 1024;
const SKILL_IDS = new Set(['agent-relay', 'cloud-sandboxes', 'remote-fleet']);

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'Content-Type',
};

const MCP_CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers':
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID',
  'access-control-expose-headers': 'Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate, Retry-After',
};

function getSigningSecret(env) {
  return env?.HUB_DCR_SECRET || env?.HUB_KEK || 'agent-relay-dev-dcr-secret-v1';
}

function getSessionSecret(env) {
  return env?.HUB_SESSION_SECRET || env?.HUB_KEK || 'agent-relay-dev-session-secret-v1';
}

function isHubRoute(pathname) {
  return (
    pathname === '/mcp' ||
    pathname === '/openapi.json' ||
    pathname === '/.well-known/oauth-protected-resource' ||
    pathname === '/.well-known/oauth-protected-resource/mcp' ||
    pathname === '/.well-known/oauth-authorization-server' ||
    pathname.startsWith('/oauth/') ||
    pathname.startsWith('/bridge/') ||
    pathname.startsWith('/api/v1/ext/')
  );
}

/** Extracts tenantId in O(1) without touching any shared database. */
async function resolveTenantForRequest(request, url, env) {
  // 1. Authorization: Bearer ar_<kind>_<tid>_<random>
  const auth = request.headers.get('authorization') || '';
  if (auth.startsWith('Bearer ')) {
    const parsed = parseTenantFromToken(auth.slice(7).trim());
    if (parsed?.tenantId) return { tenantId: parsed.tenantId, clonedRequest: request };
  }

  // 2. Query param token (for WebSocket bridge URLs)
  const qTok = url.searchParams.get('token');
  if (qTok) {
    const parsed = parseTenantFromToken(qTok);
    if (parsed?.tenantId) return { tenantId: parsed.tenantId, clonedRequest: request };
  }

  // 3. Signed ar_session cookie
  const sessCookie = parseCookie(request.headers.get('cookie'), 'ar_session');
  if (sessCookie) {
    const sess = await verifyEnvelope(sessCookie, getSessionSecret(env));
    if (sess?.tenantId && isValidTenantId(sess.tenantId)) {
      return { tenantId: sess.tenantId, clonedRequest: request };
    }
  }

  // 4. Request body inspection for pairing_code / code / refresh_token / token
  if (
    request.method === 'POST' &&
    (url.pathname === '/api/v1/ext/pair/claim' ||
      url.pathname === '/oauth/authorize' ||
      url.pathname === '/oauth/token' ||
      url.pathname === '/oauth/revoke')
  ) {
    const buf = await request.arrayBuffer();
    const text = new TextDecoder().decode(buf);
    const ct = request.headers.get('content-type') || '';
    let tenantId = null;

    const extractFromFields = (obj) => {
      for (const k of ['code', 'pairing_code', 'refresh_token', 'token']) {
        const val = obj?.[k];
        if (!val) continue;
        const tTok = parseTenantFromToken(val);
        if (tTok?.tenantId) return tTok.tenantId;
        const tPair = parseTenantFromPairingCode(val);
        if (tPair?.tenantId) return tPair.tenantId;
      }
      return null;
    };

    if (ct.includes('application/json')) {
      try {
        tenantId = extractFromFields(JSON.parse(text));
      } catch {
        // Let HubDO return 400
      }
    } else if (ct.includes('application/x-www-form-urlencoded')) {
      tenantId = extractFromFields(Object.fromEntries(new URLSearchParams(text).entries()));
    }

    const clonedRequest = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: buf,
    });
    if (tenantId) return { tenantId, clonedRequest };
    return { tenantId: env?.HUB_TENANT || 'default', clonedRequest };
  }

  return { tenantId: env?.HUB_TENANT || 'default', clonedRequest: request };
}

/** Stateless HMAC-SHA256 OAuth 2.1 Dynamic Client Registration (zero shared DB). */
async function handleStatelessDcr(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: 'invalid_client_metadata', error_description: 'Malformed JSON' },
      { status: 400, headers: MCP_CORS_HEADERS },
    );
  }
  const rawUris = body?.redirect_uris;
  if (!Array.isArray(rawUris) || !rawUris.length || rawUris.length > 10) {
    return Response.json(
      { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array (max 10)' },
      { status: 400, headers: MCP_CORS_HEADERS },
    );
  }
  const validatedUris = [];
  for (const uri of rawUris) {
    const check = validateRedirectUri(uri);
    if (!check.ok) {
      return Response.json(
        { error: 'invalid_redirect_uri', error_description: check.error },
        { status: 400, headers: MCP_CORS_HEADERS },
      );
    }
    validatedUris.push(check.url);
  }
  const clientName = String(body?.client_name || 'External MCP Client').trim().slice(0, 80);
  const authMethod = body?.token_endpoint_auth_method === 'client_secret_post' ? 'client_secret_post' : 'none';
  const clientId = await signDcrClientId(
    {
      client_name: clientName,
      redirect_uris: validatedUris,
      auth_method: authMethod,
      iat: Date.now(),
    },
    getSigningSecret(env),
  );
  return Response.json(
    {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: validatedUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
    },
    { status: 201, headers: { 'cache-control': 'no-store', ...MCP_CORS_HEADERS } },
  );
}

function sanitizeNextPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.length > 512) {
    return '';
  }
  return trimmed;
}

async function getAuthenticatedSession(request, env) {
  const sessCookie = parseCookie(request.headers.get('cookie'), 'ar_session');
  if (!sessCookie) return null;
  const sess = await verifyEnvelope(sessCookie, getSessionSecret(env));
  if (!sess?.tenantId || !isValidTenantId(sess.tenantId)) return null;
  return sess;
}

async function handleUserAuth(request, url, env) {
  const fetchFn = env?.FETCH_FN || fetch;
  const origin = url.origin;

  if (url.pathname === '/login' && request.method === 'GET') {
    const nextPath = sanitizeNextPath(url.searchParams.get('next'));
    const existing = await getAuthenticatedSession(request, env);
    if (existing) {
      return Response.redirect(`${origin}${nextPath || `/u/${existing.tenantId}`}`, 302);
    }
    const html = renderLoginPage({
      origin,
      nextPath,
      githubEnabled: Boolean(env?.GITHUB_CLIENT_ID && env?.GITHUB_CLIENT_SECRET),
      googleEnabled: Boolean(env?.GOOGLE_CLIENT_ID && env?.GOOGLE_CLIENT_SECRET),
    });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }

  if (url.pathname === '/auth/github' && request.method === 'GET') {
    if (!env?.GITHUB_CLIENT_ID || !env?.GITHUB_CLIENT_SECRET) {
      return Response.json({ ok: false, error: 'GitHub OAuth not configured' }, { status: 501 });
    }
    const state = crypto.randomUUID();
    const nextPath = sanitizeNextPath(url.searchParams.get('next'));
    const ghBase = ['https', '://github.com/login/oauth/authorize'].join('');
    const redirectUri = `${origin}/auth/callback?provider=github`;
    const target = `${ghBase}?client_id=${encodeURIComponent(env.GITHUB_CLIENT_ID)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=read:user&state=${encodeURIComponent(state)}`;
    const headers = new Headers({ location: target, 'cache-control': 'no-store' });
    if (nextPath) {
      headers.append('set-cookie', `ar_next=${encodeURIComponent(nextPath)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
    }
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === '/auth/google' && request.method === 'GET') {
    if (!env?.GOOGLE_CLIENT_ID || !env?.GOOGLE_CLIENT_SECRET) {
      return Response.json({ ok: false, error: 'Google OAuth not configured' }, { status: 501 });
    }
    const state = crypto.randomUUID();
    const nextPath = sanitizeNextPath(url.searchParams.get('next'));
    const gBase = ['https', '://accounts.google.com/o/oauth2/v2/auth'].join('');
    const redirectUri = `${origin}/auth/callback?provider=google`;
    const target = `${gBase}?client_id=${encodeURIComponent(env.GOOGLE_CLIENT_ID)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent('openid email profile')}&state=${encodeURIComponent(state)}`;
    const headers = new Headers({ location: target, 'cache-control': 'no-store' });
    if (nextPath) {
      headers.append('set-cookie', `ar_next=${encodeURIComponent(nextPath)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
    }
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === '/auth/callback' && request.method === 'GET') {
    const provider = url.searchParams.get('provider') || 'github';
    const code = url.searchParams.get('code');
    if (!code) return Response.json({ ok: false, error: 'Missing OAuth code' }, { status: 400 });

    let subject = null;
    let login = null;

    if (provider === 'github') {
      if (!env?.GITHUB_CLIENT_ID || !env?.GITHUB_CLIENT_SECRET) {
        return Response.json({ ok: false, error: 'GitHub OAuth not configured' }, { status: 501 });
      }
      const tokRes = await fetchFn(['https', '://github.com/login/oauth/access_token'].join(''), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
        }),
      });
      const tokJson = await tokRes.json();
      if (!tokJson.access_token) {
        return Response.json({ ok: false, error: 'GitHub token exchange failed' }, { status: 401 });
      }
      const userRes = await fetchFn(['https', '://api.github.com/user'].join(''), {
        headers: { authorization: `Bearer ${tokJson.access_token}`, 'user-agent': 'agent-relay-hub' },
      });
      const user = await userRes.json();
      subject = String(user.id || user.login || '');
      login = String(user.login || subject);
    } else if (provider === 'google') {
      if (!env?.GOOGLE_CLIENT_ID || !env?.GOOGLE_CLIENT_SECRET) {
        return Response.json({ ok: false, error: 'Google OAuth not configured' }, { status: 501 });
      }
      const tokRes = await fetchFn(['https', '://oauth2.googleapis.com/token'].join(''), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          code,
          grant_type: 'authorization_code',
          redirect_uri: `${origin}/auth/callback?provider=google`,
        }),
      });
      const tokJson = await tokRes.json();
      if (!tokJson.access_token) {
        return Response.json({ ok: false, error: 'Google token exchange failed' }, { status: 401 });
      }
      const userRes = await fetchFn(['https', '://openidconnect.googleapis.com/v1/userinfo'].join(''), {
        headers: { authorization: `Bearer ${tokJson.access_token}` },
      });
      const user = await userRes.json();
      subject = String(user.sub || '');
      login = String(user.email || user.name || subject);
    } else {
      return Response.json({ ok: false, error: `Unsupported provider: ${provider}` }, { status: 400 });
    }

    if (!subject) return Response.json({ ok: false, error: 'Could not determine user identity' }, { status: 401 });

    const tenantId = await deriveTenantId(provider, subject);
    const sessionToken = await signEnvelope(
      { tenantId, provider, login, exp: Date.now() + 24 * 60 * 60 * 1000 },
      getSessionSecret(env),
    );
    const daemonToken = generateTenantToken('ar_dm', tenantId);
    const rawNext = parseCookie(request.headers.get('cookie'), 'ar_next');
    const nextPath = sanitizeNextPath(rawNext ? decodeURIComponent(rawNext) : url.searchParams.get('next'));
    const accept = request.headers.get('accept') || '';
    const format = url.searchParams.get('format') || '';
    const wantsRedirect =
      format !== 'json' && (accept.includes('text/html') || format === 'html' || Boolean(nextPath));

    if (wantsRedirect) {
      const headers = new Headers({
        location: `${origin}${nextPath || `/u/${tenantId}`}`,
        'cache-control': 'no-store',
      });
      headers.append('set-cookie', buildSessionCookie(sessionToken, 86400));
      headers.append('set-cookie', 'ar_next=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
      return new Response(null, { status: 302, headers });
    }

    return Response.json(
      {
        ok: true,
        tenantId,
        provider,
        login,
        workspace_url: `/u/${tenantId}`,
        daemon_token: daemonToken,
        cli_command: `agent-relay login --hub ${url.host} --token ${daemonToken}`,
      },
      {
        status: 200,
        headers: {
          'set-cookie': buildSessionCookie(sessionToken, 86400),
          'cache-control': 'no-store',
        },
      },
    );
  }

  if (url.pathname === '/auth/logout' && (request.method === 'GET' || request.method === 'POST')) {
    const clearCookie = 'ar_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
    if ((request.headers.get('accept') || '').includes('application/json') || request.method === 'POST') {
      return Response.json(
        { ok: true, signedOut: true },
        { status: 200, headers: { 'set-cookie': clearCookie, 'cache-control': 'no-store' } },
      );
    }
    return new Response(null, {
      status: 302,
      headers: { location: `${origin}/`, 'set-cookie': clearCookie, 'cache-control': 'no-store' },
    });
  }

  if (url.pathname === '/auth/me' && request.method === 'GET') {
    const sess = await getAuthenticatedSession(request, env);
    if (!sess) return Response.json({ ok: false, error: 'Not signed in' }, { status: 401 });
    return Response.json({
      ok: true,
      tenantId: sess.tenantId,
      provider: sess.provider,
      login: sess.login,
      workspaceUrl: `/u/${sess.tenantId}`,
    });
  }

  return new Response('Not found', { status: 404 });
}

async function handleCloudWorkspacePage(request, url, env) {
  const origin = url.origin;

  if (url.pathname === '/app' || url.pathname === '/pwa') {
    const sess = await getAuthenticatedSession(request, env);
    if (!sess) return Response.redirect(`${origin}/login?next=${encodeURIComponent(url.pathname)}`, 302);
    return Response.redirect(`${origin}/u/${sess.tenantId}`, 302);
  }

  if (url.pathname === '/join') {
    const teamId = sanitizeRoomAlias(url.searchParams.get('team') || '');
    const roomAlias = sanitizeRoomAlias(url.searchParams.get('room') || '');
    const inviteToken = String(url.searchParams.get('invite') || '').trim();
    if (!teamId || !roomAlias || !inviteToken) {
      return Response.json({ ok: false, error: 'Missing team, room, or invite token' }, { status: 400 });
    }
    const sess = await getAuthenticatedSession(request, env);
    const html = renderJoinPage({ origin, teamId, roomAlias, inviteToken, session: sess });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }

  const m = url.pathname.match(/^\/u\/([^/]+)\/?$/);
  if (m) {
    const requestedTenantId = decodeURIComponent(m[1]);
    if (!isValidTenantId(requestedTenantId)) {
      return new Response('Invalid workspace ID', { status: 404 });
    }
    const sess = await getAuthenticatedSession(request, env);
    if (!sess) {
      return Response.redirect(`${origin}/login?next=${encodeURIComponent(`/u/${requestedTenantId}`)}`, 302);
    }
    if (sess.tenantId !== requestedTenantId) {
      const html = renderForbiddenPage({
        requestedTenantId,
        ownTenantId: sess.tenantId,
        login: sess.login,
      });
      return new Response(html, {
        status: 403,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    const html = renderCloudPwa({
      origin,
      tenantId: sess.tenantId,
      login: sess.login,
      provider: sess.provider,
    });
    return new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  return new Response('Not found', { status: 404 });
}

async function handleCloudApi(request, url, env) {
  const sess = await getAuthenticatedSession(request, env);
  if (!sess) {
    return Response.json({ ok: false, error: 'Authentication required' }, { status: 401 });
  }
  const sub = url.pathname.slice('/api/cloud'.length);
  const origin = url.origin;

  if (sub === '/me' && request.method === 'GET') {
    return Response.json({
      ok: true,
      tenantId: sess.tenantId,
      provider: sess.provider,
      login: sess.login,
      workspaceUrl: `/u/${sess.tenantId}`,
      mcpEndpoint: `${origin}/mcp`,
      openApiEndpoint: `${origin}/openapi.json`,
    });
  }

  if (sub === '/daemon-token' && request.method === 'POST') {
    const daemonToken = generateTenantToken('ar_dm', sess.tenantId);
    if (env?.HUB_DO) {
      try {
        const tokenHash = await sha256Hex(daemonToken);
        const stub = env.HUB_DO.get(env.HUB_DO.idFromName(`u:${sess.tenantId}`));
        await stub.fetch(
          new Request(`${origin}/cloud/daemon-tokens/register`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-tenant-id': sess.tenantId,
              'x-cloud-user': sess.login || sess.tenantId,
              'x-cloud-auth': 'session',
            },
            body: JSON.stringify({ token_hash: tokenHash }),
          }),
        );
      } catch {
        // Non-fatal: first-connect TOFU still works
      }
    }
    return Response.json(
      {
        ok: true,
        tenantId: sess.tenantId,
        daemon_token: daemonToken,
        cli_login: `agent-relay login --hub ${url.host} --token ${daemonToken}`,
        cli_daemon: `agent-relay dashboard --control --hub ${url.host}`,
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  }

  if (!env?.HUB_DO) {
    return Response.json({ ok: false, error: 'HUB_DO binding missing' }, { status: 503 });
  }

  const callUserHub = async (hubPath, method = 'GET', bodyObj = null) => {
    const stub = env.HUB_DO.get(env.HUB_DO.idFromName(`u:${sess.tenantId}`));
    const headers = new Headers({
      'x-tenant-id': sess.tenantId,
      'x-cloud-user': sess.login || sess.tenantId,
      'x-cloud-auth': 'session',
    });
    const init = { method, headers };
    if (bodyObj !== null) {
      headers.set('content-type', 'application/json');
      init.body = JSON.stringify(bodyObj);
    }
    return stub.fetch(new Request(`${origin}${hubPath}`, init));
  };

  // POST /api/cloud/teams/rooms — create & initialize a Mode 2 shared Team Room (owner) and bind ONLY it to HubDO
  if (sub === '/teams/rooms' && request.method === 'POST') {
    if (!env?.ROOM_DO) return Response.json({ ok: false, error: 'ROOM_DO binding missing' }, { status: 503 });
    const body = await request.json().catch(() => ({}));
    const teamId = sanitizeRoomAlias(body.team_id);
    const roomAlias = sanitizeRoomAlias(body.room_alias);
    if (!teamId || !roomAlias) {
      return Response.json({ ok: false, error: 'Valid team_id and room_alias are required' }, { status: 400 });
    }
    const teamRoomKey = `t:${teamId}:${roomAlias}`;
    try {
      const roomStub = env.ROOM_DO.get(env.ROOM_DO.idFromName(teamRoomKey));
      const initRes = await roomStub.fetch(
        new Request(`${origin}/members/init`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tenant-id': sess.tenantId,
            'x-team-key': teamRoomKey,
          },
          body: JSON.stringify({ display_name: sess.login || sess.tenantId }),
        }),
      );
      const initJson = await initRes.json();
      if (!initRes.ok || !initJson.ok) {
        return Response.json(initJson, { status: initRes.status });
      }
      await callUserHub('/cloud/teams/bind', 'POST', {
        team_id: teamId,
        room_alias: roomAlias,
        display_name: body.display_name || `${teamId}/${roomAlias}`,
        role: 'owner',
      });
      return Response.json({
        ok: true,
        team_id: teamId,
        room_alias: roomAlias,
        team_room_key: teamRoomKey,
        member: initJson.member,
      });
    } catch (err) {
      return Response.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
    }
  }

  // Team room-scoped operations: /api/cloud/teams/:teamId/rooms/:roomAlias/(invite|join|members)
  const teamMatch = sub.match(/^\/teams\/([^/]+)\/rooms\/([^/]+)\/(invite|join|members)$/);
  if (teamMatch) {
    if (!env?.ROOM_DO) return Response.json({ ok: false, error: 'ROOM_DO binding missing' }, { status: 503 });
    const teamId = sanitizeRoomAlias(decodeURIComponent(teamMatch[1]));
    const roomAlias = sanitizeRoomAlias(decodeURIComponent(teamMatch[2]));
    const action = teamMatch[3];
    if (!teamId || !roomAlias) {
      return Response.json({ ok: false, error: 'Invalid teamId or roomAlias' }, { status: 400 });
    }
    const teamRoomKey = `t:${teamId}:${roomAlias}`;
    const roomStub = env.ROOM_DO.get(env.ROOM_DO.idFromName(teamRoomKey));

    try {
      if (action === 'invite' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const res = await roomStub.fetch(
          new Request(`${origin}/members/invite`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-tenant-id': sess.tenantId, 'x-team-key': teamRoomKey },
            body: JSON.stringify({ role: body.role || 'collaborator' }),
          }),
        );
        const data = await res.json();
        if (!res.ok || !data.ok) return Response.json(data, { status: res.status });
        const inviteUrl = `${origin}/join?team=${encodeURIComponent(teamId)}&room=${encodeURIComponent(roomAlias)}&invite=${encodeURIComponent(data.invite_token)}`;
        return Response.json({ ...data, team_id: teamId, room_alias: roomAlias, invite_url: inviteUrl });
      }

      if (action === 'join' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const res = await roomStub.fetch(
          new Request(`${origin}/members/join`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-tenant-id': sess.tenantId, 'x-team-key': teamRoomKey },
            body: JSON.stringify({ invite_token: body.invite_token, display_name: body.display_name || sess.login }),
          }),
        );
        const data = await res.json();
        if (!res.ok || !data.ok) return Response.json(data, { status: res.status });
        await callUserHub('/cloud/teams/bind', 'POST', {
          team_id: teamId,
          room_alias: roomAlias,
          display_name: `${teamId}/${roomAlias}`,
          role: data.role,
        });
        return Response.json({ ...data, team_id: teamId, room_alias: roomAlias });
      }

      if (action === 'members' && request.method === 'GET') {
        const res = await roomStub.fetch(
          new Request(`${origin}/members`, {
            method: 'GET',
            headers: { 'x-tenant-id': sess.tenantId, 'x-team-key': teamRoomKey },
          }),
        );
        return new Response(res.body, { status: res.status, headers: res.headers });
      }
    } catch (err) {
      return Response.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
    }
  }

  // All remaining /api/cloud/* routes forward directly to the user's isolated HubDO at /cloud/*
  try {
    const stub = env.HUB_DO.get(env.HUB_DO.idFromName(`u:${sess.tenantId}`));
    const headers = new Headers(request.headers);
    headers.set('x-tenant-id', sess.tenantId);
    headers.set('x-cloud-user', sess.login || sess.tenantId);
    headers.set('x-cloud-auth', 'session');
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const forwarded = new Request(`${origin}/cloud${sub}${url.search}`, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
    });
    return await stub.fetch(forwarded);
  } catch (err) {
    return Response.json({ ok: false, error: String(err?.message || err) }, { status: 500 });
  }
}

async function handleTeamRoomRoute(request, url, env) {
  if (!env?.ROOM_DO) {
    return Response.json(
      { ok: false, error: { code: 'ROOM_DO_MISSING', message: 'ROOM_DO Durable Object binding missing' } },
      { status: 503 },
    );
  }
  const m = url.pathname.match(/^\/teams\/([^/]+)\/rooms\/([^/]+)(\/.*)?$/);
  if (!m) {
    return Response.json({ ok: false, error: 'Invalid team room route' }, { status: 404 });
  }
  const teamId = sanitizeRoomAlias(decodeURIComponent(m[1]));
  const roomAlias = sanitizeRoomAlias(decodeURIComponent(m[2]));
  if (!teamId || !roomAlias) {
    return Response.json({ ok: false, error: 'Invalid teamId or roomAlias' }, { status: 400 });
  }

  // Authenticate caller via tenant-prefixed Bearer token or ar_session cookie
  let tenantId = null;
  const auth = request.headers.get('authorization') || '';
  if (auth.startsWith('Bearer ')) {
    const parsed = parseTenantFromToken(auth.slice(7).trim());
    if (parsed?.tenantId) tenantId = parsed.tenantId;
  }
  if (!tenantId) {
    const sessCookie = parseCookie(request.headers.get('cookie'), 'ar_session');
    if (sessCookie) {
      const sess = await verifyEnvelope(sessCookie, getSessionSecret(env));
      if (sess?.tenantId) tenantId = sess.tenantId;
    }
  }
  if (!tenantId) {
    return Response.json({ ok: false, error: 'Authentication required (tenant Bearer token or ar_session)' }, { status: 401 });
  }

  const teamRoomKey = `t:${teamId}:${roomAlias}`;
  const subPath = m[3] || '/health';
  const headers = new Headers(request.headers);
  headers.set('x-tenant-id', tenantId);
  headers.set('x-team-key', teamRoomKey);

  try {
    const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(teamRoomKey));
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const forwarded = new Request(`${url.origin}${subPath}${url.search}`, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
    });
    return await stub.fetch(forwarded);
  } catch (err) {
    return Response.json(
      { ok: false, error: { code: 'ROOM_DO_ERROR', message: String(err?.message || err) } },
      { status: 500, headers: MCP_CORS_HEADERS },
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // User account OAuth login & logout endpoints
    if (url.pathname === '/login' || url.pathname.startsWith('/auth/')) {
      return handleUserAuth(request, url, env);
    }

    // Dedicated per-user Cloud Command Center PWA (/u/:tenantId, /app, /pwa, /join)
    if (
      url.pathname.startsWith('/u/') ||
      url.pathname === '/app' ||
      url.pathname === '/pwa' ||
      url.pathname === '/join'
    ) {
      return handleCloudWorkspacePage(request, url, env);
    }

    // Authenticated Cloud Workspace API (/api/cloud/*)
    if (url.pathname.startsWith('/api/cloud/')) {
      return handleCloudApi(request, url, env);
    }

    // Mode 2: Team Shared Room endpoints (/teams/:teamId/rooms/:roomAlias/*)
    if (url.pathname.startsWith('/teams/')) {
      return handleTeamRoomRoute(request, url, env);
    }

    // Stateless OAuth discovery & DCR directly at edge (zero DO hop / zero shared DB)
    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return Response.json(buildProtectedResourceMetadata(url.origin, '/mcp'), {
        headers: { 'cache-control': 'public, max-age=300', ...MCP_CORS_HEADERS },
      });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return Response.json(buildAuthorizationServerMetadata(url.origin), {
        headers: { 'cache-control': 'public, max-age=300', ...MCP_CORS_HEADERS },
      });
    }
    if (url.pathname === '/openapi.json' && (request.method === 'GET' || request.method === 'OPTIONS')) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
      return Response.json(buildOpenApiSpec(url.origin), {
        headers: { 'cache-control': 'public, max-age=300', ...MCP_CORS_HEADERS },
      });
    }
    if (url.pathname === '/oauth/register' && (request.method === 'POST' || request.method === 'OPTIONS')) {
      return handleStatelessDcr(request, env);
    }

    // Mode 1: Per-User isolated HubDO O(1) routing
    if (isHubRoute(url.pathname)) {
      if (!env?.HUB_DO) {
        return Response.json(
          { ok: false, error: { code: 'HUB_NOT_CONFIGURED', message: 'HUB_DO Durable Object binding missing' } },
          { status: 503 },
        );
      }
      try {
        const { tenantId, clonedRequest } = await resolveTenantForRequest(request, url, env);
        const hubName = isValidTenantId(tenantId) ? `u:${tenantId}` : tenantId;
        const headers = new Headers(clonedRequest.headers);
        headers.set('x-tenant-id', tenantId);
        const hasBody = clonedRequest.method !== 'GET' && clonedRequest.method !== 'HEAD';
        const forwarded = hasBody
          ? new Request(clonedRequest.url, {
              method: clonedRequest.method,
              headers,
              body: clonedRequest.body,
              duplex: 'half',
            })
          : new Request(clonedRequest, { headers });
        const stub = env.HUB_DO.get(env.HUB_DO.idFromName(hubName));
        return await stub.fetch(forwarded);
      } catch (err) {
        return Response.json(
          { ok: false, error: { code: 'HUB_DO_ERROR', message: String(err?.message || err) } },
          { status: 500, headers: MCP_CORS_HEADERS },
        );
      }
    }

    if (url.pathname === '/api/waitlist') return waitlist(request, env);
    if (url.pathname === '/api/skills' || url.pathname === '/api/skills/') {
      return skillsCatalog(request, env);
    }
    if (url.pathname.startsWith('/api/skills/')) {
      return skillDownload(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};

export async function skillsCatalog(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET, HEAD, OPTIONS', ...CORS_HEADERS } });
  }
  const url = new URL(request.url);
  const manifestRes = await env.ASSETS.fetch(new Request(new URL('/skills/index.json', url.origin)));
  if (!manifestRes.ok) {
    return Response.json({ ok: false, error: 'Skills catalog not found' }, { status: 404, headers: CORS_HEADERS });
  }
  const manifest = await manifestRes.json();
  const origin = url.origin;
  const enriched = {
    ...manifest,
    origin,
    apiEndpoint: `${origin}/api/skills`,
    skills: (manifest.skills || []).map((s) => ({
      ...s,
      rawUrl: `${origin}/${s.path}`,
      downloadUrl: `${origin}/api/skills/${encodeURIComponent(s.id)}?download=1`,
    })),
  };
  return Response.json(enriched, {
    status: 200,
    headers: { 'cache-control': 'public, max-age=300', ...CORS_HEADERS },
  });
}

export async function skillDownload(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, OPTIONS', ...CORS_HEADERS } });
  }
  const url = new URL(request.url);
  const rawId = decodeURIComponent(url.pathname.slice('/api/skills/'.length)).replace(/\/+$/, '').replace(/\.md$/i, '');
  if (!SKILL_IDS.has(rawId)) {
    return Response.json(
      { ok: false, error: `Unknown skill '${rawId}'`, available: [...SKILL_IDS] },
      { status: 404, headers: CORS_HEADERS },
    );
  }
  const assetRes = await env.ASSETS.fetch(new Request(new URL(`/skills/${rawId}/SKILL.md`, url.origin)));
  if (!assetRes.ok) {
    return Response.json({ ok: false, error: 'Skill file missing' }, { status: 404, headers: CORS_HEADERS });
  }
  const body = await assetRes.text();
  const forceDownload = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';
  const headers = {
    'content-type': 'text/markdown; charset=utf-8',
    'cache-control': 'public, max-age=300',
    ...CORS_HEADERS,
  };
  if (forceDownload) {
    headers['content-disposition'] = `attachment; filename="${rawId}-SKILL.md"`;
  }
  return new Response(body, { status: 200, headers });
}

export async function waitlist(request, env, now = new Date()) {
  if (request.method !== 'POST') {
    return page(405, 'Use the form', 'This address takes the waitlist form. Open the home page to sign up.', { Allow: 'POST' });
  }
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) {
    return page(413, 'That was too long', 'Shorten what you wrote and try again.');
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return page(400, 'That did not arrive', 'The form could not be read. Go back and try again.');
  }

  if (String(form.get('website') ?? '').trim()) return page(200, 'You are on the list', thanks);

  const email = String(form.get('email') ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) {
    return page(400, 'Check your email', 'That email address does not look complete. Go back and try again.');
  }
  const teamSize = String(form.get('team_size') ?? '');
  const agents = [...new Set(form.getAll('agents').map(String))].filter((agent) => AGENTS.has(agent));
  const entry = {
    email,
    team_size: TEAM_SIZES.has(teamSize) ? teamSize : null,
    agents,
    need: String(form.get('need') ?? '').trim().slice(0, 1000),
    joined: now.toISOString(),
  };

  const key = `signup:${email}`;
  const previous = await env.WAITLIST.get(key, 'json');
  if (previous?.joined) entry.joined = previous.joined;
  if (previous) entry.updated = now.toISOString();
  await env.WAITLIST.put(key, JSON.stringify(entry));
  return page(200, 'You are on the list', thanks);
}

const thanks = 'Thank you. We will write only about the Team plan. To be removed at any time, open an issue on GitHub; no need to post your email there.';
const REMOVE_ISSUE = ['https', '://github.com/Wearer-Lab/agent-relay/issues/new?title=Remove%20me%20from%20the%20Team%20waitlist'].join('');

const escape = (text) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(status, title, body, headers = {}) {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(title)} · Agent Relay</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<main id="main" class="wrap" style="min-height:100vh;display:grid;place-content:center;text-align:center;gap:18px">
<h1 style="font-size:clamp(28px,5vw,48px);letter-spacing:-.04em">${escape(title)}</h1>
<p style="color:var(--muted);max-width:52ch;margin:0 auto">${escape(body)}</p>
<p><a class="cta" href="/">Back to Agent Relay</a></p>
<p style="font-size:13.5px"><a href="${REMOVE_ISSUE}" style="color:var(--muted)">Ask to be removed from the waitlist</a></p>
</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}
