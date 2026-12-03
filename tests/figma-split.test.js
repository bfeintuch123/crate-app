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

// The split algorithm's own tests run as a verified Enterprise Dev/Full
// seat on a user's read (a pass of up to 40 Tier 1 requests); the caps by
// mode and trigger have their own tests below.
const OPEN_USER = { mode: 'open', plan: 'enterprise', trigger: 'manual' };
function extract(parser, scopeEntry, { split = {}, changeToken = TOKEN, policy = OPEN_USER, gate = null } = {}) {
  const splitInput = split ? { policy, ...(gate ? { gate } : {}), ...split } : split;
  return quietly(() => parser.extractAssetsFromFileKey('K', scopeEntry, null, { splitInput, changeToken }));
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
    // PR-6 caps: the parts of a refused whole start at its halves.
    `/files/K?ids=${enc('1:1')},${enc('1:2')}`,
    `/files/K?ids=${enc('1:1')}`,
    `/files/K?ids=${enc('1:2')}`,
    `/files/K/nodes?ids=${enc('1:2')}&depth=1`,
    `/files/K/nodes?ids=${['3:1', '3:2', '3:3'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${['3:1', '3:2'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${enc('3:3')}`,
    `/files/K/nodes?ids=${['3:4', '3:9'].map(enc).join(',')}`,
    `/files/K/nodes?ids=${enc('3:4')}`,
    `/files/K/nodes?ids=${enc('3:9')}`,
    `/files/K/nodes?ids=${enc('3:9')}&depth=1`,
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
  // An automatic pass on a Pro seat: six Tier 1 requests.
  const first = await extract(capped.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() }, policy: { mode: 'open', plan: 'pro', trigger: 'timer' } });
  assert.equal(first.scope.fileFetchStatus, 'failed');
  assert.equal(first.scope.fileFetchFailureReason, 'split-incomplete');
  assert.match(first.scope.warning, /in parts/);
  assert.equal(capped.requests.length, 6, 'six requests, no more');
  // What is stored: ids only.  A new process reads it back.
  const stored = JSON.parse(JSON.stringify(loaded.figmaSplitCursorForStorage(first.splitState.cursor)));
  assert.equal(JSON.stringify(stored).includes('Photo'), false, 'no layer names on disk');
  assert.equal('refNames' in stored.acc, false);
  const resumed = loadParserWithFetch(figmaFor(doc));
  const second = await extract(resumed.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now(), cursor: stored } });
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

// ---------- PR-6 caps (pr6/CAPS-DECISION.md) ----------
// Tier 1 per Figma's rate-limit page: GET file (any query) and file nodes.
// /meta is Tier 3 and the image map Tier 2: never counted.
const tier1 = requests => endpoints(requests).filter(endpoint => endpoint !== '/files/K/meta' && endpoint !== '/files/K/images');
const unknownOn = trigger => ({ mode: 'unknown', trigger });
const DEPTH1_TOKEN = { source: 'depth1', version: '7', touchedAt: '2026-12-01T10:00:00Z' };
const DAY = 24 * 60 * 60 * 1000;
// A file Figma refuses whole whose page sets all fit.
const justTooBig = doc => ({ limit: JSON.stringify(doc).length - 1 });
// One page of `count` frames, any two of which Figma refuses together.
function wideFixture(count) {
  const frames = Array.from({ length: count }, (_, i) => frame(`2:${i + 1}`, `F${i}`, [rect(`3:${i + 1}`, `P${i}`, `ref-w${i}`, 4800)]));
  return { name: 'Wide', version: '7', document: node('0:0', 'DOCUMENT', 'Doc', { children: [node('1:1', 'CANVAS', 'Page', { children: frames })] }) };
}
// A gate that records what it was asked.  Inside a pass it answers from
// `answers` (by the pass call's number), else sends; outside a pass (fix
// round 1, Neon M2: the whole read, node reads, /meta) it answers `outside`.
function recordingGate(answers = {}, { outside = null } = {}) {
  const calls = [];
  const passCalls = [];
  const gate = (ask) => {
    calls.push(ask);
    if (ask.inPass !== true) return typeof outside === 'function' ? outside() : outside;
    passCalls.push(ask);
    const answer = answers[passCalls.length];
    return typeof answer === 'function' ? answer() : (answer || null);
  };
  return { gate, calls, passCalls };
}

