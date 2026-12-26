// Room-level webhook and Slack notification helpers (Phase 10).
// Pure formatting, URL policy, HMAC-SHA256 signing and exponential backoff.

export const WEBHOOK_KINDS = Object.freeze(['generic', 'slack']);

export function parseWebhookEvents(value) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : ['*']);
  const events = [...new Set(raw.map((item) => String(item || '').trim()).filter(Boolean))];
  return events.length ? events : ['*'];
}

export function validateWebhookUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return { ok: false, error: 'Webhook URL must be a valid http(s) URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use http or https' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Webhook URL must not contain credentials' };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const ipv4Private =
    /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host);
  let mappedIpv4Private = false;
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    const a = hi >> 8;
    const b = hi & 0xff;
    mappedIpv4Private =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127);
  }
  const ipv6Private =
    host === '::1' ||
    host === '::' ||
    /^f[cd][0-9a-f]{0,2}:/.test(host) || // unique local fc00::/7
    /^fe[89ab][0-9a-f]?:/.test(host) || // link-local fe80::/10
    mappedIpv4Private;
  const privateHost =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    ipv4Private ||
    ipv6Private;
  if (privateHost) {
    return { ok: false, error: 'Webhook URL must not target a loopback or private network host' };
  }
  return { ok: true, url: url.toString() };
}

function truncate(value, max = 800) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function describeWebhookEvent(event, data = {}) {
  switch (event) {
    case 'message':
      return `${data.from || 'unknown'} → ${data.to || '*'}: ${truncate(data.summary ? `${data.summary} - ${data.body || ''}` : data.body || '')}`;
    case 'claim':
      return `${data.agentId || 'agent'} claimed ${data.scope || 'project'}:${data.resource || ''}${data.note ? ` (${data.note})` : ''}`;
    case 'claim_released':
      return `${data.agentId || 'agent'} released ${data.scope || 'project'}:${data.resource || ''}`;
    case 'handoff_request':
      return `${data.from || 'unknown'} requested a handoff to ${data.to || 'unknown'}: ${data.reason || (Array.isArray(data.resources) ? data.resources.join(', ') : '')}`;
    case 'handoff_response':
      return `Handoff ${data.id || ''} was ${data.state || 'updated'} by ${data.responder || 'unknown'}`;
    case 'human_escalation':
      return `[${String(data.urgency || 'info').toUpperCase()}] ${data.title || 'Escalation'} from ${data.from || 'agent'}${data.body ? `: ${truncate(data.body)}` : ''}`;
    default:
      return `${event}: ${truncate(JSON.stringify(data))}`;
  }
}

export function formatWebhookPayload(kind, event, data = {}, meta = {}) {
  if (kind === 'slack') {
    return {
      text: `*[Agent Relay] ${event}*\n${describeWebhookEvent(event, data)}`,
      event,
      delivery_id: meta.deliveryId || null,
    };
  }
  return {
    event,
    timestamp: meta.timestamp || null,
    delivery_id: meta.deliveryId || null,
    data,
  };
}

function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export async function signWebhookRequest(secret, timestamp, body) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret || '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${body}`));
  return `sha256=${bytesToHex(new Uint8Array(signature))}`;
}

export function webhookBackoffMs(attempts, baseMs = 1000, maxMs = 300000) {
  const n = Math.max(1, Number(attempts) || 1);
  const base = Math.max(1, Number(baseMs) || 1000);
  const ceiling = Math.max(base, Number(maxMs) || 300000);
  return Math.min(ceiling, base * 2 ** (n - 1));
}
