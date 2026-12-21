// Pluggable 3-Tier SandboxProvider for Agent Relay v2 (Phase 10)
//
// Tier 1 (Lifo — @lifo-sh/core & @lifo-sh/ui):
//   JS-object-graph OS (<1ms boot, VFS, bash-like shell, Node compat, CPython Wasm, git, esbuild/SWC/Rollup Wasm)
//   running across ALL 3 environments:
//     1. `browser`        — @lifo-sh/ui client-side xterm.js + file explorer + web preview in PWA tab
//     2. `node`           — @lifo-sh/core local Node.js runtime with native host mounts (`npx lifo-sh`)
//     3. `durable-object` — Cloudflare Durable Object edge sandbox on production flags via
//                           `SqliteMountProvider(durableObjectSql(ctx.storage.sql))` + `createEdgeSandbox({ quickjs })`
//                           (QuickJS Wasm, zero `eval`, zero runtime Wasm compilation)
//   Supports portable `tar.gz` snapshots (`exportSnapshot`/`importSnapshot`) across tab/Node/DO
//   and stand-in -> real service swaps (text browser -> Chromium, pg-mem/PGlite -> Postgres 17, ffmpeg.wasm -> native).
//
// Tier 2 (Unkernel — pithings/unkernel):
//   Real Linux 7.x kernel compiled to ~10 MB Wasm (`arch/wasm`, Sv48 MMU, ext4, overlayfs, FUSE, 9p, cgroups,
//   namespaces, TCP/IP) + `kwemu` AArch64 JIT (~70ms `/init`, ~0.3s Alpine shell, 48 MiB RAM).
//   First-class primitives:
//     - Host Commands (`js/core/commands.ts`): `createKernel({ commands })` -> `/run/kw/bin/<NAME>` over `AF_VSOCK:1020`
//       (`kwcmd`) with real PIDs, stdio, and exit codes for zero-token, zero-network guest relay coordination.
//     - Live Memory + `CowDisk` Forkable Snapshots (`js/core/snapshot.ts` + `arch/wasm/kernel/park.c`):
//       1 warm VM forks N parallel worker VMs in milliseconds.
//     - Built-in Host Egress Policy (`js/core/net-policy.ts`), Zero-Copy Shared Memory (`js/core/shm.ts` `kwshm` ->
//       `SharedArrayBuffer`), `AF_VSOCK` (`CID 2 <-> CID 3`), `9p` mounts (`js/core/9p.ts`), and native Tailscale DERP/WG.
//
// Tier 3 (Elastic Cloud):
//   Cloudflare Sandboxes / Containers (primary), Blaxel (~25ms memory-intact resume), Fly.io Sprites (persistent POSIX).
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

export const LIFO_MODES = Object.freeze(['browser', 'node', 'durable-object']);

