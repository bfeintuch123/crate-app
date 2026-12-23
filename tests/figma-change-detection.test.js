'use strict';
// PR-2 "Figma request hygiene and change detection": /meta as the version
// source, no /me on scans, one token read per scan, stored scan state that
// skips unchanged complete files, changed-file pacing and low-seat rules.

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { Readable } = require('node:stream');

const { CrateSqliteStore } = require('../parsers/sqlite-store');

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
  let tokenReads = 0;
  const parser = new class extends FigmaParser {
    async getStoredToken() { tokenReads += 1; return 'token'; }
  }();
  return { parser, requests, tokenReads: () => tokenReads };
}

async function quietly(fn) {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
}

const DOCUMENT = {
  document: {
    id: '0:0', type: 'DOCUMENT', children: [
      { id: '1:1', type: 'CANVAS', name: 'Page One', children: [] },
    ],
  },
};
const META = { file: { name: 'Private Name', version: '42', last_touched_at: '2026-12-01T10:00:00Z' } };
const SCOPE = [{ key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' }];

// ---------- parser ----------

test('a scan reads /meta for the version, never /me or /metadata, and reads the token once', async () => {
  const { parser, requests, tokenReads } = loadParserWithFetch(endpoint => {
    if (endpoint === '/files/KEY1/meta') return jsonResponse(META);
    // PR-3b-3: Current Page reads only its page.
    if (endpoint === '/files/KEY1?ids=1%3A1') return jsonResponse(DOCUMENT);
    return jsonResponse({}, 404);
  });
  const result = await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: SCOPE }));
  assert.deepEqual(requests, ['/files/KEY1/meta', '/files/KEY1?ids=1%3A1']);
  assert.equal(tokenReads(), 1);
  assert.deepEqual(result.scopeEntries[0].changeToken, { source: 'meta', version: '42', touchedAt: '2026-12-01T10:00:00Z' });
  assert.equal(result.scopeEntries[0].readDecision, 'read');
  assert.equal(Number.isSafeInteger(result.scopeEntries[0].readDurationMs), true);
  assert.deepEqual(result.candidateDiagnostics.versionSourceCounts, { meta: 1 });
  assert.deepEqual(result.candidateDiagnostics.readDecisionCounts, { read: 1 });
});

test('an unchanged file answered by main is not read: only /meta is requested', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => (
    endpoint === '/files/KEY1/meta' ? jsonResponse(META) : jsonResponse({}, 500)
  ));
  const seen = [];
  const result = await quietly(() => parser.autoTrackScan({
    fileKeys: ['KEY1'],
    scopeEntries: SCOPE,
    decideFileRead: info => {
      seen.push(info);
      return {
        reason: 'unchanged',
        scopeEntry: {
          scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One',
          statusReason: null, warning: null, fileFetchStatus: 'success', assetFetchStatus: 'success',
        },
      };
    },
  }));
  assert.deepEqual(requests, ['/files/KEY1/meta'], 'no Tier 1 request for an unchanged file');
  assert.equal(seen[0].fileKey, 'KEY1');
  assert.equal(seen[0].primaryKey, 'KEY1');
  assert.deepEqual(seen[0].changeToken, { source: 'meta', version: '42', touchedAt: '2026-12-01T10:00:00Z' });
  assert.equal(result.files.length, 1, 'filesFound stays at least 1');
  assert.equal(result.scopeEntries[0].lockStatus, 'locked');
  assert.equal(result.scopeEntries[0].readDecision, 'unchanged');
  assert.deepEqual(result.candidateDiagnostics.readDecisionCounts, { unchanged: 1 });
});

// Route B r2 (§4 rule 2, Neon 3; #384 fix c1 MF-3): both fall back to
// depth=1 once, but only a 403 marks the token as lacking /meta; a 404 is
// the file's, not the token's.
test('a 403 or 404 on /meta falls back to depth=1 once; only the 403 marks /meta unavailable', async () => {
  for (const status of [403, 404]) {
    const { parser, requests } = loadParserWithFetch(endpoint => {
      if (endpoint === '/files/KEY1/meta') return jsonResponse({ err: 'no' }, status);
      if (endpoint === '/files/KEY1?depth=1') return jsonResponse({ name: 'N', version: '9', lastModified: '2026-12-01T09:00:00Z' });
      if (endpoint === '/files/KEY1?ids=1%3A1') return jsonResponse(DOCUMENT);
      return jsonResponse({}, 500);
    });
    const result = await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: SCOPE }));
    assert.deepEqual(requests, ['/files/KEY1/meta', '/files/KEY1?depth=1', '/files/KEY1?ids=1%3A1']);
    assert.equal(result.metaUnavailable, status === 403, `${status}: metaUnavailable`);
    assert.deepEqual(result.scopeEntries[0].changeToken, { source: 'depth1', version: '9', touchedAt: '2026-12-01T09:00:00Z' });
  }
});

test('a token known to lack /meta goes straight to depth=1', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint === '/files/KEY1?depth=1') return jsonResponse({ name: 'N', version: '9', lastModified: '2026-12-01T09:00:00Z' });
    if (endpoint === '/files/KEY1?ids=1%3A1') return jsonResponse(DOCUMENT);
    return jsonResponse({}, 500);
  });
  await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: SCOPE, noMeta: true }));
  assert.deepEqual(requests, ['/files/KEY1?depth=1', '/files/KEY1?ids=1%3A1']);
});

test('a 401 on /meta stops the scan with the auth error and no Tier 1 request', async () => {
  const { parser, requests } = loadParserWithFetch(() => jsonResponse({ err: 'bad token' }, 401));
  const result = await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1', 'KEY2'], scopeEntries: SCOPE }));
  assert.deepEqual(requests, ['/files/KEY1/meta']);
  assert.deepEqual(result.errors, [{ type: 'auth', message: 'Figma token invalid or not set' }]);
  assert.equal(result.files.length, 0);
});

test('a 429 on /meta never falls back and records the seat type', async () => {
  const { parser, requests } = loadParserWithFetch(() => jsonResponse({}, 429, { 'retry-after': '60', 'x-figma-rate-limit-type': 'low' }));
  const result = await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: SCOPE }));
  assert.deepEqual(requests, ['/files/KEY1/meta']);
  assert.equal(result.rateLimited, true);
  assert.equal(result.rateLimitType, 'low');
});

// ---------- main.js rules (pinned against the real source) ----------

function extractTopLevelFunction(source, name) {
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `main.js defines ${name}`);
  let depth = 0;
  let seenBody = false;
  for (let index = source.indexOf(') {', start) + 2; index < source.length; index++) {
    const char = source[index];
    if (char === '{') { depth++; seenBody = true; }
    if (char === '}') depth--;
    if (seenBody && depth === 0) return source.slice(start + 1, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function loadMainStateRules({ inventory = false, retired = false } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const constant = name => {
    const match = source.match(new RegExp(`\\nconst ${name} = [\\s\\S]*?;\\n`));
    assert.ok(match, `main.js defines ${name}`);
    return match[0];
  };
  const memoryAdapterStart = source.indexOf('\nconst figmaScanStateMemoryRows = new Map();');
  const memoryAdapterEnd = source.indexOf('\n};\n', memoryAdapterStart) + 4;
  assert.ok(memoryAdapterStart > 0 && memoryAdapterEnd > memoryAdapterStart);
  const factsStart = source.indexOf('// --- What Crate has heard of a linked file, and what it has of it ---');
  const factsEnd = source.indexOf('\nfunction normalizeFigmaScanStateRow(', factsStart);
  assert.ok(factsStart > 0 && factsEnd > factsStart);
  // How a click notes its reads is part of its handler.
  const clickStart = source.indexOf('const notePrePackageReads = ');
  const clickEnd = source.indexOf('\n        };\n', clickStart) + 11;
  assert.ok(clickStart > 0 && clickEnd > clickStart);
  const code = [
    "const FIGMA_SCOPE_CURRENT_PAGE = 'current-page';",
    "const FIGMA_SCOPE_ENTIRE_FILE = 'entire-file';",
    "const FIGMA_CONNECTION_STATUS_REASON = 'figma-connection-invalid';",
    ...['FIGMA_SCAN_STATE_MIN_PACE_MS', 'FIGMA_SCAN_STATE_MAX_PACE_MS', 'FIGMA_SCAN_STATE_NO_VERSION_BACKOFF_MS',
      'FIGMA_FETCH_STATUS_VALUES', 'FIGMA_TOO_LARGE_FAILURE_REASONS', 'FIGMA_BUSY_FAILURE_REASONS',
      'FIGMA_SCOPE_FAILURE_STATUS_REASONS', 'FIGMA_REFUSAL_COOLDOWN_MS', 'FIGMA_REFUSAL_REASONS',
      'FIGMA_MANIFEST_MAX_ITEMS', 'FIGMA_BACKGROUND_ROW_DECISIONS', 'FIGMA_LOCK_FIELDS'].map(constant),
    'const figmaWrittenReadSequences = new Map();',
    'const figmaPackageAssetChecks = new Map();',
    source.slice(factsStart, factsEnd),
    source.slice(memoryAdapterStart, memoryAdapterEnd),
    ...[
      'getFigmaScanStateStore', 'getFigmaScopeKey', 'normalizeFigmaChangeTokenForState', 'normalizeFigmaDocumentVersion',
      'figmaDocumentMatchesToken',
      'purgeFigmaScanStateForProject', 'purgeAllFigmaScanState', 'figmaChangeTokensMatch',
      'normalizeFigmaScanStateRow', 'readFigmaScanStateRow', 'figmaReadPaceMs', 'figmaStoredScopeEntryFromRow',
      'formatFigmaNextReadDelay', 'figmaRetryScopeEntry', 'createFigmaReadDecider', 'recordFigmaScanStateAfterRead',
      'clearFigmaAssetsCompleteForFileKeys', 'figmaScopeRank', 'normalizeFigmaFetchStatus',
      'normalizeFigmaFetchFailureReason', 'getFigmaTrackedFileScanStatus', 'figmaDeferredScopeEntry',
      'getFigmaFailureCategory', 'normalizeFigmaScanManifest',
      'chooseFigmaReadEntries', 'createFigmaScanStateRow', 'refuseOlderFigmaDocuments',
      'applyFigmaFirstImportEffects', 'getFigmaScanAssetIdentity', 'getFigmaAssetDedupKey', ...(inventory ? ['getFigmaInventoryScopes', 'compareFigmaInventory'] : []),
      // #384 fix c1 (R4): the status keeps a refused version check waiting.
      'hasFigmaVersionRefusal',
    ].map(name => extractTopLevelFunction(source, name)),
    'function noteClick(projectId, figmaScanResult, prePackageDecisions, current, succeeded) {',
    `const prePackageFencesCurrent = () => current; ${source.slice(clickStart, clickEnd)}`,
    'notePrePackageReads(true, succeeded); }',
    'globalThis.rules = { applyFigmaFirstImportEffects, noteClick, createFigmaReadDecider, recordFigmaScanStateAfterRead, clearFigmaAssetsCompleteForFileKeys, '
      + 'getFigmaScanStateStore, figmaChangeTokensMatch, getFigmaTrackedFileScanStatus, getFigmaScopeKey, getFigmaFailureCategory, '
      + 'readFigmaScanStateRow, normalizeFigmaScanManifest, purgeFigmaScanStateForProject, purgeAllFigmaScanState, '
      + 'figmaDocumentMatchesToken, figmaHeard, figmaContents, getFigmaHeard, getFigmaContents, hearFigmaCheck, hearFigmaDocument, '
      + 'compareFigmaVersions, reachesFigmaVersion, canReuseFigmaRead, judgeFigmaContents, hasUnprovenFigmaContents, noteFigmaCheck, beginFigmaReads, noteFigmaReads, '
      + 'markFigmaContentsUnproven, moveFigmaFacts, dropFigmaFacts, figmaPackageAssetChecks, showUnfinishedFigmaReads, '
      + 'refuseOlderFigmaDocuments, getFigmaInventoryScopes, compareFigmaInventory };',
  ].join('\n');
  const context = {
    store: undefined,
    structuredClone,
    console: { warn() {} },
    // A project here is only what these two rules say of it.
    hasEstablishedFigmaAssetBaseline: project => project.established,
    getFigmaInventoryScopes: entries => new Map(entries.map(entry => [entry.fileKey, entry])),
    compareFigmaInventory: project => ({ exact: new Set(project.exact) }),
    // The session's KEY1, and the entries that reach it.
    getProjectByIdFast: ({ failureCategory }) => ({ figmaSession: { trackedFiles: [{ key: 'KEY1', failureCategory }, { key: 'KEY2' }] } }),
    figmaTrackedFileKeys: file => [file.key],
    mergeFigmaScopeEntriesIntoSession: (project, entries) => entries,
    readExcludedPendingRecords: project => ({ records: project.excludedPendingFiles || [] }),
    getFigmaAssetManifests: () => ({}),
    isFigmaFirstImportEffectFenceCurrent: () => true,
    isActiveWatchingProject: () => true,
    getSupersededFigmaPrimaryKeys: (id, { superseded }) => new Set(superseded),
    retireMissingFigmaAutoRows: () => retired,
    sanitizeFigmaRendererIssue: String,
    sanitizeStoredFigmaSessionText: (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null),
    normalizeStoredFigmaScopeId: value => (typeof value === 'string' && /^\d+:\d+$/.test(value) ? value : null),
    require: () => ({ FigmaParser: { _normalizeFigmaFileKey: key => (typeof key === 'string' && /^[A-Za-z0-9]+$/.test(key) ? key : null) } }),
  };
  vm.runInNewContext(code, context);
  return context.rules;
}

const TRACKED = [{ key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' }];
const TOKEN = { source: 'meta', version: '42', touchedAt: '2026-12-01T10:00:00Z' };
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

function completeRead(rules, { now = T0, durationMs = 2000, assetFetchStatus = 'success', ingestionComplete = true, token = TOKEN, manifests = undefined, fileFetchStatus = 'success', documentVersion = token?.version, entry = {} } = {}) {
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now });
  assert.equal(decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: token }), null, 'manual always reads');
  decider.decisions.get('KEY1\0KEY1').documentVersion = documentVersion;
  return rules.recordFigmaScanStateAfterRead({
    projectId: 'P1',
    decisions: decider.decisions,
    ingestionComplete,
    now,
    manifests,
    scopeEntries: [{
      fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', readDurationMs: durationMs, changeToken: token,
      scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One',
      fileFetchStatus, assetFetchStatus, ...entry,
    }],
  });
}

