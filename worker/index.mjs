// The site's only server code: the Team plan waitlist at POST /api/waitlist.
// Every other request is a static file from site/, served by Workers assets
// before this script runs (wrangler.jsonc routes only /api/* here).
//
// The form posts as a plain HTML form, so it works without JavaScript and from
// the GitHub Pages mirror. Each sign-up is one KV entry keyed by the lowercased
// email, so signing up twice updates the entry instead of adding a second one.
//
// Read the list with:
//   npx wrangler kv key list --binding WAITLIST --remote
//   npx wrangler kv key get --binding WAITLIST --remote "signup:you@company.com"

import { HubDO } from './hub-do.mjs';

export { HubDO };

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (isHubRoute(url.pathname)) {
      if (!env?.HUB_DO) {
        return Response.json(
          { ok: false, error: { code: 'HUB_NOT_CONFIGURED', message: 'HUB_DO Durable Object binding missing' } },
          { status: 503 },
        );
      }
      const hubName = env.HUB_TENANT || 'default';
      const stub = env.HUB_DO.get(env.HUB_DO.idFromName(hubName));
      return stub.fetch(request);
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
    return page(405, 'Use the form', 'This address takes the waitlist form. Open the home page to sign up.', {Allow: 'POST'});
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

  // A filled honeypot is a bot. Answer as if it worked so it learns nothing.
  if (String(form.get('website') ?? '').trim()) return page(200, 'You are on the list', thanks);

  const email = String(form.get('email') ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) {
    return page(400, 'Check your email', 'That email address does not look complete. Go back and try again.');
  }
  const teamSize = String(form.get('team_size') ?? '');
  const agents = [...new Set(form.getAll('agents').map(String))].filter(agent => AGENTS.has(agent));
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
const REMOVE_ISSUE = 'https://github.com/Wearer-Lab/agent-relay/issues/new?title=Remove%20me%20from%20the%20Team%20waitlist';

const escape = text => text.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

// A small page in the site's own style. Root-relative paths are fine here: this
// response only ever comes from the canonical origin, never the Pages mirror.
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
    headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers},
  });
}
