'use strict';
// PR-3b-2 "Figma reads off the watcher slot": the read lane (single-flight
// with reference-counted owners and aborts), the one commit path and its
// package check, the retries, and the review-closed IPC.  The real main.js
// functions run in a vm context with the rest of main stubbed.

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function extractTopLevelFunction(name) {
  let start = MAIN.indexOf(`\nfunction ${name}(`);
  if (start < 0) start = MAIN.indexOf(`\nasync function ${name}(`);
  assert.ok(start >= 0, `main.js defines ${name}`);
  let depth = 0;
  let seenBody = false;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  const bodyStart = MAIN.indexOf(') {', start);
  for (let index = bodyStart + 2; index < MAIN.length; index++) {
    const char = MAIN[index];
    const next = MAIN[index + 1];
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index++; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '/' && next === '/') { lineComment = true; index++; continue; }
    if (char === '/' && next === '*') { blockComment = true; index++; continue; }
    if (char === '\'' || char === '"' || char === '`') { quote = char; continue; }
    if (char === '{') { depth++; seenBody = true; }
    if (char === '}') depth--;
    if (seenBody && depth === 0) return MAIN.slice(start + 1, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function extractConstant(name) {
  const match = MAIN.match(new RegExp(`\\nconst ${name} = [^\\n]*;`));
  assert.ok(match, `main.js defines ${name}`);
  return match[0].trim();
}

function extractIpcHandler(channel) {
  const start = MAIN.indexOf(`registerTrustedIpcHandler('${channel}'`);
  assert.ok(start >= 0, `main.js registers ${channel}`);
  const end = MAIN.indexOf('\n});\n', start);
  return MAIN.slice(start, end + 4);
}

const LANE_FUNCTIONS = [
  'figmaReadLaneError', 'openFigmaReadOwner', 'leaveFigmaRead', 'closeFigmaReadOwner', 'closeFigmaReadOwners',
  'joinFigmaRead', 'createFigmaLaneReadFile',
  'beginPackageReviewPreparing', 'endPackageReviewPreparing', 'getOpenPackageReviewSnapshot',
  'isFigmaCommitBlockedByPackage', 'captureFigmaCommitFence', 'isFigmaCommitFenceCurrent',
  'clearFigmaCommitRetryTimer', 'scheduleFigmaCommitRetry', 'scheduleFigmaCommitReviewExpiryRetry',
  'clearPendingFigmaCommits', 'retryPendingFigmaCommits', 'submitFigmaCommit', 'attemptFigmaCommit',
  'commitFigmaScanResult', 'hasInFlightPackageInputScan',
  'nextFigmaReadSequence', 'getFigmaReadOrderKeys', 'isFigmaReadSuperseded', 'noteFigmaReadWritten',
  'clearFigmaWrittenReadSequences', 'figmaOutcomeCarriesRead', 'figmaOutcomeReplacesHeld',
  'invalidatePackageReviewForProject', 'invalidateAllPackageReviews',
  'figmaChangeTokenKey', 'rememberFigmaDocumentSummary', 'getReusableFigmaDocumentSummary', 'forgetFigmaDocumentSummaries',
  'normalizeFigmaChangeTokenForState', 'normalizeFigmaDocumentVersion', 'figmaDocumentMatchesToken', 'figmaChangeTokensMatch',
  'getFigmaPrePackageReadProgress', 'figmaStillReadingResult',
  'applyFigmaNoticeOutcome', 'commitFigmaImportJob', 'figmaNoticeFromOutcome', 'applyHeldFigmaNotice',
  'figmaKeyReadSequence', 'scheduleFigmaCommitContinuation',
  'getSupersededFigmaPrimaryKeys', 'applyFigmaReadOrder', 'isFigmaOutcomeWhollyStale', 'releaseHeldFigmaNotice',
  'noteFigmaImportStaleFileKeys', 'dropStaleFigmaImportItems', 'figmaOutcomeReadEveryFile',
  // PR #385 (P4): the poll tail passes the files its read resolved.
  'getFigmaCompletelyReadFileKeys',
  // #384 fix c3 (Neon/Fable): the refused-version-check count a commit's
  // activity check reads (main.js), missing from this isolated harness.
  'getFigmaRefusedVersionCheckCount',
];

// Loads the lane and commit functions with a controllable world around them.
function loadLane({ now = () => Date.now() } = {}) {
  const calls = [];
  const world = {
    scopeRevision: new Map(),
    activation: new Map(),
    coordinatorPaused: false,
    slot: 'run', // 'run' | a skip reason the coordinator returns
    hasToken: true,
  };
  const context = {
    console: { log() {}, warn() {}, error() {} },
    Date: { now },
    setTimeout,
    clearTimeout,
    AbortController,
    Promise,
    Map,
    Set,
    JSON,
    Number,
    Array,
    Math,
    scanInFlight: new Set(),
    packageInFlight: false,
    packageReviewSnapshots: new Map(),
    currentPackageReviewTokenByProject: new Map(),
    figmaConnectionGeneration: 0,
    PACKAGE_REVIEW_TOKEN_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    watcherCoordinators: new Map(),
    calls,
    world,
    getFigmaScopeRevision: projectId => world.scopeRevision.get(projectId) || 0,
    isActiveWatchingProject: (projectId, token) => world.activation.get(projectId) === token,
    getFigmaScopeKey: entry => `scope:${entry && entry.scopeMode}`,
    hasInFlightAssetBaselineScan: () => false,
    // The coordinator slot: runs the work at once, or answers with a skip.
    runBackgroundWatcherOperation: async (projectId, kind, work) => {
      calls.push(['slot', projectId, kind]);
      if (world.slot !== 'run') return { skipped: true, reason: world.slot };
      return work(1);
    },
    // Writes the commit makes, recorded in order.
    updateFigmaSessionRateLimitWarning: projectId => { calls.push(['write:rate-limit-warning', projectId]); return true; },
    markProjectFigmaConnectionUnavailable: projectId => { calls.push(['write:connection', projectId]); return true; },
    sendToRenderer: (channel, payload) => calls.push(['event', channel, payload && payload.projectId]),
    figmaRateLimitWarning: () => 'rate limited',
    setImmediate,
    // The import job's writes (PR-4), recorded in order.  Each chunk takes
    // world.chunkSize items.
    ensureProjectFigmaSession: projectId => calls.push(['write:session', projectId]),
    mergeFigmaScopeEntriesIntoSession: (projectId, entries) => {
      calls.push(['write:merge', projectId]);
      (world.mergedEntries = world.mergedEntries || []).push(entries);
      return null;
    },
    clearFigmaRateLimitState: projectId => { calls.push(['write:clear-rate-limit', projectId]); return false; },
    insertDownloadedFigmaAssetChunk: (projectId, items) => {
      const taken = items.slice(0, world.chunkSize || 2);
      if (world.chunkSpinMs) { const until = Date.now() + world.chunkSpinMs; while (Date.now() < until) { /* a write's time */ } }
      calls.push(['write:chunk', projectId, taken.map(item => item.id)]);
      return { consumed: taken.length, addedCount: taken.length, complete: true, elapsedMs: 1 };
    },
    lastFileActivity: new Map(),
    inactivityNotified: new Set(),
    recordFigmaScanStateAfterRead: ({ projectId, manifests, ingestionComplete }) => (
      calls.push(['write:scan-state', projectId, { manifests, ingestionComplete }])
    ),
    // What the tail notes of a read (tests/figma-change-detection.test.js).
    getFigmaInventoryScopes: () => new Map(),
    compareFigmaInventory: () => ({ exact: new Set() }),
    createFigmaScanStateRow: () => null,
    chooseFigmaReadEntries: (entries, accepts) => new Map((entries || []).filter(accepts).map(entry => [entry.primaryKey, entry])),
    completeFigmaAssetBaselineScan: projectId => calls.push(['write:baseline', projectId]),
    // Structural round: the tail's first-import record clear, recorded apart
    // from `calls` so the earlier write orders are unchanged.
    clearFigmaFirstImportRecord: (projectId) => { (world.firstImportCleared = world.firstImportCleared || []).push(projectId); return true; },
    // #384 fix c4 (883): a rate-limited head ends the version refusals of
    // the files whose own /meta answered (PR-7 round 9, main.js
    // clearFigmaVersionRefusalsAnswered).  Recorded apart from `calls`, so
    // the earlier write orders are unchanged; this harness's world holds no
    // refused file, so, as the real function does then, it changes nothing.
    clearFigmaVersionRefusalsAnswered: (projectId, answeredKeys) => {
      (world.versionRefusalsCleared = world.versionRefusalsCleared || []).push([projectId, answeredKeys || null]);
      return null;
    },
    // PR-4 fix round 3: the tail's baseline step (no initial snapshot here).
    runAfterFigmaInitialSnapshot: (projectId, activationToken, work) => { work(); return 'ran'; },
    resolveFigmaBaselinePendingAt: () => 1,
    relabelFigmaAutoRows: () => false,
    refreshExistingFigmaAssetMetadata: () => false,
    sendProjectFileStateToRenderer: projectId => calls.push(['event', 'file-state', projectId]),
    getProjects: () => [],
    getProjectByIdFast: () => null,
    sanitizeFigmaRendererIssues: issues => issues || [],
    sanitizeFigmaRendererIssue: (issue, fallback) => issue || fallback,
    figmaScanTimestamps: new Map(),
    stopFigmaPolling: () => {},
    registerTrustedIpcHandler: (channel, handler) => { context.handlers[channel] = handler; },
    handlers: {},
  };
  const code = [
    extractConstant('FIGMA_PREPACKAGE_READ_WAIT_MS'),
    extractConstant('FIGMA_COMMIT_RETRY_BACKOFF_MS'),
    'const figmaReadRegistry = new Map();',
    'const figmaReadOwners = new Map();',
    'let figmaReadOwnerSequence = 0;',
    'const figmaPendingCommits = new Map();',
    'const figmaCommitInProgress = new Set();',
    'const figmaCommitRetryTimers = new Map();',
    'const packageReviewPreparing = new Map();',
    'let figmaReadSequence = 0;',
    'const figmaDocumentSummaries = new Map();',
    'const figmaPackageAssetChecks = new Map();',
    'const figmaVerifiedRenderBytes = new Map();',
    extractConstant('FIGMA_LOCK_FIELDS'),
    extractConstant('FIGMA_STORED_ROW_READ_DECISIONS'),
    'const figmaPendingNotices = new Map();',
    'const figmaRowReadSequences = new Map();',
    'const figmaRateLimitBackoffSetAt = new Map();',
    'const figmaPrePackageReadOwners = new Map();',
    "const FIGMA_STILL_READING_ERROR = 'figma_still_reading';",
    "const FIGMA_SCOPE_CURRENT_PAGE = 'current-page';",
    'const figmaWrittenReadSequences = new Map();',
    'let packageReviewAuthorizationSequence = 0;',
    'const verifiedPsdProofHandoffs = new Map();',
    ...LANE_FUNCTIONS.map(extractTopLevelFunction),
    MAIN.slice(MAIN.indexOf('// --- What Crate has heard of a linked file, and what it has of it ---'), MAIN.indexOf('\nfunction normalizeFigmaScanStateRow(')),
    extractIpcHandler('projects:package-review-closed'),
    `globalThis.lane = { ${LANE_FUNCTIONS.join(', ')}, figmaReadRegistry, figmaReadOwners, figmaPendingCommits,
      figmaCommitInProgress, figmaCommitRetryTimers, packageReviewPreparing, figmaDocumentSummaries, figmaPackageAssetChecks, figmaHeard, figmaContents, hearFigmaCheck, getFigmaHeard, figmaVerifiedRenderBytes, figmaPrePackageReadOwners,
      figmaPendingNotices, figmaRowReadSequences, figmaWrittenReadSequences, figmaRateLimitBackoffSetAt };`,
  ].join('\n');
  vm.createContext(context);
  vm.runInContext(code, context);
  return { lane: context.lane, context, calls, world };
}

// Values from the vm context have that context's prototypes.
const plain = value => JSON.parse(JSON.stringify(value));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const TOKEN_A = '11111111-1111-4111-8111-111111111111';
const TOKEN_B = '22222222-2222-4222-8222-222222222222';

function openReview(context, projectId, token, expiresAt) {
  context.packageReviewSnapshots.set(token, { projectId, expiresAt });
  context.currentPackageReviewTokenByProject.set(projectId, token);
}

function pendingOutcome(lane, world, projectId, extra = {}) {
  world.activation.set(projectId, 'act-1');
  return { ...lane.captureFigmaCommitFence(projectId, 'act-1'), kind: 'rate-limit-backoff', retryAt: 10, scanStartedAt: 1, warning: 'w', ...extra };
}

// ---------- the read lane ----------

test('one read runs per file and scope; a second owner joins it, and both get the result', async () => {
  const { lane } = loadLane();
  const poll = lane.openFigmaReadOwner('P1', 'session');
  const prePackage = lane.openFigmaReadOwner('P1', 'pre-package');
  const gate = deferred();
  let runs = 0;
  const run = () => { runs += 1; return gate.promise; };
  const identity = { primaryKey: 'KEY', scopeKey: 'S', fileKey: 'KEY' };
  const first = lane.joinFigmaRead(poll, identity, run);
  const second = lane.joinFigmaRead(prePackage, identity, run);
  await Promise.resolve();
  assert.equal(runs, 1);
  assert.equal(lane.figmaReadRegistry.size, 1);
  gate.resolve({ value: 7 });
  assert.deepEqual(await first, { value: 7 });
  assert.deepEqual(await second, { value: 7 });
  assert.equal(lane.figmaReadRegistry.size, 0, 'an ended read is never kept');

  // A different candidate key, project or scope is a different read.
  const keys = [
    [poll, { primaryKey: 'KEY', scopeKey: 'S', fileKey: 'ALT' }],
    [poll, { primaryKey: 'KEY', scopeKey: 'T', fileKey: 'KEY' }],
    [lane.openFigmaReadOwner('P2', 'session'), identity],
  ];
  runs = 0;
  await Promise.all(keys.map(([owner, id]) => lane.joinFigmaRead(owner, id, () => { runs += 1; return 1; })));
  assert.equal(runs, 3);
});

test('closing one owner leaves a shared read running; the last owner stops it (socket signal aborts)', async () => {
  const { lane } = loadLane();
  const poll = lane.openFigmaReadOwner('P1', 'session');
  const prePackage = lane.openFigmaReadOwner('P1', 'pre-package');
  let readSignal = null;
  const gate = deferred();
  const run = signal => { readSignal = signal; return gate.promise; };
  const identity = { primaryKey: 'KEY', scopeKey: 'S', fileKey: 'KEY' };
  const pollWait = lane.joinFigmaRead(poll, identity, run);
  const packageWait = lane.joinFigmaRead(prePackage, identity, run);
  await Promise.resolve();

  // stopFigmaPolling closes only session owners.
  assert.equal(lane.closeFigmaReadOwners('P1', ['session']), 1);
  await assert.rejects(pollWait, error => error._crateFigmaLaneReason === 'aborted');
  assert.equal(readSignal.aborted, false, 'the package scan still waits on the read');
  assert.equal(poll.signal.aborted, true, "the closed owner's own downloads stop");

  lane.closeFigmaReadOwner(prePackage);
  await assert.rejects(packageWait, error => error._crateFigmaLaneReason === 'aborted');
  assert.equal(readSignal.aborted, true, 'the last owner stops the read');
  assert.equal(lane.figmaReadRegistry.size, 0);
  gate.resolve('late');
});

test('scope, connection, delete and quit close every owner of a project or of all projects', async () => {
  const { lane } = loadLane();
  const signals = [];
  const start = (projectId, kind) => {
    const owner = lane.openFigmaReadOwner(projectId, kind);
    const wait = lane.joinFigmaRead(owner, { primaryKey: 'K', scopeKey: 'S', fileKey: 'K' }, signal => {
      signals.push({ projectId, kind, signal });
      return new Promise(() => {});
    });
    wait.catch(() => {});
    return wait;
  };
  start('P1', 'session');
  start('P1', 'pre-package');
  start('P2', 'session');
  await Promise.resolve();
  // A link or scope change (and projects:delete) closes the project's owners.
  assert.equal(lane.closeFigmaReadOwners('P1'), 2);
  assert.equal(signals.filter(entry => entry.projectId === 'P1').every(entry => entry.signal.aborted), true);
  assert.equal(signals.find(entry => entry.projectId === 'P2').signal.aborted, false);
  // A connection change, delete-all and quit close every owner.
  assert.equal(lane.closeFigmaReadOwners(null), 1);
  assert.equal(signals.every(entry => entry.signal.aborted), true);
  assert.equal(lane.figmaReadOwners.size, 0);
  assert.equal(lane.figmaReadRegistry.size, 0);

  // The hooks are wired where the plan says.
  const fn = name => extractTopLevelFunction(name);
  assert.match(fn('advanceFigmaScopeRevision'), /closeFigmaReadOwners\(projectId\)/);
  assert.match(fn('advanceFigmaConnectionGeneration'), /closeFigmaReadOwners\(null\)/);
  assert.match(fn('stopFigmaPolling'), /closeFigmaReadOwners\(projectId, \['session'\]\)/);
  assert.match(extractIpcHandler('projects:delete'), /closeFigmaReadOwners\(id\)/);
  assert.match(extractIpcHandler('projects:delete-all'), /closeFigmaReadOwners\(null\)/);
  const quit = MAIN.slice(MAIN.indexOf("app.on('before-quit'"), MAIN.indexOf("app.on('before-quit'") + 1200);
  assert.match(quit, /closeFigmaReadOwners\(null\)/);
  assert.match(MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('figma:disconnect'")), /closeFigmaReadOwners\(null\)/);
});

test('a bounded wait ends at its deadline and, as the only owner, stops the read', async () => {
  const { lane } = loadLane();
  const owner = lane.openFigmaReadOwner('P1', 'pre-package');
  let readSignal = null;
  const started = Date.now();
  await assert.rejects(lane.joinFigmaRead(owner, { primaryKey: 'K', scopeKey: 'S', fileKey: 'K' }, signal => {
    readSignal = signal;
    return new Promise(() => {});
  }, { deadlineAt: Date.now() + 40 }), error => error._crateFigmaLaneReason === 'timeout');
  assert.ok(Date.now() - started < 1000);
  assert.equal(readSignal.aborted, true);
  // The pre-package pass waits FIGMA_PREPACKAGE_READ_WAIT_MS on the lane.
  assert.match(MAIN, /const FIGMA_PREPACKAGE_READ_WAIT_MS = 120_000;/);
  const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  assert.match(prePackage, /openFigmaReadOwner\(projectId, 'pre-package'\)/);
  assert.match(prePackage, /deadlineAt: Date\.now\(\) \+ FIGMA_PREPACKAGE_READ_WAIT_MS/);
  // PR-3b-3: the finally also forgets the owner it published for progress.
  assert.match(prePackage, /finally \{[^}]{0,200}closeFigmaReadOwner\(prePackageReadOwner\);/);
});

test('a closed owner cannot join a read', async () => {
  const { lane } = loadLane();
  const owner = lane.openFigmaReadOwner('P1', 'session');
  lane.closeFigmaReadOwner(owner);
  let runs = 0;
  await assert.rejects(lane.joinFigmaRead(owner, { fileKey: 'K' }, () => { runs += 1; }), error => error._crateFigmaLaneReason === 'aborted');
  assert.equal(runs, 0);
});

// ---------- the package check and commits ----------

test('each package condition holds a commit, and only an unexpired review of the same project counts', () => {
  const { lane, context } = loadLane();
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), false);
  context.scanInFlight.add('P1');
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), true, 'pre-package scan');
  context.scanInFlight.clear();
  context.watcherCoordinators.set('P1', { snapshot: () => ({ packageScanActive: true }) });
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), true, 'coordinator paused for a package scan');
  context.watcherCoordinators.clear();
  lane.beginPackageReviewPreparing('P1');
  lane.beginPackageReviewPreparing('P1');
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), true, 'review preparation');
  lane.endPackageReviewPreparing('P1');
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), true, 'reference-counted');
  lane.endPackageReviewPreparing('P1');
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), false);
  context.packageInFlight = true;
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), true, 'packaging');
  context.packageInFlight = false;
  openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), true, 'open review');
  assert.equal(lane.isFigmaCommitBlockedByPackage('P2'), false, 'another project is not held by it');
  context.packageReviewSnapshots.get(TOKEN_A).expiresAt = Date.now() - 1;
  assert.equal(lane.isFigmaCommitBlockedByPackage('P1'), false, 'an expired review no longer holds');
});

