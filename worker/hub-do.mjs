// Cloudflare Durable Object (SQLite + WebSocket Hibernation) implementing
// Agent Relay's Multi-Tenant External Agent Universal Gateway (HubDO).
//
// Each user gets their own physically isolated HubDO (`idFromName("u:" + tenantId)`)
// with its own SQLite database, WebSocket pool, and per-tenant HKDF+AES-256-GCM cipher.
// Supports both:
//   - Mode 1 (Personal / Local-First): routes external agents to the user's local
//     Rust daemon over outbound WebSocket (zero message persistence in the cloud).
//   - Mode 2 (Team / Shared Room): routes external agents directly to the shared
//     RoomDO (`idFromName("t:" + teamId + ":" + roomAlias)`) with membership RBAC
//     and cursor-based delta sync (works even when the user's laptop is offline).

import {
  ACCESS_TOKEN_TTL_MS,
  AUTH_CODE_TTL_MS,
  MAX_PAIRING_ATTEMPTS,
  MAX_REQUEST_BODY_BYTES,
  PAIRING_CODE_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  buildWwwAuthenticate,
  generatePairingCode,
  generateToken,
  isValidRoomAlias,
  normalizePairingCode,
  pkceS256Challenge,
  renderConsentPage,
  sanitizeRoomAlias,
  sha256Hex,
  timingSafeEqualStr,
  validateRedirectUri,
} from './hub-auth.mjs';
import {
  TenantCipher,
  generateTenantToken,
  isValidTenantId,
  parseTenantFromPairingCode,
  verifyDcrClientId,
} from './hub-crypto.mjs';
import {
  EXTERNAL_MCP_TOOLS,
  TOOL_NAMES,
  WRITE_TOOLS,
  buildExternalIdentity,
  jsonRpcError,
  jsonRpcResult,
  negotiateMcpVersion,
  sanitizeToolArgs,
} from './hub-mcp.mjs';
import { buildOpenApiSpec } from './hub-openapi.mjs';

const MCP_CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers':
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID',
  'access-control-expose-headers': 'Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate, Retry-After',
};

const READ_RATE_LIMIT = 60;
const WRITE_RATE_LIMIT = 15;
const RATE_WINDOW_MS = 60 * 1000;
const RPC_TIMEOUT_MS = 12_000;
const HTTPS_SCHEME = ['https', '://'].join('');

