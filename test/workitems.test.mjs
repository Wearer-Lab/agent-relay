// Work-item hierarchy, recursive progress rollup, markdown import and CLI/MCP surfaces.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {SKIP_NO_BIN, cliJson, runCli, startDaemon, startMcp, tempDir} from './support/v2-client.mjs';

test('upsert/list/complete/move/remove maintain rows and recursive CTE progress', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  const root = await d.rpc('work_upsert', {id: 'r', kind: 'roadmap', title: 'Roadmap', state: 'open', owner: 'a'});
  assert.equal(root.id, 'r');
  const epic = await d.rpc('work_upsert', {id: 'e', parentId: 'r', kind: 'epic', title: 'Epic', state: 'open', branch: 'feat/work'});
  assert.equal(epic.id, 'e');
  const t1 = await d.rpc('work_upsert', {id: 't1', parentId: 'e', kind: 'task', title: 'Task 1', state: 'open', owner: 'a'});
  assert.equal(t1.id, 't1');
  await d.rpc('work_upsert', {id: 't2', kind: 'task', title: 'Task 2', state: 'open'});
  let progress = await d.rpc('work_tree');
  assert.deepEqual(progress, {total: 4, done: 0, percent: 0}, 'roots and nested children are counted by the CTE');
  // Updating an existing id preserves fields not supplied and updates the rest.
  await d.rpc('work_upsert', {id: 't1', title: 'Task 1 renamed', state: 'open'});
  const listed = (await d.rpc('work_list')).items;
  const row = listed.find(item => item.id === 't1');
  assert.equal(row.title, 'Task 1 renamed');
  assert.equal(row.parent_id, 'e');
  assert.equal(row.owner, 'a');
  assert.equal(listed.find(item => item.id === 'e').branch, 'feat/work');

  // Completing marks done and rolls up.
  assert.equal((await d.rpc('work_complete', {id: 't1'})).completed, true);
  progress = await d.rpc('work_tree');
  assert.equal(progress.done, 1);
  assert.equal(progress.total, 4);
  assert.equal(progress.percent, 25);
  assert.equal((await d.rpc('work_complete', {id: 'missing'})).completed, false);

  // Move changes parent and sort order; remove deletes only the named row.
  assert.equal((await d.rpc('work_move', {id: 't1', parentId: 'r', sortOrder: 3})).moved, true);
  assert.equal((await d.rpc('work_list')).items.find(item => item.id === 't1').parent_id, 'r');
  assert.equal((await d.rpc('work_remove', {id: 'e'})).removed, true);
  assert.equal((await d.rpc('work_remove', {id: 'e'})).removed, false);
  const after = (await d.rpc('work_list')).items;
  assert.deepEqual(after.map(item => item.id).sort(), ['r', 't1', 't2']);
  // Progress counts only nodes reachable from parent_id IS NULL roots (r -> t1, plus t2).
  assert.deepEqual(await d.rpc('work_tree'), {total: 3, done: 1, percent: 33.3});
  assert.equal((await d.rpc('work_complete', {id: 't2'})).completed, true);
  assert.deepEqual(await d.rpc('work_tree'), {total: 3, done: 2, percent: 66.7});
});

test('tasks are stored per room and survive restart', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-work-restart-');
  const first = await startDaemon(t, {root});
  await first.rpc('work_upsert', {id: 't1', kind: 'task', title: 'Persistent work', owner: 'a'});
  const otherDir = path.join(root, 'other');
  await fs.mkdir(otherDir);
  const other = await fs.realpath(otherDir);
  await first.rpc('work_upsert', {id: 't9', kind: 'task', title: 'Other room'}, {project: other});
  await first.stop();
  const second = await startDaemon(t, {root});
  const items = (await second.rpc('work_list')).items;
  assert.deepEqual(items.map(item => [item.id, item.title]), [['t1', 'Persistent work']]);
  assert.equal((await second.rpc('work_list', {}, {project: other})).items[0].title, 'Other room');
  assert.equal((await second.rpc('work_tree', {}, {project: other})).total, 1);
});

