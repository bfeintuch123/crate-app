'use strict';
// PR-6 "Split what Figma refuses": a file or page Figma will not send whole
// is read in parts (pages, then frames), halving refused batches and
// recursing into a refused frame, merged in document order.  The work left
// is a cursor that resumes; the change token is checked again at the end.
// Reads stream through the real reader process, against a fake Figma that
// refuses any answer over a size threshold (a 400 "too large").

const test = require('node:test');
const assert = require('./bounded-assert');
const Module = require('node:module');
const { Readable } = require('node:stream');

// ---------- a fake Figma ----------

const node = (id, type, name, extra = {}) => ({ id, type, name, ...extra });
const image = ref => ({ fills: [{ type: 'IMAGE', imageRef: ref }] });
const pad = bytes => ({ padding: 'x'.repeat(bytes) });
const frame = (id, name, children, extra = {}) => node(id, 'FRAME', name, { fills: [], children, ...extra });
const rect = (id, name, ref, bytes = 0) => node(id, 'RECTANGLE', name, { ...image(ref), ...pad(bytes) });

// Over LIMIT bytes, Figma answers 400 "Request too large".
const LIMIT = 8000;

// Page One is small.  Page Two is giant: four ordinary frames (any two fit,
// four do not) and a giant frame whose two halves only fit one at a time.
// Page Three holds a component that Page Two uses.
function bigFixture() {
  return {
    name: 'Big', version: '7',
    components: { '9:1': { remote: false } },
    document: node('0:0', 'DOCUMENT', 'Doc', { children: [
      node('1:1', 'CANVAS', 'Page One', { children: [
        frame('2:1', 'Hero', [rect('2:2', 'Hero Photo', 'ref-a1')]),
        frame('2:3', 'Footer', [rect('2:4', 'Footer Photo', 'ref-a2')]),
      ] }),
      node('1:2', 'CANVAS', 'Page Two', { children: [
        frame('3:1', 'One', [rect('3:11', 'One Photo', 'ref-b1', 2400)]),
        frame('3:2', 'Two', [rect('3:21', 'Two Photo', 'ref-b2', 2400)]),
        frame('3:3', 'Three', [rect('3:31', 'Three Photo', 'ref-b3', 2400), node('3:32', 'INSTANCE', 'Card', { componentId: '9:1' })]),
        frame('3:4', 'Four', [rect('3:41', 'Shared Photo', 'ref-a1', 2400)]),
        frame('3:9', 'Giant', [
          frame('5:1', 'Left', [rect('5:11', 'Left Photo', 'ref-g1', 4500)]),
          frame('5:2', 'Right', [rect('5:21', 'Right Photo', 'ref-g2', 4500)]),
        ], { ...image('ref-giant-own'), exportSettings: [{ format: 'PNG' }] }),
      ] }),
      node('1:3', 'CANVAS', 'Page Three', { children: [
        node('9:1', 'COMPONENT', 'Card', { fills: [], children: [rect('9:2', 'Card Photo', 'ref-card')] }),
        rect('8:1', 'Other Photo', 'ref-c1'),
      ] }),
    ] }),
  };
}

function findPath(root, id, path = []) {
  if (!root) return null;
  if (root.id === id) return [...path, root];
  for (const child of root.children || []) {
    const found = findPath(child, id, [...path, root]);
    if (found) return found;
  }
  return null;
}

const shallow = n => {
  const copy = { ...n };
  if (Array.isArray(n.children)) copy.children = n.children.map(child => { const c = { ...child }; delete c.children; return c; });
  return copy;
};

function jsonResponse(payload, status = 200, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => lower[String(name).toLowerCase()] ?? null },
    body: Readable.from([Buffer.from(JSON.stringify(payload))]),
  };
}

const tooLarge = () => jsonResponse({ status: 400, err: 'Request too large' }, 400);