test('an unchanged, complete file is skipped with its lock; any change or gap reads again', () => {
  const rules = loadMainStateRules();
  assert.equal(completeRead(rules), 1);
  const decide = (trigger, changeToken, now = T0 + 30_000, extra = {}) => rules.createFigmaReadDecider({
    projectId: 'P1', scanTrackedFiles: TRACKED, trigger, now, ...extra,
  }).decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken });

  const skip = decide('timer', { ...TOKEN });
  assert.equal(skip.reason, 'unchanged');
  assert.equal(skip.scopeEntry.lockStatus, 'locked');
  assert.equal(skip.scopeEntry.lockedPageId, '1:1');
  assert.equal(skip.scopeEntry.fileFetchStatus, 'success');
  assert.equal(skip.scopeEntry.assetFetchStatus, 'success');
  assert.equal(decide('initial', { ...TOKEN }).reason, 'unchanged', 'state survives a new watch session');
  assert.equal(decide('manual', { ...TOKEN }), null, 'Scan Now always reads');

  // version same but last_touched_at changed: a change (paced within the window)
  const touched = decide('timer', { ...TOKEN, touchedAt: '2026-12-01T11:00:00Z' });
  assert.equal(touched.reason, 'paced');
  assert.equal(touched.scopeEntry.readDeferredUntil, T0 + 60_000);
  assert.notEqual(touched.scopeEntry.assetFetchStatus, 'success', 'a waiting file is never complete');
  // same values from a different source: treated as changed
  assert.equal(decide('timer', { ...TOKEN, source: 'depth1' }).reason, 'paced');
  // after the pace window a changed file is read
  assert.equal(decide('timer', { ...TOKEN, version: '43' }, T0 + 61_000), null);
  assert.equal(rules.figmaChangeTokensMatch(TOKEN, { ...TOKEN, version: '43' }), false);
});

test('pacing is max(60 s, 5 x the last read), capped at 15 min', () => {
  for (const [durationMs, expected] of [[1000, 60_000], [30_000, 150_000], [600_000, 900_000]]) {
    const rules = loadMainStateRules();
    completeRead(rules, { durationMs });
    const decision = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 1 })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN, version: '43' } });
    assert.equal(decision.scopeEntry.readDeferredUntil, T0 + expected, `duration ${durationMs}`);
  }
});

test('incomplete images or downloads are never skipped', () => {
  for (const options of [{ assetFetchStatus: 'failed' }, { ingestionComplete: false }]) {
    const rules = loadMainStateRules();
    completeRead(rules, options);
    const decision = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 61_000 })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN } });
    assert.equal(decision, null, JSON.stringify(options));
  }
});

test('a low seat never reads on a timer, and Scan Now still reads', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  const changed = { ...TOKEN, version: '43' };
  const timer = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', rateLimitType: 'low', now: T0 + 3_600_000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: changed });
  assert.equal(timer.reason, 'low-seat');
  assert.match(timer.scopeEntry.warning, /Scan Now/);
  const manual = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', rateLimitType: 'low', now: T0 + 3_600_000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: changed });
  assert.equal(manual, null);
});

test('with no version at all, a complete file rescans no sooner than 5 min', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  const at = now => rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: null });
  assert.equal(at(T0 + 120_000).reason, 'no-version-backoff');
  assert.equal(at(T0 + 301_000), null);
});

test('a state write is fenced: a row changed since the decision is not overwritten', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 + 100 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN, version: '50' } });
  // Another writer updates the row in between.
  completeRead(rules, { now: T0 + 200, token: { ...TOKEN, version: '51' } });
  const written = rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now: T0 + 300,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: { ...TOKEN, version: '50' },
      scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', fileFetchStatus: 'success', assetFetchStatus: 'success' }],
  });
  assert.equal(written, 0);
  const row = rules.getFigmaScanStateStore().getFigmaScanState('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0]));
  assert.equal(row.changeToken.version, '51');
});

test('a failed read clears both flags, and removing a Figma asset clears assetsComplete', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  const scopeKey = rules.getFigmaScopeKey(TRACKED[0]);
  assert.equal(rules.clearFigmaAssetsCompleteForFileKeys('P1', ['KEY1']), 1);
  let row = rules.getFigmaScanStateStore().getFigmaScanState('P1', 'KEY1', scopeKey);
  assert.equal(row.documentComplete, true);
  assert.equal(row.assetsComplete, false);

  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 + 1000 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now: T0 + 2000,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN,
      scopeMode: 'current-page', lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'response-too-large',
      assetFetchStatus: 'not-attempted' }],
  });
  row = rules.getFigmaScanStateStore().getFigmaScanState('P1', 'KEY1', scopeKey);
  assert.equal(row.documentComplete, false);
  assert.equal(row.assetsComplete, false);
  assert.equal(row.fileFetchFailureReason, 'response-too-large');
});

test('a fallback candidate is left out while the resolved candidate is unchanged', () => {
  const rules = loadMainStateRules();
  const tracked = [
    { key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
    { key: 'ALT2', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
  ];
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: tracked, trigger: 'manual', now: T0 });
  decider.decide({ fileKey: 'ALT2', primaryKey: 'KEY1', changeToken: TOKEN });
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now: T0,
    scopeEntries: [{ fileKey: 'ALT2', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN,
      scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', fileFetchStatus: 'success', assetFetchStatus: 'success' }],
  });
  const timer = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: tracked, trigger: 'timer', now: T0 + 1000 });
  const allChangeTokens = { KEY1: { ...TOKEN, version: '1' }, ALT2: TOKEN };
  assert.equal(JSON.stringify(timer.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: allChangeTokens.KEY1, allChangeTokens })), '{"omit":true,"reason":"unchanged"}');
  assert.equal(timer.decide({ fileKey: 'ALT2', primaryKey: 'KEY1', changeToken: TOKEN, allChangeTokens }).reason, 'unchanged');
});

test('a waiting row is never Ready', () => {
  const { getFigmaTrackedFileScanStatus } = loadMainStateRules();
  const base = { scopeMode: 'current-page', lockStatus: 'locked', fileFetchStatus: 'success', assetFetchStatus: 'not-attempted' };
  assert.equal(getFigmaTrackedFileScanStatus({ ...base, readDeferredReason: 'paced' }), 'waiting');
  assert.equal(getFigmaTrackedFileScanStatus({ ...base, readDeferredReason: 'low-seat' }), 'waiting');
  assert.equal(getFigmaTrackedFileScanStatus({ ...base, fileFetchStatus: 'failed', readDeferredReason: 'paced' }), 'blocked');
});

