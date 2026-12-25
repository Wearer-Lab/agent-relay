// Unified OAuth 2.1 + PKCE (S256) + CIMD/DCR + 6-Char Crockford Base32 Pairing helpers
// for Agent Relay's Cloudflare Edge External Agent Bridge (HubDO).
// Zero external dependencies — pure WebCrypto for Cloudflare Workers & Node 20+.

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000; // 60 minutes
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_PAIRING_ATTEMPTS = 5;
export const MAX_REQUEST_BODY_BYTES = 64 * 1024; // 64 KB

export function randomBytes(len = 32) {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return buf;
}

export function base64UrlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function hexEncode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return hexEncode(new Uint8Array(digest));
}

export async function pkceS256Challenge(verifier) {
  const data = new TextEncoder().encode(String(verifier || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(new Uint8Array(digest));
}

export function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

export function generateToken(prefix) {
  return `${prefix}_${base64UrlEncode(randomBytes(32))}`;
}

export function generatePairingCode() {
  const bytes = randomBytes(6);
  let raw = '';
  for (let i = 0; i < 6; i++) {
    raw += CROCKFORD[bytes[i] % CROCKFORD.length];
  }
  return `${raw.slice(0, 3)}-${raw.slice(3, 6)}`;
}

export function normalizePairingCode(input) {
  const cleaned = String(input || '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (cleaned.length !== 6) return null;
  for (const ch of cleaned) {
    if (!CROCKFORD.includes(ch)) return null;
  }
  return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}`;
}

export function sanitizeRoomAlias(raw) {
  const slug = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!slug || !ALIAS_RE.test(slug)) return null;
  return slug;
}

export function isValidRoomAlias(alias) {
  return typeof alias === 'string' && ALIAS_RE.test(alias);
}

/**
 * Strict SSRF-proof redirect URI validator for OAuth 2.1 DCR / CIMD.
 * Allows:
 *  - https:// public hostnames (rejects IP literals, localhost over https unless explicit, private/metadata ranges)
 *  - http://localhost:<port>/... or http://127.0.0.1:<port>/... (RFC 8252 loopback for CLIs like Claude Code)
 * Rejects:
 *  - javascript:, data:, file:, ftp:, non-loopback http:, IPv4/IPv6 literals on https, private/link-local/metadata IPs
 */
export function validateRedirectUri(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) {
    return { ok: false, error: 'redirect_uri must be a valid URL string' };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: 'Malformed redirect_uri' };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, error: 'redirect_uri must not contain credentials or fragment' };
  }

  const host = parsed.hostname.toLowerCase();

  // RFC 8252 loopback exception for local CLI clients (e.g. Claude Code)
  if (parsed.protocol === 'http:') {
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
      return { ok: true, url: parsed.toString() };
    }
    return { ok: false, error: 'HTTP redirect_uri is only permitted for loopback (localhost / 127.0.0.1)' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'redirect_uri must use https (or loopback http)' };
  }

  // Reject bare IPv4 / IPv6 literals and private/internal hostnames
  if (isIpLiteral(host)) {
    return { ok: false, error: 'IP literal redirect_uri is not allowed over HTTPS' };
  }
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    !host.includes('.')
  ) {
    return { ok: false, error: 'Private or non-public hostname is not allowed in redirect_uri' };
  }

  return { ok: true, url: parsed.toString() };
}

function isIpLiteral(host) {
  if (host.startsWith('[') && host.endsWith(']')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) return true;
  return false;
}

export function buildProtectedResourceMetadata(origin, resourcePath = '/mcp') {
  return {
    resource: `${origin}${resourcePath}`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['rooms:read', 'rooms:collaborate'],
    resource_name: 'Agent Relay External Gateway',
  };
}

export function buildAuthorizationServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['rooms:read', 'rooms:collaborate'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    resource_indicators_supported: true,
  };
}

export function buildWwwAuthenticate(origin, opts = {}) {
  const parts = [`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`];
  if (opts.error) parts.push(`error="${opts.error}"`);
  if (opts.description) parts.push(`error_description="${String(opts.description).replace(/"/g, "'")}"`);
  if (opts.scope) parts.push(`scope="${opts.scope}"`);
  return `Bearer ${parts.join(', ')}`;
}

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export function renderConsentPage({
  origin,
  clientName,
  clientId,
  redirectUri,
  state,
  scope,
  codeChallenge,
  codeChallengeMethod,
  resource,
  availableRooms,
  errorMessage,
}) {
  const roomsHtml = availableRooms.length
    ? availableRooms
        .map(
          (r) => `
      <label class="room-row">
        <input type="checkbox" name="rooms" value="${escapeHtml(r.room_alias)}" checked>
        <span class="room-alias">${escapeHtml(r.room_alias)}</span>
        <span class="room-meta">${escapeHtml(r.machine_id)} · ${r.online ? 'online' : 'offline'}</span>
      </label>`,
        )
        .join('')
    : '<p class="muted">Enter your 6-character pairing code from <code>agent-relay pair</code> to unlock room scopes.</p>';

  const errHtml = errorMessage
    ? `<div class="alert">${escapeHtml(errorMessage)}</div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Authorize External Agent · Agent Relay</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#000000;color:#ffffff;font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}
  .card{width:100%;max-width:480px;background:#0b0b0c;border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:24px}
  .eyebrow{display:flex;align-items:center;gap:8px;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:#a8a8b0;margin-bottom:10px}
  .eyebrow::before{content:"";width:12px;height:1px;background:#38bdf8}
  h1{margin:0 0 8px;font-size:22px;font-weight:500;letter-spacing:-.02em}
  p{margin:0 0 16px;font-size:13.5px;line-height:1.55;color:#d4d4d8}
  .muted{color:#8e8e98;font-size:12.5px}
  .alert{margin-bottom:16px;padding:10px 12px;border-radius:8px;background:rgba(248,113,113,.12);border:1px solid rgba(248,113,113,.35);color:#fecaca;font-size:13px}
  label.field{display:block;margin-bottom:14px}
  .label-txt{display:block;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;color:#a8a8b0;margin-bottom:6px}
  input[type=text],select{width:100%;padding:10px 12px;border-radius:8px;background:#050506;border:1px solid rgba(255,255,255,.16);color:#ffffff;font:600 15px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.1em}
  .rooms{display:flex;flex-direction:column;gap:8px;margin-bottom:16px}
  .room-row{display:flex;align-items:center;gap:10px;padding:9px 11px;border-radius:8px;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.09);cursor:pointer}
  .room-alias{font:600 13px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#ffffff}
  .room-meta{margin-left:auto;font:500 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#8e8e98}
  .actions{display:flex;gap:10px;margin-top:18px}
  button{flex:1;padding:10px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.16);cursor:pointer;font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.06em;text-transform:uppercase}
  button.primary{background:#ffffff;color:#000000;border-color:#ffffff}
  button.secondary{background:transparent;color:#d4d4d8}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:2px 5px;border-radius:5px;background:rgba(255,255,255,.06)}
</style>
</head>
<body>
<main class="card">
  <div class="eyebrow">External Agent Access · ${escapeHtml(new URL(origin).host)}</div>
  <h1>Approve ${escapeHtml(clientName || 'External Agent')}</h1>
  <p>Enter the 6-character pairing code from <code>agent-relay pair</code> to grant scoped room access. External messages are always tagged untrusted and never expose local file paths.</p>
  ${errHtml}
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
    <input type="hidden" name="state" value="${escapeHtml(state || '')}">
    <input type="hidden" name="scope" value="${escapeHtml(scope || 'rooms:collaborate')}">
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod || 'S256')}">
    <input type="hidden" name="resource" value="${escapeHtml(resource || `${origin}/mcp`)}">
    <label class="field">
      <span class="label-txt">Pairing Code (from local daemon)</span>
      <input type="text" name="pairing_code" placeholder="K7M-9PX" autocomplete="off" required>
    </label>
    <label class="field">
      <span class="label-txt">Permission Tier</span>
      <select name="tier">
        <option value="collaborate" selected>Collaborate (read + send messages, claim tasks, handoffs)</option>
        <option value="read-only">Read-only (list rooms, read/search messages, inspect tasks)</option>
      </select>
    </label>
    <div class="label-txt">Allowed Rooms</div>
    <div class="rooms">${roomsHtml}</div>
    <div class="actions">
      <button type="submit" name="decision" value="deny" class="secondary">Deny</button>
      <button type="submit" name="decision" value="approve" class="primary">Approve Access</button>
    </div>
  </form>
</main>
</body>
</html>`;
}