test('a commit never waits: under the package check it is skipped, kept and retried on close', async () => {
  const { lane, context, calls, world } = loadLane();
  openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
  const outcome = pendingOutcome(lane, world, 'P1');
  const result = await lane.submitFigmaCommit('P1', outcome);
  assert.equal(result.skipped, true);
  assert.equal(result.commitPending, true);
  assert.equal(calls.some(call => call[0].startsWith('write:')), false, 'nothing written during the review');
  assert.equal(lane.figmaPendingCommits.get('P1'), outcome, 'the result is kept');

  // The close IPC for the open token lands it.
  assert.deepEqual(plain(await context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A)), { closed: true });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(lane.figmaPendingCommits.has('P1'), false);
  assert.deepEqual(plain(calls.filter(call => call[0].startsWith('write:'))), [['write:rate-limit-warning', 'P1']]);
});

test('the package check is made in the same turn as the writes, inside the slot', async () => {
  const { lane, context, calls, world } = loadLane();
  const outcome = pendingOutcome(lane, world, 'P1');
  lane.figmaPendingCommits.set('P1', outcome);
  // Preparation starts after the commit was submitted but before it ran.
  lane.beginPackageReviewPreparing('P1');
  const result = lane.commitFigmaScanResult('P1');
  assert.deepEqual(plain(result), { skipped: true, reason: 'package-active' });
  assert.equal(lane.figmaPendingCommits.get('P1'), outcome);
  assert.equal(calls.length, 0);
  lane.packageReviewPreparing.delete('P1');
  const committed = lane.commitFigmaScanResult('P1');
  assert.equal(committed.committed, true);
  assert.equal(lane.figmaCommitInProgress.size, 0, 'the commit flag is released');
  // commitFigmaScanResult never awaits.
  assert.doesNotMatch(extractTopLevelFunction('commitFigmaScanResult'), /\bawait\b/);
  assert.doesNotMatch(extractTopLevelFunction('commitFigmaScanResult'), /^async /);
});

test('a skip from the coordinator is never treated as committed, and the result is retried', async () => {
  for (const reason of ['coordinator-paused', 'coordinator-deferred', 'coordinator-coalesced', 'coordinator-invalidated',
    'coordinator-queue-full', 'operation-error']) {
    const { lane, calls, world } = loadLane();
    world.slot = reason;
    const outcome = pendingOutcome(lane, world, 'P1');
    const result = await lane.submitFigmaCommit('P1', outcome);
    assert.equal(result.commitPending, true, reason);
    assert.equal(lane.figmaPendingCommits.get('P1'), outcome, reason);
    assert.equal(lane.figmaCommitRetryTimers.has('P1'), true, `${reason} arms a retry`);
    world.slot = 'run';
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(lane.figmaPendingCommits.has('P1'), false, `${reason} retried`);
    assert.equal(calls.filter(call => call[0] === 'write:rate-limit-warning').length, 1, reason);
  }
});

test('a held commit is retried when preparation, the package scan or packaging ends, and at the review expiry', async () => {
  const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  // Preparation ends.
  {
    const { lane, calls, world } = loadLane();
    lane.beginPackageReviewPreparing('P1');
    await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 0);
    lane.endPackageReviewPreparing('P1');
    await settle();
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1, 'retried after preparation');
  }
  // The pre-package scan ends, and packaging ends (both call retryPendingFigmaCommits).
  {
    const { lane, context, calls, world } = loadLane();
    context.scanInFlight.add('P1');
    await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));
    context.scanInFlight.delete('P1');
    await require('./same-millisecond').twice(() => lane.retryPendingFigmaCommits('P1'));
    await settle();
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1, 'retried after the scan');
    const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
    assert.match(prePackage, /scanInFlight\.delete\(projectId\);\s*retryPendingFigmaCommits\(projectId\);[\s\S]*scanInFlight\.delete\(projectId\);\s*retryPendingFigmaCommits\(projectId\);/);
    const packaging = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:package'"), MAIN.indexOf('// The destination chooser is a sheet'));
    assert.match(packaging, /packageInFlight = false;\s*\/\/[^\n]*\n\s*retryPendingFigmaCommits\(null\);/);
    const prepare = extractIpcHandler('projects:prepare-package-review');
    assert.match(prepare, /beginPackageReviewPreparing\(projectId\);\s*try \{/);
    assert.match(prepare, /finally \{\s*endPackageReviewPreparing\(projectId\);/);
  }
  // A renderer that never closes its review: the commit lands at the expiry.
  {
    const { lane, context, calls, world } = loadLane();
    openReview(context, 'P1', TOKEN_A, Date.now() + 80);
    await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 0);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1, 'retried at the expiry');
    // The defensive rule retires the expired token the commit found.
    assert.equal(context.currentPackageReviewTokenByProject.has('P1'), false);
  }
});

test('a fence change drops the kept result: stop, relink, scope change or another connection', async () => {
  for (const change of ['activation', 'scope', 'connection']) {
    const { lane, context, calls, world } = loadLane();
    openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
    await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));
    if (change === 'activation') world.activation.set('P1', 'act-2');
    if (change === 'scope') world.scopeRevision.set('P1', 9);
    if (change === 'connection') context.figmaConnectionGeneration = 5;
    await context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(lane.figmaPendingCommits.has('P1'), false, change);
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 0, change);
  }
});

test('a newer result replaces a held one; a superseded attempt reports the commit that landed', async () => {
  const { lane, context, calls, world } = loadLane();
  openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
  await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1', { warning: 'older' }));
  const newer = pendingOutcome(lane, world, 'P1', { kind: 'not-connected' });
  await lane.submitFigmaCommit('P1', newer);
  assert.equal(lane.figmaPendingCommits.get('P1'), newer);
  await context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(plain(calls.filter(call => call[0].startsWith('write:'))), [['write:connection', 'P1']], 'only the newest lands, once');
});

test('the close IPC closes only the matching current token of that project', async () => {
  const { lane, context, world } = loadLane();
  const close = (...args) => plain(context.handlers['projects:package-review-closed'](null, ...args));
  openReview(context, 'P1', TOKEN_B, Date.now() + 60_000);
  context.packageReviewSnapshots.set(TOKEN_A, { projectId: 'P1', expiresAt: Date.now() + 60_000 });
  await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));

  assert.deepEqual(close('P1', TOKEN_A), { closed: false }, 'an older token');
  assert.deepEqual(close('P2', TOKEN_B), { closed: false }, 'another project');
  assert.deepEqual(close('P1', 'not-a-token'), { closed: false }, 'a malformed token');
  assert.deepEqual(close('P1', TOKEN_B.toUpperCase() + 'x'), { closed: false });
  assert.deepEqual(close(null, TOKEN_B), { closed: false });
  assert.deepEqual(close('P1', 42), { closed: false });
  assert.equal(context.currentPackageReviewTokenByProject.get('P1'), TOKEN_B, 'the open review is untouched');
  assert.equal(lane.figmaPendingCommits.has('P1'), true, 'commits stay held');

  assert.deepEqual(close('P1', TOKEN_B), { closed: true });
  assert.equal(context.packageReviewSnapshots.has(TOKEN_B), false);
  assert.equal(context.currentPackageReviewTokenByProject.has('P1'), false);
  assert.deepEqual(close('P1', TOKEN_B), { closed: false }, 'a second close changes nothing');
  // It never marks the token consumed (packaging alone does).
  assert.doesNotMatch(extractIpcHandler('projects:package-review-closed'), /rememberConsumedPackageReviewToken/);
});

test('a Figma read never holds the package drain; only a commit counts', () => {
  const { lane, context } = loadLane();
  lane.openFigmaReadOwner('P1', 'session');
  assert.equal(lane.hasInFlightPackageInputScan('P1'), false);
  lane.figmaCommitInProgress.add('P1');
  assert.equal(lane.hasInFlightPackageInputScan('P1'), true);
  lane.figmaCommitInProgress.delete('P1');
  context.scanInFlight.add('P1');
  assert.equal(lane.hasInFlightPackageInputScan('P1'), true);
  const source = extractTopLevelFunction('hasInFlightPackageInputScan');
  assert.doesNotMatch(source, /figmaInProgress|figmaManualScanInFlight/);
});

test('the lane hook keys a read by tracked file, scope and candidate key', async () => {
  const { lane } = loadLane();
  const owner = lane.openFigmaReadOwner('P1', 'session');
  const readFile = lane.createFigmaLaneReadFile(owner);
  let runs = 0;
  const run = () => { runs += 1; return new Promise(resolve => setTimeout(() => resolve({ extractResult: {} }), 20)); };
  await Promise.all([
    readFile({ fileKey: 'K', primaryKey: 'K', scopeEntry: { scopeMode: 'current-page' }, run }),
    readFile({ fileKey: 'K', primaryKey: 'K', scopeEntry: { scopeMode: 'current-page' }, run }),
    readFile({ fileKey: 'K', primaryKey: 'K', scopeEntry: { scopeMode: 'entire-file' }, run }),
  ]);
  assert.equal(runs, 2);
});

// ---------- fix round 1 ----------

const settleTurns = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

function readOutcome(lane, world, projectId, readSequence, { read = true, authFailed = false, primaryKey = 'K' } = {}) {
  world.activation.set(projectId, 'act-1');
  return {
    ...lane.captureFigmaCommitFence(projectId, 'act-1'),
    kind: 'scan',
    readSequence,
    readKeys: [[primaryKey, 'scope:current-page']],
    authFailed,
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [{ primaryKey, readDecision: read ? 'read' : 'low-seat' }] },
  };
}

test('a held result older than the last written read of its file is dropped, never committed (Neon B1)', async () => {
  const { lane, context, calls, world } = loadLane();
  openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
  // A background READ (read number 1) is held while a package scan runs.
  const stale = readOutcome(lane, world, 'P1', 1);
  await lane.submitFigmaCommit('P1', stale);
  assert.equal(lane.figmaPendingCommits.get('P1'), stale);
  // The package scan's own pass (read number 2) writes the same file.
  lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 2);
  assert.equal(lane.isFigmaReadSuperseded('P1', stale.readKeys, 1), true);
  assert.equal(lane.isFigmaReadSuperseded('P1', [['OTHER', 'scope:current-page']], 1), false, 'another file is not affected');
  assert.equal(lane.isFigmaReadSuperseded('P2', stale.readKeys, 1), false, 'another project is not affected');
  await context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A);
  await settleTurns();
  assert.equal(lane.figmaPendingCommits.has('P1'), false, 'the stale result is dropped');
  assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 0, 'and writes nothing');

  // A notice is never dropped by read order (fix round 1, Neon B1): even
  // one carrying an old read number lands.
  const notice = { ...pendingOutcome(lane, world, 'P1'), readSequence: 1, readKeys: [['K', 'scope:current-page']] };
  await lane.submitFigmaCommit('P1', notice);
  await settleTurns();
  assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1);
  // The same check runs inside the slot, in the commit's own turn.
  // Fix round 1: read order applies per file (applyFigmaReadOrder).
  assert.match(extractTopLevelFunction('commitFigmaScanResult'),
    /isFigmaCommitFenceCurrent\(outcome\) \|\| applyFigmaReadOrder\(projectId, outcome\) === 'drop'/);
  assert.match(extractTopLevelFunction('attemptFigmaCommit'),
    /isFigmaCommitFenceCurrent\(pending\) \|\| applyFigmaReadOrder\(projectId, pending\) === 'drop'/);
  assert.match(extractTopLevelFunction('commitFigmaImportJob'), /noteFigmaReadWritten\(projectId, outcome\.readKeys, outcome\.readSequence, outcome\.readKeySequences\)/);
  const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  // PR-4 (Neon R2-M1): a fresh number at the merge, shared with the record.
  assert.match(prePackage, /mergeFigmaScopeEntriesIntoSession\(projectId, figmaScanResult\.scopeEntries \|\| \[\]\);\s*const prePackageReadSequence = nextFigmaReadSequence\(\);\s*noteFigmaReadWritten\(projectId, getFigmaReadOrderKeys\(scanTrackedFiles\), prePackageReadSequence\);/);
  assert.match(prePackage, /recordFigmaPrePackageReadState\(\{[^}]*readSequence: prePackageReadSequence,/);
});

test('a held read is replaced only by a newer read or a rejected token, never by a deferral (Fable M1)', async () => {
  const { lane, context, world } = loadLane();
  openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
  const held = readOutcome(lane, world, 'P1', 5);
  await lane.submitFigmaCommit('P1', held);
  for (const later of [
    readOutcome(lane, world, 'P1', 6, { read: false }),
    { ...pendingOutcome(lane, world, 'P1'), kind: 'rate-limit-backoff' },
    { ...pendingOutcome(lane, world, 'P1'), kind: 'not-connected' },
    readOutcome(lane, world, 'P1', 4),
  ]) {
    await lane.submitFigmaCommit('P1', later);
    assert.equal(lane.figmaPendingCommits.get('P1'), held, `${later.kind} ${later.readSequence} does not replace the held read`);
  }
  const newer = readOutcome(lane, world, 'P1', 7);
  await lane.submitFigmaCommit('P1', newer);
  assert.equal(lane.figmaPendingCommits.get('P1'), newer, 'a newer read replaces it');
  const rejected = readOutcome(lane, world, 'P1', 8, { read: false, authFailed: true });
  await lane.submitFigmaCommit('P1', rejected);
  assert.equal(lane.figmaPendingCommits.get('P1'), rejected, 'a rejected token replaces it');
  // A held read that can no longer land (stale fence or a newer written read)
  // does not block a later outcome.
  const deferral = readOutcome(lane, world, 'P1', 9, { read: false });
  lane.figmaPendingCommits.set('P1', readOutcome(lane, world, 'P1', 7));
  lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 8);
  await lane.submitFigmaCommit('P1', deferral);
  assert.equal(lane.figmaPendingCommits.get('P1'), deferral);
});

test('the expiry retry is armed when a review opens after the hold began (preparation, packaging) (Neon M1, Fable M3 case 1)', async () => {
  for (const holder of ['preparing', 'packaging']) {
    const { lane, context, calls, world } = loadLane();
    if (holder === 'preparing') lane.beginPackageReviewPreparing('P1');
    else context.packageInFlight = true;
    await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));
    assert.equal(lane.figmaCommitRetryTimers.has('P1'), false, 'no review yet, so no expiry to wait for');
    // The holder ends with a (short-lived) review open.
    openReview(context, 'P1', TOKEN_A, Date.now() + 80);
    if (holder === 'preparing') lane.endPackageReviewPreparing('P1');
    else {
      context.packageInFlight = false;
      lane.retryPendingFigmaCommits(null);
    }
    assert.equal(lane.figmaCommitRetryTimers.has('P1'), true, `${holder}: the expiry retry is armed`);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1, `${holder}: lands at the expiry`);
  }
});

test('a refreshed review re-arms the expiry retry for the newer token (Fable M3 case 2)', async () => {
  const { lane, context, calls, world } = loadLane();
  openReview(context, 'P1', TOKEN_A, Date.now() + 60);
  await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));
  // Before the first expiry the review is refreshed with a later one.
  context.packageReviewSnapshots.delete(TOKEN_A);
  openReview(context, 'P1', TOKEN_B, Date.now() + 200);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 0, 'still held by the newer review');
  assert.equal(lane.figmaCommitRetryTimers.has('P1'), true, 're-armed for the newer review');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1, 'lands at the newer expiry');
});

test('main invalidating the review retries the held result (Fable M3 case 3, also Neon N1)', async () => {
  for (const all of [false, true]) {
    const { lane, context, calls, world } = loadLane();
    openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
    await lane.submitFigmaCommit('P1', pendingOutcome(lane, world, 'P1'));
    if (all) lane.invalidateAllPackageReviews();
    else lane.invalidatePackageReviewForProject('P1');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1, all ? 'invalidate all' : 'invalidate one');
    // The renderer's later close for that token changes nothing.
    assert.deepEqual(plain(context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A)), { closed: false });
  }
});

// ---------- PR-3b-3: version-keyed reads, kept summaries (D3), still reading ----------