test('only contents that are proven current show Ready', () => {
  const { getFigmaTrackedFileScanStatus } = loadMainStateRules();
  const base = { scopeMode: 'current-page', lockStatus: 'locked', fileFetchStatus: 'success', assetFetchStatus: 'success' };
  const shown = (entry, ...verdicts) => verdicts.map(verdict => getFigmaTrackedFileScanStatus({ ...base, ...entry }, false, verdict));
  assert.deepEqual(shown({}, 'current', null, 'edited', 'unverified'), ['ready', 'ready', 'waiting', 'pending']);
  // Missing photos are the reason to show, unless the file was edited since.
  assert.deepEqual(shown({ assetFetchStatus: 'failed' }, 'current', null, 'edited', 'unverified'), ['incomplete', 'incomplete', 'waiting', 'incomplete']);
  for (const entry of [{ fileFetchStatus: 'failed' }, { lockStatus: 'unresolved' }, { failureCategory: 'connection' }, { failureCategory: 'rate-limited' }]) {
    assert.deepEqual(shown(entry, 'current', 'edited', 'unverified'), ['blocked', 'blocked', 'blocked'], JSON.stringify(entry));
  }
});

// #384 fix c1 (R4, Bryant's shared default; mutant M-R4-a): a deferred file
// with no completed read is "Not scanned" ('pending'), not "Changed"; a
// refused version check keeps 'waiting' so it still shows "Version not
// checked"; a file read before stays 'waiting'.
test('a deferred file never read is pending; a refused version check and a file read before stay waiting', () => {
  const { getFigmaTrackedFileScanStatus } = loadMainStateRules();
  const base = { scopeMode: 'current-page', lockStatus: 'pending', assetFetchStatus: 'not-attempted' };
  for (const readDeferredReason of ['low-seat', 'paced']) {
    for (const fileFetchStatus of ['not-attempted', null, undefined]) {
      assert.equal(getFigmaTrackedFileScanStatus({ ...base, fileFetchStatus, readDeferredReason }), 'pending',
        `${readDeferredReason}, ${fileFetchStatus}: never read`);
    }
    assert.equal(getFigmaTrackedFileScanStatus({ ...base, fileFetchStatus: 'not-attempted', readDeferredReason, versionCheckRefused: true }), 'waiting',
      `${readDeferredReason}: a refused version check`);
    assert.equal(getFigmaTrackedFileScanStatus({ ...base, lockStatus: 'locked', fileFetchStatus: 'success', readDeferredReason }), 'waiting',
      `${readDeferredReason}: read before`);
  }
});

// ---------- SQLite table ----------

test('CrateSqliteStore keeps figma_scan_state rows by project, file and scope, and purges them', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-state-'));
  fs.chmodSync(dir, 0o700);
  const userData = fs.realpathSync.native(dir);
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const defaults = { projects: [], settings: {}, usage: { packagesThisMonth: 0, resetDate: '2026-12-01' } };
  let sqlite = new CrateSqliteStore({ userDataRealPath: userData, defaults });
  const row = scope => ({ projectId: 'P1', primaryKey: 'KEY1', scopeKey: scope, documentComplete: true, updatedAt: 5 });
  sqlite.putFigmaScanState(row('current-page|page=1:1|node='));
  sqlite.putFigmaScanState(row('entire-file|page=|node='));
  sqlite.putFigmaScanState({ ...row('entire-file|page=|node='), projectId: 'P2' });
  sqlite.close();

  sqlite = new CrateSqliteStore({ userDataRealPath: userData, defaults });
  t.after(() => sqlite.close());
  assert.equal(sqlite.getFigmaScanState('P1', 'KEY1', 'current-page|page=1:1|node=').documentComplete, true, 'rows survive a restart');
  assert.equal(sqlite.listFigmaScanState('P1').length, 2);
  assert.equal(sqlite.getFigmaScanState('P1', 'KEY1', 'missing'), null);
  assert.equal(sqlite.deleteFigmaScanStateForProject('P1'), 2);
  assert.equal(sqlite.listFigmaScanState('P2').length, 1);
  assert.equal(sqlite.deleteAllFigmaScanState(), 1);
  assert.throws(() => sqlite.putFigmaScanState({ projectId: 'P1' }), /needs a project/);
  const stored = fs.readFileSync(path.join(userData, 'crate-state.sqlite')).toString('latin1');
  assert.equal(stored.includes('token'), false);
});

// ---------- correction round 1 (Neon B2, B3, N4; N1, N2) ----------

test('a low seat never reads on a timer even before the first read (no stored row)', () => {
  const rules = loadMainStateRules();
  for (const trigger of ['timer', 'initial']) {
    const decision = rules.createFigmaReadDecider({ projectId: 'P9', scanTrackedFiles: TRACKED, trigger, rateLimitType: 'low', now: T0 })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
    assert.equal(decision.reason, 'low-seat', trigger);
    assert.equal(decision.scopeEntry.fileFetchStatus, 'not-attempted');
    assert.equal(decision.scopeEntry.readDeferredReason, 'low-seat');
    // #384 fix c1 (R4): never read, so "Not scanned", not "Changed".
    assert.equal(rules.getFigmaTrackedFileScanStatus(decision.scopeEntry), 'pending');
  }
  assert.equal(rules.createFigmaReadDecider({ projectId: 'P9', scanTrackedFiles: TRACKED, trigger: 'manual', rateLimitType: 'low', now: T0 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN }), null);
});

test('while the resolved candidate waits, a fallback candidate is never read and never overwrites the row', () => {
  const rules = loadMainStateRules();
  const tracked = [
    { key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
    { key: 'ALT2', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
  ];
  const first = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: tracked, trigger: 'manual', now: T0 });
  first.decide({ fileKey: 'ALT2', primaryKey: 'KEY1', changeToken: TOKEN });
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: first.decisions, ingestionComplete: true, now: T0,
    scopeEntries: [{ fileKey: 'ALT2', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN,
      scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', fileFetchStatus: 'success', assetFetchStatus: 'success' }],
  });
  const changed = { ...TOKEN, version: '99' };
  for (const [trigger, rateLimitType, reason] of [['timer', null, 'paced'], ['timer', 'low', 'low-seat']]) {
    const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: tracked, trigger, rateLimitType, now: T0 + 1000 });
    const allChangeTokens = { KEY1: TOKEN, ALT2: changed };
    const primary = decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN, allChangeTokens });
    assert.equal(JSON.stringify(primary), `{"omit":true,"reason":"${reason}"}`);
    assert.equal(decider.decide({ fileKey: 'ALT2', primaryKey: 'KEY1', changeToken: changed, allChangeTokens }).reason, reason);
  }
  const row = rules.getFigmaScanStateStore().getFigmaScanState('P1', 'KEY1', rules.getFigmaScopeKey(tracked[0]));
  assert.equal(row.resolvedKey, 'ALT2');
  assert.equal(row.documentComplete, true);
});

test('a waiting file drops an empty-page note and an expired rate limit, and reads as "changed"', () => {
  const rules = loadMainStateRules();
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now: T0,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, scopeMode: 'current-page',
      lockStatus: 'locked', lockedPageId: '1:1', statusReason: 'figma-current-page-zero-image-refs',
      warning: 'Current Page Only resolved the page, but Crate found no exportable image assets on that page.',
      fileFetchStatus: 'success', assetFetchStatus: 'success' }],
  });
  const paced = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 1000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN, version: '43' } });
  assert.equal(paced.scopeEntry.statusReason, null);
  assert.equal(rules.getFigmaFailureCategory(paced.scopeEntry), 'figma-changed');
  assert.equal(paced.scopeEntry.lockStatus, 'locked');
});

test('a 401 on any request reads as a rejected token, and team discovery keeps the change token', async () => {
  const { parser } = loadParserWithFetch(endpoint => {
    if (endpoint === '/files/KEY1/meta') return jsonResponse({}, 500);
    if (endpoint === '/files/KEY1') return jsonResponse({}, 401);
    return jsonResponse({}, 404);
  });
  const result = await quietly(() => parser.extractAssetsFromFileKey('KEY1', null));
  assert.equal(result.scope.fileFetchFailureReason, 'invalid-token');

  const team = loadParserWithFetch(endpoint => {
    if (endpoint === '/teams/T1') return jsonResponse({}, 401);
    return jsonResponse({}, 404);
  });
  const teamResult = await quietly(() => team.parser.autoTrackScan({ teamIds: ['T1', 'T2'], fileKeys: [] }));
  assert.deepEqual(team.requests, ['/teams/T1']);
  assert.deepEqual(teamResult.errors, [{ type: 'auth', message: 'Figma token invalid or not set' }]);

  const both = loadParserWithFetch(endpoint => {
    if (endpoint === '/teams/T1') return jsonResponse({ name: 'Team' });
    if (endpoint === '/teams/T1/projects') return jsonResponse({ projects: [{ id: 'PR1', name: 'P' }] });
    if (endpoint === '/projects/PR1/files') return jsonResponse({ files: [{ key: 'KEY1', name: 'F', last_modified: new Date().toISOString() }] });
    if (endpoint === '/files/KEY1/meta') return jsonResponse(META);
    return jsonResponse({}, 500);
  });
  const seen = [];
  await quietly(() => both.parser.autoTrackScan({
    teamIds: ['T1'], fileKeys: ['KEY1'], scopeEntries: SCOPE,
    decideFileRead: info => { seen.push(info.changeToken); return { omit: true }; },
  }));
  assert.deepEqual(seen[0], { source: 'meta', version: '42', touchedAt: '2026-12-01T10:00:00Z' });
});

// ---------- correction round 1 (Fable B1, B3, N1) ----------

test('an unchanged but unfinished file waits with its honest status, and a stored 429 is never replayed', () => {
  const rules = loadMainStateRules();
  completeRead(rules, { assetFetchStatus: 'failed' });
  const retry = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 1000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN } });
  assert.equal(retry.reason, 'retry-paced');
  assert.equal(retry.scopeEntry.readDeferredReason ?? null, null);
  assert.equal(rules.getFigmaTrackedFileScanStatus(retry.scopeEntry), 'incomplete');
  const noToken = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 1000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: null });
  assert.equal(noToken.reason, 'retry-paced', 'no token is no evidence of a change');

  const limited = loadMainStateRules();
  const decider = limited.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  limited.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: false, now: T0,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, scopeMode: 'current-page',
      lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'rate-limited', assetFetchStatus: 'not-attempted' }],
  });
  for (const rateLimitType of [null, 'low']) {
    const entry = limited.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', rateLimitType, now: T0 + 1000 })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN }).scopeEntry;
    assert.notEqual(entry.fileFetchFailureReason, 'rate-limited', String(rateLimitType));
    assert.notEqual(limited.getFigmaFailureCategory(entry), 'rate-limited', String(rateLimitType));
  }
});

test('the wait note gives a delay, never a clock time the log redaction would hide', () => {
  const rules = loadMainStateRules();
  completeRead(rules, { durationMs: 30_000 });
  const paced = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 1000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN, version: '43' } });
  assert.equal(paced.scopeEntry.warning, 'Figma file changed. Crate reads it again within 3 min.');
  assert.equal(/\d:\d/.test(paced.scopeEntry.warning), false);
});

// ---------- PR-2 round-2 follow-ups ----------

