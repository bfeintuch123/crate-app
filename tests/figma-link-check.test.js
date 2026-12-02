'use strict';
// PR-5 "Faster linking": the Figma link check (preflight) request plan, the
// streamed node locate that stops once the page is known, and its limits.

const test = require('node:test');
const assert = require('./bounded-assert');
const Module = require('node:module');
const { Readable } = require('node:stream');

const { createFigmaDocumentTokenizer } = require('../parsers/figma-stream-worker');
const {
  fetchStreamWithLimits,
  finalizeFigmaNetworkOperationTracking,
  trackFigmaNetworkOperation,
} = require('../parsers/figma-network');
const { FigmaParser, FIGMA_LINK_CHECK_LIMITS } = require('../parsers/figma');

function streamResponse({ status = 200, chunks = [], body = null, headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => lower[String(name).toLowerCase()] || null },
    body: body || Readable.from(chunks.map(chunk => Buffer.from(chunk))),
  };
}

function jsonResponse(payload, status = 200) {
  return streamResponse({ status, chunks: [JSON.stringify(payload)] });
}

// The real parser with node-fetch replaced; records every endpoint.
function loadParserWithFetch(responder) {
  const parserPath = require.resolve('../parsers/figma');
  const cached = require.cache[parserPath];
  const originalLoad = Module._load;
  const requests = [];
  delete require.cache[parserPath];
  Module._load = function(request, parent, isMain) {
    if (request === 'node-fetch') {
      return async (rawUrl, options) => {
        const url = new URL(rawUrl);
        const endpoint = `${url.pathname.replace(/^\/v1/, '')}${url.search}`;
        requests.push(endpoint);
        return responder(endpoint, options);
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
  const parser = new class extends loaded.FigmaParser {
    async getStoredToken() { return 'token'; }
  }();
  return { parser, requests };
}

const K = 'LINKKEY1';
const PAGE_LIST = {
  version: '77',
  lastModified: '2026-12-01T10:00:00Z',
  document: {
    id: '0:0',
    type: 'DOCUMENT',
    children: [
      { id: '1:1', type: 'CANVAS', name: 'Page One' },
      { id: '1:2', type: 'CANVAS', name: 'Page Two' },
    ],
  },
};
const NODE_DOCUMENT = {
  document: {
    id: '0:0',
    type: 'DOCUMENT',
    children: [
      { id: '1:1', type: 'CANVAS', name: 'Page One', children: [] },
      {
        id: '1:2',
        type: 'CANVAS',
        name: 'Page Two',
        children: [{ id: '5:1', type: 'FRAME', name: 'Frame', children: [{ id: '5:2', type: 'RECTANGLE', name: 'Layer' }] }],
      },
    ],
  },
};

function figmaError(status, extraHeaders = {}) {
  return streamResponse({ status, chunks: ['{}'], headers: extraHeaders });
}

// ---------- request plan ----------

test('Entire File checks only /meta: no Tier 1 request', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}/meta`) {
      return jsonResponse({ file: { name: 'F', version: '9', last_touched_at: '2026-12-01T09:00:00Z' } });
    }
    throw new Error(`unexpected ${endpoint}`);
  });
  const result = await parser.validateTrackedFileScope(K, { scopeMode: 'entire-file', requestedPageId: '1:1' });
  assert.equal(result.valid, true);
  assert.equal(result.scope.lockStatus, 'entire-file');
  assert.deepEqual(result.changeToken, { source: 'meta', version: '9', touchedAt: '2026-12-01T09:00:00Z' });
  assert.equal(result.metaUnavailable, false);
  assert.deepEqual(requests, [`/files/${K}/meta`]);
});

test('Entire File: /meta 403 falls back to one ?depth=1 and reports a token without /meta', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}/meta`) return figmaError(403);
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    throw new Error(`unexpected ${endpoint}`);
  });
  const result = await parser.validateTrackedFileScope(K, { scopeMode: 'entire-file' });
  assert.equal(result.valid, true);
  assert.equal(result.metaUnavailable, true);
  assert.deepEqual(result.changeToken, { source: 'depth1', version: '77', touchedAt: '2026-12-01T10:00:00Z' });
  assert.deepEqual(requests, [`/files/${K}/meta`, `/files/${K}?depth=1`]);
});

