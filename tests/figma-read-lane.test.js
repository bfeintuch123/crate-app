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
    'const figmaWrittenReadSequences = new Map();',
    'let packageReviewAuthorizationSequence = 0;',
    'const verifiedPsdProofHandoffs = new Map();',
    ...LANE_FUNCTIONS.map(extractTopLevelFunction),
    extractIpcHandler('projects:package-review-closed'),
    `globalThis.lane = { ${LANE_FUNCTIONS.join(', ')}, figmaReadRegistry, figmaReadOwners, figmaPendingCommits,
      figmaCommitInProgress, figmaCommitRetryTimers, packageReviewPreparing };`,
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
  assert.match(prePackage, /finally \{\s*closeFigmaReadOwner\(prePackageReadOwner\);/);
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
    lane.retryPendingFigmaCommits('P1');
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
  // A background result (read number 1) is held while a package scan runs.
  const stale = { ...pendingOutcome(lane, world, 'P1'), readSequence: 1, readKeys: [['K', 'scope:current-page']] };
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

  // A result read after that pass still lands.
  const fresh = { ...pendingOutcome(lane, world, 'P1'), readSequence: 3, readKeys: [['K', 'scope:current-page']] };
  await lane.submitFigmaCommit('P1', fresh);
  await settleTurns();
  assert.equal(calls.filter(call => call[0].startsWith('write:')).length, 1);
  // The same check runs inside the slot, in the commit's own turn.
  assert.match(extractTopLevelFunction('commitFigmaScanResult'),
    /isFigmaCommitFenceCurrent\(outcome\) \|\| isFigmaReadSuperseded\(projectId, outcome\.readKeys, outcome\.readSequence\)/);
  assert.match(extractTopLevelFunction('commitFigmaScanResult'), /noteFigmaReadWritten\(projectId, outcome\.readKeys, outcome\.readSequence\)/);
  const prePackage = MAIN.slice(MAIN.indexOf("registerTrustedIpcHandler('projects:pre-package-scan'"));
  assert.match(prePackage, /const prePackageReadSequence = nextFigmaReadSequence\(\);/);
  assert.match(prePackage, /mergeFigmaScopeEntriesIntoSession\(projectId, figmaScanResult\.scopeEntries \|\| \[\]\);\s*\/\/[^\n]*\n\s*noteFigmaReadWritten\(projectId, getFigmaReadOrderKeys\(scanTrackedFiles\), prePackageReadSequence\);/);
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
