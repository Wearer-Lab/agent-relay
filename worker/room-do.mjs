// Cloudflare Durable Object (SQLite + WebSocket Hibernation) implementing
// an always-on, persistent Agent Relay Team Room (Phase 10).
//
// Shares the same normalized SQLite schema and WebSocket event semantics as
// the local Rust `relay-daemon`, so local and cloud agents switch endpoints
// seamlessly without changing coordination logic.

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
        format TEXT NOT NULL DEFAULT 'tar.gz',
        payload_json TEXT NOT NULL,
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

    if (url.pathname.endsWith('/health')) {
      return Response.json({ ok: true, engine: 'cloudflare-room-do-sqlite' });
    }

    return new Response('Not found', { status: 404 });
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
        return { ok: true, result: { id } };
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
        // Cloudflare DO SQLite-backed Lifo edge sandbox VFS & command bridge
        // (mirrors SqliteMountProvider(durableObjectSql(this.ctx.storage.sql)) + createEdgeSandbox({ quickjs }))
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
        return { ok: true, result: { boxId, runtime: 'lifo-durable-object', files } };
      }

      case 'lifo_snapshot': {
        const boxId = String(params.boxId || 'default');
        const files = this.sql.exec(`SELECT path, content, mode FROM lifo_vfs WHERE box_id = ? ORDER BY path ASC`, boxId).toArray();
        const snapshotId = String(params.snapshotId || `lifo-do-snap-${crypto.randomUUID().slice(0, 8)}`);
        const payload = JSON.stringify({ format: 'tar.gz', boxId, files });
        this.sql.exec(
          `INSERT INTO lifo_snapshots (snapshot_id, box_id, format, payload_json, created_at) VALUES (?, ?, 'tar.gz', ?, ?)`,
          snapshotId,
          boxId,
          payload,
          now,
        );
        this.audit(String(params.actor || 'captain'), 'lifo_snapshot', snapshotId, { boxId, fileCount: files.length });
        return { ok: true, result: { snapshotId, boxId, format: 'tar.gz', fileCount: files.length, portableAcross: ['browser', 'node', 'durable-object'] } };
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