// Answers every request from the document.  `state.version` is what /meta
// says; `state.limit` is the size Figma refuses above.
function figmaFor(doc, state = {}, overrides = {}) {
  const limit = () => (Number.isSafeInteger(state.limit) ? state.limit : LIMIT);
  const sized = payload => (JSON.stringify(payload).length > limit() ? tooLarge() : jsonResponse(payload));
  return (endpoint, url) => {
    for (const [prefix, answer] of Object.entries(overrides)) {
      if (endpoint === prefix || endpoint.startsWith(prefix)) {
        const answered = answer(endpoint, url);
        if (answered) return answered;
      }
    }
    if (endpoint === '/files/K/meta') {
      return jsonResponse({ file: { name: doc.name, version: state.version || doc.version, last_touched_at: '2026-12-01T10:00:00Z' } });
    }
    if (url.pathname.endsWith('/files/K/images')) {
      const refs = [];
      const walk = n => { for (const f of n.fills || []) if (f.imageRef) refs.push(f.imageRef); (n.children || []).forEach(walk); };
      walk(doc.document);
      return jsonResponse({ meta: { images: Object.fromEntries(refs.map(ref => [ref, `https://cdn.figma.test/${ref}.png`])) } });
    }
    if (url.pathname.endsWith('/images/K')) {
      const ids = url.searchParams.get('ids').split(',');
      return jsonResponse({ images: Object.fromEntries(ids.map(id => [id, `https://cdn.figma.test/render-${id}.png`])) });
    }
    if (url.pathname.endsWith('/files/K/nodes')) {
      const ids = url.searchParams.get('ids').split(',');
      const depthOne = url.searchParams.get('depth') === '1';
      const nodes = {};
      for (const id of ids) {
        const path = findPath(doc.document, id);
        nodes[id] = path ? { document: depthOne ? shallow(path[path.length - 1]) : path[path.length - 1], components: doc.components || {} } : null;
      }
      return sized({ name: doc.name, version: doc.version, nodes });
    }
    if (url.pathname.endsWith('/files/K')) {
      if (url.searchParams.get('depth') === '1') {
        return jsonResponse({ ...doc, document: shallow(doc.document) });
      }
      if (url.searchParams.has('ids')) {
        const ids = url.searchParams.get('ids').split(',');
        // A page id: that page (other canvases come back empty).  Any other
        // id: the path from the root to the node, with its subtree.
        if (ids.every(id => (findPath(doc.document, id) || []).slice(-1)[0]?.type === 'CANVAS')) {
          return sized({ ...doc, document: { ...doc.document, children: doc.document.children.map(page => (
            ids.includes(page.id) ? page : { ...page, children: [] })) } });
        }
        const path = findPath(doc.document, ids[0]);
        if (!path) return jsonResponse({ ...doc, document: { ...doc.document, children: [] } });
        let subtree = path[path.length - 1];
        for (let i = path.length - 2; i >= 0; i--) subtree = { ...path[i], children: [subtree] };
        return sized({ ...doc, document: subtree });
      }
      return sized(doc);
    }
    return jsonResponse({}, 404);
  };
}

function loadParserWithFetch(responder, parserOptions = {}) {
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
        requests.push({ endpoint, length: String(rawUrl).length });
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
  }(parserOptions);
  return { parser, requests, loaded };
}

async function quietly(fn) {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
}

const TOKEN = { source: 'meta', version: '7', touchedAt: '2026-12-01T10:00:00Z' };
const ENTIRE = { scopeMode: 'entire-file' };
const PAGE_TWO = { scopeMode: 'current-page', requestedPageId: '1:2' };
const enc = id => encodeURIComponent(id);
const refsInOrder = result => result.assets.map(asset => asset.imageRef);
const endpoints = requests => requests.map(request => request.endpoint);

function extract(parser, scopeEntry, { split = {}, changeToken = TOKEN } = {}) {
  return quietly(() => parser.extractAssetsFromFileKey('K', scopeEntry, null, { splitInput: split, changeToken }));
}

// The whole-document walk of the same fixture, with no size limit.
async function wholeWalk(doc, scopeEntry) {
  const { parser } = loadParserWithFetch(figmaFor(doc, { limit: Number.MAX_SAFE_INTEGER }));
  return extract(parser, scopeEntry, { split: null });
}

// ---------- Entire File ----------

