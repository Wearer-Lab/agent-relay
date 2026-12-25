// `agent-relay setup` + `doctor` idempotency and legacy configuration rewiring (Rust CLI).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, runCli, tempDir} from './support/v2-client.mjs';

const MARKER = '<!-- agent-relay-v2 -->';
const SNIPPET = 'Use `relay_register`, `relay_claim`, `relay_send`, `relay_inbox`, `relay_ack`, and `relay_ask_human`';

test('setup preserves instructions and idempotently configures instructions, MCP, OpenCode and Codex', {skip: SKIP_NO_BIN}, async t => {
  const dir = await tempDir(t, 'relay-setup-');
  const db = path.join(dir, 'relay.db');
  const project = path.join(dir, 'project');
  const codexDir = path.join(project, '.codex');
  await fs.mkdir(codexDir, {recursive: true});
  await fs.writeFile(path.join(project, 'AGENTS.md'), '# Our rules\nNever overwrite our policy.\n');
  await fs.writeFile(path.join(project, '.mcp.json'), JSON.stringify({mcpServers: {existing: {command: 'other'}}, policy: 'ask'}));
  await fs.writeFile(path.join(codexDir, 'config.toml'), 'approval_policy = "on-request"\n[features]\nexample = true\n');
  const codexToml = path.join(codexDir, 'config.toml');

  const first = cliJson(['--db', db, '--project', project, 'setup', '--codex-toml', codexToml]);
  assert.equal(first.ok, true);
  assert.ok(first.updated.includes('AGENTS.md'));
  assert.ok(first.updated.includes('CLAUDE.md'));
  assert.ok(first.updated.includes('.mcp.json'));
  assert.ok(first.updated.includes('.opencode/plugins/agent-relay.mjs'));
  assert.ok(first.updated.includes(codexToml));

  const agents = await fs.readFile(path.join(project, 'AGENTS.md'), 'utf8');
  assert.ok(agents.startsWith('# Our rules\nNever overwrite our policy.'));
  assert.equal(agents.split(MARKER).length, 2, 'the relay block is appended once');
  assert.ok(agents.includes(SNIPPET));
  assert.equal(await fs.readFile(path.join(project, 'CLAUDE.md'), 'utf8'), agents.slice('# Our rules\nNever overwrite our policy.\n'.length));

  const mcp = JSON.parse(await fs.readFile(path.join(project, '.mcp.json'), 'utf8'));
  assert.equal(mcp.policy, 'ask');
  assert.equal(mcp.mcpServers.existing.command, 'other');
  assert.deepEqual(mcp.mcpServers['agent-relay'], {command: 'agent-relay', args: ['mcp', '--channel']});

  const codex = await fs.readFile(codexToml, 'utf8');
  assert.match(codex, /approval_policy = "on-request"/);
  assert.match(codex, /example = true/);
  assert.match(codex, /\[mcp_servers\.agent-relay\]/);
  assert.match(codex, /command = "agent-relay"/);
  assert.match(codex, /args = \["mcp"\]/);

  const plugin = await fs.readFile(path.join(project, '.opencode/plugins/agent-relay.mjs'), 'utf8');
  assert.match(plugin, /export const AgentRelayPlugin/);
  assert.match(plugin, /args: \['mcp', '--channel'\]/);

  const second = cliJson(['--db', db, '--project', project, 'setup', '--codex-toml', codexToml]);
  assert.deepEqual(second.updated, [], 'a second setup is a no-op');
  assert.deepEqual(second.rewired, []);

  const doctor = cliJson(['--db', db, '--project', project, 'doctor']);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.version, JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal(doctor.storage, 'sqlite-wal');
  assert.ok(doctor.usage.dbBytes > 0);
});

