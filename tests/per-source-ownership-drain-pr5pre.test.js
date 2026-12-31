'use strict';

// Synthetic project and IO boundaries around production functions. Neither
// Electron nor native apps run here. Packaging stops at the destination check.
const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { runBoundedAddFilesScan } = require('../parsers/add-files-operation');
const bridge = require('../parsers/native-watcher-bridge');
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const noop = () => {};
const yes = () => true;
const tick = () => new Promise(resolve => setImmediate(resolve));

function load(names, bindings = {}) {
  const context = vm.createContext({
    path, Buffer, console: { log: noop, warn: noop, error: noop }, setTimeout, clearTimeout, ...bindings,
  });
  include(context, names);
  return context;
}

function include(context, names) {
  for (const name of names.split(' ')) {
    const start = main.search(new RegExp('^(async )?function ' + name + '\\(', 'm'));
    const end = main.indexOf('\n}\n', start);
    assert.ok(start >= 0 && end > start, name);
    vm.runInContext(main.slice(start, end + 2), context, { filename: name + '.js' });
  }
}

function drain(bindings = {}) {
  const c = load('createWatcherCoordinator getWatcherCoordinator pauseWatcherCoordinatorForPackage resumeWatcherCoordinatorAfterPackage ' +
    'trackPackageInputMutation runBoundedPackageInputScan hasActivePackageInputMutation hasInFlightPackageInputScan ' +
    'waitForPackageInputScans trackRunningSaveScan flushSaveScansForPackage', {
    watcherCoordinators: new Map(), MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT: 8,
    BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS: 500, PACKAGE_SCAN_WAIT_TIMEOUT_MS: 500,
    clearDeferredWatcherOperations: noop, replayHeldSaveEvents: noop, waitForLsofIdle: noop,
    scanOnSaveTimers: new Map(), scanOnSavePresentationTimers: new Map(), scanOnSaveIllustratorTimers: new Map(),
    psInProgressEntries: new Map(), workingFileChoiceOperations: new Set(), activeAddFilesOperations: new Map(),
    pendingNativeAddFilesPickers: new Map(), workingSourceScanOperations: new Set(), workingSourceScanLeases: new Map(),
    runningSaveScans: new Map(), presentationExtractions: new Map(), scanInFlight: new Set(),
    figmaCommitInProgress: new Set(), hasInFlightAssetBaselineScan: () => false,
    ...bindings,
  });
  return c;
}

function sourceFixture() {
  const row = { path: '/synthetic/Poster.ai' };
  const project = { id: 'p', status: 'watching', files: [row], workingSourceVerification: {} };
  const held = Promise.withResolvers();
  let reads = 0, attempts = 0;
  const c = drain({
    project, row, held, runBoundedAddFilesScan, ADD_FILES_SCAN_TIMEOUT_MS: 3000, MANUAL_ADD_SCAN_CONCURRENCY: 4,
    SCAN_ON_OPEN_EXTENSIONS: new Set(['.ai']), REGEX_SOURCE_EXTENSIONS: new Set(),
    assetBaselineScans: new Map(), getProjects: () => [project], getProjectByIdFast: () => project,
    mutateProject: (_id, write) => write(project), getAssetBaselineSourceRecoveryRouteKey: () => 'key',
    isWorkingSourceReceiptWriteBlocked: () => false, getWorkingSourceSelection: () => ({ state: 'selected', revision: 2 }),
    getWorkingSourceVerification: () => project.workingSourceVerification.key, createWorkingSourceAttemptId: () => String(++attempts),
    hasWorkingSourceSelectionState: yes, getWorkingSourceMembership: () => ({ facts: new Map() }),
    getTrackedFileDedupKey: file => file.path, normalizeTrackedFilePath: name => name,
    isBoundWatchingActivationCurrent: yes, isAcceptedProjectFilePath: yes, isScanOnSaveEmbeddedPsdFile: () => false,
    captureProjectOperation: () => ({ current: yes, close: noop }), getWorkingSourceDiskIdentity: () => ({ size: 42 }),
    isWorkingSourceDiskIdentityCurrent: yes, assertDependableAssetBaselineSource: noop, extractLinkedAssets: () => [],
    getAddFilesCurrentSourceDigest: async () => { if (++reads === 1) await held.promise; return 'a'.repeat(64); },
    invalidatePackageReviewForProject: noop, sendToRenderer: noop, retainReferencedPsdOutputs: noop,
    finishBaselinePsdOutputs: noop, retireInterruptedWorkingSourceScan: noop,
  });
  include(c, 'getDormantWorkingSourceReviewFacts beginWorkingSourceScan collectWorkingSourceScanEvidence publishWorkingSourceScan ' +
    'failWorkingSourceScan beginProjectAssetBaselineScan ensureProjectAssetBaselineScanState reserveProjectAssetBaselineScanQueue settleAssetBaselineReservation ' +
    'cancelProjectAssetBaselineScanQueue releaseProjectAssetBaselineScan completeProjectAssetBaselineScan runBoundedScanOnOpenQueue ' +
    'runScanOnOpen verifyRestoredWorkingSource');
  c.add = () => c.runBoundedScanOnOpenQueue('p', [row.path], null, { current: yes },
    { addFilesScan: true, verifySelectedSource: true, establishBaseline: false });
  return c;
}

function heldPsdFixture(selected) {
  const c = sourceFixture();
  c.row.path = '/synthetic/Mockup.psd';
  c.SCAN_ON_OPEN_EXTENSIONS.add('.psd');
  Object.assign(c, {
    hasWorkingSourceSelectionState: () => selected, isUnretainedExcludedScanSource: () => false,
    psdParseDebounce: new Map(), getPsdExternalLinkProof: noop, invalidatePsdExternalLinkProof: noop,
    getAddFilesCurrentSourceDigest: async () => 'a'.repeat(64),
    acquireAddFilesPsdTransferSlot: async () => noop,
    createAddFilesPsdTransaction: () => ({ finish: noop, check: noop }),
    assertDependableAssetBaselineSource: async () => ({ sourceIdentity: { size: 42 }, sourceDigest: 'a'.repeat(64) }),
    extractions: [], extractPsdAssets: async (_file, _id, _current, options) => {
      c.extractions.push(options);
      await c.held.promise;
      return [];
    },
  });
  return c;
}

