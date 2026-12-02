'use strict';
// PR-1 "Honest Figma status": every large-file or partial Figma failure is
// visible in both scopes, and nothing short of a complete read is "ready".

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { Readable } = require('node:stream');

const { fetchBufferWithLimits, FIGMA_NETWORK_LIMITS } = require('../parsers/figma-network');

const MB = 1024 * 1024;

function streamResponse({ status = 200, chunks = [], headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
  const body = Readable.from(chunks.map(chunk => Buffer.from(chunk)));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => lower[String(name).toLowerCase()] ?? null },
    body,
  };
}

// ---------- network ----------

test('a 400 error body is read only when asked, and never beyond the limit', async () => {
  const quiet = streamResponse({ status: 400, chunks: ['Request too large'] });
  const plain = await fetchBufferWithLimits({ fetchImpl: async () => quiet, url: 'https://api.figma.test/v1/files/K', maxBytes: 16 });
  assert.equal(plain.response.status, 400);
  assert.equal(plain.errorBody, undefined);
  assert.equal(quiet.body.destroyed, true);

  const long = streamResponse({ status: 400, chunks: ['a'.repeat(3000), 'b'.repeat(3000), 'c'.repeat(3000)] });
  const read = await fetchBufferWithLimits({
    fetchImpl: async () => long, url: 'https://api.figma.test/v1/files/K', maxBytes: 16, errorBodyBytes: 4096,
  });
  assert.equal(Buffer.isBuffer(read.errorBody), true);
  assert.equal(read.errorBody.length, 4096);
  assert.equal(long.body.destroyed, true);

  const serverError = streamResponse({ status: 500, chunks: ['too large'] });
  const notRead = await fetchBufferWithLimits({
    fetchImpl: async () => serverError, url: 'https://api.figma.test/v1/files/K', maxBytes: 16, errorBodyBytes: 4096,
  });
  assert.equal(notRead.errorBody, undefined, 'only 400 bodies are read');

  await assert.rejects(
    fetchBufferWithLimits({ fetchImpl: async () => quiet, url: 'https://api.figma.test/v1/files/K', maxBytes: 16, errorBodyBytes: 65 * 1024 }),
    /error body limit/
  );
});

test('the size limit records whether it fired on the declared length or on bytes read', async () => {
  const declared = streamResponse({ chunks: ['x'], headers: { 'content-length': String(600 * MB) } });
  await assert.rejects(
    fetchBufferWithLimits({ fetchImpl: async () => declared, url: 'https://api.figma.test/v1/files/K', maxBytes: FIGMA_NETWORK_LIMITS.apiResponseBytes }),
    error => {
      assert.equal(error.reason, 'response-too-large');
      assert.equal(error.sizeFacts.limitSource, 'declared');
      assert.equal(error.sizeFacts.declaredBucket, 'over-512mb');
      assert.equal(error.sizeFacts.compressed, false);
      return true;
    }
  );

  const streamed = streamResponse({ chunks: ['12345678', '12345678', '1'], headers: { 'content-encoding': 'gzip' } });
  await assert.rejects(
    fetchBufferWithLimits({ fetchImpl: async () => streamed, url: 'https://api.figma.test/v1/files/K', maxBytes: 16 }),
    error => {
      assert.equal(error.reason, 'response-too-large');
      assert.equal(error.sizeFacts.limitSource, 'read');
      assert.equal(error.sizeFacts.declaredBucket, null);
      assert.equal(error.sizeFacts.compressed, true);
      return true;
    }
  );
});

// ---------- parser ----------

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
        return responder(endpoint);
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let FigmaParser;
  try {
    FigmaParser = require('../parsers/figma').FigmaParser;
  } finally {
    Module._load = originalLoad;
    delete require.cache[parserPath];
    if (cached) require.cache[parserPath] = cached;
  }
  const parser = new class extends FigmaParser {
    async getStoredToken() { return 'token'; }
  }();
  return { parser, requests };
}

