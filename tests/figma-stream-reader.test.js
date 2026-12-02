'use strict';
// PR-3a "Stream large Figma files": the document is streamed from the main
// process to a reader process, which keeps a slim node copy and runs the
// existing walks.  The main process never buffers or parses the document.

const test = require('node:test');
const assert = require('./bounded-assert');
const Module = require('node:module');
const { Readable } = require('node:stream');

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
  assert.deepEqual(hero.fills[1], { imageRef: 'ref-a', type: 'IMAGE' });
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
      if (endpoint === '/files/BIG') {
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
    assert.deepEqual(requests, ['/files/BIG', '/files/BIG/images']);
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
  assert.ok(maxInFlight <= 4 * MB + MB, `max in flight ${maxInFlight}`);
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
      if (endpoint.startsWith('/images/K?')) return jsonResponse(render);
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
