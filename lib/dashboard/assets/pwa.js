'use strict';

(() => {
  const VIEWS = ['overview', 'captains', 'inbox', 'pairings', 'sandboxes', 'stream'];
  const state = {
    view: 'overview',
    project: '',
    projects: [],
    roomQ: '',
    paused: false,
    wsConnected: false,
    overview: null,
    captains: [],
    pairings: [],
    rawEvents: [],
    selectedEscId: '',
    toastTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  function esc(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function relTime(iso) {
    if (!iso) return '-';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return String(iso);
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 5) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  function shortTime(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return '--:--:--';
    return d.toISOString().slice(11, 19) + 'Z';
  }

  function toast(msg, tone = 'live') {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.dataset.tone = tone;
    el.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function showError(msg) {
    const el = $('error');
    if (!el) return;
    if (!msg) {
      el.hidden = true;
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.hidden = false;
    }
  }

  function updateZulu() {
    const z = $('zulu');
    if (z) z.textContent = new Date().toISOString().slice(11, 19) + 'Z';
  }
  updateZulu();
  setInterval(updateZulu, 1000);

  function setView(name, pushHash = true) {
    const target = VIEWS.includes(name) ? name : 'overview';
    state.view = target;
    VIEWS.forEach((v) => {
      const sec = $(`view-${v}`);
      const nav = $(`nav-${v}`);
      if (sec) sec.hidden = v !== target;
      if (nav) nav.classList.toggle('on', v === target);
    });
    if (pushHash && location.hash !== `#${target}`) {
      history.replaceState(null, '', `#${target}`);
    }
  }

  function projectQuery() {
    return state.project ? `?project=${encodeURIComponent(state.project)}` : '';
  }

  function setBadge(id, count, tone) {
    const el = $(id);
    if (!el) return;
    if (!count) {
      el.hidden = true;
      el.textContent = '';
      delete el.dataset.tone;
      return;
    }
    el.hidden = false;
    el.textContent = String(count);
    if (tone) el.dataset.tone = tone;
    else delete el.dataset.tone;
  }

  function renderRooms() {
    const list = $('projects');
    const count = $('projects-count');
    const roomName = $('room-name');
    const projEl = $('project');
    const rooms = state.projects || [];
    const q = (state.roomQ || '').trim().toLowerCase();
    const shown = q
      ? rooms.filter((r) => {
          const p = r.project || '.';
          const label = p === '.' ? '.' : p.split('/').filter(Boolean).pop() || p;
          return label.toLowerCase().includes(q) || p.toLowerCase().includes(q);
        })
      : rooms;
    const active = state.project || (rooms[0] && rooms[0].project) || '.';
    if (roomName) roomName.textContent = active === '.' ? '.' : active.split('/').filter(Boolean).pop() || active;
    if (projEl) projEl.textContent = active;
    if ($('welcome-room')) $('welcome-room').textContent = active;
    if (count) {
      count.textContent = q
        ? `${shown.length} of ${rooms.length} room${rooms.length === 1 ? '' : 's'}`
        : `${rooms.length} room${rooms.length === 1 ? '' : 's'}`;
    }
    if (!list) return;
    if (!rooms.length) {
      list.innerHTML = '<p class="empty">No project rooms discovered yet.</p>';
      return;
    }
    if (!shown.length) {
      list.innerHTML = `<p class="empty">No rooms match "${esc(state.roomQ.trim())}".</p>`;
      return;
    }
    list.innerHTML = shown.map((r) => {
      const p = r.project || '.';
      const label = p === '.' ? '.' : p.split('/').filter(Boolean).pop() || p;
      const pressed = p === active ? 'true' : 'false';
      const live = r.liveAgents ?? r.agentCount ?? 0;
      const msgs = r.messages ?? r.messageCount ?? 0;
      return `<button type="button" class="project-choice" data-project="${esc(p)}" aria-pressed="${pressed}">
        <strong>${esc(label)}</strong>
        <span class="path">${esc(p)}</span>
        <span class="project-stats">${live} live agent${live === 1 ? '' : 's'} · ${msgs} message${msgs === 1 ? '' : 's'}</span>
      </button>`;
    }).join('');
    list.querySelectorAll('.project-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.project = btn.dataset.project || '';
        state.roomQ = '';
        if ($('rooms-search')) $('rooms-search').value = '';
        const menu = $('rooms-menu');
        if (menu) menu.open = false;
        renderRooms();
        refresh();
        connectWs();
      });
    });
  }

  function buildAgentStrip(a, compact = false) {
    const id = a.agent_id || a.agentId || a.id || 'unknown';
    const role = (a.role || 'worker').toLowerCase();
    const st = (a.state || 'live').toLowerCase();
    const isLive = st === 'live' || st === 'active';
    const stubClass = isLive ? 's-live' : (st === 'idle' ? 's-idle' : 's-dormant');
    const stubText = role === 'captain' ? 'CAP' : (isLive ? 'LIVE' : st.slice(0, 4).toUpperCase());
    const runner = a.runner || 'agent';
    const status = a.status || (role === 'captain' ? 'Coordinating room' : 'Ready on frequency');
    const updated = relTime(a.updated_at || a.updatedAt);
    const parent = a.parent_agent_id || a.parentAgentId;
    const node = a.node_id || a.nodeId;
    if (compact) {
      return `<div class="strip ${stubClass}" data-agent="${esc(id)}">
        <div class="stub"><span>${esc(stubText)}</span></div>
        <div class="strip-id">
          <span class="callsign">${esc(id)}</span>
          <span class="meta">${esc(runner)} · ${esc(role)}</span>
        </div>
        <div class="strip-work"><p class="task">${esc(status)}</p></div>
        <div class="strip-age"><b>${esc(updated)}</b></div>
      </div>`;
    }
    return `<div class="strip ${stubClass}" data-agent="${esc(id)}">
      <div class="stub"><span>${esc(stubText)}</span></div>
      <div class="strip-id">
        <span class="callsign">${esc(id)}</span>
        <div class="strip-marks">
          <span class="chip ${role === 'captain' ? 'prio' : ''}">${esc(role)}</span>
          <span class="chip">${esc(runner)}</span>
          ${node ? `<span class="via-gateway">${esc(node)}</span>` : ''}
        </div>
      </div>
      <div class="strip-work">
        <p class="task">${esc(status)}</p>
        ${parent ? `<span class="meta">captain: ${esc(parent)}</span>` : ''}
      </div>
      <div class="strip-wire"><span class="wire ${isLive ? 'w-connected' : ''}">${esc(st)}</span></div>
      <div class="strip-nums">
        <button type="button" class="btn-sm" data-pick-agent="${esc(id)}">Target</button>
      </div>
      <div class="strip-age"><b>${esc(updated)}</b><span>updated</span></div>
    </div>`;
  }

  function renderCaptains(agents, captains) {
    const allAgents = Array.isArray(agents) ? agents : [];
    const capList = Array.isArray(captains) ? captains : [];
    const liveCount = allAgents.filter((a) => (a.state || '').toLowerCase() === 'live').length;

    if ($('kpi-agents')) $('kpi-agents').textContent = String(allAgents.length);
    if ($('kpi-agents-sub')) $('kpi-agents-sub').textContent = `${capList.length} captain${capList.length === 1 ? '' : 's'} · ${liveCount} live`;
    if ($('g-captains')) $('g-captains').dataset.tone = liveCount > 0 ? 'live' : '';
    if ($('captains-meta')) $('captains-meta').textContent = `${allAgents.length} stored · ${liveCount} live · ${capList.length} captains`;
    setBadge('count-captains', liveCount, liveCount > 0 ? 'live' : '');

    // Overview compact list
    const ovCap = $('ov-captains');
    if (ovCap) {
      ovCap.innerHTML = allAgents.length
        ? allAgents.slice(0, 5).map((a) => buildAgentStrip(a, true)).join('')
        : '<p class="empty">No registered agents in this room.</p>';
    }

    // Quick-select chips in Captains view
    const chips = $('agent-quick-chips');
    if (chips) {
      const ids = ['*', ...allAgents.map((a) => a.agent_id || a.agentId).filter(Boolean).slice(0, 12)];
      chips.innerHTML = ids.map((id) => `<button type="button" class="agent-chip" data-pick-agent="${esc(id)}">${esc(id === '*' ? '* (all live)' : id)}</button>`).join('');
      chips.querySelectorAll('[data-pick-agent]').forEach((b) => {
        b.addEventListener('click', () => {
          $('nudgeTarget').value = b.dataset.pickAgent;
          $('nudgeMsg').focus();
        });
      });
    }

    // Full Captains view
    const full = $('captains');
    if (!full) return;
    if (!capList.length && !allAgents.length) {
      full.innerHTML = '<p class="empty">No registered captains or workers in this room.</p>';
      return;
    }
    let html = '';
    if (capList.length) {
      html += capList.map((c) => {
        const capAgent = c.captain || c;
        const capId = capAgent.agent_id || capAgent.agentId || c.captainId || 'captain';
        const workers = Array.isArray(c.workers) ? c.workers : [];
        return `<div class="strip-group g-live">
          <h3><span>Captain · ${esc(capId)}</span><b>${workers.length} worker${workers.length === 1 ? '' : 's'}</b></h3>
          ${buildAgentStrip({ ...capAgent, role: 'captain' }, false)}
          ${workers.map((w) => buildAgentStrip(w, false)).join('')}
        </div>`;
      }).join('');
      const seen = new Set();
      capList.forEach((c) => {
        const ca = c.captain || c;
        if (ca.agent_id || ca.agentId) seen.add(ca.agent_id || ca.agentId);
        (c.workers || []).forEach((w) => { if (w.agent_id || w.agentId) seen.add(w.agent_id || w.agentId); });
      });
      const rest = allAgents.filter((a) => !seen.has(a.agent_id || a.agentId));
      if (rest.length) {
        html += `<div class="strip-group">
          <h3><span>Unassigned agents</span><b>${rest.length}</b></h3>
          ${rest.map((a) => buildAgentStrip(a, false)).join('')}
        </div>`;
      }
    } else {
      html = `<div class="strip-group g-live">
        <h3><span>Room agents</span><b>${allAgents.length}</b></h3>
        ${allAgents.map((a) => buildAgentStrip(a, false)).join('')}
      </div>`;
    }
    full.innerHTML = html;
    full.querySelectorAll('[data-pick-agent]').forEach((b) => {
      b.addEventListener('click', () => {
        $('nudgeTarget').value = b.dataset.pickAgent;
        $('nudgeMsg').focus();
      });
    });
  }

  function renderInbox(escalations) {
    const items = Array.isArray(escalations) ? escalations : [];
    if ($('kpi-inbox')) $('kpi-inbox').textContent = String(items.length);
    if ($('g-inbox')) $('g-inbox').dataset.tone = items.length > 0 ? 'alert' : '';
    if ($('inbox-meta')) $('inbox-meta').textContent = `${items.length} open escalation${items.length === 1 ? '' : 's'}`;
    setBadge('count-inbox', items.length, items.length > 0 ? 'alert' : '');

    const box = $('inbox');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<p class="empty">All quiet. No open human escalations.</p>';
      return;
    }
    box.innerHTML = items.map((e) => {
      const id = e.id || '';
      const urg = (e.urgency || 'decision').toLowerCase();
      const from = e.from_agent || e.fromAgent || 'agent';
      const title = e.title || 'Action required';
      const body = e.body || '';
      const choices = Array.isArray(e.choices) ? e.choices : [];
      const created = relTime(e.created_at || e.createdAt);
      const tagClass = urg === 'blocker' ? 's-missing' : (urg === 'decision' ? 'pending' : '');
      return `<article class="esc-card ${state.selectedEscId === id ? 'selected' : ''}" data-esc-id="${esc(id)}" data-urgency="${esc(urg)}">
        <div class="esc-head">
          <span class="callsign">${esc(from)}</span>
          <span class="tag ${tagClass}">${esc(urg)}</span>
        </div>
        <h3 class="esc-title">${esc(title)}</h3>
        ${body ? `<p class="esc-body">${esc(body)}</p>` : ''}
        <div class="esc-meta">
          <span>ID: <code>${esc(id)}</code></span>
          <span>${esc(created)}</span>
        </div>
        ${choices.length ? `<div class="esc-choices">${choices.map((c) => `<button type="button" class="btn-sm btn-primary" data-quick-reply-id="${esc(id)}" data-quick-reply-text="${esc(c)}">${esc(c)}</button>`).join('')}</div>` : ''}
      </article>`;
    }).join('');

    box.querySelectorAll('.esc-card').forEach((card) => {
      card.addEventListener('click', (ev) => {
        if (ev.target.closest('[data-quick-reply-id]')) return;
        const id = card.dataset.escId;
        state.selectedEscId = id;
        $('escId').value = id;
        $('escResp').focus();
        renderInbox(items);
      });
    });

    box.querySelectorAll('[data-quick-reply-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await submitHumanReply(btn.dataset.quickReplyId, btn.dataset.quickReplyText);
      });
    });
  }

  function renderPairings(pairings) {
    const items = Array.isArray(pairings) ? pairings : [];
    const pending = items.filter((p) => !p.state || p.state === 'pending');
    if ($('kpi-pairings')) $('kpi-pairings').textContent = String(pending.length);
    if ($('g-pairings')) $('g-pairings').dataset.tone = pending.length > 0 ? 'warn' : '';
    if ($('pairings-meta')) $('pairings-meta').textContent = `${pending.length} pending`;
    setBadge('count-pairings', pending.length, pending.length > 0 ? 'warn' : '');

    const box = $('pairings');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<p class="empty">No pending remote pairing requests.</p>';
      return;
    }
    box.innerHTML = items.map((p) => {
      const id = p.id || p.pairingId || '';
      const code = p.code || id.slice(0, 8);
      const hint = p.agent_hint || p.agentHint || 'remote agent';
      const st = p.state || 'pending';
      const created = relTime(p.created_at || p.createdAt);
      return `<article class="pairing">
        <div class="pairing-head">
          <span class="pairing-code">${esc(code)}</span>
          <span class="tag ${st === 'pending' ? 'pending' : 's-acked'}">${esc(st)}</span>
        </div>
        <p><span class="callsign">${esc(hint)}</span></p>
        <p class="meta">ID: <code>${esc(id)}</code> · ${esc(created)}</p>
        ${st === 'pending' ? `<div class="pairing-actions">
          <button type="button" class="btn-sm btn-live" data-pair-approve="${esc(id)}" data-pair-role="collaborator">Approve collaborator</button>
          <button type="button" class="btn-sm" data-pair-approve="${esc(id)}" data-pair-role="readonly">Approve read-only</button>
          <button type="button" class="btn-sm btn-danger" data-pair-deny="${esc(id)}">Deny</button>
        </div>` : ''}
      </article>`;
    }).join('');

    box.querySelectorAll('[data-pair-approve]').forEach((b) => {
      b.addEventListener('click', () => approvePairing(b.dataset.pairApprove, b.dataset.pairRole));
    });
    box.querySelectorAll('[data-pair-deny]').forEach((b) => {
      b.addEventListener('click', () => denyPairing(b.dataset.pairDeny));
    });
  }

  function renderSandboxes(sandboxes) {
    const items = Array.isArray(sandboxes) ? sandboxes : [];
    const running = items.filter((s) => (s.state || '').toLowerCase() === 'running').length;
    if ($('kpi-sandboxes')) $('kpi-sandboxes').textContent = String(items.length);
    if ($('g-sandboxes')) $('g-sandboxes').dataset.tone = running > 0 ? 'live' : '';
    if ($('sandboxes-meta')) $('sandboxes-meta').textContent = `${items.length} registered · ${running} running`;
    setBadge('count-sandboxes', running, running > 0 ? 'live' : '');

    // Overview compact sandboxes
    const ovBox = $('ov-sandboxes');
    if (ovBox) {
      ovBox.innerHTML = items.length
        ? `<div class="ov-sbx-list">${items.slice(0, 4).map((s) => {
            const st = (s.state || 'running').toLowerCase();
            return `<div class="ov-sbx-row">
              <strong>${esc(s.id)}</strong>
              <div class="ov-sbx-meta">
                <span class="chip branch">${esc(s.tier || 'sandbox')}</span>
                <span class="chip">${esc(s.instance_type || s.instanceType || 'standard')}</span>
                <span class="tag ${st === 'running' ? 's-acked' : 'pending'}">${esc(st)}</span>
              </div>
            </div>`;
          }).join('')}</div>`
        : '<p class="empty">No active sandboxes in this room.</p>';
    }

    // Full Sandboxes view (runway cards)
    const box = $('sandboxes');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<p class="empty">No active sandboxes registered in this room. Launch Lifo Browser Preview above or dispatch via MCP / SKILL.md.</p>';
      return;
    }
    box.innerHTML = items.map((s) => {
      const st = (s.state || 'running').toLowerCase();
      const tone = st === 'running' ? '' : 'warn';
      const tier = s.tier || 'cloudflare-container';
      const inst = s.instance_type || s.instanceType || 'standard-1';
      const by = s.spawned_by || s.spawnedBy || 'captain';
      const snap = s.snapshot_id || s.snapshotId || '-';
      const ep = s.endpoint_url || s.endpointUrl || 'local';
      const updated = relTime(s.updated_at || s.updatedAt);
      return `<article class="runway" data-tone="${tone}">
        <div class="runway-head">
          <div class="runway-title">
            <h3>${esc(s.id)}</h3>
            <p class="meta">spawned by <span class="callsign">${esc(by)}</span> · ${esc(updated)}</p>
          </div>
          <div class="flags">
            <span class="flag ${st === 'running' ? 'clear' : 'f-orphaned'}">${esc(st)}</span>
          </div>
        </div>
        <div class="runway-body">
          <div class="cell"><h4>Tier</h4><p><span class="chip branch">${esc(tier)}</span></p></div>
          <div class="cell"><h4>Instance</h4><p><code>${esc(inst)}</code></p></div>
          <div class="cell"><h4>Snapshot</h4><p><code>${esc(snap)}</code></p></div>
          <div class="cell"><h4>Endpoint</h4><p class="meta">${esc(ep)}</p></div>
        </div>
      </article>`;
    }).join('');
  }

  function renderClaims(claims) {
    const items = Array.isArray(claims) ? claims : [];
    if ($('kpi-claims')) $('kpi-claims').textContent = String(items.length);
    if ($('claims-count-label')) $('claims-count-label').textContent = `${items.length} active`;
    const tbody = $('claims');
    const wrap = $('claims-table-wrap');
    const empty = $('no-claims');
    if (!tbody) return;
    if (!items.length) {
      tbody.innerHTML = '';
      if (wrap) wrap.hidden = true;
      if (empty) empty.hidden = false;
      return;
    }
    if (wrap) wrap.hidden = false;
    if (empty) empty.hidden = true;
    tbody.innerHTML = items.map((c) => {
      const res = c.resource || '-';
      const owner = c.agent_id || c.agentId || '-';
      const scope = c.scope || 'project';
      const at = relTime(c.claimed_at || c.claimedAt);
      return `<tr>
        <td data-label="Resource">${esc(res)}</td>
        <td data-label="Owner"><span class="callsign">${esc(owner)}</span></td>
        <td data-label="Scope"><span class="chip">${esc(scope)}</span></td>
        <td data-label="Claimed">${esc(at)}</td>
      </tr>`;
    }).join('');
  }

  function renderAttention(escalations, pairings) {
    const list = $('ov-attention');
    if (!list) return;
    const rows = [];
    (escalations || []).forEach((e) => {
      const urg = (e.urgency || 'decision').toLowerCase();
      rows.push(`<li><button type="button" class="attn ${urg === 'blocker' ? 'alert' : 'warn'}" data-go="inbox">
        <span class="attn-tag">${esc(urg)}</span>
        <span><strong>${esc(e.title || 'Escalation')}</strong> · ${esc(e.from_agent || e.fromAgent || 'agent')}</span>
        <span class="attn-go" aria-hidden="true">→</span>
      </button></li>`);
    });
    (pairings || []).filter((p) => !p.state || p.state === 'pending').forEach((p) => {
      rows.push(`<li><button type="button" class="attn warn" data-go="pairings">
        <span class="attn-tag">PAIR</span>
        <span>Remote agent <strong>${esc(p.agent_hint || p.agentHint || p.code || p.id)}</strong> awaiting approval</span>
        <span class="attn-go" aria-hidden="true">→</span>
      </button></li>`);
    });
    if (!rows.length) {
      list.innerHTML = `<li><button type="button" class="attn ok" data-go="stream">
        <span class="attn-tag">OK</span>
        <span>All quiet. Nothing needs attention.</span>
        <span class="attn-go" aria-hidden="true">→</span>
      </button></li>`;
    } else {
      list.innerHTML = rows.join('');
    }
    list.querySelectorAll('[data-go]').forEach((b) => {
      b.addEventListener('click', () => setView(b.dataset.go));
    });
  }

  function parseEventEntry(raw) {
    try {
      const p = JSON.parse(raw);
      const type = p.type || (p.ok !== undefined ? 'rpc_response' : 'event');
      const from = p.from || p.from_agent || p.agent_id || p.nodeId || 'daemon';
      const to = p.to || p.to_target || p.resource || p.sandbox_id || '';
      const summary = p.title || p.body || p.state || (p.cursor ? `cursor #${p.cursor}` : type);
      return { raw, parsed: p, type, from, to, summary, at: p.at || new Date().toISOString() };
    } catch {
      return { raw, parsed: null, type: 'raw', from: 'stream', to: '', summary: raw, at: new Date().toISOString() };
    }
  }

  function renderEvents() {
    const hideChatter = $('filterChatter') ? $('filterChatter').checked : true;
    const q = ($('stream-q') ? $('stream-q').value : '').trim().toLowerCase();
    const filtered = state.rawEvents.filter((entry) => {
      const p = entry.parsed;
      if (hideChatter && p && p.type === 'message_created' && p.to !== 'human' && p.to !== 'captain' && p.from !== 'captain' && p.from !== 'human-control') {
        return false;
      }
      if (q && !entry.raw.toLowerCase().includes(q)) return false;
      return true;
    });

    if ($('kpi-events')) $('kpi-events').textContent = String(filtered.length);
    setBadge('count-stream', filtered.length > 0 ? filtered.length : 0, '');

    // Overview recent events
    const ovRecent = $('ov-recent');
    if (ovRecent) {
      ovRecent.innerHTML = filtered.length
        ? filtered.slice(0, 6).map((e) => `<li><button type="button" class="recent-row" data-go="stream">
            <time>${esc(shortTime(e.at))}</time>
            <span class="route">${esc(e.from)}${e.to ? ` → ${esc(e.to)}` : ''}</span>
            <span class="snippet">${esc(e.summary)}</span>
          </button></li>`).join('')
        : '<li class="empty">No transmissions yet.</li>';
      ovRecent.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.go)));
    }

    // Full Stream view
    const box = $('events');
    if (!box) return;
    if (!filtered.length) {
      box.innerHTML = '<p class="empty">Listening for live room and fleet events…</p>';
      return;
    }
    box.innerHTML = filtered.slice(0, 80).map((e) => `<article class="message">
      <div class="message-identity">
        <time>${esc(shortTime(e.at))}</time>
        <span class="route">${esc(e.from)}${e.to ? ` → ${esc(e.to)}` : ''}</span>
      </div>
      <div class="message-content">
        <strong>${esc(e.type)}</strong>
        <p class="message-body">${esc(e.summary)}</p>
        <details><summary>Raw event JSON</summary><div class="diff-wrap"><button type="button" class="copy-btn" data-copy-raw>Copy</button><pre class="diff-box">${esc(e.raw)}</pre></div></details>
      </div>
      <div class="message-state"><span class="tag s-acked">live</span></div>
    </article>`).join('');
  }

  async function refresh() {
    if (state.paused) return;
    try {
      const q = projectQuery();
      const [projRes, ov, caps, pairs] = await Promise.all([
        fetch('/api/v1/projects').then((r) => r.json()).catch(() => ({ projects: [] })),
        fetch(`/api/v1/overview${q}`).then((r) => r.json()),
        fetch(`/api/v1/captains${q}`).then((r) => r.json()),
        fetch(`/api/v1/pairings${q}`).then((r) => r.json()),
      ]);
      state.projects = projRes.projects || projRes.rooms || [];
      if (!state.project && projRes.preferredProject) state.project = projRes.preferredProject;
      state.overview = ov;
      state.captains = caps.captains || [];
      state.pairings = pairs.pairings || [];

      const agents = ov.agents || [];
      const escalations = ov.openEscalations || [];
      const claims = ov.claims || [];
      const sandboxes = ov.sandboxes || [];

      renderRooms();
      renderCaptains(agents, state.captains);
      renderInbox(escalations);
      renderPairings(state.pairings);
      renderSandboxes(sandboxes);
      renderClaims(claims);
      renderAttention(escalations, state.pairings);

      const isQuiet = !agents.length && !escalations.length && !sandboxes.length && !claims.length;
      if ($('welcome')) $('welcome').hidden = !isQuiet;
      if ($('updated')) $('updated').textContent = `Updated ${shortTime()}`;
      showError('');
    } catch (err) {
      showError(`Could not reach broker: ${err.message || err}`);
    }
  }

  let ws = null;
  let wsRetry = null;
  function connectWs() {
    clearTimeout(wsRetry);
    if (ws) { try { ws.close(); } catch {} }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/api/v1/ws${projectQuery()}`;
    ws = new WebSocket(url);
    const statusEl = $('status');
    ws.onopen = () => {
      state.wsConnected = true;
      if (statusEl) {
        statusEl.textContent = 'LIVE (WS)';
        statusEl.classList.remove('stale');
      }
    };
    ws.onmessage = (e) => {
      state.rawEvents.unshift(parseEventEntry(e.data));
      if (state.rawEvents.length > 200) state.rawEvents.pop();
      renderEvents();
      refresh();
    };
    ws.onclose = () => {
      state.wsConnected = false;
      if (statusEl) {
        statusEl.textContent = 'RECONNECTING…';
        statusEl.classList.add('stale');
      }
      wsRetry = setTimeout(connectWs, 2500);
    };
  }

  async function postJson(url, payload) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) {
      const msg = (data.error && data.error.message) || data.error || `HTTP ${r.status}`;
      throw new Error(msg);
    }
    return data;
  }

  async function submitHumanReply(id, response) {
    if (!id || !response) {
      toast('Enter an escalation ID and reply.', 'warn');
      return;
    }
    try {
      await postJson('/api/v1/control/respond-human', { id, response, respondedBy: 'human-pwa' });
      $('escResp').value = '';
      toast(`Replied to escalation ${id.slice(0, 8)}`, 'live');
      refresh();
    } catch (e) {
      toast(e.message, 'alert');
    }
  }

  async function approvePairing(id, role) {
    if (!id) { toast('Enter a pairing ID.', 'warn'); return; }
    try {
      await postJson(`/api/v1/control/pairings/${encodeURIComponent(id)}/approve`, { role: role || 'collaborator' });
      toast(`Approved pairing ${id.slice(0, 8)} (${role})`, 'live');
      refresh();
    } catch (e) {
      toast(e.message, 'alert');
    }
  }

  async function denyPairing(id) {
    if (!id) { toast('Enter a pairing ID.', 'warn'); return; }
    try {
      await postJson(`/api/v1/control/pairings/${encodeURIComponent(id)}/deny`, {});
      toast(`Denied pairing ${id.slice(0, 8)}`, 'warn');
      refresh();
    } catch (e) {
      toast(e.message, 'alert');
    }
  }

  async function subscribeWebPush() {
    try {
      const keyRes = await fetch('/api/v1/vapid-public-key').then((r) => r.json());
      await postJson('/api/v1/push/subscribe', {
        project: state.project || '.',
        endpoint: location.origin + '/sw-push-local',
        p256dh: keyRes.publicKey || 'local',
        auth: 'pwa',
      });
      if ($('pushBtn')) $('pushBtn').textContent = 'Web Push Subscribed';
      if ($('pushBtnCard')) $('pushBtnCard').textContent = 'Web Push Subscribed';
      toast('Web Push notifications enabled.', 'live');
    } catch (e) {
      toast(`Web Push failed: ${e.message}`, 'alert');
    }
  }

  function wireControls() {
    document.querySelectorAll('.rail-list a[data-view]').forEach((a) => {
      a.addEventListener('click', (ev) => {
        ev.preventDefault();
        setView(a.dataset.view);
      });
    });

    document.querySelectorAll('[data-go]').forEach((el) => {
      el.addEventListener('click', () => setView(el.dataset.go));
    });

    $('pause').addEventListener('click', () => {
      state.paused = !state.paused;
      $('pause').textContent = state.paused ? 'Resume updates' : 'Pause updates';
      $('pause').setAttribute('aria-pressed', state.paused ? 'true' : 'false');
      if (!state.paused) refresh();
    });

    $('filterChatter').addEventListener('change', renderEvents);
    $('stream-q').addEventListener('input', renderEvents);
    $('clearEventsBtn').addEventListener('click', () => {
      state.rawEvents = [];
      renderEvents();
    });

    $('nudgeBtn').addEventListener('click', async () => {
      const to = $('nudgeTarget').value.trim() || '*';
      const body = $('nudgeMsg').value.trim() || 'Human nudge from Command Center';
      try {
        await postJson('/api/v1/control/nudge', { to, body, project: state.project || undefined });
        $('nudgeMsg').value = '';
        toast(`Nudge sent to ${to}`, 'live');
        refresh();
      } catch (e) {
        toast(e.message, 'alert');
      }
    });

    $('pauseBtn').addEventListener('click', async () => {
      const to = $('nudgeTarget').value.trim() || '*';
      try {
        await postJson('/api/v1/control/nudge', {
          to,
          body: '[PAUSE] Hold further edits until human review.',
          project: state.project || undefined,
        });
        toast(`Pause signal sent to ${to}`, 'warn');
        refresh();
      } catch (e) {
        toast(e.message, 'alert');
      }
    });

    $('sendResp').addEventListener('click', () => {
      submitHumanReply($('escId').value.trim(), $('escResp').value.trim());
    });

    function copyText(text, btn) {
      const done = () => {
        if (!btn) return;
        btn.textContent = 'Copied';
        btn.dataset.state = 'done';
        setTimeout(() => { btn.textContent = 'Copy'; delete btn.dataset.state; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => {});
        return;
      }
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        done();
      } catch {}
    }

    document.querySelectorAll('.welcome .steps code').forEach((codeEl) => {
      if (codeEl.dataset.hasCopy) return;
      codeEl.dataset.hasCopy = '1';
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'code-copy';
      b.textContent = 'Copy';
      b.setAttribute('aria-label', 'Copy command');
      b.addEventListener('click', () => copyText(codeEl.textContent.trim(), b));
      codeEl.insertAdjacentElement('afterend', b);
    });

    document.addEventListener('click', (ev) => {
      const rawBtn = ev.target.closest('[data-copy-raw]');
      if (rawBtn) {
        const pre = rawBtn.parentElement && rawBtn.parentElement.querySelector('pre');
        if (pre) copyText(pre.textContent, rawBtn);
      }
    });

    const roomsSearch = $('rooms-search');
    const roomsMenu = $('rooms-menu');
    if (roomsSearch) {
      roomsSearch.addEventListener('input', () => {
        state.roomQ = roomsSearch.value;
        renderRooms();
      });
      roomsSearch.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && roomsMenu) { roomsMenu.open = false; }
        else if (ev.key === 'Enter') {
          const first = $('projects') && $('projects').querySelector('.project-choice');
          if (first) { ev.preventDefault(); first.click(); }
        }
      });
    }
    if (roomsMenu) {
      roomsMenu.addEventListener('toggle', () => {
        if (roomsMenu.open) {
          if (roomsSearch) { roomsSearch.focus(); roomsSearch.select(); }
        } else if (state.roomQ) {
          state.roomQ = '';
          if (roomsSearch) roomsSearch.value = '';
          renderRooms();
        }
      });
      document.addEventListener('click', (ev) => {
        if (roomsMenu.open && !roomsMenu.contains(ev.target)) roomsMenu.open = false;
      });
    }

    function bindHoldToRecordVoice(btn, inputEl, liveEl) {
      if (!btn || !inputEl) return;
      let rec = null;
      let holding = false;
      let baseText = '';
      let finalText = '';

      function renderLive(finalChunk, interimChunk) {
        if (!liveEl) return;
        liveEl.hidden = false;
        if (!finalChunk && !interimChunk) {
          liveEl.innerHTML = '<span class="voice-dot"></span><span>Listening... release to finish</span>';
          return;
        }
        liveEl.innerHTML = '<span class="voice-dot"></span><span>' + esc(finalChunk) + (interimChunk ? ' <span class="voice-interim">' + esc(interimChunk) + '</span>' : '') + '</span>';
      }

      function startRec(ev) {
        if (holding) return;
        if (ev && ev.type === 'pointerdown' && ev.button > 0) return;
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) {
          toast('Browser SpeechRecognition unavailable; use OS dictation.', 'warn');
          return;
        }
        if (ev && ev.preventDefault) ev.preventDefault();
        holding = true;
        baseText = inputEl.value.trim();
        finalText = '';
        btn.classList.add('recording');
        btn.setAttribute('aria-pressed', 'true');
        renderLive('', '');
        try {
          if (ev && ev.pointerId !== undefined && btn.setPointerCapture) btn.setPointerCapture(ev.pointerId);
        } catch {}
        rec = new SR();
        rec.continuous = true;
        rec.interimResults = true;
        rec.lang = navigator.language || 'en-US';
        rec.onresult = (e) => {
          let fin = '';
          let interim = '';
          for (let i = 0; i < e.results.length; i++) {
            const txt = e.results[i][0].transcript;
            if (e.results[i].isFinal) fin += txt;
            else interim += txt;
          }
          finalText = fin.trim();
          const liveVal = [baseText, finalText, interim.trim()].filter(Boolean).join(' ');
          inputEl.value = liveVal;
          renderLive(finalText, interim.trim());
        };
        rec.onerror = (e) => {
          if (e.error !== 'no-speech' && e.error !== 'aborted') {
            toast('Voice error: ' + e.error, 'warn');
          }
          stopRec();
        };
        rec.onend = () => {
          if (!holding) {
            btn.classList.remove('recording');
            btn.setAttribute('aria-pressed', 'false');
            if (liveEl) setTimeout(() => { if (!holding) liveEl.hidden = true; }, 900);
          }
        };
        try { rec.start(); } catch { stopRec(); }
      }

      function stopRec() {
        if (!holding) return;
        holding = false;
        btn.classList.remove('recording');
        btn.setAttribute('aria-pressed', 'false');
        if (rec) { try { rec.stop(); } catch {} rec = null; }
        if (liveEl) setTimeout(() => { if (!holding) liveEl.hidden = true; }, 900);
        inputEl.focus();
      }

      btn.addEventListener('pointerdown', startRec);
      btn.addEventListener('pointerup', stopRec);
      btn.addEventListener('pointercancel', stopRec);
      btn.addEventListener('keydown', (ev) => {
        if ((ev.key === ' ' || ev.key === 'Enter') && !ev.repeat) startRec(ev);
      });
      btn.addEventListener('keyup', (ev) => {
        if (ev.key === ' ' || ev.key === 'Enter') stopRec();
      });
    }

    bindHoldToRecordVoice($('voiceBtn'), $('escResp'), $('voiceLiveEsc'));
    bindHoldToRecordVoice($('nudgeVoiceBtn'), $('nudgeMsg'), $('voiceLiveNudge'));

    $('approvePairBtn').addEventListener('click', () => {
      approvePairing($('pairId').value.trim(), $('pairRole').value);
    });

    $('denyPairBtn').addEventListener('click', () => {
      denyPairing($('pairId').value.trim());
    });

    if ($('copyBranchDiff')) {
      $('copyBranchDiff').addEventListener('click', () => {
        const box = $('branchDiff');
        if (box) copyText(box.textContent, $('copyBranchDiff'));
      });
    }

    $('diffBtn').addEventListener('click', async () => {
      const branch = $('diffBranch').value.trim() || 'HEAD';
      const box = $('branchDiff');
      const copyBtn = $('copyBranchDiff');
      try {
        const q = state.project ? `&project=${encodeURIComponent(state.project)}` : '';
        const res = await fetch(`/api/v1/control/branch-diff?branch=${encodeURIComponent(branch)}${q}`).then((r) => r.json());
        box.hidden = false;
        if (copyBtn) copyBtn.hidden = false;
        box.textContent = (res.result && res.result.diff)
          ? (res.result.diff.trim() || '(no diff output)')
          : (res.error ? (res.error.message || JSON.stringify(res.error)) : JSON.stringify(res, null, 2));
      } catch (e) {
        box.hidden = false;
        if (copyBtn) copyBtn.hidden = false;
        box.textContent = `Diff failed: ${e.message}`;
      }
    });

    $('pushBtn').addEventListener('click', subscribeWebPush);
    $('pushBtnCard').addEventListener('click', subscribeWebPush);

    $('lifoBtn').addEventListener('click', () => {
      const panel = $('lifoPanel');
      panel.hidden = !panel.hidden;
      const frame = $('lifoFrame');
      if (!frame.srcdoc) {
        frame.srcdoc = '<!doctype html><body style="margin:0;padding:14px 16px;background:#000000;color:#8fd9ff;font:12.5px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace"><span style="color:#4fe3a2">$</span> lifo --tier browser-preview<br/><span style="color:#8e8e8e">Mounted virtual FS /workspace (read-only preview · &lt; 1 ms VFS)</span><br/>Ready for client-side scratchpad execution.</body>';
      }
    });

    document.addEventListener('keydown', (ev) => {
      const tag = (ev.target && ev.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ev.key >= '1' && ev.key <= '6') {
        setView(VIEWS[Number(ev.key) - 1]);
      } else if (ev.key === 'p') {
        $('pause').click();
      } else if (ev.key === '/') {
        ev.preventDefault();
        setView('stream');
        $('stream-q').focus();
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    wireControls();
    const initial = location.hash.replace(/^#/, '');
    if (VIEWS.includes(initial)) setView(initial, false);
    refresh();
    connectWs();
    setInterval(refresh, 5000);
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
})();