function liveFixture() {
  const held = Promise.withResolvers();
  const scope = { status: 'ready', admittedDocumentPaths: new Set(), baselineDocumentPaths: new Set() };
  const c = drain({
    held, scope, psInProgress: new Set(), illustratorContinuationSnapshots: new Map(),
    watchingActivationTokens: new Map([['p', 4]]), getActiveWatchingActivationToken: () => 4,
    getIllustratorActivationScope: () => scope, getFreshActiveWatchingProject: yes, getProjectByIdFast: yes,
    reviseIllustratorActivationScope: (_id, next, update) => { update(next); return next; },
    normalizeTrackedFilePath: name => name, isActiveWatchingProject: yes, logLiveAppDiagnostic: noop,
    captureAccountCurrent: () => yes, queryIllustratorActiveState: () => held.promise,
    clearIllustratorContinuationSnapshot: noop,
  });
  include(c, 'admitIllustratorSourcesForProject createPsInProgressEntry clearPsInProgressEntry pollPsForProjectCore pollPsForProject');
  return c;
}

const file = '/synthetic/Poster.ai';
const open = 'p42\ntREG\nn' + file;
const running = '42 DesignApp';
function inventoryFixture() {
  const previous = new Map([[file, new Set([42])]]);
  const calls = [], scans = [];
  const c = load('getRunningDesignAppPids pollLsofForProjectCore finishLsofPoll waitForLsofIdle', {
    previous, calls, scans, ps: [null, running], files: [null, open],
    lsofInProgress: new Set(), lsofIdleWaiters: new Map(), designAppRunningCache: new Map([['p', true]]),
    designFilePids: new Map([['p', previous]]), scannedDesignFiles: new Map([['p', new Set([file])]]),
    isActiveWatchingProject: yes, getWatcherCoordinator: () => ({ isCurrent: yes }),
    os: { homedir: () => '/synthetic' }, store: {}, SCAN_ON_OPEN_EXTENSIONS: new Set(['.ai']),
    getFreshActiveWatchingProject: () => ({}), getDesignAppProcessIdentity: () => null,
    isIllustratorScopedFileAllowed: yes, buildAutoCaptureFileEntry: noop, isAllowedLsofPathForApp: () => false,
    DESIGN_APP_PROCESS_KEYWORDS: ['DesignApp'], canUseHardenedProcessFallback: () => false,
    canUseNativeProcessWatcher: () => false, getNativeOpenFileExtensions: () => ['.ai'],
    runScanOnOpen: async (_id, name) => { scans.push(name); await c.hold; },
    exec: (command, _options, done) => {
      calls.push(command);
      done(...(command.startsWith('/bin/ps ') ? c.ps : c.files));
    },
  });
  c.poll = () => new Promise(resolve => c.pollLsofForProjectCore('p', 4, resolve, 1));
  return c;
}

function presentationFixture() {
  const deck = { name: 'Deck.pptx', path: '/synthetic/Deck.pptx' };
  const project = { id: 'p', files: [deck] };
  const c = drain({
    project, deck, structuredClone, opens: 0, closes: 0,
    getProjectByIdFast: () => project, getProjects: () => [project],
    getTrackedFileDedupKey: row => row.path, normalizeTrackedFilePath: name => name,
    captureProjectOperation: () => ({ current: yes, close: noop }), isBoundWatchingActivationCurrent: yes,
    isWorkingSourceFile: yes, isAcceptedProjectFilePath: yes, isExclusionRuleActive: () => false,
    isUnretainedExcludedScanSource: () => false, isPresentationMediaRowOf: yes, hasIndividualAssetChoice: yes,
    hasWorkingSourceSelectionState: yes, getWorkingSourceMembership: () => ({ facts: new Map(), choiceReviewNames: [] }),
    ensurePresentationAssetsDir: () => '/synthetic', createWorkingMediaAttribution: () => ({ next: () => false }),
    applyPresentationMediaOwnership: () => false, EMBEDDED_MEDIA_EXTENSIONS: new Set(),
    PRESENTATION_ZIP_OPTIONS: {}, openPresentationArchive: async () => {
      c.opens++;
      await c.hold;
      return { close: () => { c.closes++; } };
    },
    getInProcessZipListing: () => [], removeOwnedDirectCacheFiles: noop, scheduleDeletedProjectCacheCleanup: noop,
    redactFigmaLogText: message => { throw new Error(message); },
  });
  include(c, 'presentationExtractionKey acquirePresentationExtraction cancelPresentationExtractions ' +
    'runScanOnSavePresentation captureChoiceChangedPresentations');
  return c;
}

function baselineFixture(selected = false) {
  const c = sourceFixture();
  include(c, 'getAssetBaselineObserverCohort refreshAssetBaselineQueuedKeys hasRequiredAssetBaselineWork');
  c.project.assetBaseline = { status: 'awaiting-first-scan' };
  Object.assign(c, {
    hasWorkingSourceSelectionState: () => selected, isUnretainedExcludedScanSource: () => false,
    getProjectAssetBaselineSourceKeys: () => new Set([c.row.path]), isProjectAssetBaselineSource: yes,
    finalizeProjectAssetBaselineScan: noop,
  });
  c.first = () => c.runBoundedScanOnOpenQueue('p', [c.row.path], null, { current: yes }, { addFilesScan: true });
  return c;
}