const TOKEN_V7 = { source: 'meta', version: '7', touchedAt: '2026-12-01T10:00:00Z' };
const TOKEN_V8 = { source: 'meta', version: '8', touchedAt: '2026-12-01T10:05:00Z' };
const LOCKED_SUMMARY = { version: '7', scope: { scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1' }, imageRefs: ['r'], refNames: {} };

function laneRead(lane, owner, { fileKey = 'K', changeToken = TOKEN_V7, scopeMode = 'current-page', summary = LOCKED_SUMMARY, gate = null, options = {} } = {}) {
  let runs = 0;
  let signal = null;
  const readFile = lane.createFigmaLaneReadFile(owner, options);
  const promise = readFile({
    fileKey, primaryKey: 'K', scopeEntry: { scopeMode }, changeToken,
    run: async (readSignal, onProgress, onDocumentVersion) => {
      runs += 1;
      signal = readSignal;
      if (onProgress) onProgress(3 * 1024 * 1024);
      if (gate) await gate;
      if (summary) onDocumentVersion(summary.version);
      return { extractResult: { scope: { fileFetchStatus: 'success' }, ...(summary ? { documentSummary: summary } : {}) } };
    },
  });
  return { promise, runs: () => runs, signal: () => signal };
}

test('image reference progress follows live owners of a shared read, including late joins', async () => {
  const { lane } = loadLane();
  const a = lane.openFigmaReadOwner('P1', 'session');
  const b = lane.openFigmaReadOwner('P1', 'pre-package');
  const gate = deferred();
  const calls = [];
  let notify;
  const read = owner => lane.createFigmaLaneReadFile(owner, {
    onImageRefs: (request, count, version) => calls.push([owner.id, request.fileKey, count, version]),
  })({
    fileKey: 'K', primaryKey: 'K', scopeEntry: { scopeMode: 'current-page' }, changeToken: TOKEN_V7,
    run: async (signal, bytes, heard, refs) => {
      heard('7');
      notify = refs;
      await gate.promise;
      return {};
    },
  });
  const first = read(a);
  await settleTurns();
  notify(3, '7');
  const second = read(b);
  lane.closeFigmaReadOwner(a);
  await assert.rejects(first);
  notify(4, '7');
  gate.resolve();
  await second;
  notify(5, '7');
  assert.deepEqual(calls, [[a.id, 'K', 3, '7'], [b.id, 'K', 3, '7'], [b.id, 'K', 4, '7']]);
});

function progressLane() {
  let now = 1000, tick;
  const { lane, context } = loadLane({ now: () => now });
  const sent = [];
  context.Date.parse = Date.parse;
  context.setTimeout = fn => { tick = fn; return 1; };
  context.sendToRenderer = (channel, data) => sent.push([data.phase, data.current]);
  context.figmaRateLimitBackoffs = new Map();
  context.figmaHydrationRuns = new Map();
  vm.runInContext(MAIN.slice(MAIN.indexOf('const FIGMA_SCAN_PROGRESS_INTERVAL_MS'),
    MAIN.indexOf('// ---------- Initial snapshot gate')), context);
  const advance = () => { now += 1000; };
  const flush = () => { advance(); tick(); };
  return { lane, context, sent, advance, flush };
}

test('discovery suppresses ambiguous or stale counts and an older scan cannot clear Package progress', () => {
  const { lane, context, sent, flush } = progressLane();
  const scan = lane.openFigmaReadOwner('P1', 'session');
  const click = lane.openFigmaReadOwner('P1', 'pre-package');
  const emit = (progress, valid) => context.emitFigmaScanProgress('P1', progress, scan, valid);
  const heard = lane.hearFigmaCheck('P1', 'K', TOKEN_V7);
  const decisions = new Map([['K\0K', { heard, changeToken: TOKEN_V7, scopeKey: 'S' }]]);
  const discover = context.figmaImageRefReporter(scan, decisions, () => true, emit, 1);
  const file = { primaryKey: 'K', fileKey: 'K' };
  discover({ ...file, scopeEntry: { candidateKeys: ['K', 'other'] } }, 2, '7', 1);
  discover(file, 2, '6', 1);
  assert.deepEqual(sent, []);
  emit({ phase: 'reading' });
  discover(file, 2, '7', 1);
  lane.hearFigmaCheck('P1', 'K', TOKEN_V8);
  flush();
  assert.deepEqual(sent, [['reading', null], ['idle', null]], 'version changed while the count was throttled');
  context.figmaHydrationRuns.set('P1', { readOwner: click });
  context.emitFigmaScanProgress('P1', { phase: 'exporting', current: 1, total: 3 }, click);
  emit({ phase: 'reading' });
  emit({ phase: 'idle' });
  flush();
  assert.deepEqual(sent.at(-1), ['exporting', 1]);
});

test('Package restores only active scan progress after a read, timeout or transfer', () => {
  const { lane, context, sent, advance, flush } = progressLane();
  const scan = lane.openFigmaReadOwner('P1', 'session');
  const emit = (owner, phase, current, valid) => context.emitFigmaScanProgress('P1', { phase, current }, owner, valid);
  const click = lane.openFigmaReadOwner('P1', 'pre-package');
  emit(scan, 'reading');
  advance();
  emit(click, 'reading');
  lane.closeFigmaReadOwner(click);
  emit(click, 'idle');
  flush();
  assert.deepEqual(sent.at(-1), ['reading', null], 'session is still reading after Package stops waiting');

  const transfer = lane.openFigmaReadOwner('P1', 'pre-package');
  context.figmaHydrationRuns.set('P1', { readOwner: transfer });
  advance();
  emit(transfer, 'exporting', 1);
  let valid = true;
  emit(scan, 'links', 3, () => valid);
  assert.deepEqual(sent.at(-1), ['exporting', 1]);
  context.figmaHydrationRuns.delete('P1');
  advance();
  emit(transfer, 'idle');
  assert.deepEqual(sent.at(-1), ['links', 3], 'replay the latest session update');
  emit(transfer, 'transferring', 2);
  emit(transfer, 'idle');
  valid = false;
  flush();
  assert.deepEqual(sent.at(-1), ['idle', null], 'no stale count on trailing delivery');

  emit(scan, 'reading');
  emit(transfer, 'transferring', 2);
  lane.closeFigmaReadOwner(scan);
  emit(transfer, 'idle');
  flush();
  assert.deepEqual(sent.at(-1), ['idle', null], 'do not restore a closed owner');
});

test('a read of another version is never joined: the change token is part of the read key', async () => {
  const { lane } = loadLane();
  const a = lane.openFigmaReadOwner('P1', 'session');
  const b = lane.openFigmaReadOwner('P1', 'pre-package');
  const gate = deferred();
  const first = laneRead(lane, a, { changeToken: TOKEN_V7, gate: gate.promise });
  const same = laneRead(lane, b, { changeToken: TOKEN_V7, gate: gate.promise });
  const other = laneRead(lane, b, { changeToken: TOKEN_V8, gate: gate.promise });
  await settleTurns();
  assert.equal(first.runs() + same.runs(), 1, 'the same version joins');
  assert.equal(other.runs(), 1, 'another version reads on its own');
  gate.resolve();
  await Promise.all([first.promise, same.promise, other.promise]);
});

test('a Package read without a version never joins or adopts an earlier timestamp-only read', async () => {
  const { lane } = loadLane();
  const gate = deferred();
  const changeToken = { source: 'meta', touchedAt: TOKEN_V7.touchedAt };
  const prior = laneRead(lane, lane.openFigmaReadOwner('P1', 'session'),
    { changeToken, gate: gate.promise, summary: { ...LOCKED_SUMMARY, version: '7' } });
  const documents = new Map();
  const current = laneRead(lane, lane.openFigmaReadOwner('P1', 'pre-package'),
    { changeToken, options: { documents }, summary: { ...LOCKED_SUMMARY, version: '8' } });
  await settleTurns();
  gate.resolve();
  await Promise.all([prior.promise, current.promise]);
  assert.equal(current.runs(), 1);
  assert.equal(documents.get('K\0K').version, '8');
});

test('a timestamp-only Package timeout stops a transfer that no other click can use', async () => {
  const { lane } = loadLane();
  const owner = lane.openFigmaReadOwner('P1', 'pre-package');
  let stillReading = false;
  const read = laneRead(lane, owner, {
    changeToken: { source: 'meta', touchedAt: TOKEN_V7.touchedAt },
    gate: new Promise(() => {}),
    options: { documents: new Map(), deadlineAt: Date.now() + 20,
      keepOnTimeout: true, onTimeout: () => { stillReading = true; } },
  });
  await assert.rejects(read.promise, error => error._crateFigmaLaneReason === 'timeout');
  assert.equal(read.signal().aborted, true);
  assert.equal(stillReading, false);
  lane.closeFigmaReadOwner(owner);
  assert.equal(lane.figmaReadRegistry.size, 0);
});

test('a completed document read is kept for reuse, and handed to no scan; each D3 condition is required', async () => {
  const { lane, world, context } = loadLane();
  const owner = lane.openFigmaReadOwner('P1', 'session');
  const read = laneRead(lane, owner);
  const outcome = await read.promise;
  assert.equal(outcome.extractResult.documentSummary, undefined, 'the summary is not handed back to the scan');
  const query = { primaryKey: 'K', scopeKey: 'scope:current-page', fileKey: 'K', changeToken: TOKEN_V7, scopeMode: 'current-page',
    heard: lane.getFigmaHeard('P1', 'K') };
  const kept = lane.getReusableFigmaDocumentSummary('P1', query);
  assert.equal(kept?.version, '7', 'all conditions hold');
  // Negative case for each condition.
  assert.equal(lane.getReusableFigmaDocumentSummary('P1', { ...query, changeToken: TOKEN_V8 }), null, 'the live version changed');
  assert.equal(lane.getReusableFigmaDocumentSummary('P1', { ...query, changeToken: { ...TOKEN_V7, source: 'depth1' } }), null, 'another version source');
  assert.equal(lane.getReusableFigmaDocumentSummary('P1', { ...query, scopeKey: 'scope:entire-file' }), null, 'another scope');
  assert.equal(lane.getReusableFigmaDocumentSummary('P1', { ...query, fileKey: 'ALT' }), null, 'another candidate key');
  assert.equal(lane.getReusableFigmaDocumentSummary('P2', query), null, 'another project');
  world.scopeRevision.set('P1', 1);
  assert.equal(lane.getReusableFigmaDocumentSummary('P1', query), null, 'the link or scope changed');
  world.scopeRevision.set('P1', 0);
  context.figmaConnectionGeneration = 3;
  assert.equal(lane.getReusableFigmaDocumentSummary('P1', query), null, 'the Figma connection changed');
  context.figmaConnectionGeneration = 0;
  assert.ok(lane.getReusableFigmaDocumentSummary('P1', query));
  // An answer since then can call it into question, also under its own version.
  for (const news of [{ editedAt: kept.startedAt + 1 }, { doubtAt: kept.startedAt + 1 }, { version: '8' }]) {
    assert.equal(lane.getReusableFigmaDocumentSummary('P1', { ...query, heard: { ...query.heard, ...news } }), null, JSON.stringify(news));
  }

  const mixed = loadLane().lane;
  await laneRead(mixed, mixed.openFigmaReadOwner('P1', 'session'), { summary: { ...LOCKED_SUMMARY, version: '8' } }).promise;
  assert.equal(mixed.getReusableFigmaDocumentSummary('P1', query), null, 'a document of another version than its check');

  // An unlocked Current Page summary, and a read with no summary (lookups or
  // the document failed), are never reused.
  const unlocked = loadLane();
  await laneRead(unlocked.lane, unlocked.lane.openFigmaReadOwner('P1', 'session'), {
    summary: { version: '7', scope: { scopeMode: 'current-page', lockStatus: 'unresolved' } },
  }).promise;
  assert.equal(unlocked.lane.getReusableFigmaDocumentSummary('P1', query), null, 'an unlocked page');
  const none = loadLane();
  await laneRead(none.lane, none.lane.openFigmaReadOwner('P1', 'session'), { summary: null }).promise;
  assert.equal(none.lane.getReusableFigmaDocumentSummary('P1', query), null, 'no completed document');

  // A read that ends after its link changed is not kept.
  const late = loadLane();
  const gate = deferred();
  const pending = laneRead(late.lane, late.lane.openFigmaReadOwner('P1', 'pre-package'), { gate: gate.promise });
  await settleTurns();
  late.world.scopeRevision.set('P1', 4);
  gate.resolve();
  await pending.promise;
  late.world.scopeRevision.set('P1', 0);
  assert.equal(late.lane.figmaDocumentSummaries.size, 0);
});

test('kept summaries are forgotten with the project\'s reads (link, scope, connection, delete, quit), not on a stop', async () => {
  const { lane } = loadLane();
  await laneRead(lane, lane.openFigmaReadOwner('P1', 'session')).promise;
  await laneRead(lane, lane.openFigmaReadOwner('P2', 'session')).promise;
  lane.figmaPackageAssetChecks.set('P1', new Map());
  lane.figmaPackageAssetChecks.set('P2', new Map());
  lane.figmaVerifiedRenderBytes.set('1', { projectId: 'P1' });
  lane.figmaVerifiedRenderBytes.set('2', { projectId: 'P2' });
  assert.equal(lane.figmaDocumentSummaries.size, 2);
  lane.closeFigmaReadOwners('P1', ['session']);
  assert.equal(lane.figmaDocumentSummaries.size, 2, 'stopping a project\'s polling keeps them');
  lane.closeFigmaReadOwners('P1');
  assert.equal(lane.figmaDocumentSummaries.size, 1);
  assert.deepEqual([...lane.figmaPackageAssetChecks.keys()], ['P2']);
  assert.deepEqual([...lane.figmaVerifiedRenderBytes.keys()], ['2']);
  lane.closeFigmaReadOwners(null);
  // Deleting a captured row leaves its file incomplete, saved or not.
  assert.match(extractIpcHandler('projects:remove-file'),
    /clearFigmaAssetsCompleteForFileKeys\(projectId, \[removedFigmaFileKey\]\);\s*markFigmaContentsUnproven\(projectId, \[removedFigmaFileKey\]\);/);
  assert.equal(lane.figmaDocumentSummaries.size, 0);
  assert.equal(lane.figmaPackageAssetChecks.size, 0);
  assert.equal(lane.figmaVerifiedRenderBytes.size, 0);
});

test('a package scan that stops waiting leaves the read running, reports its progress, and keeps its summary', async () => {
  const { lane } = loadLane();
  const owner = lane.openFigmaReadOwner('P1', 'pre-package');
  lane.figmaPrePackageReadOwners.set('P1', owner);
  const gate = deferred();
  let timedOutAt = null;
  const read = laneRead(lane, owner, {
    gate: gate.promise,
    options: { deadlineAt: Date.now() + 40, keepOnTimeout: true, onTimeout: bytes => { timedOutAt = bytes; } },
  });
  await settleTurns();
  assert.equal(lane.getFigmaPrePackageReadProgress('P1'), 3 * 1024 * 1024, 'progress while the package scan waits');
  await assert.rejects(read.promise, error => error._crateFigmaLaneReason === 'timeout' && error.bytesRead === 3 * 1024 * 1024);
  assert.equal(timedOutAt, 3 * 1024 * 1024);
  // The package scan then closes its own owner, as its finally does.
  lane.figmaPrePackageReadOwners.delete('P1');
  lane.closeFigmaReadOwner(owner);
  assert.equal(read.signal().aborted, false, 'the read goes on, held by its keeper');
  assert.equal(lane.figmaReadRegistry.size, 1);
  assert.deepEqual(plain(lane.figmaStillReadingResult(timedOutAt)), { error: 'figma_still_reading', diagnostics: { figmaReadMegabytes: 3 } });
  gate.resolve();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(lane.figmaReadRegistry.size, 0);
  assert.equal(lane.figmaReadOwners.has('P1'), false, 'the keeper is closed when the read ends');
  assert.equal(lane.getFigmaHeard('P1', 'K').version, '7', 'a document received after the click times out still counts');
  assert.ok(lane.getReusableFigmaDocumentSummary('P1', {
    primaryKey: 'K', scopeKey: 'scope:current-page', fileKey: 'K', changeToken: TOKEN_V7, scopeMode: 'current-page', heard: lane.getFigmaHeard('P1', 'K'),
  }), 'the finished read is ready for the next package');

  // Without keepOnTimeout, the only owner stops the read (unchanged).
  const plainWait = loadLane();
  const alone = laneRead(plainWait.lane, plainWait.lane.openFigmaReadOwner('P1', 'pre-package'), {
    gate: new Promise(() => {}), options: { deadlineAt: Date.now() + 20 },
  });
  await assert.rejects(alone.promise);
  assert.equal(alone.signal().aborted, true);
});

test('the package flow reports "still reading" instead of a bare in-flight error', () => {
  const prepare = extractIpcHandler('projects:prepare-package-review');
  assert.match(prepare, /const figmaReadBytes = getFigmaPrePackageReadProgress\(projectId\);\s*if \(figmaReadBytes !== null\) return figmaStillReadingResult\(figmaReadBytes\);\s*if \(reviewWait\.figmaPending\?\.\(\)\) return figmaStillReadingResult\(0\);\s*return createPackageReviewErrorResult\(projectId, 'package_scan_in_flight'/);
  const packaging = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:package'"), MAIN.indexOf('// The destination chooser is a sheet'));
  assert.match(packaging, /const figmaReadBytes = getFigmaPrePackageReadProgress\(id\);\s*if \(figmaReadBytes !== null\) return figmaStillReadingResult\(figmaReadBytes\);/);
  assert.match(packaging, /if \(figmaPackageError === FIGMA_STILL_READING_ERROR\) return figmaStillReadingResult\(figmaStillReadingProgress\.get\(id\)\);/);
  const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  assert.match(prePackage, /keepOnTimeout: true,/);
  assert.match(prePackage, /\} else if \(figmaStillReadingBytes !== null\) \{\s*figmaPackageError = FIGMA_STILL_READING_ERROR;/);
  assert.match(prePackage, /return \{ reason: 'reused', reuseSummary: document \};/);
  const { lane } = loadLane();
  assert.equal(lane.getFigmaPrePackageReadProgress('P1'), null, 'no package scan waiting');
});

// ---------- PR-4: the import job ----------

const turns = async (count = 6) => { for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve)); };
const writes = calls => calls.filter(call => call[0].startsWith('write:'));
const chunkWrites = calls => calls.filter(call => call[0] === 'write:chunk');

// A scan whose downloads are done: `count` rows to write.
function importJob(lane, world, projectId, count, extra = {}) {
  return {
    ...readOutcome(lane, world, projectId, 5),
    assetsFound: count,
    importItems: Array.from({ length: count }, (_, index) => ({ id: index })),
    downloadsPending: false,
    downloadsComplete: true,
    addedCount: 0,
    manifests: { KEY: { items: [['r', 'ref-0']] } },
    teamIds: [],
    fileKeys: ['K'],
    ...extra,
  };
}

test('bounded replay: a held scan merges only if no newer Package write superseded its file', async () => {
  // One actual read, stable activation/scope/connection, no notices or chunks.
  // readFigmaScanOutcome numbers the start. The pre-package handler numbers
  // each merge in the same turn. Model writes at the read ledger boundary,
  // independent of scanInFlight. Hold through submission, retry once and
  // defer the coordinator callback until the last event. commitFigmaScanResult
  // runs synchronously inside that slot. No scheduler/liveness claim.
  const insert = (events, event) => Array.from({ length: events.length + 1 },
    (_, i) => [...events.slice(0, i), event, ...events.slice(i)]);
  const traces = insert(['start', 'submit', 'retry'], 'same').flatMap(events => insert(events, 'other'));
  const violations = new Set();
  for (const other of [['P2', 'K'], ['P1', 'X']]) {
    for (const events of traces) {
      const trace = `${other.join('/')} ${events.join(' ')} slot`;
      const { lane, context, calls, world } = loadLane();
      const slot = deferred();
      let retry;
      let job;
      let latest = 0;
      let freshAtSubmit;
      for (const event of events) {
        if (event === 'start') {
          job = importJob(lane, world, 'P1', 0, { readSequence: lane.nextFigmaReadSequence() });
        } else if (event === 'submit') {
          freshAtSubmit = latest < job.readSequence;
          context.scanInFlight.add('P1');
          await lane.submitFigmaCommit('P1', job);
          assert.equal(writes(calls).length, 0, trace);
        } else if (event === 'retry') {
          context.scanInFlight.delete('P1');
          let queued = false;
          context.runBackgroundWatcherOperation = async (projectId, kind, work) => {
            queued = true;
            await slot.promise;
            return work(1);
          };
          retry = lane.attemptFigmaCommit('P1');
          assert.equal(queued, latest < job.readSequence, trace);
        } else {
          const [project, file] = event === 'same' ? ['P1', 'K'] : other;
          const sequence = lane.nextFigmaReadSequence();
          lane.noteFigmaReadWritten(project, [[file, 'scope:current-page']], sequence);
          if (event === 'same') latest = sequence;
        }
      }
      // Independent history property vs sequence model and the real commit.
      // Mutant: trust the initial freshness decision across the hold.
      const expected = events.indexOf('same') < events.indexOf('start');
      assert.equal(latest < job.readSequence, expected, trace);
      if (freshAtSubmit !== expected) violations.add(trace);
      assert.equal(writes(calls).length, 0, trace);
      slot.resolve();
      await retry;
      if (expected) {
        assert.deepEqual(writes(calls).filter(([op]) => op === 'write:merge'), [['write:merge', 'P1']], trace);
      } else {
        assert.deepEqual(writes(calls), [], trace);
      }
      assert.deepEqual((world.mergedEntries || []).flat().map(entry => entry.primaryKey),
        expected ? ['K'] : [], trace);
      assert.equal(lane.figmaPendingCommits.has('P1'), false, trace);
    }
  }
  assert.equal(traces.length, 20);
  assert.equal(violations.size, 20);
  assert.ok(violations.has('P2/K start submit retry same other slot'));
});

test('an import job writes its rows in chunks, one write per turn, each through the gate, then its tail', async () => {
  const { lane, calls, world } = loadLane();
  world.chunkSize = 2;
  const job = importJob(lane, world, 'P1', 5);
  const first = await lane.submitFigmaCommit('P1', job);
  assert.equal(first.committed, 'partial');
  assert.equal(first.commitPending, true);
  // The head and the first chunk only: the rest come in later turns.
  assert.deepEqual(plain(writes(calls).map(call => call[0])), ['write:session', 'write:merge', 'write:clear-rate-limit', 'write:chunk']);
  assert.equal(lane.figmaPendingCommits.get('P1'), job, 'the job stays pending until its tail');
  await turns(12);
  assert.deepEqual(plain(chunkWrites(calls).map(call => call[2])), [[0, 1], [2, 3], [4]]);
  assert.equal(calls.filter(call => call[0] === 'write:session').length, 1, 'the head is written once');
  const tail = writes(calls).at(-1);
  assert.equal(tail[0], 'write:scan-state', 'the scan-state row comes last');
  assert.deepEqual(plain(tail[2]), { manifests: { KEY: { items: [['r', 'ref-0']] } }, ingestionComplete: true });
  assert.equal(lane.figmaPendingCommits.has('P1'), false);
  assert.equal(calls.filter(call => call[1] === 'figma:scan-complete').length, 1);
  // One file-state send, at the tail (none per chunk).
  assert.equal(calls.filter(call => call[1] === 'file-state').length, 1);
});

// PR-4 fix round 3 (CI run 47021601644, test 591): the rows of a first scan
// are visible before its tail stamps the asset baseline, a window v2.4.x did
// not have (one synchronous turn).  Harmless: rows written in the window take
// assetOrigin 'existing' (the baseline is not yet established), exactly as
// v2.4.x stamps them, and every reader treats the still-pending baseline as
// not established (see PR-BODY "Fix round 3").  Pinned here: the baseline
// comes only after the last row, and never from an incomplete import.
test('PR-4 fix round 3: a first scan stamps its baseline at the tail, after its last row, and only when the import completed', async () => {
  const { lane, calls, world } = loadLane();
  world.chunkSize = 1;
  const job = importJob(lane, world, 'P1', 3, { canEstablishFigmaBaseline: true });
  assert.equal((await lane.submitFigmaCommit('P1', job)).committed, 'partial');
  assert.equal(chunkWrites(calls).length, 1, 'the first row is written');
  assert.equal(calls.some(call => call[0] === 'write:baseline'), false, 'the window: rows before the baseline');
  await turns(12);
  const order = writes(calls).map(call => call[0]);
  assert.equal(order.filter(kind => kind === 'write:baseline').length, 1);
  assert.ok(order.indexOf('write:baseline') > order.lastIndexOf('write:chunk'), 'after the last row');
  assert.ok(order.indexOf('write:baseline') > order.indexOf('write:scan-state'), 'with the tail');
  // An import that did not complete never stamps the baseline.
  const second = loadLane();
  const failed = importJob(second.lane, second.world, 'P1', 1, { canEstablishFigmaBaseline: true, downloadsComplete: false });
  await second.lane.submitFigmaCommit('P1', failed);
  await turns(12);
  assert.equal(second.calls.some(call => call[0] === 'write:baseline'), false);
});

test('a job with downloads still running writes what it has and waits; the tail comes after the last batch', async () => {
  const { lane, calls, world } = loadLane();
  world.chunkSize = 10;
  const job = importJob(lane, world, 'P1', 2, { downloadsPending: true, downloadsComplete: false });
  assert.equal((await lane.submitFigmaCommit('P1', job)).committed, 'partial');
  assert.equal(chunkWrites(calls).length, 1);
  assert.equal(calls.some(call => call[0] === 'write:scan-state'), false, 'no tail while downloads run');
  // The downloader's next batch, then its end.
  job.importItems.push({ id: 7 });
  assert.equal((await lane.attemptFigmaCommit('P1')).committed, 'partial');
  job.downloadsPending = false;
  job.downloadsComplete = true;
  assert.equal((await lane.attemptFigmaCommit('P1')).committed, true);
  assert.deepEqual(plain(chunkWrites(calls).map(call => call[2])), [[0, 1], [7]]);
  assert.equal(writes(calls).at(-1)[0], 'write:scan-state');
  // Downloads that did not all finish leave the row incomplete.
  const second = loadLane();
  const failed = importJob(second.lane, second.world, 'P1', 1, { downloadsComplete: false });
  await second.lane.submitFigmaCommit('P1', failed);
  await turns();
  assert.equal(second.calls.find(call => call[0] === 'write:scan-state')[2].ingestionComplete, false);
});

test('no import chunk is written during a package scan, review preparation, an open review or packaging; the held job resumes', async () => {
  const holders = {
    'package scan': { hold: context => context.scanInFlight.add('P1'), release: (context, lane) => { context.scanInFlight.delete('P1'); lane.retryPendingFigmaCommits('P1'); } },
    preparation: { hold: (context, lane) => lane.beginPackageReviewPreparing('P1'), release: (context, lane) => lane.endPackageReviewPreparing('P1') },
    review: {
      hold: context => openReview(context, 'P1', TOKEN_A, Date.now() + 60_000),
      release: context => context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A),
    },
    packaging: { hold: context => { context.packageInFlight = true; }, release: (context, lane) => { context.packageInFlight = false; lane.retryPendingFigmaCommits(null); } },
  };
  for (const [name, { hold, release }] of Object.entries(holders)) {
    const { lane, context, calls, world } = loadLane();
    world.chunkSize = 2;
    const job = importJob(lane, world, 'P1', 6);
    await lane.submitFigmaCommit('P1', job);
    assert.equal(chunkWrites(calls).length, 1, name);
    // The package flow starts between two chunks.
    hold(context, lane);
    await turns(12);
    assert.equal(chunkWrites(calls).length, 1, `${name}: no chunk while it holds`);
    assert.equal(calls.some(call => call[0] === 'write:scan-state'), false, name);
    assert.equal(lane.figmaPendingCommits.get('P1'), job, `${name}: the job is kept`);
    // The downloader's batches still join the held job.
    job.importItems.push({ id: 9 });
    assert.equal((await lane.attemptFigmaCommit('P1')).reason, 'package-active', name);
    assert.equal(chunkWrites(calls).length, 1, name);
    await release(context, lane);
    await turns(16);
    assert.deepEqual(plain(chunkWrites(calls).map(call => call[2]).flat()), [0, 1, 2, 3, 4, 5, 9], `${name}: resumed after it ends`);
    assert.equal(writes(calls).at(-1)[0], 'write:scan-state', name);
    assert.equal(lane.figmaPendingCommits.has('P1'), false, name);
  }
  // The gate is checked in the commit's own turn, before each chunk.
  const commit = extractTopLevelFunction('commitFigmaScanResult');
  assert.match(commit, /if \(isFigmaCommitBlockedByPackage\(projectId\)\) \{\s*return \{ skipped: true, reason: 'package-active' \};\s*\}[\s\S]*commitFigmaImportJob\(projectId, outcome, isCurrent\)/);
  assert.doesNotMatch(extractTopLevelFunction('commitFigmaImportJob'), /\bawait\b/);
});

