'use strict';
// PR-3b-3: Current Page reads only its page (?ids=), components referenced
// from it are looked up with /nodes (plan §5.3), and a package scan can reuse
// a completed read of the same version (D3).  Reads stream through the real
// reader process, against a fake Figma that answers ?ids= and /nodes the way
// Phase 0b recorded.

const test = require('node:test');
const assert = require('./bounded-assert');
const Module = require('node:module');
const { Readable } = require('node:stream');

const { createFigmaDocumentReader } = require('../parsers/figma-stream-worker');

// ---------- a fake Figma ----------

const node = (id, type, name, extra = {}) => ({ id, type, name, ...extra });
const image = ref => ({ fills: [{ type: 'IMAGE', imageRef: ref }] });

// Page One holds a nested frame and instances of components on Page Two.
const FIXTURE = {
  name: 'Fixture', version: '7',
  components: { '9:1': { remote: false }, '5:5': { remote: true } },
  document: node('0:0', 'DOCUMENT', 'Doc', { children: [
    node('1:1', 'CANVAS', 'Page One', { children: [
      node('2:1', 'FRAME', 'Frame', { children: [
        node('3:1', 'RECTANGLE', 'Nested', image('ref-nested')),
      ] }),
      node('2:5', 'INSTANCE', 'Card', { componentId: '9:1' }),
      node('2:6', 'INSTANCE', 'Remote Card', { componentId: '5:5' }),
      node('2:7', 'INSTANCE', 'Gone', { componentId: '9:8' }),
    ] }),
    node('1:2', 'CANVAS', 'Page Two', { children: [
      node('9:1', 'COMPONENT', 'Card', { children: [
        node('9:2', 'RECTANGLE', 'Card Photo', image('ref-card')),
        node('9:3', 'INSTANCE', 'Badge', { componentId: '9:4' }),
      ] }),
      node('9:4', 'COMPONENT', 'Badge', image('ref-badge')),
      node('8:1', 'RECTANGLE', 'Other Page Photo', image('ref-other')),
    ] }),
  ] }),
};

function findPath(root, id, path = []) {
  if (!root) return null;
  if (root.id === id) return [...path, root];
  for (const child of root.children || []) {
    const found = findPath(child, id, [...path, root]);
    if (found) return found;
  }
  return null;
}

// GET /files/{key}?ids=<id>: the path from the root to the node, with the
// node's whole subtree.  An unknown id leaves an empty document.
function prunedDocument(doc, id) {
  const path = findPath(doc.document, id);
  if (!path) return { ...doc, document: { ...doc.document, children: [] } };
  let subtree = path[path.length - 1];
  for (let i = path.length - 2; i >= 0; i--) subtree = { ...path[i], children: [subtree] };
  return { ...doc, document: subtree };
}

// GET /files/{key}/nodes?ids=a,b: id -> { document, components } | null.
function nodesEnvelope(doc, ids, { omit = [] } = {}) {
  const nodes = {};
  for (const id of ids) {
    if (omit.includes(id)) continue;
    const path = findPath(doc.document, id);
    nodes[id] = path ? { document: path[path.length - 1], components: doc.components || {} } : null;
  }
  return { name: doc.name, version: doc.version, nodes };
}

function jsonResponse(payload, status = 200, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => lower[String(name).toLowerCase()] ?? null },
    body: Readable.from([Buffer.from(JSON.stringify(payload))]),
  };
}

function loadParserWithFetch(responder) {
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
        return responder(endpoint, url);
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
  loaded.configureFigmaStreamReaderLauncher(null);
  const parser = new class extends loaded.FigmaParser {
    async getStoredToken() { return 'token'; }
  }();
  return { parser, requests };
}

async function quietly(fn) {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
}

const enc = id => encodeURIComponent(id);

// A Figma that answers every request from a document.
function figmaFor(doc, overrides = {}) {
  return (endpoint, url) => {
    if (overrides[endpoint]) return overrides[endpoint](endpoint, url);
    if (endpoint === '/files/K/meta') return jsonResponse({ file: { name: 'F', version: doc.version, last_touched_at: '2026-12-01T10:00:00Z' } });
    if (endpoint === '/files/K') return jsonResponse(doc);
    if (url.pathname.endsWith('/files/K') && url.searchParams.has('ids')) return jsonResponse(prunedDocument(doc, url.searchParams.get('ids')));
    if (url.pathname.endsWith('/files/K/nodes')) {
      const ids = url.searchParams.get('ids').split(',');
      if (overrides.nodes) return overrides.nodes(ids);
      return jsonResponse(nodesEnvelope(doc, ids));
    }
    if (endpoint === '/files/K/images') {
      return jsonResponse({ meta: { images: Object.fromEntries(['ref-nested', 'ref-card', 'ref-badge', 'ref-other', 'ref-a', 'ref-b']
        .map(ref => [ref, `https://cdn.figma.test/${ref}.png`])) } });
    }
    return jsonResponse({}, 404);
  };
}