function jsonResponse(payload, status = 200, headers = {}) {
  return streamResponse({ status, chunks: [JSON.stringify(payload)], headers });
}

const DOCUMENT = {
  document: {
    id: '0:0', type: 'DOCUMENT', children: [
      { id: '1:1', type: 'CANVAS', name: 'Page One', children: [
        { id: '2:1', type: 'RECTANGLE', name: 'Hero', fills: [{ type: 'IMAGE', imageRef: 'ref-one' }] },
      ] },
    ],
  },
};
const CURRENT_PAGE = { scopeMode: 'current-page', requestedPageId: '1:1', candidateSource: 'primary' };
// PR-3b-3: Current Page reads its page with ?ids=; Entire File reads the document.
const isDocumentRead = endpoint => endpoint === '/files/KEY1' || endpoint === '/files/KEY1?ids=1%3A1';

async function quietly(fn) {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
}

test('a file over the size limit is reported as too large in BOTH scopes, with size facts', async () => {
  // PR-3a streams documents up to the 2 GB decoded fuse; a larger declared
  // length is refused before any byte is read.
  for (const scopeEntry of [null, CURRENT_PAGE]) {
    const { parser } = loadParserWithFetch(() => streamResponse({ chunks: ['{}'], headers: { 'content-length': String(3 * 1024 * MB) } }));
    const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', scopeEntry));
    assert.equal(result.scope.fileFetchStatus, 'failed');
    assert.equal(result.scope.fileFetchFailureReason, 'response-too-large');
    assert.match(result.scope.warning, /too large for Crate to read/);
    assert.equal(result.warnings.length, 1);
    assert.equal(result.scope.fileFetchSizeFacts.limitSource, 'declared');
    assert.equal(result.scope.fileFetchSizeFacts.declaredBucket, 'over-2gb');
    assert.equal(result.scope.scopeMode, scopeEntry ? 'current-page' : 'entire-file');
  }
});

test('a Figma 400 is classified only from bounded keywords, with cautious copy otherwise', async () => {
  const cases = [
    ['{"status":400,"err":"Request too large"}', 'too-large', /too large for Crate to read/],
    ['{"status":400,"err":"Render timeout, try again"}', 'figma-busy', /did not finish sending this file in time/],
    ['{"status":400,"err":"Something else"}', 'status-400', /declined to send this file\. Very large files can cause this/],
  ];
  for (const [body, reason, copy] of cases) {
    for (const scopeEntry of [null, CURRENT_PAGE]) {
      const { parser } = loadParserWithFetch(() => streamResponse({ status: 400, chunks: [body] }));
      const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', scopeEntry));
      assert.equal(result.scope.fileFetchFailureReason, reason);
      assert.match(result.scope.warning, copy);
      assert.equal(JSON.stringify(result).includes('Something else'), false, 'the body text never leaves the parser');
    }
  }
});

test('an Entire File failure without a known reason still carries a warning', async () => {
  const { parser } = loadParserWithFetch(() => jsonResponse({ err: 'nope' }, 404));
  const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', null));
  assert.equal(result.scope.fileFetchStatus, 'failed');
  assert.equal(result.scope.fileFetchFailureReason, 'file-not-found');
  assert.match(result.scope.warning, /could not read this Figma file/);
});

test('a missing image map is visible in both scopes and records its reason', async () => {
  for (const scopeEntry of [null, CURRENT_PAGE]) {
    const { parser } = loadParserWithFetch(endpoint => {
      if (isDocumentRead(endpoint)) return jsonResponse(DOCUMENT);
      return jsonResponse({ err: 'unavailable' }, 503);
    });
    const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', scopeEntry));
    assert.equal(result.scope.fileFetchStatus, 'success');
    assert.equal(result.scope.assetFetchStatus, 'failed');
    assert.equal(result.scope.assetFetchFailureReason, 'server-error');
    assert.match(result.scope.warning, /did not return every image in time/);
    assert.equal(result.warnings.includes(result.scope.warning), true);
  }
});