test('a 400 "too large" on the whole file splits it, page by page and frame by frame, and completes with the same assets in order', async () => {
  const doc = bigFixture();
  const { parser, requests } = loadParserWithFetch(figmaFor(doc));
  const result = await extract(parser, ENTIRE);
  assert.equal(result.scope.fileFetchStatus, 'success');
  assert.equal(result.scope.assetFetchStatus, 'success');
  const whole = await wholeWalk(doc, ENTIRE);
  assert.deepEqual(refsInOrder(result), refsInOrder(whole), 'the same refs, in document order');
  assert.deepEqual(result.assets.map(asset => asset.name), whole.assets.map(asset => asset.name), 'and the same names');
  assert.deepEqual(endpoints(requests), [
    '/files/K',
    '/files/K?depth=1',
    `/files/K?ids=${enc('1:1')},${enc('1:2')},${enc('1:3')}`,
    `/files/K?ids=${enc('1:1')},${enc('1:2')}`,
    `/files/K?ids=${enc('1:1')}`,
    `/files/K?ids=${enc('1:2')}`,
    `/files/K/nodes?ids=${enc('1:2')}&depth=1`,
    `/files/K/nodes?ids=${['3:1', '3:2', '3:3', '3:4', '3:9'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${['3:1', '3:2', '3:3'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${['3:1', '3:2'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${enc('3:3')}`,
    `/files/K/nodes?ids=${['3:4', '3:9'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${enc('3:4')}`,
    `/files/K/nodes?ids=${enc('3:9')}`,
    `/files/K/nodes?ids=${enc('3:9')}&depth=1`,
    `/files/K/nodes?ids=${['5:1', '5:2'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${enc('5:1')}`,
    `/files/K/nodes?ids=${enc('5:2')}`,
    `/files/K?ids=${enc('1:3')}`,
    '/files/K/meta',
    '/files/K/images',
  ]);
  const state = result.splitState;
  assert.equal(state.cursor, null, 'a finished pass leaves no cursor');
  assert.equal(state.splitMode, null, 'one HTTP refusal does not set the hint');
  assert.equal(state.splitRefusals, 1);
});

test('the giant frame\'s OWN fill, export setting and component reference count, from its depth=1 listing', async () => {
  const doc = bigFixture();
  const { parser } = loadParserWithFetch(figmaFor(doc));
  const result = await extract(parser, ENTIRE);
  assert.ok(refsInOrder(result).includes('ref-giant-own'), 'the container\'s own image fill');
  const pageRead = await extract(loadParserWithFetch(figmaFor(doc)).parser, PAGE_TWO);
  assert.ok(refsInOrder(pageRead).includes('ref-giant-own'));
  // Its own render candidacy is part of the render fallback (no image refs).
  const noRefs = bigFixture();
  const strip = n => { n.fills = (n.fills || []).filter(f => f.type !== 'IMAGE'); (n.children || []).forEach(strip); };
  strip(noRefs.document);
  const renders = await extract(loadParserWithFetch(figmaFor(noRefs)).parser, ENTIRE);
  assert.deepEqual(renders.assets.map(asset => asset.nodeId), ['3:9'], 'only the giant frame exports');
});

test('a container whose own fields Figma leaves out at depth=1 is INCOMPLETE, never read as complete', async () => {
  const doc = bigFixture();
  const { parser } = loadParserWithFetch(figmaFor(doc, {}, {
    [`/files/K/nodes?ids=${enc('3:9')}&depth=1`]: () => {
      const giant = shallow(findPath(doc.document, '3:9').slice(-1)[0]);
      delete giant.fills;
      return jsonResponse({ nodes: { '3:9': { document: giant, components: {} } } });
    },
  }));
  const result = await extract(parser, ENTIRE);
  assert.equal(result.scope.fileFetchStatus, 'failed');
  assert.equal(result.scope.fileFetchFailureReason, 'incomplete');
  assert.equal(result.assets.length, 0);
  assert.ok(result.splitState.cursor, 'the pass keeps its place');
});

test('a frame Figma refuses even alone, four levels down, leaves the file INCOMPLETE (too large)', async () => {
  let deep = rect('7:9', 'Deep Photo', 'ref-deep', 9000);
  for (let level = 8; level >= 1; level--) deep = frame(`7:${level}`, `Level ${level}`, [deep]);
  const doc = { name: 'Deep', version: '7', document: node('0:0', 'DOCUMENT', 'Doc', { children: [node('1:1', 'CANVAS', 'Page', { children: [deep] })] }) };
  const { parser, requests } = loadParserWithFetch(figmaFor(doc));
  const result = await extract(parser, ENTIRE);
  assert.equal(result.scope.fileFetchStatus, 'failed');
  assert.equal(result.scope.fileFetchFailureReason, 'too-large');
  assert.match(result.scope.warning, /too large/);
  // Page, then frames 7:1..7:4 listed (depths 0..4), then 7:5 refused at depth 4.
  assert.deepEqual(endpoints(requests).filter(endpoint => endpoint.endsWith('&depth=1')),
    ['1:1', '7:1', '7:2', '7:3', '7:4'].map(id => `/files/K/nodes?ids=${enc(id)}&depth=1`));
});