test('Entire File: a token known to lack /meta goes straight to ?depth=1', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    throw new Error(`unexpected ${endpoint}`);
  });
  const result = await parser.validateTrackedFileScope(K, { scopeMode: 'entire-file' }, { noMeta: true });
  assert.equal(result.valid, true);
  assert.deepEqual(requests, [`/files/${K}?depth=1`]);
});

test('Entire File: 403 on both version requests asks /me once (Bryant decision)', async () => {
  // /me answering 401 or 403 means the token itself is rejected, as in
  // autoTrackScan and figma:connect (Neon B3).
  for (const [meStatus, expectedReason] of [[401, 'invalid-token'], [403, 'invalid-token'], [200, 'access-denied']]) {
    const { parser, requests } = loadParserWithFetch(endpoint => {
      if (endpoint === `/files/${K}/meta` || endpoint === `/files/${K}?depth=1`) return figmaError(403);
      if (endpoint === '/me') return meStatus === 200 ? jsonResponse({ id: 'u' }) : figmaError(meStatus);
      throw new Error(`unexpected ${endpoint}`);
    });
    const result = await parser.validateTrackedFileScope(K, { scopeMode: 'entire-file' });
    assert.equal(result.valid, false);
    assert.equal(result.reason, expectedReason);
    assert.deepEqual(requests, [`/files/${K}/meta`, `/files/${K}?depth=1`, '/me']);
  }
});

test('Entire File: 401 and 429 on /meta never fall back', async () => {
  for (const [status, reason] of [[401, 'invalid-token'], [429, 'rate-limited']]) {
    const { parser, requests } = loadParserWithFetch(endpoint => {
      if (endpoint === `/files/${K}/meta`) return figmaError(status, status === 429 ? { 'retry-after': '30' } : {});
      throw new Error(`unexpected ${endpoint}`);
    });
    const result = await parser.validateTrackedFileScope(K, { scopeMode: 'entire-file' });
    assert.equal(result.valid, false);
    assert.equal(result.reason, reason);
    assert.deepEqual(requests, [`/files/${K}/meta`]);
  }
});

test('Current Page: a page link, or a node link to a page, locks from ?depth=1 alone', async () => {
  for (const scopeEntry of [
    { scopeMode: 'current-page', requestedPageId: '1:2', requestedNodeId: null },
    { scopeMode: 'current-page', requestedPageId: null, requestedNodeId: '1:2' },
  ]) {
    const { parser, requests } = loadParserWithFetch(endpoint => {
      if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
      throw new Error(`unexpected ${endpoint}`);
    });
    const result = await parser.validateTrackedFileScope(K, scopeEntry);
    assert.equal(result.valid, true);
    assert.deepEqual(result.scope, {
      scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:2', lockedPageName: 'Page Two', statusReason: null,
    });
    assert.deepEqual(result.changeToken, { source: 'depth1', version: '77', touchedAt: '2026-12-01T10:00:00Z' });
    assert.deepEqual(requests, [`/files/${K}?depth=1`]);
  }
});

test('Current Page fails closed: a page id that is not a page, a missing node, and no page or node', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    if (endpoint === `/files/${K}?ids=9%3A9`) return jsonResponse(NODE_DOCUMENT);
    throw new Error(`unexpected ${endpoint}`);
  });
  const missingPage = await parser.validateTrackedFileScope(K, { scopeMode: 'current-page', requestedPageId: '5:1' });
  assert.equal(missingPage.valid, false);
  assert.equal(missingPage.reason, 'figma-current-page-requested-page-not-found');
  assert.equal(missingPage.scope.lockStatus, 'unresolved');
  const missingNode = await parser.validateTrackedFileScope(K, { scopeMode: 'current-page', requestedNodeId: '9:9' });
  assert.equal(missingNode.valid, false);
  assert.equal(missingNode.reason, 'figma-current-page-requested-node-not-found');
  assert.deepEqual(requests, [`/files/${K}?depth=1`, `/files/${K}?depth=1`, `/files/${K}?ids=9%3A9`]);
  requests.length = 0;
  const neither = await parser.validateTrackedFileScope(K, { scopeMode: 'current-page' });
  assert.equal(neither.reason, 'figma-current-page-no-page-or-node-param');
  assert.deepEqual(requests, []);
});

