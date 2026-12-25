// MCP 64 KiB pagination and immutable page retrieval through the native MCP server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SKIP_NO_BIN, startDaemon, startMcp} from './support/v2-client.mjs';

const PAGE_LIMIT = 64 * 1024;

async function recover(mcp, first) {
  assert.equal(first.paginated, true);
  assert.ok(first.pageId);
  assert.ok(first.totalPages >= 2);
  let text = first.text;
  for (let page = 2; page <= first.totalPages; page++) {
    const chunk = await mcp.callTool('relay_read_page', {pageId: first.pageId, page});
    assert.equal(chunk.ok, true);
    assert.equal(chunk.page, page);
    assert.equal(chunk.totalPages, first.totalPages);
    assert.ok(Buffer.byteLength(chunk.text) <= PAGE_LIMIT);
    text += chunk.text;
  }
  return text;
}

test('oversized MCP responses paginate losslessly and relay_read_page reassembles complete JSON', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'sender', runner: 'test'});
  await d.rpc('register', {agentId: 'reader', runner: 'test'});
  const bigBody = '\u0000"\\漢😀'.repeat(6000);
  for (let i = 0; i < 4; i++) {
    await d.rpc('send', {from: 'sender', to: 'reader', body: `${i}:${bigBody}`, messageId: `big-${i}`});
  }
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  const page = await mcp.callTool('relay_history', {limit: 10});
  assert.equal(page.paginated, true);
  const text = await recover(mcp, page);
  const decoded = JSON.parse(text);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.messages.length, 4);
  assert.equal(decoded.messages[0].body, `0:${bigBody}`);
  assert.equal(decoded.messages[3].body, `3:${bigBody}`);
});

test('page retries are stable, out-of-range pages fail explicitly, and unknown page ids are reported', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  await d.rpc('send', {from: 'a', to: 'b', body: 'z'.repeat(90_000), messageId: 'large'});
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  const page = await mcp.callTool('relay_history', {limit: 1});
  const first = await mcp.callTool('relay_read_page', {pageId: page.pageId, page: 1});
  const again = await mcp.callTool('relay_read_page', {pageId: page.pageId, page: 1});
  assert.deepEqual(again, first, 'reading the same page twice returns the same immutable bytes');
  assert.equal(first.text, page.text);
  const outOfRange = await mcp.callTool('relay_read_page', {pageId: page.pageId, page: 999});
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.error, /out of range/i);
  const unknown = await mcp.callTool('relay_read_page', {pageId: 'no-such-page', page: 1});
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown pageId/i);
  // Page indexes are 1-based; page 0 is out of range rather than a second copy of page 1.
  const zero = await mcp.callTool('relay_read_page', {pageId: page.pageId, page: 0});
  assert.equal(zero.ok, false);
});

test('complete payloads around the 64 KiB boundary either stay whole or offer a recoverable continuation', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('register', {agentId: 'b', runner: 'test'});
  const mcp = startMcp(t, {dbPath: d.dbPath, udsPath: d.udsPath, project: d.project});
  let cursor = 0;
  for (const size of [60_000, 63_000, 65_500, 65_536, 65_537]) {
    const sent = await d.rpc('send', {from: 'a', to: 'b', body: 'x'.repeat(size), messageId: `boundary-${size}`});
    const result = await mcp.callTool('relay_inbox', {agentId: 'b', limit: 1});
    if (result.paginated) {
      const text = await recover(mcp, result);
      const decoded = JSON.parse(text);
      assert.equal(decoded.messages.length, 1);
      assert.equal(decoded.messages[0].cursor, sent.message.cursor);
    } else {
      assert.equal(result.ok, true);
      assert.equal(result.messages.length, 1);
      assert.equal(result.messages[0].cursor, sent.message.cursor);
    }
    await d.rpc('ack', {agentId: 'b', through: sent.message.cursor});
    cursor = sent.message.cursor;
  }
  assert.ok(cursor >= 5);
});
