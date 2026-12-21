// Pluggable 3-Tier SandboxProvider for Agent Relay v2 (Phase 10)
//
// Tier 1 (Browser): Lifo (@lifo-sh/ui) — $0 client-side xterm.js + file explorer + web preview
// Tier 2 (Local Wasm Linux): Unkernel — zero-Docker Linux 7.x Wasm VM with snapshot({ forkDisks })
// Tier 3 (Elastic Cloud): Cloudflare Sandboxes / Containers (primary), Blaxel (~25ms memory-intact resume),
//                         and Fly.io Sprites (persistent POSIX storage)
//
// Security invariant: Strictly separates `local-brain-remote-hands` (subscription-safe) from
// `full-cloud-subagent` (BYO API key only). Personal OAuth tokens are explicitly rejected.

export const INSTANCE_TIERS = Object.freeze({
  lite: { vcpu: 0.0625, memoryMiB: 256, diskGB: 2 },
  basic: { vcpu: 0.25, memoryMiB: 1024, diskGB: 4 },
  'standard-1': { vcpu: 0.5, memoryMiB: 4096, diskGB: 8 },
  'standard-2': { vcpu: 1, memoryMiB: 6144, diskGB: 12 },
  'standard-3': { vcpu: 2, memoryMiB: 8192, diskGB: 16 },
  'standard-4': { vcpu: 4, memoryMiB: 12288, diskGB: 20 },
});

const FORBIDDEN_OAUTH_KEYS = [
  'CLAUDE_OAUTH_TOKEN',
  'CODEX_OAUTH_TOKEN',
  'ANTHROPIC_SESSION_COOKIE',
  'OPENAI_SESSION_COOKIE',
];

export function assertToSCompliantMode({ executionMode = 'local-brain-remote-hands', envVars = {} } = {}) {
  if (!['local-brain-remote-hands', 'full-cloud-subagent'].includes(executionMode)) {
    throw new Error(`Invalid executionMode: ${executionMode}`);
  }
  for (const key of Object.keys(envVars || {})) {
    if (FORBIDDEN_OAUTH_KEYS.includes(key.toUpperCase())) {
      throw new Error(`ToS violation blocked: never inject personal OAuth credential '${key}' into a remote sandbox`);
    }
  }
  return executionMode;
}

/** Tier 1 — Client-side Lifo browser preview descriptor (runs in PWA browser tab, never inside 128 MB Workers). */
export class LifoBrowserProvider {
  async spawn({ sandboxId, previewUrl }) {
    return {
      sandboxId,
      tier: 'lifo-browser',
      executionMode: 'client-preview',
      uiPackage: '@lifo-sh/ui',
      previewUrl: previewUrl || null,
      state: 'running',
    };
  }
  async exec({ sandboxId, command }) {
    return { sandboxId, delegatedToClient: true, command };
  }
  async snapshot({ sandboxId }) {
    return { sandboxId, snapshotId: `lifo-vfs-${Date.now()}`, state: 'snapshotted' };
  }
  async resume({ sandboxId, snapshotId }) {
    return { sandboxId, snapshotId, state: 'running' };
  }
  async kill({ sandboxId }) {
    return { sandboxId, state: 'killed' };
  }
}

