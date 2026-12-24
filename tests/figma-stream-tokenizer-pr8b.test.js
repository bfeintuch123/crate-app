'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const {
  createFigmaDocumentReader, createFigmaDocumentTokenizer, FIGMA_READER_LIMITS,
  summarizeFigmaDocument, summarizeFigmaNodesEnvelope,
} = require('../parsers/figma-stream-worker');
const { FigmaParser, configureFigmaStreamReaderLauncher, createWarmFigmaReaderLauncher } = require('../parsers/figma');
const tree = require('../parsers/figma-tree-walk');
const MiB = 1024 * 1024;

function tokenize(bytes, step = 1, limits = {}) {
  const parser = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, ...limits });
  for (let offset = 0; offset < bytes.length; offset += step) parser.write(bytes.subarray(offset, offset + step));
  return parser.end().document;
}

test('all split points preserve UTF-8, escape sequences, surrogate pairs, paints and numbers', () => {
  const json = String.raw`{"version":-2.3e+12,"document":{"id":"1:2","na\u006de":"文🌲\"\\\uD83D\uDE00\t\uD800","strokes":[{"type":"IMAGE","gifRef":"動"}],"background":[{"type":"IMAGE","imageRef":"動"}],"junk":["世🌲\u1234",1.2e-3,null,false,true]}}`;
  const bytes = Buffer.from(json);
  const expected = JSON.parse(json);
  delete expected.document.junk;
  assert.deepEqual(tokenize(bytes), expected);
  for (let i = 0; i <= bytes.length; i++) {
    const reader = createFigmaDocumentReader();
    reader.write(bytes.subarray(0, i));
    reader.write(bytes.subarray(i));
    const result = reader.end();
    assert.deepEqual(result.imageRefs, ['動']);
    assert.equal(result.refNames['動'], expected.document.name);
    assert.equal(result.version, null, 'the tokenizer preserves numbers but a numeric version cannot establish identity');
  }
});

test('legacy malformed UTF-8 is ignored in skipped fields and replaced in retained fields', () => {
  for (const key of ['name', 'vector']) {
    for (const invalid of [[0x80], [0xc0, 0x80], [0xc2], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80],
      [0xf0, 0x80, 0x80, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xf5], [0xe2, 0x5c, 0x6e]]) {
      const bytes = Buffer.concat([Buffer.from('{"' + key + '":"'), Buffer.from(invalid), Buffer.from('"}')]);
      const expected = key === 'name' ? JSON.parse(bytes.toString('utf8')) : {};
      assert.deepEqual(tokenize(bytes), expected);
    }
  }
});

test('invalid escapes, syntax and numbers fail even in skipped fields', () => {
  for (const raw of ['"\\u0x00"', '"\\q"', '"\n"', '01', '1.', '-', '3.e3', '1e+', '1e2e3', '[0,]', '{"a":1,}', 'true false']) {
    assert.throws(() => tokenize(Buffer.from('{"junk":' + raw + '}')), { reason: 'invalid-json' });
  }
});

test('v2.4.x reader limits match exactly and callers can tighten each bound', () => {
  assert.deepEqual(FIGMA_READER_LIMITS, {
    maxDepth: 1024,
    maxKeptStringBytes: MiB,
    maxTotalKeptStringBytes: 256 * MiB,
    maxKeptEntries: 15_000_000,
    maxNodes: 3_000_000,
    maxImageRefs: 500_000,
    maxImageNodes: 1_000_000,
  });
  assert.equal(require('../parsers/figma-network').FIGMA_STREAM_LIMITS.maxDecodedBytes, 2 * 1024 * MiB);
  const bytes = Buffer.from('{"document":{"children":[{"id":"1:2","fills":[{"type":"IMAGE","imageRef":"0123456789"}]}]}}');
  const caps = { maxDepth: 6, maxKeptStringBytes: 10, maxTotalKeptStringBytes: 18,
    maxKeptEntries: 8, maxNodes: 2, maxImageRefs: 1, maxImageNodes: 1 };
  function read(limits) {
    const reader = createFigmaDocumentReader({ limits });
    reader.write(bytes);
    return reader.end();
  }
  assert.deepEqual(read(caps).imageRefs, ['0123456789']);
  for (const key of Object.keys(caps)) {
    assert.throws(() => read({ ...caps, [key]: caps[key] - 1 }),
      { reason: key === 'maxDepth' ? 'too-deep' : 'too-large' });
  }
  const nested = depth => Buffer.from('{"document":{},"x":' + '['.repeat(depth) + ']'.repeat(depth) + '}');
  assert.deepEqual(tokenize(nested(1023)), { document: {} });
  assert.throws(() => tokenize(nested(1024)), { reason: 'too-deep' });
});

