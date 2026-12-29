'use strict';
// PR-3a "Stream large Figma files": the document is streamed from the main
// process to a reader process, which keeps a slim node copy and runs the
// existing walks.  The main process never buffers or parses the document.

const test = require('node:test');
const assert = require('./bounded-assert');
const { getEventListeners } = require('node:events');
const Module = require('node:module');
const { Readable } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { promiseHooks } = require('node:v8');

const {
  FIGMA_READER_LIMITS,
  createFigmaDocumentReader,
  createFigmaDocumentTokenizer,
  summarizeFigmaDocument,
} = require('../parsers/figma-stream-worker');
const { fetchStreamWithLimits } = require('../parsers/figma-network');
const { FigmaParser } = require('../parsers/figma');

const MB = 1024 * 1024;

// ---------- parity golden ----------

function fullWalk(json, scopeEntry) {
  const parsed = JSON.parse(json);
  const walker = Object.create(FigmaParser.prototype);
  const scope = walker._resolveScopeRoot(parsed.document, scopeEntry);
  const scopedRoot = scope.rootNode || parsed.document;
  const refs = new Set();
  const refNames = {};
  const nodeIds = [];
  const nodeNames = {};
  if (!(scope.scopeMode === 'current-page' && scope.lockStatus !== 'locked')) {
    if (scope.scopeMode === 'current-page') walker._findScopedImageFillRefs(scopedRoot, parsed.document, refs, refNames);
    else walker._findImageFillRefs(scopedRoot, refs, refNames);
    walker._findImageNodes(scopedRoot, nodeIds, nodeNames);
  }
  return JSON.stringify({
    lockStatus: scope.lockStatus, lockedPageId: scope.lockedPageId, lockedPageName: scope.lockedPageName,
    statusReason: scope.statusReason, refs: [...refs], refNames, nodeIds, nodeNames,
  });
}

function streamedWalk(json, scopeEntry, seed = 1, maxChunk = 37) {
  const reader = createFigmaDocumentReader({ scopeEntry });
  const bytes = Buffer.from(json, 'utf8');
  let index = 0;
  let state = seed;
  while (index < bytes.length) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    const size = 1 + (state % maxChunk);
    reader.write(bytes.subarray(index, index + size));
    index += size;
  }
  const summary = reader.end();
  return JSON.stringify({
    lockStatus: summary.scope.lockStatus, lockedPageId: summary.scope.lockedPageId,
    lockedPageName: summary.scope.lockedPageName, statusReason: summary.scope.statusReason,
    refs: summary.imageRefs, refNames: summary.refNames, nodeIds: summary.imageNodeIds, nodeNames: summary.nodeNames,
  });
}

// Raw JSON, so keys such as "__proto__" stay real own keys.
const GOLDEN = `{
  "name": "Golden", "version": "12", "lastModified": "2026-12-01T00:00:00Z",
  "huge": ${JSON.stringify('y'.repeat(300000))},
  "components": {"9:1": {"remote": false}},
  "document": {"type": "DOCUMENT", "id": "0:0", "children": [
    {"children": [
      {"name": "Hero", "id": "2:1", "type": "RECTANGLE",
       "fills": [{"type": "SOLID"}, {"scaleMode": "FILL", "imageRef": "ref-a", "type": "IMAGE", "filters": {"exposure": 0}}],
       "exportSettings": [{"format": "PNG", "constraint": {"type": "SCALE", "value": 2}}],
       "characters": ${JSON.stringify('x'.repeat(5000) + '"\\\né')}},
      {"id": "2:2", "type": "INSTANCE", "name": "Card", "componentId": "9:1",
       "componentProperties": {"Swap#1": {"type": "INSTANCE_SWAP", "value": "9:5"}, "__proto__": {"value": "9:6"},
         "Time": {"value": "10:30"}, "Ratio": {"value": "16:9"}, "Date": {"value": "2024-12-01"}, "Clock": {"value": "10:30:45"},
         "Bool": {"value": true}, "Num": {"value": 3}}},
      {"id": "2:3", "type": "TEXT", "name": 12, "fills": null, "children": []},
      {"id": "2:4", "type": "FRAME", "name": "Decoys", "style": {"fills": [{"type": "IMAGE", "imageRef": "decoy-style"}]},
       "children": [{"id": "2:5", "type": "RECTANGLE", "name": "Inner", "fills": [{"type": "IMAGE", "imageRef": "ref-inner"}]}]},
      {"id": "2:6", "type": "VECTOR", "name": "Dup", "fills": [{"type": "IMAGE", "imageRef": "ref-a"}], "exportSettings": []}
    ], "id": "1:1", "name": "Page \\"One\\" \\u00e9 \\ud83d\\ude00", "type": "CANVAS",
     "decoy": {"children": [{"id": "8:8", "fills": [{"type": "IMAGE", "imageRef": "decoy-child"}]}]}},
    {"id": "1:2", "type": "CANVAS", "name": "Components", "children": [
      {"id": "9:1", "type": "COMPONENT", "name": "Card", "children": [
        {"id": "9:2", "type": "RECTANGLE", "name": "Photo", "fills": [{"type": "IMAGE", "imageRef": "ref-b"}]}]},
      {"id": "9:5", "type": "COMPONENT", "name": "Swap", "componentPropertyDefinitions": {"d": {"defaultValue": "9:7"}},
       "fills": [{"type": "IMAGE", "imageRef": "ref-c"}]},
      {"id": "9:6", "type": "COMPONENT", "name": "ProtoKey", "fills": [{"type": "IMAGE", "imageRef": "ref-proto"}]},
      {"id": "9:7", "type": "COMPONENT", "name": "Default", "fills": [{"imageRef": "ref-d", "type": "IMAGE"}]},
      {"id": "10:30", "type": "COMPONENT", "name": "TimeLike", "fills": [{"type": "IMAGE", "imageRef": "ref-time"}]},
      {"id": "9:8", "type": "COMPONENT", "name": "Unused", "fills": [{"type": "IMAGE", "imageRef": "ref-unused"}]}
    ]}
  ]}
}`;

const SCOPES = [
  null,
  { scopeMode: 'current-page', requestedPageId: '1:1' },
  { scopeMode: 'current-page', requestedNodeId: '2:5' },
  { scopeMode: 'current-page', requestedNodeId: '9:2' },
  { scopeMode: 'current-page', requestedPageId: '7:7' },
  { scopeMode: 'current-page', requestedNodeId: '7:7' },
  { scopeMode: 'current-page' },
];

test('the streamed summary equals the full JSON.parse walk on every field, for every scope and chunking', () => {
  for (const scopeEntry of SCOPES) {
    const expected = fullWalk(GOLDEN, scopeEntry);
    for (const seed of [1, 2, 3, 97]) {
      for (const maxChunk of [1, 7, 64, 65536]) {
        assert.equal(streamedWalk(GOLDEN, scopeEntry, seed, maxChunk), expected, `${JSON.stringify(scopeEntry)} seed ${seed} chunk ${maxChunk}`);
      }
    }
  }
  const current = JSON.parse(fullWalk(GOLDEN, SCOPES[1]));
  assert.deepEqual(current.refs, ['ref-a', 'ref-inner', 'ref-b', 'ref-c', 'ref-proto', 'ref-time', 'ref-d']);
  assert.equal(current.lockedPageName, 'Page "One" é 😀');
  assert.equal(current.refs.includes('decoy-style') || current.refs.includes('decoy-child'), false);
});