test('cleared assetsComplete never reads as Ready; a stored 429 on a low seat asks for Scan Now; a lost connection is Blocked', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  rules.clearFigmaAssetsCompleteForFileKeys('P1', ['KEY1']);
  for (const rateLimitType of [null, 'low']) {
    const decision = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', rateLimitType, now: T0 + 1000 })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
    assert.notEqual(rules.getFigmaTrackedFileScanStatus(decision.scopeEntry), 'ready', String(rateLimitType));
    assert.notEqual(decision.scopeEntry.assetFetchStatus, 'success', String(rateLimitType));
  }

  const limited = loadMainStateRules();
  const decider = limited.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  limited.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: false, now: T0,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, scopeMode: 'current-page',
      lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'rate-limited', assetFetchStatus: 'not-attempted' }],
  });
  const low = limited.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', rateLimitType: 'low', now: T0 + 3_600_000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  assert.equal(low.reason, 'low-seat');
  assert.match(low.scopeEntry.warning, /Scan Now/);

  const waiting = { scopeMode: 'current-page', lockStatus: 'locked', fileFetchStatus: 'success', assetFetchStatus: 'not-attempted', readDeferredReason: 'paced' };
  assert.equal(rules.getFigmaTrackedFileScanStatus({ ...waiting, failureCategory: 'connection' }), 'blocked');
  assert.equal(rules.getFigmaTrackedFileScanStatus({ ...waiting, failureCategory: 'rate-limited' }), 'blocked');
});

test('a low seat timer never falls back to depth=1, and a 401 reason survives the diagnostic counts', async () => {
  const { parser, requests } = loadParserWithFetch(endpoint => (endpoint === '/files/KEY1/meta' ? jsonResponse({}, 403) : jsonResponse({}, 500)));
  await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: SCOPE, noDepthFallback: true,
    decideFileRead: () => ({ omit: true }) }));
  assert.equal(requests.includes('/files/KEY1?depth=1'), false);

  const revoked = loadParserWithFetch(endpoint => {
    if (endpoint === '/files/KEY1/meta') return jsonResponse({}, 500);
    if (endpoint === '/files/KEY1') return jsonResponse({}, 401);
    return jsonResponse({}, 404);
  });
  const result = await quietly(() => revoked.parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: SCOPE }));
  assert.deepEqual(result.candidateDiagnostics.fileFetchFailureReasonCounts, { 'invalid-token': 1 });
});

// ---------- PR-3b: refusal cooldown and candidate keys ----------

test('a file Figma refused as too large is not read again for 15 minutes, except by Scan Now', () => {
  const rules = loadMainStateRules();
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now: T0,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, readDurationMs: 200,
      scopeMode: 'current-page', lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'too-large',
      warning: 'This Figma file is too large for Crate to read right now.', assetFetchStatus: 'not-attempted' }],
  });
  const at = (now, trigger = 'timer', token = { ...TOKEN, version: '43' }) => rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger, now })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: token });
  const waiting = at(T0 + 5 * 60 * 1000);
  assert.equal(waiting.reason, 'refused-cooldown');
  assert.equal(waiting.scopeEntry.fileFetchFailureReason, 'too-large', 'the honest too-large status stays');
  assert.equal(at(T0 + 5 * 60 * 1000, 'manual'), null);
  assert.equal(at(T0 + 16 * 60 * 1000), null);
});

test('once a candidate key reads and locks, later candidate keys of the same file are not read', async () => {
  const doc = { document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children: [] }] } };
  const scopes = [
    { key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
    { key: 'ALT2', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
  ];
  const ok = loadParserWithFetch(endpoint => (endpoint.endsWith('/meta') ? jsonResponse(META) : jsonResponse(doc)));
  // PR-3b-3: a Current Page document read is a page read (?ids=).
  const readsDocument = (requests, key) => requests.some(endpoint => endpoint === `/files/${key}` || endpoint.startsWith(`/files/${key}?ids=`));
  await quietly(() => ok.parser.autoTrackScan({ fileKeys: ['KEY1', 'ALT2'], scopeEntries: scopes }));
  assert.equal(readsDocument(ok.requests, 'KEY1'), true);
  assert.equal(readsDocument(ok.requests, 'ALT2'), false);

  const fallback = loadParserWithFetch(endpoint => {
    if (endpoint.endsWith('/meta')) return jsonResponse(META);
    if (endpoint === '/files/KEY1' || endpoint.startsWith('/files/KEY1?ids=')) return jsonResponse({}, 404);
    return jsonResponse(doc);
  });
  await quietly(() => fallback.parser.autoTrackScan({ fileKeys: ['KEY1', 'ALT2'], scopeEntries: scopes }));
  assert.equal(readsDocument(fallback.requests, 'ALT2'), true, 'a failed candidate falls through to the next');
});

test('the refusal cooldown also holds for the read fuse and for initial scans; a link change still reads', () => {
  const rules = loadMainStateRules();
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now: T0,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, scopeMode: 'current-page',
      lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'response-too-large', assetFetchStatus: 'not-attempted' }],
  });
  for (const [trigger, rateLimitType, expected] of [['initial', null, 'refused-cooldown'], ['timer', 'low', 'refused-cooldown']]) {
    const decision = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger, rateLimitType, now: T0 + 60000 })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN, version: '50' } });
    assert.equal(decision.reason, expected, `${trigger} ${rateLimitType}`);
    assert.equal(decision.scopeEntry.fileFetchFailureReason, 'response-too-large');
  }
  assert.equal(rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'link-change', now: T0 + 60000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN }), null);
});

test('a Current Page candidate that reads but cannot lock its page falls through to the next candidate', async () => {
  const otherPage = { document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '5:5', type: 'CANVAS', name: 'Other', children: [] }] } };
  const lockedPage = { document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '1:1', type: 'CANVAS', name: 'P', children: [] }] } };
  const scopes = [
    { key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
    { key: 'ALT2', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
  ];
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint.endsWith('/meta')) return jsonResponse(META);
    return jsonResponse(endpoint === '/files/KEY1' || endpoint.startsWith('/files/KEY1?ids=') ? otherPage : lockedPage);
  });
  const result = await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1', 'ALT2'], scopeEntries: scopes }));
  assert.equal(requests.includes('/files/ALT2?ids=1%3A1'), true);
  assert.equal(result.scopeEntries.find(entry => entry.fileKey === 'ALT2').lockStatus, 'locked');
});

test('a later successful read clears the refusal, and a refusal in the future does not extend the wait', () => {
  const rules = loadMainStateRules();
  const record = (now, entry) => {
    const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now });
    decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
    rules.recordFigmaScanStateAfterRead({ projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now,
      scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, scopeMode: 'current-page', ...entry }] });
  };
  record(T0, { lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'too-large', assetFetchStatus: 'not-attempted' });
  record(T0 + 1000, { lockStatus: 'locked', lockedPageId: '1:1', fileFetchStatus: 'success', assetFetchStatus: 'success' });
  const after = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 2000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  assert.equal(after.reason, 'unchanged', 'the refusal was cleared by the successful read');

  const future = loadMainStateRules();
  const decider = future.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 + 3_600_000 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  future.recordFigmaScanStateAfterRead({ projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now: T0 + 3_600_000,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, scopeMode: 'current-page',
      lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'too-large', assetFetchStatus: 'not-attempted' }] });
  const clockBack = future.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN, version: '60' } });
  assert.notEqual(clockBack && clockBack.reason, 'refused-cooldown');
});

test('a failed Entire File candidate does not stop the next candidate', async () => {
  const doc = { document: { id: '0:0', type: 'DOCUMENT', children: [] } };
  const scopes = [
    { key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'entire-file' },
    { key: 'ALT2', primaryKey: 'KEY1', scopeMode: 'entire-file' },
  ];
  const { parser, requests } = loadParserWithFetch(endpoint => {
    if (endpoint.endsWith('/meta')) return jsonResponse(META);
    if (endpoint === '/files/KEY1') return jsonResponse({}, 500);
    return jsonResponse(doc);
  });
  await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1', 'ALT2'], scopeEntries: scopes }));
  assert.equal(requests.includes('/files/ALT2'), true);
});

// ---------- PR-3b-2: #370 follow-ups ----------

const TWO_CANDIDATES = [
  { key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
  { key: 'KEY2', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' },
];

function recordCandidates(rules, entries, now = T0) {
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TWO_CANDIDATES, trigger: 'manual', now });
  for (const entry of entries) decider.decide({ fileKey: entry.fileKey, primaryKey: 'KEY1', changeToken: TOKEN });
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, now,
    scopeEntries: entries.map(entry => ({ primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, readDurationMs: 100,
      scopeMode: 'current-page', lockStatus: 'unresolved', assetFetchStatus: 'not-attempted', ...entry })),
  });
}

test('a refusal on a later candidate key is remembered when the first failed otherwise (Fable L2)', () => {
  const changed = { ...TOKEN, version: '43' };
  const at = (rules, fileKey, now) => rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TWO_CANDIDATES, trigger: 'timer', now })
    .decide({ fileKey, primaryKey: 'KEY1', changeToken: changed, allChangeTokens: { KEY1: changed, KEY2: changed } });
  for (const order of [['file-not-found', 'too-large'], ['too-large', 'file-not-found'], ['response-too-large', 'timeout']]) {
    const rules = loadMainStateRules();
    recordCandidates(rules, [
      { fileKey: 'KEY1', fileFetchStatus: 'failed', fileFetchFailureReason: order[0] },
      { fileKey: 'KEY2', fileFetchStatus: 'failed', fileFetchFailureReason: order[1] },
    ]);
    const row = rules.getFigmaScanStateStore().getFigmaScanState('P1', 'KEY1', rules.getFigmaScopeKey(TWO_CANDIDATES[0]));
    assert.equal(Number.isSafeInteger(row.refusedAt), true, order.join(' then '));
    assert.ok(['too-large', 'response-too-large'].includes(row.fileFetchFailureReason), 'the refusal is the stored status');
    // Two minutes later a timer scan waits for both keys.
    const waiting = at(rules, row.resolvedKey, T0 + 2 * 60 * 1000);
    assert.equal(waiting && waiting.reason, 'refused-cooldown', order.join(' then '));
    const other = at(rules, row.resolvedKey === 'KEY1' ? 'KEY2' : 'KEY1', T0 + 2 * 60 * 1000);
    assert.equal(other && other.omit, true);
  }
  // A candidate that read the file wins: no cooldown for a file that reads.
  const rules = loadMainStateRules();
  recordCandidates(rules, [
    { fileKey: 'KEY1', fileFetchStatus: 'failed', fileFetchFailureReason: 'too-large' },
    { fileKey: 'KEY2', fileFetchStatus: 'success', lockStatus: 'locked', lockedPageId: '1:1', assetFetchStatus: 'success' },
  ]);
  const row = rules.getFigmaScanStateStore().getFigmaScanState('P1', 'KEY1', rules.getFigmaScopeKey(TWO_CANDIDATES[0]));
  assert.equal(row.refusedAt, null);
  assert.equal(row.fileFetchStatus, 'success');
});

