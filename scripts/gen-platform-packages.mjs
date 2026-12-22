#!/usr/bin/env node
// Generates the 5 platform-specific npm optionalDependency package manifests for v2.0.0.
import fs from 'node:fs';
import path from 'node:path';

const TARGETS = [
  { pkg: 'agent-relay-darwin-arm64', os: 'darwin', cpu: 'arm64', bin: 'agent-relay' },
  { pkg: 'agent-relay-darwin-x64', os: 'darwin', cpu: 'x64', bin: 'agent-relay' },
  { pkg: 'agent-relay-linux-x64', os: 'linux', cpu: 'x64', bin: 'agent-relay' },
  { pkg: 'agent-relay-linux-arm64', os: 'linux', cpu: 'arm64', bin: 'agent-relay' },
  { pkg: 'agent-relay-win32-x64', os: 'win32', cpu: 'x64', bin: 'agent-relay.exe' },
];

const version = process.argv[2] || '2.0.0';
const outRoot = path.resolve('packaging/npm');

for (const t of TARGETS) {
  const dir = path.join(outRoot, t.pkg);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const manifest = {
    name: `@wearer-haitch/${t.pkg}`,
    version,
    description: `Prebuilt native Rust binary for @wearer-haitch/agent-relay (${t.os}-${t.cpu})`,
    license: 'MIT',
    os: [t.os],
    cpu: [t.cpu],
    files: [`bin/${t.bin}`],
    repository: { type: 'git', url: 'https://github.com/Wearer-Lab/agent-relay.git' },
  };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}
console.log(`Generated ${TARGETS.length} platform npm manifests in ${outRoot}`);