function packageFixture(scans = null) {
  const c = presentationFixture();
  if (scans) {
    c.workingSourceScanOperations = scans.workingSourceScanOperations;
    c.workingSourceScanLeases = scans.workingSourceScanLeases;
    c.psInProgressEntries = scans.psInProgressEntries;
  }
  Object.assign(c, {
    crypto: require('node:crypto'), packageInFlight: false, packageInFlightProjectId: null, handlers: {},
    registerTrustedIpcHandler: (name, handler) => { c.handlers[name] = handler; },
    beginPackageReviewPreparing: noop, endPackageReviewPreparing: noop,
    figmaFirstImportRuns: new Map(), figmaHydrationRuns: new Map(), figmaPackageTransferBlocks: new Map(),
    figmaInProgress: new Set(['p']), figmaManualScanInFlight: new Set(['p']), flushFigmaFirstImportEffects: noop,
    getFigmaFirstImportReviewRefusal: noop, getFigmaPrePackageReadProgress: () => null,
    retryPendingFigmaCommits: noop, capturePackageReviewAuthorization: yes, isPackageReviewAuthorizationCurrent: yes,
    incompletePackageScans: new Set(), consumeVerifiedPsdProofActionHandoff: noop,
    getPackageLimitResult: noop, consumePackageReviewSnapshot: () => ({ snapshot: {} }),
    refreshWorkingSourceLocators: async () => { c.manifestCalls++; }, manifestCalls: 0,
    projectHasUnresolvedLocalAssetBaseline: () => false, getPackageSelectionInputSignature: () => 'unchanged',
    getRelevantPackageReviewSettings: () => ({}), selectProjectFilesForPackaging: p => p.files,
    isDeferredFigmaAssetFile: () => false, getWorkingFileChoicePresentation: noop,
    getWorkingFileChoiceObligations: () => ({}), getWorkingSourceContinuationPresentation: () => ({ candidates: [] }),
    getPackageReviewManifestEntry: row => ({ name: row.name }), captureProofDependentLegacyPsdSources: () => [],
    bindEmbeddedPsdPackageReviewResources: noop, getPackageReviewEntryStatus: () => 'ready',
    isIllustratorPackageVerificationIncomplete: () => false, getUnsatisfiedWorkingPsdOutputEntries: () => new Set(),
    getMismatchedPsdOutputEntries: () => [], inferProjectFileRole: () => 'source', evaluateFontHandoff: noop,
    buildAuthoritativePackagePlan: () => ({}), getReviewedPackageFolderName: noop, getSkippedExistingPresentationMediaSuppression: noop,
    getUnchosenChangedPresentationOutputs: () => ({ names: [] }), packageReviewFingerprintsMatch: yes,
    areProofDependentLegacyPsdsConsistentForReview: yes, createPackageReviewResponse: (_id, manifest) => manifest,
    createPackageReviewErrorResult: (_id, error) => ({ error }),
  });
  include(c, 'createAssetReviewExclusionContext');
  include(c, 'buildCanonicalPackageReviewManifest');
  for (const name of ['projects:pre-package-scan', 'projects:prepare-package-review', 'projects:package']) {
    const start = main.indexOf("registerTrustedIpcHandler('" + name + "',");
    const end = main.indexOf('\n});\n', start);
    assert.ok(start > 0 && end > start);
    vm.runInContext(main.slice(start, end + 4), c, { filename: name });
  }
  return c;
}

test('G/I: Add Files owns the receipt through both ordinary and strict live observations', async () => {
  const c = sourceFixture();
  const job = c.add();
  try {
    await tick();
    const owner = c.workingSourceScanLeases.get('p:key');
    const pending = c.project.workingSourceVerification.key;
    assert.equal(c.hasInFlightPackageInputScan('p'), true);
    assert.equal(c.hasInFlightPackageInputScan('other'), false);
    for (const options of [{}, { verifySelectedSource: true, establishBaseline: false }]) {
      const observed = await c.runScanOnOpen('p', c.row.path, null, null, options);
      assert.equal(observed.skipped, 'manual-verification-active');
      assert.equal(c.project.workingSourceVerification.key, pending);
      assert.equal(c.workingSourceScanLeases.get('p:key'), owner);
      assert.equal(owner.state, 'active');
    }
  } finally { c.held.resolve(); }
  assert.equal((await job).outcomes[0].success, true);
  assert.equal(c.project.workingSourceVerification.key.status, 'scanned');
  assert.equal(c.workingSourceScanLeases.size, 0);
  assert.equal(c.workingSourceScanOperations.size, 0);
  assert.equal(c.hasInFlightPackageInputScan('p'), false);
});

test('G: first-baseline duplicates preserve reservations and dormant cohort evidence', async () => {
  for (const selected of [false, true]) {
    const c = baselineFixture(selected);
    const job = c.first();
    await tick();
    const state = c.assetBaselineScans.get('p');
    const owner = c.workingSourceScanLeases.get('p:key');
    try {
      const observer = await c.runScanOnOpen('p', c.row.path);
      assert.equal(observer.success, true);
      assert.equal(state.completedSourceKeys.has(c.row.path), !selected);
      assert.equal(state.requiredReservations.size, 1);
      assert.equal(c.workingSourceScanLeases.get('p:key'), owner);
      assert.equal(c.project.workingSourceVerification.key.attempt, owner.workingSourceScan.attempt);
    } finally { c.held.resolve(); }
    assert.equal((await job).outcomes[0].success, true);
    assert.equal(state.requiredReservations.size, 0);
    assert.equal(state.inFlightBySource.size, 0);
    assert.equal(state.completedSourceKeys.has(c.row.path), true);
  }
});