test('caps, unknown: the first refusal of a whole read stops with the cost warning, on every trigger; nothing is split', async () => {
  const { loaded } = loadParserWithFetch(figmaFor(bigFixture()));
  for (const trigger of ['initial', 'timer', 'link-change', 'pre-package', 'manual']) {
    const { parser, requests } = loadParserWithFetch(figmaFor(bigFixture()));
    const result = await extract(parser, ENTIRE, { policy: unknownOn(trigger) });
    assert.deepEqual(endpoints(requests), ['/files/K'], `${trigger}: the whole read only`);
    assert.equal(result.scope.fileFetchFailureReason, 'split-offer', trigger);
    assert.ok(result.scope.warning.startsWith(loaded.FIGMA_SPLIT_COPY['split-offer']), trigger);
    assert.match(result.scope.warning, /would not send this file in one piece/);
    assert.match(result.scope.warning, /up to 12 Figma file reads \(Crate's estimate\)/);
    assert.match(result.scope.warning, /shared by all your Figma files/);
    assert.match(result.scope.warning, /use Scan Now in Settings again/);
    assert.equal(result.splitState.splitMode, 'split', `${trigger}: the hint is set at the first refusal`);
    assert.ok(Number.isSafeInteger(result.splitState.splitOfferedAt), `${trigger}: the offer is recorded`);
    assert.equal(result.splitState.cursor, null, `${trigger}: no pass started`);
  }
  // A Current Page read: the same.
  const page = loadParserWithFetch(figmaFor(bigFixture()));
  const result = await extract(page.parser, PAGE_TWO, { policy: unknownOn('manual') });
  assert.deepEqual(endpoints(page.requests), [`/files/K?ids=${enc('1:2')}`]);
  assert.equal(result.scope.fileFetchFailureReason, 'split-offer');
});

test('caps, unknown: a Scan Now after the offer reads in parts, at most 12 Tier 1 requests in total, overhead included', async () => {
  const offered = { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() };
  const meta = loadParserWithFetch(figmaFor(bigFixture()));
  const first = await extract(meta.parser, ENTIRE, { split: offered, policy: unknownOn('manual') });
  assert.notEqual(endpoints(meta.requests)[0], '/files/K', 'straight to the parts');
  assert.equal(tier1(meta.requests).length, 12, 'twelve Tier 1 requests, no more');
  assert.equal(first.splitState.tier1Requests, 12);
  assert.equal(first.scope.fileFetchFailureReason, 'split-paused');
  assert.match(first.scope.warning, /Use Scan Now in Settings to continue/);
  assert.ok(first.splitState.cursor.acc.parts > 0, 'the place is kept');
  // A token without /meta: the version check that fed the read is one of the 12.
  const depth1 = loadParserWithFetch(figmaFor(bigFixture()));
  const second = await extract(depth1.parser, ENTIRE, { split: offered, policy: unknownOn('manual'), changeToken: DEPTH1_TOKEN });
  assert.equal(tier1(depth1.requests).length, 11, 'eleven sent: the version check was the twelfth');
  assert.equal(second.splitState.tier1Requests, 12);
});

test('caps, unknown: no automatic resume (timer, first scan, link change and Package send nothing); the next Scan Now resumes', async () => {
  const doc = bigFixture();
  const offered = { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() };
  const first = await extract(loadParserWithFetch(figmaFor(doc)).parser, ENTIRE, { split: offered, policy: unknownOn('manual') });
  const cursor = first.splitState.cursor;
  assert.ok(cursor && cursor.queue.length > 0);
  for (const trigger of ['timer', 'initial', 'link-change', 'pre-package']) {
    const { parser, requests } = loadParserWithFetch(figmaFor(doc));
    const held = await extract(parser, ENTIRE, { split: { ...offered, cursor }, policy: unknownOn(trigger) });
    assert.deepEqual(endpoints(requests), [], `${trigger}: nothing sent`);
    assert.equal(held.scope.fileFetchFailureReason, 'split-paused', trigger);
    assert.deepEqual(held.splitState.cursor.queue, cursor.queue, `${trigger}: the place is still kept`);
  }
  const resumed = loadParserWithFetch(figmaFor(doc));
  const done = await extract(resumed.parser, ENTIRE, { split: { ...offered, cursor }, policy: unknownOn('manual') });
  assert.equal(done.scope.fileFetchStatus, 'success');
  assert.ok(tier1(resumed.requests).length <= 12);
  assert.deepEqual(refsInOrder(done), refsInOrder(await wholeWalk(doc, ENTIRE)));
});

test('caps, unknown: a Scan Now before any offer only shows it; a version change ends a go-ahead pass with no restart', async () => {
  const doc = bigFixture();
  // A hint without an offer (learned while the file was open, say).
  const shown = loadParserWithFetch(figmaFor(doc));
  const offer = await extract(shown.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() }, policy: unknownOn('manual') });
  assert.deepEqual(endpoints(shown.requests), []);
  assert.equal(offer.scope.fileFetchFailureReason, 'split-offer');
  assert.ok(Number.isSafeInteger(offer.splitState.splitOfferedAt));
  // The go-ahead pass sees the file change at its end: it stops, with no
  // second pass in the same call and no cursor for a timer to resume.
  const changing = loadParserWithFetch(figmaFor(doc, { ...justTooBig(doc), version: '8' }));
  const changed = await extract(changing.parser, ENTIRE, {
    split: { hint: 'split', hintSetAt: Date.now(), offeredAt: offer.splitState.splitOfferedAt },
    policy: unknownOn('manual'),
  });
  assert.equal(changed.scope.fileFetchFailureReason, 'split-changed');
  assert.match(changed.scope.warning, /changed while Crate was reading it in parts, so Crate has to start again/);
  assert.equal(changed.splitState.cursor, null);
  assert.equal(endpoints(changing.requests).filter(endpoint => endpoint === '/files/K?depth=1').length, 1, 'one pass only');
  // A go-ahead with a cursor of an older version starts a fresh pass: it
  // is the user's pass, not an automatic restart (no restart limit).
  const stale = (await extract(loadParserWithFetch(figmaFor(doc)).parser, ENTIRE, {
    split: { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, policy: unknownOn('manual'),
  })).splitState.cursor;
  const fresh = loadParserWithFetch(figmaFor({ ...doc, version: '9' }, justTooBig(doc)));
  const restarted = await extract(fresh.parser, ENTIRE, {
    split: { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now(), cursor: { ...stale, restarts: 2 } },
    policy: unknownOn('manual'), changeToken: { ...TOKEN, version: '9' },
  });
  assert.equal(restarted.scope.fileFetchStatus, 'success');
});

test('caps, capped: a Starter file or a View/Collab seat never splits, even on Scan Now; the copy says why', async () => {
  const doc = bigFixture();
  for (const [mode, reason, words] of [
    ['capped-seat', 'split-capped-seat', /A View or Collab seat allows only about 6 to 20 full Figma reads a month, shared across all your files/],
    ['capped', 'split-capped', /Files on a Starter plan allow only about 6 to 20 full Figma reads a month, shared across all your files/],
  ]) {
    const first = loadParserWithFetch(figmaFor(doc));
    const refused = await extract(first.parser, ENTIRE, { policy: { mode, trigger: 'manual' } });
    assert.deepEqual(endpoints(first.requests), ['/files/K'], mode);
    assert.equal(refused.scope.fileFetchFailureReason, reason);
    assert.match(refused.scope.warning, words);
    assert.match(refused.scope.warning, /does not read this file in parts/);
    assert.equal(refused.splitState.splitMode, 'split');
    for (const trigger of ['manual', 'timer', 'pre-package']) {
      const again = loadParserWithFetch(figmaFor(doc));
      const held = await extract(again.parser, ENTIRE, {
        split: { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, policy: { mode, trigger },
      });
      assert.deepEqual(endpoints(again.requests), [], `${mode} ${trigger}: nothing sent once refused`);
      assert.equal(held.scope.fileFetchFailureReason, reason);
    }
  }
});

test('caps: a file not known to be open tries the whole read again only on a user read, once in 30 days', async () => {
  const doc = bigFixture();
  const old = { hint: 'split', hintSetAt: Date.now() - 31 * DAY, offeredAt: Date.now() - 31 * DAY };
  const timer = loadParserWithFetch(figmaFor(doc));
  await extract(timer.parser, ENTIRE, { split: old, policy: { mode: 'capped', trigger: 'timer' } });
  assert.deepEqual(endpoints(timer.requests), [], 'a timer never re-probes');
  const recent = loadParserWithFetch(figmaFor(doc));
  await extract(recent.parser, ENTIRE, { split: { ...old, hintSetAt: Date.now() - 29 * DAY }, policy: { mode: 'capped', trigger: 'manual' } });
  assert.deepEqual(endpoints(recent.requests), [], 'not within 30 days');
  const user = loadParserWithFetch(figmaFor(doc));
  const reprobed = await extract(user.parser, ENTIRE, { split: old, policy: { mode: 'capped', trigger: 'manual' } });
  assert.deepEqual(endpoints(user.requests), ['/files/K'], 'one whole read');
  assert.ok(reprobed.splitState.splitModeSetAt > old.hintSetAt, 'the hint is renewed');
  // An unknown file's go-ahead after 30 days: the whole read first, then
  // the parts, all inside the 12.
  const consent = loadParserWithFetch(figmaFor(doc));
  const read = await extract(consent.parser, ENTIRE, { split: old, policy: unknownOn('manual') });
  assert.equal(endpoints(consent.requests)[0], '/files/K');
  assert.equal(tier1(consent.requests).length, 12);
  assert.equal(read.scope.fileFetchFailureReason, 'split-paused');
});

test('caps, open: an automatic pass stops at 6, 10 or 12 Tier 1 requests, the refused whole read included, and keeps its reserve', async () => {
  for (const [plan, cap, reserve] of [['pro', 6, 2], ['org', 10, 3], ['enterprise', 12, 4]]) {
    for (const trigger of ['timer', 'initial']) {
      const { parser, requests } = loadParserWithFetch(figmaFor(bigFixture()));
      const { gate, calls, passCalls } = recordingGate();
      const result = await extract(parser, ENTIRE, { policy: { mode: 'open', plan, trigger }, gate });
      assert.equal(endpoints(requests)[0], '/files/K', `${plan} ${trigger}: the whole read first`);
      assert.equal(tier1(requests).length, cap, `${plan} ${trigger}`);
      assert.equal(result.scope.fileFetchFailureReason, 'split-incomplete');
      assert.match(result.scope.warning, /continues on the next scan/);
      assert.equal(passCalls.length, cap - 1, 'the gate is asked before every request of the pass');
      assert.ok(passCalls.every(call => call.automatic === true && call.reserve === reserve && call.plan === plan), `${plan}: reserve ${reserve}`);
      assert.equal(calls.length, cap, 'and once (for a Retry-After only) before the whole read');
    }
  }
});

test('caps, open: no token beyond the reserve stops an automatic pass (place kept); a user pass waits for it', async () => {
  const doc = bigFixture();
  const automatic = loadParserWithFetch(figmaFor(doc));
  const later = recordingGate({ 3: () => ({ waitUntil: Date.now() + 60 }) });
  const stopped = await extract(automatic.parser, ENTIRE, { policy: { mode: 'open', plan: 'enterprise', trigger: 'timer' }, gate: later.gate });
  assert.equal(stopped.scope.fileFetchFailureReason, 'split-incomplete');
  assert.equal(tier1(automatic.requests).length, 3, 'the whole read and two parts');
  assert.ok(stopped.splitState.cursor.queue.length > 0, 'the place is kept');
  const user = loadParserWithFetch(figmaFor(doc));
  const paced = recordingGate({ 3: () => ({ waitUntil: Date.now() + 60 }) });
  const startedAt = Date.now();
  const done = await extract(user.parser, ENTIRE, { policy: { mode: 'open', plan: 'enterprise', trigger: 'manual' }, gate: paced.gate });
  assert.equal(done.scope.fileFetchStatus, 'success', 'the user pass waited and went on');
  assert.ok(Date.now() - startedAt >= 50);
  assert.equal(paced.passCalls[2].automatic, false);
  assert.equal(paced.passCalls[2].reserve, 0, 'a user pass may use the reserve');
  // A wait longer than a minute is not waited out: the place is kept.
  const far = loadParserWithFetch(figmaFor(doc));
  const tooLong = await extract(far.parser, ENTIRE, {
    policy: { mode: 'open', plan: 'enterprise', trigger: 'manual' },
    gate: recordingGate({ 2: () => ({ waitUntil: Date.now() + 61_000 }) }).gate,
  });
  assert.equal(tooLong.scope.fileFetchFailureReason, 'split-incomplete');
});

test('caps, open: a user pass is capped at 20, 30 or 40 Tier 1 requests; an automatic pass resumes by itself', async () => {
  const doc = wideFixture(24);
  for (const [plan, cap] of [['pro', 20], ['org', 30], ['enterprise', 40]]) {
    for (const trigger of ['manual', 'link-change', 'pre-package']) {
      const { parser, requests } = loadParserWithFetch(figmaFor(doc));
      const result = await extract(parser, ENTIRE, { policy: { mode: 'open', plan, trigger } });
      assert.equal(tier1(requests).length, cap, `${plan} ${trigger}`);
      assert.equal(result.scope.fileFetchFailureReason, 'split-incomplete');
    }
  }
  // Resumed by a timer: an open file's pass continues by itself.
  const first = await extract(loadParserWithFetch(figmaFor(doc)).parser, ENTIRE, { policy: { mode: 'open', plan: 'enterprise', trigger: 'timer' } });
  const cursor = first.splitState.cursor;
  const resumed = loadParserWithFetch(figmaFor(doc));
  await extract(resumed.parser, ENTIRE, {
    split: { hint: 'split', hintSetAt: Date.now(), cursor },
    policy: { mode: 'open', plan: 'enterprise', trigger: 'timer' },
  });
  assert.ok(tier1(resumed.requests).length > 0, 'the timer resumed it');
  assert.equal(endpoints(resumed.requests).includes('/files/K'), false, 'from its place, with no whole read');
});

test('caps: the count includes the refused read, a dropped-connection retry, the node resolution and the depth=1 version check', async () => {
  const doc = bigFixture();
  let dropped = false;
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, {}, {
    [`/files/K/nodes?ids=${enc('1:2')}&depth=1`]: () => {
      if (dropped) return null;
      dropped = true;
      throw new Error('socket hang up');
    },
  }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedNodeId: '3:11' }, {
    policy: { mode: 'open', plan: 'pro', trigger: 'timer' },
    changeToken: DEPTH1_TOKEN,
  });
  assert.deepEqual(endpoints(requests), [
    `/files/K?ids=${enc('3:11')}`,
    `/files/K?ids=${enc('1:2')}`,
    `/files/K/nodes?ids=${enc('1:2')}&depth=1`,
    `/files/K/nodes?ids=${enc('1:2')}&depth=1`,
    `/files/K/nodes?ids=${['3:1', '3:2', '3:3'].map(enc).join(',')}`,
  ], 'node, refused page, the listing twice (a retry), one part');
  assert.equal(result.splitState.tier1Requests, 6, 'with the depth=1 version check: Pro\'s 6');
  assert.equal(result.scope.fileFetchFailureReason, 'split-incomplete');
});

