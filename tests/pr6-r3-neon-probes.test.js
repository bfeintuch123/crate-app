'use strict';
// Independent round-3 reviewer probes ("neon") for Crate PR #386 (PR-6) at e678741.
// Synthetic fixtures only. Drop into tests/ on a throwaway CI branch and run with:
//   node scripts/run-tests.js tests/pr6-r3-neon-probes.test.js

const test = require('node:test');
const assert = require('./bounded-assert');
const Module = require('node:module');
const { Readable } = require('node:stream');

const node = (id, type, name, extra = {}) => ({ id, type, name, ...extra });
const image = ref => ({ fills: [{ type: 'IMAGE', imageRef: ref }] });
const pad = bytes => ({ padding: 'x'.repeat(bytes) });
const frame = (id, name, children, extra = {}) => node(id, 'FRAME', name, { fills: [], children, ...extra });
const rect = (id, name, ref, bytes = 0) => node(id, 'RECTANGLE', name, { ...image(ref), ...pad(bytes) });
const LIMIT = 8000;
const DAY = 24 * 60 * 60 * 1000;

function bigFixture() {
  return {
    name: 'Big', version: '7',
    components: { '9:1': { remote: false } },
    document: node('0:0', 'DOCUMENT', 'Doc', { children: [
      node('1:1', 'CANVAS', 'Page One', { children: [
        frame('2:1', 'Hero', [rect('2:2', 'Hero Photo', 'ref-a1')]),
      ] }),
      node('1:2', 'CANVAS', 'Page Two', { children: [
        frame('3:1', 'One', [rect('3:11', 'One Photo', 'ref-b1', 2400)]),
        frame('3:2', 'Two', [rect('3:21', 'Two Photo', 'ref-b2', 2400)]),
        frame('3:3', 'Three', [rect('3:31', 'Three Photo', 'ref-b3', 2400), node('3:32', 'INSTANCE', 'Card', { componentId: '9:1' })]),
        frame('3:4', 'Four', [rect('3:41', 'Shared Photo', 'ref-a1', 2400)]),
      ] }),
      node('1:3', 'CANVAS', 'Page Three', { children: [
        node('9:1', 'COMPONENT', 'Card', { fills: [], children: [rect('9:2', 'Card Photo', 'ref-card')] }),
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
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => lower[String(name).toLowerCase()] ?? null },
    body: Readable.from([Buffer.from(JSON.stringify(payload))]),
  };
}

const tooLarge = () => jsonResponse({ status: 400, err: 'Request too large' }, 400);
const bare400 = () => jsonResponse({ status: 400, err: 'Bad request' }, 400);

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
    if (url.pathname.endsWith('/files/K/nodes')) {
      const ids = url.searchParams.get('ids').split(',');
      const depthOne = url.searchParams.get('depth') === '1';
      const nodes = {};
      for (const id of ids) {
        const path = findPath(doc.document, id);
        nodes[id] = path ? { document: depthOne ? shallow(path[path.length - 1]) : path[path.length - 1], components: doc.components || {} } : null;
      }
      return sized({ name: doc.name, version: state.version || doc.version, nodes });
    }
    if (url.pathname.endsWith('/files/K')) {
      if (url.searchParams.get('depth') === '1') return jsonResponse({ ...doc, document: shallow(doc.document) });
      if (url.searchParams.has('ids')) {
        const ids = url.searchParams.get('ids').split(',');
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
        requests.push({ endpoint });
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
  return { parser, requests };
}

async function quietly(fn) {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
}

const enc = id => encodeURIComponent(id);
const pageRead = id => `/files/K?ids=${enc(id)}`;
const endpoints = requests => requests.map(r => r.endpoint);
const tier1 = requests => endpoints(requests).filter(e => !e.endsWith('/meta') && !e.endsWith('/images'));
const handBack = splitState => ({
  hint: splitState.splitMode,
  hintSetAt: splitState.splitModeSetAt,
  refusals: splitState.splitRefusals,
  offeredAt: splitState.splitOfferedAt,
  pageId: splitState.splitPageId,
  cursor: splitState.cursor,
});

function extract(parser, scopeEntry, { split = {}, version = '7', policy = { mode: 'unknown', plan: null, trigger: 'timer' } } = {}) {
  const changeToken = { source: 'meta', version, touchedAt: '2026-12-01T10:00:00Z' };
  const splitInput = split ? { policy, ...split } : split;
  return quietly(() => parser.extractAssetsFromFileKey('K', scopeEntry, null, { splitInput, changeToken }));
}

test('R3-L1 probe (expected to FAIL on e678741): 404 on stored page + too-large on node lookup should not fall through to /files/K', async () => {
  const doc = bigFixture();
  const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const run = loadParserWithFetch(figmaFor(doc, {}, {
    [pageRead('1:2')]: ep => (ep === pageRead('1:2') ? jsonResponse({}, 404) : null),
    [pageRead('3:11')]: ep => (ep === pageRead('3:11') ? tooLarge() : null),
  }));
  const result = await extract(run.parser, stored, { policy: { mode: 'unknown', plan: null, trigger: 'timer' } });
  // On e678741, parsers/figma.js:2971 swallows too-large because rejectedStoredPage (404) is truthy,
  // settleStoredPage() throws the 404, and the outer catch sends /files/K.
  assert.deepEqual(endpoints(run.requests), [pageRead('1:2'), pageRead('3:11')]);
  assert.equal(result.scope.fileFetchFailureReason, 'too-large');
});

test('R3 control (expected to PASS on e678741): 403 access-denied on stored page for shape (a) and shape (b) sends 1 request and sets no hint', async () => {
  const doc = bigFixture();
  for (const [label, entry] of [
    ['shape (a)', { scopeMode: 'current-page', requestedNodeId: '1:2', knownPageId: '1:2' }],
    ['shape (b)', { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' }],
  ]) {
    const run = loadParserWithFetch(figmaFor(doc, {}, {
      [pageRead('1:2')]: ep => (ep === pageRead('1:2') ? jsonResponse({ err: 'Forbidden' }, 403) : null),
    }));
    const result = await extract(run.parser, entry, { policy: { mode: 'unknown', plan: null, trigger: 'manual' } });
    assert.deepEqual(endpoints(run.requests), [pageRead('1:2')], `${label}: exactly 1 request`);
    assert.equal(result.scope.fileFetchFailureReason, 'access-denied', label);
    assert.equal(result.splitState.splitMode, null, `${label}: no hint`);
    assert.equal(result.splitState.splitOfferedAt, null, `${label}: no offer`);
  }
});

test('R3 control (expected to PASS on e678741): unknown 30-day consent re-probe on shape (b) counts both probes inside the 12-request cap', async () => {
  const doc = bigFixture();
  const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const old = { hint: 'split', hintSetAt: Date.now() - 31 * DAY, offeredAt: Date.now() - 31 * DAY, pageId: '1:2' };
  const run = loadParserWithFetch(figmaFor(doc, {}, {
    [pageRead('1:2')]: ep => (ep === pageRead('1:2') ? bare400() : null),
  }));
  const result = await extract(run.parser, stored, { split: old, policy: { mode: 'unknown', plan: null, trigger: 'manual' } });
  assert.deepEqual(endpoints(run.requests).slice(0, 2), [pageRead('1:2'), pageRead('3:11')]);
  assert.equal(endpoints(run.requests).filter(e => e === pageRead('1:2')).length, 1, 'page never sent twice');
  assert.ok(tier1(run.requests).length <= 12, 'total Tier 1 including re-probe <= 12');
  assert.equal(result.splitState.tier1Requests, tier1(run.requests).length);
  assert.ok(result.splitState.splitModeSetAt > old.hintSetAt, 'hint renewed');
});

test('R3 control (expected to PASS on e678741): open file shape (b) bare 400 repeats across scans before setting hint', async () => {
  const doc = bigFixture();
  const stored = { scopeMode: 'current-page', requestedNodeId: '3:11', knownPageId: '1:2' };
  const openAuto = { mode: 'open', plan: 'enterprise', trigger: 'timer' };

  const scan1 = loadParserWithFetch(figmaFor(doc, { version: '7' }, {
    [pageRead('1:2')]: ep => (ep === pageRead('1:2') ? bare400() : null),
  }));
  const r1 = await extract(scan1.parser, stored, { version: '7', policy: openAuto });
  assert.equal(r1.scope.fileFetchStatus, 'success');
  assert.equal(r1.splitState.splitMode, null, 'scan 1 sets no hint');
  assert.equal(r1.splitState.splitRefusals, 1);
  assert.equal(endpoints(scan1.requests).filter(e => e === pageRead('1:2')).length, 1);

  const scan2 = loadParserWithFetch(figmaFor(doc, { version: '8' }, {
    [pageRead('1:2')]: ep => (ep === pageRead('1:2') ? bare400() : null),
  }));
  const r2 = await extract(scan2.parser, stored, { version: '8', split: handBack(r1.splitState), policy: openAuto });
  assert.equal(r2.scope.fileFetchStatus, 'success');
  assert.equal(r2.splitState.splitMode, 'split', 'scan 2 sets hint');
  assert.equal(r2.splitState.splitRefusals, 2);
  assert.equal(endpoints(scan2.requests).filter(e => e === pageRead('1:2')).length, 1);

  const scan3 = loadParserWithFetch(figmaFor(doc, { version: '9' }, {
    [pageRead('1:2')]: ep => (ep === pageRead('1:2') ? bare400() : null),
  }));
  const r3 = await extract(scan3.parser, stored, { version: '9', split: handBack(r2.splitState), policy: openAuto });
  assert.equal(r3.scope.fileFetchStatus, 'success');
  assert.equal(endpoints(scan3.requests).includes(pageRead('1:2')), false, 'scan 3 skips whole page read');
  assert.equal(endpoints(scan3.requests).includes(pageRead('3:11')), false, 'scan 3 skips node lookup');
});