test('a newer read, or a fence change, drops a job between its chunks', async () => {
  {
    const { lane, calls, world } = loadLane();
    world.chunkSize = 2;
    const job = importJob(lane, world, 'P1', 6);
    await lane.submitFigmaCommit('P1', job);
    // A package scan's own pass writes the file (a newer read).
    lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 9);
    await turns(12);
    assert.equal(chunkWrites(calls).length, 1, 'no chunk of the older read lands after the newer one');
    assert.equal(lane.figmaPendingCommits.has('P1'), false);
  }
  {
    const { lane, calls, world } = loadLane();
    world.chunkSize = 2;
    await lane.submitFigmaCommit('P1', importJob(lane, world, 'P1', 6));
    world.scopeRevision.set('P1', 1);
    await turns(12);
    assert.equal(chunkWrites(calls).length, 1, 'no chunk after a link or scope change');
    assert.equal(lane.figmaPendingCommits.has('P1'), false);
  }
});

test('a chunk continuation lets a full loop turn pass, so timers run between two chunks', async () => {
  const { lane, calls, world } = loadLane();
  world.chunkSize = 1;
  world.chunkSpinMs = 3;
  const order = [];
  setTimeout(() => order.push(['timer', chunkWrites(calls).length]), 0);
  await lane.submitFigmaCommit('P1', importJob(lane, world, 'P1', 3));
  await turns(12);
  // The timer runs after the first chunk and before the last one.
  assert.equal(order.length, 1);
  assert.ok(order[0][1] < 3, `the timer ran after ${order[0][1]} chunks`);
  assert.match(extractTopLevelFunction('scheduleFigmaCommitContinuation'), /setImmediate\(\(\) => setImmediate\(/);
});

// ---------- PR-4: #372 follow-ups ----------

test('a 429 while a read is held is kept and shown after that read lands, and its backoff is not cleared (Fable L1)', async () => {
  const { lane, context, calls, world } = loadLane();
  openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
  const held = importJob(lane, world, 'P1', 1, { scanStartedAt: 100 });
  await lane.submitFigmaCommit('P1', held);
  // A later poll is rate limited while the read is held.
  lane.figmaRateLimitBackoffSetAt.set('P1', 200);
  const notice = { ...pendingOutcome(lane, world, 'P1'), retryAt: Date.now() + 60_000, scanStartedAt: 200 };
  await lane.submitFigmaCommit('P1', notice);
  assert.equal(lane.figmaPendingCommits.get('P1'), held, 'the held read is not replaced');
  assert.equal(lane.figmaPendingNotices.get('P1'), notice, 'the notice is kept, not dropped');
  await context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A);
  await turns(12);
  const kinds = calls.filter(call => call[0].startsWith('write:')).map(call => call[0]);
  assert.equal(kinds.includes('write:clear-rate-limit'), false, 'a backoff set after the read began stays');
  assert.equal(kinds.at(-1), 'write:rate-limit-warning', 'the notice lands after the read');
  assert.ok(kinds.indexOf('write:scan-state') < kinds.indexOf('write:rate-limit-warning'));
  assert.equal(lane.figmaPendingNotices.has('P1'), false);

  // A rate-limited poll that read nothing is a notice too.
  const scanNotice = lane.figmaNoticeFromOutcome({ ...readOutcome(lane, world, 'P1', 6, { read: false }), isRateLimited: true, rateLimitRetryAt: 999, scanStartedAt: 3 });
  assert.equal(scanNotice.kind, 'rate-limit-backoff');
  assert.equal(scanNotice.retryAt, 999);
  // An older backoff (set before the read began) is cleared by the read.
  const second = loadLane();
  second.lane.figmaRateLimitBackoffSetAt.set('P1', 50);
  await second.lane.submitFigmaCommit('P1', importJob(second.lane, second.world, 'P1', 0, { scanStartedAt: 100, assetsFound: 0 }));
  assert.ok(second.calls.some(call => call[0] === 'write:clear-rate-limit'));
  // A notice whose backoff is over, or whose fence changed, is not shown.
  const third = loadLane();
  third.lane.figmaPendingNotices.set('P1', { ...pendingOutcome(third.lane, third.world, 'P1'), retryAt: Date.now() - 1 });
  third.lane.applyHeldFigmaNotice('P1');
  assert.equal(third.calls.length, 0);
});

test('a file this poll did not read reports the read that wrote its row, so a newer read supersedes it (Fable L2)', async () => {
  const { lane, world } = loadLane();
  // The package scan wrote the row from read 8; a deferred poll (read 10)
  // did not read that file and carries the stored lock.
  lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 8);
  const deferred = { ...readOutcome(lane, world, 'P1', 10, { read: false }), readKeySequences: { 'K\0scope:current-page': 7 } };
  assert.equal(lane.isFigmaReadSuperseded('P1', deferred.readKeys, deferred.readSequence, deferred.readKeySequences), true,
    'its unread file carries read 7, older than the written 8');
  assert.equal(lane.isFigmaReadSuperseded('P1', deferred.readKeys, deferred.readSequence), false, 'without it the poll number would win');
  // Fix round 1: the poll still lands (its status, its notices), but the
  // unread file's stored lock does not overwrite the newer write's lock.
  world.chunkSize = 1;
  const job = {
    ...importJob(lane, world, 'P1', 0, { assetsFound: 0, readSequence: 10 }),
    readKeySequences: { 'K\0scope:current-page': 7 },
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [{
      primaryKey: 'K', fileKey: 'K', readDecision: 'low-seat', lockStatus: 'locked', lockedPageId: '1:9', lockedPageName: 'Old Page',
      statusReason: null, readDeferredReason: 'low-seat', warning: 'Use Scan Now in Settings',
    }] },
  };
  const result = await lane.submitFigmaCommit('P1', job);
  assert.equal(result.committed, true, 'the poll lands');
  const merged = plain(world.mergedEntries.at(-1));
  assert.equal(merged[0].readDeferredReason, 'low-seat', 'its status is kept');
  assert.equal(merged[0].warning, 'Use Scan Now in Settings');
  for (const field of ['lockStatus', 'lockedPageId', 'lockedPageName', 'statusReason']) {
    assert.equal(field in merged[0], false, `its stored ${field} is not replayed`);
  }
  // Fix round 2 (Fable N1): an `unchanged` file's stored lock is the live
  // version's lock (decided against the live version, complete row), so it
  // is replayed: watching again after a package scan gets the page back.
  const unchangedJob = {
    ...importJob(lane, world, 'P1', 0, { assetsFound: 0, readSequence: 11 }),
    readKeySequences: { 'K\0scope:current-page': 7 },
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [{
      primaryKey: 'K', fileKey: 'K', readDecision: 'unchanged', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One',
      statusReason: null,
    }] },
  };
  assert.equal((await lane.submitFigmaCommit('P1', unchangedJob)).committed, true, 'the unchanged poll lands');
  const replayed = plain(world.mergedEntries.at(-1));
  assert.deepEqual([replayed[0].lockStatus, replayed[0].lockedPageId, replayed[0].lockedPageName], ['locked', '1:1', 'Page One'],
    'its stored lock is replayed');
  // Fix round 4 (Astra R3): the reverse order.  Write 8 came first; a delayed
  // poll whose OWN read number (7) is older observed before that write, so
  // its unchanged entry does not put the old lock (or success) back.
  const delayedJob = {
    ...importJob(lane, world, 'P1', 0, { assetsFound: 0, readSequence: 7 }),
    readKeySequences: { 'K\0scope:current-page': 7 },
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [{
      primaryKey: 'K', fileKey: 'K', readDecision: 'unchanged', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One',
      statusReason: null,
    }] },
  };
  assert.equal((await lane.submitFigmaCommit('P1', delayedJob)).committed, true, 'the delayed poll still lands');
  const delayedMerged = plain(world.mergedEntries.at(-1));
  // Round 4b: the superseded unchanged entry is left out entirely, so the
  // newer write's lock, status, failure reason and warning all stand.
  assert.deepEqual(delayedMerged, [], 'its stored entry is not merged over the newer write');
  // Round 4c: an outcome without its own read number (a package scan's own
  // path) is never treated as superseded: its unchanged entry is merged.
  const unnumbered = {
    ...importJob(lane, world, 'P1', 0, { assetsFound: 0 }),
    readSequence: undefined,
    readKeySequences: { 'K\0scope:current-page': 7 },
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [{
      primaryKey: 'K', fileKey: 'K', readDecision: 'unchanged', lockStatus: 'locked', lockedPageId: '1:1', lockedPageName: 'Page One',
      statusReason: null,
    }] },
  };
  assert.equal((await lane.submitFigmaCommit('P1', unnumbered)).committed, true);
  assert.deepEqual(plain(world.mergedEntries.at(-1)).map(entry => entry.lockedPageId), ['1:1'], 'no read number: not superseded');
  // A file it did read uses the poll's own number.
  assert.equal(lane.figmaKeyReadSequence({ 'X\0s': 3 }, 'K', 'scope:current-page', 10), 10);
  assert.equal(lane.figmaKeyReadSequence({ 'K\0scope:current-page': 0 }, 'K', 'scope:current-page', 10), 0, 'after a restart: 0');
  // The read outcome builds the numbers from the stored rows' reads.
  const read = MAIN.slice(MAIN.indexOf('async function readFigmaScanOutcome('));
  assert.match(read, /readKeySequences\[`\$\{primaryKey\}\\0\$\{scopeKey\}`\] =\s*figmaRowReadSequences\.get\(JSON\.stringify\(\[projectId, primaryKey, scopeKey\]\)\) \|\| 0;/);
});

test('read numbers are cleared on a connection change and a link or scope change of that project (Neon R2-L1, Fable L4)', () => {
  const { lane } = loadLane();
  lane.noteFigmaReadWritten('P1', [['K', 's']], 3);
  lane.noteFigmaReadWritten('P2', [['K', 's']], 4);
  lane.figmaRowReadSequences.set(JSON.stringify(['P1', 'K', 's']), 3);
  lane.figmaRowReadSequences.set(JSON.stringify(['P2', 'K', 's']), 4);
  lane.clearFigmaWrittenReadSequences('P1');
  assert.deepEqual([...lane.figmaWrittenReadSequences.keys()], [JSON.stringify(['P2', 'K', 's'])]);
  assert.deepEqual([...lane.figmaRowReadSequences.keys()], [JSON.stringify(['P2', 'K', 's'])]);
  lane.clearFigmaWrittenReadSequences(null);
  assert.equal(lane.figmaWrittenReadSequences.size + lane.figmaRowReadSequences.size, 0);
  assert.match(extractTopLevelFunction('advanceFigmaConnectionGeneration'), /clearFigmaWrittenReadSequences\(null\);/);
  assert.match(extractTopLevelFunction('advanceFigmaScopeRevision'), /clearFigmaWrittenReadSequences\(projectId\);/);
});

// ---------- PR-4: the D3 extension (skip the downloads) ----------