test('caps: /meta is not Tier 1; the depth=1 end check is', async () => {
  const doc = bigFixture();
  const meta = loadParserWithFetch(figmaFor(doc, justTooBig(doc)));
  const metaRead = await extract(meta.parser, ENTIRE, { policy: { mode: 'open', plan: 'pro', trigger: 'timer' } });
  assert.equal(metaRead.scope.fileFetchStatus, 'success');
  assert.ok(endpoints(meta.requests).includes('/files/K/meta'));
  assert.equal(metaRead.splitState.tier1Requests, tier1(meta.requests).length, '/meta is not counted');
  assert.equal(metaRead.splitState.tier1Requests, 4, 'the whole read, the page list and two page sets');
  const depth1 = loadParserWithFetch(figmaFor(doc, justTooBig(doc), {
    '/files/K?depth=1': () => jsonResponse({ ...doc, document: shallow(doc.document), lastModified: DEPTH1_TOKEN.touchedAt }),
  }));
  const depth1Read = await extract(depth1.parser, ENTIRE, { policy: { mode: 'open', plan: 'pro', trigger: 'timer' }, changeToken: DEPTH1_TOKEN });
  assert.equal(depth1Read.scope.fileFetchStatus, 'success');
  assert.equal(endpoints(depth1.requests).filter(endpoint => endpoint === '/files/K?depth=1').length, 2, 'the page list and the end check');
  assert.equal(depth1Read.splitState.tier1Requests, 6, 'the version check, 4 reads and the end check');
});

test('caps: nothing is sent during a Retry-After; the file fails closed with the wait', async () => {
  const doc = bigFixture();
  for (const [policy, split] of [
    [{ mode: 'open', plan: 'pro', trigger: 'manual' }, { hint: 'split', hintSetAt: Date.now() }],
    [unknownOn('manual'), { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }],
  ]) {
    const { parser, requests } = loadParserWithFetch(figmaFor(doc));
    const { gate, calls } = recordingGate({ 1: { stop: 'rate-limited', retryAfterMs: 30_000 } });
    // (Both reads go straight to the parts, so the first ask is in the pass.)
    const result = await extract(parser, ENTIRE, { split, policy, gate });
    assert.deepEqual(endpoints(requests), [], `${policy.mode}: nothing sent`);
    assert.equal(calls.length, 1);
    assert.equal(result.scope.fileFetchFailureReason, 'rate-limited');
    assert.ok(result.scope.retryAfterMs > 25_000 && result.scope.retryAfterMs <= 30_000);
  }
});

test('caps: one shared budget holds across files: a pass on a second file stops when the first spent it', async () => {
  const doc = bigFixture();
  let tokens = 7;
  const shared = (ask) => {
    if (ask.inPass !== true) return null;
    return tokens > 0 ? (tokens -= 1, null) : { waitUntil: Date.now() + 30_000 };
  };
  const policy = { mode: 'open', plan: 'enterprise', trigger: 'timer' };
  const split = { hint: 'split', hintSetAt: Date.now() };
  const first = loadParserWithFetch(figmaFor(doc));
  await extract(first.parser, ENTIRE, { split, policy, gate: shared });
  assert.equal(tier1(first.requests).length, 7, 'the first file spends all seven tokens');
  const second = loadParserWithFetch(figmaFor(doc));
  const result = await extract(second.parser, ENTIRE, { split, policy, gate: shared });
  assert.deepEqual(endpoints(second.requests), [], 'none left for the second');
  assert.equal(result.scope.fileFetchFailureReason, 'split-incomplete');
});

test('caps: after a refusal the parts start at the halves, never the refused set again', async () => {
  const doc = bigFixture();
  const { parser, requests } = loadParserWithFetch(figmaFor(doc));
  await extract(parser, ENTIRE);
  const list = endpoints(requests);
  assert.equal(list.includes(`/files/K?ids=${['1:1', '1:2', '1:3'].map(enc).join(',')}`), false, 'not every page again');
  assert.equal(list.includes(`/files/K/nodes?ids=${['3:1', '3:2', '3:3', '3:4', '3:9'].map(enc).join(',')}`), false, 'not every frame again');
  assert.equal(list.includes(`/files/K/nodes?ids=${['5:1', '5:2'].map(enc).join(',')}`), false, 'not the giant frame\'s pair again');
});

// ---------- PR-6 fix round 1 (pr6/FIX-ROUND-1.md) ----------
// What a read reports, handed to the next read as main does (memory or row).
const handBack = state => ({
  hint: state.splitMode, hintSetAt: state.splitModeSetAt, refusals: state.splitRefusals,
  offeredAt: state.splitOfferedAt, pageId: state.splitPageId, cursor: state.cursor,
});
const pageRead = id => `/files/K?ids=${enc(id)}`;

// Fable F1 / Neon B1, scenario A: the node of a node-only link IS the page.
test('fix 1, F1/B1: a node-only link whose node is the refused page holds with nothing sent, and the go-ahead reads it in parts', async () => {
  const doc = bigFixture();
  // The first read: the link check had stored the page.
  const first = loadParserWithFetch(figmaFor(doc));
  const offered = await extract(first.parser, { scopeMode: 'current-page', requestedNodeId: '1:2', knownPageId: '1:2' }, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(first.requests), [pageRead('1:2')]);
  assert.equal(offered.scope.fileFetchFailureReason, 'split-offer');
  assert.equal(offered.splitState.splitPageId, '1:2', 'the split state keeps the page');
  // Later reads: the failed read cleared the stored lock, so no known page.
  const entry = { scopeMode: 'current-page', requestedNodeId: '1:2' };
  let state = handBack(offered.splitState);
  for (const trigger of ['timer', 'initial', 'link-change', 'pre-package']) {
    const held = loadParserWithFetch(figmaFor(doc));
    const result = await extract(held.parser, entry, { split: state, policy: unknownOn(trigger) });
    assert.deepEqual(endpoints(held.requests), [], `${trigger}: nothing sent, not even a node read`);
    assert.equal(result.scope.fileFetchFailureReason, 'split-offer', trigger);
  }
  // The go-ahead Scan Now reads the page in parts (resuming as needed).
  let done = null;
  for (let pass = 0; pass < 4 && !done; pass++) {
    const consent = loadParserWithFetch(figmaFor(doc));
    const result = await extract(consent.parser, entry, { split: state, policy: unknownOn('manual') });
    assert.equal(endpoints(consent.requests).includes(pageRead('1:2')), false, `pass ${pass}: never the refused page read again`);
    assert.ok(endpoints(consent.requests).some(endpoint => endpoint.startsWith('/files/K/nodes?ids=')), `pass ${pass}: parts are read`);
    assert.ok(tier1(consent.requests).length <= 12);
    if (result.scope.fileFetchStatus === 'success') done = result;
    else {
      assert.equal(result.scope.fileFetchFailureReason, 'split-paused');
      state = handBack(result.splitState);
    }
  }
  assert.ok(done, 'the page is read completely after a few go-aheads');
  assert.equal(done.scope.lockStatus, 'locked');
  assert.equal(done.scope.lockedPageId, '1:2');
  assert.deepEqual(refsInOrder(done).sort(), refsInOrder(await wholeWalk(doc, PAGE_TWO)).sort());
});

