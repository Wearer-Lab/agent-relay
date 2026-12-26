// Thin OpenCode v2 plugin shim (~80 lines) connecting directly over Unix Domain Socket
// (`relay.sock`) with CLI fallback, preserving toast notifications, next-turn context injection,
// and idle-session wake without bundling the old 42 KB JS plugin runtime.
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function udsCallOnce(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf = '';
    let settled = false;
    let connected = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(buf.trim())); } catch (e) {
        e.retryable = false;
        reject(e);
      }
      sock.destroy();
    };
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      connected = true;
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.includes('\n')) finish();
    });
    sock.on('end', finish);
    sock.on('error', (error) => {
      if (settled) return;
      settled = true;
      if (!connected) error.retryable = true;
      reject(error);
    });
  });
}

async function udsCall(socketPath, payload) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await udsCallOnce(socketPath, payload);
    } catch (error) {
      lastError = error;
      if (!error.retryable || attempt === 2) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  throw lastError;
}

export function createOpenCodeRelayShim({
  bin = process.env.AGENT_RELAY_BIN || (process.platform === 'win32' ? 'agent-relay.exe' : 'agent-relay'),
  socketPath = '.agent-relay/relay.sock',
  project = process.cwd(),
  agentId = 'opencode',
  onToast = () => {},
  onWake = () => {},
} = {}) {
  const pendingContext = [];

  const rpc = async (op, params = {}, cliFallbackArgs = null) => {
    try {
      return await udsCall(socketPath, { op, project, params });
    } catch {
      if (!cliFallbackArgs) throw new Error(`UDS unavailable at ${socketPath}`);
      const { stdout } = await execFileAsync(bin, ['--project', project, ...cliFallbackArgs], {
        maxBuffer: 4 * 1024 * 1024,
      });
      const out = JSON.parse(stdout);
      if (out && typeof out === 'object' && !Array.isArray(out)) {
        return Object.prototype.hasOwnProperty.call(out, 'ok') ? out : { ...out, ok: true, result: out };
      }
      return { ok: true, result: out };
    }
  };

  const subscribe = () => {
    const sock = net.createConnection(socketPath);
    let buf = '';
    sock.on('connect', () => {
      sock.write(`${JSON.stringify({ op: 'subscribe', project, params: { agentId } })}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const evt = JSON.parse(line);
          if ((evt.type === 'message_created' || evt.type === 'MessageCreated') && (evt.to === agentId || evt.to === '*' || evt.to === '*all')) {
            pendingContext.push(evt);
            onToast(`Relay message from ${evt.from} (cursor ${evt.cursor})`);
            onWake(evt);
          }
        } catch {}
      }
    });
    return () => sock.destroy();
  };

  return {
    name: 'agent-relay-v2-shim',
    register: (role = 'worker', parent = null) =>
      rpc('register', { agentId, role, parentAgentId: parent, runner: 'opencode' },
        ['register', agentId, '--role', role, ...(parent ? ['--parent', parent] : []), '--runner', 'opencode']),
    send: (to, body) =>
      rpc('send', { from: agentId, to, body }, ['send', '--from', agentId, '--to', to, body]),
    claim: (resource, scope = 'project') =>
      rpc('claim', { agentId, scope, resource }, ['claim', '--agent', agentId, '--scope', scope, resource]),
    askHuman: (title, body, urgency = 'decision') =>
      rpc('ask_human', { from: agentId, urgency, title, body },
        ['ask-human', '--from', agentId, '--urgency', urgency, '--title', title, body]),
    drainNextTurnContext: () => pendingContext.splice(0, pendingContext.length),
    subscribe,
  };
}
