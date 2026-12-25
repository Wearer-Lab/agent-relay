// Multi-tenant cryptographic primitives for Agent Relay HubDO:
//  1. Per-tenant HKDF-SHA256 key derivation + AES-256-GCM envelope encryption for DO SQLite metadata
//  2. Stateless HMAC-SHA256 signed tokens for OAuth DCR client_ids and browser login sessions
//  3. O(1) tenant_id extraction from tenant-prefixed tokens (ar_at_<tid>_..., ar_ext_<tid>_..., ar_dm_<tid>_...)
//     and tenant-prefixed pairing codes (<tid>-XXX-XXX).
// Zero external dependencies — pure WebCrypto (Cloudflare Workers & Node 20+).

import { base64UrlEncode, randomBytes, sha256Hex, timingSafeEqualStr } from './hub-auth.mjs';

const TENANT_ID_RE = /^[a-z0-9]{8,32}$/;
const TOKEN_PREFIX_RE = /^(ar_(?:at|rt|ac|ext|dm))_([a-z0-9]{8,32})_([A-Za-z0-9_-]{16,})$/;
const TENANT_PAIR_RE = /^([a-z0-9]{8,32})[- ]([0-9A-Za-z]{3})[- ]?([0-9A-Za-z]{3})$/;

export function base64UrlDecode(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isValidTenantId(tid) {
  return typeof tid === 'string' && TENANT_ID_RE.test(tid);
}

/** Deterministically derives an opaque 16-char tenant_id from an OAuth provider identity. */
export async function deriveTenantId(provider, subject) {
  const digest = await sha256Hex(`agent-relay:tenant:v1:${provider}:${subject}`);
  return digest.slice(0, 16);
}

/** Generates a tenant-prefixed 256-bit token: e.g. ar_at_<tenantId>_<random>. */
export function generateTenantToken(prefix, tenantId) {
  if (!isValidTenantId(tenantId)) {
    throw new Error(`Invalid tenantId: ${tenantId}`);
  }
  return `${prefix}_${tenantId}_${base64UrlEncode(randomBytes(32))}`;
}

/** Extracts { prefix, tenantId } from a tenant-prefixed token in O(1), or null. */
export function parseTenantFromToken(token) {
  const m = String(token || '').trim().match(TOKEN_PREFIX_RE);
  if (!m) return null;
  return { prefix: m[1], tenantId: m[2] };
}

/** Extracts { tenantId, shortCode } from `<tenantId>-XXX-XXX`, or null. */
export function parseTenantFromPairingCode(raw) {
  const m = String(raw || '').trim().match(TENANT_PAIR_RE);
  if (!m) return null;
  return {
    tenantId: m[1].toLowerCase(),
    shortCode: `${m[2].toUpperCase()}-${m[3].toUpperCase()}`,
  };
}

// ---------------------------------------------------------------------------
// HMAC-SHA256 Signing (Stateless DCR client_id & OAuth Session Cookie)
// ---------------------------------------------------------------------------
async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signEnvelope(payload, secret) {
  const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return `${body}.${base64UrlEncode(sig)}`;
}

export async function verifyEnvelope(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  const [body, sigB64] = parts;
  try {
    const key = await importHmacKey(secret);
    const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
    if (!timingSafeEqualStr(base64UrlEncode(expected), sigB64)) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(body)));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function signDcrClientId(clientMeta, secret) {
  const env = await signEnvelope(clientMeta, secret);
  return `ar_cli_${env}`;
}

export async function verifyDcrClientId(clientId, secret) {
  if (typeof clientId !== 'string' || !clientId.startsWith('ar_cli_')) return null;
  return verifyEnvelope(clientId.slice('ar_cli_'.length), secret);
}

// ---------------------------------------------------------------------------
// Per-Tenant HKDF-SHA256 + AES-256-GCM At-Rest Metadata Encryption
// ---------------------------------------------------------------------------
async function deriveTenantAesKey(kek, tenantId) {
  const ikm = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(kek),
    { name: 'HKDF' },
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode(`tenant:${tenantId}`),
      info: new TextEncoder().encode('agent-relay-hub-do-aes-256-gcm-v1'),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export class TenantCipher {
  constructor(kek, tenantId) {
    this.kek = kek || null;
    this.tenantId = tenantId || 'default';
    this._keyPromise = null;
  }

  get enabled() {
    return Boolean(this.kek && this.kek.length >= 16);
  }

  async getKey() {
    if (!this._keyPromise) {
      this._keyPromise = deriveTenantAesKey(this.kek, this.tenantId);
    }
    return this._keyPromise;
  }

  async encrypt(plaintext) {
    if (plaintext === null || plaintext === undefined) return null;
    const str = String(plaintext);
    if (!this.enabled) return str;
    const key = await this.getKey();
    const iv = randomBytes(12);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(str)),
    );
    const combined = new Uint8Array(iv.length + ct.length);
    combined.set(iv, 0);
    combined.set(ct, iv.length);
    return `enc:v1:${base64UrlEncode(combined)}`;
  }

  async decrypt(stored) {
    if (stored === null || stored === undefined) return null;
    const str = String(stored);
    if (!str.startsWith('enc:v1:')) return str;
    if (!this.enabled) return null;
    try {
      const combined = base64UrlDecode(str.slice('enc:v1:'.length));
      const iv = combined.slice(0, 12);
      const ct = combined.slice(12);
      const key = await this.getKey();
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      return new TextDecoder().decode(pt);
    } catch {
      return null;
    }
  }
}

export function parseCookie(cookieHeader, name) {
  const parts = String(cookieHeader || '').split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function buildSessionCookie(value, maxAgeSecs = 86400) {
  return `ar_session=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSecs}`;
}