// Scenario B: the node is a frame on the giant page.
test('fix 1, F1/B1: a node-only link to a frame on a refused page holds with nothing sent on every non-consent trigger and seat', async () => {
  const doc = bigFixture();
  const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const entry = { scopeMode: 'current-page', requestedNodeId: '3:11' };
  for (const [mode, reason] of [['unknown', 'split-offer'], ['capped-seat', 'split-capped-seat']]) {
    const first = loadParserWithFetch(figmaFor(doc));
    const refused = await extract(first.parser, stored, { policy: { mode, trigger: 'manual' } });
    assert.deepEqual(endpoints(first.requests), [pageRead('1:2')], mode);
    assert.equal(refused.scope.fileFetchFailureReason, reason);
    const state = handBack(refused.splitState);
    const triggers = mode === 'unknown' ? ['timer', 'pre-package', 'link-change'] : ['manual', 'timer', 'pre-package'];
    for (const trigger of triggers) {
      const held = loadParserWithFetch(figmaFor(doc));
      const result = await extract(held.parser, entry, { split: state, policy: { mode, trigger } });
      assert.deepEqual(endpoints(held.requests), [], `${mode} ${trigger}: no node read`);
      assert.equal(result.splitState.tier1Requests, 0);
      assert.equal(result.scope.fileFetchFailureReason, reason);
    }
  }
  // An older state with the hint but no page: the node read is held too.
  const older = loadParserWithFetch(figmaFor(doc));
  await extract(older.parser, entry, { split: { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, policy: unknownOn('timer') });
  assert.deepEqual(endpoints(older.requests), []);
  // The go-ahead reads the frame's page in parts and confirms the node there.
  const offered = await extract(loadParserWithFetch(figmaFor(doc)).parser, stored, { policy: unknownOn('manual') });
  let state = handBack(offered.splitState);
  let done = null;
  for (let pass = 0; pass < 4 && !done; pass++) {
    const consent = loadParserWithFetch(figmaFor(doc));
    const result = await extract(consent.parser, entry, { split: state, policy: unknownOn('manual') });
    assert.equal(endpoints(consent.requests).includes(pageRead('3:11')), false, 'no node read: the page is known');
    if (result.scope.fileFetchStatus === 'success') done = result;
    else state = handBack(result.splitState);
  }
  assert.ok(done);
  assert.equal(done.scope.lockedPageId, '1:2');
  assert.ok(refsInOrder(done).includes('ref-b1'), 'the frame\'s own image');
});

// Fable F2 / Neon B3.
function componentHeavyFixture() {
  const instances = Array.from({ length: 101 }, (_, i) => node(`2:${i + 1}`, 'INSTANCE', `Use ${i}`, { componentId: `9:${i + 1}` }));
  const components = Array.from({ length: 101 }, (_, i) => node(`9:${i + 1}`, 'COMPONENT', `Card ${i}`, {
    fills: [], children: [rect(`8:${i + 1}`, `Card Photo ${i}`, `ref-c${i}`)],
  }));
  return {
    name: 'Components', version: '7',
    document: node('0:0', 'DOCUMENT', 'Doc', { children: [
      node('1:1', 'CANVAS', 'Screens', { children: [frame('2:900', 'Hero', [rect('2:901', 'Hero Photo', 'ref-hero')]), ...instances] }),
      node('1:2', 'CANVAS', 'Library', { children: components }),
      node('1:3', 'CANVAS', 'Archive', { children: [rect('7:1', 'Old Photo', 'ref-old', 60000)] }),
    ] }),
  };
}

test('fix 1, F2/B3: a refused over-100 full read never sets the split hint of a page that was sent whole', async () => {
  const doc = componentHeavyFixture();
  const limit = { limit: JSON.stringify(doc).length - 1 };
  const PAGE_ONE = { scopeMode: 'current-page', requestedPageId: '1:1' };
  const first = loadParserWithFetch(figmaFor(doc, limit));
  const read = await extract(first.parser, PAGE_ONE, { policy: unknownOn('timer') });
  assert.equal(endpoints(first.requests)[1], '/files/K', 'the over-100 full read (refused)');
  assert.equal(read.scope.fileFetchStatus, 'success');
  assert.equal(new Set(refsInOrder(read)).size, 102);
  assert.equal(read.splitState.splitMode, null, 'no hint: the page itself was sent');
  assert.equal(read.splitState.splitRefusals, 0);
  const state = handBack(read.splitState);
  for (const policy of [unknownOn('timer'), unknownOn('pre-package'), { mode: 'capped-seat', trigger: 'manual' }]) {
    const next = loadParserWithFetch(figmaFor(doc, limit));
    const again = await extract(next.parser, PAGE_ONE, { split: state, policy, changeToken: { ...TOKEN, version: '8' } });
    assert.equal(endpoints(next.requests)[0], pageRead('1:1'), `${policy.mode} ${policy.trigger}: the page is read`);
    assert.equal(again.scope.fileFetchStatus, 'success', `${policy.mode} ${policy.trigger}`);
  }
});

// Fable F3: a stall is not a refusal.
test('fix 1, F3: two stalls on a whole read keep today\'s answer and set no hint; an open file still splits on them', async () => {
  const doc = bigFixture();
  const healthy = { limit: Number.MAX_SAFE_INTEGER };
  const stallingWhole = () => {
    let stalls = 0;
    const loaded = loadParserWithFetch(figmaFor(doc, healthy, {
      '/files/K': (endpoint) => {
        if (endpoint !== '/files/K') return null;
        stalls += 1;
        return new Promise(() => {}); // no first byte
      },
    }), { streamLimits: { firstByteTimeoutMs: 100 } });
    return { ...loaded, stalls: () => stalls };
  };
  for (const policy of [{ mode: 'capped-seat', trigger: 'manual' }, unknownOn('timer'), unknownOn('manual')]) {
    const stalled = stallingWhole();
    const result = await extract(stalled.parser, ENTIRE, { policy });
    assert.equal(stalled.stalls(), 2, 'the read and its one retry');
    assert.equal(result.scope.fileFetchFailureReason, 'timeout', `${policy.mode} ${policy.trigger}`);
    assert.match(result.scope.warning, /did not finish sending this file in time/);
    assert.equal(result.splitState.splitMode, null, 'no hint');
    assert.equal(result.splitState.splitOfferedAt, null, 'no offer');
    assert.equal(result.splitState.splitRefusals, 0, 'not a refusal');
    // Figma answers again: the next read reads the file whole.
    const next = loadParserWithFetch(figmaFor(doc, healthy));
    const whole = await extract(next.parser, ENTIRE, { split: handBack(result.splitState), policy });
    assert.equal(endpoints(next.requests)[0], '/files/K');
    assert.equal(whole.scope.fileFetchStatus, 'success');
  }
  // An open file: the stalled whole read goes on to the parts (plan v4.7),
  // still without setting the hint.
  const open = stallingWhole();
  const split = await extract(open.parser, ENTIRE);
  assert.equal(split.scope.fileFetchStatus, 'success');
  assert.equal(split.splitState.splitMode, null);
});

test('fix 1, F3 (fix round 2 addendum): a bare 400 sets the hint at once for a file not known to be open; an open file needs a repeat', async () => {
  const doc = bigFixture();
  const bare = () => loadParserWithFetch(figmaFor(doc, {}, {
    '/files/K': (endpoint) => (endpoint === '/files/K' ? jsonResponse({ status: 400, err: 'Bad request' }, 400) : null),
  }));
  const once = bare();
  const first = await extract(once.parser, ENTIRE, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(once.requests), ['/files/K']);
  assert.equal(first.scope.fileFetchFailureReason, 'split-offer', 'a refusal stops with the offer');
  assert.equal(first.splitState.splitMode, 'split', 'the first bare 400 sets the hint');
  assert.ok(Number.isSafeInteger(first.splitState.splitOfferedAt));
  const next = bare();
  await extract(next.parser, ENTIRE, { split: handBack(first.splitState), policy: unknownOn('timer') });
  assert.deepEqual(endpoints(next.requests), [], 'then nothing is sent');
  // The go-ahead goes straight to the parts.
  const consent = bare();
  const read = await extract(consent.parser, ENTIRE, { split: handBack(first.splitState), policy: unknownOn('manual') });
  assert.equal(endpoints(consent.requests).includes('/files/K'), false, 'no whole read again');
  assert.equal(endpoints(consent.requests)[0], '/files/K?depth=1');
  assert.ok(tier1(consent.requests).length <= 12);
  assert.equal(read.scope.fileFetchFailureReason, 'split-paused');
  // An open file: one bare 400 sets no hint (its pass goes on in the same
  // call); the repeat on a later scan does.
  const open1 = bare();
  const openFirst = await extract(open1.parser, ENTIRE);
  assert.equal(openFirst.scope.fileFetchStatus, 'success');
  assert.equal(openFirst.splitState.splitMode, null);
  assert.equal(openFirst.splitState.splitRefusals, 1);
  const open2 = bare();
  const openSecond = await extract(open2.parser, ENTIRE, { split: handBack(openFirst.splitState) });
  assert.equal(endpoints(open2.requests)[0], '/files/K', 'the later scan tries the whole read once');
  assert.equal(openSecond.splitState.splitMode, 'split', 'the repeat sets it');
});

test('fix 1, Neon L3: an offer shown without the hint is kept, and the next Scan Now is the go-ahead', async () => {
  const doc = bigFixture();
  // A pass that stopped at its cap while the file was open (no hint: one
  // refusal), and the file is unknown now (a learned plan expired).
  const paused = await extract(loadParserWithFetch(figmaFor(doc)).parser, ENTIRE, { policy: { mode: 'open', plan: 'pro', trigger: 'timer' } });
  assert.equal(paused.splitState.splitMode, null);
  assert.ok(paused.splitState.cursor.acc.parts > 0);
  const timer = loadParserWithFetch(figmaFor(doc));
  const held = await extract(timer.parser, ENTIRE, { split: handBack(paused.splitState), policy: unknownOn('timer') });
  assert.deepEqual(endpoints(timer.requests), []);
  assert.equal(held.scope.fileFetchFailureReason, 'split-paused');
  assert.equal(held.splitState.splitMode, null);
  assert.ok(Number.isSafeInteger(held.splitState.splitOfferedAt), 'the offer is kept without the hint');
  const scanNow = loadParserWithFetch(figmaFor(doc));
  await extract(scanNow.parser, ENTIRE, { split: handBack(held.splitState), policy: unknownOn('manual') });
  assert.ok(tier1(scanNow.requests).length > 0, 'the go-ahead resumes the pass');
  assert.equal(endpoints(scanNow.requests).includes('/files/K'), false);
});

// Neon B2: lookups inside a pass.
// Page One: two frames Figma refuses together; the first uses component 9:1,
// and component 9:k uses 9:k+1, all on Page Two.
function chainFixture(length) {
  const components = Array.from({ length }, (_, i) => node(`9:${i + 1}`, 'COMPONENT', `Link ${i + 1}`, {
    fills: [], children: [
      rect(`8:${i + 1}`, `Link Photo ${i + 1}`, `ref-k${i + 1}`),
      ...(i + 1 < length ? [node(`7:${i + 1}`, 'INSTANCE', `Next ${i + 1}`, { componentId: `9:${i + 2}` })] : []),
    ],
  }));
  return {
    name: 'Chain', version: '7',
    document: node('0:0', 'DOCUMENT', 'Doc', { children: [
      node('1:1', 'CANVAS', 'Page One', { children: [
        frame('2:1', 'Left', [rect('3:1', 'Left Photo', 'ref-left', 4800), node('3:2', 'INSTANCE', 'Use', { componentId: '9:1' })]),
        frame('2:2', 'Right', [rect('3:3', 'Right Photo', 'ref-right', 4800)]),
      ] }),
      node('1:2', 'CANVAS', 'Page Two', { children: components }),
    ] }),
  };
}

test('fix 1, B2: lookups stopped at the cap end the pass INCOMPLETE with the split copy, keep what they answered, and the next pass finishes', async () => {
  const doc = chainFixture(5);
  const PAGE_ONE = { scopeMode: 'current-page', requestedPageId: '1:1' };
  const policy = { mode: 'open', plan: 'pro', trigger: 'timer' };
  const first = loadParserWithFetch(figmaFor(doc));
  const stopped = await extract(first.parser, PAGE_ONE, { policy });
  assert.equal(tier1(first.requests).length, 6, 'Pro\'s automatic cap');
  assert.ok(endpoints(first.requests).includes(`/files/K/nodes?ids=${enc('9:2')}`), 'two lookup rounds were answered');
  assert.equal(stopped.scope.fileFetchStatus, 'failed', 'never a read document');
  assert.equal(stopped.scope.fileFetchFailureReason, 'split-incomplete');
  assert.match(stopped.scope.warning, /in parts and continues on the next scan/);
  const cursor = stopped.splitState.cursor;
  assert.deepEqual(cursor.queue.map(item => item.t), ['lookups'], 'the lookups are next');
  assert.ok(cursor.acc.defined.includes('9:1') && cursor.acc.defined.includes('9:2'), 'what was answered is kept');
  assert.ok(cursor.acc.missing.includes('9:3'), 'and what is still to ask');
  const next = loadParserWithFetch(figmaFor(doc));
  const done = await extract(next.parser, PAGE_ONE, { split: handBack(stopped.splitState), policy });
  assert.equal(endpoints(next.requests).includes(`/files/K/nodes?ids=${enc('9:1')}`), false, 'not asked again');
  assert.equal(endpoints(next.requests).includes(`/files/K/nodes?ids=${enc('9:2')}`), false);
  assert.equal(done.scope.fileFetchStatus, 'success');
  assert.equal(done.scope.assetFetchStatus, 'success');
  for (let i = 1; i <= 5; i++) assert.ok(refsInOrder(done).includes(`ref-k${i}`), `component ${i}`);
});

test('fix 1, B2: a Retry-After at a lookup ends the pass as rate-limited, never as a read document', async () => {
  const doc = chainFixture(3);
  const { parser, requests } = loadParserWithFetch(figmaFor(doc));
  // Pass calls: the listing, two frames, then the first lookup.
  const { gate } = recordingGate({ 4: { stop: 'rate-limited', retryAfterMs: 30_000 } });
  const result = await extract(parser, { scopeMode: 'current-page', requestedPageId: '1:1' }, {
    policy: { mode: 'open', plan: 'pro', trigger: 'manual' }, gate,
  });
  assert.equal(endpoints(requests).some(endpoint => endpoint.includes(enc('9:1'))), false);
  assert.equal(result.scope.fileFetchStatus, 'failed');
  assert.equal(result.scope.fileFetchFailureReason, 'rate-limited');
  assert.ok(result.scope.retryAfterMs > 25_000);
  assert.deepEqual(result.splitState.cursor.queue.map(item => item.t), ['lookups']);
});

// Neon M1 / Fable L1.
test('fix 1, M1: the restart bound holds when a part disappears or the file is edited again before the next pass', async () => {
  const doc = bigFixture();
  const gone = { [`/files/K?ids=${enc('1:3')}`]: () => jsonResponse({ ...doc, document: { ...doc.document, children: [] } }) };
  const first = await extract(loadParserWithFetch(figmaFor(doc, {}, gone)).parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() } });
  assert.equal(first.scope.fileFetchFailureReason, 'split-restart');
  assert.equal(first.splitState.cursor.restarts, 1);
  // The next scan sees another version (an edit in between).
  const second = await extract(loadParserWithFetch(figmaFor(doc, { version: '8' }, gone)).parser, ENTIRE, {
    split: handBack(first.splitState), changeToken: { ...TOKEN, version: '8' },
  });
  assert.equal(second.scope.fileFetchFailureReason, 'file-changed', 'the second restart was the last');
  assert.equal(second.splitState.cursor, null);
  // An end-of-pass change (restart 1), then another edit during the wait:
  // the next pass is restart 2, and a change at its end is one too many.
  let state = { hint: 'split', hintSetAt: Date.now() };
  const outcomes = [];
  for (let pass = 0; pass < 2; pass++) {
    const read = loadParserWithFetch(figmaFor(doc, { ...justTooBig(doc), version: String(20 + 2 * pass) }));
    const result = await extract(read.parser, ENTIRE, { split: state, changeToken: { ...TOKEN, version: String(19 + 2 * pass) } });
    outcomes.push([result.scope.fileFetchFailureReason, result.splitState.cursor && result.splitState.cursor.restarts]);
    state = handBack(result.splitState);
  }
  assert.deepEqual(outcomes, [['split-restart', 1], ['file-changed', null]]);
});