export class HubDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.pendingRpcs = new Map();
    this.rateWindows = new Map();
    this.tenantId = 'default';
    this._ciphers = new Map();
    this.initSchema();
    if (typeof this.ctx.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair !== 'undefined') {
      try {
        this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
      } catch {
        // Ignore in non-workerd test harnesses
      }
    }
  }

  getCipher(tenantId = this.tenantId) {
    const tid = tenantId || 'default';
    if (!this._ciphers.has(tid)) {
      this._ciphers.set(tid, new TenantCipher(this.env?.HUB_KEK, tid));
    }
    return this._ciphers.get(tid);
  }

  getDcrSecret() {
    return this.env?.HUB_DCR_SECRET || this.env?.HUB_KEK || 'agent-relay-dev-dcr-secret-v1';
  }

  mintToken(prefix) {
    if (isValidTenantId(this.tenantId)) {
      return generateTenantToken(prefix, this.tenantId);
    }
    return generateToken(prefix);
  }

  initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS machines (
        machine_id TEXT PRIMARY KEY,
        hostname TEXT,
        platform TEXT,
        daemon_token_hash TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rooms_cache (
        room_alias TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        display_name TEXT,
        mode TEXT NOT NULL DEFAULT 'local',
        team_room_key TEXT,
        live_agents INTEGER NOT NULL DEFAULT 0,
        messages_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        machine_id TEXT NOT NULL,
        allowed_rooms_json TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'collaborate',
        attempts INTEGER NOT NULL DEFAULT 0,
        used_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris_json TEXT NOT NULL,
        auth_method TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        tier TEXT NOT NULL,
        allowed_rooms_json TEXT NOT NULL,
        used_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS grants (
        grant_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        auth_kind TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        resource TEXT NOT NULL,
        tier TEXT NOT NULL,
        allowed_rooms_json TEXT NOT NULL,
        active_room_alias TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        rt_hash TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL,
        family_id TEXT NOT NULL,
        used_at TEXT,
        revoked_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS daemon_tokens (
        token_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        details_json TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  async audit(actor, action, target = null, details = null) {
    const cipher = this.getCipher();
    const encDetails = details ? await cipher.encrypt(JSON.stringify(details)) : null;
    this.sql.exec(
      `INSERT INTO audit_log (actor, action, target, details_json, created_at) VALUES (?, ?, ?, ?, ?)`,
      String(actor || 'system'),
      String(action),
      target ? String(target) : null,
      encDetails,
      new Date().toISOString(),
    );
  }

  async readJsonBody(request) {
    const contentLen = Number(request.headers.get('content-length') || 0);
    if (contentLen > MAX_REQUEST_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Payload exceeds 64 KB limit' };
    }
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_REQUEST_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Payload exceeds 64 KB limit' };
    }
    if (!text.trim()) return { ok: true, data: {} };
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return { ok: false, status: 400, error: 'Malformed JSON body' };
    }
  }

  checkRateLimit(bucketKey, limit) {
    const now = Date.now();
    const entry = this.rateWindows.get(bucketKey);
    if (!entry || now - entry.windowStart >= RATE_WINDOW_MS) {
      this.rateWindows.set(bucketKey, { windowStart: now, count: 1 });
      return { ok: true };
    }
    if (entry.count >= limit) {
      const retryAfter = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - entry.windowStart)) / 1000));
      return { ok: false, retryAfter };
    }
    entry.count += 1;
    return { ok: true };
  }

  findDaemonSocket(machineId) {
    const sockets = typeof this.ctx.getWebSockets === 'function' ? this.ctx.getWebSockets() : [];
    for (const ws of sockets) {
      try {
        const meta = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__hubAttachment;
        if (meta && meta.machineId === machineId) {
          return ws;
        }
      } catch {
        // Ignore stale socket
      }
    }
    return null;
  }

  listOnlineMachineIds() {
    const online = new Set();
    const sockets = typeof this.ctx.getWebSockets === 'function' ? this.ctx.getWebSockets() : [];
    for (const ws of sockets) {
      try {
        const meta = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__hubAttachment;
        if (meta?.machineId) online.add(meta.machineId);
      } catch {
        // Ignore
      }
    }
    return online;
  }

  async forwardToDaemon(machineId, payload, timeoutMs = RPC_TIMEOUT_MS) {
    const ws = this.findDaemonSocket(machineId);
    if (!ws) {
      return {
        ok: false,
        status: 503,
        code: 'MACHINE_OFFLINE',
        message: `Machine '${machineId}' is currently offline. Keep 'agent-relay dashboard --control --hub' running on that machine.`,
      };
    }
    const requestId = crypto.randomUUID();
    const frame = JSON.stringify({ type: 'rpc_request', requestId, ...payload });
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        resolve({
          ok: false,
          status: 504,
          code: 'DAEMON_TIMEOUT',
          message: `Timed out waiting for machine '${machineId}' to respond`,
        });
      }, timeoutMs);

      this.pendingRpcs.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });

      try {
        ws.send(frame);
      } catch {
        clearTimeout(timer);
        this.pendingRpcs.delete(requestId);
        resolve({
          ok: false,
          status: 503,
          code: 'MACHINE_OFFLINE',
          message: `Machine '${machineId}' disconnected during RPC dispatch`,
        });
      }
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname;

    const headerTenant = request.headers.get('x-tenant-id');
    if (headerTenant && (isValidTenantId(headerTenant) || headerTenant === 'default')) {
      this.tenantId = headerTenant;
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
    }

    if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
      return Response.json(buildProtectedResourceMetadata(origin, '/mcp'), {
        headers: { 'cache-control': 'public, max-age=300', ...MCP_CORS_HEADERS },
      });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return Response.json(buildAuthorizationServerMetadata(origin), {
        headers: { 'cache-control': 'public, max-age=300', ...MCP_CORS_HEADERS },
      });
    }
    if (path === '/openapi.json' && request.method === 'GET') {
      return Response.json(buildOpenApiSpec(origin), {
        headers: { 'cache-control': 'public, max-age=300', ...MCP_CORS_HEADERS },
      });
    }

    // Local Daemon Bridge + Team Shared Room binding
    if (path === '/bridge/ws') {
      return this.handleBridgeWs(request, url);
    }
    if (path === '/bridge/pair' && request.method === 'POST') {
      return this.handleBridgePairCreate(request);
    }
    if (path === '/bridge/grants' && request.method === 'GET') {
      return this.handleBridgeGrantsList(request);
    }
    if (path === '/bridge/grants/revoke' && request.method === 'POST') {
      return this.handleBridgeGrantsRevoke(request);
    }
    if (path === '/bridge/team-rooms/bind' && request.method === 'POST') {
      return this.handleBridgeTeamRoomBind(request);
    }

    // Authenticated Cloud Workspace PWA endpoints (/cloud/*)
    if (path.startsWith('/cloud/')) {
      return this.handleCloudSessionRoute(request, url, origin);
    }

    // OAuth 2.1 endpoints
    if (path === '/oauth/register' && request.method === 'POST') {
      return this.handleOAuthRegister(request);
    }
    if (path === '/oauth/authorize' && (request.method === 'GET' || request.method === 'POST')) {
      return this.handleOAuthAuthorize(request, url, origin);
    }
    if (path === '/oauth/token' && request.method === 'POST') {
      return this.handleOAuthToken(request, origin);
    }
    if (path === '/oauth/revoke' && request.method === 'POST') {
      return this.handleOAuthRevoke(request);
    }

    if (path === '/api/v1/ext/pair/claim' && request.method === 'POST') {
      return this.handleDirectPairClaim(request, origin);
    }
    if (path === '/mcp') {
      return this.handleMcp(request, origin);
    }
    if (path.startsWith('/api/v1/ext/')) {
      return this.handleExtRest(request, url, origin);
    }

    return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Route not found' } }, { status: 404, headers: MCP_CORS_HEADERS });
  }

  // ---------------------------------------------------------------------------
  // Daemon Outbound Bridge (WebSocket Hibernation)
  // ---------------------------------------------------------------------------
  async authenticateDaemon(request, url) {
    const auth = request.headers.get('authorization') || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const token = bearer || request.headers.get('x-daemon-token') || url?.searchParams.get('token') || '';
    const machineId = request.headers.get('x-machine-id') || url?.searchParams.get('machine_id') || '';

    if (!token || token.length < 16) {
      return { ok: false, status: 401, error: 'Daemon bearer token required (min 16 chars)' };
    }
    const cleanMachine = sanitizeRoomAlias(machineId || 'local-machine');
    if (!cleanMachine) {
      return { ok: false, status: 400, error: 'Invalid machine_id' };
    }

    if (this.env?.HUB_BRIDGE_SECRET) {
      const providedSecret = request.headers.get('x-hub-secret') || '';
      if (!timingSafeEqualStr(providedSecret, this.env.HUB_BRIDGE_SECRET)) {
        return { ok: false, status: 403, error: 'Invalid X-Hub-Secret' };
      }
    }

    const tokenHash = await sha256Hex(token);
    const existing = this.sql
      .exec(`SELECT daemon_token_hash FROM machines WHERE machine_id = ?`, cleanMachine)
      .toArray();
    const now = new Date().toISOString();
    const cipher = this.getCipher();
    if (existing.length && !timingSafeEqualStr(existing[0].daemon_token_hash, tokenHash)) {
      const minted = this.sql
        .exec(`SELECT token_hash FROM daemon_tokens WHERE token_hash = ?`, tokenHash)
        .toArray();
      if (minted.length) {
        this.sql.exec(
          `UPDATE machines SET daemon_token_hash = ?, last_seen_at = ? WHERE machine_id = ?`,
          tokenHash,
          now,
          cleanMachine,
        );
      } else {
        return {
          ok: false,
          status: 403,
          error: `Daemon token mismatch for machine '${cleanMachine}'. Generate a fresh token in Connect and run agent-relay login.`,
        };
      }
    } else if (!existing.length) {
      const encHostname = await cipher.encrypt(request.headers.get('x-hostname') || cleanMachine);
      this.sql.exec(
        `INSERT INTO machines (machine_id, hostname, platform, daemon_token_hash, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        cleanMachine,
        encHostname,
        request.headers.get('x-platform') || 'unknown',
        tokenHash,
        now,
        now,
      );
    } else {
      this.sql.exec(`UPDATE machines SET last_seen_at = ? WHERE machine_id = ?`, now, cleanMachine);
    }
    return { ok: true, machineId: cleanMachine, tokenHash };
  }

  async handleBridgeWs(request, url) {
    if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
      return Response.json({ ok: false, error: 'Expected WebSocket upgrade' }, { status: 426 });
    }
    const auth = await this.authenticateDaemon(request, url);
    if (!auth.ok) {
      return Response.json({ ok: false, error: auth.error }, { status: auth.status });
    }

    // Close any stale socket for the same machine so reconnects stay clean
    const prevWs = this.findDaemonSocket(auth.machineId);
    if (prevWs) {
      try {
        prevWs.close(1000, 'replaced by newer connection');
      } catch {
        // Ignore stale close error
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const attachment = {
      machineId: auth.machineId,
      daemonTokenHash: auth.tokenHash,
      roomAliases: [],
      connectedAt: new Date().toISOString(),
    };
    this.ctx.acceptWebSocket(server);
    if (typeof server.serializeAttachment === 'function') {
      server.serializeAttachment(attachment);
    } else {
      server.__hubAttachment = attachment;
    }
    await this.audit(auth.machineId, 'daemon_connected', auth.machineId);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    if (text === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // Ignore
      }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const meta =
      (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__hubAttachment) || {};
    const machineId = meta.machineId || 'unknown';
    const now = new Date().toISOString();

    if (msg.type === 'hello' || msg.type === 'rooms_sync') {
      const rooms = Array.isArray(msg.rooms) ? msg.rooms : [];
      const syncedAliases = [];
      const cipher = this.getCipher();
      for (const r of rooms) {
        const alias = sanitizeRoomAlias(r.room_alias || r.alias || r.name);
        if (!alias) continue;
        syncedAliases.push(alias);
        const encDisplay = await cipher.encrypt(String(r.display_name || alias).slice(0, 80));
        const mode = r.mode === 'shared' && r.team_id ? 'shared' : 'local';
        const teamRoomKey = mode === 'shared' ? `t:${sanitizeRoomAlias(r.team_id)}:${alias}` : null;
        this.sql.exec(
          `INSERT INTO rooms_cache (room_alias, machine_id, display_name, mode, team_room_key, live_agents, messages_count, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(room_alias) DO UPDATE SET
             machine_id = excluded.machine_id,
             display_name = excluded.display_name,
             mode = excluded.mode,
             team_room_key = excluded.team_room_key,
             live_agents = excluded.live_agents,
             messages_count = excluded.messages_count,
             updated_at = excluded.updated_at`,
          alias,
          machineId,
          encDisplay,
          mode,
          teamRoomKey,
          Number(r.live_agents || 0),
          Number(r.messages_count || 0),
          now,
        );
      }
      this.sql.exec(`UPDATE machines SET last_seen_at = ? WHERE machine_id = ?`, now, machineId);
      const nextMeta = { ...meta, roomAliases: syncedAliases };
      if (typeof ws.serializeAttachment === 'function') {
        ws.serializeAttachment(nextMeta);
      } else {
        ws.__hubAttachment = nextMeta;
      }
      try {
        ws.send(JSON.stringify({ type: 'rooms_synced', count: syncedAliases.length, aliases: syncedAliases }));
      } catch {
        // Ignore
      }
      return;
    }

    if (msg.type === 'rpc_response' && msg.requestId) {
      const resolver = this.pendingRpcs.get(msg.requestId);
      if (resolver) {
        this.pendingRpcs.delete(msg.requestId);
        resolver(msg.payload || { ok: false, status: 500, code: 'EMPTY_RESPONSE', message: 'Empty daemon response' });
      }
    }
  }

  async webSocketClose(ws) {
    const meta =
      (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : ws.__hubAttachment) || {};
    if (meta.machineId) {
      await this.audit(meta.machineId, 'daemon_disconnected', meta.machineId);
    }
  }

  async handleBridgeTeamRoomBind(request) {
    const auth = await this.authenticateDaemon(request, new URL(request.url));
    if (!auth.ok) return Response.json({ ok: false, error: auth.error }, { status: auth.status });

    const parsed = await this.readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });

    const alias = sanitizeRoomAlias(parsed.data.room_alias);
    const teamId = sanitizeRoomAlias(parsed.data.team_id);
    if (!alias || !teamId) {
      return Response.json({ ok: false, error: 'Valid room_alias and team_id are required' }, { status: 400 });
    }
    const teamRoomKey = `t:${teamId}:${alias}`;
    const cipher = this.getCipher();
    const encDisplay = await cipher.encrypt(String(parsed.data.display_name || alias).slice(0, 80));
    const now = new Date().toISOString();

    this.sql.exec(
      `INSERT INTO rooms_cache (room_alias, machine_id, display_name, mode, team_room_key, live_agents, messages_count, updated_at)
       VALUES (?, ?, ?, 'shared', ?, 0, 0, ?)
       ON CONFLICT(room_alias) DO UPDATE SET
         mode = 'shared',
         team_room_key = excluded.team_room_key,
         display_name = excluded.display_name,
         updated_at = excluded.updated_at`,
      alias,
      auth.machineId,
      encDisplay,
      teamRoomKey,
      now,
    );
    await this.audit(auth.machineId, 'team_room_bound', alias, { teamRoomKey });
    return Response.json({ ok: true, room_alias: alias, mode: 'shared', team_room_key: teamRoomKey });
  }

  async handleBridgePairCreate(request) {
    const auth = await this.authenticateDaemon(request, new URL(request.url));
    if (!auth.ok) return Response.json({ ok: false, error: auth.error }, { status: auth.status });

    const parsed = await this.readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });

    const rawRooms = Array.isArray(parsed.data.rooms) ? parsed.data.rooms : [];
    const allowedRooms = [...new Set(rawRooms.map(sanitizeRoomAlias).filter(Boolean))];
    if (!allowedRooms.length) {
      const cached = this.sql
        .exec(`SELECT room_alias FROM rooms_cache WHERE machine_id = ?`, auth.machineId)
        .toArray();
      for (const r of cached) allowedRooms.push(r.room_alias);
    }
    if (!allowedRooms.length) {
      return Response.json(
        { ok: false, error: 'At least one room alias is required to create a pairing code' },
        { status: 400 },
      );
    }

    const tier = parsed.data.tier === 'read-only' ? 'read-only' : 'collaborate';
    const shortCode = generatePairingCode();
    const fullCode = isValidTenantId(this.tenantId) ? `${this.tenantId}-${shortCode}` : shortCode;
    const codeHash = await sha256Hex(shortCode);
    const codeId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = new Date(now + PAIRING_CODE_TTL_MS).toISOString();

    this.sql.exec(
      `INSERT INTO pairing_codes (code_id, code_hash, machine_id, allowed_rooms_json, tier, attempts, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      codeId,
      codeHash,
      auth.machineId,
      JSON.stringify(allowedRooms),
      tier,
      expiresAt,
      new Date(now).toISOString(),
    );
    await this.audit(auth.machineId, 'pairing_code_created', codeId, { allowedRooms, tier });

    return Response.json({
      ok: true,
      codeId,
      code: fullCode,
      shortCode,
      tenantId: this.tenantId,
      allowedRooms,
      tier,
      expiresAt,
    });
  }

  async handleBridgeGrantsList(request) {
    const auth = await this.authenticateDaemon(request, new URL(request.url));
    if (!auth.ok) return Response.json({ ok: false, error: auth.error }, { status: auth.status });

    const cipher = this.getCipher();
    const rawRows = this.sql
      .exec(
        `SELECT grant_id, client_id, client_name, auth_kind, resource, tier, allowed_rooms_json,
                active_room_alias, expires_at, revoked_at, last_used_at, created_at
         FROM grants ORDER BY created_at DESC LIMIT 100`,
      )
      .toArray();
    const rows = [];
    for (const r of rawRows) {
      const decName = (await cipher.decrypt(r.client_name)) || r.client_name;
      const decRoomsJson = (await cipher.decrypt(r.allowed_rooms_json)) || '[]';
      rows.push({
        ...r,
        client_name: decName,
        allowed_rooms: JSON.parse(decRoomsJson),
      });
    }
    return Response.json({ ok: true, grants: rows });
  }

  async handleBridgeGrantsRevoke(request) {
    const auth = await this.authenticateDaemon(request, new URL(request.url));
    if (!auth.ok) return Response.json({ ok: false, error: auth.error }, { status: auth.status });

    const parsed = await this.readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });

    const grantId = String(parsed.data.grant_id || '').trim();
    if (!grantId) return Response.json({ ok: false, error: 'grant_id required' }, { status: 400 });

    const now = new Date().toISOString();
    this.sql.exec(`UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`, now, grantId);
    this.sql.exec(`UPDATE refresh_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`, now, grantId);
    await this.audit(auth.machineId, 'grant_revoked', grantId);
    return Response.json({ ok: true, revoked: true, grantId });
  }

  // ---------------------------------------------------------------------------
  // Pairing Code Consumption (Shared by OAuth Consent & Direct Claim)
  // ---------------------------------------------------------------------------
  async consumePairingCode(rawCode, requestedRooms = null, requestedTier = null) {
    const parsedTenantPair = parseTenantFromPairingCode(rawCode);
    const shortRaw = parsedTenantPair ? parsedTenantPair.shortCode : rawCode;
    const normalized = normalizePairingCode(shortRaw);
    if (!normalized) {
      return { ok: false, status: 400, error: 'Invalid pairing code format (expected XXX-XXX or <tenant>-XXX-XXX)' };
    }
    const codeHash = await sha256Hex(normalized);
    const rows = this.sql.exec(`SELECT * FROM pairing_codes WHERE code_hash = ?`, codeHash).toArray();
    if (!rows.length) {
      this.sql.exec(
        `UPDATE pairing_codes SET attempts = attempts + 1
         WHERE used_at IS NULL AND expires_at > ? AND attempts < ?`,
        new Date().toISOString(),
        MAX_PAIRING_ATTEMPTS,
      );
      return { ok: false, status: 403, error: 'Invalid, expired, or already used pairing code' };
    }
    const row = rows[0];
    if (row.used_at) {
      return { ok: false, status: 403, error: 'Pairing code has already been used' };
    }
    if (row.attempts >= MAX_PAIRING_ATTEMPTS) {
      return { ok: false, status: 429, error: 'Pairing code locked out after too many failed attempts' };
    }
    if (Date.parse(row.expires_at) < Date.now()) {
      return { ok: false, status: 403, error: 'Pairing code expired' };
    }

    const codeRooms = JSON.parse(row.allowed_rooms_json || '[]');
    let grantedRooms = codeRooms;
    if (Array.isArray(requestedRooms) && requestedRooms.length) {
      const filtered = requestedRooms.filter((r) => codeRooms.includes(r));
      if (filtered.length) grantedRooms = filtered;
    }
    let grantedTier = row.tier;
    if (requestedTier === 'read-only') {
      grantedTier = 'read-only';
    }

    this.sql.exec(`UPDATE pairing_codes SET used_at = ? WHERE code_id = ?`, new Date().toISOString(), row.code_id);
    return {
      ok: true,
      codeId: row.code_id,
      machineId: row.machine_id,
      allowedRooms: grantedRooms,
      tier: grantedTier,
    };
  }

  // ---------------------------------------------------------------------------
  // Direct Pairing Claim (Meta Muse Custom Connector & Grokbot API Key)
  // ---------------------------------------------------------------------------
  async handleDirectPairClaim(request, origin) {
    const rl = this.checkRateLimit('pair_claim:global', 15);
    if (!rl.ok) {
      return Response.json(
        { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many pairing attempts' } },
        { status: 429, headers: { 'retry-after': String(rl.retryAfter), ...MCP_CORS_HEADERS } },
      );
    }

    const parsed = await this.readJsonBody(request);
    if (!parsed.ok) {
      return Response.json(
        { ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } },
        { status: parsed.status, headers: MCP_CORS_HEADERS },
      );
    }

    const agentName = String(parsed.data.agent_name || parsed.data.client_type || 'external-agent')
      .trim()
      .slice(0, 48);
    if (!agentName) {
      return Response.json(
        { ok: false, error: { code: 'INVALID_INPUT', message: 'agent_name is required' } },
        { status: 400, headers: MCP_CORS_HEADERS },
      );
    }

    const consumed = await this.consumePairingCode(parsed.data.code);
    if (!consumed.ok) {
      return Response.json(
        { ok: false, error: { code: 'PAIRING_FAILED', message: consumed.error } },
        { status: consumed.status, headers: MCP_CORS_HEADERS },
      );
    }

    const grantId = crypto.randomUUID();
    const rawToken = this.mintToken('ar_ext');
    const tokenHash = await sha256Hex(rawToken);
    const now = new Date().toISOString();
    const activeRoom = consumed.allowedRooms[0] || null;
    const resource = `${origin}/api/v1/ext`;
    const cipher = this.getCipher();

    this.sql.exec(
      `INSERT INTO grants (
        grant_id, client_id, client_name, auth_kind, token_hash, resource, tier,
        allowed_rooms_json, active_room_alias, expires_at, created_at
      ) VALUES (?, ?, ?, 'api_key', ?, ?, ?, ?, ?, NULL, ?)`,
      grantId,
      `direct:${agentName}`,
      await cipher.encrypt(agentName),
      tokenHash,
      resource,
      consumed.tier,
      await cipher.encrypt(JSON.stringify(consumed.allowedRooms)),
      activeRoom,
      now,
    );
    await this.audit(`ext:${agentName}`, 'direct_pair_claimed', grantId, {
      allowedRooms: consumed.allowedRooms,
      tier: consumed.tier,
    });

    return Response.json(
      {
        ok: true,
        grant_id: grantId,
        access_token: rawToken,
        token_type: 'Bearer',
        tier: consumed.tier,
        allowed_rooms: consumed.allowedRooms,
        active_room: activeRoom,
        mcp_endpoint: `${origin}/mcp`,
        openapi_spec: `${origin}/openapi.json`,
      },
      { status: 200, headers: { 'cache-control': 'no-store', ...MCP_CORS_HEADERS } },
    );
  }

  // ---------------------------------------------------------------------------
  // OAuth 2.1 + PKCE (S256) + Stateless HMAC DCR + CIMD + RFC 9207 + RFC 8707
  // ---------------------------------------------------------------------------
  async handleOAuthRegister(request) {
    const rl = this.checkRateLimit('oauth_register:global', 20);
    if (!rl.ok) {
      return Response.json({ error: 'too_many_requests' }, { status: 429, headers: MCP_CORS_HEADERS });
    }
    const parsed = await this.readJsonBody(request);
    if (!parsed.ok) {
      return Response.json({ error: 'invalid_client_metadata', error_description: parsed.error }, { status: parsed.status, headers: MCP_CORS_HEADERS });
    }
    const rawUris = parsed.data.redirect_uris;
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

    const clientId = `ar_cli_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const clientName = String(parsed.data.client_name || 'External MCP Client').trim().slice(0, 80);
    const authMethod = parsed.data.token_endpoint_auth_method === 'client_secret_post' ? 'client_secret_post' : 'none';
    const now = new Date().toISOString();

    this.sql.exec(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, auth_method, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      clientId,
      clientName,
      JSON.stringify(validatedUris),
      authMethod,
      now,
    );
    await this.audit('oauth', 'client_registered', clientId, { clientName, redirectUris: validatedUris });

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

  async resolveOAuthClient(clientId, redirectUri) {
    // 1. Stateless HMAC-signed DCR client_id (`ar_cli_<payload>.<sig>`)
    if (typeof clientId === 'string' && clientId.startsWith('ar_cli_') && clientId.includes('.')) {
      const meta = await verifyDcrClientId(clientId, this.getDcrSecret());
      if (!meta || !Array.isArray(meta.redirect_uris)) {
        return { ok: false, error: 'Invalid or tampered DCR client_id signature' };
      }
      if (!meta.redirect_uris.includes(redirectUri)) {
        return { ok: false, error: 'redirect_uri does not match signed DCR client' };
      }
      return { ok: true, clientId, clientName: meta.client_name || 'External MCP Client' };
    }
    // 2. Local DCR table fallback
    const rows = this.sql.exec(`SELECT * FROM oauth_clients WHERE client_id = ?`, clientId).toArray();
    if (rows.length) {
      const client = rows[0];
      const uris = JSON.parse(client.redirect_uris_json || '[]');
      if (!uris.includes(redirectUri)) {
        return { ok: false, error: 'redirect_uri does not match registered client' };
      }
      return { ok: true, clientId: client.client_id, clientName: client.client_name };
    }
    // 3. CIMD (Client ID Metadata Document URL)
    if (typeof clientId === 'string' && clientId.startsWith(HTTPS_SCHEME)) {
      const cidCheck = validateRedirectUri(clientId);
      const redirCheck = validateRedirectUri(redirectUri);
      if (!cidCheck.ok || !redirCheck.ok) {
        return { ok: false, error: 'Invalid CIMD client_id or redirect_uri' };
      }
      const host = new URL(clientId).hostname;
      return { ok: true, clientId, clientName: host };
    }
    return { ok: false, error: 'Unknown client_id' };
  }

  async handleOAuthAuthorize(request, url, origin) {
    const onlineMachines = this.listOnlineMachineIds();
    const cipher = this.getCipher();
    const rawCachedRooms = this.sql
      .exec(`SELECT room_alias, machine_id, display_name, mode FROM rooms_cache ORDER BY room_alias ASC`)
      .toArray();
    const cachedRooms = [];
    for (const r of rawCachedRooms) {
      cachedRooms.push({
        room_alias: r.room_alias,
        machine_id: r.machine_id,
        display_name: (await cipher.decrypt(r.display_name)) || r.room_alias,
        online: r.mode === 'shared' ? true : onlineMachines.has(r.machine_id),
      });
    }

    if (request.method === 'GET') {
      const clientId = url.searchParams.get('client_id') || '';
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const state = url.searchParams.get('state') || '';
      const scope = url.searchParams.get('scope') || 'rooms:collaborate';
      const codeChallenge = url.searchParams.get('code_challenge') || '';
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') || 'S256';
      const resource = url.searchParams.get('resource') || `${origin}/mcp`;

      if (!clientId || !redirectUri || !codeChallenge || codeChallengeMethod !== 'S256') {
        return Response.json(
          { error: 'invalid_request', error_description: 'client_id, redirect_uri, and S256 code_challenge are required' },
          { status: 400 },
        );
      }
      const resolved = await this.resolveOAuthClient(clientId, redirectUri);
      if (!resolved.ok) {
        return Response.json({ error: 'invalid_client', error_description: resolved.error }, { status: 400 });
      }

      const html = renderConsentPage({
        origin,
        clientName: resolved.clientName,
        clientId,
        redirectUri,
        state,
        scope,
        codeChallenge,
        codeChallengeMethod,
        resource,
        availableRooms: cachedRooms,
      });
      return new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    const contentType = request.headers.get('content-type') || '';
    let fields;
    if (contentType.includes('application/json')) {
      const parsed = await this.readJsonBody(request);
      if (!parsed.ok) return Response.json({ error: 'invalid_request' }, { status: parsed.status });
      fields = parsed.data;
    } else {
      const form = await request.formData();
      fields = {
        client_id: String(form.get('client_id') || ''),
        redirect_uri: String(form.get('redirect_uri') || ''),
        state: String(form.get('state') || ''),
        scope: String(form.get('scope') || 'rooms:collaborate'),
        code_challenge: String(form.get('code_challenge') || ''),
        code_challenge_method: String(form.get('code_challenge_method') || 'S256'),
        resource: String(form.get('resource') || `${origin}/mcp`),
        pairing_code: String(form.get('pairing_code') || ''),
        tier: String(form.get('tier') || 'collaborate'),
        decision: String(form.get('decision') || 'approve'),
        rooms: form.getAll('rooms').map(String),
      };
    }

    const resolved = await this.resolveOAuthClient(fields.client_id, fields.redirect_uri);
    if (!resolved.ok) {
      return Response.json({ error: 'invalid_client', error_description: resolved.error }, { status: 400 });
    }
    const redirectUrl = new URL(fields.redirect_uri);
    redirectUrl.searchParams.set('iss', origin);
    if (fields.state) redirectUrl.searchParams.set('state', fields.state);

    if (fields.decision === 'deny') {
      redirectUrl.searchParams.set('error', 'access_denied');
      return Response.redirect(redirectUrl.toString(), 302);
    }

    const consumed = await this.consumePairingCode(
      fields.pairing_code,
      Array.isArray(fields.rooms) ? fields.rooms : null,
      fields.tier,
    );
    if (!consumed.ok) {
      if (contentType.includes('application/json')) {
        return Response.json({ error: 'access_denied', error_description: consumed.error }, { status: consumed.status });
      }
      const html = renderConsentPage({
        origin,
        clientName: resolved.clientName,
        clientId: fields.client_id,
        redirectUri: fields.redirect_uri,
        state: fields.state,
        scope: fields.scope,
        codeChallenge: fields.code_challenge,
        codeChallengeMethod: fields.code_challenge_method,
        resource: fields.resource,
        availableRooms: cachedRooms,
        errorMessage: consumed.error,
      });
      return new Response(html, {
        status: consumed.status,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    const authCode = this.mintToken('ar_ac');
    const authCodeHash = await sha256Hex(authCode);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO auth_codes (
        code_hash, client_id, client_name, redirect_uri, code_challenge, resource, scope, tier,
        allowed_rooms_json, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      authCodeHash,
      resolved.clientId,
      resolved.clientName,
      fields.redirect_uri,
      fields.code_challenge,
      fields.resource || `${origin}/mcp`,
      consumed.tier === 'read-only' ? 'rooms:read' : 'rooms:collaborate',
      consumed.tier,
      JSON.stringify(consumed.allowedRooms),
      new Date(now + AUTH_CODE_TTL_MS).toISOString(),
      new Date(now).toISOString(),
    );

    redirectUrl.searchParams.set('code', authCode);
    return Response.redirect(redirectUrl.toString(), 302);
  }

  async handleOAuthToken(request, origin) {
    const contentType = request.headers.get('content-type') || '';
    let params;
    if (contentType.includes('application/json')) {
      const parsed = await this.readJsonBody(request);
      if (!parsed.ok) return Response.json({ error: 'invalid_request' }, { status: parsed.status, headers: MCP_CORS_HEADERS });
      params = parsed.data;
    } else {
      const text = await request.text();
      params = Object.fromEntries(new URLSearchParams(text).entries());
    }

    const grantType = params.grant_type;
    if (grantType === 'authorization_code') {
      const code = String(params.code || '');
      const codeVerifier = String(params.code_verifier || '');
      const redirectUri = String(params.redirect_uri || '');
      const clientId = String(params.client_id || '');
      const requestedResource = String(params.resource || '');

      if (!code || !codeVerifier) {
        return Response.json(
          { error: 'invalid_request', error_description: 'code and code_verifier are required' },
          { status: 400, headers: MCP_CORS_HEADERS },
        );
      }

      const codeHash = await sha256Hex(code);
      const rows = this.sql.exec(`SELECT * FROM auth_codes WHERE code_hash = ?`, codeHash).toArray();
      if (!rows.length) {
        return Response.json({ error: 'invalid_grant', error_description: 'Unknown authorization code' }, { status: 400, headers: MCP_CORS_HEADERS });
      }
      const row = rows[0];
      if (row.used_at || Date.parse(row.expires_at) < Date.now()) {
        return Response.json({ error: 'invalid_grant', error_description: 'Authorization code expired or already used' }, { status: 400, headers: MCP_CORS_HEADERS });
      }
      if (clientId && row.client_id !== clientId) {
        return Response.json({ error: 'invalid_grant', error_description: 'client_id mismatch' }, { status: 400, headers: MCP_CORS_HEADERS });
      }
      if (redirectUri && row.redirect_uri !== redirectUri) {
        return Response.json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, { status: 400, headers: MCP_CORS_HEADERS });
      }

      const computedChallenge = await pkceS256Challenge(codeVerifier);
      if (!timingSafeEqualStr(computedChallenge, row.code_challenge)) {
        return Response.json({ error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch' }, { status: 400, headers: MCP_CORS_HEADERS });
      }

      const targetResource = requestedResource || row.resource || `${origin}/mcp`;
      if (requestedResource && row.resource && requestedResource !== row.resource) {
        return Response.json({ error: 'invalid_target', error_description: 'resource mismatch' }, { status: 400, headers: MCP_CORS_HEADERS });
      }

      const now = Date.now();
      this.sql.exec(`UPDATE auth_codes SET used_at = ? WHERE code_hash = ?`, new Date(now).toISOString(), codeHash);

      const grantId = crypto.randomUUID();
      const familyId = crypto.randomUUID();
      const accessToken = this.mintToken('ar_at');
      const refreshToken = this.mintToken('ar_rt');
      const accessHash = await sha256Hex(accessToken);
      const refreshHash = await sha256Hex(refreshToken);
      const allowedRooms = JSON.parse(row.allowed_rooms_json || '[]');
      const cipher = this.getCipher();

      this.sql.exec(
        `INSERT INTO grants (
          grant_id, client_id, client_name, auth_kind, token_hash, resource, tier,
          allowed_rooms_json, active_room_alias, expires_at, created_at
        ) VALUES (?, ?, ?, 'oauth', ?, ?, ?, ?, ?, ?, ?)`,
        grantId,
        row.client_id,
        await cipher.encrypt(row.client_name),
        accessHash,
        targetResource,
        row.tier,
        await cipher.encrypt(row.allowed_rooms_json),
        allowedRooms[0] || null,
        new Date(now + ACCESS_TOKEN_TTL_MS).toISOString(),
        new Date(now).toISOString(),
      );
      this.sql.exec(
        `INSERT INTO refresh_tokens (rt_hash, grant_id, family_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        refreshHash,
        grantId,
        familyId,
        new Date(now + REFRESH_TOKEN_TTL_MS).toISOString(),
        new Date(now).toISOString(),
      );
      await this.audit(row.client_id, 'oauth_token_issued', grantId, { resource: targetResource, tier: row.tier });

      return Response.json(
        {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: refreshToken,
          scope: row.scope,
          aud: targetResource,
          iss: origin,
        },
        { status: 200, headers: { 'cache-control': 'no-store', pragma: 'no-cache', ...MCP_CORS_HEADERS } },
      );
    }

    if (grantType === 'refresh_token') {
      const rt = String(params.refresh_token || '');
      if (!rt) {
        return Response.json({ error: 'invalid_request', error_description: 'refresh_token required' }, { status: 400, headers: MCP_CORS_HEADERS });
      }
      const rtHash = await sha256Hex(rt);
      const rows = this.sql.exec(`SELECT * FROM refresh_tokens WHERE rt_hash = ?`, rtHash).toArray();
      if (!rows.length) {
        return Response.json({ error: 'invalid_grant', error_description: 'Unknown refresh token' }, { status: 400, headers: MCP_CORS_HEADERS });
      }
      const row = rows[0];
      const nowIso = new Date().toISOString();

      if (row.used_at || row.revoked_at) {
        this.sql.exec(`UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`, nowIso, row.family_id);
        this.sql.exec(
          `UPDATE grants SET revoked_at = ? WHERE grant_id IN (SELECT grant_id FROM refresh_tokens WHERE family_id = ?) AND revoked_at IS NULL`,
          nowIso,
          row.family_id,
        );
        await this.audit('security', 'refresh_token_reuse_revoked_family', row.family_id);
        return Response.json(
          { error: 'invalid_grant', error_description: 'Refresh token reuse detected; grant family revoked' },
          { status: 400, headers: MCP_CORS_HEADERS },
        );
      }

      if (Date.parse(row.expires_at) < Date.now()) {
        return Response.json({ error: 'invalid_grant', error_description: 'Refresh token expired' }, { status: 400, headers: MCP_CORS_HEADERS });
      }

      const grants = this.sql.exec(`SELECT * FROM grants WHERE grant_id = ?`, row.grant_id).toArray();
      if (!grants.length || grants[0].revoked_at) {
        return Response.json({ error: 'invalid_grant', error_description: 'Grant revoked' }, { status: 400, headers: MCP_CORS_HEADERS });
      }
      const grant = grants[0];

      const now = Date.now();
      const nextAccess = this.mintToken('ar_at');
      const nextRefresh = this.mintToken('ar_rt');
      const nextAccessHash = await sha256Hex(nextAccess);
      const nextRefreshHash = await sha256Hex(nextRefresh);

      this.sql.exec(`UPDATE refresh_tokens SET used_at = ? WHERE rt_hash = ?`, nowIso, rtHash);
      this.sql.exec(
        `UPDATE grants SET token_hash = ?, expires_at = ? WHERE grant_id = ?`,
        nextAccessHash,
        new Date(now + ACCESS_TOKEN_TTL_MS).toISOString(),
        grant.grant_id,
      );
      this.sql.exec(
        `INSERT INTO refresh_tokens (rt_hash, grant_id, family_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        nextRefreshHash,
        grant.grant_id,
        row.family_id,
        new Date(now + REFRESH_TOKEN_TTL_MS).toISOString(),
        nowIso,
      );

      return Response.json(
        {
          access_token: nextAccess,
          token_type: 'Bearer',
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: nextRefresh,
          scope: grant.tier === 'read-only' ? 'rooms:read' : 'rooms:collaborate',
          aud: grant.resource,
          iss: origin,
        },
        { status: 200, headers: { 'cache-control': 'no-store', pragma: 'no-cache', ...MCP_CORS_HEADERS } },
      );
    }

    return Response.json({ error: 'unsupported_grant_type' }, { status: 400, headers: MCP_CORS_HEADERS });
  }

  async handleOAuthRevoke(request) {
    const contentType = request.headers.get('content-type') || '';
    let token = '';
    if (contentType.includes('application/json')) {
      const parsed = await this.readJsonBody(request);
      if (parsed.ok) token = String(parsed.data.token || '');
    } else {
      const text = await request.text();
      token = String(new URLSearchParams(text).get('token') || '');
    }
    if (token) {
      const hash = await sha256Hex(token);
      const nowIso = new Date().toISOString();
      const g = this.sql.exec(`SELECT grant_id FROM grants WHERE token_hash = ?`, hash).toArray();
      if (g.length) {
        this.sql.exec(`UPDATE grants SET revoked_at = ? WHERE grant_id = ?`, nowIso, g[0].grant_id);
        this.sql.exec(`UPDATE refresh_tokens SET revoked_at = ? WHERE grant_id = ?`, nowIso, g[0].grant_id);
      }
      const rt = this.sql.exec(`SELECT grant_id, family_id FROM refresh_tokens WHERE rt_hash = ?`, hash).toArray();
      if (rt.length) {
        this.sql.exec(`UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ?`, nowIso, rt[0].family_id);
        this.sql.exec(`UPDATE grants SET revoked_at = ? WHERE grant_id = ?`, nowIso, rt[0].grant_id);
      }
    }
    return new Response(null, { status: 200, headers: MCP_CORS_HEADERS });
  }

  // ---------------------------------------------------------------------------
  // External Request Authorization (Shared by /mcp and /api/v1/ext/*)
  // ---------------------------------------------------------------------------
  async authorizeExternal(request, origin, expectedAudience = null) {
    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token) {
      return {
        ok: false,
        status: 401,
        wwwAuthenticate: buildWwwAuthenticate(origin, { scope: 'rooms:read rooms:collaborate' }),
        error: 'Missing Bearer token',
      };
    }

    const tokenHash = await sha256Hex(token);
    const rows = this.sql.exec(`SELECT * FROM grants WHERE token_hash = ?`, tokenHash).toArray();
    if (!rows.length) {
      return {
        ok: false,
        status: 401,
        wwwAuthenticate: buildWwwAuthenticate(origin, { error: 'invalid_token', description: 'Token not recognized' }),
        error: 'Invalid Bearer token',
      };
    }
    const grant = rows[0];
    if (grant.revoked_at) {
      return {
        ok: false,
        status: 401,
        wwwAuthenticate: buildWwwAuthenticate(origin, { error: 'invalid_token', description: 'Grant has been revoked' }),
        error: 'Grant revoked',
      };
    }
    if (grant.expires_at && Date.parse(grant.expires_at) < Date.now()) {
      return {
        ok: false,
        status: 401,
        wwwAuthenticate: buildWwwAuthenticate(origin, { error: 'invalid_token', description: 'Access token expired' }),
        error: 'Access token expired',
      };
    }

    if (grant.auth_kind === 'oauth' && expectedAudience && grant.resource) {
      const normalizedGrantRes = grant.resource.replace(/\/+$/, '');
      const normalizedExpected = expectedAudience.replace(/\/+$/, '');
      if (normalizedGrantRes !== normalizedExpected && normalizedGrantRes !== origin) {
        return {
          ok: false,
          status: 401,
          wwwAuthenticate: buildWwwAuthenticate(origin, { error: 'invalid_token', description: 'Token audience mismatch' }),
          error: 'Token audience mismatch',
        };
      }
    }

    const cipher = this.getCipher();
    const decName = (await cipher.decrypt(grant.client_name)) || grant.client_name;
    const decRoomsJson = (await cipher.decrypt(grant.allowed_rooms_json)) || '[]';

    this.sql.exec(`UPDATE grants SET last_used_at = ? WHERE grant_id = ?`, new Date().toISOString(), grant.grant_id);
    return {
      ok: true,
      grant: {
        ...grant,
        client_name: decName,
        allowed_rooms: JSON.parse(decRoomsJson),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Shared 13-Tool Execution Engine (Mode 1 Local Daemon + Mode 2 Shared RoomDO)
  // ---------------------------------------------------------------------------
  async executeExternalTool(grant, toolName, rawArgs, origin) {
    if (!TOOL_NAMES.has(toolName)) {
      return { ok: false, status: 400, code: 'UNKNOWN_TOOL', message: `Unsupported external tool: ${toolName}` };
    }

    const isWrite = WRITE_TOOLS.has(toolName);
    const rl = this.checkRateLimit(
      `grant:${grant.grant_id}:${isWrite ? 'w' : 'r'}`,
      isWrite ? WRITE_RATE_LIMIT : READ_RATE_LIMIT,
    );
    if (!rl.ok) {
      return {
        ok: false,
        status: 429,
        retryAfter: rl.retryAfter,
        code: 'RATE_LIMITED',
        message: `Rate limit exceeded (${isWrite ? WRITE_RATE_LIMIT : READ_RATE_LIMIT} req/min)`,
      };
    }

    if (isWrite && grant.tier !== 'collaborate') {
      return {
        ok: false,
        status: 403,
        wwwAuthenticate: buildWwwAuthenticate(origin, {
          error: 'insufficient_scope',
          scope: 'rooms:collaborate',
          description: 'Grant is read-only; write tool denied',
        }),
        code: 'INSUFFICIENT_SCOPE',
        message: `Tool '${toolName}' requires collaborate tier (grant is read-only)`,
      };
    }

    const args = sanitizeToolArgs(rawArgs);
    const identity = buildExternalIdentity(grant);
    const cipher = this.getCipher();

    if (toolName === 'list_rooms') {
      const onlineMachines = this.listOnlineMachineIds();
      const rooms = [];
      for (const alias of grant.allowed_rooms) {
        const rows = this.sql.exec(`SELECT * FROM rooms_cache WHERE room_alias = ?`, alias).toArray();
        if (rows.length) {
          const r = rows[0];
          const displayName = (await cipher.decrypt(r.display_name)) || r.room_alias;
          rooms.push({
            room_alias: r.room_alias,
            display_name: displayName,
            mode: r.mode || 'local',
            machine_id: r.machine_id,
            online: r.mode === 'shared' ? true : onlineMachines.has(r.machine_id),
            live_agents: r.live_agents,
            messages_count: r.messages_count,
            active: grant.active_room_alias === r.room_alias,
            updated_at: r.updated_at,
          });
        } else {
          rooms.push({
            room_alias: alias,
            display_name: alias,
            mode: 'local',
            machine_id: null,
            online: false,
            live_agents: 0,
            messages_count: 0,
            active: grant.active_room_alias === alias,
            updated_at: null,
          });
        }
      }
      return {
        ok: true,
        result: {
          active_room: grant.active_room_alias,
          tier: grant.tier,
          agent_id: identity.agent_id,
          rooms,
        },
      };
    }

    const targetAlias = String(args.room_alias || grant.active_room_alias || grant.allowed_rooms[0] || '').trim();
    if (!targetAlias || !isValidRoomAlias(targetAlias)) {
      return { ok: false, status: 400, code: 'INVALID_ROOM', message: 'Valid room_alias is required' };
    }
    if (!grant.allowed_rooms.includes(targetAlias)) {
      return {
        ok: false,
        status: 403,
        wwwAuthenticate: buildWwwAuthenticate(origin, {
          error: 'insufficient_scope',
          description: `Room '${targetAlias}' is not in this grant's approved room list`,
        }),
        code: 'ROOM_FORBIDDEN',
        message: `Access denied to room '${targetAlias}' (not in approved rooms: ${grant.allowed_rooms.join(', ')})`,
      };
    }

    if (toolName === 'switch_room') {
      this.sql.exec(`UPDATE grants SET active_room_alias = ? WHERE grant_id = ?`, targetAlias, grant.grant_id);
      return {
        ok: true,
        result: {
          active_room: targetAlias,
          allowed_rooms: grant.allowed_rooms,
        },
      };
    }

    const roomRows = this.sql
      .exec(`SELECT machine_id, mode, team_room_key FROM rooms_cache WHERE room_alias = ?`, targetAlias)
      .toArray();
    if (!roomRows.length) {
      return {
        ok: false,
        status: 503,
        code: 'MACHINE_OFFLINE',
        message: `No connected machine is currently hosting room '${targetAlias}'`,
      };
    }
    const roomMeta = roomRows[0];

    // Mode 2: Shared Team Room -> route directly to authoritative RoomDO (stays live even when laptop sleeps!)
    if (roomMeta.mode === 'shared' && roomMeta.team_room_key && this.env?.ROOM_DO) {
      const roomStub = this.env.ROOM_DO.get(this.env.ROOM_DO.idFromName(roomMeta.team_room_key));
      const res = await roomStub.fetch(
        new Request(`${origin}/ext-rpc`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tenant-id': this.tenantId,
            'x-team-key': roomMeta.team_room_key,
          },
          body: JSON.stringify({
            tool: toolName,
            room_alias: targetAlias,
            args,
            external_identity: identity,
          }),
        }),
      );
      const forwarded = await res.json();
      if (isWrite) {
        await this.audit(identity.agent_id, `ext_${toolName}`, targetAlias, { ok: forwarded.ok, mode: 'shared' });
      }
      return forwarded;
    }

    // Mode 1: Personal Local Room -> forward over outbound WebSocket to local Rust daemon
    const forwarded = await this.forwardToDaemon(roomMeta.machine_id, {
      tool: toolName,
      room_alias: targetAlias,
      args,
      external_identity: identity,
    });

    if (isWrite) {
      await this.audit(identity.agent_id, `ext_${toolName}`, targetAlias, { ok: forwarded.ok, machineId: roomMeta.machine_id });
    }
    return forwarded;
  }

  // ---------------------------------------------------------------------------
  // Streamable HTTP MCP Endpoint (/mcp) — 2026-07-28 + 2025-11-25 Compat
  // ---------------------------------------------------------------------------
  async handleMcp(request, origin) {
    if (request.method === 'DELETE') {
      return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
    }
    if (request.method === 'GET') {
      return new Response('Method Not Allowed: use POST /mcp', {
        status: 405,
        headers: { Allow: 'POST, DELETE, OPTIONS', ...MCP_CORS_HEADERS },
      });
    }
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST, DELETE, OPTIONS', ...MCP_CORS_HEADERS } });
    }

    const auth = await this.authorizeExternal(request, origin, `${origin}/mcp`);
    if (!auth.ok) {
      return Response.json(
        { error: auth.error },
        {
          status: auth.status,
          headers: { 'www-authenticate': auth.wwwAuthenticate, ...MCP_CORS_HEADERS },
        },
      );
    }

    const parsed = await this.readJsonBody(request);
    if (!parsed.ok) {
      return Response.json(
        jsonRpcError(null, -32700, parsed.error),
        { status: parsed.status, headers: MCP_CORS_HEADERS },
      );
    }

    const rpc = parsed.data;
    const requestedVersion = request.headers.get('mcp-protocol-version') || rpc?.params?.protocolVersion;
    const protocolVersion = negotiateMcpVersion(requestedVersion);
    const sessionId = request.headers.get('mcp-session-id') || `ar_sess_${auth.grant.grant_id.slice(0, 12)}`;
    const baseHeaders = {
      'content-type': 'application/json; charset=utf-8',
      'mcp-protocol-version': protocolVersion,
      'mcp-session-id': sessionId,
      ...MCP_CORS_HEADERS,
    };

    if (!rpc || typeof rpc !== 'object' || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
      return Response.json(jsonRpcError(rpc?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request'), {
        status: 400,
        headers: baseHeaders,
      });
    }

    if (rpc.method === 'notifications/initialized' || (rpc.id === undefined && rpc.method.startsWith('notifications/'))) {
      return new Response(null, { status: 202, headers: baseHeaders });
    }

    if (rpc.method === 'ping') {
      return Response.json(jsonRpcResult(rpc.id, {}), { status: 200, headers: baseHeaders });
    }

    if (rpc.method === 'initialize') {
      return Response.json(
        jsonRpcResult(rpc.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'agent-relay-external-gateway',
            version: '2.1.0',
          },
        }),
        { status: 200, headers: baseHeaders },
      );
    }

    if (rpc.method === 'tools/list') {
      return Response.json(
        jsonRpcResult(rpc.id, { tools: EXTERNAL_MCP_TOOLS }),
        { status: 200, headers: baseHeaders },
      );
    }

    if (rpc.method === 'tools/call') {
      const toolName = String(rpc.params?.name || '');
      const toolArgs = rpc.params?.arguments || {};
      const exec = await this.executeExternalTool(auth.grant, toolName, toolArgs, origin);

      if (!exec.ok) {
        const headers = { ...baseHeaders };
        if (exec.wwwAuthenticate) headers['www-authenticate'] = exec.wwwAuthenticate;
        if (exec.retryAfter) headers['retry-after'] = String(exec.retryAfter);

        if (exec.status === 403) {
          return Response.json(jsonRpcError(rpc.id, -32003, exec.message, { code: exec.code }), {
            status: 403,
            headers,
          });
        }
        if (exec.status === 429) {
          return Response.json(jsonRpcError(rpc.id, -32029, exec.message, { code: exec.code, retryAfter: exec.retryAfter }), {
            status: 429,
            headers,
          });
        }
        if (exec.status === 503 || exec.status === 504) {
          return Response.json(jsonRpcError(rpc.id, -32001, exec.message, { code: exec.code }), {
            status: 503,
            headers,
          });
        }
        return Response.json(
          jsonRpcResult(rpc.id, {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ ok: false, code: exec.code, message: exec.message }) }],
          }),
          { status: 200, headers },
        );
      }

      return Response.json(
        jsonRpcResult(rpc.id, {
          content: [{ type: 'text', text: JSON.stringify(exec.result) }],
          structuredContent: exec.result,
        }),
        { status: 200, headers: baseHeaders },
      );
    }

    return Response.json(jsonRpcError(rpc.id, -32601, `Method not found: ${rpc.method}`), {
      status: 200,
      headers: baseHeaders,
    });
  }

  // ---------------------------------------------------------------------------
  // OpenAPI 3.1 REST Facade (/api/v1/ext/*) — Meta Muse & Scriptable Bots
  // ---------------------------------------------------------------------------
  async handleExtRest(request, url, origin) {
    const auth = await this.authorizeExternal(request, origin, `${origin}/api/v1/ext`);
    if (!auth.ok) {
      return Response.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: auth.error } },
        { status: auth.status, headers: { 'www-authenticate': auth.wwwAuthenticate, ...MCP_CORS_HEADERS } },
      );
    }

    const sub = url.pathname.slice('/api/v1/ext'.length);
    const method = request.method;
    let toolName = null;
    let rawArgs = {};

    if (sub === '/rooms' && method === 'GET') {
      toolName = 'list_rooms';
    } else if (sub === '/session/room' && method === 'POST') {
      const parsed = await this.readJsonBody(request);
      if (!parsed.ok) return Response.json({ ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }, { status: parsed.status, headers: MCP_CORS_HEADERS });
      toolName = 'switch_room';
      rawArgs = parsed.data;
    } else {
      const m = sub.match(/^\/rooms\/([^/]+)(\/.*)?$/);
      if (!m) {
        return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Unknown external REST endpoint' } }, { status: 404, headers: MCP_CORS_HEADERS });
      }
      const alias = decodeURIComponent(m[1]);
      const rest = m[2] || '';

      if (rest === '/status' && method === 'GET') {
        toolName = 'get_room_status';
        rawArgs = { room_alias: alias };
      } else if (rest === '/messages' && method === 'GET') {
        toolName = 'read_messages';
        rawArgs = {
          room_alias: alias,
          limit: Number(url.searchParams.get('limit') || 50),
          ...(url.searchParams.has('since_cursor') ? { since_cursor: Number(url.searchParams.get('since_cursor')) } : {}),
        };
      } else if (rest === '/messages' && method === 'POST') {
        const parsed = await this.readJsonBody(request);
        if (!parsed.ok) return Response.json({ ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }, { status: parsed.status, headers: MCP_CORS_HEADERS });
        toolName = 'send_message';
        rawArgs = { ...parsed.data, room_alias: alias };
      } else if (rest === '/messages/search' && method === 'GET') {
        toolName = 'search_messages';
        rawArgs = {
          room_alias: alias,
          query: url.searchParams.get('q') || '',
          limit: Number(url.searchParams.get('limit') || 25),
        };
      } else if (rest === '/tasks' && method === 'GET') {
        toolName = 'list_tasks';
        rawArgs = { room_alias: alias };
      } else if (rest === '/handoffs' && method === 'POST') {
        const parsed = await this.readJsonBody(request);
        if (!parsed.ok) return Response.json({ ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }, { status: parsed.status, headers: MCP_CORS_HEADERS });
        toolName = 'post_handoff';
        rawArgs = { ...parsed.data, room_alias: alias };
      } else if (rest === '/participants' && method === 'GET') {
        toolName = 'list_participants';
        rawArgs = { room_alias: alias };
      } else if (rest === '/ping' && method === 'GET') {
        toolName = 'ping_daemon';
        rawArgs = { room_alias: alias };
      } else {
        const replyMatch = rest.match(/^\/messages\/([^/]+)\/reply$/);
        const claimMatch = rest.match(/^\/tasks\/([^/]+)\/claim$/);
        const statusMatch = rest.match(/^\/tasks\/([^/]+)\/status$/);
        if (replyMatch && method === 'POST') {
          const parsed = await this.readJsonBody(request);
          if (!parsed.ok) return Response.json({ ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }, { status: parsed.status, headers: MCP_CORS_HEADERS });
          toolName = 'reply_in_thread';
          rawArgs = { ...parsed.data, room_alias: alias, message_id: decodeURIComponent(replyMatch[1]) };
        } else if (claimMatch && method === 'POST') {
          const parsed = await this.readJsonBody(request);
          if (!parsed.ok) return Response.json({ ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }, { status: parsed.status, headers: MCP_CORS_HEADERS });
          toolName = 'claim_task';
          rawArgs = { ...parsed.data, room_alias: alias, task_id: decodeURIComponent(claimMatch[1]) };
        } else if (statusMatch && method === 'POST') {
          const parsed = await this.readJsonBody(request);
          if (!parsed.ok) return Response.json({ ok: false, error: { code: 'BAD_REQUEST', message: parsed.error } }, { status: parsed.status, headers: MCP_CORS_HEADERS });
          toolName = 'release_or_complete_task';
          rawArgs = { ...parsed.data, room_alias: alias, task_id: decodeURIComponent(statusMatch[1]) };
        }
      }
    }

    if (!toolName) {
      return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Endpoint not found' } }, { status: 404, headers: MCP_CORS_HEADERS });
    }

    const exec = await this.executeExternalTool(auth.grant, toolName, rawArgs, origin);
    const headers = { ...MCP_CORS_HEADERS };
    if (exec.wwwAuthenticate) headers['www-authenticate'] = exec.wwwAuthenticate;
    if (exec.retryAfter) headers['retry-after'] = String(exec.retryAfter);

    if (!exec.ok) {
      return Response.json(
        { ok: false, error: { code: exec.code || 'ERROR', message: exec.message } },
        { status: exec.status || 500, headers },
      );
    }
    return Response.json({ ok: true, data: exec.result }, { status: 200, headers });
  }

  // ---------------------------------------------------------------------------
  // Authenticated Cloud Workspace PWA Management (/cloud/*)
  // Called exclusively by worker/index.mjs after verifying signed ar_session.
  // ---------------------------------------------------------------------------
  async handleCloudSessionRoute(request, url, origin) {
    if (request.headers.get('x-cloud-auth') !== 'session') {
      return Response.json({ ok: false, error: 'Session authentication required' }, { status: 401 });
    }
    const cloudUser = String(request.headers.get('x-cloud-user') || this.tenantId || 'owner').slice(0, 64);
    const sub = url.pathname.slice('/cloud'.length);
    const method = request.method;
    const cipher = this.getCipher();

    // GET /cloud/overview — machines, rooms (local + shared), grants, active pairings, recent audit
    if (sub === '/overview' && method === 'GET') {
      const onlineMachines = this.listOnlineMachineIds();
      const rawMachines = this.sql
        .exec(`SELECT machine_id, hostname, platform, last_seen_at, created_at FROM machines ORDER BY last_seen_at DESC LIMIT 50`)
        .toArray();
      const machines = [];
      for (const m of rawMachines) {
        machines.push({
          machine_id: m.machine_id,
          hostname: (await cipher.decrypt(m.hostname)) || m.machine_id,
          platform: m.platform,
          online: onlineMachines.has(m.machine_id),
          last_seen_at: m.last_seen_at,
          created_at: m.created_at,
        });
      }

      const rawRooms = this.sql
        .exec(`SELECT room_alias, machine_id, display_name, mode, team_room_key, live_agents, messages_count, updated_at FROM rooms_cache ORDER BY updated_at DESC LIMIT 100`)
        .toArray();
      const rooms = [];
      for (const r of rawRooms) {
        let teamId = null;
        if (r.team_room_key && r.team_room_key.startsWith('t:')) {
          const parts = r.team_room_key.split(':');
          if (parts.length >= 3) teamId = parts[1];
        }
        rooms.push({
          room_alias: r.room_alias,
          display_name: (await cipher.decrypt(r.display_name)) || r.room_alias,
          mode: r.mode || 'local',
          team_id: teamId,
          team_room_key: r.team_room_key || null,
          machine_id: r.machine_id,
          online: r.mode === 'shared' ? true : onlineMachines.has(r.machine_id),
          live_agents: Number(r.live_agents || 0),
          messages_count: Number(r.messages_count || 0),
          updated_at: r.updated_at,
        });
      }

      const rawGrants = this.sql
        .exec(
          `SELECT grant_id, client_id, client_name, auth_kind, resource, tier, allowed_rooms_json,
                  active_room_alias, expires_at, revoked_at, last_used_at, created_at
           FROM grants ORDER BY created_at DESC LIMIT 100`,
        )
        .toArray();
      const grants = [];
      for (const g of rawGrants) {
        const decName = (await cipher.decrypt(g.client_name)) || g.client_name;
        const decRoomsJson = (await cipher.decrypt(g.allowed_rooms_json)) || '[]';
        grants.push({
          ...g,
          client_name: decName,
          allowed_rooms: JSON.parse(decRoomsJson),
        });
      }

      const nowIso = new Date().toISOString();
      const rawPairings = this.sql
        .exec(
          `SELECT code_id, machine_id, allowed_rooms_json, tier, attempts, expires_at, created_at
           FROM pairing_codes WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 20`,
          nowIso,
        )
        .toArray();
      const pairings = rawPairings.map((p) => ({
        code_id: p.code_id,
        machine_id: p.machine_id,
        allowed_rooms: JSON.parse(p.allowed_rooms_json || '[]'),
        tier: p.tier,
        attempts: p.attempts,
        expires_at: p.expires_at,
        created_at: p.created_at,
      }));

      const rawAudit = this.sql
        .exec(`SELECT id, actor, action, target, details_json, created_at FROM audit_log ORDER BY id DESC LIMIT 25`)
        .toArray();
      const audit = [];
      for (const a of rawAudit) {
        let details = null;
        if (a.details_json) {
          try {
            details = JSON.parse((await cipher.decrypt(a.details_json)) || 'null');
          } catch {
            details = null;
          }
        }
        audit.push({
          id: a.id,
          actor: a.actor,
          action: a.action,
          target: a.target,
          details,
          created_at: a.created_at,
        });
      }

      return Response.json({
        ok: true,
        tenantId: this.tenantId,
        machines,
        rooms,
        grants,
        pairings,
        audit,
      });
    }

    // POST /cloud/pair — mint a 6-char tenant-scoped pairing code from the browser UI
    if (sub === '/pair' && method === 'POST') {
      const parsed = await this.readJsonBody(request);
      if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });

      const rawRooms = Array.isArray(parsed.data.rooms) ? parsed.data.rooms : [];
      const allowedRooms = [...new Set(rawRooms.map(sanitizeRoomAlias).filter(Boolean))];
      if (!allowedRooms.length) {
        const cached = this.sql.exec(`SELECT room_alias FROM rooms_cache ORDER BY updated_at DESC LIMIT 50`).toArray();
        for (const r of cached) allowedRooms.push(r.room_alias);
      }
      if (!allowedRooms.length) {
        return Response.json(
          { ok: false, error: 'Connect a local machine or create a Team Room first (or enter a room alias).' },
          { status: 400 },
        );
      }

      const tier = parsed.data.tier === 'read-only' ? 'read-only' : 'collaborate';
      const shortCode = generatePairingCode();
      const fullCode = isValidTenantId(this.tenantId) ? `${this.tenantId}-${shortCode}` : shortCode;
      const codeHash = await sha256Hex(shortCode);
      const codeId = crypto.randomUUID();
      const now = Date.now();
      const expiresAt = new Date(now + PAIRING_CODE_TTL_MS).toISOString();

      this.sql.exec(
        `INSERT INTO pairing_codes (code_id, code_hash, machine_id, allowed_rooms_json, tier, attempts, expires_at, created_at)
         VALUES (?, ?, 'cloud-ui', ?, ?, 0, ?, ?)`,
        codeId,
        codeHash,
        JSON.stringify(allowedRooms),
        tier,
        expiresAt,
        new Date(now).toISOString(),
      );
      await this.audit(`human:${cloudUser}`, 'pairing_code_created', codeId, { allowedRooms, tier, via: 'cloud-ui' });
      return Response.json({
        ok: true,
        codeId,
        code: fullCode,
        shortCode,
        tenantId: this.tenantId,
        allowedRooms,
        tier,
        expiresAt,
      });
    }

    // POST /cloud/daemon-tokens/register — record a freshly minted owner daemon token hash so machines can rotate seamlessly
    if (sub === '/daemon-tokens/register' && method === 'POST') {
      const parsed = await this.readJsonBody(request);
      if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
      const tokenHash = String(parsed.data.token_hash || '').trim();
      if (!tokenHash || tokenHash.length < 32) {
        return Response.json({ ok: false, error: 'Valid token_hash is required' }, { status: 400 });
      }
      this.sql.exec(
        `INSERT OR REPLACE INTO daemon_tokens (token_hash, created_at) VALUES (?, ?)`,
        tokenHash,
        new Date().toISOString(),
      );
      await this.audit(`human:${cloudUser}`, 'daemon_token_minted', tokenHash.slice(0, 12));
      return Response.json({ ok: true, registered: true });
    }

    // POST /cloud/grants/revoke — revoke an external agent grant from the browser UI
    if (sub === '/grants/revoke' && method === 'POST') {
      const parsed = await this.readJsonBody(request);
      if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
      const grantId = String(parsed.data.grant_id || '').trim();
      if (!grantId) return Response.json({ ok: false, error: 'grant_id required' }, { status: 400 });
      const now = new Date().toISOString();
      this.sql.exec(`UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`, now, grantId);
      this.sql.exec(`UPDATE refresh_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`, now, grantId);
      await this.audit(`human:${cloudUser}`, 'grant_revoked', grantId, { via: 'cloud-ui' });
      return Response.json({ ok: true, revoked: true, grantId });
    }

    // POST /cloud/teams/bind — bind a single Mode 2 shared Team Room into this user's workspace
    if (sub === '/teams/bind' && method === 'POST') {
      const parsed = await this.readJsonBody(request);
      if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
      const alias = sanitizeRoomAlias(parsed.data.room_alias);
      const teamId = sanitizeRoomAlias(parsed.data.team_id);
      if (!alias || !teamId) {
        return Response.json({ ok: false, error: 'Valid room_alias and team_id are required' }, { status: 400 });
      }
      const teamRoomKey = `t:${teamId}:${alias}`;
      const encDisplay = await cipher.encrypt(String(parsed.data.display_name || `${teamId}/${alias}`).slice(0, 80));
      const now = new Date().toISOString();
      this.sql.exec(
        `INSERT INTO rooms_cache (room_alias, machine_id, display_name, mode, team_room_key, live_agents, messages_count, updated_at)
         VALUES (?, 'cloud-team', ?, 'shared', ?, 0, 0, ?)
         ON CONFLICT(room_alias) DO UPDATE SET
           mode = 'shared',
           team_room_key = excluded.team_room_key,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
        alias,
        encDisplay,
        teamRoomKey,
        now,
      );
      await this.audit(`human:${cloudUser}`, 'team_room_bound', alias, { teamRoomKey, role: parsed.data.role || 'member' });
      return Response.json({ ok: true, room_alias: alias, team_id: teamId, mode: 'shared', team_room_key: teamRoomKey });
    }

    // Room-scoped cloud operations: GET /cloud/rooms/:alias/snapshot, POST /cloud/rooms/:alias/messages
    const roomMatch = sub.match(/^\/rooms\/([^/]+)(\/.*)?$/);
    if (roomMatch) {
      const targetAlias = sanitizeRoomAlias(decodeURIComponent(roomMatch[1]));
      const rest = roomMatch[2] || '';
      if (!targetAlias) return Response.json({ ok: false, error: 'Invalid room alias' }, { status: 400 });

      const roomRows = this.sql
        .exec(`SELECT room_alias, machine_id, display_name, mode, team_room_key FROM rooms_cache WHERE room_alias = ?`, targetAlias)
        .toArray();
      if (!roomRows.length) {
        return Response.json({ ok: false, error: `Room '${targetAlias}' is not in your workspace` }, { status: 404 });
      }
      const roomMeta = roomRows[0];
      const displayName = (await cipher.decrypt(roomMeta.display_name)) || targetAlias;
      const humanIdentity = {
        agent_id: `human:${cloudUser}`,
        source: 'cloud_ui',
        trust_level: 'owner',
      };

      const dispatchRoomTool = async (tool, args = {}) => {
        if (roomMeta.mode === 'shared' && roomMeta.team_room_key && this.env?.ROOM_DO) {
          const roomStub = this.env.ROOM_DO.get(this.env.ROOM_DO.idFromName(roomMeta.team_room_key));
          const res = await roomStub.fetch(
            new Request(`${origin}/ext-rpc`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-tenant-id': this.tenantId,
                'x-team-key': roomMeta.team_room_key,
              },
              body: JSON.stringify({ tool, room_alias: targetAlias, args, external_identity: humanIdentity }),
            }),
          );
          return res.json();
        }
        return this.forwardToDaemon(roomMeta.machine_id, {
          tool,
          room_alias: targetAlias,
          args,
          external_identity: humanIdentity,
        });
      };

      if (rest === '/snapshot' && method === 'GET') {
        const [statusRes, partRes, msgRes, taskRes] = await Promise.all([
          dispatchRoomTool('get_room_status'),
          dispatchRoomTool('list_participants'),
          dispatchRoomTool('read_messages', { limit: 60 }),
          dispatchRoomTool('list_tasks'),
        ]);
        const offline = !statusRes.ok && (statusRes.status === 503 || statusRes.code === 'MACHINE_OFFLINE');
        return Response.json({
          ok: true,
          room: {
            room_alias: targetAlias,
            display_name: displayName,
            mode: roomMeta.mode || 'local',
            team_room_key: roomMeta.team_room_key || null,
            machine_id: roomMeta.machine_id,
            online: !offline && statusRes.ok,
          },
          status: statusRes.ok ? statusRes.result : null,
          participants: partRes.ok ? partRes.result?.participants || [] : [],
          messages: msgRes.ok ? msgRes.result?.messages || [] : [],
          tasks: taskRes.ok ? taskRes.result?.tasks || [] : [],
          error: !statusRes.ok ? statusRes.message || 'Room unavailable' : null,
        });
      }

      if (rest === '/messages' && method === 'POST') {
        const parsed = await this.readJsonBody(request);
        if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: parsed.status });
        const body = String(parsed.data.body || '').trim();
        const to = String(parsed.data.to || '*').trim() || '*';
        if (!body) return Response.json({ ok: false, error: 'Message body required' }, { status: 400 });
        const sent = await dispatchRoomTool('send_message', { to, body });
        if (!sent.ok) {
          return Response.json({ ok: false, error: sent.message || 'Send failed', code: sent.code }, { status: sent.status || 500 });
        }
        await this.audit(`human:${cloudUser}`, 'cloud_send_message', targetAlias, { to, mode: roomMeta.mode });
        return Response.json({ ok: true, message: sent.result });
      }
    }

    return Response.json({ ok: false, error: 'Unknown cloud workspace route' }, { status: 404 });
  }
}