test('original 1024-byte number limit applies equally to skipped and retained tokens', () => {
  for (const key of ['version', 'vector']) {
    const number = size => Buffer.from('{"' + key + '":0.' + '0'.repeat(size - 2) + '}');
    assert.deepEqual(tokenize(number(1024)), key === 'version' ? { version: 0 } : {});
    assert.throws(() => tokenize(number(1025)), { reason: 'too-large' });
  }
});

test('a skipped string over 500 MiB consumes no proportional heap or buffer space', () => {
  const reader = createFigmaDocumentReader();
  reader.write(Buffer.from('{"document":{"mainComponentId":"'));
  const part = Buffer.alloc(MiB, 97);
  const before = process.memoryUsage();
  for (let i = 0; i < 501; i++) {
    reader.write(part);
    if (i % 16 === 0) {
      const current = process.memoryUsage();
      assert.ok(current.heapUsed - before.heapUsed < 8 * MiB);
      assert.ok(current.arrayBuffers - before.arrayBuffers < 8 * MiB);
    }
  }
  reader.write(Buffer.from('","id":"1:2","fills":[{"type":"IMAGE","imageRef":"after"}]}}'));
  assert.deepEqual(reader.end().imageRefs, ['after']);
});

test('one tree traversal preserves page order, dependency cycles, required upgrades and own keys', () => {
  const parser = Object.create(FigmaParser.prototype);
  const page = { id: '1:1', type: 'CANVAS', children: [
    { id: '__proto__', name: 'first', componentId: '2-1', strokes: [{ type: 'IMAGE', gifRef: '__proto__' }] },
    { id: '1:3', background: [{ type: 'IMAGE', gifRef: 'constructor' }] },
  ] };
  const component = { id: '2:1', name: 'second', componentId: '1:1',
    fills: [{ type: 'IMAGE', imageRef: '__proto__' }], componentProperties: { swap: { value: '8:9' } } };
  let visits = 0;
  const document = { get children() { visits++; return [component, page, { id: '3:1', exportSettings: [{}] }]; } };
  const result = summarizeFigmaDocument({ document }, {
    scopeMode: 'current-page', requestedNodeId: '1:3', confirmNode: true,
  });
  assert.equal(visits, 1);
  assert.equal(result.nodeOnPage, true);
  assert.deepEqual(result.imageNodeIds, ['__proto__', '1:3']);
  assert.equal(result.nodeNames.__proto__, 'first');
  assert.equal(result.refNames.__proto__, 'second');
  assert.equal(Object.getPrototypeOf(result.refNames), Object.prototype);
  assert.deepEqual(result.refNames.constructor, { gifOnly: true, name: '1:3' });
  assert.deepEqual(result.missingNodeIds, ['8:9']);
  const refs = new Set();
  const names = {};
  parser._findScopedImageFillRefs(page, document, refs, names);
  assert.deepEqual([...refs], ['__proto__', 'constructor']);
  assert.deepEqual(names, result.refNames);
  const envelope = summarizeFigmaNodesEnvelope({ nodes: { a: { document: page }, b: { document: component } } }, ['a', 'b']);
  assert.deepEqual(envelope.refNames, names);
  assert.deepEqual(envelope.missingNodeIds, ['8:9']);
});

test('iterative helpers handle deep input and matching ancestors outside any page', () => {
  const parser = Object.create(FigmaParser.prototype);
  const leaf = { id: '9:9', exportSettings: [{}] };
  let root = leaf;
  for (let i = 0; i < 20000; i++) root = { children: [root] };
  const page = { id: '1:1', type: 'CANVAS', children: [root] };
  const doc = { children: [{ id: '9:9', children: [{ type: 'CANVAS', id: '9:9' }] }, page] };
  assert.equal(parser._findEnclosingPage(doc, '9:9'), page);
  assert.equal(tree.indexDocument(doc, '9:9').page, page);
  assert.equal(parser._findNodeById(root, '9:9'), leaf);
  const ids = [];
  parser._findImageNodes(doc, ids, {});
  assert.deepEqual(ids, ['9:9']);
});

function useLauncher(t, spawn, ttl) {
  const launch = createWarmFigmaReaderLauncher(spawn, ttl);
  configureFigmaStreamReaderLauncher(launch);
  t.after(() => {
    launch.close();
    configureFigmaStreamReaderLauncher(null);
  });
  const parser = Object.create(FigmaParser.prototype);
  parser._fetchAPI = async () => parser.fixture;
  return { launch, parser, read(fixture, signal, scope = null) {
    parser.fixture = fixture;
    return parser._readFigmaDocumentSummary('synthetic', null, scope, null, { signal });
  } };
}