// ---------- Current Page ----------

test('a giant page (Current Page) is read frame by frame; its components are looked up; same assets as a whole page read', async () => {
  const doc = bigFixture();
  const { parser, requests } = loadParserWithFetch(figmaFor(doc));
  const result = await extract(parser, PAGE_TWO);
  assert.equal(result.scope.lockStatus, 'locked');
  assert.equal(result.scope.lockedPageId, '1:2');
  assert.equal(result.scope.lockedPageName, 'Page Two');
  assert.equal(result.scope.assetFetchStatus, 'success');
  const whole = await wholeWalk(doc, PAGE_TWO);
  assert.deepEqual(refsInOrder(result).sort(), refsInOrder(whole).sort(), 'the page and its component');
  assert.ok(refsInOrder(result).includes('ref-card'), 'the component on Page Three, looked up');
  assert.equal(refsInOrder(result).includes('ref-c1'), false, 'never Page Three\'s own photo');
  assert.equal(result.assets.every(asset => asset.figmaPageId === '1:2'), true);
  assert.equal(endpoints(requests)[0], `/files/K?ids=${enc('1:2')}`);
  assert.ok(endpoints(requests).includes(`/files/K/nodes?ids=${enc('9:1')}`), 'one lookup for the component');
  assert.equal(endpoints(requests).includes('/files/K'), false, 'never the whole document');
});

test('a node link confirms its node inside the parts of a giant stored page', async () => {
  const doc = bigFixture();
  const entry = { scopeMode: 'current-page', requestedNodeId: '5:11', knownPageId: '1:2' };
  const { parser, requests } = loadParserWithFetch(figmaFor(doc));
  const result = await extract(parser, entry);
  assert.equal(result.scope.lockStatus, 'locked');
  assert.equal(result.scope.lockedPageId, '1:2');
  assert.equal(endpoints(requests).includes(`/files/K?ids=${enc('5:11')}`), false, 'no node read: the parts held it');
});

// ---------- batching ----------

test('parts are batched at 200 ids and 4,000 characters for the whole URL', async () => {
  // Long instance ids, so the 4,000-character URL limit binds before the 200-id cap.
  const frames = Array.from({ length: 450 }, (_, i) => frame(`I${1000 + i}:${100000 + i};${2000 + i}:${200000 + i};${3000 + i}:${300000 + i}`,
    `F${i}`, [rect(`${5000 + i}:1`, `P${i}`, `ref-${i}`)]));
  const doc = { name: 'Wide', version: '7', document: node('0:0', 'DOCUMENT', 'Doc', { children: [node('1:1', 'CANVAS', 'Page', { children: frames })] }) };
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, { limit: 1_000_000 }, { '/files/K?ids=': () => tooLarge() }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedPageId: '1:1' });
  assert.equal(result.scope.assetFetchStatus, 'success');
  assert.equal(result.assets.length, 450);
  const batches = requests.filter(request => /\/nodes\?ids=/.test(request.endpoint) && !request.endpoint.endsWith('&depth=1'));
  assert.ok(batches.length >= 3);
  for (const batch of batches) {
    assert.ok(batch.length <= 4000, `URL of ${batch.length} characters`);
    assert.ok(new URL(`https://x${batch.endpoint}`).searchParams.get('ids').split(',').length <= 200);
  }
  const ids = batches.flatMap(batch => new URL(`https://x${batch.endpoint}`).searchParams.get('ids').split(','));
  assert.deepEqual(ids, frames.map(f => f.id), 'every frame once, in order');
  assert.ok(batches.some(batch => batch.length > 3900), 'the character limit is what bounds these batches');
});

// ---------- the split hint ----------