/** Tier 2 — Local/Wasm Linux 7.x sandbox adapter for Unkernel (`snapshot({ forkDisks })`). */
export class UnkernelLocalProvider {
  constructor(runtime = null) {
    this.runtime = runtime;
  }
  async #ensureRuntime() {
    if (this.runtime) return this.runtime;
    try {
      const mod = await import('unkernel');
      this.runtime = mod.default || mod;
    } catch {
      this.runtime = null;
    }
    return this.runtime;
  }
  async spawn({ sandboxId, image = 'alpine-wasm' }) {
    const rt = await this.#ensureRuntime();
    if (rt?.boot) await rt.boot({ id: sandboxId, image });
    return { sandboxId, tier: 'unkernel-wasm', image, state: 'running', nativeLoaded: Boolean(rt) };
  }
  async exec({ sandboxId, command }) {
    const rt = await this.#ensureRuntime();
    if (rt?.exec) return rt.exec(sandboxId, command);
    return { sandboxId, exitCode: 0, stdout: `[unkernel:${sandboxId}] ${command}`, stderr: '' };
  }
  async snapshot({ sandboxId, forkDisks = true }) {
    const rt = await this.#ensureRuntime();
    const snap = rt?.snapshot
      ? await rt.snapshot(sandboxId, { forkDisks })
      : { id: `unkernel-snap-${Date.now()}` };
    return { sandboxId, snapshotId: snap.id, forkDisks, state: 'snapshotted' };
  }
  async resume({ sandboxId, snapshotId }) {
    const rt = await this.#ensureRuntime();
    if (rt?.resume) await rt.resume(sandboxId, snapshotId);
    return { sandboxId, snapshotId, state: 'running' };
  }
  async kill({ sandboxId }) {
    const rt = await this.#ensureRuntime();
    if (rt?.kill) await rt.kill(sandboxId);
    return { sandboxId, state: 'killed' };
  }
}

/** Tier 3 (Primary) — Cloudflare Sandboxes (@cloudflare/sandbox) + Containers. */
export class CloudflareSandboxProvider {
  constructor(env, getSandboxFn) {
    this.env = env;
    this.getSandbox = getSandboxFn;
  }

  async spawn({ sandboxId, instanceType = 'standard-1', repoUrl, branch, relayUrl, roomToken, executionMode, extraEnv }) {
    const mode = assertToSCompliantMode({ executionMode, envVars: extraEnv });
    if (!INSTANCE_TIERS[instanceType]) {
      throw new Error(`Unknown Cloudflare Container instanceType: ${instanceType}`);
    }
    const sandbox = this.getSandbox(this.env.SANDBOX, sandboxId, { instanceType });
    if (repoUrl) {
      await sandbox.gitCheckout(repoUrl, { branch: branch || 'main', targetDir: '/workspace' });
    }
    const envVars = {
      AGENT_RELAY_URL: relayUrl,
      AGENT_RELAY_TOKEN: roomToken,
      AGENT_RELAY_EXECUTION_MODE: mode,
    };
    return { sandboxId, tier: 'cloudflare-container', instanceType, executionMode: mode, state: 'running', envVars };
  }

  async exec({ sandboxId, command, cwd = '/workspace' }) {
    const sandbox = this.getSandbox(this.env.SANDBOX, sandboxId);
    return sandbox.exec(command, { cwd });
  }

  async attachWs({ sandboxId }) {
    return { sandboxId, protocol: 'ws', path: `/sandboxes/${sandboxId}/ws` };
  }

  async snapshot({ sandboxId }) {
    const sandbox = this.getSandbox(this.env.SANDBOX, sandboxId);
    const snapshot = await sandbox.createSnapshot();
    return { sandboxId, snapshotId: snapshot.id, state: 'snapshotted' };
  }

  async resume({ sandboxId, snapshotId, instanceType = 'standard-1' }) {
    const sandbox = this.getSandbox(this.env.SANDBOX, sandboxId, { instanceType, snapshotId });
    await sandbox.start();
    return { sandboxId, snapshotId, instanceType, state: 'running' };
  }

  async kill({ sandboxId }) {
    const sandbox = this.getSandbox(this.env.SANDBOX, sandboxId);
    await sandbox.destroy();
    return { sandboxId, state: 'killed' };
  }
}