test('G/I: Restore and Retry keep their attempts and drain, including a digest-only Restore', async () => {
  for (const mode of ['restore', 'retry', 'digest']) {
    const c = sourceFixture();
    if (mode === 'digest') c.row.path = '/synthetic/Document.raw';
    c.project.workingSourceVerification.key = { attempt: mode, selectionRevision: 2 };
    const job = c.verifyRestoredWorkingSource('p', c.row, mode, { current: yes, adoptScope: yes }, null, mode === 'retry');
    try {
      await tick();
      const owner = c.workingSourceScanLeases.get('p:key');
      assert.equal(owner.manual, true);
      assert.equal(await c.waitForPackageInputScans('p', 0), false);
      if (mode !== 'digest') await c.runScanOnOpen('p', c.row.path);
      assert.equal(owner.state, 'active');
      assert.equal(c.project.workingSourceVerification.key.attempt, mode);
    } finally { c.held.resolve(); }
    await job;
    assert.equal(c.project.workingSourceVerification.key.status, mode === 'digest' ? 'no-extractor' : 'scanned');
    assert.equal(c.workingSourceScanOperations.size, 0);
    assert.equal(c.workingSourceScanLeases.size, 0);
  }
});

test('G/I: superseded cleanup cannot delete the newer lease or clear its project drain', async () => {
  const c = sourceFixture();
  const first = c.add();
  await tick();
  const old = c.workingSourceScanLeases.get('p:key');
  const next = Promise.withResolvers();
  c.getAddFilesCurrentSourceDigest = async () => { await next.promise; return 'b'.repeat(64); };
  const second = c.add();
  try {
    await tick();
    const replacement = c.workingSourceScanLeases.get('p:key');
    assert.notEqual(replacement, old);
    assert.equal(old.reason, 'newer-source-scan');
    assert.equal((await first).outcomes[0].success, false);
    c.held.resolve();
    await tick();
    assert.equal(c.workingSourceScanLeases.get('p:key'), replacement);
    assert.equal(c.hasInFlightPackageInputScan('p'), true);
  } finally { c.held.resolve(); next.resolve(); }
  assert.equal((await second).outcomes[0].success, true);
  assert.equal(c.workingSourceScanOperations.size, 0);
  assert.equal(c.workingSourceScanLeases.size, 0);
});

test('I: timed-out or cancelled Add Files work holds both drains through physical settlement', async () => {
  for (const reason of ['timeout', 'operation-cancelled']) {
    const c = sourceFixture();
    const job = c.add();
    try {
      await tick();
      c.workingSourceScanLeases.get('p:key').cancel(reason);
      const result = await job;
      assert.equal(result.outcomes[0].error, reason === 'timeout' ? 'add_files_scan_timeout' : 'stale_project_operation');
      assert.equal(await c.waitForPackageInputScans('p', 0), false);
      c.BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS = 0;
      assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), false);
      c.resumeWatcherCoordinatorAfterPackage('p');
    } finally { c.held.resolve(); }
    await tick();
    assert.equal(await c.waitForPackageInputScans('p', 0), true);
    assert.notEqual(c.project.workingSourceVerification.key.status, 'scanned');
    assert.equal(c.workingSourceScanLeases.size, 0);
    assert.equal(c.workingSourceScanOperations.size, 0);
  }
});

test('E: explicit admission inside a ticket starts a tracked refresh, and package pause prevents another', async () => {
  const c = liveFixture();
  const coordinator = c.getWatcherCoordinator('p');
  const ticket = coordinator.tryStart('p', 'admission');
  const revised = c.admitIllustratorSourcesForProject('p', ['/synthetic/Poster.ai']);
  assert.equal(revised, c.scope);
  assert.equal(revised.admittedDocumentPaths.has('/synthetic/Poster.ai'), true);
  coordinator.finish('p', ticket);
  const entry = c.psInProgressEntries.get('p');
  assert.equal(entry.activationToken, 4);
  assert.equal(await c.waitForPackageInputScans('p', 0), false);
  assert.equal(await c.waitForPackageInputScans('other', 0), true);
  c.BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS = 0;
  assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), false);
  c.held.resolve({ stale: true });
  await entry.wait();
  c.admitIllustratorSourcesForProject('p', []);
  assert.equal(c.psInProgressEntries.size, 0);
  c.resumeWatcherCoordinatorAfterPackage('p');
  assert.equal(await c.waitForPackageInputScans('p', 0), true);
});

test('E: a deferred live poll retains requesting account authority and completion semantics', async () => {
  const c = liveFixture();
  const ticket = Promise.withResolvers();
  let active = true;
  c.captureAccountCurrent = () => () => active;
  c.runBackgroundWatcherOperation = async (_id, kind, work, options) => {
    assert.equal(kind, 'live-app');
    assert.equal(options.awaitDeferred, true);
    await ticket.promise;
    return work(0);
  };
  let queries = 0;
  c.queryIllustratorActiveState = async () => { queries++; return { stale: true }; };
  const poll = c.pollPsForProject('p', 4);
  active = false;
  ticket.resolve();
  await poll;
  assert.equal(queries, 0);
  assert.equal(c.psInProgressEntries.size, 0);
});