function loadCompleteImportDecision() {
  const world = { row: null, projects: [], verified: new Map() };
  const context = {
    path, URL, Map, Set, JSON,
    os: { homedir: () => '/Users/test' },
    getProjects: () => world.projects,
    getProjectByIdFast: id => world.projects.find(project => project.id === id) || null,
    // A verified cache file: its size; 'unsafe' throws (a link, wrong owner, outside the folder).
    getVerifiedCacheFileStatSync: (filePath, root) => {
      const entry = world.verified.get(filePath);
      if (entry === 'unsafe' || !filePath.startsWith(`${root}/`)) throw new Error('unsafe cache file');
      return entry === undefined ? null : { size: entry };
    },
  };
  const names = ['getCompleteFigmaImportDecision', 'isDeferredFigmaAssetFile', 'figmaProjectCacheDirPath', 'getFigmaScanAssetIdentity', 'getFigmaAssetDedupKey',
    'figmaStoredScopeEntryFromRow', 'figmaChangeTokensMatch', 'normalizeFigmaChangeTokenForState'];
  vm.createContext(context);
  vm.runInContext(`${names.map(extractTopLevelFunction).join('\n')}\nglobalThis.decide = getCompleteFigmaImportDecision;`, context);
  return { decide: (projectId, query) => plain(context.decide(projectId, world.row, query)), world };
}

test('a package scan skips the downloads only when every manifest asset is imported and verified, with both flags and the same version', () => {
  const { decide, world } = loadCompleteImportDecision();
  const dir = '/Users/test/.crate/figma-assets/P1';
  const query = { primaryKey: 'K', scopeKey: 'scope:current-page', fileKey: 'K', changeToken: TOKEN_V7 };
  const reset = () => {
    world.row = {
      projectId: 'P1', primaryKey: 'K', scopeKey: 'scope:current-page', changeToken: TOKEN_V7, resolvedKey: 'K',
      documentComplete: true, assetsComplete: true, scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: '1:1',
      lockedPageName: 'Page One', fileFetchStatus: 'success', assetFetchStatus: 'success',
      exportsInventoried: true, manifest: { items: [['r', 'img-a'], ['n', '9:1']] },
    };
    // Rows as the import writes them: identity = the image ref, or the node.
    world.projects = [{ id: 'P1', files: [
      { source: 'figma-auto', path: `${dir}/a.png`, figmaFileKey: 'K', figmaAssetIdentity: 'img-a', figmaAssetDedupKey: null },
      { source: 'figma-auto', path: `${dir}/n.png`, figmaFileKey: 'K', figmaAssetIdentity: '9:1', figmaAssetDedupKey: null },
    ] }];
    world.verified = new Map([[`${dir}/a.png`, 10], [`${dir}/n.png`, 12]]);
  };
  // The rows carry the keys the import writes (getFigmaScanAssetIdentity of
  // the scanned asset), so the decision must find them by the manifest ids.
  const ids = vm.createContext({ URL });
  vm.runInContext(`${extractTopLevelFunction('getFigmaAssetDedupKey')}\n${extractTopLevelFunction('getFigmaScanAssetIdentity')}\nglobalThis.identity = getFigmaScanAssetIdentity;`, ids);
  const importedKey = asset => ids.identity({ figmaFileKey: 'K', ...asset }).figmaAssetDedupKey;
  const fullReset = () => {
    reset();
    world.projects[0].files[0].figmaAssetDedupKey = importedKey({ imageRef: 'img-a', nodeId: '2:1' });
    world.projects[0].files[1].figmaAssetDedupKey = importedKey({ nodeId: '9:1' });
  };
  fullReset();
  const yes = decide('P1', query);
  assert.equal(yes.reason, 'reused-complete');
  assert.equal(yes.scopeEntry.lockedPageId, '1:1');
  assert.equal(yes.scopeEntry.assetFetchStatus, 'success');

  const negatives = {
    'another live version': () => { query.changeToken = TOKEN_V8; },
    'document flag false': () => { world.row.documentComplete = false; },
    'assets flag false': () => { world.row.assetsComplete = false; },
    'legacy inventory': () => { delete world.row.exportsInventoried; },
    'no manifest': () => { world.row.manifest = null; },
    'no stored row': () => { world.row = null; },
    'resolved to another file': () => { world.row.resolvedKey = 'OTHER'; },
    'an asset missing from the files': () => { world.projects[0].files.pop(); },
    'an asset row not from Figma': () => { world.projects[0].files[1].source = 'manual'; },
    'its cache file is missing': () => { world.verified.delete(`${dir}/n.png`); },
    'its cache file is empty': () => { world.verified.set(`${dir}/n.png`, 0); },
    'its cache file is unsafe': () => { world.verified.set(`${dir}/n.png`, 'unsafe'); },
    'its path is outside the project cache folder': () => {
      world.projects[0].files[1].path = '/Users/test/Desktop/n.png';
      world.verified.set('/Users/test/Desktop/n.png', 12);
    },
    'its path is in a subfolder of the cache folder': () => {
      world.projects[0].files[1].path = `${dir}/sub/n.png`;
      world.verified.set(`${dir}/sub/n.png`, 12);
    },
    'its path is in another project\'s folder': () => {
      world.projects[0].files[1].path = '/Users/test/.crate/figma-assets/P2/n.png';
      world.verified.set('/Users/test/.crate/figma-assets/P2/n.png', 12);
    },
    'the project is gone': () => { world.projects = []; },
  };
  for (const [name, change] of Object.entries(negatives)) {
    fullReset();
    const original = query.changeToken;
    change();
    const result = decide('P1', { ...query });
    query.changeToken = original;
    assert.equal(result, null, `${name}: no skip`);
  }
  // An excluded asset still needs its row and file (strict reading).
  fullReset();
  world.projects[0].excludedAssetKeys = [world.projects[0].files[1].figmaAssetDedupKey];
  assert.equal(decide('P1', query).reason, 'reused-complete');
  world.projects[0].files.pop();
  assert.equal(decide('P1', query), null);
  // The pre-package decider asks this first, before 3b-3's summary reuse.
  const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  // #384 fix c3 (Neon/Fable): the pre-package wait gate (PR-7 P3) sits
  // between the two, and nothing else does.
  // The document is looked up once, before both, and each branch keeps it.
  assert.match(prePackage, /const document = getReusableFigmaDocumentSummary\(projectId, \{[\s\S]{0,1200}?const complete = \(document \|\| !renderFiles\.has\(fileKey\)\) && canReuseFigmaRead\(decision\.heard, version, importedAt\) &&\s*getCompleteFigmaImportDecision\(projectId, row, \{[\s\S]{0,300}?\}\);\s*if \(complete\) \{\s*decision\.manifest = complete\.manifest;[^}]*?return complete;\s*\}\s*(?:\/\/[^\n]*\n\s*)*const limited = gateFigmaReadForRateLimits\(\{[\s\S]{0,200}?\}\);\s*if \(limited\) return limited;\s*if \(!document\) return null;[^}]*?return \{ reason: 'reused', reuseSummary: document \};/);
});

// ---------- PR-4: downloads and the progress hook ----------

test('downloads run at most four at a time; batches go to the internal hook, and started assets to PR-5\'s progress channel', async () => {
  const context = { Set, Array, Math, Promise };
  vm.createContext(context);
  vm.runInContext([
    extractConstant('FIGMA_DOWNLOAD_CONCURRENCY'),
    'const figmaImportProgressListeners = new Set();',
    ...['onFigmaImportProgress', 'notifyFigmaImportProgress', 'runFigmaDownloadsConcurrently'].map(extractTopLevelFunction),
    'globalThis.hooks = { onFigmaImportProgress, notifyFigmaImportProgress, runFigmaDownloadsConcurrently };',
  ].join('\n'), context);
  const { onFigmaImportProgress, notifyFigmaImportProgress, runFigmaDownloadsConcurrently } = context.hooks;
  let inFlight = 0;
  let most = 0;
  const results = await runFigmaDownloadsConcurrently(Array.from({ length: 25 }, (_, index) => index), async (item) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise(resolve => setTimeout(resolve, 1));
    inFlight -= 1;
    return item * 2;
  });
  assert.equal(most, 4);
  assert.deepEqual(plain(results), Array.from({ length: 25 }, (_, index) => index * 2), 'results keep their order');

  const seen = [];
  const off = onFigmaImportProgress(event => seen.push(plain(event)));
  onFigmaImportProgress(() => { throw new Error('a failing listener is ignored'); });
  notifyFigmaImportProgress('P1', 25, 100);
  off();
  notifyFigmaImportProgress('P1', 50, 100);
  assert.deepEqual(seen, [{ projectId: 'P1', done: 25, total: 100 }]);
  // The downloader reports each batch to the internal hook, and each started
  // asset to the poll's figma:scan-progress (PR-5, merged): no other channel.
  const downloader = extractTopLevelFunction('downloadFigmaAssetsForIngest');
  assert.match(downloader, /notifyFigmaImportProgress\(projectId, done, total\);/);
  assert.match(downloader, /onProgress\(started\.size, total\)/);
  assert.match(MAIN, /onProgress: \(current, total\) => reportScanProgress\(\{ phase: 'importing', current, total \}\)/);
  assert.doesNotMatch(MAIN, /figma:import-progress/);
});

function loadDownloader(world) {
  const context = {
    console: { log: line => world.logs.push(line), warn() {}, error() {} },
    Set, Map, Array, Math, Promise, Error, Number, String, setImmediate, process,
    fs: { existsSync: () => false },
    figmaProjectCacheDirPath: () => '/cache/P1',
    watchingActivationTokens: new Map([['P1', 'act-1']]),
    isBoundWatchingActivationCurrent: () => world.current !== false,
    sanitizeFigmaAssetFormat: format => format || 'png',
    FIGMA_NETWORK_LIMITS: { assetOperationBytes: 1000, assetOperationTimeoutMs: 1000 },
    createByteBudget: () => { const budget = { id: world.budgets.length + 1 }; world.budgets.push(budget); return budget; },
    FIGMA_PACKAGE_TRANSFER_ERROR: 'transfer blocked',
    // One download: world.answer(url, attempt) → a result; records the budget it used.
    downloadFigmaAssetResult: async (url, fileName, projectId, format, budget) => {
      const attempt = (world.attempts.get(url) || 0) + 1;
      world.attempts.set(url, attempt);
      world.calls.push({ url, budget: budget.id });
      return world.answer(url, attempt);
    },
  };
  vm.createContext(context);
  vm.runInContext([
    extractConstant('FIGMA_DOWNLOAD_CONCURRENCY'),
    extractConstant('FIGMA_IMPORT_BATCH_SIZE'),
    'const figmaImportProgressListeners = new Set();',
    ...['notifyFigmaImportProgress', 'runFigmaDownloadsConcurrently', 'downloadFigmaAssetsForIngest',
      'getFigmaScanAssetIdentity', 'getFigmaAssetDedupKey'].map(extractTopLevelFunction),
    'globalThis.download = downloadFigmaAssetsForIngest;',
  ].join('\n'), context);
  return (assets, label = 'poll', options = {}) => context.download('P1', { existingFigmaAssetKeys: world.existing || new Set() },
    assets, label, 'act-1', null, options);
}

const dlAsset = index => ({ url: `https://cdn/${index}.png`, imageRef: `ref${index}`, nodeId: `ref${index}`, name: `A${index}`, format: 'png', figmaFileKey: 'K', figmaFileName: 'F' });

test('unchanged Figma ingestion refreshes known image URLs without resolving project paths', async () => {
  let realpaths = 0;
  const figmaDeferredUrlCache = new Map();
  const ingest = vm.runInNewContext([
    extractConstant('FIGMA_BULK_DEFER_THRESHOLD'),
    ...['normalizeTrackedFilePath', 'getFigmaAssetDedupKey', 'getFigmaScanAssetIdentity', 'createFigmaIngestContext',
      'isBoundWatchingActivationCurrent', 'hasEstablishedFigmaAssetBaseline', 'rememberFigmaDeferredImageUrl',
      'downloadFigmaAssetsForIngest', 'ingestFigmaAssetsIntoProject'].map(extractTopLevelFunction),
    'ingestFigmaAssetsIntoProject',
  ].join('\n'), { path, figmaDeferredUrlCache, fs: { realpathSync: { native(file) { realpaths++; return file; } } } });
  const files = [
    { path: '/local/photo.png', source: 'manual-browse' },
    { path: '/cache/photo.png', figmaAssetDedupKey: 'K:ref1' },
    { path: null, figmaFileKey: 'K', figmaAssetKey: 'K:ref2', figmaBytesDeferred: true },
  ];
  const scan = rows => ingest('P1', { files: rows, figmaAssetBaselineEstablishedAt: 1 }, [dlAsset(1), dlAsset(2)], 'pre-package');
  for (const missing of [null, undefined]) {
    await assert.rejects(scan([...files, missing]), { name: 'TypeError' });
  }
  realpaths = 0;
  assert.deepEqual(plain(await scan(files)), { addedCount: 0, complete: true });
  assert.equal(figmaDeferredUrlCache.get('P1').get('K:ref1').url, dlAsset(1).url);
  assert.equal(figmaDeferredUrlCache.get('P1').get('K:ref2').url, dlAsset(2).url);
  assert.equal(realpaths, 0);
});

test('each batch of 25 has its own budget; an asset stopped by its batch budget is carried once into the next batch', async () => {
  const world = { logs: [], budgets: [], attempts: new Map(), calls: [],
    answer: (url, attempt) => (url.endsWith('/3.png') || url.endsWith('/30.png') || url.endsWith('/59.png')) && attempt === 1
      ? { failure: 'budget' }
      : (url.endsWith('/59.png') ? { failure: 'budget' } : { localPath: `/cache/${url.slice(-6)}` }) };
  const download = loadDownloader(world);
  const batches = [];
  const result = await download(Array.from({ length: 60 }, (_, index) => dlAsset(index)), 'poll', {
    onBatch: items => { batches.push(items.length); return true; },
  });
  // Batches of 25, 25, 10, then the carried assets in a batch of their own.
  const budgetOf = url => world.calls.filter(call => call.url === url).map(call => call.budget);
  assert.deepEqual(budgetOf('https://cdn/0.png'), [1]);
  assert.deepEqual(budgetOf('https://cdn/25.png'), [2]);
  assert.deepEqual(budgetOf('https://cdn/3.png'), [1, 2], 'carried into the next batch, with its fresh budget');
  assert.deepEqual(budgetOf('https://cdn/30.png'), [2, 3]);
  // 59 is stopped by the budget twice: carried once only, then a failure.
  assert.equal(budgetOf('https://cdn/59.png').length, 2);
  assert.equal(result.complete, false);
  assert.equal(batches.reduce((a, b) => a + b, 0), 59);
  assert.ok(world.logs.every(line => !/cdn|A\d+\b/.test(line)), 'counts only in the logs');
  // One line per batch: 25, 25, 10 and the carried pair; the last had nothing ready.
  assert.equal(world.logs.filter(line => /import batch \(poll\)/.test(line)).length, 4);
  assert.equal(batches.length, 3);
});

test('expired URLs are refreshed once per batch and retried once; a pre-package failure blocks; known assets are skipped', async () => {
  const world = { logs: [], budgets: [], attempts: new Map(), calls: [],
    answer: url => (url.includes('/fresh/') ? (url.endsWith('/2.png') ? { failure: 'expired' } : { localPath: '/cache/x' }) : { failure: url.endsWith('/9.png') ? 'failed' : 'expired' }) };
  const download = loadDownloader(world);
  const refreshCalls = [];
  const refreshUrls = async (assets) => {
    refreshCalls.push(assets.map(asset => asset.imageRef));
    // No fresh URL for ref4.
    return new Map(assets.filter(asset => asset.imageRef !== 'ref4').map(asset => [dedupKey(asset.imageRef), `https://cdn/fresh/${asset.imageRef.slice(3)}.png`]));
  };
  // The refresh map is keyed as the import keys its assets.
  const keys = vm.createContext({ URL });
  vm.runInContext(`${extractTopLevelFunction('getFigmaAssetDedupKey')}\nglobalThis.key = getFigmaAssetDedupKey;`, keys);
  const dedupKey = ref => keys.key({ figmaFileKey: 'K', figmaAssetIdentity: ref, imageRef: ref });
  world.existing = new Set([dedupKey('ref5')]);
  const result = await download([0, 1, 2, 4, 5].map(dlAsset), 'poll', { refreshUrls, onBatch: () => true });
  assert.deepEqual(plain(refreshCalls), [['ref0', 'ref1', 'ref2', 'ref4']], 'one refresh for the batch, expired assets only; ref5 was already known');
  assert.equal(world.calls.filter(call => call.url === 'https://cdn/fresh/2.png').length, 1, 'a second expiry is not refreshed again');
  assert.equal(result.complete, false, 'ref2 (expired twice) and ref4 (no fresh URL) fail');
  assert.equal(result.counts.refreshed, 1);
  // A retry uses its own budget, not the spent batch budget.
  assert.notEqual(world.calls.find(call => call.url === 'https://cdn/fresh/0.png').budget, world.calls.find(call => call.url === 'https://cdn/0.png').budget);

  // In a package scan any failure blocks the package.
  const strict = loadDownloader({ logs: [], budgets: [], attempts: new Map(), calls: [], answer: () => ({ failure: 'failed' }) });
  await assert.rejects(strict([dlAsset(9)], 'pre-package'), error => error.message === 'transfer blocked' && error._crateFigmaPackageTransferBlocked === true);
  // A job that is no longer current stops between batches.
  const stopped = { logs: [], budgets: [], attempts: new Map(), calls: [], answer: () => ({ localPath: '/cache/x' }) };
  const stop = loadDownloader(stopped);
  const out = await stop(Array.from({ length: 60 }, (_, index) => dlAsset(index)), 'poll', {
    onBatch: () => { stopped.current = false; return true; },
  });
  assert.equal(out.aborted, true);
  assert.equal(stopped.calls.length, 25, 'no second batch');
});

// ---------- PR-4: one write per chunk ----------

