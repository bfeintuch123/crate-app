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

test('a 403 or 404 on /meta falls back to depth=1 once and marks /meta unavailable', async () => {
  for (const status of [403, 404]) {
    const { parser, requests } = loadParserWithFetch(endpoint => {
      if (endpoint === '/files/KEY1/meta') return jsonResponse({ err: 'no' }, status);
      if (endpoint === '/files/KEY1?depth=1') return jsonResponse({ name: 'N', version: '9', lastModified: '2026-12-01T09:00:00Z' });
      if (endpoint === '/files/KEY1?ids=1%3A1') return jsonResponse(DOCUMENT);
      return jsonResponse({}, 500);
    });
    const result = await quietly(() => parser.autoTrackScan({ fileKeys: ['KEY1'], scopeEntries: SCOPE }));
    assert.deepEqual(requests, ['/files/KEY1/meta', '/files/KEY1?depth=1', '/files/KEY1?ids=1%3A1']);
    assert.equal(result.metaUnavailable, true);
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

function loadMainStateRules() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const constant = name => {
    const match = source.match(new RegExp(`\\nconst ${name} = [\\s\\S]*?;\\n`));
    assert.ok(match, `main.js defines ${name}`);
    return match[0];
  };
  const memoryAdapterStart = source.indexOf('\nconst figmaScanStateMemoryRows = new Map();');
  const memoryAdapterEnd = source.indexOf('\n};\n', memoryAdapterStart) + 4;
  assert.ok(memoryAdapterStart > 0 && memoryAdapterEnd > memoryAdapterStart);
  const code = [
    "const FIGMA_SCOPE_CURRENT_PAGE = 'current-page';",
    "const FIGMA_SCOPE_ENTIRE_FILE = 'entire-file';",
    "const FIGMA_CONNECTION_STATUS_REASON = 'figma-connection-invalid';",
    ...['FIGMA_SCAN_STATE_MIN_PACE_MS', 'FIGMA_SCAN_STATE_MAX_PACE_MS', 'FIGMA_SCAN_STATE_NO_VERSION_BACKOFF_MS',
      'FIGMA_FETCH_STATUS_VALUES', 'FIGMA_TOO_LARGE_FAILURE_REASONS', 'FIGMA_BUSY_FAILURE_REASONS',
      'FIGMA_SCOPE_FAILURE_STATUS_REASONS', 'FIGMA_REFUSAL_COOLDOWN_MS', 'FIGMA_REFUSAL_REASONS',
      'FIGMA_MANIFEST_MAX_ITEMS'].map(constant),
    source.slice(memoryAdapterStart, memoryAdapterEnd),
    ...[
      'getFigmaScanStateStore', 'getFigmaScopeKey', 'normalizeFigmaChangeTokenForState', 'figmaChangeTokensMatch',
      'normalizeFigmaScanStateRow', 'readFigmaScanStateRow', 'figmaReadPaceMs', 'figmaStoredScopeEntryFromRow',
      'formatFigmaNextReadDelay', 'figmaRetryScopeEntry', 'createFigmaReadDecider', 'recordFigmaScanStateAfterRead',
      'clearFigmaAssetsCompleteForFileKeys', 'figmaScopeRank', 'normalizeFigmaFetchStatus',
      'normalizeFigmaFetchFailureReason', 'getFigmaTrackedFileScanStatus', 'figmaDeferredScopeEntry',
      'getFigmaFailureCategory', 'normalizeFigmaScanManifest', 'figmaSplitRowFields', 'withFigmaKnownPages',
      'getFigmaSplitPolicy', 'createFigmaSplitGate',
    ].map(name => extractTopLevelFunction(source, name)),
    'globalThis.rules = { createFigmaReadDecider, recordFigmaScanStateAfterRead, clearFigmaAssetsCompleteForFileKeys, '
      + 'getFigmaScanStateStore, figmaChangeTokensMatch, getFigmaTrackedFileScanStatus, getFigmaScopeKey, getFigmaFailureCategory, '
      + 'readFigmaScanStateRow, normalizeFigmaScanManifest, withFigmaKnownPages };',
  ].join('\n');
  const context = {
    store: undefined,
    structuredClone,
    console: { warn() {} },
    sanitizeFigmaRendererIssue: String,
    sanitizeStoredFigmaSessionText: (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null),
    normalizeStoredFigmaScopeId: value => (typeof value === 'string' && /^\d+:\d+$/.test(value) ? value : null),
    require: () => ({
      FigmaParser: {
        _normalizeFigmaFileKey: key => (typeof key === 'string' && /^[A-Za-z0-9]+$/.test(key) ? key : null),
        // PR-6: the stored form of a split cursor comes from the parser.
        splitCursorForStorage: require('../parsers/figma').FigmaParser.splitCursorForStorage,
      },
    }),
    // PR-6 withFigmaKnownPages: the remembered split state, the seat and
    // the project's Retry-After.
    FIGMA_SCOPE_ENTIRE_FILE: 'entire-file',
    rememberedSplit: null,
    requestState: { rateLimitType: null },
    retryAt: 0,
    getRememberedFigmaSplitState: () => context.rememberedSplit,
    getFigmaRequestState: () => context.requestState,
    getFigmaRateLimitRetryAt: () => context.retryAt,
  };
  vm.runInNewContext(code, context);
  context.rules.context = context;
  return context.rules;
}

const TRACKED = [{ key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'current-page', requestedPageId: '1:1' }];
const TOKEN = { source: 'meta', version: '42', touchedAt: '2026-12-01T10:00:00Z' };
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

function completeRead(rules, { now = T0, durationMs = 2000, assetFetchStatus = 'success', ingestionComplete = true, token = TOKEN, manifests = undefined, fileFetchStatus = 'success', splitStates = undefined, fileFetchFailureReason = undefined } = {}) {
  const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now });
  assert.equal(decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: token }), null, 'manual always reads');
  return rules.recordFigmaScanStateAfterRead({
    projectId: 'P1',
    decisions: decider.decisions,
    ingestionComplete,
    now,
    manifests,
    splitStates,
    scopeEntries: [{
      fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', readDurationMs: durationMs, changeToken: token,
      scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One',
      fileFetchStatus, assetFetchStatus, ...(fileFetchFailureReason ? { fileFetchFailureReason } : {}),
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
    assert.equal(rules.getFigmaTrackedFileScanStatus(decision.scopeEntry), 'waiting');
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

// ---------- PR-6: the split hint and cursor in the row ----------

const SPLIT_CURSOR = {
  v: 1, token: TOKEN, scopeMode: 'current-page', pageId: '1:1', pageName: 'Page One', restarts: 1, needsRecheck: false,
  queue: [{ t: 'nodes', ids: ['3:1', '3:2'], d: 1 }, { t: 'list', ids: ['3:9'], d: 2 }],
  acc: { refs: ['ab12'], nodes: ['3:4'], missing: ['9:1'], defined: [], remote: ['5:5'], containsNode: false, parts: 3,
    refNames: { ab12: 'Secret Layer Name' }, nodeNames: { '3:4': 'Another Secret' } },
};

test('a read stores its split hint and cursor in the row, ids only; a read that reports none keeps them', () => {
  const row = rules => plain(rules.readFigmaScanStateRow('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0])));
  const rules = loadMainStateRules();
  completeRead(rules, {
    fileFetchStatus: 'failed', fileFetchFailureReason: 'split-incomplete', assetFetchStatus: 'not-attempted',
    splitStates: { KEY1: { splitMode: 'split', splitModeSetAt: T0 - 5, splitRefusals: 2, splitOfferedAt: T0 - 4, cursor: SPLIT_CURSOR, restartCount: 1 } },
  });
  const stored = row(rules);
  assert.equal(stored.splitMode, 'split');
  assert.equal(stored.splitModeSetAt, T0 - 5);
  assert.equal(stored.splitOfferedAt, T0 - 4, 'PR-6 caps: when the cost of reading in parts was shown');
  assert.equal(stored.splitRefusals, 2);
  assert.equal(stored.restartCount, 1);
  assert.deepEqual(stored.splitCursor.queue, SPLIT_CURSOR.queue);
  assert.deepEqual(stored.splitCursor.acc.refs, ['ab12']);
  assert.doesNotMatch(JSON.stringify(stored), /Secret/, 'no layer names on disk');
  // The next read reports nothing about splitting: the stored state stays.
  completeRead(rules, { now: T0 + 1000 });
  assert.equal(row(rules).splitMode, 'split');
  assert.deepEqual(row(rules).splitCursor.queue, SPLIT_CURSOR.queue);
  // A finished split pass clears the cursor and the restarts.
  completeRead(rules, { now: T0 + 2000, splitStates: { KEY1: { splitMode: 'split', splitModeSetAt: T0, splitRefusals: 0, cursor: null } } });
  assert.equal(row(rules).splitCursor, null);
  assert.equal(row(rules).restartCount, 0);
  assert.equal(row(rules).splitMode, 'split', 'the hint is kept across versions');
  // Fix round 1 (Neon L3): an offer is kept as reported, even with no hint
  // (one bare 400 shows the offer before it sets the hint); and the page a
  // Current Page split state is about (Fable F1 / Neon B1).
  completeRead(rules, { now: T0 + 3000, splitStates: { KEY1: { splitMode: null, splitModeSetAt: null, splitRefusals: 1, splitOfferedAt: T0 + 7, splitPageId: '1:2', cursor: null } } });
  assert.equal(row(rules).splitMode, null);
  assert.equal(row(rules).splitOfferedAt, T0 + 7, 'the offer without the hint');
  assert.equal(row(rules).splitPageId, '1:2');
  // A whole read that Figma sent clears both (the parser reports none).
  completeRead(rules, { now: T0 + 4000, splitStates: { KEY1: { splitMode: null, splitModeSetAt: null, splitRefusals: 0, splitOfferedAt: null, splitPageId: null, cursor: null } } });
  assert.equal(row(rules).splitOfferedAt, null);
  assert.equal(row(rules).splitPageId, null);
  // Never a name or anything that is not a page id.
  completeRead(rules, { now: T0 + 5000, splitStates: { KEY1: { splitMode: 'split', splitModeSetAt: T0, splitRefusals: 2, splitPageId: 'Secret Page', cursor: null } } });
  assert.equal(row(rules).splitPageId, null);
});

test('a malformed stored cursor is no cursor (a new pass starts)', () => {
  const { normalizeFigmaSplitCursor, figmaSplitCursorForStorage } = require('../parsers/figma');
  assert.ok(figmaSplitCursorForStorage(SPLIT_CURSOR));
  for (const [name, change] of Object.entries({
    'another shape version': c => { c.v = 2; },
    'a URL as an id': c => { c.acc.refs = ['https://cdn.figma.test/x.png?sig=1']; },
    'a name as an id': c => { c.queue[0].ids = ['Hero Image']; },
    'an unknown part type': c => { c.queue[0].t = 'whole'; },
    'a depth past 4': c => { c.queue[0].d = 5; },
    'too many restarts': c => { c.restarts = 3; },
    'a page part without a page': c => { c.pageId = null; },
    'a list part of two ids': c => { c.queue[1].ids = ['3:9', '3:8']; },
  })) {
    const cursor = JSON.parse(JSON.stringify(SPLIT_CURSOR));
    change(cursor);
    assert.equal(normalizeFigmaSplitCursor(cursor), null, name);
  }
  assert.equal(normalizeFigmaSplitCursor(SPLIT_CURSOR, { withNames: true }).acc.refNames.ab12, 'Secret Layer Name', 'memory keeps names');
});

test('a split pass the file kept changing under is paced longer with each restart', () => {
  for (const [restartCount, expected] of [[0, 60_000], [1, 120_000], [2, 180_000]]) {
    const rules = loadMainStateRules();
    const cursor = restartCount > 0 ? { ...SPLIT_CURSOR, restarts: restartCount } : null;
    completeRead(rules, {
      durationMs: 1000, fileFetchStatus: 'failed', fileFetchFailureReason: 'split-restart', assetFetchStatus: 'not-attempted',
      splitStates: { KEY1: { splitMode: 'split', splitModeSetAt: T0, splitRefusals: 0, cursor } },
    });
    const decision = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'timer', now: T0 + 1 })
      .decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken: { ...TOKEN, version: '43' } });
    assert.equal(decision.scopeEntry.readDeferredUntil, T0 + expected, `${restartCount} restarts`);
  }
});

test('each scan gets its split state (memory first, then the row), its policy for the trigger, and the Retry-After gate', () => {
  const rules = loadMainStateRules();
  completeRead(rules, {
    fileFetchFailureReason: 'split-paused', fileFetchStatus: 'failed', assetFetchStatus: 'not-attempted',
    splitStates: { KEY1: { splitMode: 'split', splitModeSetAt: T0 - 5, splitRefusals: 2, splitOfferedAt: T0 - 4, splitPageId: '1:1', cursor: SPLIT_CURSOR } },
  });
  let [entry] = plain(rules.withFigmaKnownPages('P1', TRACKED, 'manual'));
  assert.equal(entry.split.pageId, '1:1', 'fix round 1: the split state\'s page');
  assert.equal(entry.knownPageId, '1:1');
  assert.equal(entry.split.hint, 'split');
  assert.equal(entry.split.hintSetAt, T0 - 5);
  assert.equal(entry.split.refusals, 2);
  assert.equal(entry.split.offeredAt, T0 - 4, 'the offer: the next Scan Now is the go-ahead');
  assert.deepEqual(entry.split.cursor.queue, SPLIT_CURSOR.queue, 'the stored cursor');
  // Before PR-7: no file's plan is known, so no file is open.
  assert.deepEqual(entry.split.policy, { mode: 'unknown', plan: null, trigger: 'manual' });
  for (const trigger of ['initial', 'timer', 'link-change', 'pre-package']) {
    assert.equal(plain(rules.withFigmaKnownPages('P1', TRACKED, trigger))[0].split.policy.trigger, trigger);
  }
  assert.equal(plain(rules.withFigmaKnownPages('P1', TRACKED))[0].split.policy.trigger, 'timer', 'a timer when not said');
  rules.context.requestState = { rateLimitType: 'low' };
  assert.equal(plain(rules.withFigmaKnownPages('P1', TRACKED, 'manual'))[0].split.policy.mode, 'capped-seat', 'a View/Collab seat');
  rules.context.requestState = { rateLimitType: 'high' };
  assert.equal(plain(rules.withFigmaKnownPages('P1', TRACKED, 'manual'))[0].split.policy.mode, 'unknown', 'a Full seat of unknown plan');
  // The gate: nothing is sent while the project waits for Figma.
  const [live, other] = rules.withFigmaKnownPages('P1', [...TRACKED, { key: 'KEY2', primaryKey: 'KEY2', scopeMode: 'entire-file' }], 'manual');
  // Neon M5: one gate per file (PR-7's cooldown is per file's plan).
  assert.notEqual(live.split.gate, other.split.gate);
  assert.match(String(rules.withFigmaKnownPages), /createFigmaSplitGate\(projectId, entry\.key\)/);
  assert.equal(live.split.gate({ automatic: false, reserve: 0, plan: null }), null);
  rules.context.retryAt = Date.now() + 30_000;
  const stop = live.split.gate({ automatic: false, reserve: 0, plan: null });
  assert.equal(stop.stop, 'rate-limited');
  assert.ok(stop.retryAfterMs > 25_000 && stop.retryAfterMs <= 30_000);
  rules.context.retryAt = 0;
  // What this session learned (with names) comes before the row.
  rules.context.rememberedSplit = { hint: null, hintSetAt: null, refusals: 0, offeredAt: null, cursor: null };
  [entry] = plain(rules.withFigmaKnownPages('P1', TRACKED, 'manual'));
  assert.equal(entry.split.hint, null);
  assert.equal(entry.split.offeredAt, null);
  assert.equal(entry.split.cursor, null);
  assert.equal(entry.split.policy.mode, 'unknown');
  // Entire File gets its split state too, and no page.
  const [entire] = plain(rules.withFigmaKnownPages('P1', [{ key: 'KEY1', primaryKey: 'KEY1', scopeMode: 'entire-file' }]));
  assert.equal(entire.knownPageId, undefined);
  assert.ok(entire.split);
  // The two callers: a poll passes its own trigger, a package scan its own.
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const calls = main.match(/withFigmaKnownPages\(projectId, expandFigmaTrackedFilesForScan\(rawTrackedFiles\)(, [^)]*)?\)/g);
  assert.deepEqual(calls, [
    "withFigmaKnownPages(projectId, expandFigmaTrackedFilesForScan(rawTrackedFiles), trigger)",
    "withFigmaKnownPages(projectId, expandFigmaTrackedFilesForScan(rawTrackedFiles), 'pre-package')",
  ]);
});

// PR-6 structural round (Sol r4 3): a scan entry gets its own candidate's
// split state: the row's split fields belong to the candidate it was written
// for, and memory is asked by candidate.
test('fix 5 (Sol r4 3): a fallback candidate never takes the primary candidate\'s hold from the row', () => {
  const rules = loadMainStateRules();
  completeRead(rules, {
    fileFetchFailureReason: 'split-capped-seat', fileFetchStatus: 'failed', assetFetchStatus: 'not-attempted',
    splitStates: { KEY1: { splitMode: 'split', splitModeSetAt: T0 - 5, splitRefusals: 1, splitOfferedAt: null, splitPageId: '1:1', cursor: null } },
  });
  const [primary, fallback] = plain(rules.withFigmaKnownPages('P1', [TRACKED[0], { ...TRACKED[0], key: 'ALT1' }], 'manual'));
  assert.equal(primary.split.hint, 'split', 'the candidate the row was written for');
  assert.equal(primary.split.refusals, 1);
  assert.equal(fallback.split.hint, null, 'another candidate: none of its hold');
  assert.equal(fallback.split.refusals, 0);
  assert.equal(fallback.split.pageId, null);
  assert.match(String(rules.withFigmaKnownPages), /getRememberedFigmaSplitState\(projectId, primaryKey, scopeKey, candidateKey\)/);
});