// Seeded random Figma-like documents with extra keys, shuffled key order and
// skipped values of every kind.
function randomDocument(seed) {
  let state = seed;
  const rand = (n) => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state % n; };
  const word = () => ['a', 'b', '10:30', '1:2', 'img', 'éè', 'x"y', '\\'][rand(8)];
  const junk = (depth) => {
    switch (rand(depth > 2 ? 4 : 6)) {
      case 0: return rand(1000) - 500;
      case 1: return word();
      case 2: return rand(2) === 0;
      case 3: return null;
      case 4: return Array.from({ length: rand(3) }, () => junk(depth + 1));
      default: return Object.fromEntries(Array.from({ length: rand(3) }, (_, i) => [`k${i}`, junk(depth + 1)]));
    }
  };
  let nextId = 1;
  const node = (depth) => {
    const entries = [
      ['id', `${depth + 1}:${nextId++}`],
      ['type', depth === 1 ? 'CANVAS' : ['FRAME', 'RECTANGLE', 'INSTANCE', 'COMPONENT'][rand(4)]],
      ['name', rand(5) === 0 ? rand(100) : `n${nextId}`],
      ['extra', junk(0)],
    ];
    if (rand(2) === 0) entries.push(['fills', Array.from({ length: rand(3) }, () => (rand(2) === 0
      ? { type: 'IMAGE', imageRef: `r${rand(20)}`, junk: junk(0) }
      : { type: 'SOLID', color: { r: 1 } }))]);
    if (rand(3) === 0) entries.push(['exportSettings', Array.from({ length: rand(2) }, () => ({ format: 'PNG' }))]);
    if (rand(4) === 0) entries.push(['componentId', `${rand(4) + 1}:${rand(30)}`]);
    if (rand(5) === 0) entries.push(['componentProperties', { p: { value: `${rand(4) + 1}:${rand(30)}` }, q: { value: word() } }]);
    if (depth < 4 && rand(3) !== 0) entries.push(['children', Array.from({ length: rand(4) }, () => node(depth + 1))]);
    for (let i = entries.length - 1; i > 0; i--) {
      const j = rand(i + 1);
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
    return Object.fromEntries(entries);
  };
  const document = { id: '0:0', type: 'DOCUMENT', children: Array.from({ length: 1 + rand(3) }, () => node(1)) };
  return JSON.stringify({ version: String(seed), junk: junk(0), document });
}

test('fuzz: random documents match the full walk, and corrupted bytes fail closed without crashing', () => {
  const deadline = Date.now() + 8000;
  let documents = 0;
  for (let seed = 1; seed <= 400 && Date.now() < deadline; seed++) {
    const json = randomDocument(seed);
    const parsed = JSON.parse(json);
    const pageIds = (parsed.document.children || []).map(page => page.id);
    for (const scopeEntry of [null, { scopeMode: 'current-page', requestedPageId: pageIds[0] }, { scopeMode: 'current-page', requestedNodeId: '3:5' }]) {
      assert.equal(streamedWalk(json, scopeEntry, seed, 1 + (seed % 50)), fullWalk(json, scopeEntry), `seed ${seed}`);
    }
    // Byte corruption: either still valid JSON (then it must match), or an
    // invalid-json/invalid-shape reader error. Never another exception.
    const bytes = Buffer.from(json);
    const position = (seed * 7919) % bytes.length;
    bytes[position] = '{}[]":,x0 '.charCodeAt(seed % 10);
    const corrupted = bytes.toString('latin1');
    let reference = null;
    try { JSON.parse(corrupted); reference = 'valid'; } catch (_) { reference = 'invalid'; }
    try {
      const streamed = streamedWalk(corrupted, null, seed);
      if (reference === 'invalid') assert.fail(`seed ${seed}: invalid JSON was accepted`);
      assert.equal(typeof streamed, 'string');
    } catch (error) {
      if (error.code === 'ERR_ASSERTION') throw error;
      assert.equal(error.name, 'FigmaReaderError', `seed ${seed}: ${error.message}`);
    }
    documents++;
  }
  assert.ok(documents >= 50, `fuzzed ${documents} documents`);
});

test('reader limits: nesting, kept-string size and node count fail closed; skipped strings have no limit', () => {
  const deep = `{"document":${'{"children":['.repeat(1100)}${']}'.repeat(1100)}}`;
  assert.throws(() => { const r = createFigmaDocumentReader(); r.write(Buffer.from(deep)); r.end(); }, error => error.reason === 'too-deep');

  const bigName = JSON.stringify({ document: { id: '0:0', name: 'n'.repeat(FIGMA_READER_LIMITS.maxKeptStringBytes + 10) } });
  assert.throws(() => { const r = createFigmaDocumentReader(); r.write(Buffer.from(bigName)); r.end(); }, error => error.reason === 'too-large');

  const bigSkipped = JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children: [], characters: 'c'.repeat(8 * MB) } });
  const reader = createFigmaDocumentReader();
  reader.write(Buffer.from(bigSkipped));
  assert.equal(reader.end().scope.lockStatus, 'entire-file');

  const tokenizer = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxNodes: 3 });
  assert.throws(() => tokenizer.write(Buffer.from(JSON.stringify({ document: { children: [{}, {}, {}] } }))), error => error.reason === 'too-large');

  for (const shape of ['{"document":{"children":"abc"}}', '{"document":{"fills":5}}', '{"document":[1]}', '[]', '7']) {
    assert.throws(() => { const r = createFigmaDocumentReader(); r.write(Buffer.from(shape)); r.end(); },
      error => error.name === 'FigmaReaderError', shape);
  }
});

test('the slim document keeps only the fields the walks read', () => {
  const tokenizer = createFigmaDocumentTokenizer();
  tokenizer.write(Buffer.from(GOLDEN));
  const { document } = tokenizer.end();
  const hero = document.document.children[0].children[0];
  assert.deepEqual(Object.keys(hero).sort(), ['exportSettings', 'fills', 'id', 'name', 'type']);
  assert.deepEqual(hero.fills, [{ imageRef: 'ref-a', type: 'IMAGE' }], 'only IMAGE paints are kept');
  assert.equal(hero.exportSettings.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(document, 'huge'), false);
  const card = document.document.children[0].children[1];
  assert.equal(Object.prototype.hasOwnProperty.call(card.componentProperties, '__proto__'), true);
  assert.equal(summarizeFigmaDocument(document, null).version, '12');
});

// ---------- network stream ----------

function streamResponse({ status = 200, chunks = [], headers = {}, body = null } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => lower[String(name).toLowerCase()] ?? null },
    body: body || Readable.from(chunks.map(chunk => Buffer.from(chunk))),
  };
}