test('E: restart allows recovery and a blocked review, then drains admission and activation writes', async () => {
  const c = liveFixture(), p = packageFixture(c), applying = Promise.withResolvers(), admission = Promise.withResolvers();
  c.getWatcherCoordinator('p').cancel('p');
  c.scope.status = 'initializing';
  Object.assign(c, {
    store: { get: noop }, activateSingleWatchingProject: () => ({ activationToken: 4 }),
    updateIllustratorActivationScope: () => ({ ready: true, project: p.project }),
    createIllustratorLiveEvidenceRecords: () => [], applyLiveAppEvidenceRefresh: () => applying.promise,
    observeIllustratorWorkingSourceContinuation: noop, stopWatching: () => { c.isActiveWatchingProject = () => false; },
    BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS: 0,
  });
  include(c, 'startWatching initializeIllustratorActivationScope');
  Object.assign(p, {
    PACKAGE_SCAN_WAIT_TIMEOUT_MS: 0, getIllustratorActivationScope: () => c.scope,
    hasIllustratorPackageRelevance: yes, ILLUSTRATOR_VERIFICATION_INCOMPLETE_PACKAGE_MESSAGE: 'unresolved',
  });
  include(p, 'isIllustratorPackageVerificationIncomplete');
  const starting = c.startWatching('p');
  try {
    const review = await p.handlers['projects:prepare-package-review'](null, 'p');
    assert.equal(review.materializable, false);
    assert.equal(review.token, undefined);
    assert.equal(review.packageMessage, 'unresolved');
    assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), true);
    Object.assign(c.scope, { status: 'ready', baselineFlag: 'recovered', activationToken: 4 });
    c.queryIllustratorActiveState = () => admission.promise;
    c.admitIllustratorSourcesForProject('p', [file]);
    assert.equal(c.psInProgressEntries.size, 0, 'a package pause still blocks admission refresh');
    c.resumeWatcherCoordinatorAfterPackage('p');
    c.admitIllustratorSourcesForProject('p', [file]);
    const refresh = c.psInProgressEntries.get('p');
    assert.equal(refresh?.activationToken, 4, 'the cancelled watcher belongs to the previous activation');
    assert.equal(await p.waitForPackageInputScans('p', 0), false);
    admission.resolve({ stale: true });
    await refresh.wait();
    c.held.resolve({ activeState: {} });
    await tick();
    assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), false);
    assert.equal(await p.waitForPackageInputScans('p', 0), false);
  } finally { c.held.resolve({ stale: true }); admission.resolve({ stale: true }); applying.resolve(); await starting; }
  assert.equal(await p.waitForPackageInputScans('p', 0), true);
});

test('E: replacing an old poller preserves the current admission refresh until its activation ends', async () => {
  const c = liveFixture();
  Object.assign(c, { psPollers: new Map(), psPollerStarting: new Set(), liveAppDiagnosticLogTimestamps: new Map() });
  include(c, 'stopPsPolling');
  c.admitIllustratorSourcesForProject('p', [file]);
  const entry = c.psInProgressEntries.get('p');
  try {
    c.stopPsPolling('p');
    assert.equal(c.psInProgressEntries.get('p'), entry);
    assert.equal(await c.waitForPackageInputScans('p', 0), false);
    c.watchingActivationTokens.delete('p');
    c.stopPsPolling('p');
    assert.equal(c.psInProgressEntries.size, 0);
    assert.equal(c.psInProgress.size, 0);
    assert.equal(await c.waitForPackageInputScans('p', 0), true);
  } finally { c.held.resolve({ stale: true }); await tick(); }
});

test('E: pre-scan waits for coordinated polls and locator writes while allowing standalone recovery reads', async () => {
  for (const generation of [null, 1]) {
    const c = liveFixture(), writing = Promise.withResolvers();
    c.scope.status = 'recovering-explicit';
    c.BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS = 0;
    c.getIllustratorSnapshotFailureReason = () => null;
    c.refreshWorkingSourceLocators = () => writing.promise;
    const poll = c.pollPsForProjectCore('p', 4, generation);
    try {
      assert.equal(await c.waitForPackageInputScans('p', 0), false);
      assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), generation === null);
      c.resumeWatcherCoordinatorAfterPackage('p');
      c.held.resolve({ activeState: { documents: [] } });
      await tick();
      assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), false);
    } finally {
      c.getFreshActiveWatchingProject = () => null;
      c.held.resolve({ stale: true });
      writing.resolve();
      await poll;
    }
    assert.equal(c.psInProgressEntries.size, 0);
  }
});

function choiceCaptureFixture(overrides = {}) {
  const c = presentationFixture();
  const paths = [], scans = [];
  Object.assign(c, {
    fs: { realpathSync: { native(file) { paths.push(file); return file; } } },
    EXPLICIT_USER_CAPTURE_SOURCES: new Set(['manual-browse']),
    getAssetBaselineSourceRecoveryRouteKey: () => 'deck',
    runScanOnSavePresentation: async (_, file) => { scans.push(file); },
    ...overrides,
  });
  include(c, 'hasWorkingSourceSelectionState isPresentationMediaRowOf isScanOnSaveEmbeddedPsdFile ' +
    'normalizeTrackedFilePath getWorkingSourceSelection getWorkingSourceVerification isStructurallyValidWorkingSourceRecord ' +
    'hasIndividualAssetChoice hasExplicitUserAuthority sanitizeLiveEvidenceText isPackageContentFingerprint getAssetReviewExclusionKey');
  const media = { source: 'scan-on-save-presentation', path: '/other.png', assetBaselineSourcePath: '/other.key' };
  const chosen = { source: 'embedded-media', path: '/chosen.png', assetBaselineSourcePath: c.deck.path };
  c.project.files.push(media, chosen);
  c.project.excludedAssetKeys = [chosen.path];
  const capture = () => c.captureChoiceChangedPresentations('p', c.captureProjectOperation());
  return { project: c.project, deck: c.deck, media, chosen, paths, scans, capture };
}

test('presentation choice capture skips path resolution for bulk media and still finds a later Exclude', async () => {
  const { project, chosen, capture, paths, scans, deck } = choiceCaptureFixture();
  project.files.pop();
  assert.equal(await capture(), true);
  assert.deepEqual(scans, []);
  assert.equal(paths.length, 0);
  project.files.push(chosen);
  assert.equal(await capture(), true);
  assert.deepEqual(scans, [deck.path]);
  assert.ok(paths.includes(deck.path));
});

