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
      'FIGMA_MANIFEST_MAX_ITEMS', 'FIGMA_BACKGROUND_ROW_DECISIONS'].map(constant),
    'const figmaWrittenReadSequences = new Map();',
    'const figmaVerifiedReads = new Map();',
    'const figmaRowDocumentVersions = new Map();',
    source.slice(memoryAdapterStart, memoryAdapterEnd),
    ...[
      'getFigmaScanStateStore', 'getFigmaScopeKey', 'normalizeFigmaChangeTokenForState', 'normalizeFigmaDocumentVersion',
      'figmaDocumentMatchesToken',
      'getFigmaRowDocumentVersion', 'purgeFigmaScanStateForProject', 'purgeAllFigmaScanState', 'figmaChangeTokensMatch', 'figmaRowMatchesToken',
      'normalizeFigmaScanStateRow', 'readFigmaScanStateRow', 'figmaReadPaceMs', 'figmaStoredScopeEntryFromRow',
      'formatFigmaNextReadDelay', 'figmaRetryScopeEntry', 'createFigmaReadDecider', 'recordFigmaScanStateAfterRead',
      'clearFigmaAssetsCompleteForFileKeys', 'figmaScopeRank', 'normalizeFigmaFetchStatus',
      'normalizeFigmaFetchFailureReason', 'getFigmaTrackedFileScanStatus', 'figmaDeferredScopeEntry',
      'getFigmaFailureCategory', 'normalizeFigmaScanManifest',
      'getFigmaVersionToRemember', 'rememberFigmaScanVerifiedRead', 'rememberFigmaPackageVerifiedReads',
      'getFigmaVerifiedRow',
      // #384 fix c1 (R4): the status keeps a refused version check waiting.
      'hasFigmaVersionRefusal',
    ].map(name => extractTopLevelFunction(source, name)),
    'globalThis.rules = { createFigmaReadDecider, recordFigmaScanStateAfterRead, clearFigmaAssetsCompleteForFileKeys, '
      + 'getFigmaScanStateStore, figmaChangeTokensMatch, getFigmaTrackedFileScanStatus, getFigmaScopeKey, getFigmaFailureCategory, '
      + 'readFigmaScanStateRow, normalizeFigmaScanManifest, rememberFigmaPackageVerifiedReads, getFigmaVerifiedRow, '
      + 'getFigmaRowDocumentVersion, purgeFigmaScanStateForProject, purgeAllFigmaScanState, figmaRowDocumentVersions, '
      + 'figmaWrittenReadSequences, figmaDocumentMatchesToken };',
  ].join('\n');
  const context = {
    store: undefined,
    structuredClone,
    console: { warn() {} },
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

function completeRead(rules, { now = T0, durationMs = 2000, assetFetchStatus = 'success', ingestionComplete = true, token = TOKEN, manifests = undefined, fileFetchStatus = 'success', documentVersion, entry = {} } = {}) {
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

// ---------- Background checks and the version Package verified ----------

// Package at 43, from a kept document. The saved row stays at 42.
const VERIFIED = { ...TOKEN, version: '43', touchedAt: '2026-12-01T11:00:00Z' };
function verifyPackage(rules, { fileKey = 'KEY1', token = VERIFIED, sequence = 5, entry = {}, projectId = 'P1', documentVersion, rowSaved } = {}) {
  const scopeKey = rules.getFigmaScopeKey(TRACKED[0]);
  rules.figmaWrittenReadSequences.set(JSON.stringify([projectId, 'KEY1', scopeKey]), sequence);
  rules.rememberFigmaPackageVerifiedReads(projectId, [{
    fileKey, primaryKey: 'KEY1', readDecision: 'reused', scopeMode: 'current-page',
    lockStatus: 'locked', lockedPageId: '1:9', lockedPageName: 'Page Nine',
    fileFetchStatus: 'success', assetFetchStatus: 'success', ...entry,
  }], new Map([['KEY1\0' + fileKey, { scopeKey, changeToken: token, documentVersion, rowSaved }]]), sequence);
}
const checker = (rules, { tracked = TRACKED, projectId = 'P1', ...options } = {}) => rules.createFigmaReadDecider({
  projectId, scanTrackedFiles: tracked, trigger: 'timer', background: true, now: T0 + 60_000,
  verifiedRow: (...key) => rules.getFigmaVerifiedRow(projectId, ...key), readSequence: 9, ...options,
});
const see = (decider, changeToken, extra = {}) => decider.decide({ fileKey: 'KEY1', primaryKey: 'KEY1', changeToken, ...extra });

test('a background check compares with the version Package verified, in both directions', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  assert.equal(see(checker(rules), VERIFIED).reason, 'scan-now-only', 'the saved row alone calls it changed');
  verifyPackage(rules);
  const same = see(checker(rules), VERIFIED);
  assert.equal(same.reason, 'unchanged');
  assert.equal(same.scopeEntry.lockedPageId, '1:9', 'the page Package verified');
  assert.equal(same.scopeEntry.readDeferredReason, undefined);
  for (const [token, name] of [[{ ...VERIFIED, version: '44' }, 'a new edit'], [TOKEN, 'the saved version again']]) {
    for (const [rateLimitType, reason] of [[null, 'scan-now-only'], ['low', 'low-seat']]) {
      const changed = see(checker(rules, { rateLimitType }), token);
      assert.equal(changed.reason, reason, name);
      assert.equal(changed.scopeEntry.readDeferredReason, 'low-seat', name);
      assert.equal(changed.scopeEntry.repeatsStoredFailure, false, name);
      assert.equal(changed.scopeEntry.editConfirmed, true, name);
      assert.match(changed.scopeEntry.warning, /^Figma file updated\./, name);
    }
  }
  // Nothing was saved, and no pass that may read a document consults it.
  assert.equal(rules.readFigmaScanStateRow('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0])).changeToken.version, '42');
  for (const trigger of ['manual', 'link-change', 'timer', 'initial']) {
    const decider = checker(rules, { background: false, trigger, now: T0 + 3_600_000 });
    assert.equal(see(decider, VERIFIED), null, `${trigger} still reads`);
  }
});

test('only a finished, current Package read of that project and scope is compared', () => {
  const scope = [{ ...TRACKED[0], scopeMode: 'entire-file' }];
  for (const [name, options, using = {}] of [
    ['the photos did not finish', { entry: { assetFetchStatus: 'failed' } }],
    ['the document did not finish', { entry: { fileFetchStatus: 'failed' } }],
    ['no version was seen', { token: null }],
    ['a document read, which saved its own row', { entry: { readDecision: 'read' }, rowSaved: true }],
    ['an import whose row is still there', { entry: { readDecision: 'reused-complete' } }],
    ['another project', { projectId: 'P2' }],
    ['another scope', {}, { tracked: scope }],
  ]) {
    const rules = loadMainStateRules();
    completeRead(rules);
    verifyPackage(rules, options);
    assert.notEqual(see(checker(rules, using), VERIFIED).reason, 'unchanged', name);
  }
  // A document read whose row could not be saved is remembered instead.
  for (const token of [VERIFIED, { ...VERIFIED, version: null }]) {
    const unsaved = loadMainStateRules();
    completeRead(unsaved);
    verifyPackage(unsaved, { token, entry: { readDecision: 'read' } });
    assert.equal(see(checker(unsaved), token).reason, 'unchanged', 'the row was not saved');
    assert.equal(see(checker(unsaved), TOKEN).scopeEntry.editConfirmed, true, 'the version the saved row names');
  }
  const rules = loadMainStateRules();
  completeRead(rules);
  verifyPackage(rules);
  // A later read, or a later click that has not finished, took a new number.
  rules.figmaWrittenReadSequences.set(JSON.stringify(['P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0])]), 6);
  assert.equal(see(checker(rules), VERIFIED).reason, 'scan-now-only');
});

test('Package compares by the document version when its own version check gave none', () => {
  const timestamp = { source: 'meta', version: null, touchedAt: VERIFIED.touchedAt };
  const read = { entry: { readDecision: 'read' }, documentVersion: '43' };
  for (const token of [null, timestamp]) {
    const rules = loadMainStateRules();
    completeRead(rules);
    verifyPackage(rules, { ...read, token });
    assert.equal(see(checker(rules), VERIFIED).reason, 'unchanged');
    assert.equal(see(checker(rules), { ...VERIFIED, touchedAt: '2026-12-01T12:00:00Z' }).reason, 'unchanged',
      'only the version is known');
    for (const version of ['42', '44']) {
      const changed = see(checker(rules), { ...VERIFIED, version });
      assert.equal(changed.reason, 'scan-now-only', version);
      assert.match(changed.scopeEntry.warning, /^Figma file updated\./, version);
    }
    // With no live version there is only the timestamp, as with a saved row.
    assert.equal(see(checker(rules), timestamp).reason, token ? 'unchanged' : 'scan-now-only');
    assert.equal(see(checker(rules), { ...timestamp, touchedAt: '2026-12-01T12:00:00Z' }).reason, 'scan-now-only');
  }
  for (const [name, options] of [
    ['the document named no version', { ...read, token: null, documentVersion: null }],
    ['no document was read', { ...read, token: null, documentVersion: undefined }],
    ['the version check answered, so the saved row names it', { ...read, rowSaved: true }],
  ]) {
    const rules = loadMainStateRules();
    completeRead(rules);
    verifyPackage(rules, options);
    assert.equal(rules.getFigmaVerifiedRow('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0])), null, name);
  }
});

test('after a 404 Package compares by the version of its document, not the fallback', () => {
  const token = { ...VERIFIED, source: 'depth1' };
  const verify = options => {
    const rules = loadMainStateRules();
    completeRead(rules);
    verifyPackage(rules, { token, ...options });
    return rules;
  };
  for (const readDecision of ['read', 'reused', 'reused-complete']) {
    const entry = { readDecision };
    for (const rateLimitType of [null, 'low']) {
      const check = (rules, live) => see(checker(rules, { rateLimitType }), live);
      const rules = verify({ entry, documentVersion: '43' });
      assert.equal(check(rules, VERIFIED).reason, 'unchanged', readDecision);
      assert.equal(check(rules, { ...VERIFIED, touchedAt: '2026-12-01T12:00:00Z' }).reason, 'unchanged', 'only the version is known');
      // The file changed after the fallback, before Package read the document.
      const later = verify({ entry, documentVersion: '44' });
      assert.equal(check(later, { ...VERIFIED, version: '44' }).reason, 'unchanged', readDecision);
      for (const [other, live] of [
        [rules, { ...VERIFIED, version: '42' }], [rules, { ...VERIFIED, version: '44' }],
        [rules, { ...VERIFIED, version: null }], [later, VERIFIED],
        [verify({ entry }), VERIFIED], // no document version to compare with
      ]) {
        const changed = check(other, live);
        assert.equal(changed.reason, rateLimitType ? 'low-seat' : 'scan-now-only', `${readDecision} ${live.version}`);
        assert.match(changed.scopeEntry.warning, /^Figma file updated\./);
      }
    }
  }
  // /meta answered, so the saved row names the version, as before.
  for (const readDecision of ['read', 'reused-complete']) {
    const rules = verify({ token: VERIFIED, entry: { readDecision }, documentVersion: '43', rowSaved: true });
    assert.equal(rules.getFigmaVerifiedRow('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0])), null, readDecision);
  }
});

test('a scan remembers the version of its document only with the row it saved whole', () => {
  const fallback = { ...VERIFIED, source: 'depth1' };
  const scan = ({ token = fallback, version = '44', newer = 0, prepare = () => {}, ...result } = {}) => {
    const rules = loadMainStateRules();
    const scopeKey = rules.getFigmaScopeKey(TRACKED[0]);
    completeRead(rules);
    verifyPackage(rules, { documentVersion: '43', token: fallback, sequence: 5 });
    const decider = rules.createFigmaReadDecider({ projectId: 'P1', scanTrackedFiles: TRACKED, trigger: 'manual', now: T0 + 60_000 });
    assert.equal(see(decider, token), null, 'manual always reads');
    decider.decisions.get('KEY1\0KEY1').documentVersion = version;
    rules.figmaWrittenReadSequences.set(JSON.stringify(['P1', 'KEY1', scopeKey]), Math.max(6, newer));
    prepare(rules, scopeKey);
    rules.recordFigmaScanStateAfterRead({
      projectId: 'P1', decisions: decider.decisions, ingestionComplete: true, readSequence: 6, rememberVersion: true, now: T0 + 60_000,
      manifests: { KEY1: [['r', 'a']] },
      ...result,
      scopeEntries: [{
        fileKey: 'KEY1', primaryKey: 'KEY1', readDecision: 'read', readDurationMs: 1, changeToken: token,
        scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One',
        fileFetchStatus: 'success', assetFetchStatus: 'success', ...result.entry,
      }],
    });
    return { rules, scopeKey, row: rules.getFigmaVerifiedRow('P1', 'KEY1', scopeKey) };
  };
  for (const token of [fallback, null, { ...VERIFIED, version: null }, { ...VERIFIED, version: '43' }]) {
    const { rules, scopeKey, row } = scan({ token });
    assert.equal(row.documentVersion, '44', 'the document, not the check');
    const saved = rules.readFigmaScanStateRow('P1', 'KEY1', scopeKey);
    assert.equal(saved.documentVersion, undefined, 'it is not saved');
    assert.deepEqual({ ...row, documentVersion: undefined, manifest: undefined }, { ...saved, documentVersion: undefined, manifest: undefined });
    assert.equal(row.manifest, null, 'nor is the saved inventory kept twice');
    assert.equal(see(checker(rules), { ...VERIFIED, version: '44' }).reason, 'unchanged');
    // The version /meta gave for this read is no edit either. A fallback's is not /meta's.
    const own = token?.source === 'meta' && token.version;
    for (const version of ['43', '45']) {
      const { reason, scopeEntry } = see(checker(rules), { ...VERIFIED, version });
      assert.deepEqual([reason, !!scopeEntry.editConfirmed], version === own ? ['unchanged', false] : ['scan-now-only', true]);
    }
  }
  for (const [name, options] of [
    ['the saved row names it', { token: { ...VERIFIED, version: '44' } }],
    ['the document named no version', { version: null }],
    ['the import did not finish', { ingestionComplete: false }],
    ['the photos did not load', { entry: { assetFetchStatus: 'failed' } }],
    ['the document did not load', { entry: { fileFetchStatus: 'failed' } }],
    ['Package, which has its renders to verify first', { rememberVersion: false }],
    ['the row changed since', { prepare: rules => completeRead(rules, { now: T0 + 1 }) }],
    ['the row was refused', { prepare: rules => { rules.getFigmaScanStateStore().putFigmaScanState = () => false; } }],
  ]) assert.equal(scan(options).row, null, name);
  // A newer Package click has already answered for the file.
  const { row } = scan({ newer: 7, prepare: rules => verifyPackage(rules, { documentVersion: '45', token: fallback, sequence: 7 }) });
  assert.equal(row.documentVersion, '45');
});

test('a saved import knows the version of its document until its row changes', () => {
  const rules = loadMainStateRules();
  const scopeKey = rules.getFigmaScopeKey(TRACKED[0]);
  const token = { ...VERIFIED, source: 'depth1' };
  const row = () => rules.readFigmaScanStateRow('P1', 'KEY1', scopeKey);
  const version = () => rules.getFigmaRowDocumentVersion(row());
  assert.equal(version(), undefined, 'nothing saved yet');
  completeRead(rules, { token, documentVersion: '44' });
  assert.equal(version(), '44', 'the document, not the fallback');
  assert.equal(row().documentVersion, undefined, 'it is not saved');
  // A click that stops before it is finished takes a new number. The import stays the same.
  rules.figmaWrittenReadSequences.set(JSON.stringify(['P1', 'KEY1', scopeKey]), 9);
  assert.equal(version(), '44');
  for (const other of [{ projectId: 'P2' }, { primaryKey: 'KEY2' }, { scopeKey: 'other' }, { updatedAt: row().updatedAt + 1 }]) {
    assert.equal(rules.getFigmaRowDocumentVersion({ ...row(), ...other }), undefined, JSON.stringify(other));
  }
  // A write that is refused changes neither.
  const store = rules.getFigmaScanStateStore(), put = store.putFigmaScanState;
  store.putFigmaScanState = () => false;
  completeRead(rules, { token, documentVersion: '45', now: T0 + 1 });
  store.putFigmaScanState = put;
  assert.equal(version(), '44');
  completeRead(rules, { token, documentVersion: '45', now: T0 + 2 });
  assert.equal(version(), '45');
  // Known to be missing is not the same as unknown.
  completeRead(rules, { token, now: T0 + 3 });
  assert.equal(version(), null);
  completeRead(rules, { token, documentVersion: '46', now: T0 + 4 });
  rules.clearFigmaAssetsCompleteForFileKeys('P1', ['KEY1']);
  assert.equal(version(), undefined, 'another writer');
  completeRead(rules, { token, documentVersion: '47', now: T0 + 5 });
  rules.purgeFigmaScanStateForProject('P2');
  assert.equal(version(), '47', 'another project');
  rules.purgeFigmaScanStateForProject('P1');
  assert.equal(rules.figmaRowDocumentVersions.size, 0);
  completeRead(rules, { token, documentVersion: '48' });
  rules.purgeAllFigmaScanState();
  assert.equal(rules.figmaRowDocumentVersions.size, 0);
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
  for (const [source, version, document, matches] of [
    ['depth1', '43', '43', true], ['depth1', '43', '44', false], ['depth1', '43', '42', false],
    ['depth1', '43', undefined, false], ['depth1', '43', '', false], ['depth1', null, '43', false], ['depth1', null, undefined, false],
    ['meta', '43', '43', true], ['meta', '43', '44', false], ['meta', '43', '42', false],
    // The document of an unedited file can leave its version out, or /meta its own.
    ['meta', '43', undefined, true], ['meta', null, '43', true], ['meta', null, undefined, true],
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

test('after a restart a fallback row is compared by version, if it kept its import and is the last read', () => {
  const live = { ...VERIFIED, source: 'meta' };
  const setUp = (document, manifests = { KEY1: [['r', 'a1']] }) => {
    const rules = loadMainStateRules();
    completeRead(rules, { token: { ...VERIFIED, source: 'depth1' }, documentVersion: document, manifests });
    return rules;
  };
  const check = (rules, options, token = live) => see(checker(rules, { lastRead: () => 0, ...options }), token);
  assert.equal(check(setUp('43')).reason, 'unchanged');
  // Each of these still says that the file was updated.
  for (const [name, seen] of Object.entries({
    'another live version': check(setUp('43'), {}, { ...live, version: '44' }),
    'a document of another version': check(setUp('44')),
    'no saved inventory': check(setUp('43', null)),
    'a later read that was not saved': check(setUp('43'), { lastRead: () => 7 }),
    'no live version': check(setUp('43'), {}, { ...live, version: null }),
  })) {
    assert.equal(seen.reason, 'scan-now-only', name);
    assert.equal(seen.scopeEntry.editConfirmed, true, name);
  }
});

test('a check confirms an edit exactly when it says that the file was updated', () => {
  const edited = { ...TOKEN, version: '43' };
  const later = { ...TOKEN, touchedAt: '2026-12-01T12:00:00Z' };
  const confirmed = (token, { limited = false, linkOnly = false, extra, ...read } = {}) => {
    const rules = loadMainStateRules();
    if (read.read !== false) completeRead(rules, read);
    if (linkOnly) { // the row a link check writes has no read
      const row = rules.readFigmaScanStateRow('P1', 'KEY1', rules.getFigmaScopeKey(TRACKED[0]));
      rules.getFigmaScanStateStore().putFigmaScanState({ ...row, lastReadEndedAt: null, documentComplete: false, assetsComplete: false });
    }
    const { reason, scopeEntry } = see(checker(rules, limited ? { rateLimitType: 'low' } : {}), token, extra);
    assert.equal(scopeEntry.editConfirmed === true, /^Figma file updated\./.test(scopeEntry.warning), JSON.stringify([token, read, extra]));
    return [reason, scopeEntry.editConfirmed === true];
  };
  for (const limited of [false, true]) {
    const updated = [limited ? 'low-seat' : 'scan-now-only', true];
    assert.deepEqual(confirmed(edited, { limited }), updated, 'an edit');
    assert.deepEqual(confirmed(later, { limited }), updated, 'a later edit time');
    assert.deepEqual(confirmed(edited, { limited, assetFetchStatus: 'failed' }), updated, 'an edit after a failed read');
    // When nothing can be compared, the file counts as changed.
    const fallback = { ...TOKEN, source: 'depth1' };
    const unnamed = { ...TOKEN, version: null };
    assert.deepEqual(confirmed(TOKEN, { limited, token: null }), updated, 'a row without a version');
    assert.deepEqual(confirmed(unnamed, { limited }), updated, 'a check without a version');
    assert.deepEqual(confirmed({ ...later, version: null }, { limited, token: fallback }), updated, 'only a time after a fallback');
    assert.deepEqual(confirmed(edited, { limited, token: fallback }), updated, 'an edit after a fallback');
    // None of these says so.
    assert.deepEqual(confirmed(TOKEN, { limited }), ['unchanged', false]);
    assert.deepEqual(confirmed(edited, { limited, read: false }), [updated[0], false], 'a file never read');
    assert.deepEqual(confirmed(edited, { limited, linkOnly: true }), [updated[0], false], 'a file with only its link checked');
    assert.deepEqual(confirmed(null, { limited, extra: { metadataRefused: true } }), ['version-check-refused', false]);
    assert.deepEqual(confirmed(null, { limited, extra: { metadataFailed: true } }), ['background-version-only', false]);
    assert.deepEqual(confirmed(TOKEN, { limited, assetFetchStatus: 'failed' }), ['background-version-only', false], 'a stored failure again');
    assert.deepEqual(confirmed(TOKEN, { limited, assetFetchStatus: 'failed', entry: { assetFetchFailureReason: 'rate-limited' } }),
      [updated[0], false], 'a stored rate limit');
  }
});

test('a check Package has answered since no longer confirms an edit', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  const decider = checker(rules);
  const { reason, scopeEntry } = see(decider, VERIFIED);
  const entry = { ...scopeEntry, primaryKey: 'KEY1', fileKey: 'KEY1', changeToken: VERIFIED, readDecision: reason };
  assert.equal(decider.recompare(entry).editConfirmed, true, 'nothing newer');
  verifyPackage(rules);
  assert.equal(decider.recompare(entry).editConfirmed, false);
  assert.equal(decider.recompare({ ...entry, changeToken: { ...VERIFIED, version: '44' } }).editConfirmed, true, 'a newer edit');
});

test('a fallback key Package verified replaces the key the saved row resolved', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  verifyPackage(rules, { fileKey: 'KEY2' });
  const tracked = [{ ...TRACKED[0], candidateSource: 'primary' }, { ...TRACKED[0], key: 'KEY2', candidateSource: 'fallback' }];
  const decider = checker(rules, { tracked });
  const allChangeTokens = { KEY1: { ...TOKEN, version: '50' }, KEY2: VERIFIED };
  assert.equal(see(decider, allChangeTokens.KEY1, { allChangeTokens }).omit, true);
  assert.equal(see(decider, VERIFIED, { fileKey: 'KEY2', allChangeTokens }).reason, 'unchanged');
});

// What the poll keeps of a check until it lands.
const seen = (decider, changeToken) => {
  const { reason, scopeEntry } = see(decider, changeToken);
  return { ...scopeEntry, fileKey: 'KEY1', primaryKey: 'KEY1', changeToken, readDecision: reason };
};

test('a check decided before Package finished is compared again when it lands', () => {
  const rules = loadMainStateRules();
  completeRead(rules);
  // It started before Package's read, number 5.
  const decider = checker(rules, { rateLimitType: 'low', readSequence: 4 });
  const early = changeToken => seen(decider, changeToken);
  const [same, edited] = [VERIFIED, { ...VERIFIED, version: '44' }].map(early);
  assert.equal(same.readDecision, 'low-seat');
  assert.equal(decider.recompare(same), same, 'Package has verified nothing yet');
  verifyPackage(rules);
  const again = decider.recompare(same);
  assert.equal(again.readDecision, 'unchanged');
  assert.equal(again.readDeferredReason, null);
  assert.equal(again.warning, null);
  assert.equal(again.lockedPageId, '1:9');
  assert.equal(edited.readDeferredReason, 'low-seat');
  assert.equal(decider.recompare(edited), edited, 'a real edit keeps its own answer');
  // One that saw the version before the edit never turns into a new notice.
  for (const readDecision of ['unchanged', 'background-version-only', 'refused-cooldown']) {
    const before = { ...early(TOKEN), readDecision };
    assert.equal(decider.recompare(before), before, readDecision);
  }
  // Live answers, reads and other keys are left as they are.
  for (const extra of [
    { readDecision: 'version-not-checked' }, { readDecision: 'version-check-refused' }, { readDecision: 'read' },
    { readDecision: 'rate-limit-policy' }, { readDecision: undefined }, { fileKey: 'KEY2' }, { changeToken: null },
  ]) {
    const entry = { ...same, ...extra };
    assert.equal(decider.recompare(entry), entry, JSON.stringify(extra));
  }
  // The same check, answered only after Package finished at read number 5.
  const late = checker(rules, { rateLimitType: 'low', readSequence: 4 });
  assert.equal(see(late, TOKEN).reason, 'unchanged', 'the version before the edit is not a new edit');
  assert.equal(see(late, VERIFIED).reason, 'low-seat');
  assert.equal(late.recompare({ ...same }).readDecision, 'unchanged');
  assert.equal(see(checker(rules, { rateLimitType: 'low', readSequence: 6 }), TOKEN).reason, 'low-seat',
    'a check that started afterwards did see it change');
  const reader = checker(rules, { background: false });
  assert.equal(reader.recompare(same), same, 'only a background pass');
});

test('a check that started after Package read the document reports any other version as an edit', () => {
  for (const save of [false, true]) {
    for (const [rateLimitType, reason] of [[null, 'scan-now-only'], ['low', 'low-seat']]) {
      const rules = loadMainStateRules();
      completeRead(rules);
      const scopeKey = rules.getFigmaScopeKey(TRACKED[0]);
      let rowRead = 2;
      const options = { rateLimitType, savedRowRead: () => rowRead };
      // Both checks saw their version while the photos of read 5 downloaded.
      const [after, before] = [6, 4].map(readSequence => checker(rules, { ...options, readSequence }));
      const answers = [TOKEN, VERIFIED, { ...VERIFIED, version: '44' }];
      const [older, same, newer] = answers.map(token => seen(after, token));
      const earlier = answers.map(token => seen(before, token));
      assert.equal(older.readDecision, 'unchanged', 'the row saved before Package still names it');
      for (const entry of [older, same, newer]) assert.equal(after.recompare(entry), entry, 'Package has not finished');
      if (save) {
        // A document read whose version check answered saves its own row.
        completeRead(rules, { token: VERIFIED, now: T0 + 30_000 });
        assert.equal(rules.readFigmaScanStateRow('P1', 'KEY1', scopeKey).changeToken.version, '43');
        rowRead = 5;
      } else verifyPackage(rules);
      for (const entry of [older, newer]) {
        const again = after.recompare(entry);
        assert.equal(again.readDecision, reason);
        assert.equal(again.readDeferredReason, 'low-seat');
        assert.equal(again.repeatsStoredFailure, false);
        assert.match(again.warning, /^Figma file updated\./);
        assert.deepEqual(after.recompare(again), again, 'the same answer when it is judged twice');
      }
      const again = after.recompare(same);
      assert.equal(again.readDecision, 'unchanged');
      assert.equal(again.warning, null);
      // The older check may have seen the file before the edit Package read.
      for (const entry of [earlier[0], earlier[2]]) assert.equal(before.recompare(entry), entry);
      assert.equal(before.recompare(earlier[1]).readDecision, save ? earlier[1].readDecision : 'unchanged');
    }
  }
});