test('streaming does not accumulate a pending abort handler per read or chunk', async () => {
  const signal = new AbortController().signal;
  const chunks = Array(64).fill('x');
  // A pending promise retains every attached reaction and its race result.
  // Count those reactions directly, without depending on when GC runs.
  const pending = new WeakMap();
  let mostHandlers = 0;
  const stop = promiseHooks.createHook({
    init(promise, parent) {
      pending.set(promise, 0);
      if (!pending.has(parent)) return;
      const handlers = pending.get(parent) + 1;
      pending.set(parent, handlers);
      mostHandlers = Math.max(mostHandlers, handlers);
    },
    settled(promise) { pending.delete(promise); },
  });
  let delivered = 0;
  try {
    const result = await fetchStreamWithLimits({
      fetchImpl: async () => streamResponse({ chunks }), url: 'https://api.figma.test/v1/files/K',
      signal, async onChunk() { delivered++; },
    });
    assert.equal(result.bytes, chunks.length);
    assert.equal(delivered, chunks.length);
  } finally {
    stop();
  }
  assert.ok(mostHandlers < chunks.length, `${mostHandlers} handlers on one pending promise`);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('a pre-aborted stream never starts a request', async () => {
  const controller = new AbortController();
  controller.abort();
  let requests = 0;
  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: async () => { requests++; return streamResponse(); },
    url: 'https://api.figma.test/v1/files/K', signal: controller.signal, onChunk() {},
  }), { reason: 'timeout', aborted: true });
  assert.equal(requests, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('a synchronous abort inside fetch still releases an already available response', async () => {
  const controller = new AbortController();
  const response = streamResponse({ chunks: ['abc'] });
  let delivered = 0;
  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: async () => { controller.abort(); return response; },
    url: 'https://api.figma.test/v1/files/K', signal: controller.signal, onChunk() { delivered++; },
  }), { reason: 'timeout', aborted: true });
  assert.equal(delivered, 0);
  assert.equal(response.body.destroyed, true);
});

test('a deadline reached inside next() wins even when the read is already fulfilled', async t => {
  let now = Date.now();
  const deadlineAt = now + 100;
  t.mock.method(Date, 'now', () => now);
  const body = {
    [Symbol.asyncIterator]() { return this; },
    next() { now = deadlineAt; return Promise.resolve({ done: true }); },
    destroy() { this.destroyed = true; },
  };
  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: async () => streamResponse({ body }), url: 'https://api.figma.test/v1/files/K',
    deadlineAt, onChunk() {},
  }), error => error.reason === 'timeout' && !error.aborted);
  assert.equal(body.destroyed, true);
});

test('abort interrupts a stuck read or a consumer that aborts before returning its promise', async () => {
  for (const stage of ['read', 'stream consumer', 'buffered consumer']) {
    const controller = new AbortController();
    const blocked = Promise.withResolvers();
    const body = {
      [Symbol.asyncIterator]() { return this; },
      next() {
        if (stage !== 'read') return Promise.resolve({ value: Buffer.from('x'), done: false });
        queueMicrotask(() => controller.abort());
        return blocked.promise;
      },
      destroy() { this.destroyed = true; },
    };
    const response = stage === 'buffered consumer'
      ? { ok: true, status: 200, buffer: async () => Buffer.from('x') }
      : streamResponse({ body });
    let delivered = 0;
    const request = fetchStreamWithLimits({
      fetchImpl: async () => response, url: 'https://api.figma.test/v1/files/K', signal: controller.signal,
      onChunk() {
        delivered++;
        controller.abort();
        return blocked.promise;
      },
    });
    try {
      await assert.rejects(Promise.race([request, nextTurn()]), { reason: 'timeout', aborted: true }, stage);
    } finally {
      // The abandoned step must still have a rejection handler.
      blocked.reject(new Error('late failure'));
    }
    await nextTurn();
    assert.equal(delivered, stage === 'read' ? 0 : 1);
    if (response.body) assert.equal(response.body.destroyed, true);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

test('stream limits: first byte, stall and the 2 GB decoded fuse; backpressure is not a stall', async () => {
  const url = 'https://api.figma.test/v1/files/K';
  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: () => new Promise(() => {}), url, firstByteTimeoutMs: 20, onChunk() {},
  }), error => error.reason === 'timeout');

  const stalled = new Readable({ read() {} });
  stalled.push(Buffer.from('abc'));
  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: async () => streamResponse({ body: stalled }), url, stallTimeoutMs: 30, onChunk() {},
  }), error => error.reason === 'timeout');
  assert.equal(stalled.destroyed, true);

  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: async () => streamResponse({ chunks: ['12345678', '12345678', '1'] }), url, maxDecodedBytes: 16, onChunk() {},
  }), error => error.reason === 'response-too-large' && error.sizeFacts.limitSource === 'read');

  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: async () => streamResponse({ chunks: ['{}'], headers: { 'content-length': String(3 * 1024 * MB) } }), url, onChunk() {},
  }), error => error.reason === 'response-too-large' && error.sizeFacts.limitSource === 'declared' && error.sizeFacts.declaredBucket === 'over-2gb');

  const received = [];
  const result = await fetchStreamWithLimits({
    fetchImpl: async () => streamResponse({ chunks: ['ab', 'cd'] }), url, stallTimeoutMs: 20,
    onChunk: async chunk => { received.push(chunk.toString()); await new Promise(resolve => setTimeout(resolve, 60)); },
  });
  assert.deepEqual(received, ['ab', 'cd']);
  assert.equal(result.bytes, 4);

  const controller = new AbortController();
  const endless = new Readable({ read() {} });
  const pending = fetchStreamWithLimits({
    fetchImpl: async () => streamResponse({ body: endless }), url, signal: controller.signal, onChunk() {},
  });
  controller.abort();
  await assert.rejects(pending, error => error.aborted === true);
});

// ---------- parser integration ----------

