// OpenAPI 3.1.0 specification generator for Agent Relay's External Agent REST API
// (/api/v1/ext/*). Designed for Meta Muse Custom Connectors, scriptable bots, and
// any REST-capable external AI agent.

export function buildOpenApiSpec(origin) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Agent Relay External Collaboration API',
      version: '2.1.1',
      description:
        'Scoped room-level collaboration API connecting external cloud agents (Meta Muse, Grokbot, Claude, ChatGPT/Dots) to local Agent Relay rooms across user machines.',
    },
    servers: [{ url: origin, description: 'Agent Relay Public Gateway' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Scoped external agent token issued via OAuth 2.1 or POST /api/v1/ext/pair/claim',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', const: false },
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
              },
              required: ['code', 'message'],
            },
          },
          required: ['ok', 'error'],
        },
      },
    },
    paths: {
      '/api/v1/ext/pair/claim': {
        post: {
          operationId: 'claimPairingCode',
          summary: 'Exchange a 6-character local pairing code for a scoped external Bearer token',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['code', 'agent_name'],
                  properties: {
                    code: { type: 'string', description: '6-character Crockford Base32 code from agent-relay pair (e.g. K7M-9PX)' },
                    agent_name: { type: 'string', description: 'Short display name for the external agent (e.g. muse-reviewer)' },
                    client_type: { type: 'string', description: 'Optional platform hint (muse, grokbot, claude, chatgpt, custom)' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Scoped Bearer token and allowed rooms' },
            '400': { description: 'Invalid pairing code format' },
            '403': { description: 'Pairing code expired, used, or locked out' },
          },
        },
      },
      '/api/v1/ext/rooms': {
        get: {
          operationId: 'listRooms',
          summary: 'List all rooms approved for this external agent grant across connected machines',
          'x-muse-access': 'read',
          responses: {
            '200': { description: 'Approved rooms and online status' },
            '401': { description: 'Missing or invalid Bearer token' },
          },
        },
      },
      '/api/v1/ext/session/room': {
        post: {
          operationId: 'switchRoom',
          summary: 'Set the active default room alias for this external agent session',
          'x-muse-access': 'read',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['room_alias'],
                  properties: {
                    room_alias: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Active room updated' },
            '403': { description: 'Room alias not in grant allowlist' },
          },
        },
      },
      '/api/v1/ext/rooms/{alias}/status': {
        get: {
          operationId: 'getRoomStatus',
          summary: 'Get room overview, online daemon status, active agents, and pending message counts',
          'x-muse-access': 'read',
          parameters: [{ name: 'alias', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Room status' }, '503': { description: 'Target machine offline' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/messages': {
        get: {
          operationId: 'readMessages',
          summary: 'Read recent room messages',
          'x-muse-access': 'read',
          parameters: [
            { name: 'alias', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
            { name: 'since_cursor', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
          ],
          responses: { '200': { description: 'Room messages' } },
        },
        post: {
          operationId: 'sendMessage',
          summary: 'Send a message to a room or specific local agent (immutably stamped external)',
          'x-muse-access': 'write',
          parameters: [{ name: 'alias', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['body'],
                  properties: {
                    to: { type: 'string', default: '*', description: 'Target agent_id or "*" for broadcast' },
                    body: { type: 'string', maxLength: 32768 },
                    summary: { type: 'string', maxLength: 240 },
                    message_id: { type: 'string', description: 'Optional idempotency key' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Message delivered' }, '403': { description: 'Insufficient scope or room denied' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/messages/{message_id}/reply': {
        post: {
          operationId: 'replyInThread',
          summary: 'Reply to an existing message thread',
          'x-muse-access': 'write',
          parameters: [
            { name: 'alias', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'message_id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['body'],
                  properties: {
                    to: { type: 'string', default: '*' },
                    body: { type: 'string', maxLength: 32768 },
                    summary: { type: 'string', maxLength: 240 },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Reply sent' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/messages/search': {
        get: {
          operationId: 'searchMessages',
          summary: 'Search messages in a room by keyword',
          'x-muse-access': 'read',
          parameters: [
            { name: 'alias', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
          ],
          responses: { '200': { description: 'Matching messages' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/tasks': {
        get: {
          operationId: 'listTasks',
          summary: 'List work items / tasks in a room',
          'x-muse-access': 'read',
          parameters: [{ name: 'alias', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Room work items' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/tasks/{task_id}/claim': {
        post: {
          operationId: 'claimTask',
          summary: 'Claim a task or resource scope in the room',
          'x-muse-access': 'write',
          parameters: [
            { name: 'alias', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'task_id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    note: { type: 'string', maxLength: 500 },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Task claimed' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/tasks/{task_id}/status': {
        post: {
          operationId: 'releaseOrCompleteTask',
          summary: 'Release or mark a task complete',
          'x-muse-access': 'write',
          parameters: [
            { name: 'alias', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'task_id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['action'],
                  properties: {
                    action: { type: 'string', enum: ['complete', 'release'] },
                    note: { type: 'string', maxLength: 500 },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Task status updated' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/handoffs': {
        post: {
          operationId: 'postHandoff',
          summary: 'Post a structured work handoff to a local agent',
          'x-muse-access': 'write',
          parameters: [{ name: 'alias', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['to_agent', 'summary'],
                  properties: {
                    to_agent: { type: 'string' },
                    summary: { type: 'string', maxLength: 4000 },
                    resources: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Handoff posted' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/participants': {
        get: {
          operationId: 'listParticipants',
          summary: 'List active local and external agents in a room',
          'x-muse-access': 'read',
          parameters: [{ name: 'alias', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Room participants' } },
        },
      },
      '/api/v1/ext/rooms/{alias}/ping': {
        get: {
          operationId: 'pingDaemon',
          summary: 'Check round-trip reachability of the local machine hosting a room',
          'x-muse-access': 'read',
          parameters: [{ name: 'alias', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Daemon pong + latency' }, '503': { description: 'Machine offline' } },
        },
      },
    },
  };
}