const refsOf = result => result.assets.map(asset => asset.imageRef).sort();

// ---------- item 7: Current Page reads by page ----------

test('a page link reads only that page, then looks up the components it uses', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE));
  const discoveries = [];
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }, null, {
    onImageRefs: (count, version) => discoveries.push([count, version, requests.length]),
  }));
  assert.deepEqual(discoveries, [[3, '7', 3]]);
  assert.equal(result.scope.lockStatus, 'locked');
  assert.equal(result.scope.lockedPageId, '1:1');
  assert.equal(result.scope.assetFetchStatus, 'success');
  assert.deepEqual(refsOf(result), ['ref-badge', 'ref-card', 'ref-nested'], 'the page and its components, never Page Two\'s own photo');
  assert.equal(requests.includes('/files/K'), false, 'the whole document is never read');
  assert.deepEqual(requests, [
    `/files/K?ids=${enc('1:1')}`,
    // Remote 5:5 is skipped; absent 9:8 is asked once.
    `/files/K/nodes?version=7&ids=${enc('9:1')},${enc('9:8')}`,
    // 9:4 is referenced from 9:1 and is not in that answer: a second round.
    `/files/K/nodes?version=7&ids=${enc('9:4')}`,
    '/files/K/images',
  ]);
  assert.equal(result.assets.every(asset => asset.figmaPageId === '1:1' && asset.figmaPageName === 'Page One'), true,
    'every asset keeps the locked page');
});

test('a node link to a nested frame finds the node\'s page, then reads the page', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedNodeId: '3:1' }));
  assert.equal(result.scope.lockStatus, 'locked');
  assert.equal(result.scope.lockedPageId, '1:1');
  assert.deepEqual(requests.slice(0, 2), [`/files/K?ids=${enc('3:1')}`, `/files/K?ids=${enc('1:1')}`]);
  assert.deepEqual(refsOf(result), ['ref-badge', 'ref-card', 'ref-nested']);
});

test('#517 a page found by node must still contain it when the page arrives', async () => {
  const moved = structuredClone(FIXTURE);
  moved.version = '8';
  moved.document.children[1].children.push(moved.document.children[0].children.shift());
  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE, {
    [`/files/K?ids=${enc('1:1')}`]: () => jsonResponse(prunedDocument(moved, '1:1')),
  }));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', {
    scopeMode: 'current-page', requestedNodeId: '3:1',
  }));
  assert.equal(result.scope.lockStatus, 'unresolved');
  assert.deepEqual(result.assets, []);
  assert.equal(requests.length, 2);
});

test('a node link to the page itself reads once', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedNodeId: '1:1' }));
  assert.equal(result.scope.lockedPageId, '1:1');
  assert.deepEqual(requests.filter(endpoint => endpoint.startsWith('/files/K?')), [`/files/K?ids=${enc('1:1')}`]);
});

test('a node moved to another page: the stored page no longer holds it, so its page is resolved again', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE));
  // State says the node was on Page Two; it is now on Page One.
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', {
    scopeMode: 'current-page', requestedNodeId: '3:1', knownPageId: '1:2',
  }));
  assert.equal(result.scope.lockStatus, 'locked');
  assert.equal(result.scope.lockedPageId, '1:1');
  assert.deepEqual(requests.slice(0, 3), [`/files/K?ids=${enc('1:2')}`, `/files/K?ids=${enc('3:1')}`, `/files/K?ids=${enc('1:1')}`]);
  assert.deepEqual(refsOf(result), ['ref-badge', 'ref-card', 'ref-nested']);

  // A stored page that still holds the node is read once.
  const stays = loadParserWithFetch(figmaFor(FIXTURE));
  await quietly(() => stays.parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedNodeId: '3:1', knownPageId: '1:1' }));
  assert.deepEqual(stays.requests.filter(endpoint => endpoint.startsWith('/files/K?')), [`/files/K?ids=${enc('1:1')}`]);
});