test('a later Exclude sees a shared attribution path retargeted after a bulk row', async () => {
  for (const becomesOwner of [true, false]) {
    let first = true;
    const { project, chosen, capture, scans, deck } = choiceCaptureFixture({
      fs: { realpathSync: { native(file) {
        if (file !== '/shared') return file;
        const matches = first ? !becomesOwner : becomesOwner;
        first = false;
        return matches ? chosen.path : '/unrelated.png';
      } } },
    });
    delete chosen.assetBaselineSourcePath;
    project.workingFileMediaAttribution = { deck: { targets: [{ path: '/shared' }] } };
    assert.equal(await capture(), true);
    assert.deepEqual(scans, becomesOwner ? [deck.path] : []);
  }
});

test('presentation choice capture preserves ownership failures before a later Exclude', async () => {
  for (const damage of [
    { workingFileMediaAttribution: { deck: { targets: {} } } },
    { workingSourceVerification: { deck: { selectionRevision: 0, status: 'scanned', attempt: 'a',
      requiredReferences: [], unresolved: [], sourceFingerprint: { toString: null } } } },
  ]) {
    const { project, capture, paths, scans, media, deck } = choiceCaptureFixture();
    Object.assign(project, damage);
    assert.equal(await capture(), true);
    assert.ok(paths.includes(media.path));
    assert.deepEqual(scans, []);
    // A direct match short-circuits before the damaged lookup.
    media.assetBaselineSourcePath = deck.path;
    assert.equal(await capture(), true);
    assert.deepEqual(scans, [deck.path]);
  }
});

test('a later chosen row still checks indirect ownership and stops on a lookup exception', async () => {
  let lookups = 0;
  const { project, chosen, media, capture, paths, scans, deck } = choiceCaptureFixture({
    getAssetBaselineSourceRecoveryRouteKey: () => { lookups++; throw new Error('lookup failed'); },
  });
  media.assetBaselineSourcePath = deck.path;
  delete chosen.assetBaselineSourcePath;
  project.files.push({ ...chosen, path: '/held.png', assetBaselineSourcePath: deck.path, individualChoiceReview: {} });
  assert.equal(await capture(), true);
  assert.ok(paths.includes(chosen.path));
  assert.equal(lookups, 1);
  assert.deepEqual(scans, []);
});

test('selection, pending acceptance and logical PSD rows keep ownership before choice', async () => {
  for (const kind of ['selection', 'accepted', 'psd']) {
    const unexpected = () => { throw new Error('unexpected non-owner choice lookup'); };
    const { project, media, capture, paths, scans, deck } = choiceCaptureFixture({
      isOwnerKeptAfterSourceExclusion: unexpected, getEmbeddedPsdDedupKey: unexpected,
    });
    if (kind === 'selection') project.workingSourceSelections = {};
    if (kind === 'accepted') media.acceptedPending = true;
    if (kind === 'psd') Object.assign(media, { source: 'scan-on-save-embedded', embedded: true });
    // A non-owner must not consult acceptance history or compute a PSD key.
    // Either would throw here and prevent the later Exclude from being seen.
    assert.equal(await capture(), true);
    assert.deepEqual(scans, [deck.path], kind);
    if (kind !== 'psd') assert.ok(paths.includes(media.path), kind);
  }
});

test('I: direct presentation reads block Package, while a choice review can only return a hold', async () => {
  const c = packageFixture();
  const gate = Promise.withResolvers();
  c.hold = gate.promise;
  c.PACKAGE_SCAN_WAIT_TIMEOUT_MS = 0;
  const reading = c.runScanOnSavePresentation('p', c.deck.path);
  try {
    await tick();
    assert.equal(c.opens, 1);
    assert.equal(c.hasInFlightPackageInputScan('p'), true);
    assert.equal(c.hasInFlightPackageInputScan('other'), false);
    assert.equal((await c.handlers['projects:package'](null, 'p')).error, 'package_scan_in_flight');
    assert.equal(c.packageInFlight, false);
    assert.equal(c.manifestCalls, 0);
    const review = await c.handlers['projects:prepare-package-review'](null, 'p');
    assert.equal(review.materializable, false);
    assert.equal(review.token, undefined);
    assert.match(review.packageMessage, /cannot carry your earlier Include or Exclude/);
    assert.equal(c.opens, 1);
    c.hasIndividualAssetChoice = () => false;
    assert.equal((await c.handlers['projects:prepare-package-review'](null, 'p')).error, 'package_scan_in_flight');
  } finally { gate.resolve(); await reading; }
  assert.equal(c.closes, 1);
  assert.equal(c.hasInFlightPackageInputScan('p'), false);
});

test('I: pre-scan, review and package do not drain themselves or the independent Figma read lane', async () => {
  const c = packageFixture();
  c.PACKAGE_SCAN_WAIT_TIMEOUT_MS = 0;
  c.scanInFlight.add('p');
  assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), true);
  assert.equal(await c.captureChoiceChangedPresentations('p', c.captureProjectOperation()), true);
  c.resumeWatcherCoordinatorAfterPackage('p');
  assert.equal(await c.waitForPackageInputScans('p', 0), false);
  c.scanInFlight.delete('p');
  c.figmaCommitInProgress.add('p');
  assert.equal(await c.waitForPackageInputScans('p', 0), false);
  c.figmaCommitInProgress.delete('p');
  const manifest = await c.handlers['projects:prepare-package-review'](null, 'p');
  assert.equal(manifest.materializable, true);
  assert.equal(c.closes, 2);
  assert.equal(c.runningSaveScans.size, 0);
  c.consumePackageReviewSnapshot = () => ({ snapshot: { manifestKey: manifest.manifestKey } });
  c.inspectPrivatePackageDestination = () => ({ folderName: 'synthetic' });
  c.createPackageDestinationReviewChangedResult = () => ({ reached: 'destination-check' });
  assert.equal((await c.handlers['projects:package'](null, 'p')).reached, 'destination-check');
  assert.equal(c.manifestCalls, 2);
  assert.equal(c.packageInFlight, false);
});