test('a byte fuse sets the split hint; with it the next version goes straight to the parts; a day later one whole read is tried again', async () => {
  const doc = bigFixture();
  // The fuse: the whole file streams past a lowered decoded limit.
  const fused = loadParserWithFetch(figmaFor(doc, { limit: Number.MAX_SAFE_INTEGER }), { streamLimits: { maxDecodedBytes: 9000 } });
  const first = await extract(fused.parser, ENTIRE);
  assert.equal(endpoints(fused.requests)[0], '/files/K');
  assert.equal(first.scope.fileFetchStatus, 'success', 'the parts fit under the fuse');
  assert.equal(first.splitState.splitMode, 'split', 'the fuse sets the hint at once');
  const setAt = first.splitState.splitModeSetAt;
  assert.ok(Number.isSafeInteger(setAt));

  // Another version: the hint is kept, so no whole read is spent.
  const next = loadParserWithFetch(figmaFor({ ...doc, version: '8' }));
  const second = await extract(next.parser, ENTIRE, {
    split: { hint: 'split', hintSetAt: setAt, refusals: 0 },
    changeToken: { ...TOKEN, version: '8' },
  });
  assert.equal(second.scope.fileFetchStatus, 'success');
  assert.equal(endpoints(next.requests).includes('/files/K'), false, 'straight to the parts');
  assert.equal(second.splitState.splitMode, 'split');

  // A day later: one whole read again.  Figma now sends it: the hint clears.
  const later = loadParserWithFetch(figmaFor(doc, { limit: Number.MAX_SAFE_INTEGER }));
  const third = await extract(later.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() - 25 * 60 * 60 * 1000, refusals: 0 } });
  assert.equal(endpoints(later.requests)[0], '/files/K');
  assert.equal(third.splitState.splitMode, null);
  assert.equal(third.splitState.splitRefusals, 0);
});

test('only a repeated HTTP refusal sets the hint; a refused re-probe renews it', async () => {
  const doc = bigFixture();
  const once = await extract(loadParserWithFetch(figmaFor(doc)).parser, ENTIRE, { split: { refusals: 0 } });
  assert.equal(once.splitState.splitMode, null);
  assert.equal(once.splitState.splitRefusals, 1);
  const twice = await extract(loadParserWithFetch(figmaFor(doc)).parser, ENTIRE, { split: { refusals: 1 } });
  assert.equal(twice.splitState.splitMode, 'split');
  const reprobe = loadParserWithFetch(figmaFor(doc));
  const renewed = await extract(reprobe.parser, ENTIRE, { split: { hint: 'split', hintSetAt: 1, refusals: 2 } });
  assert.equal(endpoints(reprobe.requests)[0], '/files/K', 'the re-probe');
  assert.equal(renewed.splitState.splitMode, 'split');
  assert.ok(renewed.splitState.splitModeSetAt > 1, 'renewed');
  // A 404, 403 or 429 is not a size answer: no split.
  const missing = loadParserWithFetch(figmaFor(doc, {}, { '/files/K': (endpoint) => (endpoint === '/files/K' ? jsonResponse({}, 404) : null) }));
  const notFound = await extract(missing.parser, ENTIRE);
  assert.equal(notFound.scope.fileFetchFailureReason, 'file-not-found');
  assert.deepEqual(endpoints(missing.requests), ['/files/K']);
});

// ---------- version, restarts, resume, cap ----------

test('the change token is read again at the end; a change restarts the pass at most twice, then the file is INCOMPLETE', async () => {
  const doc = bigFixture();
  let cursor = null;
  let restarts = [];
  for (let pass = 0; pass < 3; pass++) {
    const state = { version: String(8 + pass) };
    const { parser } = loadParserWithFetch(figmaFor(doc, state));
    const changeToken = { ...TOKEN, version: String(7 + pass) };
    const result = await extract(parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now(), cursor }, changeToken });
    assert.equal(result.scope.fileFetchStatus, 'failed');
    cursor = result.splitState.cursor;
    restarts.push([result.scope.fileFetchFailureReason, cursor && cursor.restarts]);
    if (pass === 2) assert.equal(result.scope.warning, 'File changed during scan — Crate will retry when edits pause.');
  }
  assert.deepEqual(restarts, [['split-restart', 1], ['split-restart', 2], ['file-changed', null]]);
  // The fresh cursor after a restart carries the new version, so a scan at
  // that version resumes it.
  const { parser } = loadParserWithFetch(figmaFor(doc, { version: '9' }));
  const result = await extract(parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() }, changeToken: { ...TOKEN, version: '9' } });
  assert.equal(result.scope.fileFetchStatus, 'success', 'an unchanged file completes');
});