test('the low-seat note says "updated" only when the stored row changed (M17)', () => {
  const rules = loadMainStateRules();
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 });
  decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: TOKEN });
  // An unchanged row whose only result is a rate limit reaches the low-seat note.
  rules.recordFigmaScanStateAfterRead({
    projectId: 'P1', decisions: decider.decisions, ingestionComplete: false, now: T0,
    scopeEntries: [{ fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', changeToken: TOKEN, scopeMode: 'current-page',
      lockStatus: 'unresolved', fileFetchStatus: 'failed', fileFetchFailureReason: 'rate-limited', assetFetchStatus: 'not-attempted' }],
  });
  const lowSeat = (token) => rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', rateLimitType: 'low', now: T0 + 3_600_000 })
    .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: token });
  const unchanged = lowSeat(TOKEN);
  assert.equal(unchanged.reason, 'low-seat');
  assert.doesNotMatch(unchanged.scopeEntry.warning, /updated/);
  const changed = lowSeat({ ...TOKEN, version: '43' });
  assert.equal(changed.reason, 'low-seat');
  assert.match(changed.scopeEntry.warning, /Figma file updated/);
});

// ---------- PR-3b-3 acceptance ----------

test('a version that changes on every poll causes at most one read per pacing interval', () => {
  const rules = loadMainStateRules();
  completeRead(rules, { now: T0, durationMs: 2000 });
  const readAt = [];
  // Polls every 20 s for 200 s; the file changes before every poll.
  for (let poll = 1; poll <= 10; poll++) {
    const now = T0 + poll * 20_000;
    const token = { ...TOKEN, version: String(100 + poll) };
    const decision = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: token });
    if (decision === null) {
      readAt.push(now - T0);
      completeRead(rules, { now, token, durationMs: 2000 });
    } else {
      assert.equal(decision.reason, 'paced', `poll ${poll}`);
    }
  }
  assert.deepEqual(readAt, [60_000, 120_000, 180_000], 'one read per 60 s interval, never one per poll');
});

// ---------- PR-4: the persisted manifest ----------

// Values from the vm context have that context's prototypes.
const plain = value => JSON.parse(JSON.stringify(value));

test('a completed read stores its manifest of ids only; anything unreadable stores none (PR-4)', () => {
  const row = rules => plain(rules.readFigmaScanStateRow('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0])));
  {
    const rules = loadMainStateRules();
    completeRead(rules, { manifests: { KEY1: [['r', 'a1b2c3'], ['n', '12:34'], ['n', 'I1:2;3:4']], OTHER: [['r', 'zz']] } });
    assert.deepEqual(row(rules).manifest, { items: [['r', 'a1b2c3'], ['n', '12:34'], ['n', 'I1:2;3:4']] }, 'its own file only');
  }
  {
    const rules = loadMainStateRules();
    completeRead(rules, { manifests: { OTHER: [['r', 'zz']] } });
    assert.deepEqual(row(rules).manifest, { items: [] }, 'a read that found nothing');
  }
  for (const [name, options] of Object.entries({
    'no manifests (a rate-limited read)': { manifests: null },
    'a document read that did not finish': { manifests: { KEY1: [['r', 'a1']] }, fileFetchStatus: 'failed' },
    'a URL instead of an id': { manifests: { KEY1: [['r', 'a1'], ['r', 'https://cdn.figma.example/x.png?sig=1']] } },
    'a name instead of an id': { manifests: { KEY1: [['n', 'Hero Image']] } },
    'an unknown kind': { manifests: { KEY1: [['x', 'a1']] } },
    'an id that is too long': { manifests: { KEY1: [['r', 'a'.repeat(257)]] } },
  })) {
    const rules = loadMainStateRules();
    completeRead(rules, options);
    assert.equal(row(rules).manifest, null, name);
  }
  const rules = loadMainStateRules();
  assert.equal(rules.normalizeFigmaScanManifest({ items: Array.from({ length: 1_500_001 }, () => ['r', 'a']) }), null, 'over the item cap');
  assert.equal(rules.normalizeFigmaScanManifest({ items: 'r:a' }), null);
  assert.equal(rules.normalizeFigmaScanManifest(null), null);
});

// ---------- Background checks and what Crate has of a file ----------

// Package read 43 from a kept document. The saved row stays at 42.
const VERIFIED = { ...TOKEN, version: '43', touchedAt: '2026-12-01T11:00:00Z' };
// Notes a finished read or click: its check first, then what it found.
function noteRead(rules, { fileKey = 'KEY1', token = VERIFIED, projectId = 'P1', documentVersion = token?.version, tracked = TRACKED[0],
  readDecision = 'reused', ingestionComplete = true, holds = () => true, checks, entry = {}, now = T0 + 1000, note = rules.noteFigmaReads } = {}) {
  const decision = { scopeKey: rules.getFigmaScopeKey(tracked), changeToken: token };
  rules.noteFigmaCheck(projectId, fileKey, decision, null);
  Object.assign(decision, { documentVersion });
  const scopeEntries = [{
    fileKey, primaryKey: 'KEY1', readDecision, changeToken: token, scopeMode: 'current-page',
    lockStatus: 'locked', lockedPageId: '1:9', lockedPageName: 'Page Nine',
    fileFetchStatus: 'success', assetFetchStatus: 'success', ...entry,
  }];
  if (documentVersion) rules.hearFigmaDocument(projectId, fileKey, documentVersion);
  const decisions = new Map([['KEY1\0' + fileKey, decision]]);
  rules.beginFigmaReads(projectId, scopeEntries, decisions);
  return note({ projectId, scopeEntries, decisions, ingestionComplete, holds, checks, now });
}
const checker = (rules, { tracked = TRACKED, projectId = 'P1', ...options } = {}) => rules.createFigmaReadDecider({
  projectId, scanTrackedFiles: tracked, trigger: 'timer', background: true, now: T0 + 60_000,
  project: { id: projectId, established: true, exact: ['KEY1'] }, ...options,
});
const see = (decider, changeToken, extra = {}) => decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken, ...extra });

const at = minutes => new Date(Date.UTC(2026, 11, 1, 11, minutes)).toISOString();
const verdict = (rules, projectId = 'P1', key = 'KEY1') => rules.judgeFigmaContents(projectId, rules.getFigmaContents(projectId, key));

// Every way a file can answer after a read of version 43, and what the photos
// and exports of that read then are.
test('an answer makes a read old, leaves it current or leaves it open', () => {
  const answer = (source, version, minutes) => ({ source, version, touchedAt: at(minutes) });
  const read = { meta: answer('meta', '43', 0), depth1: answer('depth1', '43', 0), time: answer('meta', null, 0) };
  const verdicts = [
    // [the check of the read, its document, later answers, what they make of it]
    [read.meta, '43', [read.meta], 'current', 'the same answer'],
    [read.meta, '43', [null], 'current', 'no answer'],
    [read.meta, '43', [answer('meta', '44', 1)], 'edited', 'an edit'],
    [read.meta, '43', [answer('meta', '44', 0)], 'edited', 'an edit in the same second'],
    [read.meta, '43', [answer('meta', '43', 1)], 'edited', 'a later time of the same version'],
    [read.meta, '43', [answer('meta', '43', -1)], 'current', 'an earlier time of the same version'],
    [read.meta, '43', [answer('meta', '43', -1), read.meta], 'current', 'and then the answer of the read again'],
    [read.meta, '43', [answer('meta', '42', -1)], 'current', 'the version before, late'],
    [read.meta, '43', [answer('meta', '42', 0)], 'current', 'the version before, with the same time'],
    [read.meta, '43', [answer('meta', '42', 1)], 'edited', 'the version before, restored'],
    // Times of two sources do not compare.
    [read.meta, '43', [answer('depth1', '43', 5)], 'current', 'the fallback names the same version'],
    [read.meta, '43', [answer('depth1', '44', 0)], 'edited', 'the fallback names an edit'],
    [read.meta, '43', [answer('depth1', '42', 5)], 'unverified', 'the fallback names a lower version'],
    [read.meta, '43', [answer('depth1', '42', 5), read.meta], 'unverified', 'and the old answer proves no more'],
    [read.depth1, '43', [answer('meta', '43', 5)], 'current', '/meta names the same version after a fallback'],
    [read.depth1, '43', [answer('meta', '42', 5)], 'unverified', '/meta names a lower version after a fallback'],
    // Only a time.
    [read.meta, '43', [answer('meta', null, 0)], 'unverified', 'the same time alone can hide an edit'],
    [read.meta, '43', [answer('meta', null, 1)], 'edited', 'a later time alone'],
    [read.meta, '43', [answer('meta', null, -1)], 'unverified', 'an earlier time alone'],
    [read.meta, '43', [answer('depth1', null, 1)], 'unverified', 'a time of the other source'],
    [read.time, '43', [read.time], 'unverified', 'the same time alone, again'],
    [null, '43', [answer('meta', '43', 0)], 'current', 'the first answer names the version read'],
    [null, '43', [answer('meta', '42', 0)], 'unverified', 'the first answer names a lower version'],
    // The document was newer than its check.
    [read.meta, '46', [read.meta], 'current', 'the check of the read again'],
    [read.meta, '46', [answer('meta', '46', 3)], 'current', 'the check catches up'],
    [read.meta, '46', [answer('meta', '47', 4)], 'edited', 'an edit after it'],
    [read.meta, '46', [answer('meta', '44', 1)], 'edited', 'a later answer below the document'],
    // The number went down while the time went on: from then on only times order
    // the checks, and an equal number proves nothing by itself.
    [answer('meta', '43', 1), '43', [answer('meta', '42', 2)], 'edited', 'a restore'],
    [answer('meta', '43', 1), '43', [answer('meta', '42', 2), answer('meta', '43', 3)], 'edited', 'the number read again, later'],
    // Versions that are no numbers have no order: the last one heard counts.
    [answer('meta', 'b', 0), 'b', [answer('meta', 'a', 1)], 'edited', 'another name'],
    [answer('meta', '9007199254740993', 0), '9007199254740993', [answer('meta', '9007199254740992', 0)], 'current', 'longer than a safe integer'],
    [answer('meta', '9007199254740992', 0), '9007199254740992', [answer('meta', '9007199254740993', 1)], 'edited', 'and one more'],
  ];
  for (const [token, documentVersion, answers, expected, name] of verdicts) {
    const rules = loadMainStateRules();
    noteRead(rules, { token, documentVersion, readDecision: 'read' });
    const { startedAt } = rules.getFigmaContents('P1', 'KEY1').read;
    for (const changeToken of answers) rules.hearFigmaCheck('P1', 'KEY1', changeToken);
    assert.equal(verdict(rules), expected, name);
    // A click may use that read again only while nothing speaks against it.
    assert.equal(rules.canReuseFigmaRead(rules.getFigmaHeard('P1', 'KEY1'), documentVersion, startedAt), expected === 'current', name);
    // A second read under the newest answer settles it.
    const [last] = answers.slice(-1);
    if (last?.version && expected !== 'current' && name !== 'a later answer below the document') {
      const { version } = rules.getFigmaHeard('P1', 'KEY1');
      noteRead(rules, { token: last, documentVersion: version, readDecision: 'read' });
      assert.equal(verdict(rules), 'current', `${name}, read again`);
    }
  }
});