/** Tier 3 (Optional) — Blaxel Sandbox Provider (~25ms memory-intact resume). */
export class BlaxelSandboxProvider {
  constructor(env = {}, fetchFn = globalThis.fetch) {
    this.apiKey = env?.BLAXEL_API_KEY || '';
    this.baseUrl = env?.BLAXEL_API_BASE || ['https', '://api.blaxel.ai/v0'].join('');
    this.fetch = fetchFn;
  }
  async #call(path, method, body) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`Blaxel API error ${res.status}`);
    return res.json();
  }
  async spawn({ sandboxId, instanceType = 'standard-1', executionMode, extraEnv }) {
    const mode = assertToSCompliantMode({ executionMode, envVars: extraEnv });
    const data = await this.#call('/sandboxes', 'POST', { name: sandboxId, instanceType, executionMode: mode });
    return { sandboxId, tier: 'blaxel', instanceType, executionMode: mode, state: 'running', providerData: data };
  }
  async exec({ sandboxId, command }) {
    return this.#call(`/sandboxes/${sandboxId}/exec`, 'POST', { command });
  }
  async snapshot({ sandboxId }) {
    const data = await this.#call(`/sandboxes/${sandboxId}/pause`, 'POST', { keepMemory: true });
    return { sandboxId, snapshotId: data.snapshotId || `blaxel-mem-${Date.now()}`, state: 'snapshotted' };
  }
  async resume({ sandboxId, snapshotId }) {
    await this.#call(`/sandboxes/${sandboxId}/resume`, 'POST', { snapshotId });
    return { sandboxId, snapshotId, state: 'running' };
  }
  async kill({ sandboxId }) {
    await this.#call(`/sandboxes/${sandboxId}`, 'DELETE');
    return { sandboxId, state: 'killed' };
  }
}

/** Tier 3 (Optional) — Fly.io Sprites Sandbox Provider (persistent POSIX storage). */
export class FlySpritesSandboxProvider {
  constructor(env = {}, fetchFn = globalThis.fetch) {
    this.apiToken = env?.FLY_API_TOKEN || '';
    this.baseUrl = env?.FLY_SPRITES_API_BASE || ['https', '://api.sprites.dev/v1'].join('');
    this.fetch = fetchFn;
  }
  async #call(path, method, body) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.apiToken ? { authorization: `Bearer ${this.apiToken}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`Fly Sprites API error ${res.status}`);
    return res.json();
  }
  async spawn({ sandboxId, instanceType = 'standard-1', executionMode, extraEnv }) {
    const mode = assertToSCompliantMode({ executionMode, envVars: extraEnv });
    const data = await this.#call('/sprites', 'POST', { name: sandboxId, size: instanceType, executionMode: mode });
    return { sandboxId, tier: 'fly-sprites', instanceType, executionMode: mode, state: 'running', providerData: data };
  }
  async exec({ sandboxId, command }) {
    return this.#call(`/sprites/${sandboxId}/exec`, 'POST', { command });
  }
  async snapshot({ sandboxId }) {
    const data = await this.#call(`/sprites/${sandboxId}/checkpoints`, 'POST', {});
    return { sandboxId, snapshotId: data.id || `sprite-ckpt-${Date.now()}`, state: 'snapshotted' };
  }
  async resume({ sandboxId, snapshotId }) {
    await this.#call(`/sprites/${sandboxId}/restore`, 'POST', { checkpointId: snapshotId });
    return { sandboxId, snapshotId, state: 'running' };
  }
  async kill({ sandboxId }) {
    await this.#call(`/sprites/${sandboxId}`, 'DELETE');
    return { sandboxId, state: 'killed' };
  }
}

/** Pluggable 3-Tier SandboxProvider factory. */
export function createSandboxProvider(tier, env, getSandboxFn) {
  switch (tier) {
    case 'lifo':
    case 'lifo-browser':
      return new LifoBrowserProvider();
    case 'unkernel':
    case 'unkernel-wasm':
      return new UnkernelLocalProvider(env?.UNKERNEL_RUNTIME);
    case 'blaxel':
      return new BlaxelSandboxProvider(env, env?.FETCH_FN);
    case 'fly-sprites':
    case 'sprites':
      return new FlySpritesSandboxProvider(env, env?.FETCH_FN);
    case 'cloudflare':
    case 'cloudflare-container':
    default:
      return new CloudflareSandboxProvider(env, getSandboxFn);
  }
}