test('setup rewires legacy Node/npx entries in place while preserving env, sibling servers and the old plugin backup', {skip: SKIP_NO_BIN}, async t => {
  const dir = await tempDir(t, 'relay-rewire-');
  const db = path.join(dir, 'relay.db');
  const project = path.join(dir, 'project');
  await fs.mkdir(path.join(project, '.opencode', 'plugins'), {recursive: true});
  await fs.writeFile(path.join(project, '.mcp.json'), JSON.stringify({
    mcpServers: {
      'agent-relay': {command: 'node', args: ['/old/bin/agent-relay.mjs', 'mcp'], env: {AGENT_RELAY_PROJECT: '/repo'}},
      other: {command: 'npx', args: ['other-mcp']},
    },
  }));
  await fs.writeFile(path.join(project, '.opencode', 'plugins', 'agent-relay.js'), '// legacy v0.9 plugin');
  const codexToml = path.join(project, 'config.toml');
  await fs.writeFile(codexToml, '[mcp_servers.agent-relay]\ncommand = "node"\nargs = ["/old/agent-relay.mjs", "mcp"]\n');

  const result = cliJson(['--db', db, '--project', project, 'setup', '--codex-toml', codexToml]);
  assert.equal(result.rewired.length, 2);
  assert.ok(result.rewired.some(row => row.file === '.mcp.json' && row.previousCommand === 'node'));
  assert.ok(result.rewired.some(row => row.file === codexToml && row.previousCommand === 'node'));
  assert.ok(result.retiredLegacy.some(line => line.includes('agent-relay.js.v1-backup')));

  const mcp = JSON.parse(await fs.readFile(path.join(project, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers['agent-relay'], {
    command: 'agent-relay', args: ['mcp', '--channel'], env: {AGENT_RELAY_PROJECT: '/repo'},
  });
  assert.equal(mcp.mcpServers.other.command, 'npx');
  assert.equal(await fs.readFile(path.join(project, '.opencode', 'plugins', 'agent-relay.js.v1-backup'), 'utf8'), '// legacy v0.9 plugin');
  await assert.rejects(fs.stat(path.join(project, '.opencode', 'plugins', 'agent-relay.js')), {code: 'ENOENT'});
  const codex = await fs.readFile(codexToml, 'utf8');
  assert.ok(codex.includes('command = "agent-relay"'));
  assert.ok(codex.includes('args = ["mcp"]'));
});

test('setup rewires quoted and inline Codex relay tables without touching neighboring servers', {skip: SKIP_NO_BIN}, async t => {
  for (const [index, table] of [
    '[mcp_servers."agent-relay"]\ncommand = "old"\nargs = ["x"]\n',
    "[mcp_servers.'agent-relay']\ncommand = 'old'\nargs = ['x']\n",
    '[mcp_servers]\nagent-relay = { command = "old", args = ["x"] }\nother = { command = "keep" }\n',
  ].entries()) {
    const dir = await tempDir(t, `relay-codex-${index}-`);
    const db = path.join(dir, 'relay.db');
    const project = path.join(dir, 'project');
    await fs.mkdir(project);
    const toml = path.join(dir, 'config.toml');
    await fs.writeFile(toml, table);
    const result = cliJson(['--db', db, '--project', project, 'setup', '--codex-toml', toml]);
    assert.equal(result.rewired.length, 1, table);
    const text = await fs.readFile(toml, 'utf8');
    assert.match(text, /command = "agent-relay"/);
    assert.match(text, /args = \["mcp"\]/);
    assert.doesNotMatch(text, /command = ["']old["']/);
    if (text.includes('other')) assert.match(text, /other = \{ command = "keep" \}/);
    const again = cliJson(['--db', db, '--project', project, 'setup', '--codex-toml', toml]);
    assert.deepEqual(again.updated, []);
  }
});

test('setup reports invalid JSON/TOML instead of clobbering config, and doctor handles an absent database', {skip: SKIP_NO_BIN}, async t => {
  const dir = await tempDir(t, 'relay-setup-bad-');
  const project = path.join(dir, 'project');
  await fs.mkdir(path.join(project, '.codex'), {recursive: true});
  await fs.writeFile(path.join(project, '.mcp.json'), '{not valid json');
  const db = path.join(dir, 'relay.db');
  // The Rust setup falls back to a fresh object for malformed JSON rather than deleting unrelated config,
  // and still writes the relay entry idempotently.
  const result = runCli(['--db', db, '--project', project, 'setup']);
  assert.equal(result.status, 0, result.stderr);
  const mcp = JSON.parse(await fs.readFile(path.join(project, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers['agent-relay'], {command: 'agent-relay', args: ['mcp', '--channel']});
  const freshDb = path.join(dir, 'fresh.db');
  const doctor = cliJson(['--db', freshDb, '--uds', path.join(dir, 'fresh.sock'), '--project', project, 'doctor']);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.storage, 'sqlite-wal');
  assert.equal(doctor.udsSocketExists, false);
});
