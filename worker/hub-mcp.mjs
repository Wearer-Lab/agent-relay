// Curated 13-tool MCP Streamable HTTP catalog & protocol helpers.
// Supports both MCP 2026-07-28 (stateless POST, no session required) and
// MCP 2025-11-25 (initialize / notifications/initialized / Mcp-Session-Id).

export const SUPPORTED_MCP_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
export const DEFAULT_MCP_VERSION = '2026-07-28';

export const WRITE_TOOLS = new Set([
  'send_message',
  'reply_in_thread',
  'claim_task',
  'release_or_complete_task',
  'post_handoff',
]);

export const EXTERNAL_MCP_TOOLS = [
  {
    name: 'list_rooms',
    description:
      'List all Agent Relay rooms approved for this external agent across the user\'s connected machines, including online status and active room selection.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'get_room_status',
    description: 'Inspect room overview, active agent counts, pending backlog, and daemon reachability.',
    inputSchema: {
      type: 'object',
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'switch_room',
    description: 'Switch the active default room for this external agent session among approved rooms.',
    inputSchema: {
      type: 'object',
      required: ['room_alias'],
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias to set as active' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'read_messages',
    description: 'Read recent messages from an approved room, optionally after a cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        since_cursor: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'send_message',
    description:
      'Send a message to an approved room (broadcast "*" or direct to a local agent). Sender identity is stamped automatically as untrusted external.',
    inputSchema: {
      type: 'object',
      required: ['body'],
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
        to: { type: 'string', default: '*', description: 'Target agent_id or "*" for broadcast' },
        body: { type: 'string', minLength: 1, maxLength: 32768 },
        summary: { type: 'string', maxLength: 240 },
        message_id: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'reply_in_thread',
    description: 'Reply to a specific message ID in an approved room.',
    inputSchema: {
      type: 'object',
      required: ['message_id', 'body'],
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
        message_id: { type: 'string', minLength: 1, maxLength: 128 },
        to: { type: 'string', default: '*' },
        body: { type: 'string', minLength: 1, maxLength: 32768 },
        summary: { type: 'string', maxLength: 240 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'search_messages',
    description: 'Search room message history by case-insensitive keyword.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
        query: { type: 'string', minLength: 1, maxLength: 256 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'list_tasks',
    description: 'List roadmap tasks and work items in an approved room.',
    inputSchema: {
      type: 'object',
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'claim_task',
    description: 'Claim a task or logical scope in an approved room.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
        task_id: { type: 'string', minLength: 1, maxLength: 128 },
        note: { type: 'string', maxLength: 500 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'release_or_complete_task',
    description: 'Mark a claimed task complete or release it back to the room.',
    inputSchema: {
      type: 'object',
      required: ['task_id', 'action'],
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
        task_id: { type: 'string', minLength: 1, maxLength: 128 },
        action: { type: 'string', enum: ['complete', 'release'] },
        note: { type: 'string', maxLength: 500 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'post_handoff',
    description: 'Post a structured work handoff to a local agent in an approved room.',
    inputSchema: {
      type: 'object',
      required: ['to_agent', 'summary'],
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
        to_agent: { type: 'string', minLength: 1, maxLength: 128 },
        summary: { type: 'string', minLength: 1, maxLength: 4000 },
        resources: { type: 'array', items: { type: 'string' }, maxItems: 32 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'list_participants',
    description: 'List active local and external agents currently in an approved room.',
    inputSchema: {
      type: 'object',
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'ping_daemon',
    description: 'Verify live round-trip connectivity to the local machine hosting an approved room.',
    inputSchema: {
      type: 'object',
      properties: {
        room_alias: { type: 'string', description: 'Approved room alias (defaults to active room)' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
];

export const TOOL_NAMES = new Set(EXTERNAL_MCP_TOOLS.map((t) => t.name));

const SPOOFED_KEYS = new Set([
  'from',
  'from_agent',
  'fromAgent',
  'source',
  'trust_level',
  'trustLevel',
  'role',
  'cloud',
  'cloud_json',
  'agent_id',
  'agentId',
  'project',
  'project_path',
]);

/**
 * Strips any caller-supplied sender/trust/path fields to prevent prompt-injection impersonation.
 */
export function sanitizeToolArgs(rawArgs) {
  const clean = {};
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return clean;
  for (const [k, v] of Object.entries(rawArgs)) {
    if (SPOOFED_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

export function negotiateMcpVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_MCP_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_MCP_VERSION;
}

export function buildExternalIdentity(grant) {
  const clientSlug = String(grant.client_name || grant.client_id || 'agent')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18) || 'agent';
  const shortId = String(grant.grant_id || '000000').slice(0, 8);
  return {
    agent_id: `ext:${clientSlug}:${shortId}`,
    source: 'external',
    trust_level: 'untrusted_external',
    grant_id: grant.grant_id,
    client_name: grant.client_name || clientSlug,
    tier: grant.tier,
  };
}

export function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

export function jsonRpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}