test('a node or page that is not found fails closed with today\'s reasons', async () => {
  for (const [scopeEntry, reason] of [
    [{ scopeMode: 'current-page', requestedNodeId: '7:7' }, 'figma-current-page-requested-node-not-found'],
    [{ scopeMode: 'current-page', requestedPageId: '1:9' }, 'figma-current-page-requested-page-not-found'],
    [{ scopeMode: 'current-page', requestedNodeId: '7:7', knownPageId: '1:1' }, 'figma-current-page-requested-node-not-found'],
  ]) {
    const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE));
    const result = await quietly(() => parser.extractAssetsFromFileKey('K', scopeEntry));
    assert.equal(result.scope.lockStatus, 'unresolved', JSON.stringify(scopeEntry));
    assert.equal(result.scope.statusReason, reason);
    assert.equal(result.assets.length, 0);
    assert.notEqual(result.scope.assetFetchStatus, 'success', 'never Ready');
    assert.equal(requests.includes('/files/K/images'), false);
  }
});

test('a page-scoped request Figma rejects (404, or 400 without keywords) falls back to one full read', async () => {
  for (const status of [404, 400]) {
    const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE, {
      [`/files/K?ids=${enc('1:1')}`]: () => jsonResponse({ err: 'nope' }, status),
    }));
    const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
    assert.deepEqual(requests, [`/files/K?ids=${enc('1:1')}`, '/files/K', '/files/K/images'], String(status));
    assert.equal(result.scope.lockedPageId, '1:1');
    assert.deepEqual(refsOf(result), ['ref-badge', 'ref-card', 'ref-nested']);
  }
  // A size refusal is not "rejected": it stays an honest failure.
  const refused = loadParserWithFetch(figmaFor(FIXTURE, {
    [`/files/K?ids=${enc('1:1')}`]: () => jsonResponse({ err: 'Request too large' }, 400),
  }));
  const result = await quietly(() => refused.parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
  assert.equal(result.scope.fileFetchStatus, 'failed');
  assert.equal(result.scope.fileFetchFailureReason, 'too-large');
  assert.equal(refused.requests.includes('/files/K'), false);
});

test('Entire File still reads the whole document once', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'entire-file' }));
  assert.deepEqual(requests, ['/files/K', '/files/K/images']);
  assert.deepEqual(refsOf(result), ['ref-badge', 'ref-card', 'ref-nested', 'ref-other']);
});

test('parity: a page read with lookups finds the same assets as today\'s full walk', async () => {
  for (const scopeEntry of [
    { scopeMode: 'current-page', requestedPageId: '1:1' },
    { scopeMode: 'current-page', requestedPageId: '1:2' },
    { scopeMode: 'current-page', requestedNodeId: '3:1' },
    { scopeMode: 'current-page', requestedNodeId: '9:2' },
  ]) {
    const paged = loadParserWithFetch(figmaFor(FIXTURE));
    const full = loadParserWithFetch(figmaFor(FIXTURE, {
      // Reject every page-scoped request, so the fallback reads the whole document.
      ...Object.fromEntries(['1:1', '1:2', '3:1', '9:2'].map(id => [`/files/K?ids=${enc(id)}`, () => jsonResponse({}, 404)])),
    }));
    const pagedResult = await quietly(() => paged.parser.extractAssetsFromFileKey('K', scopeEntry));
    const fullResult = await quietly(() => full.parser.extractAssetsFromFileKey('K', scopeEntry));
    assert.equal(full.requests.includes('/files/K'), true);
    assert.deepEqual(refsOf(pagedResult), refsOf(fullResult), JSON.stringify(scopeEntry));
    assert.equal(pagedResult.scope.lockedPageId, fullResult.scope.lockedPageId);
    assert.deepEqual(pagedResult.assets.map(asset => asset.figmaPageId), fullResult.assets.map(asset => asset.figmaPageId));
  }
});

// ---------- item 8: component lookups ----------

test('absent ids (null or no key) and remote ids are skipped; the file is complete', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE, {
    nodes: ids => jsonResponse(nodesEnvelope(FIXTURE, ids, { omit: ['9:8'] })),
  }));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
  assert.equal(result.scope.assetFetchStatus, 'success');
  assert.equal(requests.some(endpoint => endpoint.includes(enc('5:5'))), false, 'a remote id is never requested');
  assert.equal(requests.filter(endpoint => endpoint.includes('/nodes') && endpoint.includes(enc('9:8'))).length, 1, 'an absent id is asked once');
});