test('Current Page: a nested node is located by a streamed read that stops once the page is known', async () => {
  // The page header and the node arrive first; then a long tail the check
  // must not wait for.
  let pulled = 0;
  let tailRequested = false;
  const head = '{"document":{"id":"0:0","type":"DOCUMENT","children":[{"id":"1:1","type":"CANVAS","name":"Page One","children":[]},' +
    '{"id":"1:2","type":"CANVAS","name":"Page Two","children":[{"id":"5:1","type":"FRAME","name":"Frame","children":[' +
    '{"id":"5:2","type":"RECTANGLE","name":"Layer","fills":[';
  const totalPieces = 400;
  async function* body() {
    yield Buffer.from(head);
    for (let index = 0; index < totalPieces; index++) {
      pulled += 1;
      tailRequested = true;
      // Give the reader time to report the page.
      await new Promise(resolve => setTimeout(resolve, 5));
      yield Buffer.from(`${index ? ',' : ''}{"type":"SOLID","color":{"r":0,"g":0,"b":0,"a":1}}`);
    }
    yield Buffer.from(']}]}]}]}}');
  }
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    if (endpoint === `/files/${K}?ids=5%3A2`) return streamResponse({ body: Readable.from(body()) });
    throw new Error(`unexpected ${endpoint}`);
  });
  const result = await parser.validateTrackedFileScope(K, { scopeMode: 'current-page', requestedNodeId: '5:2' });
  assert.equal(result.valid, true);
  assert.equal(result.scope.lockedPageId, '1:2');
  assert.equal(result.scope.lockedPageName, 'Page Two');
  assert.deepEqual(requests, [`/files/${K}?depth=1`, `/files/${K}?ids=5%3A2`]);
  assert.equal(tailRequested, true);
  assert.ok(pulled < totalPieces / 2, `the read should stop early (pulled ${pulled} of ${totalPieces})`);
});

test('the nested-node read waits 30 s for its first byte, and a slow Figma is a timeout', async () => {
  assert.equal(FIGMA_LINK_CHECK_LIMITS.nodeFirstByteTimeoutMs, 30_000);
  assert.equal(FIGMA_LINK_CHECK_LIMITS.quickTimeoutMs, 12_000);
  const { parser } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    // The streamed node read never answers.
    return new Promise(() => {});
  });
  const originalSetTimeout = global.setTimeout;
  const delays = [];
  global.setTimeout = (fn, delay, ...args) => {
    delays.push(delay);
    return originalSetTimeout(fn, delay === 30_000 ? 5 : delay, ...args);
  };
  let result;
  try {
    result = await parser.validateTrackedFileScope(K, { scopeMode: 'current-page', requestedNodeId: '5:2' });
  } finally {
    global.setTimeout = originalSetTimeout;
  }
  assert.ok(delays.includes(30_000), 'the streamed read uses the 30 s first-byte limit');
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'timeout');
});

test('an abort reaches the streamed node read', async () => {
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const { parser } = loadParserWithFetch((endpoint, options) => {
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    started();
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  });
  const controller = new AbortController();
  const pending = parser.validateTrackedFileScope(K, { scopeMode: 'current-page', requestedNodeId: '5:2' }, { signal: controller.signal });
  await startedPromise;
  controller.abort();
  const result = await pending;
  assert.equal(result.valid, false);
});

// ---------- the network tracker covers streamed requests ----------

test('a tracked signal settles only after every request, including a stream whose fetch ignores the abort', async () => {
  const controller = new AbortController();
  const settlement = trackFigmaNetworkOperation(controller.signal);
  let settled = false;
  settlement.then(() => { settled = true; });
  let releaseFetch;
  const fetchImpl = () => new Promise(resolve => { releaseFetch = () => resolve(jsonResponse({})); });
  const pending = fetchStreamWithLimits({
    fetchImpl, url: 'https://api.figma.test/v1/files/K', signal: controller.signal, onChunk() {},
  });
  controller.abort();
  await assert.rejects(pending, error => error.aborted === true);
  finalizeFigmaNetworkOperationTracking(controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'the ignored-abort fetch is still outstanding');
  releaseFetch();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true);
});