test('a failed version check keeps the parts read; the next pass only checks again', async () => {
  const doc = bigFixture();
  const failing = loadParserWithFetch(figmaFor(doc, {}, { '/files/K/meta': () => jsonResponse({}, 500) }));
  const first = await extract(failing.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() } });
  assert.equal(first.scope.fileFetchStatus, 'failed');
  assert.equal(first.splitState.cursor.needsRecheck, true);
  assert.equal(first.splitState.cursor.queue.length, 0);
  const again = loadParserWithFetch(figmaFor(doc));
  const second = await extract(again.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now(), cursor: first.splitState.cursor } });
  assert.equal(second.scope.fileFetchStatus, 'success');
  assert.deepEqual(endpoints(again.requests), ['/files/K/meta', '/files/K/images']);
});

test('the request cap stops a pass with its place kept; a stored cursor resumes after a restart with only the rest', async () => {
  const doc = bigFixture();
  const { loaded } = loadParserWithFetch(figmaFor(doc));
  const capped = loadParserWithFetch(figmaFor(doc));
  const first = await extract(capped.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now(), shardCap: 6 } });
  assert.equal(first.scope.fileFetchStatus, 'failed');
  assert.equal(first.scope.fileFetchFailureReason, 'split-incomplete');
  assert.match(first.scope.warning, /in parts/);
  assert.equal(capped.requests.length, 6, 'six requests, no more');
  // What is stored: ids only.  A new process reads it back.
  const stored = JSON.parse(JSON.stringify(loaded.figmaSplitCursorForStorage(first.splitState.cursor)));
  assert.equal(JSON.stringify(stored).includes('Photo'), false, 'no layer names on disk');
  assert.equal('refNames' in stored.acc, false);
  const resumed = loadParserWithFetch(figmaFor(doc));
  const second = await extract(resumed.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now(), cursor: stored, shardCap: 40 } });
  assert.equal(second.scope.fileFetchStatus, 'success');
  const all = endpoints(capped.requests).concat(endpoints(resumed.requests));
  assert.equal(new Set(all.filter(endpoint => endpoint.includes('nodes') || endpoint.includes('ids='))).size,
    all.filter(endpoint => endpoint.includes('nodes') || endpoint.includes('ids=')).length, 'no part is read twice');
  const whole = await wholeWalk(doc, ENTIRE);
  assert.deepEqual(refsInOrder(second), refsInOrder(whole), 'the same assets, in order');
  // Names of parts read before the restart fall back to ids (declared):
  // ref-a2 was only in a part read before it.
  assert.match(second.assets.find(asset => asset.imageRef === 'ref-a2').name, /__ref-a2$/);
  assert.match(first.splitState.cursor.acc.refNames['ref-a2'], /Footer Photo/, 'the name was known in memory');
});

test('a low seat spends at most four requests per pass', async () => {
  const doc = bigFixture();
  const { parser, requests, loaded } = loadParserWithFetch(figmaFor(doc));
  assert.equal(loaded.FIGMA_SPLIT_LOW_SEAT_SHARD_CAP, 4);
  const result = await extract(parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now(), shardCap: loaded.FIGMA_SPLIT_LOW_SEAT_SHARD_CAP } });
  assert.equal(result.scope.fileFetchFailureReason, 'split-incomplete');
  assert.equal(requests.length, 4);
});

test('a part that disappears mid-pass restarts it; a 429 stops it with its place kept', async () => {
  const doc = bigFixture();
  const gone = loadParserWithFetch(figmaFor(doc, {}, {
    [`/files/K?ids=${enc('1:3')}`]: () => jsonResponse({ ...doc, document: { ...doc.document, children: [] } }),
  }));
  const changed = await extract(gone.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() } });
  assert.equal(changed.scope.fileFetchFailureReason, 'split-restart');
  assert.equal(changed.splitState.cursor.restarts, 1);
  const limited = loadParserWithFetch(figmaFor(doc, {}, {
    [`/files/K/nodes?ids=${enc('1:2')}&depth=1`]: () => jsonResponse({}, 429, { 'Retry-After': '30' }),
  }));
  const paused = await extract(limited.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() } });
  assert.equal(paused.scope.fileFetchFailureReason, 'rate-limited');
  assert.equal(paused.splitState.cursor.queue[0].t, 'list', 'the refused page is next');
});