test('the realpath memo lasts one turn: inside it a path is canonicalized once, after it a moved link is seen', () => {
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-memo-'));
  try {
    for (const name of ['a', 'b']) {
      fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, name, 'f.png'), name);
    }
    fs.symlinkSync(path.join(root, 'a'), path.join(root, 'link'));
    const context = { fs, path, Map };
    vm.createContext(context);
    vm.runInContext(`${extractTopLevelFunction('withRealpathTurnMemo')}\n${extractTopLevelFunction('normalizeTrackedFilePath')}\n` +
      'globalThis.memo = { withRealpathTurnMemo, normalizeTrackedFilePath };', context);
    const { withRealpathTurnMemo, normalizeTrackedFilePath } = context.memo;
    const file = path.join(root, 'link', 'f.png');
    const inA = fs.realpathSync.native(path.join(root, 'a', 'f.png')).toLowerCase();
    const inB = fs.realpathSync.native(path.join(root, 'b', 'f.png')).toLowerCase();
    const seen = withRealpathTurnMemo(() => {
      const first = normalizeTrackedFilePath(file);
      fs.unlinkSync(path.join(root, 'link'));
      fs.symlinkSync(path.join(root, 'b'), path.join(root, 'link'));
      // Nested turns share the outer memo, and keep it.
      const nested = withRealpathTurnMemo(() => normalizeTrackedFilePath(file));
      return [first, nested, normalizeTrackedFilePath(file)];
    });
    assert.deepEqual(plain(seen), [inA, inA, inA], 'one value within the turn');
    assert.equal(normalizeTrackedFilePath.turnMemo, null, 'the memo ends with its turn');
    assert.equal(normalizeTrackedFilePath(file), inB, 'the next turn sees the moved link');
    assert.throws(() => withRealpathTurnMemo(() => { throw new Error('write failed'); }), /write failed/);
    assert.equal(normalizeTrackedFilePath.turnMemo, null, 'and ends when the turn throws');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a write chunk takes rows only for its row budget, counted from its first row, and always at least one', () => {
  const world = { spinPerRow: 0, setupSpin: 0, writes: 0 };
  let fakeNow = 0;
  const spin = ms => { fakeNow += ms; };
  const project = { id: 'P1', files: [], pendingFiles: [] };
  const context = {
    path, Map, Set, Date: { now: () => fakeNow }, console: { log() {} },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add' },
    withRealpathTurnMemo: fn => fn(),
    normalizeTrackedFilePath: value => value,
    getFigmaAssetDedupKey: file => file.figmaAssetDedupKey,
    createLiveObservedFileStageIndex: () => { spin(world.setupSpin); return {}; },
    hasEstablishedFigmaAssetBaseline: () => true,
    stageLiveObservedFile: (proj, record) => { spin(world.spinPerRow); proj.files.push(record); return { changed: true, decision: 'direct-add', file: record }; },
    getAssetReviewExclusionKey: () => null,
    extractCleanFigmaLayerName: (asset, fallback) => (asset && asset.figmaLayerName) || fallback || 'figma-asset',
    buildCleanFigmaAssetDisplayName: (layer, ext) => `${layer}.${ext || 'png'}`,
    recordFigmaAssetProvenance: () => {},
    deduplicateFiles: files => files,
    clearFileVisualProjectCache: () => {},
    mutateProject: (projectId, fn) => { world.writes += 1; return fn(project); },
  };
  vm.createContext(context);
  vm.runInContext(`${extractConstant('FIGMA_COMMIT_CHUNK_BUDGET_MS')}\n${extractTopLevelFunction('insertDownloadedFigmaAssetChunk')}\nglobalThis.insert = insertDownloadedFigmaAssetChunk;`, context);
  const items = count => Array.from({ length: count }, (_, index) => ({
    asset: { figmaFileName: 'F' }, figmaFileKey: 'K', figmaAssetIdentity: `r${index}-${world.writes}`,
    figmaAssetDedupKey: `K:r${index}-${world.writes}`, assetFormat: 'png', localPath: `/cache/${index}-${world.writes}.png`,
  }));
  // 5 ms a row on a 50 ms budget gives exactly ten rows in one write.
  world.spinPerRow = 5;
  let chunk = context.insert('P1', items(100), 'poll');
  assert.equal(world.writes, 1);
  assert.equal(chunk.consumed, 10);
  // A slow setup (the project's own read) does not use up the row budget.
  world.setupSpin = 80;
  chunk = context.insert('P1', items(100), 'poll');
  assert.equal(chunk.consumed, 10);
  // One very slow row still goes in: a chunk always makes progress.
  world.setupSpin = 0;
  world.spinPerRow = 70;
  chunk = context.insert('P1', items(3), 'poll');
  assert.equal(chunk.consumed, 1);
});

// ---------- PR-4 fix round 1 (Neon B2): the real byte budget ----------

test('fix round 1 (Neon B2): an asset the REAL batch byte budget stops is carried into the next batch, in a poll and in a package scan', async () => {
  const os = require('node:os');
  const { Readable } = require('node:stream');
  const network = require('../parsers/figma-network');
  for (const label of ['poll', 'pre-package']) {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-b2-'));
    try {
      const fetched = [];
      const logs = [];
      const context = {
        console: { log: line => logs.push(line), warn() {}, error() {} },
        Set, Map, Array, Math, Promise, Error, Number, String, Buffer, setImmediate, process, path, fs,
        watchingActivationTokens: new Map([['P1', 'act-1']]),
        isBoundWatchingActivationCurrent: () => true,
        sanitizeFigmaAssetFormat: format => format || 'png',
        SAFE_FIGMA_ASSET_FORMATS: new Set(['png']),
        resolveFigmaAssetFormatFromBytes: (buffer, contentType, fallback) => fallback || 'png',
        sniffLocalFigmaCacheFormatSync: () => null,
        // The real network limits, with a 1,000-byte batch budget.
        FIGMA_NETWORK_LIMITS: { ...network.FIGMA_NETWORK_LIMITS, assetOperationBytes: 1000 },
        createByteBudget: network.createByteBudget,
        fetchBufferWithLimits: network.fetchBufferWithLimits,
        fetch: async (url) => {
          fetched.push(url);
          return { ok: true, status: 200, url, headers: { get: () => null }, body: Readable.from([Buffer.alloc(400, 7)]) };
        },
        FIGMA_PACKAGE_TRANSFER_ERROR: 'transfer blocked',
        FIGMA_ASSET_FILE_MODE: 0o600,
        redactFigmaLogText: String,
        createFigmaAssetCacheFileName: (name, key) => String(key).replace(/[^A-Za-z0-9]/g, '_'),
        ensureFigmaProjectAssetsDir: () => cacheDir,
        figmaProjectCacheDirPath: () => cacheDir,
        getVerifiedCacheFileStatSync: filePath => (fs.existsSync(filePath) ? fs.statSync(filePath) : null),
        hardenOwnerOnlyCacheFileSync: () => true,
        cacheSafetyError: () => new Error('cache'),
        writeOwnerOnlyCacheFileSync: (filePath, buffer) => fs.writeFileSync(filePath, buffer),
        readOwnerOnlyCacheFileAsync: async (filePath) => ({ bytes: await fs.promises.readFile(filePath), stat: fs.statSync(filePath) }),
        stageOwnerOnlyCacheFileAsync: async (filePath, buffer) => {
          const tempPath = `${filePath}.tmp`;
          await fs.promises.writeFile(tempPath, buffer);
          return { tempPath, writtenIdentity: null, committed: false };
        },
        commitStagedOwnerOnlyCacheFileSync: (staged, filePath) => {
          fs.renameSync(staged.tempPath, filePath);
          staged.committed = true;
        },
        cleanupOwnedCacheFilePathSync: (cleanupPath) => {
          try { fs.unlinkSync(cleanupPath); } catch (_) {}
        },
      };
      vm.createContext(context);
      vm.runInContext([
        extractConstant('FIGMA_DOWNLOAD_CONCURRENCY'),
        extractConstant('FIGMA_IMPORT_BATCH_SIZE'),
        'const figmaImportProgressListeners = new Set();',
        ...['notifyFigmaImportProgress', 'runFigmaDownloadsConcurrently', 'downloadFigmaAssetsForIngest', 'downloadFigmaAssetResult',
          'getFigmaScanAssetIdentity', 'getFigmaAssetDedupKey'].map(extractTopLevelFunction),
        'globalThis.download = downloadFigmaAssetsForIngest;',
      ].join('\n'), context);
      const assets = [1, 2, 3, 4].map(i => ({
        url: `https://cdn.figma.test/b2-${i}.png`, imageRef: `b2ref${i}`, nodeId: `b2ref${i}`, name: `A${i}`,
        format: 'png', figmaFileKey: 'K', figmaFileName: 'F',
      }));
      const ready = [];
      const result = await context.download('P1', { existingFigmaAssetKeys: new Set() }, assets, label, 'act-1', null, {
        onBatch: items => { ready.push(...items.map(item => item.figmaAssetIdentity)); return true; },
      });
      assert.equal(result.complete, true, `${label}: complete`);
      assert.equal(result.counts.carried, 2, `${label}: two assets carried`);
      assert.equal(result.counts.downloaded, 4);
      assert.deepEqual([...ready].sort(), ['b2ref1', 'b2ref2', 'b2ref3', 'b2ref4']);
      assert.equal(fetched.length, 6, 'the two stopped assets are fetched again in the next batch');
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  }
});

test('fix round 1 (Neon B1, Fable F1): read order drops only a stale file\'s document state, never the rest of a result', async () => {
  // A poll that read two files; a package scan has since written one.
  const { lane, calls, world } = loadLane();
  world.chunkSize = 10;
  const entry = (primaryKey, extra = {}) => ({ primaryKey, fileKey: primaryKey, readDecision: 'read', lockStatus: 'locked', lockedPageId: '1:1', ...extra });
  const job = {
    ...importJob(lane, world, 'P1', 0, { readSequence: 5 }),
    readKeys: [['A', 'scope:current-page'], ['B', 'scope:current-page']],
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [entry('A'), entry('B')] },
    importItems: [{ id: 'a1', figmaFileKey: 'A' }, { id: 'b1', figmaFileKey: 'B' }],
    manifests: { A: [['r', 'a1']], B: [['r', 'b1']] },
    assetLabels: [{ dedupKey: 'A:a1' }, { dedupKey: 'B:b1' }],
    canEstablishFigmaBaseline: true,
  };
  lane.noteFigmaReadWritten('P1', [['A', 'scope:current-page']], 9);
  assert.equal(lane.applyFigmaReadOrder('P1', job), 'apply');
  assert.deepEqual(plain(job.scanResult.scopeEntries.map(e => e.primaryKey)), ['B'], 'the stale read of A is taken out');
  assert.deepEqual(plain(job.importItems.map(item => item.id)), ['b1'], 'and its assets');
  assert.deepEqual(Object.keys(job.manifests), ['B']);
  assert.deepEqual(plain(job.assetLabels), [{ dedupKey: 'B:b1' }]);
  assert.equal(job.canEstablishFigmaBaseline, false, 'no baseline from a stale read');
  await lane.submitFigmaCommit('P1', job);
  await settleTurns();
  assert.deepEqual(plain(chunkWrites(calls).map(call => call[2])), [['b1']]);
  // Every read file stale, and nothing else to say: the whole result is stale.
  const second = loadLane();
  const stale = { ...importJob(second.lane, second.world, 'P1', 1, { readSequence: 5 }) };
  second.lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 9);
  assert.equal(second.lane.applyFigmaReadOrder('P1', { ...stale, scanResult: { ...stale.scanResult, scopeEntries: [...stale.scanResult.scopeEntries] } }), 'drop');
  // ... unless it says the token was rejected, or that Figma is rate limiting.
  for (const extra of [{ authFailed: true }, { isRateLimited: true }]) {
    const copy = { ...stale, ...extra, scanResult: { ...stale.scanResult, scopeEntries: [...stale.scanResult.scopeEntries] } };
    assert.equal(second.lane.applyFigmaReadOrder('P1', copy), 'apply', JSON.stringify(extra));
  }
  // A poll that read nothing (no scope entries at all) is never dropped.
  assert.equal(second.lane.applyFigmaReadOrder('P1', { ...stale, scanResult: { files: [], errors: [], warnings: [], scopeEntries: [] } }), 'apply');
  // Notices are never dropped by read order.
  assert.equal(second.lane.applyFigmaReadOrder('P1', { ...pendingOutcome(second.lane, second.world, 'P1'), readSequence: 1, readKeys: [['K', 'scope:current-page']] }), 'apply');
});

test('fix round 1 (Neon L2): a notice held behind a read that is dropped is submitted on its own', async () => {
  const { lane, context, calls, world } = loadLane();
  openReview(context, 'P1', TOKEN_A, Date.now() + 60_000);
  const held = readOutcome(lane, world, 'P1', 1);
  await lane.submitFigmaCommit('P1', held);
  const notice = { ...pendingOutcome(lane, world, 'P1'), retryAt: Date.now() + 60_000 };
  await lane.submitFigmaCommit('P1', notice);
  assert.equal(lane.figmaPendingNotices.get('P1'), notice);
  // A newer read writes the file, so the held read is dropped on close.
  lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 2);
  await context.handlers['projects:package-review-closed'](null, 'P1', TOKEN_A);
  await turns(12);
  assert.equal(lane.figmaPendingNotices.has('P1'), false);
  assert.ok(calls.some(call => call[0] === 'write:rate-limit-warning'), 'the notice landed');
});

test('fix round 1 (Neon L2): a chunk that writes nothing ends the import instead of repeating', async () => {
  const { lane, context, calls, world } = loadLane();
  context.insertDownloadedFigmaAssetChunk = (projectId, items) => {
    calls.push(['write:chunk', projectId, []]);
    return { consumed: 0, addedCount: 0, complete: false, elapsedMs: 1 };
  };
  await lane.submitFigmaCommit('P1', importJob(lane, world, 'P1', 3));
  await turns(12);
  assert.equal(chunkWrites(calls).length, 1, 'one attempt, no loop');
  const tail = calls.find(call => call[0] === 'write:scan-state');
  assert.ok(tail, 'the tail lands');
  assert.equal(tail[2].ingestionComplete, false, 'incomplete');
});

