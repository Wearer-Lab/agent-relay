// Cloudflare Workers Team Cloud entrypoint (Phase 10).
// Routes /rooms/:repoId/* to the per-repository RoomDO (SQLite + WebSocket Hibernation),
// /sandboxes/* to the pluggable SandboxProvider (experimental Lifo/Unkernel/Cloudflare, opt-in Blaxel/Fly) with RBAC + webhooks,
// /auth/github + /auth/callback for GitHub/Org OAuth SSO -> HS256 JWT minting,
// /pwa/* for Team PWA Workers Assets serving, and /webhooks/github for zero-GraphQL PR caching.
import { RoomDO } from './room-do.mjs';
import { createSandboxProvider } from './sandbox-provider.mjs';

export { RoomDO };

const VALID_ROLES = new Set(['owner', 'collaborator', 'observer']);

const TEAM_PWA_FALLBACK_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Relay Team Cloud PWA</title>
<style>
  *{box-sizing:border-box}
  body{font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;background:#000000;color:#ffffff;margin:0;padding:24px;-webkit-font-smoothing:antialiased}
  .wrap{max-width:680px;margin:0 auto}
  .eyebrow{display:flex;align-items:center;gap:8px;font:500 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:#a8a8b0;margin-bottom:10px}
  .eyebrow::before{content:"";width:12px;height:1px;background:#38bdf8}
  h1{margin:0 0 18px;font-size:28px;font-weight:500;letter-spacing:-.02em}
  .panel{background:#0b0b0c;border:1px solid rgba(255,255,255,.10);border-radius:12px;padding:18px}
  .panel h2{margin:0 0 10px;display:flex;align-items:center;gap:8px;font:500 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.10em;text-transform:uppercase;color:#a8a8b0}
  .panel h2::before{content:"";width:6px;height:6px;background:#38bdf8}
  p{margin:0 0 14px;font-size:13.5px;line-height:1.6;color:#d4d4d8}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:2px 6px;border-radius:6px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.10);color:#ffffff}
  a.btn{display:inline-flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;background:#ffffff;color:#000000;text-decoration:none;font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.06em;text-transform:uppercase}
</style></head>
<body><main class="wrap">
  <div class="eyebrow">Command Center · Cloudflare Workers</div>
  <h1>Agent Relay Team Cloud</h1>
  <section class="panel">
    <h2>GitHub Org SSO</h2>
    <p>Authenticate via <code>/auth/github</code> to supervise shared Team Rooms, approve pairings, and control cloud sandboxes.</p>
    <a class="btn" href="/auth/github">Sign in with GitHub</a>
  </section>
</main></body></html>`;

function base64UrlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** Signs an HS256 Org/GitHub SSO JWT using WebCrypto (zero external deps). */
export async function signTeamJwt(payload, secret) {
  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${headerB64}.${payloadB64}`)));
  return `${headerB64}.${payloadB64}.${base64UrlEncode(sig)}`;
}

/** Verifies HS256 Org/GitHub SSO JWT using WebCrypto (zero external deps). */
export async function verifyTeamJwt(token, secret) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    base64UrlDecode(sigB64),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  );
  if (!valid) return null;
  const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64)));
  if (payload.exp && Date.now() / 1000 > payload.exp) return null;
  return payload;
}

export async function authorizeRequest(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return { ok: false, status: 401, error: 'Missing bearer token' };

  // Support either Org/GitHub SSO JWT (TEAM_JWT_SECRET) or static TEAM_MASTER_TOKEN
  if (env?.TEAM_JWT_SECRET && token.split('.').length === 3) {
    const claims = await verifyTeamJwt(token, env.TEAM_JWT_SECRET);
    if (!claims) return { ok: false, status: 403, error: 'Invalid or expired team JWT' };
    const role = claims.role || 'collaborator';
    if (!VALID_ROLES.has(role)) return { ok: false, status: 403, error: 'Invalid JWT role' };
    return { ok: true, role, token, subject: claims.sub || 'sso-user' };
  }

  const expected = env?.TEAM_MASTER_TOKEN;
  if (expected && token !== expected) {
    return { ok: false, status: 403, error: 'Invalid team token' };
  }
  const role = request.headers.get('x-relay-role') || 'collaborator';
  if (!VALID_ROLES.has(role)) return { ok: false, status: 403, error: 'Invalid role' };
  return { ok: true, role, token };
}