test('an aborted read never splits', async () => {
  const doc = bigFixture();
  const controller = new AbortController();
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, {}, {
    '/files/K': (endpoint) => { if (endpoint === '/files/K') { controller.abort(); return tooLarge(); } return null; },
  }));
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', ENTIRE, null, {
    splitInput: {}, changeToken: TOKEN, signal: controller.signal,
  }));
  assert.equal(result.scope.fileFetchStatus, 'failed');
  assert.deepEqual(endpoints(requests), ['/files/K']);
  assert.equal(result.splitState.splitRefusals, 0, 'an aborted read is no refusal');
  assert.equal(result.splitState.cursor, null, 'and starts no split pass');
});

// ---------- #374 findings ----------

const SMALL = {
  name: 'Small', version: '7',
  components: { '9:1': { remote: false } },
  document: node('0:0', 'DOCUMENT', 'Doc', { children: [
    node('1:1', 'CANVAS', 'Page One', { children: [
      frame('2:1', 'Frame', [rect('3:1', 'Nested', 'ref-nested')]),
      node('2:5', 'INSTANCE', 'Card', { componentId: '9:1' }),
    ] }),
    node('1:2', 'CANVAS', 'Page Two', { children: [
      node('9:1', 'COMPONENT', 'Card', { fills: [], children: [rect('9:2', 'Card Photo', 'ref-card')] }),
      frame('4:1', 'Elsewhere', [rect('4:2', 'Elsewhere Photo', 'ref-else')]),
    ] }),
  ] }),
};

test('#374 Fable M1: when every /nodes request is refused, the components are not called absent: INCOMPLETE', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, { '/files/K/nodes': () => jsonResponse({}, 404) }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedPageId: '1:1' });
  assert.equal(result.scope.assetFetchStatus, 'failed');
  assert.equal(result.scope.assetFetchFailureReason, 'lookups-refused');
  assert.equal(endpoints(requests).includes('/files/K/images'), false, 'no image map');
});

test('#374 Neon M1: a link page that is gone falls back to the node\'s page, as the whole walk does', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedPageId: '1:9', requestedNodeId: '4:1' });
  assert.equal(result.scope.lockStatus, 'locked');
  assert.equal(result.scope.lockedPageId, '1:2');
  assert.deepEqual(refsInOrder(result).sort(), ['ref-card', 'ref-else'].sort());
  assert.deepEqual(endpoints(requests).slice(0, 3), [`/files/K?ids=${enc('1:9')}`, `/files/K?ids=${enc('4:1')}`, `/files/K?ids=${enc('1:2')}`]);
  // No node: today's not-found answer.
  const alone = await extract(loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 })).parser, { scopeMode: 'current-page', requestedPageId: '1:9' });
  assert.equal(alone.scope.statusReason, 'figma-current-page-requested-page-not-found');
});

test('#374 Fable L2: a node that moves between the node read and the page read does not lock a page without it', async () => {
  const moved = JSON.parse(JSON.stringify(SMALL));
  const { parser } = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, {
    // The page read happens after the node moved off page 1:2.
    [`/files/K?ids=${enc('1:2')}`]: () => {
      const page = moved.document.children[1];
      page.children = page.children.filter(child => child.id !== '4:1');
      return jsonResponse({ ...moved, document: { ...moved.document, children: [page] } });
    },
  }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedNodeId: '4:1' });
  assert.equal(result.scope.lockStatus, 'unresolved');
  assert.equal(result.scope.statusReason, 'figma-current-page-requested-node-not-found');
  assert.equal(result.assets.length, 0);
});

test('#374 Neon L1: a stored page is accepted only if it is the page asked for and holds the node', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, {
    // An answer for the stored page that holds the node under ANOTHER page.
    [`/files/K?ids=${enc('1:1')}`]: () => jsonResponse({ ...SMALL, document: { ...SMALL.document, children: [SMALL.document.children[1]] } }),
  }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedNodeId: '4:1', knownPageId: '1:1' });
  assert.equal(result.scope.lockedPageId, '1:2');
  assert.ok(endpoints(requests).includes(`/files/K?ids=${enc('4:1')}`), 'the node was resolved again');
});

test('#374 Neon L4: a stored page Figma rejects (404) resolves the node, never a whole-document read', async () => {
  const { parser, requests } = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, {
    [`/files/K?ids=${enc('1:9')}`]: () => jsonResponse({}, 404),
  }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedNodeId: '4:1', knownPageId: '1:9' });
  assert.equal(result.scope.lockedPageId, '1:2');
  assert.equal(endpoints(requests).includes('/files/K'), false);
});