// ---------- early locate matches _findEnclosingPage exactly ----------

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// Serializes a node with its keys in a random order (children anywhere).
function serializeNode(node, random) {
  const keys = Object.keys(node);
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }
  return `{${keys.map(key => {
    const value = node[key];
    if (key === 'children') return `"children":[${value.map(child => serializeNode(child, random)).join(',')}]`;
    return `${JSON.stringify(key)}:${JSON.stringify(value)}`;
  }).join(',')}}`;
}

function randomDocument(random, target) {
  let counter = 0;
  const makeNode = (depth) => {
    const node = { id: random() < 0.08 ? target : `${depth + 2}:${counter++}` };
    const roll = random();
    if (roll < 0.85) node.type = depth === 0 && random() < 0.8 ? 'CANVAS' : (random() < 0.1 ? 'CANVAS' : 'FRAME');
    if (random() < 0.8) node.name = `N${counter}`;
    if (depth < 4 && random() < 0.6) {
      node.children = [];
      const count = Math.floor(random() * 4);
      for (let i = 0; i < count; i++) node.children.push(makeNode(depth + 1));
    }
    if (random() < 0.3) node.fills = [{ type: 'SOLID' }];
    return node;
  };
  const pages = [];
  const pageCount = 1 + Math.floor(random() * 3);
  for (let i = 0; i < pageCount; i++) pages.push(makeNode(0));
  return { document: { id: '0:0', type: 'DOCUMENT', children: pages } };
}

test('early locate equals the full walk whenever it decides, over random documents and key orders', () => {
  const target = '7:7';
  let decided = 0;
  let undecided = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const random = makeRandom(seed);
    const doc = randomDocument(random, target);
    const json = `{"name":"Doc","document":${serializeNode(doc.document, random)}}`;
    const walker = Object.create(FigmaParser.prototype);
    const expectedPage = walker._findEnclosingPage(JSON.parse(json).document, target);
    const tokenizer = createFigmaDocumentTokenizer(undefined, { locateNodeId: target });
    const bytes = Buffer.from(json);
    let located = null;
    for (let index = 0; index < bytes.length && !located;) {
      const size = 1 + Math.floor(random() * 23);
      tokenizer.write(bytes.subarray(index, Math.min(bytes.length, index + size)));
      index += size;
      located = tokenizer.located;
    }
    if (!located) {
      undecided += 1;
      continue;
    }
    decided += 1;
    assert.ok(expectedPage, `seed ${seed}: early locate found a page the full walk does not`);
    assert.equal(located.pageId, expectedPage.id, `seed ${seed}`);
    // The name may not have arrived yet when the page is decided (the link
    // check then takes it from the page list); when present it is right.
    if (located.pageName !== null) assert.equal(located.pageName, expectedPage.name, `seed ${seed}`);
  }
  assert.ok(decided > 50, `early locate should decide often (decided ${decided})`);
  assert.ok(undecided > 50, `some documents should leave the decision to the summary (undecided ${undecided})`);
});