test('a lookup that fails for any other reason leaves the file INCOMPLETE, with no image map', async () => {
  for (const [status, reason] of [[429, 'rate-limited'], [500, 'server-error'], [403, 'access-denied']]) {
    const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE, {
      nodes: () => jsonResponse({}, status, status === 429 ? { 'retry-after': '30' } : {}),
    }));
    const discoveries = [];
    const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }, null, {
      onImageRefs: (count, version) => discoveries.push([count, version, requests.length]),
    }));
    assert.deepEqual(discoveries, []);
    assert.equal(result.scope.fileFetchStatus, 'success', String(status));
    assert.equal(result.scope.assetFetchStatus, 'failed');
    assert.equal(result.scope.assetFetchFailureReason, reason);
    assert.equal(result.assets.length, 0);
    assert.equal(requests.includes('/files/K/images'), false, 'no image map and no render fallback');
    assert.equal(requests.some(endpoint => endpoint.startsWith('/images/')), false);
    if (status === 429) assert.equal(result.scope.retryAfterMs, 30_000);
  }
});

test('#517 a rejected version is not evidence of a missing component', async () => {
  for (const status of [400, 404]) {
    const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE, {
      nodes: () => jsonResponse({ err: 'not found' }, status),
    }));
    const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
    assert.equal(result.scope.assetFetchStatus, 'failed');
    assert.deepEqual(result.assets, []);
    assert.deepEqual(requests, [`/files/K?ids=${enc('1:1')}`, `/files/K/nodes?version=7&ids=${enc('9:1')},${enc('9:8')}`]);
  }
});

for (const version of ['6', '8', undefined, 7, ' 7 ', ['7']]) {
  test(`#517 nested components must answer for the exact page revision, got ${JSON.stringify(version)}`, async () => {
    const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE, {
      nodes: ids => jsonResponse({ ...nodesEnvelope(FIXTURE, ids), ...(ids.includes('9:4') ? { version } : {}) }),
    }));
    const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
    assert.equal(result.scope.assetFetchStatus, 'failed');
    assert.deepEqual(result.assets, []);
    assert.equal(requests.includes('/files/K/images'), false);
  });
}

function manyComponents(count) {
  const instances = Array.from({ length: count }, (_, i) => node(`2:${100 + i}`, 'INSTANCE', `I${i}`, { componentId: `9:${100 + i}` }));
  const components = Array.from({ length: count }, (_, i) => node(`9:${100 + i}`, 'COMPONENT', `C${i}`, image(`ref-c${i}`)));
  return {
    name: 'Many', version: '3', components: {},
    document: node('0:0', 'DOCUMENT', 'Doc', { children: [
      node('1:1', 'CANVAS', 'Page One', { children: instances }),
      node('1:2', 'CANVAS', 'Components', { children: components }),
    ] }),
  };
}

test('more than 100 missing ids: one full read instead of lookups', async () => {
  const doc = manyComponents(101);
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, {
    '/files/K/images': () => jsonResponse({ meta: { images: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`ref-c${i}`, `https://cdn.figma.test/c${i}.png`])) } }),
  }));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
  assert.deepEqual(requests, [`/files/K?ids=${enc('1:1')}`, '/files/K', '/files/K/images']);
  assert.equal(result.assets.length, 101);
  assert.equal(result.scope.lockedPageId, '1:1');
});

test('#517 a full component fallback from a different revision is incomplete', async () => {
  const doc = manyComponents(101);
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, {
    '/files/K': () => jsonResponse({ ...doc, version: '4' }),
  }));
  const versions = [];
  const result = await quietly(() => parser.extractAssetsFromFileKey('K',
    { scopeMode: 'current-page', requestedPageId: '1:1' }, null, { onDocumentVersion: v => versions.push(v) }));
  assert.equal(result.scope.assetFetchStatus, 'failed');
  assert.equal(result.documentSummary, undefined);
  assert.deepEqual(versions, ['3', '4']);
  assert.deepEqual(requests, [`/files/K?ids=${enc('1:1')}`, '/files/K']);
});