export async function dispatchSlackWebhook(webhookUrl, payload, fetchFn = fetch) {
  if (!webhookUrl) return { sent: false };
  const res = await fetchFn(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: `[Agent Relay] ${payload.title || payload.type}: ${payload.body || ''}`,
    }),
  });
  return { sent: res.ok, status: res.status };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const fetchFn = env?.FETCH_FN || fetch;

    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'agent-relay-team-cloud' });
    }

    // Phase 10: GitHub / Org OAuth SSO login flow
    if (url.pathname === '/auth/github' && request.method === 'GET') {
      if (!env?.GITHUB_CLIENT_ID) {
        return Response.json({ ok: false, error: 'GITHUB_CLIENT_ID not configured' }, { status: 501 });
      }
      const state = crypto.randomUUID();
      const scope = env?.GITHUB_ALLOWED_ORG ? 'read:user read:org' : 'read:user';
      const authorizeBase = ['https', '://github.com/login/oauth/authorize'].join('');
      const redirect = `${authorizeBase}?client_id=${encodeURIComponent(env.GITHUB_CLIENT_ID)}&scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(state)}`;
      return Response.redirect(redirect, 302);
    }

    if (url.pathname === '/auth/callback' && request.method === 'GET') {
      const code = url.searchParams.get('code');
      if (!code || !env?.GITHUB_CLIENT_ID || !env?.GITHUB_CLIENT_SECRET || !env?.TEAM_JWT_SECRET) {
        return Response.json({ ok: false, error: 'Missing OAuth code or worker OAuth/JWT configuration' }, { status: 400 });
      }
      const tokenUrl = ['https', '://github.com/login/oauth/access_token'].join('');
      const tokRes = await fetchFn(tokenUrl, {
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
        return Response.json({ ok: false, error: 'GitHub OAuth token exchange failed' }, { status: 401 });
      }
      const userUrl = ['https', '://api.github.com/user'].join('');
      const userRes = await fetchFn(userUrl, {
        headers: { authorization: `Bearer ${tokJson.access_token}`, 'user-agent': 'agent-relay-team-cloud' },
      });
      const user = await userRes.json();

      if (env.GITHUB_ALLOWED_ORG) {
        const orgsUrl = ['https', '://api.github.com/user/orgs'].join('');
        const orgsRes = await fetchFn(orgsUrl, {
          headers: { authorization: `Bearer ${tokJson.access_token}`, 'user-agent': 'agent-relay-team-cloud' },
        });
        const orgs = await orgsRes.json();
        const inOrg = Array.isArray(orgs) && orgs.some((o) => o.login === env.GITHUB_ALLOWED_ORG);
        if (!inOrg) {
          return Response.json({ ok: false, error: `User not in required org ${env.GITHUB_ALLOWED_ORG}` }, { status: 403 });
        }
      }

      const owners = String(env.TEAM_OWNERS || '').split(',').map((s) => s.trim()).filter(Boolean);
      const role = owners.includes(user.login) ? 'owner' : 'collaborator';
      const jwt = await signTeamJwt(
        {
          sub: user.login || String(user.id || 'github-user'),
          role,
          org: env.GITHUB_ALLOWED_ORG || null,
          exp: Math.floor(Date.now() / 1000) + 86400,
        },
        env.TEAM_JWT_SECRET,
      );
      return Response.json({ ok: true, token: jwt, user: user.login, role });
    }

    // Phase 10: Team PWA served from Workers Assets (or embedded fallback)
    if (url.pathname === '/pwa' || url.pathname.startsWith('/pwa/')) {
      if (env?.ASSETS && typeof env.ASSETS.fetch === 'function') {
        return env.ASSETS.fetch(request);
      }
      return new Response(TEAM_PWA_FALLBACK_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
      });
    }

    if (url.pathname === '/webhooks/github' && request.method === 'POST') {
      const payload = await request.json();
      const repoId = payload.repository?.full_name || 'default';
      const pr = payload.pull_request;
      if (pr && env?.ROOM_DO) {
        const stub = env.ROOM_DO.get(env.ROOM_DO.idFromName(repoId));
        await stub.fetch(new Request(new URL('/rpc', request.url), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'pr_cache_set',
            params: {
              prNumber: pr.number,
              branch: pr.head?.ref || 'main',
              title: pr.title || '',
              state: pr.state || 'open',
              url: pr.html_url || null,
            },
          }),
        }));
        await stub.fetch(new Request(new URL('/rpc', request.url), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'send',
            params: {
              from: 'github-webhook',
              to: '*',
              body: `PR #${pr.number} (${pr.state}): ${pr.title}`,
              summary: `pr:${pr.number}:${pr.state}`,
            },
          }),
        }));
      }
      return Response.json({ ok: true, cached: Boolean(pr) });
    }

    const roomMatch = url.pathname.match(/^\/rooms\/([^/]+)(\/.*)?$/);
    if (roomMatch) {
      const auth = await authorizeRequest(request, env);
      if (!auth.ok) return Response.json({ ok: false, error: auth.error }, { status: auth.status });
      const repoId = decodeURIComponent(roomMatch[1]);
      const id = env.ROOM_DO.idFromName(repoId);
      const stub = env.ROOM_DO.get(id);
      return stub.fetch(request);
    }

    if (url.pathname.startsWith('/sandboxes/') && request.method === 'POST') {
      const auth = await authorizeRequest(request, env);
      if (!auth.ok) return Response.json({ ok: false, error: auth.error }, { status: auth.status });
      if (auth.role === 'observer') {
        return Response.json({ ok: false, error: 'Observers cannot manage cloud sandboxes' }, { status: 403 });
      }
      const action = url.pathname.slice('/sandboxes/'.length);
      const body = await request.json();
      if (!['spawn', 'exec', 'snapshot', 'resume', 'kill', 'attachWs'].includes(action)) {
        return Response.json({ ok: false, error: `Unknown sandbox action: ${action}` }, { status: 400 });
      }
      const provider = createSandboxProvider(body.tier || 'cloudflare', env, env.getSandbox);
      try {
        const result = await provider[action](body);
        return Response.json({ ok: true, result });
      } catch (error) {
        const message = String(error?.message || error);
        const unavailable = /experimental|not configured|not bundled|is required/i.test(message);
        return Response.json(
          { ok: false, error: { code: unavailable ? 'SANDBOX_RUNTIME_UNAVAILABLE' : 'SANDBOX_PROVIDER_ERROR', message } },
          { status: unavailable ? 501 : 502 },
        );
      }
    }

    return new Response('Not found', { status: 404 });
  },
};