test('I: repeated Photoshop Retry timeouts report the unanswered choice while Package waits for cleanup', async () => {
  const c = heldPsdFixture(true), p = packageFixture(c);
  const choices = { blocked: true, choices: [{ reason: 'working-file-verification-timed-out' }] };
  Object.assign(p, {
    PACKAGE_SCAN_WAIT_TIMEOUT_MS: 0, getProjectByIdFast: () => c.project, invalidatePackageReviewForProject: noop,
    getWorkingFileChoiceObligations: () => ({ pending: [['key', {}]] }), getWorkingFileChoicePresentation: () => choices,
    WORKING_FILE_VERIFICATION_TIMEOUT_REASONS: new Set(['scan-timeout', 'add_files_scan_timeout']),
  });
  const review = () => p.handlers['projects:prepare-package-review'](null, 'p');
  try {
    for (const attempt of ['first', 'second']) {
      c.project.workingSourceVerification.key = { attempt, selectionRevision: 2, requiredReferences: [{ path: file }] };
      const retry = c.verifyRestoredWorkingSource('p', c.row, attempt, { current: yes, adoptScope: yes }, null, true);
      await tick();
      assert.equal((await review()).error, 'package_scan_in_flight');
      c.workingSourceScanLeases.get('p:key').cancel('timeout');
      await retry;
      assert.equal(c.project.workingSourceVerification.key.reason, 'add_files_scan_timeout');
      const result = await review();
      assert.equal(result.error, 'working_file_choice_required');
      assert.equal(result.workingFileChoices, choices);
      assert.equal(result.token, undefined);
      assert.equal((await p.handlers['projects:package'](null, 'p')).error, 'package_scan_in_flight');
    }
    assert.equal(c.extractions.length, 2);
    c.project.workingSourceVerification.key.attempt = 'replacement';
    assert.equal((await review()).error, 'package_scan_in_flight', 'old lease cannot speak for a replacement');
    assert.equal(p.manifestCalls, 0);
  } finally { c.held.resolve(); await tick(); }
  assert.equal(c.project.workingSourceVerification.key.requiredReferences[0].path, file);
  assert.equal(c.workingSourceScanOperations.size, 0);
  assert.equal(c.workingSourceScanLeases.size, 0);
});

test('Photoshop debounce copies each new inventory path once and preserves its exact spelling', async () => {
  const c = heldPsdFixture(false);
  c.held.resolve();
  c.SCAN_ON_OPEN_EXTENSIONS.add('.psb');
  let now = 10000;
  c.Date = class extends Date { static now() { return now; } };
  // Observe the copy in this VM without relying on GC or V8 string layout.
  const copies = [];
  c.Buffer = class extends Buffer {
    static from(value, encoding) {
      if (encoding === 'utf16le') copies.push(value);
      return Buffer.from(value, encoding);
    }
  };
  const paths = ['/a.psd', '/synthetic/📁-Cafe\u0301.psb', '/synthetic/\ud800-\udfff.psd'];
  for (const file of paths) {
    c.row.path = file;
    assert.equal((await c.runScanOnOpen('p', file)).success, true);
    assert.equal(c.psdParseDebounce.get(file), now);
    now += 4999;
    assert.equal((await c.runScanOnOpen('p', file)).skipped, 'ordinary-scan-debounced');
    now += 1;
    assert.equal((await c.runScanOnOpen('p', file)).success, true);
    assert.equal(c.psdParseDebounce.get(file), now);
  }
  assert.deepEqual([...c.psdParseDebounce.keys()], paths);
  assert.deepEqual(copies, paths);
});

test('I: ordinary PSD repair can overlap pre-scan, while manual or selected PSD verification cannot', async () => {
  for (const mode of ['ordinary', 'retiring', 'manual', 'selected']) {
    const c = heldPsdFixture(mode === 'selected');
    c.BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS = 0;
    const scan = mode === 'manual' ? c.add() : c.runScanOnOpen('p', c.row.path);
    const ordinary = mode === 'ordinary' || mode === 'retiring';
    try {
      await tick();
      assert.equal(c.extractions.length, 1);
      assert.equal(!!c.extractions[0].psdTransaction, !ordinary);
      if (mode === 'retiring') {
        c.workingSourceScanLeases.get('p:key').cancel('timeout');
        assert.equal((await scan).error, 'add_files_scan_timeout');
      }
      assert.equal(await c.pauseWatcherCoordinatorForPackage('p'), ordinary, mode);
      assert.equal(await c.waitForPackageInputScans('p', 0), false, mode);
    } finally {
      if (!ordinary) c.workingSourceScanLeases.get('p:key')?.cancel('operation-cancelled');
      c.held.resolve();
      await scan;
      await tick();
    }
    assert.equal(c.workingSourceScanOperations.size, 0);
    assert.equal(c.workingSourceScanLeases.size, 0);
  }
});