test('a partial image map is incomplete, never a success', async () => {
  const { parser } = loadParserWithFetch(endpoint => {
    if (isDocumentRead(endpoint)) return jsonResponse(DOCUMENT);
    if (endpoint === '/files/KEY1/images') return jsonResponse({ meta: { images: {} } });
    return jsonResponse({ images: {} });
  });
  const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', CURRENT_PAGE));
  assert.equal(result.scope.assetFetchStatus, 'failed');
  assert.equal(result.scope.assetFetchFailureReason, 'incomplete');
  assert.match(result.scope.warning, /could not get every image from Figma/);
});

test('scan diagnostics carry counts only: size facts and image status', async () => {
  const { parser } = loadParserWithFetch(endpoint => {
    if (endpoint === '/me') return jsonResponse({ id: 'user' });
    if (endpoint === '/files/KEY1/metadata') return jsonResponse({ name: 'Private Name', lastModified: new Date().toISOString() });
    if (isDocumentRead(endpoint)) return streamResponse({ chunks: ['{}'], headers: { 'content-length': String(3 * 1024 * MB) } });
    return jsonResponse({}, 404);
  });
  const result = await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: [] }));
  const summary = result.candidateDiagnostics;
  assert.deepEqual(summary.fileFetchSizeLimitSourceCounts, { declared: 1 });
  assert.deepEqual(summary.fileFetchDeclaredSizeCounts, { 'over-2gb': 1 });
  assert.deepEqual(summary.fileFetchCompressionCounts, { uncompressed: 1 });
  assert.deepEqual(summary.assetFetchStatusCounts, {});
  assert.equal(JSON.stringify(summary).includes('Private Name'), false);
  assert.equal(JSON.stringify(summary).includes('KEY1'), false);
  assert.equal(result.scopeEntries[0].scopeMode, 'entire-file');
  assert.match(result.scopeEntries[0].warning, /too large for Crate to read/);
});

// ---------- main.js status rules (pinned against the real source) ----------