// Neon M2.
test('fix 1, M2: a Retry-After stops the whole read, a node read and the /meta re-check too', async () => {
  const doc = bigFixture();
  const stop = { stop: 'rate-limited', retryAfterMs: 30_000 };
  for (const [entry, split] of [
    [ENTIRE, {}],
    [{ scopeMode: 'current-page', requestedNodeId: '3:11' }, {}],
  ]) {
    const { parser, requests } = loadParserWithFetch(figmaFor(doc));
    const { gate, calls } = recordingGate({}, { outside: stop });
    const result = await extract(parser, entry, { split, policy: unknownOn('timer'), gate });
    assert.deepEqual(endpoints(requests), [], `${entry.scopeMode}: nothing sent`);
    assert.equal(calls[0].inPass, false);
    assert.equal(result.scope.fileFetchFailureReason, 'rate-limited');
  }
  // A pass whose parts are all read and only re-checks the version.
  const failing = loadParserWithFetch(figmaFor(doc, {}, { '/files/K/meta': () => jsonResponse({}, 500) }));
  const first = await extract(failing.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() } });
  assert.equal(first.splitState.cursor.needsRecheck, true);
  const waiting = loadParserWithFetch(figmaFor(doc));
  const held = await extract(waiting.parser, ENTIRE, {
    split: handBack(first.splitState), gate: recordingGate({}, { outside: stop }).gate,
  });
  assert.deepEqual(endpoints(waiting.requests), [], 'no /meta under a Retry-After');
  assert.equal(held.scope.fileFetchFailureReason, 'rate-limited');
});

// Neon M3.
test('fix 1, M3: the end re-check has its own budget, so a pass longer than the read\'s 120 s still completes', async () => {
  const doc = bigFixture();
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, justTooBig(doc)));
  // The read's budget has run out by the end of the pass.
  const spent = { maxBytes: 50_000_000, usedBytes: 0, deadlineAt: Date.now() - 1000 };
  const result = await quietly(() => parser.extractAssetsFromFileKey('K', ENTIRE, spent, {
    splitInput: { policy: OPEN_USER, hint: 'split', hintSetAt: Date.now() }, changeToken: TOKEN,
  }));
  assert.ok(endpoints(requests).includes('/files/K/meta'));
  assert.equal(result.scope.fileFetchStatus, 'success');
});

// Neon M4.
test('fix 1, M4: a bare 400 on a stale stored page finds the node again (#374 Neon L4), with no split hint', async () => {
  const doc = bigFixture();
  const { parser, requests } = loadParserWithFetch(figmaFor(doc, {}, {
    [pageRead('1:2')]: () => jsonResponse({ status: 400, err: 'Bad request' }, 400),
  }));
  const result = await extract(parser, { scopeMode: 'current-page', requestedNodeId: '2:2', knownPageId: '1:2' }, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(requests).slice(0, 3), [pageRead('1:2'), pageRead('2:2'), pageRead('1:1')]);
  assert.equal(result.scope.fileFetchStatus, 'success');
  assert.equal(result.scope.lockedPageId, '1:1');
  assert.equal(result.splitState.splitMode, null);
  assert.equal(result.splitState.splitOfferedAt, null);
});