test('real forks reuse only successful jobs, reset scope, recover and exit on TTL and close', { timeout: 10000 }, async t => {
  const children = [];
  const { launch, read } = useLauncher(t, () => {
    const child = fork(require.resolve('../parsers/figma-stream-worker'), [], {
      serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
    });
    children.push({ child, exited: once(child, 'exit') });
    return {
      postMessage: message => child.send(message),
      onMessage: handler => child.on('message', handler),
      onExit: handler => child.on('exit', handler),
      kill: () => child.kill(),
    };
  }, 100);
  const first = await read({ version: 'v1', document: { id: '1:1', type: 'CANVAS',
    fills: [{ type: 'IMAGE', imageRef: 'private' }] } }, null, { scopeMode: 'current-page', requestedPageId: '1:1' });
  assert.deepEqual(first.imageRefs, ['private']);
  const clean = { document: {} };
  assert.deepEqual(await read(clean), summarizeFigmaDocument(clean));
  assert.equal(children.length, 1);
  await assert.rejects(read({ document: [] }));
  await children[0].exited;
  assert.deepEqual(await read(clean), summarizeFigmaDocument(clean));
  await children[1].exited;
  const controller = new AbortController();
  const aborted = read(clean, controller.signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(aborted);
  await children[2].exited;
  await read(clean);
  launch.close();
  await children[3].exited;
  assert.equal(children.length, 4);
  assert.throws(() => launch(), { reason: 'reader-failed' });
});

test('crash, stale messages, invalid credit and active shutdown discard exactly once', async t => {
  let killed = 0;
  let mode;
  const { launch, read } = useLauncher(t, () => {
    let exit, respond;
    return {
      onMessage(handler) { respond = handler; },
      onExit(handler) { exit = handler; },
      postMessage({ type, jobId }) {
        if (type !== 'chunk') return;
        if (mode === 'crash') exit(1);
        if (mode === 'stale') respond({ type: 'done', jobId: jobId - 1 });
        if (mode === 'credit') respond({ type: 'ack', bytes: -1, jobId });
        if (mode === 'shutdown') launch.close();
      },
      kill() { killed++; },
    };
  });
  for (mode of ['crash', 'stale', 'credit', 'shutdown']) await assert.rejects(read({ document: {} }));
  assert.equal(killed, 4);
});

test('a stalled job times out, overlapping jobs stay separate and at most one remains idle', async t => {
  let spawned = 0;
  let killed = 0;
  const { launch, parser, read } = useLauncher(t, () => {
    const stalled = ++spawned === 1;
    let respond;
    let version;
    return {
      onMessage(handler) { respond = handler; },
      onExit() {},
      postMessage({ type, jobId, data }) {
        if (stalled) return;
        if (type === 'chunk') {
          version = JSON.parse(Buffer.from(data).toString()).version;
          respond({ type: 'ack', bytes: data.byteLength, jobId });
        }
        if (type === 'end') {
          const summary = summarizeFigmaDocument({ document: {}, version });
          setImmediate(() => respond({ type: 'done', jobId, summary }));
        }
      },
      kill() { killed++; },
    };
  });
  parser.fixture = { document: {} };
  await assert.rejects(parser._locateNodePageByStream('synthetic', null, '1:1', { deadlineAt: Date.now() + 25 }),
    error => error._crateFigmaApiFailureReason === 'timeout');
  assert.equal(killed, 1);
  const pair = await Promise.all(['a', 'b'].map(version => read({ version, document: {} })));
  assert.deepEqual(pair.map(result => result.version), ['a', 'b']);
  assert.equal(killed, 2);
  assert.equal((await read({ version: 'c', document: {} })).version, 'c');
  assert.equal(spawned, 3);
  launch.close();
  assert.equal(killed, 3);
});

test('synthetic vector payload compares streaming summary with full JSON parse and walk', t => {
  const vector = 'M1 2L3 4'.repeat(8192);
  const bytes = Buffer.from(JSON.stringify({ document: { children: Array.from({ length: 192 }, (_, i) => ({
    id: '2:' + i, vectorPaths: [{ data: vector }], fills: [{ type: 'IMAGE', imageRef: 'r' + i }],
  })) } }));
  const reader = createFigmaDocumentReader();
  const heap = process.memoryUsage().heapUsed;
  let peak = heap;
  const start = performance.now();
  for (let i = 0; i < bytes.length; i += 65536) {
    reader.write(bytes.subarray(i, i + 65536));
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  }
  const result = reader.end();
  const elapsed = performance.now() - start;
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  const fullHeap = process.memoryUsage().heapUsed;
  const fullStart = performance.now();
  const full = summarizeFigmaDocument(JSON.parse(bytes.toString('utf8')));
  const fullMs = performance.now() - fullStart;
  const fullHeapDeltaBytes = process.memoryUsage().heapUsed - fullHeap;
  assert.deepEqual(result, full);
  assert.equal(result.imageRefs.length, 192);
  assert.ok(peak - heap < 8 * MiB);
  assert.ok(elapsed < 5000);
  t.diagnostic(JSON.stringify({ bytes: bytes.length, streamMs: elapsed, MiBperSecond: bytes.length / MiB * 1000 / elapsed,
    sampledHeapGrowthBytes: peak - heap, fullParseAndWalkMs: fullMs, fullHeapDeltaBytes }));
});