function loadParserWithFetch(responder, launcher = undefined) {
  const parserPath = require.resolve('../parsers/figma');
  const cached = require.cache[parserPath];
  const originalLoad = Module._load;
  const requests = [];
  delete require.cache[parserPath];
  Module._load = function(request, parent, isMain) {
    if (request === 'node-fetch') {
      return async rawUrl => {
        const url = new URL(rawUrl);
        const endpoint = `${url.pathname.replace(/^\/v1/, '')}${url.search}`;
        requests.push(endpoint);
        return responder(endpoint);
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let loaded;
  try {
    loaded = require('../parsers/figma');
  } finally {
    Module._load = originalLoad;
    delete require.cache[parserPath];
    if (cached) require.cache[parserPath] = cached;
  }
  if (launcher !== undefined) loaded.configureFigmaStreamReaderLauncher(launcher);
  const parser = new class extends loaded.FigmaParser {
    async getStoredToken() { return 'token'; }
  }();
  return { parser, requests };
}

function jsonResponse(payload, status = 200) {
  return streamResponse({ status, chunks: [JSON.stringify(payload)] });
}

async function quietly(fn) {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
}

// A synthetic document over 128 MB, streamed in 64 KB pieces.
function largeDocumentBody({ pages = 3, nodesPerPage = 25000 } = {}) {
  function* generate() {
    yield Buffer.from('{"name":"Large","version":"5","document":{"id":"0:0","type":"DOCUMENT","children":[');
    for (let page = 0; page < pages; page++) {
      yield Buffer.from(`${page ? ',' : ''}{"id":"1:${page}","type":"CANVAS","name":"Page ${page}","children":[`);
      let pending = [];
      for (let index = 0; index < nodesPerPage; index++) {
        const fills = index % 500 === 0
          ? `[{"type":"IMAGE","imageRef":"ref-${page}-${index}"}]`
          : '[{"type":"SOLID","color":{"r":0.1,"g":0.2,"b":0.3,"a":1}}]';
        pending.push(`${index ? ',' : ''}{"id":"${page + 2}:${index}","type":"VECTOR","name":"icon ${index}","fills":${fills},` +
          `"fillGeometry":[{"path":"${'M 0 0 L 24 0 L 24 24 L 0 24 Z '.repeat(60)}","windingRule":"NONZERO"}]}`);
        if (pending.length === 32) { yield Buffer.from(pending.join('')); pending = []; }
      }
      if (pending.length) yield Buffer.from(pending.join(''));
      yield Buffer.from(']}');
    }
    yield Buffer.from(']}}');
  }
  return Readable.from(generate());
}

test('a document over 128 MB is read in both scopes through a reader process, without buffering it in main', { timeout: 120000 }, async () => {
  for (const scopeEntry of [null, { scopeMode: 'current-page', requestedPageId: '1:1' }]) {
    let streamedBytes = 0;
    const { parser, requests } = loadParserWithFetch((endpoint) => {
      // PR-3b-3: Current Page reads its page with ?ids=.
      if (endpoint === '/files/BIG' || endpoint === '/files/BIG?ids=1%3A1') {
        const body = largeDocumentBody();
        body.on('data', chunk => { streamedBytes += chunk.length; });
        return streamResponse({ body });
      }
      if (endpoint === '/files/BIG/images') {
        return jsonResponse({ meta: { images: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [
          `ref-${Math.floor(i / 50)}-${(i % 50) * 500}`, `https://cdn.figma.test/${i}.png`])) } });
      }
      return jsonResponse({}, 404);
    }, null);
    const heapBefore = process.memoryUsage().heapUsed;
    const result = await quietly(() => parser.extractAssetsFromFileKey('BIG', scopeEntry));
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
    assert.ok(streamedBytes > 128 * MB, `streamed ${streamedBytes} bytes`);
    assert.deepEqual(requests, [scopeEntry ? '/files/BIG?ids=1%3A1' : '/files/BIG', '/files/BIG/images']);
    assert.equal(result.scope.fileFetchStatus, 'success', JSON.stringify(result.scope));
    assert.equal(result.scope.assetFetchStatus, 'success');
    assert.equal(result.assets.length, scopeEntry ? 50 : 150);
    if (scopeEntry) {
      assert.equal(result.scope.lockStatus, 'locked');
      assert.equal(result.assets.every(asset => asset.figmaPageId === '1:1'), true);
    }
    // Loose structural bound: the document is never held in this process.
    assert.ok(heapGrowth < 96 * MB, `main heap grew ${Math.round(heapGrowth / MB)} MB`);
  }
});

function fakeLauncher(behaviour) {
  return () => {
    const handlers = { message: null, exit: null };
    const proc = {
      postMessage(message) { behaviour(message, proc, handlers); },
      onMessage(handler) { handlers.message = handler; },
      onExit(handler) { handlers.exit = handler; },
      kill() {},
    };
    return proc;
  };
}

test('a reader crash leaves the file INCOMPLETE, never Ready', async () => {
  const { parser } = loadParserWithFetch(
    endpoint => (endpoint === '/files/K' ? streamResponse({ chunks: ['{"document":', '{}}'] }) : jsonResponse({}, 404)),
    fakeLauncher((message, proc, handlers) => {
      if (message.type === 'chunk') setImmediate(() => handlers.exit(1));
    })
  );
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', null));
  assert.equal(result.scope.fileFetchStatus, 'failed');
  assert.equal(result.scope.fileFetchFailureReason, 'reader-failed');
  assert.equal(result.assets.length, 0);
});

test('at most 4 MB is in flight to the reader', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const reader = createFigmaDocumentReader();
  const { parser } = loadParserWithFetch(
    endpoint => (endpoint === '/files/K'
      ? streamResponse({ chunks: [`{"document":{"id":"0:0","type":"DOCUMENT","children":[],"pad":"`, ...Array.from({ length: 40 }, () => 'p'.repeat(MB)), '"}}'] })
      : jsonResponse({}, 404)),
    fakeLauncher((message, proc, handlers) => {
      if (message.type === 'chunk') {
        assert.equal(message.data.byteOffset, 0, 'each chunk is a fresh copy');
        assert.equal(message.data.byteLength, message.data.buffer.byteLength, 'no shared backing store');
        assert.ok(message.data.byteLength <= MB);
        inFlight += message.data.length;
        maxInFlight = Math.max(maxInFlight, inFlight);
        reader.write(message.data);
        setTimeout(() => { inFlight -= message.data.length; handlers.message({ type: 'ack', bytes: message.data.length }); }, 2);
      } else if (message.type === 'end') {
        setImmediate(() => handlers.message({ type: 'done', summary: reader.end() }));
      }
    })
  );
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', null));
  assert.equal(result.scope.fileFetchStatus, 'success');
  assert.ok(maxInFlight <= 4 * MB, `max in flight ${maxInFlight}`);
});

// ---------- image map branches ----------

const ONE_IMAGE_DOCUMENT = {
  document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children: [
    { id: '2:1', type: 'RECTANGLE', name: 'Hero', fills: [{ type: 'IMAGE', imageRef: 'ref-1' }] },
    { id: '2:2', type: 'RECTANGLE', name: 'Second', fills: [{ type: 'IMAGE', imageRef: 'ref-2' }] },
  ] }] },
};
const NO_IMAGE_DOCUMENT = {
  document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children: [
    { id: '2:1', type: 'FRAME', name: 'Export Me', exportSettings: [{ format: 'PNG' }] },
  ] }] },
};