// Fable L2, L3, L5, L7.
test('fix 1, lows: no pages is INCOMPLETE; a stalled part is not halved; the cursor\'s page name is redacted; the tail does not contradict Scan Now', async () => {
  const doc = bigFixture();
  // L2
  const empty = loadParserWithFetch(figmaFor(doc, {}, { '/files/K?depth=1': () => jsonResponse({ ...doc, document: { ...doc.document, children: [] } }) }));
  const none = await extract(empty.parser, ENTIRE, { split: { hint: 'split', hintSetAt: Date.now() } });
  assert.equal(none.scope.fileFetchStatus, 'failed');
  assert.equal(none.scope.fileFetchFailureReason, 'incomplete');
  // L3
  const stalledSet = `/files/K?ids=${enc('1:1')},${enc('1:2')}`;
  for (const [policy, split, reason] of [
    [OPEN_USER, { hint: 'split', hintSetAt: Date.now() }, 'timeout'],
    [unknownOn('manual'), { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, 'split-paused'],
  ]) {
    const stalling = loadParserWithFetch(figmaFor(doc, {}, {
      [stalledSet]: (endpoint) => (endpoint === stalledSet ? new Promise(() => {}) : null),
    }), { streamLimits: { firstByteTimeoutMs: 100 } });
    const result = await extract(stalling.parser, ENTIRE, { split, policy });
    assert.equal(result.scope.fileFetchFailureReason, reason, policy.mode);
    assert.deepEqual(result.splitState.cursor.queue[0].ids, ['1:1', '1:2'], `${policy.mode}: the stalled part is kept whole`);
    assert.equal(endpoints(stalling.requests).includes(pageRead('1:1')), false, `${policy.mode}: not halved`);
  }
  // L5
  const { figmaSplitCursorForStorage } = require('../parsers/figma');
  const stored = figmaSplitCursorForStorage({
    v: 1, token: TOKEN, scopeMode: 'current-page', pageId: '1:2', pageName: 'Spec 12:34 https://example.test/a?x=1', restarts: 0,
    needsRecheck: false, queue: [], acc: { refs: [], nodes: [], missing: [], defined: [], remote: [], containsNode: false, parts: 0 },
  });
  assert.doesNotMatch(stored.pageName, /12:34|example\.test/);
  // L7
  const offer = await extract(loadParserWithFetch(figmaFor(doc)).parser, PAGE_TWO, { policy: unknownOn('timer') });
  assert.match(offer.scope.warning, /use Scan Now in Settings again\. Until then, no Figma assets from this file are captured\.$/);
  assert.doesNotMatch(offer.scope.warning, /in this session/);
});

// PR-6 fix round 2 (pr6/FIX-ROUND-2.md): exact-head CI on 0fd0b96 sent a
// link page's refused read twice (PR-3b-3's whole-document fallback after a
// bare 400).  The first refusal of a whole read is one request, then a stop.
test('fix 2: the first refusal of a whole read sends exactly one Tier 1 request and stops, for unknown, Starter and View/Collab, size 400 or bare 400', async () => {
  const bare = () => jsonResponse({ status: 400, err: 'Bad request' }, 400);
  for (const [kind, answer] of [['size 400', tooLarge], ['bare 400', bare]]) {
    for (const [label, entry, whole] of [
      ['a link page', PAGE_TWO, pageRead('1:2')],
      ['Entire File', ENTIRE, '/files/K'],
    ]) {
      for (const [mode, trigger, reason] of [
        ['unknown', 'timer', 'split-offer'],
        ['unknown', 'pre-package', 'split-offer'],
        ['unknown', 'manual', 'split-offer'],
        ['capped', 'manual', 'split-capped'],
        ['capped-seat', 'manual', 'split-capped-seat'],
      ]) {
        const { parser, requests } = loadParserWithFetch(figmaFor(bigFixture(), {}, {
          [whole]: (endpoint) => (endpoint === whole ? answer() : null),
        }));
        const result = await extract(parser, entry, { policy: { mode, trigger } });
        const name = `${kind}, ${label}, ${mode} ${trigger}`;
        assert.deepEqual(endpoints(requests), [whole], `${name}: one whole read, never a second`);
        assert.equal(result.splitState.tier1Requests, 1, name);
        assert.equal(result.scope.fileFetchStatus, 'failed', name);
        assert.equal(result.scope.fileFetchFailureReason, reason, name);
        assert.equal(result.splitState.splitMode, 'split', `${name}: the first refusal sets the hint`);
        // The next Scan Now (fix round 2 addendum): for an unknown file, the
        // go-ahead pass, straight to the parts; for a capped one, nothing.
        if (trigger !== 'manual') continue;
        const again = loadParserWithFetch(figmaFor(bigFixture(), {}, {
          [whole]: (endpoint) => (endpoint === whole ? answer() : null),
        }));
        const second = await extract(again.parser, entry, { split: handBack(result.splitState), policy: { mode, trigger } });
        if (mode === 'unknown') {
          assert.equal(endpoints(again.requests).includes(whole), false, `${name}: the go-ahead never repeats the whole read`);
          assert.ok(tier1(again.requests).length > 0 && tier1(again.requests).length <= 12, `${name}: a split pass of at most 12`);
          assert.ok(['success', 'failed'].includes(second.scope.fileFetchStatus));
          if (second.scope.fileFetchStatus === 'failed') assert.equal(second.scope.fileFetchFailureReason, 'split-paused', name);
        } else {
          assert.deepEqual(endpoints(again.requests), [], `${name}: nothing on the next Scan Now`);
          assert.equal(second.scope.fileFetchFailureReason, reason, name);
        }
      }
    }
  }
});

// PR-6 fix round 3 (pr6/FIX-ROUND-3.md; Fable R2-1, Neon R2-B1a/b): a bare
// 400 on the STORED page of a node-only link is that page's first refusal.
// The page is never sent twice in one scan, and never the whole file after it.
const bareOn = target => ({ [target]: endpoint => (endpoint === target ? jsonResponse({ status: 400, err: 'Bad request' }, 400) : null) });
const notFoundOn = target => ({ [target]: endpoint => (endpoint === target ? jsonResponse({}, 404) : null) });
const NON_OPEN = [
  [unknownOn('timer'), 'split-offer'],
  [unknownOn('manual'), 'split-offer'],
  [unknownOn('pre-package'), 'split-offer'],
  [{ mode: 'capped', trigger: 'manual' }, 'split-capped'],
  [{ mode: 'capped-seat', trigger: 'manual' }, 'split-capped-seat'],
];
const count = (requests, endpoint) => endpoints(requests).filter(sent => sent === endpoint).length;

test('fix 3, shape (b): a node-only link to a frame on its stored page: a bare 400 is one page read and one counted node lookup, then the refusal', async () => {
  const doc = bigFixture();
  const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const later = { scopeMode: 'current-page', requestedNodeId: '3:11' };
  for (const [policy, reason] of NON_OPEN) {
    const name = `${policy.mode} ${policy.trigger}`;
    const first = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
    const result = await extract(first.parser, stored, { policy });
    assert.deepEqual(endpoints(first.requests), [pageRead('1:2'), pageRead('3:11')], `${name}: never the page twice`);
    assert.equal(result.splitState.tier1Requests, 2, `${name}: the node lookup is counted`);
    assert.equal(result.scope.fileFetchFailureReason, reason, name);
    assert.equal(result.splitState.splitMode, 'split', `${name}: the first refusal sets the hint`);
    assert.equal(result.splitState.splitPageId, '1:2', name);
    // The next timer, Package or Scan Now: nothing, or (unknown, Scan Now) the parts.
    for (const trigger of ['timer', 'pre-package', 'manual']) {
      const again = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
      await extract(again.parser, later, { split: handBack(result.splitState), policy: { ...policy, trigger } });
      if (policy.mode === 'unknown' && trigger === 'manual') {
        assert.equal(count(again.requests, pageRead('1:2')), 0, `${name}: the go-ahead never sends the refused page`);
        assert.ok(endpoints(again.requests).some(endpoint => endpoint.startsWith('/files/K/nodes?ids=')), `${name}: parts`);
        assert.ok(tier1(again.requests).length <= 12);
      } else {
        assert.deepEqual(endpoints(again.requests), [], `${name}, then ${trigger}: nothing sent`);
      }
    }
  }
  // An open file: the page once, the node lookup, then its pass.
  const open = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
  const read = await extract(open.parser, stored);
  assert.deepEqual(endpoints(open.requests).slice(0, 2), [pageRead('1:2'), pageRead('3:11')]);
  assert.equal(count(open.requests, pageRead('1:2')), 1, 'open: never the page twice');
  assert.equal(read.scope.fileFetchStatus, 'success');
  assert.equal(read.scope.lockedPageId, '1:2');
  assert.equal(read.splitState.splitMode, null, 'open: one bare 400 sets no hint');
  // The node read cannot tell (refused as well): the page's 400 stands.
  const both = loadParserWithFetch(figmaFor(doc, {}, { ...bareOn(pageRead('1:2')), ...bareOn(pageRead('3:11')) }));
  const unclear = await extract(both.parser, stored, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(both.requests), [pageRead('1:2'), pageRead('3:11')], 'no whole file after it');
  assert.equal(unclear.scope.fileFetchFailureReason, 'split-offer');
  // The 30-day re-probe of a capped file: the same two requests, the hint renewed.
  const old = { hint: 'split', hintSetAt: Date.now() - 31 * DAY, offeredAt: null, pageId: '1:2' };
  const reprobe = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
  const renewed = await extract(reprobe.parser, stored, { split: old, policy: { mode: 'capped-seat', trigger: 'manual' } });
  assert.deepEqual(endpoints(reprobe.requests), [pageRead('1:2'), pageRead('3:11')]);
  assert.ok(renewed.splitState.splitModeSetAt > old.hintSetAt);
  // Controls: a size 400 is one request; a 404 (a rejected page) sends each
  // request once, ending at the whole-document walk.
  const sized = loadParserWithFetch(figmaFor(doc));
  await extract(sized.parser, stored, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(sized.requests), [pageRead('1:2')]);
  const gone = loadParserWithFetch(figmaFor(doc, {}, notFoundOn(pageRead('1:2'))));
  await extract(gone.parser, stored, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(gone.requests), [pageRead('1:2'), pageRead('3:11'), '/files/K'], '404: no request twice');
});

test('fix 3, shape (a): a node-only link whose node IS the stored page: a bare 400 is one request, then the refusal', async () => {
  const doc = bigFixture();
  const stored = { scopeMode: 'current-page', requestedNodeId: '1:2', knownPageId: '1:2' };
  const later = { scopeMode: 'current-page', requestedNodeId: '1:2' };
  for (const [policy, reason] of NON_OPEN) {
    const name = `${policy.mode} ${policy.trigger}`;
    const first = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
    const result = await extract(first.parser, stored, { policy });
    assert.deepEqual(endpoints(first.requests), [pageRead('1:2')], `${name}: one request, no node read, no whole file`);
    assert.equal(result.scope.fileFetchFailureReason, reason, name);
    assert.equal(result.splitState.splitMode, 'split', name);
    assert.equal(result.splitState.splitPageId, '1:2', name);
    const next = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
    await extract(next.parser, later, { split: handBack(result.splitState), policy: { ...policy, trigger: 'manual' } });
    if (policy.mode === 'unknown') {
      assert.equal(count(next.requests, pageRead('1:2')), 0, `${name}: the go-ahead reads the parts`);
      assert.ok(endpoints(next.requests).some(endpoint => endpoint.startsWith('/files/K/nodes?ids=')));
    } else {
      assert.deepEqual(endpoints(next.requests), [], `${name}: nothing on the next Scan Now`);
    }
  }
  // An open file: the page once, then its pass.
  const open = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
  const read = await extract(open.parser, stored);
  assert.equal(count(open.requests, pageRead('1:2')), 1);
  assert.equal(endpoints(open.requests).includes('/files/K'), false);
  assert.equal(read.scope.fileFetchStatus, 'success');
  // The 30-day re-probe: one request.
  const reprobe = loadParserWithFetch(figmaFor(doc, {}, bareOn(pageRead('1:2'))));
  await extract(reprobe.parser, stored, {
    split: { hint: 'split', hintSetAt: Date.now() - 31 * DAY, pageId: '1:2' }, policy: { mode: 'capped', trigger: 'manual' },
  });
  assert.deepEqual(endpoints(reprobe.requests), [pageRead('1:2')]);
  // Controls: a size 400 is one request; a 404 goes once to the whole-document
  // walk, never the identical page request again.
  const sized = loadParserWithFetch(figmaFor(doc));
  await extract(sized.parser, stored, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(sized.requests), [pageRead('1:2')]);
  const gone = loadParserWithFetch(figmaFor(doc, {}, notFoundOn(pageRead('1:2'))));
  await extract(gone.parser, stored, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(gone.requests), [pageRead('1:2'), '/files/K']);
});

test('fix 3 (Fable R2-3 / Neon R2-L1): a stalled lookup pauses a go-ahead pass with the Scan Now copy; an open file keeps its retry', async () => {
  const doc = chainFixture(1);
  const lookup = `/files/K/nodes?ids=${enc('9:1')}`;
  const entry = { scopeMode: 'current-page', requestedPageId: '1:1' };
  for (const [policy, split, reason] of [
    [unknownOn('manual'), { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now(), pageId: '1:1' }, 'split-paused'],
    [OPEN_USER, { hint: 'split', hintSetAt: Date.now(), pageId: '1:1' }, 'timeout'],
  ]) {
    const stalling = loadParserWithFetch(figmaFor(doc, {}, {
      [lookup]: endpoint => (endpoint === lookup ? new Promise(() => {}) : null),
    }), { streamLimits: { firstByteTimeoutMs: 100 } });
    const result = await extract(stalling.parser, entry, { split, policy });
    assert.equal(result.scope.fileFetchStatus, 'failed');
    assert.equal(result.scope.fileFetchFailureReason, reason, policy.mode);
    if (reason === 'split-paused') assert.match(result.scope.warning, /Use Scan Now in Settings to continue/);
    assert.deepEqual(result.splitState.cursor.queue.map(item => item.t), ['lookups'], 'the place is kept');
  }
});

test('fix 3 (Fable R2-4): a gate that cannot answer holds outside a pass, as inside one', async () => {
  const doc = bigFixture();
  const broken = () => { throw new Error('gate failed'); };
  const outside = loadParserWithFetch(figmaFor(doc));
  const whole = await extract(outside.parser, ENTIRE, { policy: unknownOn('timer'), gate: broken });
  assert.deepEqual(endpoints(outside.requests), [], 'the whole read is not sent');
  assert.equal(whole.scope.fileFetchStatus, 'failed');
  const inside = loadParserWithFetch(figmaFor(doc));
  const pass = await extract(inside.parser, ENTIRE, {
    split: { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, policy: unknownOn('manual'), gate: broken,
  });
  assert.deepEqual(endpoints(inside.requests), []);
  assert.equal(pass.scope.fileFetchFailureReason, 'split-paused');
});

test('fix 3 (Fable R2-2, probe E): the go-ahead of a node-only link with the hint but no stored page reads the node, then the page in parts, within 12', async () => {
  const doc = bigFixture();
  const { parser, requests } = loadParserWithFetch(figmaFor(doc));
  const result = await extract(parser, { scopeMode: 'current-page', requestedNodeId: '3:11' }, {
    split: { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, policy: unknownOn('manual'),
  });
  assert.equal(endpoints(requests)[0], pageRead('3:11'), 'the node is resolved first');
  assert.equal(endpoints(requests).includes(pageRead('1:2')), false, 'the hinted page is not read whole');
  assert.ok(endpoints(requests).some(endpoint => endpoint.startsWith('/files/K/nodes?ids=')), 'parts are read');
  assert.ok(tier1(requests).length <= 12);
  assert.equal(result.splitState.tier1Requests, tier1(requests).length);
  if (result.scope.fileFetchStatus !== 'success') assert.equal(result.scope.fileFetchFailureReason, 'split-paused');
});

// ---------- PR-6 fix round 4 (pr6/FIX-ROUND-4.md; Astra r3, Neon R3-L1) ----------
// Astra finding 1: the stored page's bare 400, then a 404 on the frame
// lookup: the page's refusal is settled, never the whole file.
for (const [policy, reason] of NON_OPEN) {
  test(`fix 4 (Astra r3 finding 1): mixed refusal, ${policy.mode} ${policy.trigger}: P then N, then the refusal`, async () => {
    const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
    const fixture = loadParserWithFetch(figmaFor(bigFixture(), {}, { ...bareOn(pageRead('1:2')), ...notFoundOn(pageRead('3:11')) }));
    const result = await extract(fixture.parser, stored, { policy });
    assert.deepEqual(endpoints(fixture.requests), [pageRead('1:2'), pageRead('3:11')], 'never /files/K');
    assert.equal(result.scope.fileFetchFailureReason, reason);
    assert.equal(result.splitState.splitPageId, '1:2');
    assert.equal(result.splitState.splitMode, 'split');
  });
}

test('fix 4 (Astra r3 finding 1): mixed refusal on an open file goes on to the parts, never the whole file', async () => {
  const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const fixture = loadParserWithFetch(figmaFor(bigFixture(), {}, { ...bareOn(pageRead('1:2')), ...notFoundOn(pageRead('3:11')) }));
  await extract(fixture.parser, stored);
  assert.deepEqual(endpoints(fixture.requests).slice(0, 2), [pageRead('1:2'), pageRead('3:11')]);
  assert.equal(endpoints(fixture.requests).includes('/files/K'), false);
  assert.ok(endpoints(fixture.requests).some(endpoint => endpoint.startsWith('/files/K/nodes?ids=')), 'the parts');
});

test('fix 4 (Astra r3 control): a 403 on the frame lookup keeps the access failure', async () => {
  const page = pageRead('1:2');
  const frame = pageRead('3:11');
  const fixture = loadParserWithFetch(figmaFor(bigFixture(), {}, { ...bareOn(page), [frame]: () => jsonResponse({}, 403) }));
  const result = await extract(fixture.parser, { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' },
    { policy: unknownOn('manual') });
  assert.deepEqual(endpoints(fixture.requests), [page, frame]);
  assert.equal(result.scope.fileFetchFailureReason, 'access-denied');
  assert.equal(result.splitState.splitMode, null);
});

test('fix 4 (Neon R3-L1): a missing stored page (404) and a refused node read never fall through to the whole file', async () => {
  const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const fixture = loadParserWithFetch(figmaFor(bigFixture(), {}, {
    ...notFoundOn(pageRead('1:2')),
    [pageRead('3:11')]: endpoint => (endpoint === pageRead('3:11') ? tooLarge() : null),
  }));
  const result = await extract(fixture.parser, stored, { policy: unknownOn('timer') });
  assert.deepEqual(endpoints(fixture.requests), [pageRead('1:2'), pageRead('3:11')]);
  assert.equal(result.scope.fileFetchFailureReason, 'too-large');
});

test('fix 4 (Astra r3 finding 4): a hold keeps the newer remembered split page over an older row lock, with nothing sent', async () => {
  for (const policy of [unknownOn('pre-package'), unknownOn('timer'), { mode: 'capped-seat', trigger: 'manual' }]) {
    const fixture = loadParserWithFetch(figmaFor(bigFixture()));
    const result = await extract(fixture.parser, { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:1' }, {
      split: { pageId: '1:2', hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, policy,
    });
    assert.deepEqual(endpoints(fixture.requests), [], `${policy.mode} ${policy.trigger}`);
    assert.equal(result.splitState.splitPageId, '1:2', `${policy.mode} ${policy.trigger}: the newer page is kept`);
  }
  // The go-ahead starts from the newer page.
  const consent = loadParserWithFetch(figmaFor(bigFixture()));
  await extract(consent.parser, { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:1' }, {
    split: { pageId: '1:2', hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() }, policy: unknownOn('manual'),
  });
  assert.equal(endpoints(consent.requests)[0], `/files/K/nodes?ids=${enc('1:2')}&depth=1`, 'the newer page\'s parts first');
});

test('fix 4 (Astra r3 finding 2): a capped hold is known before the version check', async () => {
  const { loaded } = loadParserWithFetch(figmaFor(bigFixture()));
  const now = Date.now();
  const held = loaded.isFigmaSplitCappedHold;
  assert.equal(held({ hint: 'split', hintSetAt: now, policy: { mode: 'capped-seat', trigger: 'manual' } }, now), true);
  assert.equal(held({ hint: 'split', hintSetAt: now, policy: { mode: 'capped', trigger: 'pre-package' } }, now), true);
  assert.equal(held({ hint: 'split', hintSetAt: now - 31 * DAY, policy: { mode: 'capped', trigger: 'timer' } }, now), true, 'automatic: always');
  assert.equal(held({ hint: 'split', hintSetAt: now - 31 * DAY, policy: { mode: 'capped', trigger: 'manual' } }, now), false, 'the 30-day user re-probe reads');
  assert.equal(held({ hint: null, policy: { mode: 'capped-seat', trigger: 'manual' } }, now), false, 'no refusal yet');
  assert.equal(held({ hint: 'split', hintSetAt: now, offeredAt: now, policy: { mode: 'unknown', trigger: 'timer' } }, now), false, 'other files: unchanged');
  assert.equal(held({ hint: 'split', hintSetAt: now, policy: { mode: 'open', plan: 'pro', trigger: 'timer' } }, now), false);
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

// ---------- PR-6 structural round (pr6/FIX-ROUND-5-STRUCTURAL.md) ----------
// Sol r4 and Astra r4 probes, as regressions of the fixed behaviour.
// Rule 2: once Figma refused a scoped request of this read (a size or bare
// 400, or the byte fuse), or a pass started, the read never falls back to
// the whole file.  A 404 alone keeps PR-3b-3's whole-document walk.

test('fix 5 (Sol r4 1): a missing stored page and a bare-400 node stop after the two scoped reads, on every mode', async () => {
  const page = pageRead('1:2');
  const linkedNode = pageRead('3:11');
  const scope = { scopeMode: 'current-page', knownPageId: '1:2', requestedNodeId: '3:11' };
  for (const policy of [...NON_OPEN.map(([policy]) => policy), OPEN_USER]) {
    const fixture = loadParserWithFetch(figmaFor(bigFixture(), {}, { ...notFoundOn(page), ...bareOn(linkedNode) }));
    const result = await extract(fixture.parser, scope, { policy });
    assert.deepEqual(endpoints(fixture.requests), [page, linkedNode], JSON.stringify(policy));
    assert.equal(result.scope.fileFetchStatus, 'failed');
    assert.equal(result.scope.fileFetchFailureReason, 'status-400');
    assert.equal(result.splitState.splitMode, null, 'the missing page must not become a split target');
  }
});

test('fix 5 (Sol r4 2, Astra r4 H2): a 404 from the first split part ends the pass; never the whole file', async () => {
  const page = pageRead('1:2');
  const linkedNode = pageRead('3:11');
  const listing = `/files/K/nodes?ids=${enc('1:2')}&depth=1`;
  const scope = { scopeMode: 'current-page', knownPageId: '1:2', requestedNodeId: '3:11' };
  const open = loadParserWithFetch(figmaFor(bigFixture(), { limit: 1e9 }, { ...bareOn(page), ...notFoundOn(linkedNode), ...notFoundOn(listing) }));
  const result = await extract(open.parser, scope);
  assert.deepEqual(endpoints(open.requests), [page, linkedNode, listing]);
  assert.notEqual(result.scope.fileFetchStatus, 'success');
  assert.equal(result.scope.lockStatus, 'unresolved');
  assert.equal(result.assets.length, 0);
  // The go-ahead pass of an unknown file: its own failure stands too.
  const consent = loadParserWithFetch(figmaFor(bigFixture(), { limit: 1e9 }, notFoundOn(listing)));
  await extract(consent.parser, { scopeMode: 'current-page', requestedPageId: '1:2' }, {
    policy: unknownOn('manual'), split: { hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now(), pageId: '1:2' },
  });
  assert.deepEqual(endpoints(consent.requests), [listing], 'the pass only, never /files/K');
});

test('fix 5 (Sol r4 2): a moved frame gets its new page read, and a rejection there never fetches the whole file', async () => {
  const oldPage = pageRead('1:1');
  const linkedNode = pageRead('4:1');
  const newPage = pageRead('1:2');
  const scope = { scopeMode: 'current-page', knownPageId: '1:1', requestedNodeId: '4:1' };
  const policy = unknownOn('timer');
  const moved = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, bareOn(oldPage)));
  const movedResult = await extract(moved.parser, scope, { policy });
  assert.deepEqual(tier1(moved.requests), [oldPage, linkedNode, newPage]);
  assert.equal(movedResult.scope.lockedPageId, '1:2');
  const vanished = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, {
    ...bareOn(oldPage),
    ...notFoundOn(newPage),
    '/files/K': endpoint => (endpoint === '/files/K' ? tooLarge() : null),
  }));
  const vanishedResult = await extract(vanished.parser, scope, { policy });
  assert.deepEqual(endpoints(vanished.requests), [oldPage, linkedNode, newPage]);
  assert.equal(vanishedResult.scope.lockStatus, 'unresolved');
  assert.equal(vanishedResult.assets.length, 0);
  // Control: with no refusal, a missing page and node keep PR-3b-3's walk.
  const gone = loadParserWithFetch(figmaFor(SMALL, { limit: 1e9 }, { ...notFoundOn(oldPage), ...notFoundOn(linkedNode) }));
  const goneResult = await extract(gone.parser, scope, { policy });
  assert.deepEqual(tier1(gone.requests), [oldPage, linkedNode, '/files/K'], 'a 404 alone: the whole-document walk');
  // The walk found the frame (and its image fill) on its new page, so the
  // ordinary image-fill map follows (fix round 5B: CI run 47135800300).
  assert.deepEqual(endpoints(gone.requests).slice(3), ['/files/K/images'], 'then only the image-fill map');
  assert.equal(goneResult.scope.lockStatus, 'locked');
  assert.equal(goneResult.scope.lockedPageId, '1:2');
});

for (const [status, reason] of [[401, 'invalid-token'], [403, 'access-denied'], [429, 'rate-limited']]) {
  test(`fix 5 (Sol r4, Astra r4 controls): after the stored page's bare 400, a ${status} on the frame lookup propagates`, async () => {
    const page = pageRead('1:2');
    const linkedNode = pageRead('3:11');
    const fixture = loadParserWithFetch(figmaFor(bigFixture(), {}, {
      ...bareOn(page),
      [linkedNode]: () => jsonResponse({}, status, status === 429 ? { 'Retry-After': '60' } : {}),
    }));
    const result = await extract(fixture.parser, { scopeMode: 'current-page', knownPageId: '1:2', requestedNodeId: '3:11' },
      { policy: unknownOn('manual') });
    assert.deepEqual(endpoints(fixture.requests), [page, linkedNode]);
    assert.equal(result.scope.fileFetchFailureReason, reason);
    assert.equal(result.splitState.splitMode, null);
    if (status === 429) assert.ok(result.scope.retryAfterMs > 0);
  });
}

test('fix 5 (Astra r4 M4): an old cursor never replaces the page a newer version resolved', async () => {
  const scope = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const old = loadParserWithFetch(figmaFor(bigFixture()));
  const paused = await extract(old.parser, scope, {
    policy: unknownOn('manual'),
    split: { pageId: '1:2', hint: 'split', hintSetAt: Date.now(), offeredAt: Date.now() },
    gate: recordingGate({ 2: () => ({ waitUntil: Date.now() + 120_000 }) }).gate,
  });
  assert.equal(paused.scope.fileFetchFailureReason, 'split-paused');
  assert.equal(paused.splitState.cursor.pageId, '1:2');
  const edited = bigFixture();
  edited.version = '8';
  const [, previousPage, newPage] = edited.document.children;
  newPage.children.push(previousPage.children.shift());
  const fixture = loadParserWithFetch(figmaFor(edited, { limit: 1e9 }, {
    ...bareOn(pageRead('1:2')),
    [pageRead('1:3')]: () => tooLarge(),
  }));
  const version = { ...TOKEN, version: '8' };
  const offered = await extract(fixture.parser, scope, {
    changeToken: version, policy: unknownOn('pre-package'),
    split: { ...handBack(paused.splitState), hintSetAt: Date.now() - 31 * DAY },
  });
  assert.deepEqual(endpoints(fixture.requests), [pageRead('1:2'), pageRead('3:11'), pageRead('1:3')]);
  assert.equal(offered.scope.fileFetchFailureReason, 'split-offer');
  assert.equal(offered.splitState.splitPageId, '1:3', 'the newly resolved page, not the v7 cursor\'s');
  const held = loadParserWithFetch(figmaFor(edited));
  const next = await extract(held.parser, scope, {
    changeToken: version, policy: unknownOn('timer'), split: handBack(offered.splitState),
  });
  assert.deepEqual(endpoints(held.requests), []);
  assert.equal(next.splitState.splitPageId, '1:3');
  // Same-version progress keeps its page: the v7 cursor still leads a v7 read.
  const resumed = loadParserWithFetch(figmaFor(bigFixture()));
  const again = await extract(resumed.parser, scope, {
    policy: unknownOn('timer'), split: { ...handBack(paused.splitState), pageId: '1:3' },
  });
  assert.deepEqual(endpoints(resumed.requests), []);
  assert.equal(again.splitState.splitPageId, '1:2', 'a cursor of this version keeps its page');
});

test('fix 5 (Astra r4 H3): a project wait that starts during metadata stops the Tier 1 version check', async () => {
  let waiting = false;
  const fixture = loadParserWithFetch(figmaFor(bigFixture(), {}, {
    '/files/K/meta': () => {
      waiting = true;
      return jsonResponse({}, 403);
    },
  }));
  const result = await quietly(() => fixture.parser.autoTrackScan({
    fileKeys: ['K'],
    scopeEntries: [{ key: 'K', ...ENTIRE, split: {
      policy: unknownOn('manual'),
      gate: () => (waiting ? { stop: 'rate-limited', retryAfterMs: 60_000 } : null),
    } }],
  }));
  assert.deepEqual(endpoints(fixture.requests), ['/files/K/meta'], 'no ?depth=1, no document');
  assert.equal(result.rateLimited, true);
  // Control: with no wait, the 403 goes on to the depth=1 source as before.
  const open = loadParserWithFetch(figmaFor(bigFixture(), {}, { '/files/K/meta': () => jsonResponse({}, 403) }));
  await quietly(() => open.parser.autoTrackScan({
    fileKeys: ['K'],
    scopeEntries: [{ key: 'K', ...ENTIRE, split: { policy: unknownOn('manual'), gate: () => null } }],
  }));
  assert.deepEqual(endpoints(open.requests).slice(0, 2), ['/files/K/meta', '/files/K?depth=1']);
});

test('fix 5 (rule 5): a wait recorded after the document read stops the render request', async () => {
  const doc = {
    name: 'Render only', version: '7',
    document: node('0:0', 'DOCUMENT', 'Doc', { children: [
      node('1:1', 'CANVAS', 'Page', { children: [frame('2:1', 'Export', [], { exportSettings: [{ format: 'PNG' }] })] }),
    ] }),
  };
  let stopped = null;
  stopped = loadParserWithFetch(figmaFor(doc, { limit: 1e9 }));
  const held = await extract(stopped.parser, ENTIRE, {
    gate: () => (endpoints(stopped.requests).includes('/files/K') ? { stop: 'rate-limited', retryAfterMs: 60_000 } : null),
  });
  assert.equal(endpoints(stopped.requests).some(endpoint => endpoint.startsWith('/images/K')), false, 'no render while waiting');
  assert.equal(held.scope.assetFetchStatus, 'failed');
  assert.equal(held.scope.assetFetchFailureReason, 'rate-limited');
  // Control: no wait, one render.
  const sent = loadParserWithFetch(figmaFor(doc, { limit: 1e9 }));
  await extract(sent.parser, ENTIRE, { gate: () => null });
  assert.equal(endpoints(sent.requests).filter(endpoint => endpoint.startsWith('/images/K')).length, 1);
});

test('fix 5 (rule 2): the full read for lookups is never sent after a scoped refusal in the same read', () => {
  const source = require('node:fs').readFileSync(require.resolve('../parsers/figma'), 'utf8');
  assert.match(source, /!\(split && \(split\.useHint \|\| split\.scopedRefusalSeen\)\)\) \{/);
  assert.match(source, /if \(isFigmaScopedRequestRejected\(error\) && !\(split && \(split\.scopedRefusalSeen \|\| split\.inPass\)\)\) \{\s*return this\._readFigmaDocumentSummary/);
});
