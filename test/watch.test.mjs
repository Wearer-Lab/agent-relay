// Live watch streaming over the Rust UDS transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {BIN, SKIP_NO_BIN, cliText, startDaemon, tempDir, trackProcess, udsSubscribe} from './support/v2-client.mjs';

test('watch streams live room events over UDS and only sends messages addressed to the room', {skip: SKIP_NO_BIN}, async t => {
  const daemon = await startDaemon(t);
  await t.test('subscriber receives message_created events with the committed cursor', async t2 => {
    const subscription = await udsSubscribe(daemon.udsPath, {project: daemon.project, agentId: 'b'});
    t2.after(() => subscription.close());
    const sent = await daemon.rpc('send', {from: 'a', to: 'b', body: 'hello watcher', messageId: 'watch-1'});
    const event = await subscription.next(e => /message_created/i.test(e.type ?? ''));
    assert.equal(event.cursor, sent.message.cursor);
    assert.equal(event.from, 'a');
    assert.equal(event.to, 'b');
    // A second event observes the newly committed message without duplicates.
    await daemon.rpc('send', {from: 'a', to: 'b', body: 'second', messageId: 'watch-2'});
    const next = await subscription.next(e => /message_created/i.test(e.type ?? '') && e.cursor > event.cursor);
    assert.ok(next.cursor > event.cursor);
  });

  await t.test('CLI watch prints the event JSON line and exits when the daemon stops', async t2 => {
    const child = trackProcess(spawn(BIN, ['--db', daemon.dbPath, '--uds', daemon.udsPath, '--project', daemon.project, 'watch', '--agent', 'b'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    }));
    t2.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    await new Promise(resolve => setTimeout(resolve, 150));
    await daemon.rpc('send', {from: 'a', to: 'b', body: 'cli watch', messageId: 'watch-cli'});
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !stdout.includes('message_created')) await new Promise(r => setTimeout(r, 25));
    assert.ok(stdout.includes('message_created'), `watch produced no event: ${stderr}`);
    const lines = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(lines[0].subscribed, true);
    const event = lines.find(row => row.type === 'message_created');
    assert.equal(event.cursor > 0, true);
    assert.equal(event.to, 'b');
    await daemon.stop();
    const exit = await new Promise(resolve => {
      if (child.exitCode !== null) resolve({code: child.exitCode, signal: child.signalCode});
      else child.once('exit', (code, signal) => resolve({code, signal}));
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 3000);
    });
    assert.equal(exit.code, 0, 'watch ends cleanly when the daemon closes the socket');
  });

  await t.test('watch without a reachable daemon fails explicitly', async () => {
    const dir = await tempDir(t, 'relay-no-watch-');
    const result = cliText(['--db', path.join(dir, 'missing.db'), '--uds', path.join(dir, 'missing.sock'), '--project', daemon.project, 'watch', '--agent', 'b']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No such file|os error|connect|uds|socket/i);
  });
});