test('image map: four branches, and a failed map never falls back to renders', async () => {
  const render = { images: { '2:1': 'https://cdn.figma.test/render.png', '2:2': 'https://cdn.figma.test/render2.png' } };
  const run = async (documentPayload, mapResponse) => {
    const { parser, requests } = loadParserWithFetch((endpoint) => {
      if (endpoint === '/files/K') return jsonResponse(documentPayload);
      if (endpoint === '/files/K/images') return mapResponse();
      if (endpoint.startsWith('/images/K?')) {
        // PR #385 D-6: a render answer is compared with the requested ids
        // (an extra id makes the read incomplete), so the fixture answers
        // the ids it was asked for, as Figma does.
        const ids = (new URLSearchParams(endpoint.slice(endpoint.indexOf('?') + 1)).get('ids') || '').split(',');
        return jsonResponse({ images: Object.fromEntries(Object.entries(render.images).filter(([id]) => ids.includes(id))) });
      }
      return jsonResponse({}, 404);
    });
    const result = await quietly(() => parser.extractAssetsFromFileKey('K', null));
    return { result, requests };
  };

  // 1. No image ref: no map request; render fallback runs.
  let { result, requests } = await run(NO_IMAGE_DOCUMENT, () => assert.fail('no map request'));
  assert.equal(requests.some(endpoint => endpoint === '/files/K/images'), false);
  assert.equal(requests.some(endpoint => endpoint.startsWith('/images/K?')), true);
  assert.equal(result.scope.assetFetchStatus, 'success');

  // 2. Map fails: INCOMPLETE, no render request.
  ({ result, requests } = await run(ONE_IMAGE_DOCUMENT, () => jsonResponse({}, 500)));
  assert.equal(result.scope.assetFetchStatus, 'failed');
  assert.equal(result.assets.length, 0);
  assert.equal(requests.some(endpoint => endpoint.startsWith('/images/K?')), false);

  // 3. Map resolves some refs: those assets, still INCOMPLETE.
  ({ result, requests } = await run(ONE_IMAGE_DOCUMENT, () => jsonResponse({ meta: { images: { 'ref-1': 'https://cdn.figma.test/1.png' } } })));
  assert.equal(result.assets.length, 1);
  assert.equal(result.scope.assetFetchStatus, 'failed');

  // 4. Map succeeds but resolves nothing: render fallback runs, as today.
  ({ result, requests } = await run(ONE_IMAGE_DOCUMENT, () => jsonResponse({ meta: { images: {} } })));
  assert.equal(requests.some(endpoint => endpoint.startsWith('/images/K?')), true);
  assert.equal(result.assets.length, 2);
});

// ---------- PR-3a review follow-ups ----------

test('past the scan deadline no request is sent and nothing rejects unhandled', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { parser, requests } = loadParserWithFetch(() => streamResponse({ chunks: ['{}'] }));
    // PR-3b-2: only an explicit deadline bounds the document stream.
    await assert.rejects(quietly(() => parser._readFigmaDocumentSummary('K', 'token', null, null, { deadlineAt: Date.now() - 5000 })),
      error => error._crateFigmaApiFailureReason === 'timeout');
    assert.deepEqual(requests, []);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('a dropped connection is retried once and never counts as too large; an HTTP error is not retried', async () => {
  let calls = 0;
  const { parser, requests } = loadParserWithFetch((endpoint) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return jsonResponse({ document: { id: '0:0', type: 'DOCUMENT', children: [] } });
  });
  const summary = await quietly(() => parser._readFigmaDocumentSummary('K', 'token', null, null));
  assert.equal(summary.scope.lockStatus, 'entire-file');
  assert.equal(requests.length, 2);

  const notFound = loadParserWithFetch(() => jsonResponse({}, 404));
  await assert.rejects(quietly(() => notFound.parser._readFigmaDocumentSummary('K', 'token', null, null)),
    error => error._crateFigmaApiFailureReason === 'file-not-found');
  assert.equal(notFound.requests.length, 1);
});

test('an error response never starts a reader process, and a crash is reported at once', async () => {
  let launches = 0;
  const { parser } = loadParserWithFetch(() => jsonResponse({}, 403), () => { launches += 1; return fakeLauncher(() => {})(); });
  await assert.rejects(quietly(() => parser._readFigmaDocumentSummary('K', 'token', null, null)));
  assert.equal(launches, 0);

  const started = Date.now();
  const crashing = loadParserWithFetch(
    endpoint => (endpoint === '/files/K' ? streamResponse({ chunks: ['{"document":', '{}}'] }) : jsonResponse({}, 404)),
    fakeLauncher((message, proc, handlers) => { if (message.type === 'chunk') setImmediate(() => handlers.exit(1)); })
  );
  const result = await quietly(() => crashing.parser.extractAssetsFromFileKey('K', null));
  assert.equal(result.scope.fileFetchFailureReason, 'reader-failed');
  assert.ok(Date.now() - started < 5000, 'a crash is not left to the result timeout');
});

test('an abort that reaches the request ends the stream promptly', async () => {
  const controller = new AbortController();
  const fetchImpl = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
  });
  const started = Date.now();
  const pending = fetchStreamWithLimits({ fetchImpl, url: 'https://api.figma.test/v1/files/K', signal: controller.signal, onChunk() {} });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, error => error.aborted === true);
  assert.ok(Date.now() - started < 1000);
});

test('the tokenizer rejects what JSON.parse rejects, and unattributable shapes fail closed', () => {
  const read = text => { const r = createFigmaDocumentReader(); r.write(Buffer.from(text, 'latin1')); return r.end(); };
  for (const bad of ['{"document":{"name":"a\u0001b"}}', '{"document":{"x":01}}', '{"document":{"x":1.}}', '{"document":{"x":-}}']) {
    assert.throws(() => JSON.parse(bad));
    assert.throws(() => read(bad), error => error.reason === 'invalid-json', bad);
  }
  for (const shape of [
    '{"document":{"children":{"a":1}}}',
    '{"document":{"fills":{"type":"IMAGE"}}}',
    '{"document":{"exportSettings":{"length":2}}}',
    '{"document":{"name":{"x":1}}}',
    '{"document":{"name":"Good","name":{"x":1}}}',
    '{"document":{"componentProperties":[{"value":"9:1"}]}}',
    '{"document":{"fills":[{"type":"IMAGE","imageRef":{"x":1}}]}}',
  ]) {
    assert.throws(() => read(shape), error => error.reason === 'invalid-shape', shape);
  }
});

test('summary and memory bounds refuse as too-large instead of running out of memory', () => {
  const tokenizer = createFigmaDocumentTokenizer();
  tokenizer.write(Buffer.from(GOLDEN));
  const { document } = tokenizer.end();
  assert.throws(() => summarizeFigmaDocument(document, null, { ...FIGMA_READER_LIMITS, maxImageRefs: 1 }), error => error.reason === 'too-large');
  assert.throws(() => summarizeFigmaDocument(document, null, { ...FIGMA_READER_LIMITS, maxImageNodes: 1 }), error => error.reason === 'too-large');
  const strings = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxTotalKeptStringBytes: 64 });
  assert.throws(() => strings.write(Buffer.from(JSON.stringify({ document: { children: Array.from({ length: 20 }, (_, i) => ({ id: `1:${i}`, name: 'nnnnnnnn' })) } }))),
    error => error.reason === 'too-large');
  const entries = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxKeptEntries: 10 });
  assert.throws(() => entries.write(Buffer.from(JSON.stringify({ document: { fills: Array.from({ length: 50 }, () => ({ type: 'IMAGE', imageRef: 'r' })) } }))),
    error => error.reason === 'too-large');
  // Non-image paints are not kept; the fills array is.
  const slim = createFigmaDocumentTokenizer();
  slim.write(Buffer.from(JSON.stringify({ document: { id: '0:0', fills: [{ type: 'SOLID', color: { r: 1 } }, { type: 'IMAGE', imageRef: 'r' }] } })));
  assert.deepEqual(slim.end().document.document.fills, [{ type: 'IMAGE', imageRef: 'r' }]);
});