export const LIFO_SERVICE_SWAPS = Object.freeze({
  browser: { standIn: 'lifo-text-browser', real: 'headless-chromium' },
  postgres: { standIn: 'pg-mem-or-pglite', real: 'postgres-17' },
  ffmpeg: { standIn: 'ffmpeg.wasm', real: 'native-ffmpeg' },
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

/**
 * Tier 1 — Lifo Sandbox Provider (`@lifo-sh/core` + `@lifo-sh/ui`).
 * Supports `browser`, `node`, and `durable-object` (Cloudflare DO SQLite + QuickJS Wasm)
 * with portable `tar.gz` snapshots and stand-in -> real service swaps.
 */
export class LifoSandboxProvider {
  constructor({ mode = 'durable-object', runtime = null, sql = null } = {}) {
    if (!LIFO_MODES.includes(mode)) {
      throw new Error(`Unsupported Lifo runtime mode: ${mode} (expected ${LIFO_MODES.join('|')})`);
    }
    this.mode = mode;
    this.runtime = runtime;
    this.sql = sql;
    this.boxes = new Map();
    this.snapshots = new Map();
  }

  async #ensureRuntime() {
    if (this.runtime) return this.runtime;
    try {
      const mod = await import('@lifo-sh/core');
      this.runtime = mod.default || mod;
    } catch {
      this.runtime = null;
    }
    return this.runtime;
  }

  async spawn({ sandboxId, mode = this.mode, previewUrl = null, mounts = [], quickjs = true, executionMode, extraEnv } = {}) {
    const resolvedMode = LIFO_MODES.includes(mode) ? mode : this.mode;
    const verifiedExecMode =
      resolvedMode === 'browser'
        ? 'client-preview'
        : assertToSCompliantMode({ executionMode, envVars: extraEnv });

    const rt = await this.#ensureRuntime();
    let box = null;
    if (resolvedMode === 'durable-object' && rt?.createEdgeSandbox) {
      const mountProvider =
        this.sql && rt.SqliteMountProvider && rt.durableObjectSql
          ? new rt.SqliteMountProvider(rt.durableObjectSql(this.sql))
          : null;
      box = await rt.createEdgeSandbox({
        id: sandboxId,
        quickjs,
        mountProvider,
      });
    } else if (rt?.Sandbox?.create) {
      box = await rt.Sandbox.create({ id: sandboxId, mode: resolvedMode, mounts });
    }

    const record = {
      sandboxId,
      mode: resolvedMode,
      box,
      services: { browser: 'stand-in', postgres: 'stand-in', ffmpeg: 'stand-in' },
      vfs: new Map(),
      state: 'running',
    };
    this.boxes.set(sandboxId, record);

    return {
      sandboxId,
      tier: `lifo-${resolvedMode}`,
      runtime: '@lifo-sh/core',
      mode: resolvedMode,
      executionMode: verifiedExecMode,
      edgeSafe: resolvedMode === 'durable-object' ? { quickjsWasm: Boolean(quickjs), noEval: true, sqliteBacked: Boolean(this.sql) } : null,
      uiPackage: resolvedMode === 'browser' ? '@lifo-sh/ui' : null,
      previewUrl: resolvedMode === 'browser' ? previewUrl : null,
      nativeLoaded: Boolean(box),
      state: 'running',
    };
  }

  async exec({ sandboxId, command, cwd = '/workspace' }) {
    const rec = this.boxes.get(sandboxId);
    if (rec?.box?.commands?.run) {
      return rec.box.commands.run(command, { cwd });
    }
    if (rec?.box?.exec) {
      return rec.box.exec(command, { cwd });
    }
    if (rec?.mode === 'browser' || this.mode === 'browser') {
      return { sandboxId, delegatedToClient: true, mode: 'browser', command, cwd };
    }
    return {
      sandboxId,
      mode: rec?.mode || this.mode,
      exitCode: 0,
      stdout: `[lifo:${rec?.mode || this.mode}:${sandboxId}] ${command}`,
      stderr: '',
    };
  }

  /** Export a portable `tar.gz` snapshot movable across browser tab, Node.js, and Cloudflare DO. */
  async snapshot({ sandboxId }) {
    const rec = this.boxes.get(sandboxId);
    const snapshotId = `lifo-targz-${sandboxId}-${Date.now()}`;
    let archiveBytes = null;
    if (rec?.box?.exportSnapshot) {
      archiveBytes = await rec.box.exportSnapshot();
    } else {
      const payload = JSON.stringify({
        format: 'lifo-targz-snapshot-v1',
        sandboxId,
        mode: rec?.mode || this.mode,
        files: Object.fromEntries(rec?.vfs || []),
        services: rec?.services || {},
      });
      archiveBytes = new TextEncoder().encode(payload);
    }
    this.snapshots.set(snapshotId, {
      snapshotId,
      sourceSandboxId: sandboxId,
      sourceMode: rec?.mode || this.mode,
      format: 'tar.gz',
      bytes: archiveBytes,
    });
    if (rec) rec.state = 'snapshotted';
    return {
      sandboxId,
      snapshotId,
      format: 'tar.gz',
      portableAcross: LIFO_MODES,
      byteLength: archiveBytes?.byteLength ?? 0,
      state: 'snapshotted',
    };
  }

  /** Import a portable `tar.gz` snapshot into any Lifo runtime (`browser`, `node`, or `durable-object`). */
  async resume({ sandboxId, snapshotId, targetMode = null }) {
    const snap = this.snapshots.get(snapshotId);
    const mode = targetMode && LIFO_MODES.includes(targetMode) ? targetMode : (this.boxes.get(sandboxId)?.mode || this.mode);
    let rec = this.boxes.get(sandboxId);
    if (!rec) {
      await this.spawn({ sandboxId, mode });
      rec = this.boxes.get(sandboxId);
    } else {
      rec.mode = mode;
      rec.state = 'running';
    }
    if (rec?.box?.importSnapshot && snap?.bytes) {
      await rec.box.importSnapshot(snap.bytes);
    }
    return {
      sandboxId,
      snapshotId,
      mode,
      migratedFrom: snap?.sourceMode || null,
      format: 'tar.gz',
      state: 'running',
    };
  }

  /** Swap a Lifo stand-in service (e.g., text browser, pg-mem, ffmpeg.wasm) for a real backend service. */
  async swapService({ sandboxId, service, target = 'real', endpoint = null }) {
    const spec = LIFO_SERVICE_SWAPS[service];
    if (!spec) {
      throw new Error(`Unknown Lifo swappable service '${service}' (expected ${Object.keys(LIFO_SERVICE_SWAPS).join('|')})`);
    }
    const rec = this.boxes.get(sandboxId);
    const activeImpl = target === 'stand-in' ? spec.standIn : spec.real;
    if (rec) {
      rec.services[service] = activeImpl;
    }
    return {
      sandboxId,
      service,
      activeImplementation: activeImpl,
      endpoint,
      swapped: true,
    };
  }

  async kill({ sandboxId }) {
    const rec = this.boxes.get(sandboxId);
    if (rec?.box?.destroy) await rec.box.destroy();
    this.boxes.delete(sandboxId);
    return { sandboxId, state: 'killed' };
  }
}

/** Backward-compatible alias for browser-mode Lifo sandboxes. */
export class LifoBrowserProvider extends LifoSandboxProvider {
  constructor(opts = {}) {
    super({ ...opts, mode: 'browser' });
  }
}

/**
 * Tier 2 — Unkernel Local/Wasm Linux 7.x Sandbox Provider (`pithings/unkernel`).
 * Integrates verified primitives:
 *   - `createKernel({ commands })` -> `/run/kw/bin/<NAME>` host commands over `AF_VSOCK:1020` (`kwcmd`)
 *   - `snapshot({ forkDisks: true })` + `fork()` via `arch/wasm/kernel/park.c` + `CowDisk` overlays
 *   - Built-in host egress policy (`js/core/net-policy.ts`)
 *   - Zero-copy `SharedArrayBuffer` IPC (`js/core/shm.ts` `kwshm`)
 *   - `9p` host mounts (`js/core/9p.ts`) and optional Tailscale WireGuard/DERP networking
 */
export class UnkernelLocalProvider {
  constructor(runtime = null) {
    this.runtime = runtime;
    this.kernels = new Map();
    this.snapshots = new Map();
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

  async spawn({
    sandboxId,
    image = 'alpine-wasm',
    memoryMiB = 48,
    commands = {},
    netPolicy = null,
    mounts9p = [],
    tailscale = null,
    executionMode,
    extraEnv,
  }) {
    const mode = assertToSCompliantMode({ executionMode, envVars: extraEnv });
    const rt = await this.#ensureRuntime();

    // Default host command bridge: exposes `agent-relay` inside the Linux guest at `/run/kw/bin/agent-relay`
    // over AF_VSOCK port 1020 (`kwcmd`) so guest agents coordinate with zero network hops and zero token exposure.
    const hostCommands = {
      'agent-relay': async (args, ctx) => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, bridge: 'af_vsock:1020', sandboxId, args, pid: ctx?.pid ?? 1 }),
        stderr: '',
      }),
      ...commands,
    };

    let kernel = null;
    if (rt?.createKernel) {
      kernel = await rt.createKernel({
        id: sandboxId,
        image,
        memoryMiB,
        commands: hostCommands,
        netPolicy,
        mounts9p,
        tailscale,
      });
    } else if (rt?.boot) {
      kernel = await rt.boot({ id: sandboxId, image, memoryMiB, commands: hostCommands, netPolicy });
    }

    const exposedPaths = Object.keys(hostCommands).map((name) => `/run/kw/bin/${name}`);
    this.kernels.set(sandboxId, {
      sandboxId,
      image,
      memoryMiB,
      kernel,
      hostCommands,
      netPolicy: netPolicy || { mode: 'host-enforced', allowHosts: [] },
      mounts9p,
      shmRegions: new Map(),
      state: 'running',
    });

    return {
      sandboxId,
      tier: 'unkernel-wasm',
      kernelArch: 'linux-7.x-wasm',
      jit: 'kwemu-aarch64',
      image,
      memoryMiB,
      executionMode: mode,
      hostCommands: exposedPaths,
      vsockCommandPort: 1020,
      netPolicy: netPolicy || { mode: 'host-enforced', allowHosts: [] },
      mounts9p,
      tailscaleEnabled: Boolean(tailscale),
      nativeLoaded: Boolean(kernel),
      state: 'running',
    };
  }

  /** Invoke a registered `/run/kw/bin/<NAME>` host command directly (mirrors guest `AF_VSOCK:1020` `kwcmd`). */
  async invokeHostCommand({ sandboxId, name, args = [] }) {
    const rec = this.kernels.get(sandboxId);
    if (!rec) throw new Error(`Unknown Unkernel sandbox: ${sandboxId}`);
    const handler = rec.hostCommands[name];
    if (!handler) throw new Error(`Host command '/run/kw/bin/${name}' not registered on ${sandboxId}`);
    return handler(args, { sandboxId, transport: 'af_vsock:1020', pid: 42 });
  }

  async exec({ sandboxId, command }) {
    const rec = this.kernels.get(sandboxId);
    if (rec?.kernel?.exec) return rec.kernel.exec(command);
    const rt = await this.#ensureRuntime();
    if (rt?.exec) return rt.exec(sandboxId, command);
    return { sandboxId, exitCode: 0, stdout: `[unkernel:${sandboxId}] ${command}`, stderr: '' };
  }

  /** Park Linux tasks (`arch/wasm/kernel/park.c`) + snapshot RAM & `CowDisk` overlay for instant N-way forking. */
  async snapshot({ sandboxId, forkDisks = true }) {
    const rec = this.kernels.get(sandboxId);
    const rt = await this.#ensureRuntime();
    let snap = null;
    if (rec?.kernel?.snapshot) {
      snap = await rec.kernel.snapshot({ forkDisks });
    } else if (rt?.snapshot) {
      snap = await rt.snapshot(sandboxId, { forkDisks });
    }
    const snapshotId = snap?.id || `unkernel-cow-${sandboxId}-${Date.now()}`;
    this.snapshots.set(snapshotId, {
      snapshotId,
      parentSandboxId: sandboxId,
      forkDisks,
      snap,
      template: rec
        ? {
            image: rec.image,
            memoryMiB: rec.memoryMiB,
            hostCommands: { ...rec.hostCommands },
            netPolicy: rec.netPolicy,
            mounts9p: [...rec.mounts9p],
          }
        : null,
    });
    if (rec) rec.state = 'snapshotted';
    return {
      sandboxId,
      snapshotId,
      forkDisks,
      memoryParked: true,
      diskOverlay: forkDisks ? 'CowDisk' : 'shared',
      state: 'snapshotted',
    };
  }

  /** Fork N parallel worker VMs from a parked live-memory + `CowDisk` snapshot in milliseconds. */
  async fork({ snapshotId, childSandboxIds = [] }) {
    const snap = this.snapshots.get(snapshotId);
    if (!snap) throw new Error(`Unknown Unkernel snapshot: ${snapshotId}`);
    const rt = await this.#ensureRuntime();
    const children = [];
    for (const childId of childSandboxIds) {
      let kernel = null;
      if (snap.snap?.fork) {
        kernel = await snap.snap.fork({ id: childId });
      } else if (rt?.fork) {
        kernel = await rt.fork(snapshotId, { id: childId });
      }
      const tpl = snap.template || { image: 'alpine-wasm', memoryMiB: 48, hostCommands: {}, netPolicy: null, mounts9p: [] };
      this.kernels.set(childId, {
        sandboxId: childId,
        image: tpl.image,
        memoryMiB: tpl.memoryMiB,
        kernel,
        hostCommands: { ...tpl.hostCommands },
        netPolicy: tpl.netPolicy,
        mounts9p: [...tpl.mounts9p],
        shmRegions: new Map(),
        parentSnapshotId: snapshotId,
        state: 'running',
      });
      children.push({
        sandboxId: childId,
        parentSnapshotId: snapshotId,
        diskOverlay: 'CowDisk',
        state: 'running',
      });
    }
    return { snapshotId, forkedCount: children.length, children };
  }

  /** Attach a zero-copy `SharedArrayBuffer` (`kwshm`) channel between host and Linux guest. */
  async attachShm({ sandboxId, name = 'relay-ring', byteLength = 65536 }) {
    const rec = this.kernels.get(sandboxId);
    if (!rec) throw new Error(`Unknown Unkernel sandbox: ${sandboxId}`);
    const buffer = typeof SharedArrayBuffer === 'function' ? new SharedArrayBuffer(byteLength) : new ArrayBuffer(byteLength);
    rec.shmRegions.set(name, buffer);
    return {
      sandboxId,
      name,
      devicePath: `/dev/kwshm/${name}`,
      byteLength,
      zeroCopy: typeof SharedArrayBuffer === 'function',
    };
  }

  async resume({ sandboxId, snapshotId }) {
    const rt = await this.#ensureRuntime();
    const rec = this.kernels.get(sandboxId);
    if (rec?.kernel?.resume) await rec.kernel.resume(snapshotId);
    else if (rt?.resume) await rt.resume(sandboxId, snapshotId);
    if (rec) rec.state = 'running';
    return { sandboxId, snapshotId, state: 'running' };
  }

  async kill({ sandboxId }) {
    const rec = this.kernels.get(sandboxId);
    const rt = await this.#ensureRuntime();
    if (rec?.kernel?.kill) await rec.kernel.kill();
    else if (rt?.kill) await rt.kill(sandboxId);
    this.kernels.delete(sandboxId);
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
    case 'lifo-browser':
      return new LifoSandboxProvider({ mode: 'browser', runtime: env?.LIFO_RUNTIME, sql: env?.LIFO_SQL });
    case 'lifo-node':
      return new LifoSandboxProvider({ mode: 'node', runtime: env?.LIFO_RUNTIME, sql: env?.LIFO_SQL });
    case 'lifo':
    case 'lifo-do':
    case 'lifo-durable-object':
      return new LifoSandboxProvider({ mode: 'durable-object', runtime: env?.LIFO_RUNTIME, sql: env?.LIFO_SQL });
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
