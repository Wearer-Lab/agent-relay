// Cloudflare Durable Object (SQLite + WebSocket Hibernation) implementing
// an always-on, persistent Agent Relay Team Room (Phase 10).
//
// Shares the same normalized SQLite schema and WebSocket event semantics as
// the local Rust `relay-daemon`, so local and cloud agents switch endpoints
// seamlessly without changing coordination logic.

import { sha256Hex, generateToken } from './hub-auth.mjs';
import { TenantCipher } from './hub-crypto.mjs';
import {
  formatWebhookPayload,
  parseWebhookEvents,
  signWebhookRequest,
  validateWebhookUrl,
  webhookBackoffMs,
} from './webhooks.mjs';

export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.initSchema();
  }

  initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        runner TEXT,
        role TEXT NOT NULL DEFAULT 'worker',
        parent_agent_id TEXT,
        state TEXT NOT NULL DEFAULT 'live',
        status TEXT,
        read_through_cursor INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        from_agent TEXT NOT NULL,
        to_target TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        cursor INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        delivered_at TEXT,
        acked_at TEXT,
        PRIMARY KEY (cursor, agent_id)
      );
      CREATE TABLE IF NOT EXISTS claims (
        scope TEXT NOT NULL,
        resource TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        note TEXT,
        claimed_at TEXT NOT NULL,
        PRIMARY KEY (scope, resource)
      );
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        from_agent TEXT NOT NULL,
        to_agent TEXT NOT NULL,
        resources_json TEXT NOT NULL,
        reason TEXT,
        state TEXT NOT NULL DEFAULT 'pending',
        requested_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE TABLE IF NOT EXISTS work_items (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        kind TEXT NOT NULL DEFAULT 'task',
        title TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open',
        owner TEXT,
        branch TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bulletins (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pr_cache (
        pr_number INTEGER PRIMARY KEY,
        branch TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        url TEXT,
        checks_state TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS human_inbox (
        id TEXT PRIMARY KEY,
        from_agent TEXT NOT NULL,
        urgency TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        choices_json TEXT,
        response_text TEXT,
        responded_by TEXT,
        responded_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sandboxes (
        id TEXT PRIMARY KEY,
        spawned_by TEXT NOT NULL,
        tier TEXT NOT NULL,
        instance_type TEXT NOT NULL,
        state TEXT NOT NULL,
        snapshot_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lifo_vfs (
        box_id TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        mode INTEGER NOT NULL DEFAULT 420,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (box_id, path)
      );
      CREATE TABLE IF NOT EXISTS lifo_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        box_id TEXT NOT NULL,
        format TEXT NOT NULL DEFAULT 'lifo-sqlite-json-v1',
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS members (
        tenant_id TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'collaborator',
        display_name TEXT,
        joined_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_invites (
        invite_hash TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'collaborator',
        created_by TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_by TEXT,
        used_at TEXT,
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
      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'generic',
        secret TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '["*"]',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        event TEXT NOT NULL,
        data_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_attempt_at TEXT,
        last_status INTEGER,
        last_error TEXT,
        delivered_at TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  getCipher(request) {
    const teamKey = request.headers.get('x-team-key') || 'default-team';
    return new TenantCipher(this.env?.HUB_KEK, `team:${teamKey}`);
  }

  getMember(tenantId) {
    if (!tenantId) return null;
    const rows = this.sql.exec(`SELECT * FROM members WHERE tenant_id = ?`, tenantId).toArray();
    return rows[0] || null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/ws') && request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      // WebSocket Hibernation: zero duration charges while the room is idle
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === 'POST' && url.pathname.endsWith('/rpc')) {
      const req = await request.json();
      const result = this.handleRpc(req);
      return Response.json(result);
    }

    if (url.pathname.endsWith('/members/init') && request.method === 'POST') {
      return this.handleMembersInit(request);
    }
    if (url.pathname.endsWith('/members/invite') && request.method === 'POST') {
      return this.handleMembersInvite(request);
    }
    if (url.pathname.endsWith('/members/join') && request.method === 'POST') {
      return this.handleMembersJoin(request);
    }
    if (url.pathname.endsWith('/members') && request.method === 'GET') {
      return this.handleMembersList(request);
    }
    if (url.pathname.endsWith('/sync') && request.method === 'POST') {
      return this.handleDeltaSync(request);
    }
    if (url.pathname.endsWith('/ext-rpc') && request.method === 'POST') {
      return this.handleExternalRpc(request);
    }

    if (url.pathname.endsWith('/health')) {
      return Response.json({ ok: true, engine: 'cloudflare-room-do-sqlite' });
    }

    return new Response('Not found', { status: 404 });
  }

  async handleMembersInit(request) {
    const tenantId = request.headers.get('x-tenant-id') || '';
    if (!tenantId) return Response.json({ ok: false, error: 'Missing X-Tenant-Id' }, { status: 401 });
    const existing = this.sql.exec(`SELECT COUNT(*) AS c FROM members`).one();
    if (Number(existing?.c || 0) > 0) {
      const member = this.getMember(tenantId);
      if (!member) {
        return Response.json({ ok: false, error: 'Team room already initialized by another owner' }, { status: 403 });
      }
      return Response.json({ ok: true, member, alreadyInitialized: true });
    }
    const body = await request.json().catch(() => ({}));
    const now = new Date().toISOString();
    const cipher = this.getCipher(request);
    const encName = await cipher.encrypt(String(body.display_name || tenantId));
    this.sql.exec(
      `INSERT INTO members (tenant_id, role, display_name, joined_at) VALUES (?, 'owner', ?, ?)`,
      tenantId,
      encName,
      now,
    );
    this.audit(tenantId, 'team_room_initialized', tenantId);
    return Response.json({ ok: true, member: { tenant_id: tenantId, role: 'owner', joined_at: now } });
  }

  async handleMembersInvite(request) {
    const tenantId = request.headers.get('x-tenant-id') || '';
    const member = this.getMember(tenantId);
    if (!member || member.role !== 'owner') {
      return Response.json({ ok: false, error: 'Only room owners can create invites' }, { status: 403 });
    }
    const body = await request.json().catch(() => ({}));
    const role = ['collaborator', 'observer', 'owner'].includes(body.role) ? body.role : 'collaborator';
    const inviteToken = generateToken('ar_inv');
    const inviteHash = await sha256Hex(inviteToken);
    const now = Date.now();
    const expiresAt = new Date(now + 24 * 60 * 60 * 1000).toISOString();
    this.sql.exec(
      `INSERT INTO team_invites (invite_hash, role, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
      inviteHash,
      role,
      tenantId,
      expiresAt,
      new Date(now).toISOString(),
    );
    this.audit(tenantId, 'team_invite_created', role);
    return Response.json({ ok: true, invite_token: inviteToken, role, expires_at: expiresAt });
  }

  async handleMembersJoin(request) {
    const tenantId = request.headers.get('x-tenant-id') || '';
    if (!tenantId) return Response.json({ ok: false, error: 'Missing X-Tenant-Id' }, { status: 401 });
    const body = await request.json().catch(() => ({}));
    const rawInvite = String(body.invite_token || '').trim();
    if (!rawInvite) return Response.json({ ok: false, error: 'invite_token required' }, { status: 400 });
    const inviteHash = await sha256Hex(rawInvite);
    const rows = this.sql.exec(`SELECT * FROM team_invites WHERE invite_hash = ?`, inviteHash).toArray();
    if (!rows.length) return Response.json({ ok: false, error: 'Invalid invite token' }, { status: 403 });
    const inv = rows[0];
    if (inv.used_at || Date.parse(inv.expires_at) < Date.now()) {
      return Response.json({ ok: false, error: 'Invite token expired or already used' }, { status: 403 });
    }
    const now = new Date().toISOString();
    const cipher = this.getCipher(request);
    const encName = await cipher.encrypt(String(body.display_name || tenantId));
    this.sql.exec(`UPDATE team_invites SET used_by = ?, used_at = ? WHERE invite_hash = ?`, tenantId, now, inviteHash);
    this.sql.exec(
      `INSERT INTO members (tenant_id, role, display_name, joined_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant_id) DO UPDATE SET role = excluded.role`,
      tenantId,
      inv.role,
      encName,
      now,
    );
    this.audit(tenantId, 'team_member_joined', inv.role);
    return Response.json({ ok: true, joined: true, tenant_id: tenantId, role: inv.role });
  }

  async handleMembersList(request) {
    const tenantId = request.headers.get('x-tenant-id') || '';
    if (!this.getMember(tenantId)) {
      return Response.json({ ok: false, error: 'Not a member of this shared team room' }, { status: 403 });
    }
    const cipher = this.getCipher(request);
    const rows = this.sql.exec(`SELECT tenant_id, role, display_name, joined_at FROM members ORDER BY joined_at ASC`).toArray();
    const members = [];
    for (const r of rows) {
      members.push({
        tenant_id: r.tenant_id,
        role: r.role,
        display_name: (await cipher.decrypt(r.display_name)) || r.tenant_id,
        joined_at: r.joined_at,
      });
    }
    return Response.json({ ok: true, members });
  }

  /**
   * Cursor-based delta sync for teammate daemons (NO full DB cloning).
   * Pushes local delta events (encrypted at rest via per-team HKDF AES-256-GCM)
   * and returns ONLY events with `cursor > since_cursor`.
   */
  async handleDeltaSync(request) {
    const tenantId = request.headers.get('x-tenant-id') || '';
    const member = this.getMember(tenantId);
    if (!member) {
      return Response.json({ ok: false, error: 'Forbidden: not a member of this shared team room' }, { status: 403 });
    }
    const body = await request.json().catch(() => ({}));
    const sinceCursor = Math.max(0, Number(body.since_cursor || 0));
    const pushEvents = Array.isArray(body.push_events) ? body.push_events : [];
    const cipher = this.getCipher(request);
    const now = new Date().toISOString();

    if (pushEvents.length && member.role === 'observer') {
      return Response.json({ ok: false, error: 'Observers cannot push write events' }, { status: 403 });
    }

    const accepted = [];
    for (const ev of pushEvents) {
      if (ev.type === 'message') {
        const messageId = String(ev.message_id || crypto.randomUUID());
        const from = String(ev.from || `${tenantId}/agent`).slice(0, 80);
        const to = String(ev.to || '*').slice(0, 80);
        const kind = to === '*' || to === '*all' ? 'broadcast' : 'direct';
        const encBody = await cipher.encrypt(String(ev.body || ''));
        const encSummary = ev.summary ? await cipher.encrypt(String(ev.summary)) : null;
        this.sql.exec(
          `INSERT OR IGNORE INTO messages (message_id, from_agent, to_target, kind, summary, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          messageId,
          from,
          to,
          kind,
          encSummary,
          encBody,
          now,
        );
        const row = this.sql.exec(`SELECT cursor FROM messages WHERE message_id = ?`, messageId).one();
        const cursor = row.cursor;
        accepted.push({ message_id: messageId, cursor });
        this.broadcast({ type: 'delta_message', cursor, message_id: messageId, from, to });
        this.queueWebhookEvent('message', { messageId, cursor, from, to, kind, summary: ev.summary ?? null, body: String(ev.body || ''), source: 'team-sync' });
      }
    }

    const rawDeltas = this.sql
      .exec(
        `SELECT cursor, message_id, from_agent, to_target, kind, summary, body, created_at
         FROM messages WHERE cursor > ? ORDER BY cursor ASC LIMIT 200`,
        sinceCursor,
      )
      .toArray();

    const deltas = [];
    let latestCursor = sinceCursor;
    for (const r of rawDeltas) {
      if (r.cursor > latestCursor) latestCursor = r.cursor;
      deltas.push({
        cursor: r.cursor,
        message_id: r.message_id,
        from: r.from_agent,
        to: r.to_target,
        kind: r.kind,
        summary: r.summary ? await cipher.decrypt(r.summary) : null,
        body: await cipher.decrypt(r.body),
        created_at: r.created_at,
      });
    }

    return Response.json({
      ok: true,
      since_cursor: sinceCursor,
      latest_cursor: latestCursor,
      accepted,
      deltas,
    });
  }

  /**
   * Direct external-agent RPC handler called by HubDO for Mode 2 shared rooms.
   * Works even when the originating user's laptop is offline.
   */
  async handleExternalRpc(request) {
    const tenantId = request.headers.get('x-tenant-id') || '';
    const member = this.getMember(tenantId);
    if (!member) {
      return Response.json(
        { ok: false, status: 403, code: 'TEAM_FORBIDDEN', message: 'Tenant is not a member of this shared team room' },
        { status: 403 },
      );
    }

    const req = await request.json();
    const { tool, room_alias, args = {}, external_identity = {} } = req || {};
    const cipher = this.getCipher(request);
    const now = new Date().toISOString();
    const agentId = external_identity.agent_id || `ext:external:${tenantId.slice(0, 6)}`;

    if (tool === 'ping_daemon') {
      return Response.json({ ok: true, result: { pong: true, room_alias, mode: 'shared', engine: 'room-do' } });
    }
    if (tool === 'get_room_status') {
      const count = this.sql.exec(`SELECT COUNT(*) AS c FROM messages`).one()?.c || 0;
      return Response.json({ ok: true, result: { room_alias, mode: 'shared', online: true, messages: Number(count) } });
    }
    if (tool === 'list_participants') {
      const rows = this.sql.exec(`SELECT agent_id, role, state, updated_at FROM agents ORDER BY updated_at DESC`).toArray();
      return Response.json({ ok: true, result: { room_alias, mode: 'shared', participants: rows } });
    }
    if (tool === 'read_messages') {
      const limit = Math.max(1, Math.min(200, Number(args.limit || 50)));
      const since = Math.max(0, Number(args.since_cursor || 0));
      const rows = this.sql
        .exec(`SELECT cursor, message_id, from_agent, to_target, kind, summary, body, created_at FROM messages WHERE cursor > ? ORDER BY cursor ASC LIMIT ?`, since, limit)
        .toArray();
      const messages = [];
      for (const r of rows) {
        messages.push({
          cursor: r.cursor,
          message_id: r.message_id,
          from: r.from_agent,
          to: r.to_target,
          summary: r.summary ? await cipher.decrypt(r.summary) : null,
          body: await cipher.decrypt(r.body),
          created_at: r.created_at,
        });
      }
      return Response.json({ ok: true, result: { room_alias, mode: 'shared', messages } });
    }
    if (tool === 'search_messages') {
      const q = String(args.query || '').toLowerCase();
      const rows = this.sql.exec(`SELECT cursor, message_id, from_agent, to_target, body, created_at FROM messages ORDER BY cursor DESC LIMIT 200`).toArray();
      const matches = [];
      for (const r of rows) {
        const body = (await cipher.decrypt(r.body)) || '';
        if (body.toLowerCase().includes(q)) {
          matches.push({ cursor: r.cursor, message_id: r.message_id, from: r.from_agent, to: r.to_target, body, created_at: r.created_at });
        }
      }
      return Response.json({ ok: true, result: { room_alias, mode: 'shared', matches } });
    }
    if (tool === 'send_message' || tool === 'reply_in_thread') {
      if (member.role === 'observer') {
        return Response.json({ ok: false, status: 403, code: 'OBSERVER_READ_ONLY', message: 'Observer role cannot write' }, { status: 403 });
      }
      const messageId = String(args.message_id || crypto.randomUUID());
      const to = String(args.to || '*');
      const kind = to === '*' || to === '*all' ? 'broadcast' : 'direct';
      const plainBody = String(args.body || '');
      const encBody = await cipher.encrypt(plainBody);
      this.sql.exec(
        `INSERT OR IGNORE INTO messages (message_id, from_agent, to_target, kind, summary, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        messageId,
        agentId,
        to,
        kind,
        args.summary ? await cipher.encrypt(String(args.summary)) : null,
        encBody,
        now,
      );
      this.sql.exec(
        `INSERT INTO agents (agent_id, runner, role, state, updated_at) VALUES (?, 'external', 'worker', 'live', ?)
         ON CONFLICT(agent_id) DO UPDATE SET state = 'live', updated_at = excluded.updated_at`,
        agentId,
        now,
      );
      const row = this.sql.exec(`SELECT cursor FROM messages WHERE message_id = ?`, messageId).one();
      this.broadcast({ type: 'delta_message', cursor: row.cursor, message_id: messageId, from: agentId, to });
      this.queueWebhookEvent('message', { messageId, cursor: row.cursor, from: agentId, to, kind, summary: args.summary ?? null, body: plainBody, source: 'external', trust_level: 'untrusted_external' });
      return Response.json({
        ok: true,
        result: {
          room_alias,
          mode: 'shared',
          cursor: row.cursor,
          message_id: messageId,
          from: agentId,
          to,
          body: plainBody,
          source: 'external',
          trust_level: 'untrusted_external',
        },
      });
    }
    if (tool === 'list_tasks') {
      const items = this.sql.exec(`SELECT id, parent_id, kind, title, state, owner, branch, updated_at FROM work_items ORDER BY updated_at DESC`).toArray();
      const tasks = [];
      for (const it of items) {
        tasks.push({ ...it, title: (await cipher.decrypt(it.title)) || it.title });
      }
      return Response.json({ ok: true, result: { room_alias, mode: 'shared', tasks } });
    }
    if (tool === 'claim_task') {
      if (member.role === 'observer') {
        return Response.json({ ok: false, status: 403, code: 'OBSERVER_READ_ONLY', message: 'Observer role cannot claim' }, { status: 403 });
      }
      const res = this.handleRpc({ op: 'claim', params: { scope: 'task', resource: args.task_id, agentId, note: args.note } });
      return Response.json(res.ok ? { ok: true, result: { room_alias, task_id: args.task_id, claimed_by: agentId } } : { ok: false, status: 409, code: 'CLAIM_CONFLICT', message: res.error?.message });
    }
    if (tool === 'release_or_complete_task') {
      if (member.role === 'observer') {
        return Response.json({ ok: false, status: 403, code: 'OBSERVER_READ_ONLY', message: 'Observer role cannot update tasks' }, { status: 403 });
      }
      if (args.action === 'complete') {
        this.sql.exec(`UPDATE work_items SET state = 'done', updated_at = ? WHERE id = ?`, now, String(args.task_id || ''));
      } else {
        this.handleRpc({ op: 'release', params: { scope: 'task', resource: args.task_id, agentId } });
      }
      return Response.json({ ok: true, result: { room_alias, task_id: args.task_id, action: args.action, completed: args.action === 'complete' } });
    }
    if (tool === 'post_handoff') {
      if (member.role === 'observer') {
        return Response.json({ ok: false, status: 403, code: 'OBSERVER_READ_ONLY', message: 'Observer role cannot post handoffs' }, { status: 403 });
      }
      const encReason = await cipher.encrypt(String(args.summary || ''));
      const res = this.handleRpc({
        op: 'handoff_request',
        params: { from: agentId, to: args.to_agent || 'local-captain', resources: [], reason: encReason },
      });
      return Response.json({ ok: true, result: { room_alias, handoff_id: res.result?.id, from: agentId, to: args.to_agent, summary: args.summary, source: 'external' } });
    }

    return Response.json({ ok: false, status: 400, code: 'UNKNOWN_TOOL', message: `Unsupported shared tool: ${tool}` }, { status: 400 });
  }

  async webSocketMessage(ws, raw) {
    try {
      const req = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
      const res = this.handleRpc(req);
      ws.send(JSON.stringify(res));
    } catch (err) {
      ws.send(JSON.stringify({ ok: false, error: { code: 'BAD_JSON', message: String(err) } }));
    }
  }

  broadcast(event) {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // Stale socket cleaned up by runtime
      }
    }
  }

  queueWebhookEvent(event, data = {}) {
    const webhooks = this.sql.exec(`SELECT * FROM webhooks WHERE active = 1`).toArray();
    if (!webhooks.length) return 0;
    const now = new Date().toISOString();
    let queued = 0;
    for (const webhook of webhooks) {
      let events = ['*'];
      try { events = parseWebhookEvents(JSON.parse(webhook.events_json || '["*"]')); } catch { events = ['*']; }
      const matches = events.includes('*') || events.includes(event) ||
        events.some((item) => item.endsWith(':*') && event.startsWith(item.slice(0, -1)));
      if (!matches) continue;
      this.sql.exec(
        `INSERT INTO webhook_deliveries (id, webhook_id, event, data_json, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
        crypto.randomUUID(),
        webhook.id,
        event,
        JSON.stringify(data || {}),
        now,
        now,
      );
      queued += 1;
    }
    if (queued > 0) this.scheduleWebhookFlush();
    return queued;
  }

  scheduleWebhookFlush() {
    if (this._webhookFlushPromise) return this._webhookFlushPromise;
    const task = this._flushWebhookDeliveries(Date.now());
    this._webhookFlushPromise = task;
    const settled = task.finally(() => {
      if (this._webhookFlushPromise === task) this._webhookFlushPromise = null;
    });
    settled.catch(() => {});
    if (this.ctx && typeof this.ctx.waitUntil === 'function') this.ctx.waitUntil(settled);
    return settled;
  }

  async flushWebhookDeliveries(nowMs = Date.now()) {
    if (this._webhookFlushPromise) return this._webhookFlushPromise;
    const task = this._flushWebhookDeliveries(nowMs);
    this._webhookFlushPromise = task;
    try {
      return await task;
    } finally {
      if (this._webhookFlushPromise === task) this._webhookFlushPromise = null;
    }
  }

  async _flushWebhookDeliveries(nowMs) {
    const nowIso = new Date(nowMs).toISOString();
    const due = this.sql.exec(
      `SELECT * FROM webhook_deliveries WHERE delivered_at IS NULL ORDER BY created_at ASC`,
    ).toArray().filter((row) => Date.parse(row.next_attempt_at) <= nowMs).slice(0, 20);
    let delivered = 0;
    let retried = 0;
    const fetchFn = typeof this.env?.FETCH_FN === 'function' ? this.env.FETCH_FN : fetch;
    for (const delivery of due) {
      const webhook = this.sql.exec(`SELECT * FROM webhooks WHERE id = ?`, delivery.webhook_id).toArray()[0];
      if (!webhook || !webhook.active) {
        this.sql.exec(`DELETE FROM webhook_deliveries WHERE id = ?`, delivery.id);
        continue;
      }
      let data = {};
      try { data = JSON.parse(delivery.data_json || '{}'); } catch { data = {}; }
      const timestamp = String(Math.floor(nowMs / 1000));
      const payload = formatWebhookPayload(webhook.kind, delivery.event, data, {
        deliveryId: delivery.id,
        timestamp,
      });
      const body = JSON.stringify(payload);
      const signature = await signWebhookRequest(webhook.secret, timestamp, body);
      let ok = false;
      let status = null;
      let errorMessage = null;
      try {
        const response = await fetchFn(webhook.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'agent-relay-webhook/2.1.1',
            'x-agent-relay-event': delivery.event,
            'x-agent-relay-delivery': delivery.id,
            'x-agent-relay-timestamp': timestamp,
            'x-agent-relay-signature': signature,
          },
          body,
        });
        status = Number.isInteger(response?.status) ? response.status : null;
        ok = Boolean(response?.ok ?? (status !== null && status >= 200 && status < 300));
        if (!ok) errorMessage = `HTTP ${status ?? 'error'}`;
      } catch (error) {
        errorMessage = String(error?.message || error);
      }
      if (ok) {
        this.sql.exec(
          `UPDATE webhook_deliveries
           SET delivered_at = ?, attempts = attempts + 1, last_attempt_at = ?, last_status = ?, last_error = NULL
           WHERE id = ?`,
          nowIso,
          nowIso,
          status,
          delivery.id,
        );
        this.audit('webhook', 'webhook_delivered', delivery.id, { webhookId: webhook.id, event: delivery.event, status });
        delivered += 1;
      } else {
        const attempts = Number(delivery.attempts || 0) + 1;
        const delay = webhookBackoffMs(
          attempts,
          Number(this.env?.WEBHOOK_RETRY_BASE_MS || 1000),
          Number(this.env?.WEBHOOK_RETRY_MAX_MS || 300000),
        );
        const nextAttemptAt = new Date(nowMs + delay).toISOString();
        this.sql.exec(
          `UPDATE webhook_deliveries
           SET attempts = ?, last_attempt_at = ?, next_attempt_at = ?, last_status = ?, last_error = ?
           WHERE id = ?`,
          attempts,
          nowIso,
          nextAttemptAt,
          status,
          errorMessage,
          delivery.id,
        );
        this.audit('webhook', 'webhook_retry_scheduled', delivery.id, {
          webhookId: webhook.id,
          event: delivery.event,
          attempts,
          nextAttemptAt,
          error: errorMessage,
        });
        retried += 1;
      }
    }
    const pending = this.sql.exec(
      `SELECT next_attempt_at FROM webhook_deliveries WHERE delivered_at IS NULL ORDER BY next_attempt_at ASC LIMIT 1`,
    ).toArray();
    if (pending.length && this.ctx?.storage?.setAlarm) {
      await this.ctx.storage.setAlarm(Date.parse(pending[0].next_attempt_at));
    }
    return { processed: due.length, delivered, retried };
  }

  async alarm() {
    await this.flushWebhookDeliveries();
  }

  audit(actor, action, target, details = null) {
    this.sql.exec(
      `INSERT INTO audit_log (actor, action, target, details_json, created_at) VALUES (?, ?, ?, ?, ?)`,
      actor,
      action,
      target,
      details ? JSON.stringify(details) : null,
      new Date().toISOString(),
    );
  }

  handleRpc(req) {
    const now = new Date().toISOString();
    const { op, params = {} } = req || {};

    switch (op) {
      case 'register': {
        const agentId = String(params.agentId || '').trim();
        if (!agentId) return { ok: false, error: { code: 'INVALID_INPUT', message: 'agentId required' } };
        this.sql.exec(
          `INSERT INTO agents (agent_id, runner, role, parent_agent_id, state, status, updated_at)
           VALUES (?, ?, ?, ?, 'live', ?, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             runner = COALESCE(excluded.runner, agents.runner),
             role = excluded.role,
             parent_agent_id = COALESCE(excluded.parent_agent_id, agents.parent_agent_id),
             state = 'live',
             status = COALESCE(excluded.status, agents.status),
             updated_at = excluded.updated_at`,
          agentId,
          params.runner ?? null,
          params.role ?? 'worker',
          params.parentAgentId ?? null,
          params.status ?? null,
          now,
        );
        this.broadcast({ type: 'agent_updated', agent_id: agentId, state: 'live', role: params.role ?? 'worker' });
        return { ok: true, result: { agentId, state: 'live' } };
      }

      case 'agents': {
        const rows = this.sql.exec(
          `SELECT agent_id, runner, role, parent_agent_id, state, status, read_through_cursor, updated_at
           FROM agents ORDER BY updated_at DESC`,
        ).toArray();
        return { ok: true, result: { agents: rows } };
      }

      case 'send': {
        const from = String(params.from || 'unknown');
        const to = String(params.to || '*');
        const body = String(params.body || '');
        const messageId = String(params.messageId || crypto.randomUUID());
        const kind = to === '*' || to === '*all' ? 'broadcast' : 'direct';

        this.sql.exec(
          `INSERT OR IGNORE INTO messages (message_id, from_agent, to_target, kind, summary, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          messageId,
          from,
          to,
          kind,
          params.summary ?? null,
          body,
          now,
        );
        const row = this.sql.exec(`SELECT cursor FROM messages WHERE message_id = ?`, messageId).one();
        const cursor = row.cursor;

        if (kind === 'direct') {
          this.sql.exec(`INSERT OR IGNORE INTO deliveries (cursor, agent_id) VALUES (?, ?)`, cursor, to);
        } else {
          this.sql.exec(
            `INSERT OR IGNORE INTO deliveries (cursor, agent_id)
             SELECT ?, agent_id FROM agents WHERE state = 'live' AND agent_id != ?`,
            cursor,
            from,
          );
        }
        this.broadcast({ type: 'message_created', cursor, from, to });
        this.queueWebhookEvent('message', { messageId, cursor, from, to, kind, summary: params.summary ?? null, body });
        return { ok: true, result: { cursor, messageId, from, to } };
      }

      case 'inbox': {
        const agentId = String(params.agentId || '').trim();
        if (!agentId) return { ok: false, error: { code: 'INVALID_INPUT', message: 'agentId required' } };
        const limit = Math.max(1, Math.min(500, Number(params.limit || 50)));
        const rows = this.sql.exec(
          `SELECT m.cursor, m.message_id, m.from_agent, m.to_target, m.kind, m.summary, m.body, m.created_at
           FROM deliveries d JOIN messages m ON m.cursor = d.cursor
           WHERE d.agent_id = ? AND d.acked_at IS NULL
           ORDER BY m.cursor ASC LIMIT ?`,
          agentId,
          limit,
        ).toArray();
        for (const r of rows) {
          this.sql.exec(
            `UPDATE deliveries SET delivered_at = COALESCE(delivered_at, ?) WHERE cursor = ? AND agent_id = ?`,
            now,
            r.cursor,
            agentId,
          );
        }
        return { ok: true, result: { messages: rows } };
      }

      case 'ack': {
        const agentId = String(params.agentId || '').trim();
        if (!agentId) return { ok: false, error: { code: 'INVALID_INPUT', message: 'agentId required' } };
        const through = Number(params.through ?? Number.MAX_SAFE_INTEGER);
        const before = this.sql.exec(
          `SELECT COUNT(*) AS c FROM deliveries WHERE agent_id = ? AND cursor <= ? AND acked_at IS NULL`,
          agentId,
          through,
        ).one().c;
        this.sql.exec(
          `UPDATE deliveries SET delivered_at = COALESCE(delivered_at, ?), acked_at = ?
           WHERE agent_id = ? AND cursor <= ? AND acked_at IS NULL`,
          now,
          now,
          agentId,
          through,
        );
        this.sql.exec(
          `UPDATE agents SET read_through_cursor = MAX(read_through_cursor, ?), updated_at = ? WHERE agent_id = ?`,
          through,
          now,
          agentId,
        );
        this.broadcast({ type: 'message_acked', agent_id: agentId, cursor: through });
        return { ok: true, result: { acked: before, through } };
      }

      case 'pending': {
        const byRecipient = this.sql.exec(
          `SELECT agent_id AS key, COUNT(*) AS count FROM deliveries WHERE acked_at IS NULL GROUP BY agent_id`,
        ).toArray();
        const bySender = this.sql.exec(
          `SELECT m.from_agent AS key, COUNT(*) AS count
           FROM deliveries d JOIN messages m ON m.cursor = d.cursor
           WHERE d.acked_at IS NULL GROUP BY m.from_agent`,
        ).toArray();
        const total = byRecipient.reduce((acc, r) => acc + Number(r.count || 0), 0);
        return { ok: true, result: { total, byRecipient, bySender } };
      }

      case 'claim': {
        const scope = String(params.scope || 'project');
        const resource = String(params.resource || '').replace(/^\.\//, '').replace(/\/+$/, '') || '.';
        const agentId = String(params.agentId || '');
        const existing = this.sql.exec(`SELECT agent_id FROM claims WHERE scope = ? AND resource = ?`, scope, resource).toArray();
        if (existing.length && existing[0].agent_id !== agentId) {
          return {
            ok: false,
            error: { code: 'CLAIM_CONFLICT', message: `held by ${existing[0].agent_id}`, holder: existing[0].agent_id },
          };
        }
        this.sql.exec(
          `INSERT INTO claims (scope, resource, agent_id, note, claimed_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(scope, resource) DO UPDATE SET note = excluded.note, claimed_at = excluded.claimed_at`,
          scope,
          resource,
          agentId,
          params.note ?? null,
          now,
        );
        this.audit(agentId, 'claim', `${scope}:${resource}`);
        this.broadcast({ type: 'claim_changed', scope, resource, agent_id: agentId });
        this.queueWebhookEvent('claim', { agentId, scope, resource, note: params.note ?? null });
        return { ok: true, result: { scope, resource, agentId } };
      }

      case 'release': {
        const scope = String(params.scope || 'project');
        const resource = String(params.resource || '').replace(/^\.\//, '').replace(/\/+$/, '') || '.';
        const agentId = String(params.agentId || '');
        const force = Boolean(params.force);
        const existing = this.sql.exec(`SELECT agent_id FROM claims WHERE scope = ? AND resource = ?`, scope, resource).toArray();
        if (!existing.length) {
          return { ok: true, result: { released: false } };
        }
        if (existing[0].agent_id !== agentId && !force) {
          return {
            ok: false,
            error: { code: 'CLAIM_CONFLICT', message: `held by ${existing[0].agent_id}` },
          };
        }
        this.sql.exec(`DELETE FROM claims WHERE scope = ? AND resource = ?`, scope, resource);
        this.audit(agentId || 'system', force ? 'force_release' : 'release', `${scope}:${resource}`, { previousHolder: existing[0].agent_id });
        this.broadcast({ type: 'claim_changed', scope, resource, agent_id: null });
        this.queueWebhookEvent('claim_released', { agentId: agentId || existing[0].agent_id, scope, resource, force });
        return { ok: true, result: { released: true, scope, resource } };
      }

      case 'handoff_request': {
        const from = String(params.from || '').trim();
        const to = String(params.to || '').trim();
        const resources = Array.isArray(params.resources) ? params.resources.map(String) : [];
        if (!from || !to) return { ok: false, error: { code: 'INVALID_INPUT', message: 'from and to required' } };
        const id = crypto.randomUUID();
        this.sql.exec(
          `INSERT INTO handoffs (id, from_agent, to_agent, resources_json, reason, state, requested_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          id,
          from,
          to,
          JSON.stringify(resources),
          params.reason ?? null,
          now,
        );
        this.audit(from, 'handoff_request', id, { to, resources });
        this.broadcast({ type: 'handoff_requested', id, from, to, resources });
        this.queueWebhookEvent('handoff_request', { id, from, to, resources, reason: params.reason ?? null });
        return { ok: true, result: { id, from, to, resources, state: 'pending' } };
      }

      case 'handoff_respond': {
        const id = String(params.id || '');
        const responder = String(params.responder || '');
        const accept = Boolean(params.accept);
        const rows = this.sql.exec(`SELECT * FROM handoffs WHERE id = ? AND state = 'pending'`, id).toArray();
        if (!rows.length) {
          return { ok: false, error: { code: 'NOT_FOUND', message: 'pending handoff not found' } };
        }
        const h = rows[0];
        if (h.to_agent !== responder) {
          return { ok: false, error: { code: 'UNAUTHORIZED', message: `only recipient '${h.to_agent}' can respond` } };
        }
        const nextState = accept ? 'accepted' : 'rejected';
        this.sql.exec(`UPDATE handoffs SET state = ?, resolved_at = ? WHERE id = ?`, nextState, now, id);
        if (accept) {
          const resources = JSON.parse(h.resources_json || '[]');
          for (const res of resources) {
            this.sql.exec(
              `UPDATE claims SET agent_id = ?, claimed_at = ? WHERE resource = ? AND agent_id = ?`,
              responder,
              now,
              res,
              h.from_agent,
            );
          }
        }
        this.audit(responder, `handoff_${nextState}`, id);
        this.broadcast({ type: 'handoff_responded', id, responder, state: nextState });
        this.queueWebhookEvent('handoff_response', { id, responder, state: nextState, from: h.from_agent, to: h.to_agent });
        return { ok: true, result: { id, state: nextState } };
      }

      case 'work_upsert': {
        const id = String(params.id || `w-${crypto.randomUUID().slice(0, 8)}`);
        this.sql.exec(
          `INSERT INTO work_items (id, parent_id, kind, title, state, owner, branch, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             parent_id = COALESCE(excluded.parent_id, work_items.parent_id),
             kind = excluded.kind,
             title = excluded.title,
             state = excluded.state,
             owner = COALESCE(excluded.owner, work_items.owner),
             branch = COALESCE(excluded.branch, work_items.branch),
             updated_at = excluded.updated_at`,
          id,
          params.parentId ?? null,
          String(params.kind || 'task'),
          String(params.title || 'Untitled'),
          String(params.state || 'open'),
          params.owner ?? null,
          params.branch ?? null,
          now,
        );
        return { ok: true, result: { id } };
      }

      case 'work_list': {
        const items = this.sql.exec(`SELECT * FROM work_items ORDER BY updated_at DESC`).toArray();
        return { ok: true, result: { items } };
      }

      case 'work_complete': {
        const id = String(params.id || '');
        this.sql.exec(`UPDATE work_items SET state = 'done', updated_at = ? WHERE id = ?`, now, id);
        return { ok: true, result: { id, completed: true } };
      }

      case 'bulletin_set': {
        const author = String(params.author || 'captain');
        const body = String(params.body || '');
        this.sql.exec(
          `INSERT INTO bulletins (id, author, body, updated_at) VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET author = excluded.author, body = excluded.body, updated_at = excluded.updated_at`,
          author,
          body,
          now,
        );
        return { ok: true, result: { author, body, updatedAt: now } };
      }

      case 'bulletin_get': {
        const rows = this.sql.exec(`SELECT author, body, updated_at FROM bulletins WHERE id = 1`).toArray();
        return { ok: true, result: { bulletin: rows[0] || null } };
      }

      case 'pr_cache_set': {
        const prNumber = Number(params.prNumber || 0);
        if (!prNumber) return { ok: false, error: { code: 'INVALID_INPUT', message: 'prNumber required' } };
        this.sql.exec(
          `INSERT INTO pr_cache (pr_number, branch, title, state, url, checks_state, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(pr_number) DO UPDATE SET
             branch = excluded.branch, title = excluded.title, state = excluded.state,
             url = COALESCE(excluded.url, pr_cache.url),
             checks_state = COALESCE(excluded.checks_state, pr_cache.checks_state),
             updated_at = excluded.updated_at`,
          prNumber,
          String(params.branch || 'main'),
          String(params.title || ''),
          String(params.state || 'open'),
          params.url ?? null,
          params.checksState ?? null,
          now,
        );
        return { ok: true, result: { prNumber, cached: true } };
      }

      case 'pr_cache_list': {
        const prs = this.sql.exec(`SELECT * FROM pr_cache ORDER BY pr_number DESC`).toArray();
        return { ok: true, result: { prs } };
      }

      case 'ask_human': {
        const id = crypto.randomUUID();
        this.sql.exec(
          `INSERT INTO human_inbox (id, from_agent, urgency, title, body, choices_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          id,
          String(params.from || 'captain'),
          String(params.urgency || 'decision'),
          String(params.title || 'Action needed'),
          String(params.body || ''),
          JSON.stringify(params.choices || []),
          now,
        );
        this.broadcast({ type: 'human_escalation_created', id, from_agent: params.from, urgency: params.urgency, title: params.title });
        this.queueWebhookEvent('human_escalation', { id, from: params.from || 'captain', urgency: params.urgency || 'decision', title: params.title || 'Action needed', body: params.body || '' });
        return { ok: true, result: { id } };
      }

      case 'webhook_set':
      case 'webhook_register': {
        const checked = validateWebhookUrl(params.url);
        if (!checked.ok) return { ok: false, error: { code: 'INVALID_INPUT', message: checked.error } };
        const id = String(params.id || `wh-${crypto.randomUUID().slice(0, 8)}`);
        const kind = ['slack', 'generic'].includes(params.kind) ? params.kind : (checked.url.includes('hooks.slack.com') ? 'slack' : 'generic');
        const secret = String(params.secret || crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')).slice(0, 128);
        const events = parseWebhookEvents(params.events);
        const active = params.active === undefined ? 1 : (params.active ? 1 : 0);
        this.sql.exec(
          `INSERT INTO webhooks (id, url, kind, secret, events_json, active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             url = excluded.url, kind = excluded.kind, secret = excluded.secret,
             events_json = excluded.events_json, active = excluded.active, updated_at = excluded.updated_at`,
          id,
          checked.url,
          kind,
          secret,
          JSON.stringify(events),
          active,
          now,
          now,
        );
        const actor = String(params.actor || params.agentId || 'owner');
        this.audit(actor, 'webhook_set', id, { kind, events, active: Boolean(active), url: checked.url });
        return { ok: true, result: { id, url: checked.url, kind, events, active: Boolean(active), secret, hasSecret: true } };
      }

      case 'webhook_list': {
        const rows = this.sql.exec(`SELECT id, url, kind, events_json, active, created_at, updated_at FROM webhooks ORDER BY created_at ASC`).toArray();
        const webhooks = rows.map((row) => {
          let events = ['*'];
          try { events = parseWebhookEvents(JSON.parse(row.events_json || '["*"]')); } catch { events = ['*']; }
          return {
            id: row.id,
            url: row.url,
            kind: row.kind,
            events,
            active: Boolean(row.active),
            created_at: row.created_at,
            updated_at: row.updated_at,
          };
        });
        return { ok: true, result: { webhooks } };
      }

      case 'webhook_delete': {
        const id = String(params.id || '');
        if (!id) return { ok: false, error: { code: 'INVALID_INPUT', message: 'id required' } };
        this.sql.exec(`DELETE FROM webhooks WHERE id = ?`, id);
        this.sql.exec(`DELETE FROM webhook_deliveries WHERE webhook_id = ?`, id);
        this.audit(String(params.actor || params.agentId || 'owner'), 'webhook_delete', id);
        return { ok: true, result: { id, deleted: true } };
      }

      case 'webhook_deliveries': {
        const webhookId = params.webhookId ? String(params.webhookId) : '';
        const rows = webhookId
          ? this.sql.exec(`SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT 100`, webhookId).toArray()
          : this.sql.exec(`SELECT * FROM webhook_deliveries ORDER BY created_at DESC LIMIT 100`).toArray();
        return { ok: true, result: { deliveries: rows } };
      }

      case 'sandbox_upsert': {
        const id = String(params.id || `sbx-${crypto.randomUUID().slice(0, 8)}`);
        this.sql.exec(
          `INSERT INTO sandboxes (id, spawned_by, tier, instance_type, state, snapshot_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             state = excluded.state,
             snapshot_id = COALESCE(excluded.snapshot_id, sandboxes.snapshot_id),
             updated_at = excluded.updated_at`,
          id,
          String(params.spawnedBy || 'captain'),
          String(params.tier || 'cloudflare-container'),
          String(params.instanceType || 'standard-1'),
          String(params.state || 'running'),
          params.snapshotId ?? null,
          now,
        );
        this.audit(String(params.spawnedBy || 'captain'), 'sandbox_upsert', id, { state: params.state, snapshotId: params.snapshotId });
        this.broadcast({ type: 'sandbox_updated', sandbox_id: id, state: params.state || 'running' });
        return { ok: true, result: { id, state: params.state || 'running' } };
      }

      case 'lifo_exec': {
        // Experimental SQLite key-value file bridge. This is NOT a QuickJS/Wasm
        // sandbox runtime and does not execute commands; it only reads/writes/
        // lists rows in lifo_vfs. A production Lifo runtime is not bundled.
        const boxId = String(params.boxId || 'default');
        const action = String(params.action || 'ls');
        if (action === 'writeFile') {
          const path = String(params.path || '').trim();
          if (!path) return { ok: false, error: { code: 'INVALID_INPUT', message: 'path required' } };
          this.sql.exec(
            `INSERT INTO lifo_vfs (box_id, path, content, mode, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(box_id, path) DO UPDATE SET content = excluded.content, mode = excluded.mode, updated_at = excluded.updated_at`,
            boxId,
            path,
            String(params.content ?? ''),
            Number(params.mode ?? 420),
            now,
          );
          return { ok: true, result: { boxId, path, written: true } };
        }
        if (action === 'readFile') {
          const path = String(params.path || '').trim();
          const rows = this.sql.exec(`SELECT content, mode, updated_at FROM lifo_vfs WHERE box_id = ? AND path = ?`, boxId, path).toArray();
          if (!rows.length) return { ok: false, error: { code: 'ENOENT', message: `file not found: ${path}` } };
          return { ok: true, result: { boxId, path, content: rows[0].content, mode: rows[0].mode } };
        }
        if (action === 'rm') {
          const path = String(params.path || '').trim();
          this.sql.exec(`DELETE FROM lifo_vfs WHERE box_id = ? AND path = ?`, boxId, path);
          return { ok: true, result: { boxId, path, removed: true } };
        }
        const files = this.sql.exec(`SELECT path, mode, updated_at FROM lifo_vfs WHERE box_id = ? ORDER BY path ASC`, boxId).toArray();
        return { ok: true, result: { boxId, runtime: 'lifo-sqlite-vfs', experimental: true, note: 'SQLite key-value VFS only; no QuickJS/Wasm command execution is bundled', files } };
      }

      case 'lifo_snapshot': {
        const boxId = String(params.boxId || 'default');
        const files = this.sql.exec(`SELECT path, content, mode FROM lifo_vfs WHERE box_id = ? ORDER BY path ASC`, boxId).toArray();
        const snapshotId = String(params.snapshotId || `lifo-do-snap-${crypto.randomUUID().slice(0, 8)}`);
        const payload = JSON.stringify({ format: 'lifo-sqlite-json-v1', boxId, files });
        this.sql.exec(
          `INSERT INTO lifo_snapshots (snapshot_id, box_id, format, payload_json, created_at) VALUES (?, ?, 'lifo-sqlite-json-v1', ?, ?)`,
          snapshotId,
          boxId,
          payload,
          now,
        );
        this.audit(String(params.actor || 'captain'), 'lifo_snapshot', snapshotId, { boxId, fileCount: files.length });
        return { ok: true, result: { snapshotId, boxId, format: 'lifo-sqlite-json-v1', fileCount: files.length, experimental: true, note: 'SQLite JSON snapshot; real tar.gz export requires an optional Lifo runtime' } };
      }

      case 'lifo_restore': {
        const snapshotId = String(params.snapshotId || '');
        const targetBoxId = String(params.targetBoxId || params.boxId || 'default');
        const rows = this.sql.exec(`SELECT payload_json FROM lifo_snapshots WHERE snapshot_id = ?`, snapshotId).toArray();
        if (!rows.length) return { ok: false, error: { code: 'NOT_FOUND', message: `snapshot not found: ${snapshotId}` } };
        const parsed = JSON.parse(rows[0].payload_json || '{"files":[]}');
        for (const f of parsed.files || []) {
          this.sql.exec(
            `INSERT INTO lifo_vfs (box_id, path, content, mode, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(box_id, path) DO UPDATE SET content = excluded.content, mode = excluded.mode, updated_at = excluded.updated_at`,
            targetBoxId,
            f.path,
            f.content,
            Number(f.mode ?? 420),
            now,
          );
        }
        return { ok: true, result: { snapshotId, targetBoxId, restoredFiles: (parsed.files || []).length } };
      }

      case 'sandbox_fork': {
        const parentSnapshotId = String(params.snapshotId || '');
        const childIds = Array.isArray(params.childSandboxIds) ? params.childSandboxIds.map(String) : [];
        const tier = String(params.tier || 'unkernel-wasm');
        const spawnedBy = String(params.spawnedBy || 'captain');
        if (!parentSnapshotId || !childIds.length) {
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'snapshotId and childSandboxIds required' } };
        }
        for (const cid of childIds) {
          this.sql.exec(
            `INSERT INTO sandboxes (id, spawned_by, tier, instance_type, state, snapshot_id, updated_at)
             VALUES (?, ?, ?, 'cow-fork', 'running', ?, ?)
             ON CONFLICT(id) DO UPDATE SET state = 'running', snapshot_id = excluded.snapshot_id, updated_at = excluded.updated_at`,
            cid,
            spawnedBy,
            tier,
            parentSnapshotId,
            now,
          );
        }
        this.audit(spawnedBy, 'sandbox_fork', parentSnapshotId, { tier, childIds });
        this.broadcast({ type: 'sandbox_forked', snapshot_id: parentSnapshotId, tier, children: childIds });
        return { ok: true, result: { snapshotId: parentSnapshotId, tier, forkedCount: childIds.length, children: childIds } };
      }

      default:
        return { ok: false, error: { code: 'UNKNOWN_OP', message: `Unsupported op: ${op}` } };
    }
  }
}