// ---------- PR-3b part 1, correction round (Neon B1, B2, M1, M2, L1, L2) ----------

test('a forked reader delivers a large summary (thousands of assets) before it exits', { timeout: 60000 }, async () => {
  const children = Array.from({ length: 3000 }, (_, i) => ({ id: `2:${i}`, type: 'RECTANGLE', name: `Image ${i} ${'n'.repeat(40)}`,
    fills: [{ type: 'IMAGE', imageRef: `ref-${i}-${'r'.repeat(30)}` }] }));
  const doc = { document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children }] } };
  const { parser } = loadParserWithFetch(endpoint => (endpoint === '/files/BIGSUM' ? jsonResponse(doc) : jsonResponse({}, 404)), null);
  for (let run = 0; run < 3; run++) {
    const summary = await quietly(() => parser._readFigmaDocumentSummary('BIGSUM', 'token', null, null));
    assert.equal(summary.imageRefs.length, 3000, `run ${run}`);
  }
});

test('the kept-string budget counts only strings the slim copy keeps', () => {
  const nodes = Array.from({ length: 200 }, (_, i) => ({
    id: `2:${i}`, type: 'VECTOR', name: 'n',
    [`unusedKeyNumber${i}WithAVeryLongName`]: 'x'.repeat(50),
    fills: [{ type: 'SOLID', blendMode: 'NORMAL', color: { r: 1 } }],
  }));
  const json = JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children: nodes } });
  // Kept strings: ids, types, names ("n") -- well under 4 KB; keys, skipped
  // values and dropped SOLID paints are far more.
  const tokenizer = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxTotalKeptStringBytes: 4096 });
  tokenizer.write(Buffer.from(json));
  assert.equal(tokenizer.end().document.document.children.length, 200);
});

test('an abort interrupts a reader that is applying backpressure, and a deadline inside the reader is a timeout', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = fetchStreamWithLimits({
    fetchImpl: async () => streamResponse({ chunks: ['ab', 'cd'] }), url: 'https://api.figma.test/v1/files/K',
    signal: controller.signal, onChunk: () => new Promise(resolve => setTimeout(resolve, 5000)),
  });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, error => error.aborted === true);
  assert.ok(Date.now() - started < 1000, 'the abort did not wait for the consumer');

  const slow = loadParserWithFetch(
    endpoint => (endpoint === '/files/K' ? streamResponse({ chunks: ['{"document":{}}'] }) : jsonResponse({}, 404)),
    fakeLauncher(() => {})
  );
  await assert.rejects(quietly(() => slow.parser._readFigmaDocumentSummary('K', 'token', null, null, { deadlineAt: Date.now() + 200 })),
    error => error._crateFigmaApiFailureReason === 'timeout');
});

test('a closed reader channel is a reader failure (not retried), and a reader error aborts the request', async () => {
  let signal = null;
  let requests = 0;
  const { parser } = loadParserWithFetch((endpoint) => {
    requests += 1;
    return streamResponse({ chunks: ['{"document":', '{}}'] });
  }, () => ({
    postMessage(message) { if (message.type === 'chunk') throw Object.assign(new Error('closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' }); },
    onMessage() {}, onExit() {}, kill() {},
  }));
  await assert.rejects(quietly(() => parser._readFigmaDocumentSummary('K', 'token', null, null)),
    error => error._crateFigmaApiFailureReason === 'reader-failed');
  assert.equal(requests, 1, 'a reader failure is not retried as a network failure');

  const captured = loadParserWithFetch(() => streamResponse({ chunks: ['{"document":', '{}}'] }));
  const fetchImpl = async (url, options) => { signal = options.signal; return streamResponse({ chunks: ['ab', 'cd'] }); };
  await assert.rejects(fetchStreamWithLimits({ fetchImpl, url: 'https://api.figma.test/v1/files/K',
    onChunk: () => { throw Object.assign(new Error('reader stopped'), { _crateFigmaReaderSafe: true, reason: 'reader-failed' }); } }));
  assert.equal(signal.aborted, true, 'the connection is closed, not just the body');
  void captured;
});

test('an array in a component property slot fails closed, including duplicate keys', () => {
  const read = text => { const r = createFigmaDocumentReader(); r.write(Buffer.from(text)); return r.end(); };
  for (const shape of [
    '{"document":{"componentProperties":{"a":{"value":"9:1"},"a":[]}}}',
    '{"document":{"componentPropertyDefinitions":{"a":{"defaultValue":"9:1"},"a":[1]}}}',
  ]) {
    assert.throws(() => read(shape), error => error.reason === 'invalid-shape', shape);
  }
});

test('the id index returns the first node in document order when ids repeat', () => {
  const json = JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children: [
    { id: '1:1', type: 'CANVAS', name: 'Page', children: [{ id: '2:1', type: 'INSTANCE', name: 'I', componentId: '9:1' }] },
    { id: '1:2', type: 'CANVAS', name: 'A', children: [{ id: '9:1', type: 'COMPONENT', name: 'First', fills: [{ type: 'IMAGE', imageRef: 'first' }] }] },
    { id: '1:3', type: 'CANVAS', name: 'B', children: [{ id: '9:1', type: 'COMPONENT', name: 'Second', fills: [{ type: 'IMAGE', imageRef: 'second' }] }] },
  ] } });
  const scopeEntry = { scopeMode: 'current-page', requestedPageId: '1:1' };
  assert.equal(streamedWalk(json, scopeEntry), fullWalk(json, scopeEntry));
  assert.deepEqual(JSON.parse(streamedWalk(json, scopeEntry)).refs, ['first']);
});

// ---------- PR-3b-2: the read lane's parser side and the #370 follow-ups ----------

test('a read that runs past 120 s is not cut by a whole-scan bound; the image map gets its own budget', async () => {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    const doc = { document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children: [
      { id: '2:1', type: 'RECTANGLE', name: 'Img', fills: [{ type: 'IMAGE', imageRef: 'ref-1' }] }] }] } };
    const { parser, requests } = loadParserWithFetch(endpoint => {
      if (endpoint === '/files/LONG/meta') return jsonResponse({ file: { name: 'F', version: '1', last_touched_at: '2026-12-01T00:00:00Z' } });
      if (endpoint === '/files/LONG') {
        // The document takes 130 s of the scan's time to arrive.
        offset += 130_000;
        return jsonResponse(doc);
      }
      if (endpoint === '/files/LONG/images') return jsonResponse({ meta: { images: { 'ref-1': 'https://cdn.figma.test/a.png' } } });
      return jsonResponse({}, 404);
    }, null);
    const result = await quietly(() => parser.autoTrackScan({
      fileKeys: ['LONG'],
      scopeEntries: [{ key: 'LONG', primaryKey: 'LONG', scopeMode: 'entire-file' }],
    }));
    assert.deepEqual(requests, ['/files/LONG/meta', '/files/LONG', '/files/LONG/images']);
    assert.equal(result.scopeEntries[0].fileFetchStatus, 'success');
    assert.equal(result.scopeEntries[0].assetFetchStatus, 'success');
    assert.equal(result.assets.length, 1);
  } finally {
    Date.now = realNow;
  }
});