test('I/J: initial and recurring lsof drain failures stay incomplete during child cleanup', async () => {
  for (const initial of [true, false]) {
    const c = sourceFixture(), p = packageFixture(c), inventory = inventoryFixture();
    c.isActiveWatchingProject = yes;
    inventory.runScanOnOpen = c.runScanOnOpen;
    inventory.ps = [null, ''];
    let invalidated = false;
    Object.assign(p, {
      BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS: 0, PACKAGE_SCAN_WAIT_TIMEOUT_MS: 0, waitForLsofIdle: inventory.waitForLsofIdle,
      FIGMA_PACKAGE_IMPORT_WAIT_SLICE_MS: 0, FIGMA_FIRST_IMPORT_CLICK_STOPPED: Symbol('stopped'),
      continuePackageThroughFigmaFirstImport: noop, continuePackageThroughFigmaHydration: noop,
      beginPendingPreScanProofHandoff: () => ({}), verifiedPsdProofHandoffs: new Map(), packageScanSettlements: new Map(),
      packageScanDiagnosticState: new Map(), clearVerifiedPsdProofHandoffsForProject: noop,
      invalidatePackageReviewForProject: () => { invalidated = true; },
      consumePackageReviewSnapshot: () => invalidated ? { error: 'package_review_stale' } : { snapshot: {} },
    });
    const coordinator = p.getWatcherCoordinator('p');
    const ticket = coordinator.tryStart('p', initial ? 'initial-snapshot' : 'lsof');
    const polling = initial ? c.runScanOnOpen('p', c.row.path, 4) : inventory.poll();
    try {
      await tick();
      assert.equal(c.workingSourceScanOperations.size, 1);
      assert.equal((await p.handlers['projects:pre-package-scan'](null, 'p')).error, 'package_scan_incomplete');
      assert.equal(p.packageScanDiagnosticState.get('p').failurePhase, 'background-watch-drain');
      assert.equal(p.scanInFlight.has('p'), false);
      assert.equal((await p.handlers['projects:prepare-package-review'](null, 'p')).error, 'package_scan_incomplete');
      assert.equal((await p.handlers['projects:package'](null, 'p')).error, 'package_review_stale');
      p.scanInFlight.add('p');
      assert.equal((await p.handlers['projects:prepare-package-review'](null, 'p')).error, 'package_scan_in_flight');
      assert.equal(p.manifestCalls, 0);
    } finally {
      c.held.resolve();
      await polling;
      coordinator.finish('p', ticket);
    }
    assert.equal(c.workingSourceScanOperations.size, 0);
  }
});

test('J: successful empty inventories close once, hold lsof through the parser, and allow reopening', async () => {
  for (const kind of ['quit', 'empty', 'native-exit', 'native-empty']) {
    const c = inventoryFixture();
    if (kind === 'quit') c.ps = [null, '10 Other'];
    if (kind === 'empty') c.files = [null, ''];
    if (kind.startsWith('native')) {
      const client = {
        runningApps: async () => ({ apps: [{ pid: 42, command: 'DesignApp' }] }),
        openFiles: async () => kind === 'native-exit'
          ? { complete: false, files: [], failedPids: [42], pidErrors: { 42: 'esrch' } }
          : { complete: true, files: [] },
      };
      c.canUseNativeProcessWatcher = yes;
      c.nativeWatcherBridge = {
        getNativeRunningDesignApps: (keywords, ms) => bridge.getNativeRunningDesignApps(keywords, ms, { client }),
        pollNativeOpenFilesPartial: (pids, ms) => bridge.pollNativeOpenFilesPartial(pids, ms, { client }),
      };
    }
    const gate = Promise.withResolvers();
    c.hold = gate.promise;
    const poll = c.poll();
    const idle = c.waitForLsofIdle('p');
    try {
      await tick();
      assert.deepEqual(c.scans, [file], kind);
      assert.equal(c.previous.get(file).size, 0);
      assert.equal(c.lsofInProgress.has('p'), true);
      if (kind === 'quit') assert.deepEqual(c.calls, ['/bin/ps ax -o pid= -o command= 2>/dev/null']);
      if (kind === 'empty') assert.equal(c.calls[1], '/usr/sbin/lsof -F ptn -p 42 2>/dev/null');
    } finally { gate.resolve(); await Promise.all([poll, idle]); }
    assert.equal(c.lsofInProgress.size, 0);
    await c.poll();
    assert.deepEqual(c.scans, [file]);
    c.canUseNativeProcessWatcher = () => false;
    c.ps = [null, running];
    c.files = [null, open];
    await c.poll();
    assert.deepEqual(c.scans, [file, file]);
    assert.equal(c.previous.get(file).has(42), true);
  }
});

test('J: failed, partial, missing and stale inventories cannot retire prior PIDs', async () => {
  for (const [source, error, stdout] of [
    ['ps', { killed: true }, ''], ['ps', { code: 'ETIMEDOUT' }, running], ['ps', null, null],
    ['files', { code: 1 }, ''], ['files', { code: 'EPERM' }, 'p42'], ['files', { killed: true }, 'p42'],
    ['files', { code: 'ENOENT' }, ''], ['files', null, null], ['stale', null, ''],
  ]) {
    const c = inventoryFixture();
    const before = c.previous.get(file);
    c.files = [null, 'p42'];
    c[source] = [error, stdout];
    if (source === 'stale') c.getWatcherCoordinator = () => ({ isCurrent: () => false });
    await c.poll();
    assert.equal(c.previous.get(file), before);
    assert.equal(c.designAppRunningCache.get('p'), true);
    assert.equal(c.lsofInProgress.size, 0);
    assert.deepEqual(c.scans, []);
  }
});

test('J: native partial retry failure protects only unreadable owners, including shared files', async () => {
  const c = inventoryFixture();
  const other = '/synthetic/Other.ai';
  c.previous.set(other, new Set([43]));
  c.canUseNativeProcessWatcher = yes;
  let healthyText = open.replace('p42', 'p43');
  c.nativeWatcherBridge = {
    getNativeRunningDesignApps: async () => ({ pids: [42, 43], pidToCmd: new Map() }),
    pollNativeOpenFilesPartial: async () => ({ lsofText: healthyText, retryPids: [42] }),
    getLsofReportedPids: bridge.getLsofReportedPids,
  };
  c.files = [{ code: 'EPERM' }, 'p42'];
  await c.poll();
  assert.deepEqual(c.scans, [other]);
  assert.equal(c.previous.get(file).has(42), true);
  healthyText = 'p43';
  await c.poll();
  assert.deepEqual(c.scans, [other]);
  c.files = [null, 'p42'];
  await c.poll();
  assert.deepEqual(c.scans, [other, file]);
});