test('markdown import builds a hierarchical work tree, metadata and progress', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const file = path.join(d.root, 'ROADMAP.md');
  await fs.writeFile(file, [
    '# Agent Relay v2',
    '## Phase 1: Storage',
    'Labels: rust, sqlite',
    'Priority: p0',
    '### Epic: WAL',
    '- [x] Durable store',
    '- [ ] History API',
    '  - [ ] Pagination',
    '  - [x] Reply chains',
    '## Phase 2: CLI',
    '- [ ] Ship binary',
    '',
  ].join('\n'));
  const imported = cliJson(['--db', d.dbPath, '--uds', d.udsPath, '--project', d.project, 'work-import', file]);
  assert.equal(imported.imported, 9);
  const exported = cliJson(['--db', d.dbPath, '--uds', d.udsPath, '--project', d.project, 'export']);
  assert.equal(exported.workItems.length, 9);
  const items = exported.workItems;
  const roadmap = items.find(item => item.kind === 'roadmap');
  assert.equal(roadmap.title, 'Agent Relay v2');
  const phases = items.filter(item => item.kind === 'phase').sort((a, b) => a.sort_order - b.sort_order);
  assert.deepEqual(phases.map(item => item.title), ['Phase 1: Storage', 'Phase 2: CLI']);
  assert.deepEqual(phases[0].labels, ['rust', 'sqlite']);
  assert.equal(phases[0].priority, 'p0');
  assert.equal(phases[0].parent_id, roadmap.id);
  const phasesForParent = items.filter(item => item.parent_id === phases[0].id).map(item => item.kind);
  assert.ok(phasesForParent.includes('epic'));
  const done = items.filter(item => item.state === 'done').map(item => item.title).sort();
  assert.deepEqual(done, ['Durable store', 'Reply chains']);
  const history = items.find(item => item.title === 'History API');
  const children = items.filter(item => item.parent_id === history.id).map(item => item.title).sort();
  assert.deepEqual(children, ['Pagination', 'Reply chains'], 'indented checkboxes become todo children');
  const todo = items.find(item => item.title === 'Pagination');
  assert.equal(todo.kind, 'todo');
  assert.equal(todo.state, 'open');
  const progress = (await d.rpc('work_tree')).total;
  assert.equal(progress, 9);
  // Importing the same markdown again appends a new tree; queries remain deterministic.
  const again = await d.rpc('work_import', {markdown: '# Second\n- [ ] one'});
  assert.equal(again.imported, 2);
});

test('CLI work commands manage the same rows and report errors for missing files', {skip: SKIP_NO_BIN}, async t => {
  const root = await tempDir(t, 'relay-work-cli-');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const db = path.join(root, 'relay.db');
  const uds = path.join(root, 'relay.sock');
  const base = ['--db', db, '--uds', uds, '--project', project];
  const upsert = cliJson([...base, 'task-upsert', '--id', 'plan', '--kind', 'roadmap', '--title', 'Plan', '--state', 'open']);
  assert.equal(upsert.id, 'plan');
  const child = cliJson([...base, 'task-upsert', '--id', 'task-1', '--parent-id', 'plan', '--kind', 'task', '--title', 'Build', '--owner', 'bob', '--branch', 'feat/x']);
  assert.equal(child.id, 'task-1');
  const listed = cliJson([...base, 'tasks']);
  assert.equal(listed.items.length, 2);
  assert.equal(listed.items.find(item => item.id === 'task-1').owner, 'bob');
  assert.equal(listed.progress.total, 2);
  assert.equal(cliJson([...base, 'task-complete', '--id', 'task-1']).completed, true);
  assert.equal(cliJson([...base, 'tasks']).progress.done, 1);
  assert.equal(cliJson([...base, 'tasks']).progress.percent, 50);
  const missing = runCli([...base, 'work-import', path.join(root, 'missing.md')]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /No such file|not found/i);
});

test('MCP relay_tasks and relay_roadmap expose the work hierarchy and validation errors', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  await mcp.request('initialize');
  const tools = (await mcp.request('tools/list')).tools;
  assert.ok(tools.some(tool => tool.name === 'relay_tasks'));
  assert.ok(tools.some(tool => tool.name === 'relay_roadmap'));
  const epic = await mcp.callTool('relay_tasks', {action: 'upsert', id: 'epic', kind: 'epic', title: 'Epic', owner: 'a', branch: 'feat/work'});
  assert.equal(epic.ok, true);
  const child = await mcp.callTool('relay_tasks', {action: 'upsert', id: 'child', kind: 'task', title: 'Child', parentId: 'epic'});
  assert.equal(child.ok, true);
  const listed = await mcp.callTool('relay_tasks', {action: 'list'});
  assert.equal(listed.items.length, 2);
  assert.equal(listed.items.find(item => item.id === 'child').parent_id, 'epic');
  const done = await mcp.callTool('relay_tasks', {action: 'complete', id: 'child'});
  assert.equal(done.completed, true);
  const roadmap = await mcp.callTool('relay_roadmap', {});
  assert.equal(roadmap.ok, true);
  assert.equal(roadmap.items.length, 2);
  assert.equal(roadmap.progress.done, 1);
  assert.equal(roadmap.progress.total, 2);
  const tree = await mcp.callTool('relay_tasks', {action: 'tree'});
  assert.equal(tree.ok, true);
  assert.equal(tree.progress.done, 1);
  const imported = await mcp.callTool('relay_tasks', {action: 'import', markdown: '# Roadmap\n- [ ] one\n- [x] two'});
  assert.equal(imported.ok, true);
  assert.equal(imported.imported, 3);
  // Missing/invalid action falls back to the list shape rather than crashing the server.
  const unknownAction = await mcp.callTool('relay_tasks', {action: 'definitely-not-an-action'});
  assert.equal(unknownAction.ok, true);
  assert.ok(Array.isArray(unknownAction.items));
  const unknownTool = await mcp.callTool('relay_not_a_tool', {});
  assert.equal(unknownTool.ok, false);
});