test('a scan budget past its deadline no longer stops the document stream; an explicit deadline still does', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => (
    endpoint === '/files/K' ? jsonResponse({ document: { id: '0:0', type: 'DOCUMENT', children: [] } }) : jsonResponse({}, 404)
  ), null);
  const expired = { maxBytes: 512 * MB, usedBytes: 0, deadlineAt: Date.now() - 5000 };
  const summary = await quietly(() => parser._readFigmaDocumentSummary('K', 'token', null, expired));
  assert.equal(summary.scope.lockStatus, 'entire-file');
  assert.deepEqual(requests, ['/files/K']);
});

test('the lane hook: a shared read is copied per scan, its 429 marks each scan, and a stopped wait is a failed read', async () => {
  const doc = { document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children: [
    { id: '2:1', type: 'RECTANGLE', name: 'Img', fills: [{ type: 'IMAGE', imageRef: 'ref-1' }] }] }] } };
  let imagesStatus = 200;
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint === '/files/K/meta') return jsonResponse({ file: { name: 'F', version: '1', last_touched_at: '2026-12-01T00:00:00Z' } });
    if (endpoint === '/files/K') return jsonResponse(doc);
    if (endpoint === '/files/K/images') {
      return imagesStatus === 200
        ? jsonResponse({ meta: { images: { 'ref-1': 'https://cdn.figma.test/a.png' } } })
        : streamResponse({ status: 429, chunks: ['{}'], headers: imagesStatus === 429 ? { 'retry-after': '90' } : {} });
    }
    return jsonResponse({}, 404);
  }, null);
  const scopeEntries = [{ key: 'K', primaryKey: 'K', scopeMode: 'entire-file' }];

  // Two scans share one read through the hook.
  let shared = null;
  let runs = 0;
  const readFile = ({ fileKey, primaryKey, run }) => {
    assert.equal(fileKey, 'K');
    assert.equal(primaryKey, 'K');
    if (!shared) {
      runs += 1;
      shared = run(new AbortController().signal);
    }
    return shared;
  };
  const [first, second] = await quietly(() => Promise.all([
    parser.autoTrackScan({ fileKeys: ['K'], scopeEntries, readFile }),
    parser.autoTrackScan({ fileKeys: ['K'], scopeEntries, readFile }),
  ]));
  assert.equal(runs, 1);
  assert.equal(requests.filter(endpoint => endpoint === '/files/K').length, 1, 'one document read for both scans');
  assert.equal(first.assets.length, 1);
  assert.equal(second.assets.length, 1);
  assert.notEqual(first.assets[0], second.assets[0], 'each scan gets its own copy');

  // A 429 learned by the shared read marks every scan that used it.
  imagesStatus = 429;
  shared = null;
  const [limitedA, limitedB] = await quietly(() => Promise.all([
    parser.autoTrackScan({ fileKeys: ['K'], scopeEntries, readFile }),
    parser.autoTrackScan({ fileKeys: ['K'], scopeEntries, readFile }),
  ]));
  for (const limited of [limitedA, limitedB]) {
    assert.equal(limited.rateLimited, true);
    assert.equal(limited.retryAfterMs, 90_000);
    assert.equal(limited.assets.length, 0);
  }
  // Without Retry-After the 429 is known only to the read's own budget; the
  // scan that joined it must still stop as rate limited.
  imagesStatus = 'bare-429';
  shared = null;
  const [bareA, bareB] = await quietly(() => Promise.all([
    parser.autoTrackScan({ fileKeys: ['K'], scopeEntries, readFile }),
    parser.autoTrackScan({ fileKeys: ['K'], scopeEntries, readFile }),
  ]));
  for (const limited of [bareA, bareB]) {
    assert.equal(limited.rateLimited, true);
    assert.equal(limited.assets.length, 0);
  }

  // A wait the lane stopped (an abort, or a bounded wait that ran out) is an
  // honest failed read, never a crash and never Ready.
  const stopped = await quietly(() => parser.autoTrackScan({
    fileKeys: ['K'], scopeEntries, readFile: () => Promise.reject(new Error('Figma read stopped (timeout).')),
  }));
  assert.equal(stopped.scopeEntries[0].fileFetchStatus, 'failed');
  assert.equal(stopped.scopeEntries[0].fileFetchFailureReason, 'timeout');
  assert.equal(stopped.assets.length, 0);
});

test('an abort stops a read waiting to retry, and reaches the image map request', async () => {
  let documentCalls = 0;
  const { parser } = loadParserWithFetch(endpoint => {
    if (endpoint === '/files/K') {
      documentCalls += 1;
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }
    return jsonResponse({}, 404);
  }, null);
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(quietly(() => parser._readFigmaDocumentSummary('K', 'token', null, null, { signal: controller.signal })),
    error => error._crateFigmaApiFailureReason === 'timeout');
  assert.equal(documentCalls, 1, 'the retry is not sent after the abort');
  assert.ok(Date.now() - started < 1500, 'the retry delay does not hold an aborted read');

  const doc = { document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children: [
    { id: '2:1', type: 'RECTANGLE', name: 'Img', fills: [{ type: 'IMAGE', imageRef: 'ref-1' }] }] }] } };
  const seenSignals = [];
  const imageMap = loadParserWithFetch(endpoint => (endpoint === '/files/K' ? jsonResponse(doc) : jsonResponse({}, 404)), null);
  const original = imageMap.parser._fetchAPI.bind(imageMap.parser);
  imageMap.parser._fetchAPI = async (endpoint, token, budget, options) => {
    seenSignals.push(options && options.signal);
    return original(endpoint, token, budget, options);
  };
  // Overriding _fetchAPI also routes the document through the parser test
  // seam; the image map request is the one that must carry the signal.
  const signal = new AbortController().signal;
  await quietly(() => imageMap.parser.extractAssetsFromFileKey('K', null, null, { token: 'token', signal }));
  assert.ok(seenSignals.includes(signal), 'the image map request carries the read signal');
});

test('the non-streaming fallback races the abort and keeps its cap (Neon L3)', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = fetchStreamWithLimits({
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => null }, body: null,
      buffer: async () => Buffer.from('{"document":{}}'),
    }),
    url: 'https://api.figma.test/v1/files/K',
    signal: controller.signal,
    onChunk: () => new Promise(resolve => setTimeout(resolve, 5000)),
  });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, error => error.aborted === true);
  assert.ok(Date.now() - started < 1000, 'the abort did not wait for the consumer');

  await assert.rejects(fetchStreamWithLimits({
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, body: null, buffer: async () => Buffer.alloc(64) }),
    url: 'https://api.figma.test/v1/files/K',
    maxDecodedBytes: 16,
    onChunk() {},
  }), error => error.reason === 'response-too-large');
});

