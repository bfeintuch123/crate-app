'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const { getEventListeners, once } = require('node:events');
const https = require('node:https');
const { PassThrough } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { gzipSync } = require('node:zlib');
const { FigmaParser, configureFigmaStreamReaderLauncher } = require('../parsers/figma');
const { trackFigmaNetworkOperation, finalizeFigmaNetworkOperationTracking } = require('../parsers/figma-network');

// Keep the real node-fetch response pipeline. Supply the native reply in
// place of a socket and count what reaches the reader before any timeout.
async function startRead(t, headers, options = {}) {
  const incoming = Object.assign(new PassThrough({ autoDestroy: false }), {
    statusCode: 200, headers, complete: false,
  });
  const send = t.mock.method(https.globalAgent, 'addRequest', request => {
    queueMicrotask(() => request.emit('response', incoming));
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const counts = { checks: 0, kills: 0, ends: 0, bytes: 0, statuses: [] };
  FigmaParser.configureStreamRetryPolicy(() => { counts.checks++; return false; });
  FigmaParser.configureRequestObserver(({ status }) => counts.statuses.push(status));
  let reply;
  configureFigmaStreamReaderLauncher(() => ({
    onMessage(receive) {
      reply = receive;
      counts.ack = bytes => receive({ type: 'ack', bytes });
    },
    onExit() {},
    postMessage(message) {
      if (message.type === 'chunk') counts.bytes += message.data.length;
      if (message.type === 'end') {
        counts.ends++;
        reply({ type: 'done', summary: { scope: { scopeMode: 'entire-file' }, imageNodeIds: [] } });
      }
    },
    kill() { counts.kills++; },
    release() {},
  }));
  t.after(() => {
    FigmaParser.configureStreamRetryPolicy(null);
    FigmaParser.configureRequestObserver(null);
    configureFigmaStreamReaderLauncher(null);
  });

  const pending = new FigmaParser().extractAssetsFromFileKey('K', null, null, {
    token: 'synthetic', ...options,
  });
  await nextTurn();
  return { incoming, counts, pending, send };
}

test('an incomplete Figma response reaches the retry policy without a stall timer firing', async t => {
  // One advertised byte is missing even though the JSON parses.
  const payload = Buffer.from('{"document":{"type":"DOCUMENT","children":[]}}');
  const { incoming, counts, pending, send } = await startRead(t, { 'content-length': String(payload.length + 1) });
  incoming.write(payload);
  await nextTurn();
  assert.equal(counts.bytes, payload.length);
  assert.equal(counts.checks, 0, 'an open response can still deliver the last byte');
  incoming.destroy();
  await nextTurn();
  await nextTurn();
  const checksBeforeTimeout = counts.checks;
  t.mock.timers.tick(60_000);
  const result = await pending;
  assert.equal(checksBeforeTimeout, 1);
  assert.equal(counts.checks, 1);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(counts.kills, 1);
  assert.deepEqual(counts.statuses, [200]);
  assert.equal(result.scope.fileFetchFailureReason, 'timeout');
  assert.deepEqual(result.assets, []);
});

async function readToGzipPadding(t, { signal, remaining = 1 } = {}) {
  const json = Buffer.from('{"document":{"type":"DOCUMENT","children":[]}}');
  // Gunzip reaches EOF on the first padding byte, with more still due.
  const padded = Buffer.concat([gzipSync(json), Buffer.alloc(1)]);
  const decoded = Promise.withResolvers();
  const read = await startRead(t, {
    'content-length': String(padded.length + remaining), 'content-encoding': 'gzip',
  }, { signal, onProgress: decoded.resolve });
  read.incoming.write(padded);
  await Promise.race([decoded.promise, read.pending]);
  await nextTurn();
  assert.equal(read.counts.bytes, json.length);
  assert.equal(read.counts.ends, 0);
  assert.equal(read.counts.checks, 0);
  return read;
}

test('a gzip decoder ending before the declared HTTP length cannot complete a Figma read', async t => {
  const { incoming, counts, pending, send } = await readToGzipPadding(t);
  incoming.destroy();
  await once(incoming, 'close');
  await nextTurn();
  const result = await pending;
  assert.equal(result.scope.fileFetchFailureReason, 'timeout');
  assert.equal(counts.ends, 0);
  assert.equal(counts.kills, 1);
  assert.equal(counts.checks, 1);
  assert.equal(send.mock.callCount(), 1);
});

test('after decoder EOF a Figma read drains padding and finishes at HTTP end without waiting for close', async t => {
  const chunk = Buffer.alloc(16 * 1024);
  const { incoming, counts, pending } = await readToGzipPadding(t, { remaining: 64 * chunk.length + 1 });
  // More than node-fetch's intermediate stream can buffer on its own.
  for (let i = 0; i < 64; i++) {
    incoming.write(chunk);
    await nextTurn();
    assert.equal(incoming.readableLength, 0);
  }
  assert.equal(counts.ends, 0);
  incoming.complete = true;
  incoming.end(Buffer.alloc(1));
  assert.equal((await pending).scope.fileFetchStatus, 'success');
  assert.equal(counts.ends, 1);
  assert.equal(counts.checks, 0);
  assert.equal(counts.kills, 0);
  incoming.destroy();
});

test('a padded Figma read remains tracked and cancellable after decoder EOF', async t => {
  const caller = new AbortController();
  const settlement = trackFigmaNetworkOperation(caller.signal);
  const { incoming, counts, pending } = await readToGzipPadding(t, { signal: caller.signal });
  let settled = false;
  settlement.then(() => { settled = true; });
  finalizeFigmaNetworkOperationTracking(caller.signal);
  t.mock.timers.tick(29_999);
  await nextTurn();
  assert.equal(settled, false);
  caller.abort();
  assert.equal((await pending).scope.fileFetchFailureReason, 'timeout');
  await settlement;
  assert.equal(counts.ends, 0);
  assert.equal(counts.kills, 1);
  assert.equal(counts.checks, 0);
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  incoming.destroy();
});

test('a Figma response that stays open retains its full stall allowance', async t => {
  const { incoming, counts, pending } = await startRead(t, { 'content-length': '42' });
  incoming.write('{"document":');
  await nextTurn();
  t.mock.timers.tick(29_999);
  await nextTurn();
  assert.equal(counts.checks, 0);
  assert.equal(counts.kills, 0);
  t.mock.timers.tick(1);
  assert.equal((await pending).scope.fileFetchFailureReason, 'timeout');
  assert.equal(counts.checks, 1);
  assert.equal(counts.kills, 1);
  incoming.destroy();
});

test('an early close lets buffered gzip output drain through the reader credit window', async t => {
  const credit = 4 * 1024 * 1024;
  // End on a short output chunk, so zlib has no extra read pending when
  // the last progress notification arrives.
  const decoded = Buffer.alloc(credit + 256 * 1024 + 1, 32);
  const compressed = gzipSync(decoded);
  const blocked = Promise.withResolvers();
  const drained = Promise.withResolvers();
  let progress = 0;
  const { incoming, counts, pending } = await startRead(t, {
    'content-length': String(compressed.length), 'content-encoding': 'gzip',
  }, {
    onProgress(length) {
      progress += length;
      if (progress > credit) blocked.resolve();
      if (progress === decoded.length) drained.resolve();
    },
  });
  incoming.write(compressed.subarray(0, -8)); // Cut off the trailer, leaving all decoded bytes.
  incoming.destroy();
  await Promise.race([blocked.promise, pending]);
  assert.equal(counts.bytes, credit);
  assert.equal(counts.checks, 0);
  counts.ack(credit);
  await Promise.race([drained.promise, pending]);
  await nextTurn();
  t.mock.timers.tick(3000);
  await nextTurn();
  const checksBeforeTimeout = counts.checks;
  t.mock.timers.tick(30_000);
  const result = await pending;
  assert.equal(progress, decoded.length);
  assert.equal(counts.bytes, decoded.length);
  assert.equal(checksBeforeTimeout, 1);
  assert.equal(result.scope.fileFetchFailureReason, 'timeout');
});

test('deflate closed before its first byte settles the tracked fetch without a Response or a reader', async t => {
  const { signal } = new AbortController();
  const settlement = trackFigmaNetworkOperation(signal);
  const { incoming, counts, pending } = await startRead(t, {
    'content-length': '42', 'content-encoding': 'deflate',
  }, { signal });
  let settled = false;
  settlement.then(() => { settled = true; });
  finalizeFigmaNetworkOperationTracking(signal);
  await nextTurn();
  assert.equal(settled, false);
  assert.deepEqual(counts.statuses, []);
  incoming.destroy();
  await once(incoming, 'close');
  await nextTurn();
  assert.equal(settled, true);
  assert.deepEqual(counts.statuses, [0]);
  assert.equal(counts.checks, 1);
  assert.equal(counts.kills, 0);
  assert.equal((await pending).scope.fileFetchFailureReason, 'timeout');
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('a caller abort at incomplete close cancels the read without consulting the retry policy', async t => {
  const caller = new AbortController();
  const { incoming, counts, pending } = await startRead(t, { 'content-length': '42' }, { signal: caller.signal });
  incoming.destroy();
  await once(incoming, 'close');
  caller.abort();
  await nextTurn();
  assert.equal((await pending).scope.fileFetchFailureReason, 'timeout');
  assert.equal(counts.checks, 0);
  assert.deepEqual(counts.statuses, [200]);
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
});