function extractTopLevelFunction(source, name) {
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `main.js defines ${name}`);
  let depth = 0;
  let seenBody = false;
  // Skip default-parameter braces such as `scope = {}`: the body opens at `) {`.
  for (let index = source.indexOf(') {', start) + 2; index < source.length; index++) {
    const char = source[index];
    if (char === '{') { depth++; seenBody = true; }
    if (char === '}') depth--;
    if (seenBody && depth === 0) return source.slice(start + 1, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function loadMainStatusRules() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const constant = name => {
    const match = source.match(new RegExp(`\\nconst ${name} = [\\s\\S]*?;\\n`));
    assert.ok(match, `main.js defines ${name}`);
    return match[0];
  };
  const code = [
    "const FIGMA_SCOPE_CURRENT_PAGE = 'current-page';",
    "const FIGMA_CONNECTION_STATUS_REASON = 'figma-connection-invalid';",
    constant('FIGMA_FAILURE_CATEGORIES'),
    constant('FIGMA_TOO_LARGE_FAILURE_REASONS'),
    constant('FIGMA_BUSY_FAILURE_REASONS'),
    constant('FIGMA_FETCH_STATUS_VALUES'),
    constant('FIGMA_SCOPE_FAILURE_STATUS_REASONS'),
    ...[
      'getFigmaFailureCategory', 'normalizeFigmaFetchStatus', 'getFigmaTrackedFileScanStatus',
      'isValidFigmaCurrentPagePackageScope', 'didFigmaPrePackageScanSucceed',
    ].map(name => extractTopLevelFunction(source, name)),
    'globalThis.rules = { getFigmaFailureCategory, getFigmaTrackedFileScanStatus, didFigmaPrePackageScanSucceed, '
      + 'isValidFigmaCurrentPagePackageScope, FIGMA_FETCH_STATUS_VALUES };',
  ].join('\n');
  const context = {
    getFigmaScanRetryAfterMs: () => null,
    hasFigmaRateLimitDiagnostic: () => false,
    figmaTrackedFileKeys: trackedFile => [trackedFile.key],
    normalizeStoredFigmaScopeId: value => (typeof value === 'string' && /^\d+:\d+$/.test(value) ? value : null),
  };
  vm.runInNewContext(code, context);
  return context.rules;
}

test('packaging accepts a Figma scan only when the file AND every image were read', () => {
  const { didFigmaPrePackageScanSucceed } = loadMainStatusRules();
  const tracked = [
    { key: 'KEY1', scopeMode: 'entire-file' },
    { key: 'KEY2', scopeMode: 'current-page', requestedPageId: '1:1' },
  ];
  const entry = (fileKey, overrides) => ({
    fileKey, primaryKey: fileKey, fileFetchStatus: 'success', assetFetchStatus: 'success',
    scopeMode: fileKey === 'KEY2' ? 'current-page' : 'entire-file', lockStatus: fileKey === 'KEY2' ? 'locked' : 'entire-file',
    lockedPageId: fileKey === 'KEY2' ? '1:1' : null, ...overrides,
  });
  assert.equal(didFigmaPrePackageScanSucceed({ scopeEntries: [entry('KEY1'), entry('KEY2')] }, tracked), true, 'complete scan passes');

  const values = ['success', 'failed', 'not-attempted', 'unknown', undefined, null];
  for (const fileFetchStatus of values) {
    for (const assetFetchStatus of values) {
      if (fileFetchStatus === 'success' && assetFetchStatus === 'success') continue;
      for (const key of ['KEY1', 'KEY2']) {
        const entries = [entry('KEY1'), entry('KEY2')].map(item => (
          item.fileKey === key ? { ...item, fileFetchStatus, assetFetchStatus } : item
        ));
        if (assetFetchStatus === undefined) entries.forEach(item => { if (item.fileKey === key) delete item.assetFetchStatus; });
        assert.equal(
          didFigmaPrePackageScanSucceed({ scopeEntries: entries }, tracked),
          false,
          `${key} file=${fileFetchStatus} asset=${assetFetchStatus} must block packaging`
        );
      }
    }
  }
});

test('row status is ready only for a complete read; failures are categorized honestly', () => {
  const { getFigmaFailureCategory, getFigmaTrackedFileScanStatus } = loadMainStatusRules();
  const locked = { scopeMode: 'current-page', lockStatus: 'locked' };
  assert.equal(getFigmaTrackedFileScanStatus({ ...locked, fileFetchStatus: 'success', assetFetchStatus: 'success' }), 'ready');
  assert.equal(getFigmaTrackedFileScanStatus({ ...locked, fileFetchStatus: 'success', assetFetchStatus: 'failed' }), 'incomplete');
  assert.equal(getFigmaTrackedFileScanStatus({ ...locked, fileFetchStatus: 'success', assetFetchStatus: 'not-attempted' }), 'incomplete');
  assert.equal(getFigmaTrackedFileScanStatus({ scopeMode: 'current-page', lockStatus: 'unresolved', fileFetchStatus: 'success', assetFetchStatus: 'not-attempted' }), 'blocked');
  assert.equal(getFigmaTrackedFileScanStatus({ scopeMode: 'entire-file', lockStatus: 'unresolved', fileFetchStatus: 'failed' }), 'blocked');
  assert.equal(getFigmaTrackedFileScanStatus({ scopeMode: 'entire-file', lockStatus: 'entire-file', fileFetchStatus: 'success', assetFetchStatus: 'success' }), 'ready');
  assert.equal(getFigmaTrackedFileScanStatus(null, false), 'pending');
  assert.equal(getFigmaTrackedFileScanStatus(null, true), 'scanning');
  assert.equal(getFigmaTrackedFileScanStatus({ failureCategory: 'connection' }, true), 'blocked');

  assert.equal(getFigmaFailureCategory({ fileFetchFailureReason: 'response-too-large' }), 'too-large');
  assert.equal(getFigmaFailureCategory({ fileFetchFailureReason: 'aggregate-limit' }), 'too-large');
  assert.equal(getFigmaFailureCategory({ fileFetchFailureReason: 'too-large' }), 'too-large');
  assert.equal(getFigmaFailureCategory({ fileFetchFailureReason: 'timeout' }), 'figma-busy');
  assert.equal(getFigmaFailureCategory({ fileFetchFailureReason: 'figma-busy' }), 'figma-busy');
  assert.equal(getFigmaFailureCategory({ fileFetchFailureReason: 'status-400' }), 'unknown');
  assert.equal(getFigmaFailureCategory({ statusReason: 'figma-current-page-file-fetch-failed', fileFetchFailureReason: 'response-too-large' }), 'too-large');
  assert.equal(getFigmaFailureCategory({ fileFetchStatus: 'success', assetFetchStatus: 'failed', assetFetchFailureReason: 'timeout' }), 'figma-busy');
  assert.equal(getFigmaFailureCategory({ fileFetchStatus: 'success', assetFetchStatus: 'failed', assetFetchFailureReason: 'incomplete' }), 'unknown');
  assert.equal(getFigmaFailureCategory({ fileFetchStatus: 'success', assetFetchStatus: 'failed', assetFetchFailureReason: 'rate-limited' }), 'rate-limited');
  assert.equal(getFigmaFailureCategory({ fileFetchStatus: 'success', assetFetchStatus: 'success' }), null);
});

test('the fetch status values are pinned and the Current Page check rejects every non-success image status', () => {
  const { isValidFigmaCurrentPagePackageScope, FIGMA_FETCH_STATUS_VALUES } = loadMainStatusRules();
  assert.deepEqual([...FIGMA_FETCH_STATUS_VALUES].sort(), ['failed', 'not-attempted', 'success', 'unknown']);
  const tracked = { key: 'KEY2', scopeMode: 'current-page', requestedPageId: '1:1' };
  const entry = assetFetchStatus => ({
    scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', fileFetchStatus: 'success', assetFetchStatus,
  });
  assert.equal(isValidFigmaCurrentPagePackageScope(tracked, entry('success')), true);
  for (const status of ['failed', 'not-attempted', 'unknown', undefined, null]) {
    assert.equal(isValidFigmaCurrentPagePackageScope(tracked, entry(status)), false, String(status));
  }
});

test('a prototype link keeps its own copy for any read failure', async () => {
  const { parser } = loadParserWithFetch(() => streamResponse({ chunks: ['{}'], headers: { 'content-length': String(3 * 1024 * MB) } }));
  const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', { ...CURRENT_PAGE, candidateSource: 'prototype-route' }));
  assert.equal(result.scope.fileFetchFailureReason, 'response-too-large');
  assert.match(result.scope.warning, /prototype link/);
});

test('a failed image map is not reported as "no exportable assets"', async () => {
  // The page's only image comes from a component defined on another page, so
  // there is an image ref but no image node on the locked page.
  const document = {
    document: {
      id: '0:0', type: 'DOCUMENT', children: [
        { id: '1:1', type: 'CANVAS', name: 'Page One', children: [{ id: '2:1', type: 'INSTANCE', name: 'Card', componentId: '9:1' }] },
        { id: '1:2', type: 'CANVAS', name: 'Components', children: [
          { id: '9:1', type: 'COMPONENT', name: 'Card', children: [
            { id: '9:2', type: 'RECTANGLE', name: 'Photo', fills: [{ type: 'IMAGE', imageRef: 'ref-component' }] },
          ] },
        ] },
      ],
    },
  };
  const { parser } = loadParserWithFetch(endpoint => (
    isDocumentRead(endpoint) ? jsonResponse(document) : jsonResponse({ err: 'down' }, 503)
  ));
  const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', CURRENT_PAGE));
  assert.equal(result.scope.assetFetchStatus, 'failed');
  assert.notEqual(result.scope.statusReason, 'figma-current-page-zero-image-refs');
  assert.match(result.scope.warning, /did not return every image|could not get every image/);
});