test('when that full read is refused, lookups run in batches of at most 200 ids and 4,000 characters', async () => {
  const doc = manyComponents(250);
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, {
    '/files/K': () => jsonResponse({ err: 'Request too large' }, 400),
    '/files/K/images': () => jsonResponse({ meta: { images: Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`ref-c${i}`, `https://cdn.figma.test/c${i}.png`])) } }),
  }));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
  const nodeRequests = requests.filter(endpoint => endpoint.includes('/nodes'));
  assert.deepEqual(nodeRequests.map(endpoint => new URL(endpoint, 'https://x').searchParams.get('ids').split(',').length), [200, 50]);
  assert.ok(nodeRequests.every(endpoint => endpoint.split('ids=')[1].length <= 4000));
  assert.equal(result.scope.assetFetchStatus, 'success');
  assert.equal(result.assets.length, 250);

  // Long ids hit the character limit before the id limit.
  const longIds = Array.from({ length: 300 }, (_, i) => `${i + 10}:${'7'.repeat(20)}:${i}`);
  const longDoc = {
    name: 'Long', version: '1', components: {},
    document: node('0:0', 'DOCUMENT', 'Doc', { children: [node('1:1', 'CANVAS', 'P', {
      children: longIds.map((id, i) => node(`2:${i}`, 'INSTANCE', `I${i}`, { componentId: id })),
    })] }),
  };
  const long = loadParserWithFetch(figmaFor(longDoc, {
    '/files/K': () => jsonResponse({ err: 'Request too large' }, 400),
    nodes: ids => jsonResponse({ version: longDoc.version, nodes: Object.fromEntries(ids.map(id => [id, null])) }),
  }));
  await quietly(() => long.parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
  const longRequests = long.requests.filter(endpoint => endpoint.includes('/nodes'));
  assert.ok(longRequests.every(endpoint => new URL(endpoint, 'https://x').searchParams.get('version') === longDoc.version));
  assert.ok(longRequests.length >= 3, 'the character limit splits the ids');
  assert.ok(longRequests.every(endpoint => endpoint.split('ids=')[1].length <= 4000));
  assert.equal(longRequests.reduce((sum, endpoint) => sum + endpoint.split('ids=')[1].split(',').length, 0), 300);
});

test('the reader summarizes a /nodes envelope: found, absent, remote, image refs and missing references', () => {
  const reader = createFigmaDocumentReader({ scopeEntry: { envelope: 'nodes', lookupIds: ['9:1', '9:8', '9:9'] } });
  reader.write(Buffer.from(JSON.stringify({
    version: '7',
    nodes: {
      '9:1': { document: FIXTURE.document.children[1].children[0], components: { '5:5': { remote: true }, '9:4': { remote: false } } },
      '9:8': null,
    },
  })));
  const summary = reader.end();
  assert.equal(summary.version, '7');
  assert.deepEqual(summary.foundIds, ['9:1']);
  assert.deepEqual(summary.absentIds, ['9:8', '9:9']);
  assert.deepEqual(summary.remoteIds, ['5:5']);
  assert.deepEqual(summary.imageRefs, ['ref-card']);
  assert.deepEqual(summary.missingNodeIds, ['9:4']);
});

// ---------- item 10: D3, the parser side ----------

test('a kept summary is reused: no document read, only the image map (D3)', async () => {
  const first = loadParserWithFetch(figmaFor(FIXTURE));
  const read = await quietly(() => first.parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
  assert.ok(read.documentSummary, 'a completed read hands back its summary');

  const { parser, requests } = loadParserWithFetch(figmaFor(FIXTURE));
  const scopeEntries = [{ key: 'K', primaryKey: 'K', scopeMode: 'current-page', requestedPageId: '1:1' }];
  const seen = [];
  const discoveries = [];
  const result = await quietly(() => parser.autoTrackScan({
    fileKeys: ['K'],
    scopeEntries,
    onKeptImageRefs: (request, count, version) => discoveries.push([request.fileKey, count, version, requests.length]),
    decideFileRead: info => {
      seen.push(info.changeToken);
      return { reason: 'reused', reuseSummary: read.documentSummary };
    },
  }));
  assert.deepEqual(requests, ['/files/K/meta', '/files/K/images'], 'the live version check, then the image map');
  assert.equal(seen.length, 1);
  assert.deepEqual(discoveries, [['K', 3, '7', 1]]);
  assert.equal(result.scopeEntries[0].readDecision, 'reused');
  assert.equal(result.scopeEntries[0].fileFetchStatus, 'success');
  assert.equal(result.scopeEntries[0].assetFetchStatus, 'success');
  assert.deepEqual(result.assets.map(asset => asset.imageRef).sort(), ['ref-badge', 'ref-card', 'ref-nested']);
  assert.equal(JSON.stringify(result).includes('documentSummary'), false, 'the summary never reaches a scan result');

  // A failed image map on reuse leaves the file INCOMPLETE.
  const failing = loadParserWithFetch(figmaFor(FIXTURE, { '/files/K/images': () => jsonResponse({}, 503) }));
  const failed = await quietly(() => failing.parser.autoTrackScan({
    fileKeys: ['K'], scopeEntries, decideFileRead: () => ({ reuseSummary: read.documentSummary }),
  }));
  assert.equal(failed.scopeEntries[0].assetFetchStatus, 'failed');
  assert.equal(failed.assets.length, 0);
});

test('a read whose lookups failed is not handed back for reuse', async () => {
  const { parser } = loadParserWithFetch(figmaFor(FIXTURE, { nodes: () => jsonResponse({}, 500) }));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', { scopeMode: 'current-page', requestedPageId: '1:1' }));
  assert.equal(result.documentSummary, undefined);
});