test('version numbers are compared as numbers of any length', () => {
  const { compareFigmaVersions } = loadMainStateRules();
  const order = (left, right) => Math.sign(compareFigmaVersions(left, right));
  assert.deepEqual([['9', '10'], ['10', '9'], ['42', '42'], ['9007199254740993', '9007199254740992'], ['9007199254740992', '9007199254740993']]
    .map(pair => order(...pair)), [-1, 1, 0, 1, -1]);
  assert.deepEqual([['b', 'a'], ['a', '1'], ['1', null], ['042', '43'], ['b', 'b']].map(pair => order(...pair)), [NaN, NaN, NaN, NaN, 0]);
});

// Restored once with a lower number, so numbers do not order this file.
test('after a restore with a lower number, only the times of the checks count', () => {
  const answer = (version, minutes, source = 'meta') => ({ source, version, touchedAt: at(minutes) });
  const after = (...answers) => {
    const rules = loadMainStateRules();
    for (const check of [answer('45', 3), answer('45', 3, 'depth1'), answer('43', 4)]) rules.hearFigmaCheck('P1', 'KEY1', check);
    noteRead(rules, { token: answer('43', 4), readDecision: 'read' });
    for (const check of answers) {
      if (check) rules.hearFigmaCheck('P1', 'KEY1', check);
      else noteRead(rules, { token: answers[0], documentVersion: '43', readDecision: 'read' });
    }
    return verdict(rules);
  };
  assert.equal(after(answer('43', 4)), 'current', 'the same answer');
  assert.equal(after(answer('45', 3)), 'current', 'a late one');
  assert.equal(after(answer('46', 5)), 'edited', 'an edit');
  assert.equal(after(answer('42', 5)), 'edited', 'another restore');
  assert.equal(after(answer('46', 5), answer('43', 6)), 'edited', 'and back to the number that was read');
  assert.equal(after(answer('46', 4)), 'edited', 'another number with the same time');
  assert.equal(after(answer('46', 4), answer('43', 4)), 'current', 'and the number that was read again');
  // The other source: its times say nothing about the read.
  assert.equal(after(answer('43', 9, 'depth1')), 'current', 'the fallback catches up');
  assert.equal(after(answer('45', 3, 'depth1')), 'current', 'the fallback says the same as before');
  assert.equal(after(answer('50', 9, 'depth1')), 'edited', 'the fallback has seen a later edit');
  assert.equal(after(answer('50', 3, 'depth1')), 'unverified', 'the fallback names another number');
  // A read after that settles it, and the same answer again is no news.
  assert.equal(after(answer('50', 3, 'depth1'), null, answer('50', 3, 'depth1')), 'current');
});

test('a document counts from the newest version known when it was asked for', () => {
  const rules = loadMainStateRules();
  const heard = (version, minutes, source = 'meta') => rules.hearFigmaCheck('P1', 'KEY1', { source, version, touchedAt: at(minutes) });
  const counts = version => rules.reachesFigmaVersion(rules.getFigmaHeard('P1', 'KEY1'), version);
  assert.equal(counts('1'), true, 'nothing is known yet');
  assert.equal(counts(null), false, 'a document without a version never counts');
  heard('43', 0);
  assert.deepEqual(['42', '43', '44'].map(counts), [false, true, true]);
  rules.hearFigmaDocument('P1', 'KEY1', '45');
  assert.deepEqual(['44', '45', '46'].map(counts), [false, true, true]);
  // A late check does not take that back, however its own time moves on.
  heard('44', 1);
  heard('44', 2);
  assert.deepEqual(['44', '45'].map(counts), [false, true]);
  // The number goes down while the time goes on: only what the last check
  // named counts, and no document can say otherwise.
  heard('45', 3);
  heard('43', 4);
  rules.hearFigmaDocument('P1', 'KEY1', '45');
  assert.deepEqual(['42', '43', '44', '45', '46'].map(counts), [false, true, false, false, false]);
  heard('45', 3); // late
  assert.equal(counts('43'), true);
  heard('46', 5);
  assert.deepEqual(['43', '46', '47'].map(counts), [false, true, false]);
  heard('47', 5); // the same time, so the last answer counts
  assert.deepEqual(['46', '47'].map(counts), [false, true]);
  heard('46', 5);
  heard('50', 9, 'depth1'); // no time to compare with
  assert.equal(counts('46'), true);
  assert.ok(rules.getFigmaHeard('P1', 'KEY1').doubtAt > 0);
});

// The document named 46 first, so 44 with a later time could be on its way to
// it. A late 46 shows that it is not: 44 came after 46.
test('a late answer can show that a version number went down', () => {
  const rules = loadMainStateRules();
  const heard = (version, minutes) => rules.hearFigmaCheck('P1', 'KEY1', { source: 'meta', version, touchedAt: at(minutes) });
  const counts = version => rules.reachesFigmaVersion(rules.getFigmaHeard('P1', 'KEY1'), version);
  const start = () => {
    heard('43', 0);
    rules.hearFigmaDocument('P1', 'KEY1', '46');
    heard('44', 5);
  };
  start();
  assert.deepEqual(['44', '46'].map(counts), [false, true]);
  heard('46', 3);
  assert.deepEqual(['44', '46'].map(counts), [true, false]);
  heard('45', 2); // later ones that are late as well change nothing
  assert.deepEqual(['44', '45', '46'].map(counts), [true, false, false]);
  // Nor does it if only a time came since.
  heard('48', 6);
  heard(null, 8);
  heard('48', 7);
  assert.deepEqual(['44', '48', '49'].map(counts), [false, true, false]);
  // A late answer with a third number says nothing about the document's.
  rules.dropFigmaFacts();
  start();
  heard('45', 3);
  assert.deepEqual(['44', '45', '46'].map(counts), [false, false, true]);
});

test('a read proves what it names only if the project holds all of it', () => {
  const after = (...reads) => {
    const rules = loadMainStateRules();
    const unfinished = reads.map(read => noteRead(rules, read)).at(-1);
    return [verdict(rules), unfinished.length];
  };
  const newer = { ...VERIFIED, version: '44', touchedAt: '2026-12-01T12:00:00Z' };
  assert.deepEqual(after({}), ['current', 0]);
  assert.deepEqual(after({ documentVersion: null }), ['unverified', 0], 'its document names no version');
  assert.deepEqual(after({ holds: () => false }), ['unverified', 0], 'the project holds something else');
  assert.deepEqual(after({ holds: () => false, ingestionComplete: false }), ['unverified', 1], 'not all photos came');
  assert.deepEqual(after({ ingestionComplete: false }), ['current', 0], 'another file is unfinished');
  assert.deepEqual(after({ readDecision: 'older-document' }), ['unverified', 0], 'a first read that is refused');
  assert.deepEqual(after({ readDecision: 'unchanged' }), [null, 0], 'no read');
  // A failed read takes nothing away, but a newer version stays an edit.
  for (const failed of [{ entry: { fileFetchStatus: 'failed' }, documentVersion: undefined }, { readDecision: 'older-document' },
    { entry: { assetFetchStatus: 'failed' } }]) {
    assert.deepEqual(after({}, failed), ['current', 0], JSON.stringify(failed));
    assert.equal(after({}, { ...failed, token: newer })[0], failed.entry?.assetFetchStatus ? 'unverified' : 'edited', JSON.stringify(failed));
  }
});

test('a failed read keeps what was proven only if it changed nothing', () => {
  const rules = loadMainStateRules();
  noteRead(rules);
  noteRead(rules, { entry: { assetFetchStatus: 'failed' }, holds: () => false });
  assert.equal(verdict(rules), 'current', 'the same version, and no photo came');
  // The same version, but now the project holds something else.
  noteRead(rules, { holds: () => false });
  assert.equal(verdict(rules), 'unverified');
  noteRead(rules, { entry: { fileFetchStatus: 'failed' }, documentVersion: undefined });
  assert.equal(verdict(rules), 'unverified', 'nothing was proven any more');
});

test('photos that a click leaves out count as gone only while that click still leaves them out', () => {
  const rules = loadMainStateRules();
  const checks = new Map();
  rules.figmaPackageAssetChecks.set('P1', checks);
  assert.equal(noteRead(rules, { holds: () => false, checks }).length, 0);
  assert.equal(verdict(rules), 'current');
  rules.figmaPackageAssetChecks.set('P1', new Map());
  assert.equal(verdict(rules), 'unverified', 'the checks of another click');
  rules.figmaPackageAssetChecks.delete('P1');
  assert.equal(verdict(rules), 'unverified', 'no checks');
  rules.purgeFigmaScanStateForProject('P1');
  assert.equal(verdict(rules), 'unverified', 'the photos are still there');
  // Nothing was left out, so nothing depends on the checks.
  noteRead(rules, { checks });
  assert.equal(verdict(rules), 'current');
});

// In this project the photos differ from what was read, unless a cleanup says
// it has removed the rest or a click has checked them itself.
test('a first import and a click prove their read only if they are current and the project holds it', () => {
  for (const [retired, superseded, expected] of [[true, [], 'current'], [false, [], 'unverified'], [true, ['KEY1'], 'unverified']]) {
    const rules = loadMainStateRules({ retired });
    noteRead(rules, { note: ({ projectId, scopeEntries, decisions }) => rules.applyFigmaFirstImportEffects(
      { projectId, scopeEntries, job: { decisions, superseded, retirementScopes: new Map() } }, { kind: 'released-complete' }, {}) });
    assert.equal(verdict(rules), expected, `first import: removed ${retired}, superseded ${superseded}`);
  }
  for (const [current, succeeded, check, expected] of [[true, true, { present: true }, 'current'], [false, true, { present: true }, 'unverified'],
    [true, false, { present: true }, 'unverified'], [true, true, { present: false }, 'unverified'],
    [true, true, { present: true, absentPlacement: true }, 'unverified']]) {
    const rules = loadMainStateRules();
    rules.figmaPackageAssetChecks.set('P1', new Map([['photo', check]]));
    noteRead(rules, { note: ({ projectId, scopeEntries, decisions }) => rules.noteClick(projectId, { scopeEntries }, decisions, current, succeeded) });
    rules.figmaPackageAssetChecks.clear(); // what it left out counts only until the next click
    assert.equal(verdict(rules), expected, `click: ${JSON.stringify({ current, succeeded, check })}`);
  }
});