test('fix round 1 (Neon M1, Fable): the realpath memo wraps only the Figma chunk write, which touches no files', () => {
  // PR #385: the staged first import's private, synchronous chunks also use
  // the one-turn memo (no file is written inside them); outside them the
  // memo still wraps only the chunk write.
  // Correction 1 (F3, I5): the unlink cleanup's row index uses the memo and
  // changes no file; the job removes files outside it.
  const SFI_MEMO_USERS = ['buildFigmaFirstImportStageIndex', 'admitFigmaAssetChunkInto', 'forEachFigmaReleaseChunk', 'isFigmaCachePathReferenced',
    'indexFigmaUnlinkCleanupRows'];
  let outside = MAIN;
  for (const name of SFI_MEMO_USERS) {
    const body = extractTopLevelFunction(name);
    assert.match(body, /withRealpathTurnMemo\(\(\) =>/, `${name} uses the memo`);
    assert.doesNotMatch(body, /writeOwnerOnly|spawn|execFile|unlinkSync/, `${name} changes no file inside the memo`);
    outside = outside.replace(body, '');
  }
  const calls = outside.match(/withRealpathTurnMemo\(/g) || [];
  assert.equal(calls.length, 2, 'the definition and one call');
  const cleanupJob = extractTopLevelFunction('runFigmaUnlinkCleanupJob');
  assert.match(cleanupJob, /fs\.unlinkSync\(/, 'the cleanup job removes files');
  assert.doesNotMatch(cleanupJob, /withRealpathTurnMemo/, 'and never inside the memo (I5)');
  const chunk = extractTopLevelFunction('insertDownloadedFigmaAssetChunk');
  assert.match(chunk, /withRealpathTurnMemo\(\(\) => mutateProject\(/);
  assert.doesNotMatch(chunk, /\bfs\.|writeOwnerOnly|spawn|execFile|\bawait\b/, 'no filesystem change, child process or awaited work inside');
  assert.doesNotMatch(extractTopLevelFunction('syncAcceptedSourceWatchSubscriptions'), /withRealpathTurnMemo/);
});

test('fix round 1 (Neon NM1): the output-folder prefix check only skips; the exact check still decides', () => {
  const context = { path, Set, WeakSet, Object, Array, store: { get: (key, fallback) => (key === 'quickPackageOutputPaths' ? ['/a/out'] : fallback) } };
  vm.createContext(context);
  vm.runInContext([
    "const PROVENANCE_MANIFEST_FILENAME = 'crate-provenance.json';",
    "const AUTO_CAPTURE_PACKAGE_OUTPUT_FOLDER_NAMES = new Set();",
    'const resolvedPackageOutputPathLists = new WeakSet();',
    ...['getKnownPackageOutputPaths', 'isAutoCaptureExcludedPath', 'isPathInsideOrEqual', 'getAutoCapturePathSegments', 'isLikelyDatedPackageFolderName']
      .map(extractTopLevelFunction),
    'globalThis.check = (file) => isAutoCaptureExcludedPath(file, [], getKnownPackageOutputPaths([]));',
  ].join('\n'), context);
  assert.equal(context.check('/a/out/x.png'), true, 'inside the output folder');
  assert.equal(context.check('/a/out'), true, 'the folder itself');
  assert.equal(context.check('/a/output/x.png'), false, 'a sibling folder that shares the prefix');
  assert.equal(context.check('/b/x.png'), false);
});

test('fix round 1 (Neon M3): a package scan\'s downloads and URL refresh carry their own abort signal and the scan\'s one token', () => {
  const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  assert.match(prePackage, /const prePackageToken = await parser\.getStoredToken\(\);/);
  assert.match(prePackage, /const downloadOwner = openFigmaReadOwner\(projectId, 'pre-package'\);/);
  assert.match(prePackage, /signal: downloadOwner\.signal,\s*\/\/ An expired CDN URL/);
  assert.match(prePackage, /refreshFigmaAssetUrls\(assets, prePackageToken, \{ signal: downloadOwner\.signal \}\)/);
  assert.match(prePackage, /finally \{\s*closeFigmaReadOwner\(downloadOwner\);/);
  assert.equal((prePackage.slice(0, prePackage.indexOf('figmaIngestionComplete = ingestion.complete')).match(/getStoredToken\(\)/g) || []).length, 1,
    'the token is read once');
});

// Follow-up round (route A): the per-file helpers, and a tracked-key match
// (a tracked file's key or candidate keys) for isolated contexts.
const ROUTE_A_HELPERS = ['getFigmaUnfinishedImportFileKeys', 'isFigmaFileKeyLinked', 'isFigmaUnfinishedImportRow',
  'isFigmaUnlinkedUnfinishedImportRow', 'getFigmaUnlinkedUnfinishedImportNotice', 'removeLinkedFigmaUnfinishedImportKeys'];
const ROUTE_A_MATCH_STUB = 'function figmaTrackedFileMatchesKey(entry, key) { return !!entry && (entry.key === key || (Array.isArray(entry.candidateKeys) && entry.candidateKeys.includes(key))); }';

// Structural round (Bryant, 2026-12-03; replaces round 4d's job-inferred
// gate).  Rows a first Figma import writes are provisional until its tail:
// a record on the project, set by the poll's chunk write and cleared only by
// a tail, decides the review gate.  No job object is consulted, so a job
// that yields before its tail, pauses, goes stale or fails cannot let them
// through, and a tail-only job held by a package scan never refuses packaging
// once that scan has succeeded (CI run 47110432837, test 632).
test('structural round: provisional first-import rows are decided by a record on the project, never by a job object', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('hasEstablishedFigmaAssetBaseline'),
    extractTopLevelFunction('hasProvisionalFigmaImportRows'),
    // Follow-up round (route A): the per-file helpers it uses.
    ...ROUTE_A_HELPERS.map(extractTopLevelFunction),
    ROUTE_A_MATCH_STUB,
    'globalThis.provisional = hasProvisionalFigmaImportRows;',
  ].join('\n'), context);
  const row = { source: 'figma-auto', assetOrigin: 'existing' };
  const base = {
    figmaTrackedFiles: [{ key: 'K' }], figmaAssetBaselinePendingAt: 1, figmaFirstImportPendingAt: 2,
    files: [row], pendingFiles: [],
  };
  assert.equal(context.provisional(base), true, 'a first import that has not reached its tail');
  assert.equal(context.provisional({ ...base, figmaFirstImportPendingAt: undefined }), false,
    'no record: its tail landed (an incomplete first scan keeps v2.4.x behaviour)');
  assert.equal(context.provisional({ ...base, figmaAssetBaselineEstablishedAt: 3 }), false, 'the baseline is established');
  assert.equal(context.provisional({ ...base, files: [], pendingFiles: [row] }), true, 'a pending row counts too');
  assert.equal(context.provisional({ ...base, files: [{ ...row, assetOrigin: 'added' }] }), false);
  assert.equal(context.provisional({ ...base, files: [{ source: 'local', assetOrigin: 'existing' }] }), false);
  assert.equal(context.provisional({ ...base, figmaTrackedFiles: [], figmaSession: { teamIds: [] } }), false,
    'the link is removed: no scan can finalize them');
  assert.equal(context.provisional({ ...base, figmaTrackedFiles: [], figmaSession: { teamIds: ['T'] } }), true, 'a team link');
  assert.equal(context.provisional(null), false);
  // Every token is issued here: the gate reads the project the manifest was
  // built from and the project now, and nothing about a job.
  // Large Reviews may reuse the project only if the same store still
  // reports the exact revision captured before reading the last entries.
  const build = extractTopLevelFunction('buildCanonicalPackageReviewManifest');
  assert.match(build, /if \(work\) work\.issuanceRead = unchangedReviewProject\(finalProject\);\s*const finalEntries = work \? await readFigmaReviewEntries/);
  const reuse = extractTopLevelFunction('unchangedReviewProject');
  assert.match(reuse, /if \(!Number\.isSafeInteger\(revision\)\) return null;\s*return \(\) => source === store && source\.getProjectRevisionById\(project\.id\) === revision \? project : null;/);
  const issue = extractTopLevelFunction('issuePackageReviewSnapshot');
  // Follow-up round (Astra r5 High 4): it refuses with the package scan's own
  // transfer message when one is set, else "still reading"; never a token.
  // PR #385: plus a Package click's blocked incomplete first import.
  // Correction 1 (F5): then the one main-side predicate, before any token.
  assert.match(issue, /const issuanceProject = work\?\.issuanceRead\?\.\(\) \|\| getProjectByIdFast\(projectId\);\s*if \(hasProvisionalFigmaImportRows\(manifest\.project\) \|\|\s*hasProvisionalFigmaImportRows\(issuanceProject\) \|\|\s*isFigmaFirstImportSubsetBlocked\(issuanceProject\)\) \{[\s\S]{0,300}?return \{ error: figmaPackageTransferBlocks\.get\(projectId\) \|\| FIGMA_STILL_READING_ERROR \};\s*\}\s*(?:\/\/[^\n]*\n\s*)*const figmaFirstImportRefusal = getFigmaFirstImportReviewRefusal\(issuanceProject\);\s*if \(figmaFirstImportRefusal\) return figmaFirstImportRefusal;\s*cleanExpiredPackageReviewTokens\(\);/);
  // Prepare and projects:package refuse through the same predicate, before
  // any review is built or any package is written.
  const handlerSource = (channel) => {
    const start = MAIN.indexOf(`registerTrustedIpcHandler('${channel}'`);
    assert.notEqual(start, -1, channel);
    return MAIN.slice(start, MAIN.indexOf('\nregisterTrustedIpcHandler(', start + 1));
  };
  const prepare = handlerSource('projects:prepare-package-review');
  assert.match(prepare, /let initialProject = getProjectByIdFast\(projectId\);\s*if \(Number\.isSafeInteger\(initialProject\?\.figmaFirstImportEffectsPendingAt\)\) \{\s*completeFigmaFirstImportDecisionEffects\(projectId\);\s*initialProject = getProjectByIdFast\(projectId\);/);
  assert.match(prepare, /const figmaFirstImportRefusal = getFigmaFirstImportReviewRefusal\(initialProject, reviewWait\);\s*if \(figmaFirstImportRefusal\) \{[^{}]*return figmaFirstImportRefusal;\s*\}/);
  assert.ok(prepare.indexOf('getFigmaFirstImportReviewRefusal(') < prepare.indexOf('capturePackageReviewAuthorization()'),
    'prepare refuses before it builds a review');
  const settledCheck = prepare.indexOf('getFigmaFirstImportReviewRefusal(getProjectByIdFast(projectId))');
  assert.ok(settledCheck > prepare.indexOf('await waitForPackageInputScans(') &&
    settledCheck < prepare.indexOf('await buildCanonicalPackageReviewManifest('),
    'a Review waiting for Figma must check the settled result before building its manifest');
  const packageHandler = handlerSource('projects:package');
  assert.match(packageHandler, /const figmaFirstImportRefusal = getFigmaFirstImportReviewRefusal\(getProjectByIdFast\(id\)\);\s*if \(figmaFirstImportRefusal\) \{[^{}]*return figmaFirstImportRefusal;\s*\}/);
  // The predicate refuses while a first-import run exists and for a watching,
  // linked project that has not imported its file.
  const refusal = extractTopLevelFunction('getFigmaFirstImportReviewRefusal');
  assert.match(refusal, /const run = figmaFirstImportRuns\.get\(project\.id\);\s*if \(run\) return figmaStillReadingResult\(/);
  assert.match(refusal, /getActiveWatchingActivationToken\(project\.id\) !== null && projectLinksFigmaForImport\(project\) &&\s*classifyFigmaImportState\(project\) === 'not-imported'\) \{\s*return blocked\(\);/);
  assert.doesNotMatch(issue, /figmaPendingCommits|isFigmaCommitFenceCurrent|downloadsPending|importItems/);
  assert.doesNotMatch(MAIN, /function isFigmaImportJobRunning\(/, 'the job-inferred gate is gone');
});

test('structural round: a poll chunk sets the record in the write that adds its rows; only a tail clears it', async () => {
  const project = { id: 'P1', files: [], pendingFiles: [] };
  const state = { established: false, writes: 0 };
  const context = {
    path, Map, Set, Date, console: { log() {} },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add' },
    withRealpathTurnMemo: fn => fn(),
    normalizeTrackedFilePath: value => value,
    getFigmaAssetDedupKey: file => file.figmaAssetDedupKey,
    createLiveObservedFileStageIndex: () => ({}),
    hasEstablishedFigmaAssetBaseline: () => state.established,
    stageLiveObservedFile: (proj, record) => { proj.files.push(record); return { changed: true, decision: 'direct-add', file: record }; },
    getAssetReviewExclusionKey: () => null,
    extractCleanFigmaLayerName: (asset, fallback) => (asset && asset.figmaLayerName) || fallback || 'figma-asset',
    buildCleanFigmaAssetDisplayName: (layer, ext) => `${layer}.${ext || 'png'}`,
    recordFigmaAssetProvenance: () => {},
    deduplicateFiles: files => files,
    clearFileVisualProjectCache: () => {},
    mutateProject: (projectId, fn) => { state.writes += 1; return fn(project); },
  };
  vm.createContext(context);
  vm.runInContext(`${extractConstant('FIGMA_COMMIT_CHUNK_BUDGET_MS')}\n${extractTopLevelFunction('getFigmaUnfinishedImportFileKeys')}\n${extractTopLevelFunction('insertDownloadedFigmaAssetChunk')}\nglobalThis.insert = insertDownloadedFigmaAssetChunk;`, context);
  const item = n => ({
    asset: { figmaFileName: 'F' }, figmaFileKey: 'K', figmaAssetIdentity: `r${n}`,
    figmaAssetDedupKey: `K:r${n}`, assetFormat: 'png', localPath: `/cache/${n}.png`,
  });
  context.insert('P1', [item(1)], 'pre-package');
  assert.equal(project.figmaFirstImportPendingAt, undefined, 'without the option, nothing is marked');
  context.insert('P1', [item(2)], 'poll', () => true, { firstImportRecord: true });
  const markedAt = project.figmaFirstImportPendingAt;
  assert.ok(Number.isSafeInteger(markedAt) && markedAt > 0, 'a first import marks its rows provisional');
  assert.equal(state.writes, 2, 'in the same write as the rows, no write of its own');
  context.insert('P1', [item(3)], 'poll', () => true, { firstImportRecord: true });
  assert.equal(project.figmaFirstImportPendingAt, markedAt, 'kept, not moved');
  delete project.figmaFirstImportPendingAt;
  context.insert('P1', [item(3)], 'poll', () => true, { firstImportRecord: true });
  assert.equal(project.figmaFirstImportPendingAt, undefined, 'a chunk that adds nothing marks nothing');
  state.established = true;
  context.insert('P1', [item(4)], 'poll', () => true, { firstImportRecord: true });
  assert.equal(project.figmaFirstImportPendingAt, undefined, 'an import after the baseline is not a first import');
  // Where it is set and cleared, in the source.
  const chunk = extractTopLevelFunction('insertDownloadedFigmaAssetChunk');
  const rowLoop = chunk.slice(chunk.indexOf('for (const item of items)'), chunk.indexOf('rowsMs = Date.now() - rowsStartedAt;'));
  assert.doesNotMatch(rowLoop, /figmaFirstImportPendingAt|firstImportRecord/, 'no work in the timed row loop');
  assert.match(extractTopLevelFunction('commitFigmaImportJob'),
    /insertDownloadedFigmaAssetChunk\(projectId, outcome\.importItems, 'poll', isCurrent, \{ firstImportRecord: true \}\)/);
  assert.match(extractTopLevelFunction('completeFigmaAssetBaselineScan'),
    /delete project\.figmaAssetBaselinePendingAt;[\s\S]*?delete project\.figmaFirstImportPendingAt;/);
  const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  const completed = prePackage.slice(prePackage.search(/figmaIngestionComplete\s*\) \{/), prePackage.indexOf('} else if (figmaStillReadingBytes !== null)'));
  assert.match(completed, /^figmaIngestionComplete\s*\) \{[\s\S]{0,500}?clearFigmaFirstImportRecord\(projectId, \(\) => operationCurrent\(\) && isFigmaScopeCurrent\(\),\s*getFigmaCompletelyReadFileKeys\(figmaScanResult\.scopeEntries\)\);/);
  const unblock = 'figmaPackageTransferBlocks.delete(projectId);';
  assert.equal(completed.split(unblock).length, 2, 'only one path can clear the transfer block');
  assert.match(completed, /renderRows = prepareFigmaPackageRenders\([^\n]+\);\s*if \(renderRows === null\) \{\s*figmaPackageError = FIGMA_PACKAGE_TRANSFER_ERROR;[^}]*\} else if \(!renderRows\.length \|\| !isFigmaHydrationAssetSettledForPackage\(renderProject\)\) \{\s*figmaPackageTransferBlocks\.delete\(projectId\);/);
  assert.equal((MAIN.match(/clearFigmaFirstImportRecord\(/g) || []).length, 3, 'its definition and two tails (a poll, a package scan)');
  // The downloads end the job's wait however they end (round 4d).
  assert.match(MAIN, /downloads = await downloadFigmaAssetsForIngest\([\s\S]*?\} finally \{\s*\/\/ Round 4d[\s\S]*?job\.downloadsPending = false;\s*\}/);
});

test('structural round: a first import\'s tail clears its record (or completes the baseline with it); a job that ends before its tail never does', async () => {
  const tail = async (extra) => {
    const { lane, calls, world } = loadLane();
    await lane.submitFigmaCommit('P1', importJob(lane, world, 'P1', 1, extra));
    await turns(12);
    return { baseline: calls.some(call => call[0] === 'write:baseline'), cleared: plain(world.firstImportCleared || []) };
  };
  assert.deepEqual(await tail({ baselinePendingAt: 4, canEstablishFigmaBaseline: true }), { baseline: true, cleared: [] },
    'complete: the baseline completion clears the record with the baseline, and asks for the choice');
  assert.deepEqual(await tail({ baselinePendingAt: 4, canEstablishFigmaBaseline: false }), { baseline: false, cleared: ['P1'] },
    'an incomplete snapshot that reached its tail: committed rows, as on v2.4.x');
  assert.deepEqual(await tail({ baselinePendingAt: 4, canEstablishFigmaBaseline: true, downloadsComplete: false }), { baseline: false, cleared: ['P1'] },
    'downloads that did not all finish, at the tail: the same');
  assert.deepEqual(await tail({ baselineBeginDeferred: true, canEstablishFigmaBaseline: false }), { baseline: false, cleared: ['P1'] },
    'a begin deferred by the initial snapshot');
  assert.deepEqual(await tail({ baselinePendingAt: null, canEstablishFigmaBaseline: false }), { baseline: false, cleared: [] },
    'an established baseline: no first import, no project read');
  // Paused, stopped or relinked mid-import (a stale fence): no tail.
  {
    const { lane, world } = loadLane();
    world.chunkSize = 1;
    await lane.submitFigmaCommit('P1', importJob(lane, world, 'P1', 3, { baselinePendingAt: 4 }));
    world.activation.set('P1', 'act-2');
    await turns(12);
    assert.equal(lane.figmaPendingCommits.has('P1'), false, 'the stale job is dropped');
    assert.equal(world.firstImportCleared, undefined, 'its rows stay provisional');
  }
  // Superseded by a newer read before its tail: dropped, no tail either.
  {
    const { lane, world } = loadLane();
    world.chunkSize = 1;
    await lane.submitFigmaCommit('P1', importJob(lane, world, 'P1', 3, { baselinePendingAt: 4 }));
    lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 9);
    await turns(12);
    assert.equal(lane.figmaPendingCommits.has('P1'), false);
    assert.equal(world.firstImportCleared, undefined);
  }
  // Replaced by the next poll's job (a failed or abandoned import): no tail.
  {
    const { lane, context, calls, world } = loadLane();
    context.scanInFlight.add('P1');
    const first = importJob(lane, world, 'P1', 1, { baselinePendingAt: 4, downloadsPending: true, downloadsComplete: false });
    await lane.submitFigmaCommit('P1', first);
    const next = importJob(lane, world, 'P1', 0, { readSequence: 6, baselinePendingAt: 4, canEstablishFigmaBaseline: true });
    void lane.submitFigmaCommit('P1', next);
    assert.equal(lane.figmaPendingCommits.get('P1'), next, 'the next poll replaces the held job');
    assert.equal(world.firstImportCleared, undefined, 'the replaced job never reaches a tail');
    context.scanInFlight.delete('P1');
    await require('./same-millisecond').twice(() => lane.retryPendingFigmaCommits('P1'));
    await turns(12);
    assert.ok(calls.some(call => call[0] === 'write:baseline'), "the next poll's complete tail finalizes them");
    assert.equal(world.firstImportCleared, undefined, 'through the baseline completion, which clears the record');
  }
});

test('structural round (Astra r4 H2): a job drops a superseded file\'s downloads for the rest of the job, by its own read number', async () => {
  const { lane, calls, world } = loadLane();
  world.chunkSize = 10;
  const entry = (primaryKey, extra = {}) => ({ primaryKey, fileKey: primaryKey, readDecision: 'read', lockStatus: 'locked', lockedPageId: '1:1', ...extra });
  const job = {
    ...importJob(lane, world, 'P1', 0, { readSequence: 5, downloadsPending: true, downloadsComplete: false, canEstablishFigmaBaseline: true }),
    readKeys: [['A', 'scope:current-page'], ['B', 'scope:current-page']],
    readKeySequences: { 'B\0scope:current-page': 3 },
    importFileKeysByPrimary: { A: ['A-FALLBACK'] },
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [
      entry('A'),
      entry('B', { readDecision: 'refused-cooldown', fileFetchStatus: 'failed', assetFetchStatus: 'not-attempted' }),
    ] },
  };
  assert.equal((await lane.submitFigmaCommit('P1', job)).committed, 'partial', 'the head lands; downloads still running');
  // A package scan reads both files and writes them with a newer number.
  // The next commit takes out A's read; B's notice keeps the job current.
  lane.noteFigmaReadWritten('P1', job.readKeys, 9);
  job.importItems.push({ id: 'a0', figmaFileKey: 'A' });
  await lane.attemptFigmaCommit('P1');
  assert.deepEqual(plain(job.scanResult.scopeEntries.map(item => item.primaryKey)), ['B'], "A's read is out, B's notice stays");
  assert.equal(lane.figmaPendingCommits.get('P1'), job, 'the job stays current');
  // A's later CDN responses (its fallback key too) are rejected at enqueue,
  // by the job's own read number, although A's entry is gone ...
  const late = [{ id: 'a1', figmaFileKey: 'A' }, { id: 'a2', figmaFileKey: 'A-FALLBACK' }, { id: 'c1', figmaFileKey: 'C' }];
  assert.deepEqual(plain(lane.dropStaleFigmaImportItems('P1', job, late).map(item => item.id)), ['c1']);
  // ... and at each commit, for any that reached the queue.
  job.importItems.push(...late);
  job.downloadsPending = false;
  job.downloadsComplete = true;
  assert.equal((await lane.attemptFigmaCommit('P1')).committed, true);
  assert.deepEqual(plain(chunkWrites(calls).map(call => call[2]).flat()), ['c1'], 'no row of the superseded file is written');
  assert.equal(job.canEstablishFigmaBaseline, false, 'no baseline from a job that lost a file');
  // The job's OWN number decides, not the stored row's: B's row (read 3) is
  // older than a write of 4, but this job read after it (5).
  const second = loadLane();
  const own = { readSequence: 5, readKeys: [['B', 'scope:current-page']], readKeySequences: { 'B\0scope:current-page': 3 } };
  second.lane.noteFigmaReadWritten('P1', own.readKeys, 4);
  assert.deepEqual(plain(second.lane.dropStaleFigmaImportItems('P1', own, [{ id: 'b1', figmaFileKey: 'B' }]).map(item => item.id)), ['b1']);
  // The poll's downloader drops them before they are queued, and the job
  // keeps the file keys it read for each tracked file.
  assert.match(MAIN, /onBatch: \(items\) => \{\s*if \(!isJobCurrent\(\)\) return false;[\s\S]{0,400}?job\.importItems\.push\(\.\.\.dropStaleFigmaImportItems\(projectId, job, items\)\);/);
  assert.match(extractTopLevelFunction('readFigmaScanOutcome'), /readKeys: getFigmaReadOrderKeys\(scanTrackedFiles\),\s*importFileKeysByPrimary,/);
  assert.match(extractTopLevelFunction('applyFigmaReadOrder'),
    /if \(Array\.isArray\(outcome\.importItems\)\) outcome\.importItems = dropStaleFigmaImportItems\(projectId, outcome, outcome\.importItems\);/);
});

test('a superseded scan row cannot replay a failure, but a new observation and live errors still land', () => {
  const { lane } = loadLane();
  const scope = 'scope:current-page';
  lane.noteFigmaReadWritten('P1', [['K', scope]], 8);
  function apply(readDecision, pollSequence, rowSequence, projectId = 'P1', scopeKey = scope, fields = {}) {
    const outcome = {
      kind: 'scan', readSequence: pollSequence, readKeys: [['K', scopeKey], ['J', scopeKey]],
      readKeySequences: { [`K\0${scopeKey}`]: rowSequence },
      scanResult: { scopeEntries: [
        { primaryKey: 'K', readDecision, assetFetchStatus: 'failed', lockedPageId: '1:2', ...fields },
        { primaryKey: 'J', readDecision: 'read', assetFetchStatus: 'failed' },
      ] },
    };
    assert.equal(lane.applyFigmaReadOrder(projectId, outcome), 'apply');
    const entries = plain(outcome.scanResult.scopeEntries);
    assert.deepEqual(entries.pop(), { primaryKey: 'J', readDecision: 'read', assetFetchStatus: 'failed' });
    return entries;
  }
  for (const decision of ['background-version-only', 'version-check-refused']) {
    // The stored result (7) predates Package (8), even when the poll (9) does not.
    assert.deepEqual(apply(decision, 9, 7), []);
    assert.equal(apply(decision, 9, 8)[0].assetFetchStatus, 'failed');
    assert.equal(apply(decision, 9, 7, 'P2').length, 1);
    assert.equal(apply(decision, 9, 7, 'P1', 'scope:entire-file').length, 1);
  }
  for (const decision of ['low-seat', 'scan-now-only', 'version-not-checked']) {
    assert.deepEqual(apply(decision, 7, 6), []);
    assert.deepEqual(apply(decision, 7, 8), [], 'a late poll cannot borrow the newer row number');
    const [current] = apply(decision, 9, 6);
    assert.equal(current.readDecision, decision);
    assert.equal(current.assetFetchStatus, 'failed');
    assert.equal(current.lockedPageId, undefined);
  }
  for (const decision of ['low-seat', 'scan-now-only']) {
    const repeated = { repeatsStoredFailure: true, assetFetchFailureReason: 'rate-limited' };
    assert.deepEqual(apply(decision, 9, 6, 'P1', scope, repeated), []);
    assert.equal(apply(decision, 9, 8, 'P1', scope, repeated).length, 1, 'the latest failure still applies');
    assert.equal(apply(decision, 9, 6, 'P1', scope, { ...repeated, repeatsStoredFailure: false }).length, 1,
      'a fresh change still applies even if the saved failure was a rate limit');
  }
  const notice = { assetFetchStatus: 'not-attempted', readDeferredReason: 'low-seat' };
  assert.equal(apply('low-seat', 7, 6, 'P1', scope, notice)[0].readDeferredReason, 'low-seat');
  assert.deepEqual(apply('low-seat', 7, 6, 'P1', scope, { ...notice, fileFetchStatus: 'failed' }), []);
  lane.figmaPackageAssetChecks.set('P1', new Map());
  assert.deepEqual(apply('low-seat', 7, 6, 'P1', scope, notice), []);
  assert.deepEqual(apply('version-not-checked', 7, 6, 'P1', scope, notice), []);
  assert.equal(apply('low-seat', 9, 6, 'P1', scope, notice)[0].readDeferredReason, 'low-seat');
});

test('a check compared again with a verified Package read still obeys read order', () => {
  const { lane } = loadLane();
  const scope = 'scope:current-page';
  const verified = { lockStatus: 'locked', lockedPageId: '1:2', fileFetchStatus: 'success', assetFetchStatus: 'success' };
  let read = { changeToken: 'v2' };
  lane.noteFigmaReadWritten('P1', [['K', scope]], 8);
  function apply(pollSequence, live) {
    const outcome = {
      kind: 'scan', readSequence: pollSequence, readKeys: [['K', scope]], readKeySequences: { [`K\0${scope}`]: 6 },
      recompareEntry: entry => read?.changeToken === live
        ? { ...entry, ...verified, readDeferredReason: null, readDecision: 'unchanged' }
        : entry,
      scanResult: { scopeEntries: [{ primaryKey: 'K', readDecision: 'low-seat', readDeferredReason: 'low-seat' }] },
    };
    assert.equal(lane.applyFigmaReadOrder('P1', outcome), 'apply');
    return plain(outcome.scanResult.scopeEntries);
  }
  assert.deepEqual(apply(7, 'v2'), [], 'it started before Package and saw nothing new');
  assert.equal(apply(9, 'v2')[0].readDecision, 'unchanged');
  assert.equal(apply(9, 'v2')[0].lockedPageId, '1:2');
  assert.equal(apply(9, 'v3')[0].readDeferredReason, 'low-seat', 'a real change still lands');
  // The next read or click takes over.
  lane.noteFigmaReadWritten('P1', [['K', scope]], 10);
  read = null;
  assert.equal(apply(11, 'v2')[0].readDeferredReason, 'low-seat');
});

test('structural round (Astra r4 Medium): a delayed no-version poll leaves the newer write\'s result standing', async () => {
  const { lane, world } = loadLane();
  lane.noteFigmaReadWritten('P1', [['K', 'scope:current-page']], 8);
  const stored = {
    primaryKey: 'K', fileKey: 'K', readDecision: 'no-version-backoff', lockStatus: 'locked', lockedPageId: '1:1',
    lockedPageName: 'Page One', statusReason: null, fileFetchStatus: 'success', fileFetchFailureReason: null, warning: null,
  };
  const poll = readSequence => ({
    ...importJob(lane, world, 'P1', 0, { assetsFound: 0, readSequence }),
    readKeySequences: { 'K\0scope:current-page': 7 },
    scanResult: { files: [], errors: [], warnings: [], scopeEntries: [{ ...stored }] },
  });
  // Observed (7) before the newer failed read was written (8).
  assert.equal((await lane.submitFigmaCommit('P1', poll(7))).committed, true, 'the delayed poll still lands');
  assert.deepEqual(plain(world.mergedEntries.at(-1)), [], 'its stored success is not merged over the newer failed read');
  // Observed after it (10), repeating an older row (7): the lock strip, as before.
  assert.equal((await lane.submitFigmaCommit('P1', poll(10))).committed, true);
  const merged = plain(world.mergedEntries.at(-1));
  assert.equal(merged.length, 1);
  for (const field of ['lockStatus', 'lockedPageId', 'lockedPageName', 'statusReason']) assert.equal(field in merged[0], false, field);
  assert.equal(merged[0].fileFetchStatus, 'success');
  assert.match(extractConstant('FIGMA_STORED_ROW_READ_DECISIONS'), /new Set\(\['unchanged', 'no-version-backoff'\]\)/);
});

// ---------- PR-4 follow-up round (pr4/FIX-ROUND-6.md, Astra r5) ----------

test('fix 6 (Astra r5 High 3): only a tail that read its files ends an earlier import\'s provisional record', async () => {
  const tail = async (extra) => {
    const { lane, world } = loadLane();
    await lane.submitFigmaCommit('P1', importJob(lane, world, 'P1', 0, { assetsFound: 0, baselinePendingAt: 4, canEstablishFigmaBaseline: false, ...extra }));
    await turns(12);
    return plain(world.firstImportCleared || []);
  };
  assert.deepEqual(await tail({}), ['P1'], 'a read that completed incomplete: v2.4.x behaviour');
  assert.deepEqual(await tail({ isRateLimited: true }), [], 'a 429 read nothing');
  const unread = decision => ({ scanResult: { files: [], errors: [], warnings: [], scopeEntries: [{ primaryKey: 'K', readDecision: decision }] } });
  for (const decision of ['retry-paced', 'paced', 'refused-cooldown', 'unchanged', 'no-version-backoff', 'low-seat']) {
    assert.deepEqual(await tail(unread(decision)), [], `${decision}: answered from stored state`);
  }
  assert.deepEqual(await tail(unread('reused')), ['P1'], 'a reused read is a read');
  const { lane } = loadLane();
  assert.equal(lane.figmaOutcomeReadEveryFile({ scanResult: { files: [], scopeEntries: [{ primaryKey: 'K', readDecision: 'read' }, { primaryKey: 'J', readDecision: 'paced' }] } }), false,
    'one tracked file not read');
  assert.equal(lane.figmaOutcomeReadEveryFile({ scanResult: { files: [], scopeEntries: [{ fileKey: 'K' }] } }), true, 'an entry without a decision was read');
  assert.equal(lane.figmaOutcomeReadEveryFile({ authFailed: true, scanResult: { files: [], scopeEntries: [{ readDecision: 'read' }] } }), false);
  assert.equal(lane.figmaOutcomeReadEveryFile({ scanResult: { files: [{ key: 'T' }], scopeEntries: [] } }), true, 'a team scan that listed files');
  assert.equal(lane.figmaOutcomeReadEveryFile({ scanResult: { files: [], scopeEntries: [] } }), false, 'nothing read');
  // Route A: a tail of a project with an unfinished file finishes it too,
  // once the baseline exists, under the same read rule.
  assert.deepEqual(await tail({ baselinePendingAt: null, hadUnfinishedFigmaImport: true }), ['P1'], 'a read of a relinked file');
  assert.deepEqual(await tail({ baselinePendingAt: null, hadUnfinishedFigmaImport: true, isRateLimited: true }), [], 'a 429 still is not a read');
  assert.deepEqual(await tail({ baselinePendingAt: null, hadUnfinishedFigmaImport: true, ...unread('paced') }), [], 'nor a stored answer');
  assert.deepEqual(await tail({ baselinePendingAt: null }), [], 'no first import and nothing unfinished: no project read');
  assert.match(extractTopLevelFunction('commitFigmaImportJob'),
    /\(Number\.isSafeInteger\(outcome\.baselinePendingAt\) \|\| outcome\.baselineBeginDeferred === true \|\|\s*outcome\.hadUnfinishedFigmaImport === true\) &&\s*figmaOutcomeReadEveryFile\(outcome\)\) \{[\s\S]*?clearFigmaFirstImportRecord\(projectId, isCurrent, getFigmaCompletelyReadFileKeys\(scanResult\.scopeEntries\)\);/,
    'PR #385 P4: the same read rule; the tail retires only the files it read completely');
});

test('fix 6 (Astra r5 High 1, High 4): the write fence and the package path\'s record, in the source', () => {
  const ingest = extractTopLevelFunction('downloadFigmaAssetsForIngest');
  assert.match(ingest, /isCurrent: typeof isItemStale === 'function'\s*\? \(\) => isCurrentForItem\(\) && !isItemStale\(item\)\s*: isCurrentForItem,/);
  // The poll fences by its job's own read number, fallback keys included.
  assert.match(MAIN, /isItemStale: item => noteFigmaImportStaleFileKeys\(projectId, job\)\.has\(item\.figmaFileKey\),/);
  // The check is the last thing before the synchronous commit to the final path.
  const result = extractTopLevelFunction('downloadFigmaAssetResult');
  assert.match(result, /if \(!isCurrent\(\)\) return \{ failure: 'failed' \};\s*\/\/ Always through a temporary file and a rename[\s\S]*?\n\s*commitStagedOwnerOnlyCacheFileSync\(staged, localPath, projectDir/);
  assert.match(extractTopLevelFunction('ingestFigmaAssetsIntoProject'),
    /insertDownloadedFigmaAssetChunk\(projectId, remaining, contextLabel, isCurrent, \{ firstImportRecord: true \}\)/);
  assert.match(extractTopLevelFunction('issuePackageReviewSnapshot'),
    /return \{ error: figmaPackageTransferBlocks\.get\(projectId\) \|\| FIGMA_STILL_READING_ERROR \};/);
});

test('#385 correction 2: a download checks that it is current, then claims, in one synchronous step before any disk touch', () => {
  const result = extractTopLevelFunction('downloadFigmaAssetResult');
  const check = result.indexOf("if (!isCurrent()) return { failure: 'failed' };");
  const claim = result.indexOf('claimFigmaUnlinkCleanupPath(projectId,');
  assert.ok(check >= 0 && claim > check, 'the stop check comes before the claim');
  assert.doesNotMatch(result.slice(check, claim), /\bawait\b|\bfs\./, 'nothing awaited or touched between them');
  assert.ok(result.search(/\bfs\./) > claim, 'the claim comes before any disk touch');
});

test('#385 correction 2: each cleanup step has one clock, started before its store read, for the budget and the logged time', () => {
  const job = extractTopLevelFunction('runFigmaUnlinkCleanupJob');
  assert.doesNotMatch(job, /rowsStartedAt/, 'no second clock after the read');
  assert.equal((job.match(/indexFigmaUnlinkCleanupRows\([\s\S]*?, startedAt, FIGMA_STAGE_CHUNK_MAX_ROWS\)/g) || []).length, 2,
    'both index calls budget from the step start');
  assert.match(job, /if \(items > 0 && Date\.now\(\) - startedAt >= FIGMA_COMMIT_CHUNK_BUDGET_MS\) break;/, 'the unlink loop too');
  assert.equal((job.match(/rowsMs: ms, ms, readMs,/g) || []).length, 2, 'both logged steps report the whole step');
});

// Follow-up round, unlink (Bryant, route A): an unlinked file's unfinished
// first-import rows are kept, left out of review and output with a notice,
// and only a finish of that same file (relinked) ends them.
test('fix 6 (route A): unfinished rows of an unlinked file are left out with a notice; only the same file, relinked, finishes them', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('hasEstablishedFigmaAssetBaseline'),
    extractTopLevelFunction('hasProvisionalFigmaImportRows'),
    ...ROUTE_A_HELPERS.map(extractTopLevelFunction),
    ROUTE_A_MATCH_STUB,
    extractConstant('FIGMA_UNFINISHED_UNLINKED_NOTICE_ONE'),
    extractConstant('FIGMA_UNFINISHED_UNLINKED_NOTICE_MANY'),
    `globalThis.api = { hasProvisionalFigmaImportRows, isFigmaUnlinkedUnfinishedImportRow, getFigmaUnlinkedUnfinishedImportNotice,
      removeLinkedFigmaUnfinishedImportKeys, ONE: FIGMA_UNFINISHED_UNLINKED_NOTICE_ONE, MANY: FIGMA_UNFINISHED_UNLINKED_NOTICE_MANY };`,
  ].join('\n'), context);
  const api = context.api;
  const row = (key, extra = {}) => ({ source: 'figma-auto', assetOrigin: 'existing', figmaFileKey: key, ...extra });
  const project = (tracked, extra = {}) => ({
    figmaTrackedFiles: tracked.map(key => ({ key })), figmaSession: { teamIds: [] },
    figmaFirstImportPendingAt: 5, figmaAssetBaselinePendingAt: 4,
    figmaUnfinishedImportFileKeys: ['A'],
    files: [row('A'), row('A'), row('B', { assetOrigin: 'added' }), { source: 'manual', path: '/x.png' }],
    pendingFiles: [],
    ...extra,
  });
  // Unlinked: kept, left out, said; the rest of the project is not held.
  const unlinked = project([]);
  assert.equal(api.isFigmaUnlinkedUnfinishedImportRow(unlinked, unlinked.files[0]), true);
  assert.equal(api.isFigmaUnlinkedUnfinishedImportRow(unlinked, unlinked.files[2]), false, 'another file\'s row');
  assert.equal(api.isFigmaUnlinkedUnfinishedImportRow(unlinked, unlinked.files[3]), false, 'a local file');
  assert.equal(api.hasProvisionalFigmaImportRows(unlinked), false, 'never a wholly blocked project');
  assert.equal(api.getFigmaUnlinkedUnfinishedImportNotice(unlinked), api.MANY.replace('{count}', '2'));
  assert.equal(api.getFigmaUnlinkedUnfinishedImportNotice({ ...unlinked, files: [row('A')] }), api.ONE);
  assert.equal(api.getFigmaUnlinkedUnfinishedImportNotice({ ...unlinked, figmaUnfinishedImportFileKeys: [] }), null);
  assert.equal(api.MANY, '{count} Figma assets didn’t finish importing and won’t be packaged. They’re still in your project. Reconnect the same Figma file to finish.', 'the approved copy');
  assert.equal(api.ONE, '1 Figma asset didn’t finish importing and won’t be packaged. It’s still in your project. Reconnect the same Figma file to finish.');
  // A different file linked: still left out, still said, and a finish of
  // the linked files keeps A unfinished.
  const other = project(['B']);
  assert.equal(api.isFigmaUnlinkedUnfinishedImportRow(other, other.files[0]), true);
  assert.equal(api.hasProvisionalFigmaImportRows({ ...other, figmaAssetBaselineEstablishedAt: 9 }), false);
  // PR #385 (P4): a finish names the files its read resolved and read
  // completely; only those (and linked) retire.
  const both = project(['B'], { figmaUnfinishedImportFileKeys: ['A', 'B'] });
  assert.equal(api.removeLinkedFigmaUnfinishedImportKeys(both, new Set(['A', 'B'])), true);
  assert.deepEqual(plain(both.figmaUnfinishedImportFileKeys), ['A'], 'only the linked file finished');
  assert.equal(api.removeLinkedFigmaUnfinishedImportKeys(other, new Set(['B'])), false, 'B was never unfinished; A stays');
  assert.deepEqual(plain(other.figmaUnfinishedImportFileKeys), ['A']);
  // The same file relinked: not left out any more, and held (still reading)
  // until its read finishes, even after another file set the baseline.
  const relinked = project(['A'], { figmaAssetBaselineEstablishedAt: 9 });
  assert.equal(api.isFigmaUnlinkedUnfinishedImportRow(relinked, relinked.files[0]), false);
  assert.equal(api.hasProvisionalFigmaImportRows(relinked), true);
  assert.equal(api.removeLinkedFigmaUnfinishedImportKeys(relinked), false, 'without a read of it, nothing finishes');
  assert.equal(api.removeLinkedFigmaUnfinishedImportKeys(relinked, new Set(['A'])), true);
  assert.equal('figmaUnfinishedImportFileKeys' in relinked, false, 'its finish ends it');
  assert.equal(api.hasProvisionalFigmaImportRows(relinked), false);
  // A team link counts as linked.
  const team = project([], { figmaSession: { teamIds: ['T'] } });
  assert.equal(api.isFigmaUnlinkedUnfinishedImportRow(team, team.files[0]), false);
  // Where it is wired, in the source.
  assert.match(extractTopLevelFunction('shouldIncludeFigmaAssetForPackaging'),
    /if \(!file \|\| file\.source !== 'figma-auto'\) return true;[\s\S]{0,200}?if \(isFigmaUnlinkedUnfinishedImportRow\(project, file\)\) return false;/);
  assert.match(extractTopLevelFunction('issuePackageReviewSnapshot'), /\.\.\.\(unfinishedNotice \? \{ message: unfinishedNotice \} : \{\}\),/);
  assert.match(extractTopLevelFunction('createUnavailablePackageReview'), /getFigmaUnlinkedUnfinishedImportNotice\(manifest\.project\)\]\.filter\(Boolean\)\.join\(' '\)/);
  assert.match(MAIN, /const unfinishedNotice = getFigmaUnlinkedUnfinishedImportNotice\(manifest\.project\);\s*if \(unfinishedNotice\) errors\.push\(unfinishedNotice\);/);
  assert.match(extractTopLevelFunction('completeFigmaAssetBaselineScan'), /delete project\.figmaFirstImportPendingAt;[\s\S]*?removeLinkedFigmaUnfinishedImportKeys\(project, readFileKeys\);/);
  assert.match(extractTopLevelFunction('clearFigmaFirstImportRecord'), /removeLinkedFigmaUnfinishedImportKeys\(current, readFileKeys\)/);
  assert.match(extractTopLevelFunction('commitFigmaImportJob'), /outcome\.hadUnfinishedFigmaImport === true\) &&\s*figmaOutcomeReadEveryFile\(outcome\)\) \{/);
  const chunk = extractTopLevelFunction('insertDownloadedFigmaAssetChunk');
  const rowLoop = chunk.slice(chunk.indexOf('for (const item of items)'), chunk.indexOf('rowsMs = Date.now() - rowsStartedAt;'));
  assert.doesNotMatch(rowLoop, /figmaUnfinishedImportFileKeys|getFigmaUnfinishedImportFileKeys/, 'no work in the timed row loop');
  assert.match(chunk, /proj\.figmaUnfinishedImportFileKeys = \[\.\.\.unfinished\];/);
});