test('#374 Fable L5: over 100 missing ids, a bare 400 on the full read falls back to lookups in one request', async () => {
  const many = Array.from({ length: 120 }, (_, i) => node(`2:${100 + i}`, 'INSTANCE', `I${i}`, { componentId: `9:${100 + i}` }));
  const doc = { name: 'Many', version: '7', document: node('0:0', 'DOCUMENT', 'Doc', { children: [
    node('1:1', 'CANVAS', 'Page', { children: many }),
    node('1:2', 'CANVAS', 'Components', { children: many.map((_, i) => node(`9:${100 + i}`, 'COMPONENT', `C${i}`, { fills: [], children: [rect(`9:${500 + i}`, `CP${i}`, `ref-c${i}`)] })) }),
  ] }) };
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, { limit: 1e9 }, {
    '/files/K': (endpoint) => (endpoint === '/files/K' ? jsonResponse({ status: 400, err: 'Bad request' }, 400) : null),
  }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedPageId: '1:1' });
  assert.equal(result.scope.assetFetchStatus, 'success');
  assert.equal(result.assets.length, 120);
  assert.equal(endpoints(requests).filter(endpoint => endpoint === '/files/K').length, 1, 'one full read, not two');
});

test('#374 Fable L6: a /nodes entry that is neither null nor a node fails closed', async () => {
  const { parser } = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, {
    '/files/K/nodes': () => jsonResponse({ nodes: { '9:1': { err: 'odd' } } }),
  }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedPageId: '1:1' });
  assert.equal(result.scope.assetFetchStatus, 'failed');
  assert.notEqual(result.scope.assetFetchFailureReason, null);
});

test('#374 Fable L1: a component chain deeper than 8 lookup rounds stays INCOMPLETE', async () => {
  const chain = [];
  for (let i = 0; i < 10; i++) {
    chain.push(node(`9:${i}`, 'COMPONENT', `C${i}`, { fills: [], children: [
      rect(`8:${i}`, `CP${i}`, `ref-${i}`),
      ...(i < 9 ? [node(`7:${i}`, 'INSTANCE', `Next${i}`, { componentId: `9:${i + 1}` })] : []),
    ] }));
  }
  const doc = { name: 'Chain', version: '7', document: node('0:0', 'DOCUMENT', 'Doc', { children: [
    node('1:1', 'CANVAS', 'Page', { children: [node('2:1', 'INSTANCE', 'Start', { componentId: '9:0' })] }),
    ...chain.map((component, i) => node(`1:${10 + i}`, 'CANVAS', `P${i}`, { children: [component] })),
  ] }) };
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, { limit: 1e9 }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedPageId: '1:1' });
  assert.equal(result.scope.assetFetchStatus, 'failed');
  assert.equal(result.scope.assetFetchFailureReason, 'incomplete');
  assert.equal(endpoints(requests).filter(endpoint => endpoint.startsWith('/files/K/nodes')).length, 8);
});

test('#374 Neon L5: a lookup answered 400 with size words is a failure; a bare 400 is halved down to an absent id', async () => {
  const sized = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, {
    '/files/K/nodes': () => jsonResponse({ status: 400, err: 'Request too large' }, 400),
  }));
  const failed = await extract(sized.parser, { scopeMode: 'current-page', requestedPageId: '1:1' }, { split: null });
  assert.equal(failed.scope.assetFetchStatus, 'failed');
  assert.equal(failed.scope.assetFetchFailureReason, 'too-large');
  // A bare 400 on the one id, with another /nodes request answered: absent.
  const doc = JSON.parse(JSON.stringify(SMALL));
  doc.document.children[0].children.push(node('2:6', 'INSTANCE', 'Gone', { componentId: '9:9' }));
  const bare = loadParserWithFetch(figmaFor(doc, { limit: 1e9 }, {
    '/files/K/nodes': (endpoint, url) => (url.searchParams.get('ids').split(',').includes('9:9')
      ? jsonResponse({ status: 400, err: 'Bad' }, 400) : null),
  }));
  const result = await extract(bare.parser, { scopeMode: 'current-page', requestedPageId: '1:1' }, { split: null });
  assert.equal(result.scope.assetFetchStatus, 'success');
  assert.deepEqual(refsInOrder(result).sort(), ['ref-card', 'ref-nested']);
});