test('a file of which nothing was known is not verified while its photos are on their way', () => {
  const rules = loadMainStateRules();
  const entry = { fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', fileFetchStatus: 'success' };
  const begin = (over = {}, decided = true) => {
    rules.beginFigmaReads('P1', [{ ...entry, ...over }], new Map(decided ? [['KEY1\0KEY1', {}]] : []));
    return verdict(rules);
  };
  assert.equal(begin({ readDecision: 'unchanged' }), null, 'a check reads nothing');
  assert.equal(begin({}, false), null, 'a file that is not tracked');
  assert.equal(begin(), 'unverified');
  noteRead(rules);
  assert.equal(begin(), 'current', 'what is known stays');
});

test('a document older than what Crate had heard of leaves nothing behind', () => {
  const rules = loadMainStateRules();
  const read = { readDecision: 'read', fileFetchStatus: 'success', assetFetchStatus: 'success', warning: null,
    lockStatus: 'locked', lockedPageId: '1:9', lockedPageName: 'Old name', statusReason: null };
  const refuse = (documentVersion, over = {}) => {
    const scan = {
      scopeEntries: [{ ...read, fileKey: 'KEY1', primaryKey: 'KEY1', ...over }, { ...read, fileKey: 'KEY2', primaryKey: 'KEY2' }],
      assets: [{ figmaFileKey: 'KEY1', imageRef: 'a' }, { figmaFileKey: 'KEY2', imageRef: 'b' }],
    };
    rules.refuseOlderFigmaDocuments(scan, new Map([
      ['KEY1\0KEY1', { heard: { version: '43' }, documentVersion }], ['KEY2\0KEY2', { heard: { version: '43' }, documentVersion: '43' }],
    ]));
    assert.equal(scan.scopeEntries[1].readDecision, 'read', 'the other file');
    return { ...scan.scopeEntries[0], photos: scan.assets.map(asset => asset.imageRef).join() };
  };
  assert.equal(refuse('43').photos, 'a,b');
  assert.equal(refuse('44').photos, 'a,b', 'newer than its check');
  for (const version of ['42', null]) {
    assert.deepEqual({ ...refuse(version) }, {
      fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'older-document', fileFetchStatus: 'success', assetFetchStatus: 'not-attempted',
      assetFetchFailureReason: null, failureCategory: 'figma-changed', warning: 'Figma file updated. Use Scan Now in Settings to read it.', photos: 'b',
    }, 'neither its photos nor its page');
  }
  // Without the image links, that is the reason to show.
  const failed = { assetFetchStatus: 'failed', assetFetchFailureReason: 'server-error' };
  const { photos, ...entry } = refuse(null, failed);
  assert.equal(photos, 'b');
  assert.deepEqual(entry, { ...read, fileKey: 'KEY1', primaryKey: 'KEY1', ...failed });
});

test('a project holds what a read found if nothing on its page is missing or left over', () => {
  const rules = loadMainStateRules({ inventory: true });
  const entry = { fileKey: 'KEY1', scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:9', fileFetchStatus: 'success', assetFetchStatus: 'success' };
  const photo = (id, page = '1:9') => ({ source: 'figma-auto', figmaFileKey: 'KEY1', figmaAssetIdentity: id, imageRef: id, figmaPageId: page });
  const items = { KEY1: [['r', 'a'], ['r', 'b']] };
  const holds = (project, over = {}, manifests = items) => (
    [...rules.compareFigmaInventory(project, rules.getFigmaInventoryScopes([{ ...entry, ...over }], manifests)).exact].join()
  );
  const all = [photo('a'), photo('b')];
  assert.equal(holds({ files: all }), 'KEY1');
  assert.equal(holds({ files: [photo('a')], pendingFiles: [photo('b')] }), 'KEY1', 'a photo waiting for a decision');
  assert.equal(holds({ files: [photo('a')], excludedPendingFiles: [photo('b')] }), 'KEY1', 'a rejected photo');
  assert.equal(holds({ files: [photo('a')] }), '', 'a photo is missing');
  assert.equal(holds({ files: [...all, photo('c')] }), '', 'a photo is left over');
  assert.equal(holds({ files: [...all, photo('c', '2:9'), photo('d', null), { ...photo('e'), figmaFileKey: 'KEY2' }, { ...photo('f'), source: 'manual' }] }),
    'KEY1', 'another page, no page, another file, a local file');
  const whole = { scopeMode: 'entire-file', lockStatus: 'entire-file', lockedPageId: null };
  assert.equal(holds({ files: [...all, photo('c', '2:9')] }, whole), '', 'every page counts');
  // Reads that prove nothing.
  for (const over of [{ lockStatus: 'unresolved' }, { lockedPageId: null }, { ...whole, lockStatus: 'pending' }, { fileFetchStatus: 'failed' }, { assetFetchStatus: 'failed' }]) {
    assert.equal(holds({ files: all }, over), '', JSON.stringify(over));
  }
  assert.equal(holds({ files: all }, {}, null), '');
});

test('an unfinished read shows so, unless a lost connection or a rate limit is why', () => {
  const rules = loadMainStateRules();
  const shown = failureCategory => rules.showUnfinishedFigmaReads({ failureCategory }, [{ fileKey: 'KEY1' }, { fileKey: 'KEY2' }]);
  assert.equal(rules.showUnfinishedFigmaReads({}, []), null);
  assert.deepEqual([null, 'unknown', 'connection', 'rate-limited'].map(shown).map(entries => entries.map(entry => entry.fileKey).join()),
    ['KEY1,KEY2', 'KEY1,KEY2', 'KEY2', 'KEY2']);
});

test('what Crate knows of a file ends with its link, and never grows', () => {
  const rules = loadMainStateRules();
  const newer = { ...VERIFIED, version: '44', touchedAt: '2026-12-01T12:00:00Z' };
  const size = () => [rules.figmaHeard.size, rules.figmaContents.size];
  for (let version = 1; version < 50; version++) {
    noteRead(rules, { token: { ...TOKEN, version: String(version), touchedAt: new Date(T0 + version * 60_000).toISOString() } });
  }
  assert.deepEqual(size(), [1, 1], 'one of each per file');
  rules.dropFigmaFacts('P1');
  noteRead(rules);
  noteRead(rules, { projectId: 'P2' });
  rules.hearFigmaCheck('P2', 'KEY1', newer);
  assert.deepEqual([verdict(rules), verdict(rules, 'P2')], ['current', 'edited'], 'two projects with one file');

  // Another link: nothing heard of the old file applies to the new one.
  rules.moveFigmaFacts('P1', [{ key: 'KEY2' }]);
  assert.deepEqual([verdict(rules), verdict(rules, 'P1', 'KEY2'), verdict(rules, 'P2')], [null, null, 'edited']);
  // An edit that was seen but not read moves along, to every new link.
  rules.moveFigmaFacts('P2', [{ key: 'KEY2' }, { key: 'KEY3' }]);
  assert.deepEqual([verdict(rules, 'P2', 'KEY1'), verdict(rules, 'P2', 'KEY2'), verdict(rules, 'P2', 'KEY3')], [null, 'unverified', 'unverified']);
  // Without a link it waits for the next one.
  rules.moveFigmaFacts('P2', []);
  assert.deepEqual(size(), [0, 1]);
  assert.equal(rules.hasUnprovenFigmaContents({ id: 'P2', figmaTrackedFiles: [] }), false);
  rules.moveFigmaFacts('P2', [{ key: 'KEY4' }]);
  assert.equal(rules.hasUnprovenFigmaContents({ id: 'P2', figmaTrackedFiles: [{ key: 'KEY4' }] }), true);
  noteRead(rules, { projectId: 'P2' });
  rules.dropFigmaFacts('P2');
  assert.deepEqual(size(), [0, 0]);

  // The saved rows go: a proven read is told again by the next check, the
  // rest stays open. Removed photos need a new read as well.
  noteRead(rules);
  rules.purgeFigmaScanStateForProject('P2');
  assert.equal(verdict(rules), 'current');
  rules.purgeFigmaScanStateForProject('P1');
  assert.equal(verdict(rules), null);
  noteRead(rules);
  rules.markFigmaContentsUnproven('P1', ['KEY2']);
  assert.equal(verdict(rules), 'current');
  rules.markFigmaContentsUnproven('P1', ['KEY1']);
  assert.equal(verdict(rules), 'unverified');
  rules.purgeAllFigmaScanState();
  assert.equal(verdict(rules), 'unverified');
  rules.dropFigmaFacts();
  assert.deepEqual(size(), [0, 0]);
});

test('after a restart the saved scan counts if the project still holds exactly that', () => {
  const items = [['r', 'a1']];
  const start = ({ exact = ['KEY1'], established = true, saved = true, nameless = false, ...read } = {}, live = TOKEN) => {
    const rules = loadMainStateRules();
    if (saved) completeRead(rules, { manifests: { KEY1: items }, ...read });
    // Older versions of Crate also saved the inventory of a read without a version.
    if (nameless) {
      const store = rules.getFigmaScanStateStore(), row = store.getFigmaScanState('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0]));
      store.putFigmaScanState({ ...row, changeToken: nameless === 'no check' ? null : { ...TOKEN, version: null } });
    }
    rules.dropFigmaFacts();
    const decider = checker(rules, { project: { id: 'P1', established, exact } });
    const { reason, scopeEntry } = see(decider, live);
    return [reason, verdict(rules), scopeEntry.warning];
  };
  const open = 'Use Scan Now in Settings to read this Figma file.';
  const updated = 'Figma file updated. Use Scan Now in Settings to read it.';
  const edited = { ...TOKEN, version: '43', touchedAt: '2026-12-01T12:00:00Z' };
  assert.deepEqual(start(), ['unchanged', 'current', null]);
  assert.deepEqual(start({}, edited), ['scan-now-only', 'edited', updated]);
  assert.deepEqual(start({}, { ...TOKEN, touchedAt: edited.touchedAt }), ['scan-now-only', 'edited', updated], 'the saved check is compared too');
  assert.deepEqual(start({}, { ...edited, version: '41' }), ['scan-now-only', 'edited', updated], 'a restore while Crate was closed');
  assert.deepEqual(start({}, { ...TOKEN, version: '41', touchedAt: '2026-12-01T09:00:00Z' }), ['unchanged', 'current', null], 'a late answer');
  assert.deepEqual(start({}, null), ['background-version-only', null, null], 'no answer tells nothing');
  assert.deepEqual(start({ ingestionComplete: false }).slice(0, 2), ['background-version-only', 'unverified'], 'photos were missing');
  assert.deepEqual(start({ nameless: true }), ['scan-now-only', 'unverified', open], 'the saved check named no version');
  assert.deepEqual(start({ nameless: 'no check' }), ['scan-now-only', 'unverified', open], 'nothing was saved of a check');
  assert.deepEqual(start({ exact: [] }), ['scan-now-only', 'unverified', open], 'a later scan was not saved');
  assert.deepEqual(start({ documentVersion: '43' }), ['scan-now-only', 'unverified', open], 'the row names another version');
  assert.deepEqual(start({ documentVersion: null }), ['scan-now-only', 'unverified', open], 'its document named none');
  assert.deepEqual(start({ token: { ...TOKEN, source: 'depth1' } }), ['unchanged', 'current', null], 'saved after a 404');
  assert.deepEqual(start({ token: { ...TOKEN, source: 'depth1' } }, { ...TOKEN, version: '41' }), ['scan-now-only', 'unverified', open]);
  assert.deepEqual(start({ saved: false }), ['scan-now-only', 'unverified', open], 'an import without a row');
  assert.deepEqual(start({ saved: false, established: false }), ['scan-now-only', null, open], 'a file never read');
});

test('a background check compares with the version Package read, in both directions', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  noteRead(rules);
  const same = see(checker(rules), VERIFIED);
  assert.equal(same.reason, 'unchanged');
  assert.equal(same.scopeEntry.lockedPageId, '1:9', 'the page Package read');
  assert.equal(same.scopeEntry.readDeferredReason, undefined);
  assert.equal(see(checker(rules), TOKEN).reason, 'unchanged', 'the saved version again is late');
  // The saved check is heard only if Crate has heard nothing yet.
  const saved = loadMainStateRules();
  completeRead(saved, { token: { ...TOKEN, source: 'depth1' } });
  saved.dropFigmaFacts();
  noteRead(saved);
  assert.equal(see(checker(saved), VERIFIED).reason, 'unchanged', 'the row of an earlier 404');
  for (const [rateLimitType, reason] of [[null, 'scan-now-only'], ['low', 'low-seat']]) {
    const changed = see(checker(rules, { rateLimitType }), { ...VERIFIED, version: '44' });
    assert.equal(changed.reason, reason);
    assert.equal(changed.scopeEntry.readDeferredReason, 'low-seat');
    assert.equal(changed.scopeEntry.repeatsStoredFailure, false);
    assert.match(changed.scopeEntry.warning, /^Figma file updated\./);
  }
  // Nothing was saved, and no pass that may read a document consults it.
  assert.equal(rules.readFigmaScanStateRow('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0])).changeToken.version, '42');
  for (const trigger of ['manual', 'link-change', 'timer', 'initial']) {
    const decider = checker(rules, { background: false, trigger, now: T0 + 3_600_000 });
    assert.equal(see(decider, VERIFIED), null, `${trigger} still reads`);
  }
});

test('a check says that the file was updated only if it was', () => {
  const edited = { ...TOKEN, version: '43' };
  const later = { ...TOKEN, touchedAt: '2026-12-01T12:00:00Z' };
  const answer = (token, { limited = false, read = {}, extra } = {}) => {
    const rules = loadMainStateRules();
    for (const one of read ? [read].flat() : []) noteRead(rules, { token: TOKEN, readDecision: 'read', ...one });
    const { reason, scopeEntry } = see(checker(rules, limited ? { rateLimitType: 'low' } : {}), token, extra);
    const updated = /^Figma file updated\./.test(scopeEntry.warning);
    // What it cannot tell about a complete file shows as "Not scanned".
    if (rules.getFigmaContents('P1', 'KEY1')?.read?.row.assetsComplete && /^(low-seat|scan-now-only)$/.test(reason)) {
      assert.equal(rules.getFigmaTrackedFileScanStatus({ ...scopeEntry, scopeMode: 'current-page' }), updated ? 'waiting' : 'pending');
    }
    return [reason, updated];
  };
  for (const limited of [false, true]) {
    const waits = limited ? 'low-seat' : 'scan-now-only';
    const failed = { entry: { assetFetchStatus: 'failed' } };
    assert.deepEqual(answer(edited, { limited }), [waits, true], 'an edit');
    assert.deepEqual(answer(later, { limited }), [waits, true], 'a later edit time');
    assert.deepEqual(answer(edited, { limited, read: failed }), [waits, true], 'an edit after a failed read');
    // Scan Now has asked for that edit and failed: its reason stays.
    assert.deepEqual(answer(edited, { limited, read: [{}, { token: edited, documentVersion: undefined, entry: { fileFetchStatus: 'failed' } }] }),
      ['background-version-only', false], 'a failed read of the edit');
    // Not known, so not said.
    assert.deepEqual(answer({ ...TOKEN, version: null }, { limited }), [waits, false], 'a check without a version');
    assert.deepEqual(answer(TOKEN, { limited, read: { documentVersion: null } }), [waits, false], 'a document without a version');
    assert.deepEqual(answer(TOKEN, { limited }), ['unchanged', false]);
    assert.deepEqual(answer(edited, { limited, read: null }), [waits, false], 'a file never read');
    assert.deepEqual(answer(null, { limited, extra: { metadataRefused: true } }), ['version-check-refused', false]);
    assert.deepEqual(answer(null, { limited, extra: { metadataFailed: true } }), ['background-version-only', false]);
    assert.deepEqual(answer(TOKEN, { limited, read: failed }), ['background-version-only', false], 'a stored failure again');
    assert.deepEqual(answer(TOKEN, { limited, read: { entry: { assetFetchStatus: 'failed', assetFetchFailureReason: 'rate-limited' } } }),
      [waits, false], 'a stored rate limit');
  }
});

test('a fallback key Package read replaces the key the saved row resolved', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  noteRead(rules, { fileKey: 'KEY2' });
  const tracked = [{ ...TRACKED[0], candidateSource: 'primary' }, { ...TRACKED[0], key: 'KEY2', candidateSource: 'fallback' }];
  const decider = checker(rules, { tracked });
  const allChangeTokens = { KEY1: { ...TOKEN, version: '50' }, KEY2: VERIFIED };
  assert.equal(see(decider, allChangeTokens.KEY1, { allChangeTokens }).omit, true);
  assert.equal(see(decider, VERIFIED, { fileKey: 'KEY2', allChangeTokens }).reason, 'unchanged');
});

test('a check that lands after Package finished is judged by what Package read', () => {
  for (const [rateLimitType, waits] of [[null, 'scan-now-only'], ['low', 'low-seat']]) {
    const edit = { ...VERIFIED, version: '44', touchedAt: '2026-12-01T12:00:00Z' };
    // What the poll keeps of a check until it lands.
    const land = token => {
      const rules = loadMainStateRules();
      completeRead(rules);
      noteRead(rules, { token: TOKEN, readDecision: 'read' });
      const decider = checker(rules, { rateLimitType });
      const { reason, scopeEntry } = see(decider, token);
      const entry = { ...scopeEntry, fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: token, readDecision: reason };
      noteRead(rules);
      return { rules, decider, entry, again: decider.recompare(entry) };
    };
    const same = land(VERIFIED);
    assert.equal(same.entry.readDecision, waits, 'an edit while Package has not finished');
    assert.deepEqual([same.again.readDecision, same.again.readDeferredReason, same.again.warning, same.again.lockedPageId],
      ['unchanged', null, null, '1:9']);
    // It saw the version before the edit that Package then read.
    const before = land(TOKEN);
    assert.deepEqual([before.entry.readDecision, before.again.readDecision, before.again.lockedPageId], ['unchanged', 'unchanged', '1:9']);
    const newer = land(edit);
    assert.equal(newer.again.readDecision, waits);
    assert.equal(newer.again.repeatsStoredFailure, false);
    assert.match(newer.again.warning, /^Figma file updated\./);
    assert.deepEqual(newer.decider.recompare(newer.again), newer.again, 'the same answer when it is judged twice');
    // Live answers, reads and other keys are left as they are.
    for (const extra of [
      { readDecision: 'version-not-checked' }, { readDecision: 'version-check-refused' }, { readDecision: 'read' },
      { readDecision: 'rate-limit-policy' }, { readDecision: undefined }, { fileKey: 'KEY2' }, { changeToken: null },
    ]) {
      const entry = { ...same.entry, ...extra };
      assert.equal(same.decider.recompare(entry), entry, JSON.stringify(extra));
    }
    const reader = checker(same.rules, { background: false });
    assert.equal(reader.recompare(same.entry), same.entry, 'only a background pass');
  }
});

test('one failed lookup is tried again, and only a second failure counts as one', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  const scopeKey = rules.getFigmaScopeKey(TRACKED[0]);
  const store = rules.getFigmaScanStateStore(), get = store.getFigmaScanState;
  const lookUp = failures => {
    let asked = 0;
    store.getFigmaScanState = (...key) => {
      asked += 1;
      if (asked <= failures) throw new Error('synthetic lookup failure');
      return get.apply(store, key);
    };
    const decision = {};
    const row = rules.readFigmaScanStateRow('P1', 'KEY1', scopeKey, decision);
    return { version: row && row.changeToken.version, failed: decision.stateReadFailed === true, asked };
  };
  assert.deepEqual(lookUp(0), { version: '42', failed: false, asked: 1 });
  assert.deepEqual(lookUp(1), { version: '42', failed: false, asked: 2 });
  assert.deepEqual(lookUp(2), { version: null, failed: true, asked: 2 });
  store.getFigmaScanState = get;
  const missing = {};
  assert.equal(rules.readFigmaScanStateRow('P1', 'KEY2', scopeKey, missing), null);
  assert.equal(missing.stateReadFailed, undefined, 'a missing row is not a failed lookup');
});

test('only a document of the version its check named leaves an import to reuse', () => {
  const rules = loadMainStateRules();
  const scopeKey = rules.getFigmaScopeKey(TRACKED[0]);
  const items = [['r', 'a1']];
  for (const source of ['depth1', 'meta']) for (const [version, document, matches] of [
    ['43', '43', true], ['43', '44', false], ['43', '42', false],
    ['43', null, false], ['43', '', false], [null, '43', false], [null, null, false],
  ]) {
    const name = `${source} ${version}, document ${document}`;
    const token = { ...VERIFIED, source, version };
    assert.equal(rules.figmaDocumentMatchesToken(document, token), matches, name);
    completeRead(rules, { token, documentVersion: document, manifests: { KEY1: items } });
    const row = plain(rules.readFigmaScanStateRow('P1', 'KEY1', scopeKey));
    assert.deepEqual(row.manifest, matches ? { items } : null, name);
    // The rest of the row still says that the scan was whole.
    assert.deepEqual([row.documentComplete, row.assetsComplete, row.assetFetchStatus, row.changeToken.version],
      [true, true, 'success', version], name);
  }
  assert.equal(rules.figmaDocumentMatchesToken('43', null), false);
});