test('early locate stays off when an ancestor is not fully known, or inside an earlier match', () => {
  const locate = (json, target) => {
    const tokenizer = createFigmaDocumentTokenizer(undefined, { locateNodeId: target });
    tokenizer.write(Buffer.from(json));
    return tokenizer.located;
  };
  // The page's type arrives after its children: undecidable early.
  assert.equal(locate('{"document":{"id":"0:0","type":"DOCUMENT","children":[{"id":"1:1","children":[{"id":"5:2","type":"FRAME"}],"type":"CANVAS"}]}}', '5:2'), null);
  // Inside an earlier match with no page: the walk never looks inside it.
  assert.equal(locate('{"document":{"id":"0:0","type":"DOCUMENT","children":[{"id":"5:2","type":"FRAME","children":[{"id":"1:1","type":"CANVAS","children":[{"id":"5:2","type":"FRAME"}]}]}]}}', '5:2'), null);
  // A first match without a type ends undecided: the walk takes its page
  // (1:1), so a later match on another page must not be reported early.
  const twoMatches = '{"document":{"id":"0:0","type":"DOCUMENT","children":[' +
    '{"id":"1:1","type":"CANVAS","name":"A","children":[{"id":"5:2","name":"untyped"}]},' +
    '{"id":"1:2","type":"CANVAS","name":"B","children":[{"id":"5:2","type":"FRAME"}]}]}}';
  assert.equal(Object.create(FigmaParser.prototype)._findEnclosingPage(JSON.parse(twoMatches).document, '5:2').id, '1:1');
  assert.equal(locate(twoMatches, '5:2'), null);
  // The normal Figma order decides at once.
  assert.deepEqual(locate('{"document":{"id":"0:0","type":"DOCUMENT","children":[{"id":"1:1","type":"CANVAS","name":"P","children":[{"id":"5:2","type":"FRAME"', '5:2'),
    { pageId: '1:1', pageName: 'P' });
  // A node that is itself a page (decided at its type, before its name).
  assert.deepEqual(locate('{"document":{"id":"0:0","type":"DOCUMENT","children":[{"id":"1:1","type":"CANVAS","name":"P","children":[]}]}}', '1:1'),
    { pageId: '1:1', pageName: null });
});

test('a nested-node check counts its streamed request on the caller\'s tracker, even after stopping early (Neon B1)', async () => {
  // The repro: a check aborted by its caller while the streamed ?ids= fetch
  // ignores the abort.  The caller's settlement must wait for that fetch, so
  // an identical check cannot start beside it.
  let releaseStream;
  let streamStarted;
  const streamStartedPromise = new Promise(resolve => { streamStarted = resolve; });
  const { parser } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    if (endpoint === `/files/${K}?ids=5%3A2`) {
      streamStarted();
      return new Promise(resolve => { releaseStream = () => resolve(jsonResponse(NODE_DOCUMENT)); });
    }
    throw new Error(`unexpected ${endpoint}`);
  });
  const controller = new AbortController();
  const settlement = trackFigmaNetworkOperation(controller.signal);
  let settled = false;
  settlement.then(() => { settled = true; });
  const pending = parser.validateTrackedFileScope(K, { scopeMode: 'current-page', requestedNodeId: '5:2' }, { signal: controller.signal });
  await streamStartedPromise;
  controller.abort();
  const result = await pending;
  assert.equal(result.valid, false);
  finalizeFigmaNetworkOperationTracking(controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'the streamed fetch that ignored the abort is still counted');
  releaseStream();
  for (let attempt = 0; attempt < 20 && !settled; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true);
});

test('the early stop of a located node also keeps its request counted until it settles', async () => {
  let releaseTail;
  const head = '{"document":{"id":"0:0","type":"DOCUMENT","children":[{"id":"1:2","type":"CANVAS","name":"Page Two","children":[' +
    '{"id":"5:2","type":"FRAME","name":"Layer","children":[';
  // The tail never comes until released, and the body ignores destroy.
  async function* body() {
    yield Buffer.from(head);
    await new Promise(resolve => { releaseTail = resolve; });
    yield Buffer.from(']}]}]}}');
  }
  let fetchSettled = false;
  const { parser } = loadParserWithFetch(endpoint => {
    if (endpoint === `/files/${K}?depth=1`) return jsonResponse(PAGE_LIST);
    const response = streamResponse({ body: Readable.from(body()) });
    return new Promise(resolve => setImmediate(() => { fetchSettled = true; resolve(response); }));
  });
  const controller = new AbortController();
  const settlement = trackFigmaNetworkOperation(controller.signal);
  let settled = false;
  settlement.then(() => { settled = true; });
  const result = await parser.validateTrackedFileScope(K, { scopeMode: 'current-page', requestedNodeId: '5:2' }, { signal: controller.signal });
  assert.equal(result.valid, true);
  assert.equal(result.scope.lockedPageId, '1:2');
  finalizeFigmaNetworkOperationTracking(controller.signal);
  for (let attempt = 0; attempt < 20 && !settled; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetchSettled, true);
  assert.equal(settled, true, 'once the located read has settled, the check is free');
  if (releaseTail) releaseTail();
});
