#!/usr/bin/env node
// Generates the 5 platform-specific npm optionalDependency package manifests.
//
// Usage:
//   node scripts/gen-platform-packages.mjs [version]
//
// The version defaults to the root package.json version. Binary contents are
// not stored in git: the release workflow (and the manual publishing guide in
// docs/publishing.md) copies each built native binary into
// packaging/npm/<package>/bin/<binary> and sets its executable bit (chmod +x)
// before `npm pack` / `npm publish`, so the published tarball preserves mode
// 0755 for Unix targets.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const TARGETS = [
  { pkg: 'agent-relay-darwin-arm64', os: 'darwin', cpu: 'arm64', bin: 'agent-relay' },
  { pkg: 'agent-relay-darwin-x64', os: 'darwin', cpu: 'x64', bin: 'agent-relay' },
  { pkg: 'agent-relay-linux-x64', os: 'linux', cpu: 'x64', bin: 'agent-relay' },
  { pkg: 'agent-relay-linux-arm64', os: 'linux', cpu: 'arm64', bin: 'agent-relay' },
  { pkg: 'agent-relay-win32-x64', os: 'win32', cpu: 'x64', bin: 'agent-relay.exe' },
];

const root = fileURLToPath(new URL('../', import.meta.url));
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = process.argv[2] || rootPkg.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Invalid package version: ${version}`);
  process.exit(1);
}

const outRoot = path.join(root, 'packaging', 'npm');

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
    repository: { type: 'git', url: 'git+https://github.com/Wearer-Lab/agent-relay.git' },
    homepage: 'https://relay.next-notes.com/',
    bugs: { url: 'https://github.com/Wearer-Lab/agent-relay/issues' },
    publishConfig: {
      access: 'public',
      registry: 'https://registry.npmjs.org/',
      provenance: true,
    },
  };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}
console.log(`Generated ${TARGETS.length} platform npm manifests in ${path.relative(root, outRoot)} (version ${version})`);