test('entries: a node with a dropped fill costs what a node without one costs, and dropped paints are refunded', () => {
  const nodes = count => Array.from({ length: count }, (_, i) => ({ id: `2:${i}`, type: 'VECTOR', name: 'n', fills: [] }));
  const withFills = (count, paints) => nodes(count).map(node => ({ ...node, fills: Array.from({ length: paints }, () => ({ type: 'SOLID', color: { r: 1 } })) }));
  const doc = children => Buffer.from(JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children } }));
  // The document keeps 4 entries (itself, id, type, children); each node 5
  // (itself, id, name, type, fills).
  const exact = 4 + 5 * 100;
  for (const paints of [0, 1, 2]) {
    const fits = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxKeptEntries: exact });
    fits.write(doc(withFills(100, paints)));
    assert.equal(fits.end().document.document.children.length, 100, `${paints} dropped paints per node`);
    const over = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxKeptEntries: exact - 1 });
    assert.throws(() => over.write(doc(withFills(100, paints))), error => error.reason === 'too-large');
  }
  // The default cap is not met before the node cap by an ordinary node.
  assert.ok(FIGMA_READER_LIMITS.maxKeptEntries >= 5 * FIGMA_READER_LIMITS.maxNodes);

  // Strings a dropped paint carried are refunded too (enough bytes to tell).
  const decoys = Array.from({ length: 200 }, (_, i) => ({ id: `2:${i}`, type: 'VECTOR', name: 'n',
    fills: [{ type: 'SOLID', imageRef: 'd'.repeat(100) }] }));
  const strings = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxTotalKeptStringBytes: 4096 });
  strings.write(doc(decoys));
  assert.equal(strings.end().document.document.children.length, 200);
});

test('names inside component property maps count against the kept-string budget', () => {
  const longName = 'k'.repeat(3000);
  const propDoc = Buffer.from(JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children: [
    { id: '2:1', type: 'INSTANCE', name: 'I', componentProperties: { [longName]: { value: 'x' } } }] } }));
  const props = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxTotalKeptStringBytes: 2048 });
  assert.throws(() => props.write(propDoc), error => error.reason === 'too-large');
  const defs = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxTotalKeptStringBytes: 2048 });
  assert.throws(() => defs.write(Buffer.from(JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children: [
    { id: '2:1', type: 'COMPONENT', name: 'C', componentPropertyDefinitions: { [longName]: { defaultValue: 'x' } } }] } }))),
  error => error.reason === 'too-large');
  // The same text as a skipped key costs nothing.
  const skipped = createFigmaDocumentTokenizer({ ...FIGMA_READER_LIMITS, maxTotalKeptStringBytes: 2048 });
  skipped.write(Buffer.from(JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children: [
    { id: '2:1', type: 'INSTANCE', name: 'I', [longName]: { value: 'x' } }] } })));
  assert.equal(skipped.end().document.document.children.length, 1);
});

test('the Current Page walk looks ids up in the index, never by searching the whole document', () => {
  const components = Array.from({ length: 200 }, (_, i) => ({ id: `9:${i}`, type: 'COMPONENT', name: `C${i}`,
    fills: [{ type: 'IMAGE', imageRef: `ref-${i}` }] }));
  const instances = Array.from({ length: 200 }, (_, i) => ({ id: `2:${i}`, type: 'INSTANCE', name: `I${i}`, componentId: `9:${i}` }));
  const json = JSON.stringify({ document: { id: '0:0', type: 'DOCUMENT', children: [
    { id: '1:1', type: 'CANVAS', name: 'Page', children: instances },
    { id: '1:2', type: 'CANVAS', name: 'Components', children: components },
  ] } });
  const original = FigmaParser.prototype._findNodeById;
  let wholeDocumentSearches = 0;
  FigmaParser.prototype._findNodeById = function countingFind(root, targetId) {
    if (root && root.type === 'DOCUMENT') wholeDocumentSearches += 1;
    return original.call(this, root, targetId);
  };
  try {
    const summary = JSON.parse(streamedWalk(json, { scopeMode: 'current-page', requestedPageId: '1:1' }, 1, 65536));
    assert.equal(summary.refs.length, 200);
  } finally {
    FigmaParser.prototype._findNodeById = original;
  }
  assert.equal(wholeDocumentSearches, 0, 'every component lookup uses the id index');
});

// ---------- PR-3b-2 fix round 1 (Neon M2): the abort reaches every wait of a read ----------

test('an abort while the reader is producing its result stops the reader at once', async () => {
  let kills = 0;
  let endPosted = false;
  const { parser } = loadParserWithFetch(
    endpoint => (endpoint === '/files/K' ? jsonResponse({ document: { id: '0:0', type: 'DOCUMENT', children: [] } }) : jsonResponse({}, 404)),
    () => {
      const proc = fakeLauncher((message) => { if (message.type === 'end') endPosted = true; })();
      const kill = proc.kill;
      proc.kill = () => { kills += 1; kill(); };
      return proc;
    }
  );
  const controller = new AbortController();
  const started = Date.now();
  const pending = quietly(() => parser._readFigmaDocumentSummary('K', 'token', null, null, { signal: controller.signal }));
  for (let i = 0; i < 100 && !endPosted; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(endPosted, true, 'the whole body was sent; the reader is producing its result');
  controller.abort();
  await assert.rejects(pending, error => error._crateFigmaApiFailureReason === 'timeout');
  assert.ok(Date.now() - started < 2000, 'not left to the 60 s result wait');
  assert.ok(kills >= 1, 'the reader process is stopped');
});

test('an abort reaches the version check (/meta) and the /me check', async () => {
  const hang = () => new Promise(() => {});
  const scopeEntries = [{ key: 'K', primaryKey: 'K', scopeMode: 'entire-file' }];
  for (const stage of ['meta', 'me']) {
    const { parser, requests } = loadParserWithFetch(endpoint => {
      if (endpoint === '/files/K/meta') return stage === 'meta' ? hang() : jsonResponse({}, 403);
      if (endpoint === '/files/K?depth=1') return jsonResponse({}, 403);
      if (endpoint === '/me') return hang();
      return jsonResponse({}, 404);
    }, null);
    const controller = new AbortController();
    const started = Date.now();
    const pending = quietly(() => parser.autoTrackScan({ fileKeys: ['K'], scopeEntries, signal: controller.signal }));
    const waitFor = stage === 'meta' ? '/files/K/meta' : '/me';
    for (let i = 0; i < 200 && !requests.includes(waitFor); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(requests.includes(waitFor), true, stage);
    controller.abort();
    const result = await pending;
    assert.ok(Date.now() - started < 3000, `${stage}: not left to the 30 s request timeout`);
    assert.equal(result.assets.length, 0, stage);
    assert.equal(requests.includes('/files/K'), false, `${stage}: no document read after the abort`);
  }
});
