// Cloudflare Outbound Worker for Sandboxes (Phase 10).
// Injects GitHub and BYO LLM API credentials at the egress edge so untrusted
// code inside a cloud sandbox container never holds raw API keys.

const ALLOWED_PROVIDERS = new Map([
  ['api.anthropic.com', { header: 'x-api-key', secretKey: 'ANTHROPIC_API_KEY' }],
  ['api.openai.com', { header: 'authorization', secretKey: 'OPENAI_API_KEY', prefix: 'Bearer ' }],
  ['generativelanguage.googleapis.com', { header: 'x-goog-api-key', secretKey: 'GEMINI_API_KEY' }],
  ['api.github.com', { header: 'authorization', secretKey: 'GITHUB_TOKEN', prefix: 'Bearer ' }],
]);

export function injectEgressAuth(request, env) {
  const url = new URL(request.url);
  const rule = ALLOWED_PROVIDERS.get(url.hostname);
  if (!rule) return request;
  const secret = env?.[rule.secretKey];
  if (!secret) return request;

  const headers = new Headers(request.headers);
  headers.set(rule.header, `${rule.prefix || ''}${secret}`);
  return new Request(request, { headers });
}

export default {
  async fetch(request, env) {
    const authed = injectEgressAuth(request, env);
    return fetch(authed);
  },
};
