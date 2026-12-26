'use strict';

// Two SQLite-path fixes, exercised through the production functions sliced from
// main.js over a real per-project SQLite store:
//
// 1. Existing Assets: on the per-project SQLite path, mutateProject invalidates
//    the file-visual cache only after a write that stored a different record,
//    so a no-op status poll no longer discards an in-flight Existing Assets
//    result. Read-normalization invalidation, real-change invalidation and the
//    whole-list fallback (invalidate before fn) are unchanged.
// 2. Lease checks: a captured text status is compared with the store's
//    in-memory status column instead of parsing every stored project. Only
//    current(true), the final check before publication, and non-text statuses
//    read the stored project and run its load-time cleanup. Account, Watch
//    generation, activation token and Illustrator scope are still checked on
//    every call.

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Store = require('electron-store');
const { CrateSqliteStore } = require('../parsers/sqlite-store');

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function sliceMain(start, end) {
  const a = mainSource.indexOf(start);
  const b = mainSource.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing main.js section ${start} -> ${end}`);
  return mainSource.slice(a, b);
}

// Values created inside the vm context belong to another realm.
const plain = value => JSON.parse(JSON.stringify(value));

function makeUserDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-sqlite-cache-status-'));
  fs.chmodSync(dir, 0o700);
  const realDir = fs.realpathSync.native(dir);
  t.after(() => fs.rmSync(realDir, { recursive: true, force: true }));
  return realDir;
}

function openSqliteStore(t, userData = makeUserDataDir(t)) {
  const store = new CrateSqliteStore({ userDataRealPath: userData, defaults: { projects: [] } });
  t.after(() => store.close());
  return store;
}

// A whole-list store with electron-store's surface and no per-project methods.
function createJsonStore(projects) {
  const data = { projects: structuredClone(projects) };
  return {
    data,
    get(key, defaultValue) { return Object.hasOwn(data, key) ? structuredClone(data[key]) : defaultValue; },
    set(key, value) { data[key] = structuredClone(value); },
  };
}

// Counts whole-list reads (every stored project parsed), single-project parses
// and status lookups made through a store.
function countStoreReads(store) {
  const counts = { fullReads: 0, projectParses: 0, statusLookups: 0 };
  const get = store.get.bind(store);
  store.get = (key, defaultValue) => {
    if (key === 'projects') counts.fullReads += 1;
    return get(key, defaultValue);
  };
  if (typeof store.getProjectById === 'function') {
    const getProjectById = store.getProjectById.bind(store);
    store.getProjectById = id => { counts.projectParses += 1; return getProjectById(id); };
  }
  if (typeof store.getProjectStatusById === 'function') {
    const getProjectStatusById = store.getProjectStatusById.bind(store);
    store.getProjectStatusById = id => { counts.statusLookups += 1; return getProjectStatusById(id); };
  }
  counts.reset = () => { counts.fullReads = 0; counts.projectParses = 0; counts.statusLookups = 0; };
  return counts;
}

const MAIN_SECTIONS = [
  'const fileVisualProjectCache = new Map();',
  'const fileVisualProjectCacheEpochs = new Map();',
  'let fileVisualProjectCacheGeneration = 0;',
  'const rasterThumbnailMemoryCache = new Map();',
  'const embeddedPsdReviewCache = new Map();',
  'const figmaInProgress = new Set();',
  'const figmaPackageTransferBlocks = new Map();',
  'const figmaPackageAssetChecks = new Map();',
  'const acceptedSourceWatchSubscriptions = new Map();',
  'const MAX_ACCEPTED_SOURCE_WATCH_PATHS = 64;',
  'const MAX_LIVE_APP_STATUS_BREADCRUMBS_PER_APP = 20;',
  sliceMain('function getFileVisualProjectCacheEpoch(', 'function getCurrentFileVisualProjectCache('),
  sliceMain('async function getProjectAssetWorkspace(', 'function encodeBoundedFileVisual('),
  sliceMain('function sanitizeLiveAppStatusCount(', 'function countLiveAppStatusReasons('),
  sliceMain('function setLiveAppStatusBoolean(', 'function incrementLiveAppSkipCount('),
  sliceMain('function getProjects() {', '// One fresh project read shared'),
  sliceMain('const projectCheckReads = new WeakSet();', 'function safelyEnsureProjectProvenance('),
  sliceMain('function mutateProject(', '// FIX 2 (C2): Track in-flight pre-package scans'),
  sliceMain('function getProjectByIdFast(', 'function sendProjectFileStateToRenderer('),
  sliceMain('function captureProjectOperation(', 'function activateSingleWatchingProject('),
].join('\n');

// The production functions above, run over `store`. Everything they call
// outside those sections is a deterministic stand-in. `hooks.duringBuild`
// runs while an Existing Assets build awaits, once in its selection step and
// once in its presentation step, with the build's attempt number.
function createHarness(store, hooks = {}) {
  const state = { accountGeneration: 1, accountAllowed: true, buildAttempts: 0 };
  let attemptInBuild = 0;
  const ctx = {
    store,
    accountSession: { get generation() { return state.accountGeneration; }, canUseWorkspace: () => state.accountAllowed },
    captureAccountAuthorization: () => {
      const generation = state.accountGeneration;
      return () => {
        if (!state.accountAllowed || state.accountGeneration !== generation) throw new Error('account_changed');
      };
    },
    watchingActivationSequence: 0,
    watchingActivationTokens: new Map(),
    illustratorActivationScopes: new Map(),
    migrateProjectFigmaLinkPrivacy: () => false,
    clearPersistedCurrentSessionFilesystemEvidence: () => false,
    // A stored record carrying the synthetic marker is normalized on read.
    normalizeProjectAssetReviewState: project => {
      if (!project || !project.syntheticNeedsNormalization) return false;
      delete project.syntheticNeedsNormalization;
      return true;
    },
    capturePsdReceiptHeldMembers: () => null,
    normalizeAutoCaptureProjectState: () => false,
    createLiveObservedFileStageContext: () => null,
    safelyEnsureProjectProvenance: () => {},
    retireRemovedPsdReceiptHolds: () => {},
    scheduleNeedsSaveNotificationSync: () => {},
    normalizeLiveCaptureReason: (reason, fallback) => (typeof reason === 'string' && reason ? reason : fallback),
    normalizeLiveAppStatusErrorCategory: () => null,
    refreshWorkingSourceLocators: async () => {},
    refreshWorkingSourceVerification: async () => {},
    getIllustratorScopedProjectView: project => project,
    getPackageSelectionInputSignature: project => JSON.stringify([project?.files || [], project?.pendingFiles || []]),
    getIllustratorActivationScope: () => null,
    getActiveWatchingActivationToken: () => null,
    selectProjectFilesForPackagingSnapshot: async project => {
      attemptInBuild = state.buildAttempts;
      state.buildAttempts += 1;
      await Promise.resolve();
      if (hooks.duringBuild) hooks.duringBuild(attemptInBuild, 'selection');
      return project.files || [];
    },
    getCurrentWorkingFileAttribution: () => null,
    getWorkingSourceMembership: () => ({ counts: {}, blocked: false, choiceReviewNames: [] }),
    captureWorkingSourcePresentationDiskInput: () => 'synthetic-disk-input',
    createRendererFilePresentation: async (project, file) => {
      await Promise.resolve();
      if (hooks.duringBuild && file === (project.files || [])[0]) hooks.duringBuild(attemptInBuild, 'presentation');
      return { name: file.name, assetOrigin: file.assetOrigin, visualIdentity: null, visualRevision: null };
    },
    getProjectedExcludedPendingEntries: () => [],
    syncAcceptedSourceWatchSubscriptions: () => {},
    getWorkingSourceWatchCoverage: () => 'covered',
    sanitizeRendererSourceName: name => name,
    createFigmaSourceIdentity: () => null,
    figmaLocatorMatches: () => false,
    getFigmaTrackedFileScanStatus: () => null,
    getWorkingSourceContinuationPresentation: () => null,
    getWorkingFileChoicePresentation: () => null,
    getWorkingSourceDisplayOrder: () => [],
    // #385 adds the Existing Assets presentation to the workspace's return.
    // It is synchronous, runs after both freshness windows, and reads neither
    // the store nor the file-visual cache; null leaves the workspace exactly
    // as #422 built it (no existingAssetsDecision field).
    getExistingAssetsDecisionPresentation: () => null,
  };
  vm.runInNewContext(MAIN_SECTIONS, ctx);
  return { ctx, state };
}

const PROJECT_ID = 'proj-synthetic';
const existingFile = index => ({
  path: `/Users/synthetic/Existing/Asset_${index}.png`,
  name: `Asset_${index}.png`,
  ext: '.png',
  addedAt: 1,
  assetOrigin: 'existing',
  projectRole: 'asset',
});
const syntheticProject = (extra = {}) => ({
  id: PROJECT_ID,
  name: 'Synthetic',
  status: 'watching',
  files: [existingFile(0), existingFile(1)],
  pendingFiles: [],
  assetBaseline: { status: 'decision-required' },
  ...extra,
});
const POLL_INPUT = { pollInstalled: true, pollFired: true, appRunning: true, scriptAttempted: true, scriptSuccess: true, docsCount: 1 };

// ---------------------------------------------------------------------------
// 1. Existing Assets: file-visual cache invalidation on the SQLite path
// ---------------------------------------------------------------------------

test('SQLite path: a no-op status poll keeps the file-visual epoch and the in-flight Existing Assets result', async t => {
  const store = openSqliteStore(t);
  store.upsertProject(syntheticProject());
  let polls = 0;
  const { ctx, state } = createHarness(store, {
    duringBuild: () => { polls += 1; ctx.recordLiveAppStatusBreadcrumb(PROJECT_ID, 'illustrator', POLL_INPUT); },
  });

  // The first breadcrumb is a real change: stored, and the epoch moves once.
  ctx.recordLiveAppStatusBreadcrumb(PROJECT_ID, 'illustrator', POLL_INPUT);
  assert.equal(ctx.getFileVisualProjectCacheEpoch(PROJECT_ID), 1);
  const storedAfterFirst = JSON.stringify(store.getProjectById(PROJECT_ID));

  // Repeating the same poll is a no-op: nothing stored, epoch unchanged.
  for (let index = 0; index < 5; index += 1) ctx.recordLiveAppStatusBreadcrumb(PROJECT_ID, 'illustrator', POLL_INPUT);
  assert.equal(ctx.getFileVisualProjectCacheEpoch(PROJECT_ID), 1, 'no-op polls must not invalidate');
  assert.equal(JSON.stringify(store.getProjectById(PROJECT_ID)), storedAfterFirst, 'no-op polls store nothing');

  // The production Existing Assets build, with no-op polls landing inside both
  // of its freshness windows, returns its first attempt.
  const workspace = await ctx.getProjectAssetWorkspace(PROJECT_ID);
  assert.ok(workspace, 'the in-flight Existing Assets result must not be discarded by no-op polls');
  assert.equal(state.buildAttempts, 1, 'no retry was needed');
  assert.equal(polls, 2);
  assert.deepEqual(plain(workspace.files).map(file => file.name), ['Asset_0.png', 'Asset_1.png']);
  assert.equal(ctx.getFileVisualProjectCacheEpoch(PROJECT_ID), 1);
});

test('SQLite path: a real change during an Existing Assets build still discards that attempt, and constant change fails closed', async t => {
  const store = openSqliteStore(t);
  store.upsertProject(syntheticProject());

  // A real stored change during the first attempt only: that attempt is
  // discarded and the retry returns a current result.
  let counter = 0;
  const once = createHarness(store, {
    duringBuild: (attempt, step) => {
      if (attempt === 0 && step === 'selection') {
        counter += 1;
        once.ctx.recordLiveAppStatusBreadcrumb(PROJECT_ID, 'illustrator', { ...POLL_INPUT, docsCount: 10 + counter });
      }
    },
  });
  const before = once.ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);
  const retried = await once.ctx.getProjectAssetWorkspace(PROJECT_ID);
  assert.ok(retried, 'a later attempt returns a current result');
  assert.equal(once.state.buildAttempts, 2, 'the attempt that saw a real change was discarded');
  assert.equal(once.ctx.getFileVisualProjectCacheEpoch(PROJECT_ID), before + 1);

  // A real change in every attempt: the build fails closed after its retries.
  const always = createHarness(store, {
    duringBuild: (attempt, step) => {
      if (step !== 'selection') return;
      counter += 1;
      always.ctx.recordLiveAppStatusBreadcrumb(PROJECT_ID, 'illustrator', { ...POLL_INPUT, docsCount: 10 + counter });
    },
  });
  assert.equal(await always.ctx.getProjectAssetWorkspace(PROJECT_ID), null);
  assert.equal(always.state.buildAttempts, 3);
});

test('SQLite path: mutateProject invalidates synchronously, after the store write, only when a different record was stored', t => {
  const store = openSqliteStore(t);
  store.upsertProject(syntheticProject());
  const { ctx } = createHarness(store);
  const epoch = () => ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);

  // Trusted no-op result, as the live-app, lsof and Figma status observers return.
  let epochInsideFn = null;
  ctx.mutateProject(PROJECT_ID, project => { epochInsideFn = epoch(); return { changed: false }; },
    { persistIfChanged: true, trustResultChanged: true });
  assert.equal(epochInsideFn, 0);
  assert.equal(epoch(), 0, 'trusted no-op result: no invalidation');

  // Untrusted persist-if-changed with nothing changed.
  ctx.mutateProject(PROJECT_ID, () => false, { persistIfChanged: true });
  assert.equal(epoch(), 0, 'structural no-op: no invalidation');

  // Default write that stores an identical record.
  ctx.mutateProject(PROJECT_ID, () => {});
  assert.equal(epoch(), 0, 'identical stored record: no invalidation');

  // Trusted changed:true that leaves the record identical.
  ctx.mutateProject(PROJECT_ID, () => ({ changed: true }), { persistIfChanged: true, trustResultChanged: true });
  assert.equal(epoch(), 0, 'claimed change with an identical record: no invalidation');

  // A real change: the epoch moves once, after the write, before mutateProject returns.
  const upsert = store.upsertProject.bind(store);
  const epochsAtWrite = [];
  store.upsertProject = project => { epochsAtWrite.push(epoch()); return upsert(project); };
  ctx.mutateProject(PROJECT_ID, project => { project.name = 'Renamed'; return { changed: true }; },
    { persistIfChanged: true, trustResultChanged: true });
  assert.deepEqual(epochsAtWrite, [0], 'not invalidated before the write');
  assert.equal(epoch(), 1, 'invalidated synchronously once the write stored a different record');
  assert.equal(store.getProjectById(PROJECT_ID).name, 'Renamed');

  ctx.mutateProject(PROJECT_ID, project => { project.name = 'Renamed again'; });
  assert.equal(epoch(), 2, 'default writes invalidate on a real change too');

  // A failed write stores nothing and leaves the epoch alone.
  store.upsertProject = () => { throw new Error('synthetic write failure'); };
  assert.throws(() => ctx.mutateProject(PROJECT_ID, project => { project.name = 'Lost'; }), /synthetic write failure/);
  store.upsertProject = upsert;
  assert.equal(epoch(), 2);
  assert.equal(store.getProjectById(PROJECT_ID).name, 'Renamed again');

  // A throwing fn stores nothing and leaves the epoch alone.
  assert.throws(() => ctx.mutateProject(PROJECT_ID, () => { throw new Error('synthetic fn failure'); }), /synthetic fn failure/);
  assert.equal(epoch(), 2);
});

test('SQLite path: read normalization still invalidates, in mutateProject and in getProjectByIdFast', t => {
  const store = openSqliteStore(t);
  const { ctx } = createHarness(store);
  const epoch = () => ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);

  store.upsertProject(syntheticProject({ syntheticNeedsNormalization: true }));
  let epochInsideFn = null;
  ctx.mutateProject(PROJECT_ID, () => { epochInsideFn = epoch(); return { changed: false }; },
    { persistIfChanged: true, trustResultChanged: true });
  assert.equal(epochInsideFn, 1, 'normalizing the read invalidates before fn runs');
  assert.equal(epoch(), 1, 'and only once, for a no-op fn');
  assert.equal(store.getProjectById(PROJECT_ID).syntheticNeedsNormalization, undefined, 'the normalized record was stored');

  store.upsertProject(syntheticProject({ syntheticNeedsNormalization: true }));
  const project = ctx.getProjectByIdFast(PROJECT_ID);
  assert.equal(project.syntheticNeedsNormalization, undefined);
  assert.equal(epoch(), 2, 'getProjectByIdFast normalization invalidates');
  ctx.getProjectByIdFast(PROJECT_ID);
  assert.equal(epoch(), 2, 'an already normalized read does not');
});

test('Fallback paths keep invalidating before fn: whole-list store, and a two-argument fn on the SQLite store', t => {
  // Whole-list (non-SQLite) store.
  const jsonStore = createJsonStore([syntheticProject()]);
  const json = createHarness(jsonStore);
  const jsonEpoch = () => json.ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);
  let seen = null;
  json.ctx.mutateProject(PROJECT_ID, () => { seen = jsonEpoch(); return { changed: false }; },
    { persistIfChanged: true, trustResultChanged: true });
  assert.equal(seen, 1, 'whole-list store: invalidated before fn');
  assert.equal(jsonEpoch(), 1, 'whole-list store: a no-op result still invalidates exactly once');
  json.ctx.mutateProject(PROJECT_ID, project => { project.name = 'Renamed'; });
  assert.equal(jsonEpoch(), 2, 'whole-list store: one invalidation per write, before fn');
  assert.equal(jsonStore.data.projects[0].name, 'Renamed');

  // SQLite store, fn that takes the whole project list.
  const store = openSqliteStore(t);
  store.upsertProject(syntheticProject());
  const sqlite = createHarness(store);
  const sqliteEpoch = () => sqlite.ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);
  seen = null;
  sqlite.ctx.mutateProject(PROJECT_ID, (project, projects) => { seen = sqliteEpoch(); return { changed: false }; },
    { persistIfChanged: true, trustResultChanged: true });
  assert.equal(seen, 1, 'two-argument fn: invalidated before fn');
  assert.equal(sqliteEpoch(), 1);
  sqlite.ctx.mutateProject(PROJECT_ID, (project, projects) => { project.name = 'Listed'; });
  assert.equal(sqliteEpoch(), 2);
  assert.equal(store.getProjectById(PROJECT_ID).name, 'Listed');
});

test('The trusted-result mutateProject callers in main.js are exactly the 23 audited callers', () => {
  // The SQLite path invalidates only when a trusted caller reports a change
  // that stores a different record. These are the callers that were audited
  // by hand for that contract; this test pins the list only, so a new caller
  // fails it until it is audited and added here.
  const callers = [];
  const pathUsers = [];
  const pattern = /\{ persistIfChanged: true, trustResultChanged: true(, watcherPaths)? \}\)/g;
  let match;
  while ((match = pattern.exec(mainSource))) {
    const head = mainSource.lastIndexOf('mutateProject(', match.index);
    const start = Math.max(
      mainSource.lastIndexOf('\nfunction ', head),
      mainSource.lastIndexOf('\nasync function ', head),
      mainSource.lastIndexOf('\nregisterTrustedIpcHandler(', head)
    );
    const scope = mainSource.slice(start, start + 200);
    const name = (/^\nregisterTrustedIpcHandler\('([^']+)'/.exec(scope) || /function ([A-Za-z0-9_]+)\(/.exec(scope))[1];
    const twoArgument = /mutateProject\(projectId, \([A-Za-z]+, [A-Za-z]+\) =>/.test(mainSource.slice(head, head + 80));
    if (match[1]) pathUsers.push(name);
    callers.push(`${name}${twoArgument ? ' (whole-list fn)' : ''}`);
  }
  const audited = [
    'recordLiveAppStatusBreadcrumb',
    // #384 Route B r2: clears the "Version not checked" note of each file a
    // read answered; it reports changed only when it deleted a refusal it
    // found on the private copy (witnessed per store below).
    'clearFigmaVersionRefusalsAnswered',
    'markProjectFigmaConnectionUnavailable',
    'clearProjectFigmaConnectionUnavailable',
    'mergeFigmaScopeEntriesIntoSession',
    'refreshWorkingSourceLocators',
    'recordWorkingSourceContinuationCandidate',
    'resolveWorkingSourceContinuation',
    'pollLsofForProjectCore',
    // #385: audited against this contract on the #422 merge (each reports
    // every change it makes to its private copy, or under-reports only what
    // is then neither stored nor cached).
    'clearFigmaFirstImportRecord',
    'beginFigmaAssetBaselineScan',
    'completeFigmaAssetBaselineScan',
    'relabelFigmaAutoRows',
    // Phase 2B: upgrades legacy figma-auto rows in place and updates clean layer
    // names; reports changed only when a row's metadata actually changed
    // (witnessed per store below).
    'refreshExistingFigmaAssetMetadata',
    'insertDownloadedFigmaAssetChunk',
    'noteFigmaFirstImportDiscardReceipt',
    'completeFigmaFirstImportDecisionEffects',
    // Phase 2C: coalesced Package hydration commit; reports changed only when a
    // deferred or unavailable figma-auto row actually changes (witnessed per store below).
    'commitHydratedFigmaAssetChunk',
    'applyLiveAppEvidenceRefresh',
    'pollLastUsedForProjectCore',
    'runScanOnSavePresentation',
    // #539: reports no change only when it refused the list, and the check that
    // refuses it never changes the project (tests/excluded-needs-review-ipc.test.js).
    'projects:decide-plain-pending',
    'projects:pre-package-scan',
  ];
  assert.deepEqual(callers, audited);
  assert.deepEqual(pathUsers, ['pollLsofForProjectCore', 'applyLiveAppEvidenceRefresh', 'pollLastUsedForProjectCore']);
  // Cross-check against the bare literal count, so a caller the scope walk
  // above misnames still changes the count.
  assert.equal(mainSource.split('{ persistIfChanged: true, trustResultChanged: true').length - 1, audited.length);
  // #384 Route B r2 (C7): the connect check no longer calls a file
  // inaccessible, and its trusted caller is gone.
  assert.equal(mainSource.includes('markFigmaFileInaccessibleAfterConnect'), false);
});

// #384 Route B r2: the new trusted caller keeps the contract on both stores.
// It reports changed only when it deleted a refusal, so a repeat call stores
// nothing and, on the SQLite store, leaves the file-visual epoch alone.
const VERSION_REFUSAL_SECTIONS = [
  sliceMain('function hasFigmaVersionRefusal(', '// Keeps a refusal on a rebuilt or restored tracked-file entry.'),
  sliceMain('function clearFigmaVersionRefusalsAnswered(', '// Route B r2 (§4 rule 4, D-20, approved)'),
].join('\n');
const refusalProject = () => syntheticProject({
  figmaSession: {
    trackedFiles: [
      { key: 'synthetic-file-a', versionCheckRefused: true },
      { key: 'synthetic-file-b', resolvedKey: 'synthetic-file-b2', versionCheckRefused: true },
      { key: 'synthetic-file-c', versionCheckRefused: true },
    ],
  },
});
function witnessVersionRefusalClear(store, readBack) {
  const { ctx } = createHarness(store);
  vm.runInContext(VERSION_REFUSAL_SECTIONS, ctx);
  const epoch = () => ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);
  const refused = () => readBack().figmaSession.trackedFiles.filter(file => file.versionCheckRefused === true).map(file => file.key);
  assert.equal(ctx.clearFigmaVersionRefusalsAnswered(PROJECT_ID, []), null, 'nothing answered: no write at all');
  const before = epoch();
  ctx.clearFigmaVersionRefusalsAnswered(PROJECT_ID, ['synthetic-file-a', 'synthetic-file-b2', 'not-tracked']);
  assert.deepEqual(refused(), ['synthetic-file-c'], 'only the answered files lose the note (resolved key first)');
  const afterChange = epoch();
  assert.ok(afterChange > before, 'a real change invalidates');
  const stored = JSON.stringify(readBack());
  ctx.clearFigmaVersionRefusalsAnswered(PROJECT_ID, ['synthetic-file-a', 'synthetic-file-b2']);
  assert.equal(JSON.stringify(readBack()), stored, 'a repeat call stores nothing new');
  return { epoch, afterChange };
}

test('#384 r2: clearFigmaVersionRefusalsAnswered keeps the trusted-result contract on the SQLite store', t => {
  const store = openSqliteStore(t);
  store.upsertProject(refusalProject());
  const { epoch, afterChange } = witnessVersionRefusalClear(store, () => store.getProjectById(PROJECT_ID));
  assert.equal(epoch(), afterChange, 'SQLite: a repeat call leaves the epoch alone');
});

test('#384 r2: clearFigmaVersionRefusalsAnswered keeps the trusted-result contract on the whole-list store', () => {
  const store = createJsonStore([refusalProject()]);
  witnessVersionRefusalClear(store, () => store.data.projects[0]);
});

// Phase 2B: refreshExistingFigmaAssetMetadata keeps the trusted-result contract
// on both stores. It reports changed only when a figma-auto row's metadata
// actually changes, so a repeat no-op call stores nothing and, on the SQLite
// store, leaves the file-visual epoch alone.
const FIGMA_METADATA_REFRESH_SECTION = sliceMain(
  'function refreshExistingFigmaAssetMetadata(',
  '// The page a Current Page tracked file was last locked to'
);
const legacyFigmaMetadataProject = () => syntheticProject({
  files: [{
    path: '/Users/synthetic/figma-assets/Brand_Cloud_0123456789abcdef__Hero.png',
    name: 'Brand_Cloud_0123456789abcdef__Hero.png',
    ext: '.png',
    addedAt: 1,
    source: 'figma-auto',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaAssetIdentity: 'img-hero',
    figmaAssetDedupKey: 'FIG22:img-hero',
    assetOrigin: 'existing',
    projectRole: 'asset',
  }],
});
function witnessFigmaMetadataRefresh(store, readBack) {
  const { ctx } = createHarness(store);
  Object.assign(ctx, {
    path,
    SAFE_FIGMA_ASSET_FORMATS: new Set(['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif']),
    figmaProjectCacheDirPath: () => '/Users/synthetic/figma-assets',
    getFigmaAssetDedupKey: file => file && file.figmaAssetDedupKey,
    isDeferredFigmaAssetFile: file => !!(file && file.source === 'figma-auto' && file.figmaBytesDeferred === true && !(typeof file.path === 'string' && file.path.trim())),
    buildDeferredFigmaAssetDisplayName: (layer, fallback) => String(layer || fallback || 'figma-asset').trim(),
    extractCleanFigmaLayerName: (file, fallback) => (file && file.figmaLayerName) || fallback || 'figma-asset',
    buildCleanFigmaAssetDisplayName: (layer, ext) => `${layer}.${ext}`,
    sanitizeFigmaAssetFormat: format => (String(format || '').replace(/^\./, '').toLowerCase() === 'jpeg' ? 'jpg' : (String(format || '').replace(/^\./, '').toLowerCase() || 'png')),
    sniffLocalFigmaCacheFormatSync: () => 'jpg',
  });
  vm.runInContext(FIGMA_METADATA_REFRESH_SECTION, ctx);
  const epoch = () => ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);
  const updates = [{ dedupKey: 'FIG22:img-hero', figmaLayerName: 'Hero', fallbackFormat: 'png' }];
  const before = epoch();
  assert.equal(ctx.refreshExistingFigmaAssetMetadata(PROJECT_ID, updates, () => false), false, 'stale caller: no write at all');
  assert.equal(epoch(), before, 'stale caller leaves the epoch alone');
  assert.equal(ctx.refreshExistingFigmaAssetMetadata(PROJECT_ID, updates), true, 'legacy upgrade reports changed');
  const upgraded = readBack().files[0];
  assert.equal(upgraded.name, 'Hero.jpg');
  assert.equal(upgraded.ext, '.jpg');
  assert.equal(upgraded.figmaLayerName, 'Hero');
  assert.equal(upgraded.figmaDetectedFormat, 'jpg');
  const afterChange = epoch();
  assert.ok(afterChange > before, 'a real change invalidates');
  const stored = JSON.stringify(readBack());
  assert.equal(ctx.refreshExistingFigmaAssetMetadata(PROJECT_ID, updates), false, 'repeat no-op reports unchanged');
  assert.equal(JSON.stringify(readBack()), stored, 'a repeat call stores nothing new');
  return { epoch, afterChange };
}

test('Phase 2B: refreshExistingFigmaAssetMetadata keeps the trusted-result contract on the SQLite store', t => {
  const store = openSqliteStore(t);
  store.upsertProject(legacyFigmaMetadataProject());
  const { epoch, afterChange } = witnessFigmaMetadataRefresh(store, () => store.getProjectById(PROJECT_ID));
  assert.equal(epoch(), afterChange, 'SQLite: a repeat call leaves the epoch alone');
});

test('Phase 2B: refreshExistingFigmaAssetMetadata keeps the trusted-result contract on the whole-list store', () => {
  const store = createJsonStore([legacyFigmaMetadataProject()]);
  witnessFigmaMetadataRefresh(store, () => store.data.projects[0]);
});

// Phase 2C: commitHydratedFigmaAssetChunk keeps the trusted-result contract on
// both stores. It reports changed only when a row's hydrated path/metadata or
// unavailable state actually changes, leaving the SQLite epoch alone on no-ops.
const FIGMA_HYDRATION_COMMIT_SECTION = sliceMain(
  'function commitHydratedFigmaAssetChunk(',
  'function cancelFigmaHydrationRun('
);
const deferredFigmaHydrationProject = () => syntheticProject({
  files: [{
    fileId: 'figma-asset:FIG22:img-hero',
    path: null,
    name: 'Hero',
    ext: '',
    addedAt: 1,
    source: 'figma-auto',
    figmaFileKey: 'FIG22',
    figmaFileName: 'Brand Cloud',
    figmaLayerName: 'Hero',
    figmaDetectedFormat: null,
    figmaBytesDeferred: true,
    figmaAssetIdentity: 'img-hero',
    figmaAssetDedupKey: 'FIG22:img-hero',
    assetOrigin: 'existing',
    projectRole: 'asset',
  }],
});
function witnessFigmaHydrationCommit(store, readBack) {
  const { ctx } = createHarness(store);
  const provenanceCalls = [];
  Object.assign(ctx, {
    getFigmaAssetDedupKey: file => file && file.figmaAssetDedupKey,
    extractCleanFigmaLayerName: (file, fallback) => (file && file.figmaLayerName) || fallback || 'figma-asset',
    buildCleanFigmaAssetDisplayName: (layer, ext) => `${layer}.${ext}`,
    sanitizeFigmaAssetFormat: format => (String(format || '').replace(/^\./, '').toLowerCase() === 'jpeg' ? 'jpg' : (String(format || '').replace(/^\./, '').toLowerCase() || 'png')),
    recordFigmaAssetProvenance: (_proj, file, _asset, label) => { provenanceCalls.push({ path: file.path, label }); },
  });
  vm.runInContext(FIGMA_HYDRATION_COMMIT_SECTION, ctx);
  const epoch = () => ctx.getFileVisualProjectCacheEpoch(PROJECT_ID);
  const hydratedItem = {
    figmaAssetDedupKey: 'FIG22:img-hero',
    localPath: '/Users/synthetic/figma-assets/Hero.jpg',
    assetFormat: 'jpg',
    cleanLayerName: 'Hero',
    asset: { figmaFileKey: 'FIG22', imageRef: 'img-hero' },
  };
  const before = epoch();
  const staleRes = ctx.commitHydratedFigmaAssetChunk(PROJECT_ID, [hydratedItem], [], () => false);
  assert.equal(staleRes.changed, false, 'stale caller: no write at all');
  assert.equal(staleRes.hydratedCount, 0, 'stale caller: zero hydrated');
  assert.equal(staleRes.unavailableCount, 0, 'stale caller: zero unavailable');
  assert.equal(epoch(), before, 'stale caller leaves epoch alone');

  const markUnavailable = ctx.commitHydratedFigmaAssetChunk(PROJECT_ID, [], ['FIG22:img-hero']);
  assert.equal(markUnavailable.changed, true);
  assert.equal(markUnavailable.unavailableCount, 1);
  assert.equal(readBack().files[0].figmaAssetUnavailable, true);
  const afterUnavailable = epoch();
  assert.ok(afterUnavailable > before, 'marking unavailable invalidates');
  const repeatUnavailable = ctx.commitHydratedFigmaAssetChunk(PROJECT_ID, [], ['FIG22:img-hero']);
  assert.equal(repeatUnavailable.changed, false, 'repeat unavailable mark is a no-op');

  const hydrated = ctx.commitHydratedFigmaAssetChunk(PROJECT_ID, [hydratedItem], []);
  assert.equal(hydrated.changed, true);
  assert.equal(hydrated.hydratedCount, 1);
  const row = readBack().files[0];
  assert.equal(row.fileId, 'figma-asset:FIG22:img-hero', 'logical fileId stays stable across hydration');
  assert.equal(row.path, '/Users/synthetic/figma-assets/Hero.jpg');
  assert.equal(row.name, 'Hero.jpg');
  assert.equal(row.ext, '.jpg');
  assert.equal(row.figmaBytesDeferred, undefined);
  assert.equal(row.figmaAssetUnavailable, undefined);
  assert.equal(provenanceCalls.length, 1);
  assert.equal(provenanceCalls[0].label, 'package-hydration');
  const afterHydrate = epoch();
  assert.ok(afterHydrate > afterUnavailable, 'hydration invalidates');
  const stored = JSON.stringify(readBack());
  const repeatHydrate = ctx.commitHydratedFigmaAssetChunk(PROJECT_ID, [hydratedItem], []);
  assert.equal(repeatHydrate.changed, false, 'repeat hydrate reports unchanged');
  assert.equal(JSON.stringify(readBack()), stored, 'repeat hydrate stores nothing new');
  return { epoch, afterHydrate };
}

test('Phase 2C: commitHydratedFigmaAssetChunk keeps the trusted-result contract on the SQLite store', t => {
  const store = openSqliteStore(t);
  store.upsertProject(deferredFigmaHydrationProject());
  const { epoch, afterHydrate } = witnessFigmaHydrationCommit(store, () => store.getProjectById(PROJECT_ID));
  assert.equal(epoch(), afterHydrate, 'SQLite: repeat hydrate leaves the epoch alone');
});

test('Phase 2C: commitHydratedFigmaAssetChunk keeps the trusted-result contract on the whole-list store', () => {
  const store = createJsonStore([deferredFigmaHydrationProject()]);
  witnessFigmaHydrationCommit(store, () => store.data.projects[0]);
});

// ---------------------------------------------------------------------------
// 2. Lease checks: status lookup instead of a whole-store parse per check
// ---------------------------------------------------------------------------

test('Package activation guard in main.js: per-file checks use the status lookup, the guard around publication reads the stored project', () => {
  const handler = sliceMain("registerTrustedIpcHandler('projects:package',", '// The destination chooser is a sheet');
  assert.ok(handler.includes('packageActivation = captureProjectOperation(id);'));
  assert.ok(handler.includes('const isPackageActivationCurrent = () => packageActivation.current(true);'));
  assert.ok(handler.includes('const abortStalePackage = async () => packageActivation.current()\n'));
  assert.ok(handler.includes('const staleResult = await abortStalePackage(); if (staleResult) return staleResult;'));
  assert.ok(handler.includes('if (!isPackageActivationCurrent()) throw new PackageReviewChangedError();\n    reviewedPackageSources.assertCurrent();'),
    'the final publication guard keeps the full lease comparison');
  assert.equal(mainSource.split('.current(true)').length - 1, 1,
    'only the package guard asks for the stored record');
});

test('main.js looks one project up by id, never by parsing every project', () => {
  // getProjects() parses and normalizes every stored project. The one lookup
  // left is getProjectByIdFast's own fallback for a store without per-project reads.
  const lookups = mainSource.match(/getProjects\(\)\s*\.find\(\(?(\w+)\)? =>[^\n]*?\b\1\.id === [^\n]*/g) || [];
  assert.deepEqual(lookups, ['getProjects().find(item => item && item.id === projectId) || null;']);
});

test('SQLite: a single-project lookup returns the same record as the whole-store read, and only that project is parsed', t => {
  const store = openSqliteStore(t);
  store.upsertProject(syntheticProject());
  store.upsertProject({ id: 'proj-other', name: 'Other', status: 'paused', files: [existingFile(9)], syntheticNeedsNormalization: true });
  const { ctx } = createHarness(store);
  const counts = countStoreReads(store);
  assert.deepEqual(ctx.getProjectByIdFast(PROJECT_ID), store.get('projects').find(project => project.id === PROJECT_ID));
  counts.reset();
  assert.equal(ctx.getProjectByIdFast('proj-other').syntheticNeedsNormalization, undefined, 'cleaned before it is returned');
  assert.equal(store.getProjectById('proj-other').syntheticNeedsNormalization, undefined, 'and the cleanup is stored');
  assert.equal(ctx.getProjectByIdFast('missing'), null);
  assert.equal(ctx.getProjectByIdFast(undefined), null);
  assert.equal(counts.fullReads, 0);
  const copy = ctx.getProjectByIdFast(PROJECT_ID);
  copy.name = 'changed by a caller';
  assert.notEqual(ctx.getProjectByIdFast(PROJECT_ID).name, copy.name, 'each lookup is a private copy');
});

// The package handler's lease use, file loop and publication step: one
// per-file check before each file and one after the last (status lookups), then
// the final check of the stored project before publication. `beforePublish` runs in the window
// where the handler awaits its second manifest build; a stale lease there ends
// the package as stale_activation.
async function runSyntheticPackage(ctx, fileCount, beforeFile = null, beforePublish = null) {
  const operation = ctx.captureProjectOperation(PROJECT_ID);
  if (!operation) return { error: 'not_found', staged: 0, published: [] };
  const isPackageActivationCurrent = () => operation.current(true);
  const abortStalePackage = async () => (operation.current() ? null : 'stale_activation');
  const staged = [];
  const published = [];
  try {
    for (let index = 0; index < fileCount; index += 1) {
      if (beforeFile) beforeFile(index);
      const stale = await abortStalePackage();
      if (stale) return { error: stale, staged: staged.length, published };
      staged.push(`Asset_${index}.png`);
    }
    const stale = await abortStalePackage();
    if (stale) return { error: stale, staged: staged.length, published };
    if (beforePublish) beforePublish();
    await Promise.resolve();
    if (!isPackageActivationCurrent()) return { error: 'stale_activation', staged: staged.length, published };
    published.push(...staged);
    return { success: true, staged: staged.length, published };
  } finally {
    operation.close();
  }
}

function createPackageHarness(t, project = syntheticProject()) {
  const store = openSqliteStore(t);
  store.upsertProject(project);
  store.upsertProject({ id: 'proj-other', name: 'Other', status: 'paused', files: [existingFile(9)] });
  const counts = countStoreReads(store);
  const harness = createHarness(store);
  harness.ctx.watchingActivationTokens.set(PROJECT_ID, 'token-1');
  harness.ctx.illustratorActivationScopes.set(PROJECT_ID, { revision: 1 });
  return { store, counts, ...harness };
}

test('SQLite package: a 2,000-file package never reads the whole store, parses its project twice, and still checks every file', async t => {
  const results = {};
  for (const fileCount of [20, 2000]) {
    const { counts, ctx } = createPackageHarness(t);
    counts.reset();
    const result = await runSyntheticPackage(ctx, fileCount);
    assert.equal(result.success, true);
    assert.equal(result.published.length, fileCount);
    results[fileCount] = { ...counts };
    assert.equal(counts.statusLookups, fileCount + 1, 'one status lookup per per-file check: no check is skipped or deferred');
    assert.equal(counts.projectParses, 2, 'this one project is parsed to capture the lease and for the final check before publication');
  }
  assert.deepEqual([results[20].fullReads, results[2000].fullReads], [0, 0], 'no whole-store read, whatever the file count');
});

test('Non-SQLite package: lease checks still read the whole store per file (unchanged)', async () => {
  for (const fileCount of [20, 200]) {
    const store = createJsonStore([syntheticProject()]);
    const counts = countStoreReads(store);
    const { ctx } = createHarness(store);
    ctx.watchingActivationTokens.set(PROJECT_ID, 'token-1');
    ctx.illustratorActivationScopes.set(PROJECT_ID, { revision: 1 });
    const result = await runSyntheticPackage(ctx, fileCount);
    assert.equal(result.success, true);
    assert.equal(counts.fullReads, 1 + fileCount + 2);
  }
});

test('SQLite package: pause, delete, Watch generation, activation, account and scope changes mid-package abort it with nothing published', async t => {
  const STOP_AT = 1000;
  const scenarios = {
    'pause by a direct per-project store write': ({ store }) => {
      store.upsertProject({ ...store.getProjectById(PROJECT_ID), status: 'paused' });
    },
    'pause by a direct whole-list store write': ({ store }) => {
      store.set('projects', store.get('projects').map(project => (project.id === PROJECT_ID ? { ...project, status: 'paused' } : project)));
    },
    'pause through mutateProject': ({ ctx }) => {
      ctx.mutateProject(PROJECT_ID, project => { project.status = 'paused'; });
    },
    'status lost from the record': ({ store }) => {
      const { status, ...project } = store.getProjectById(PROJECT_ID);
      store.upsertProject(project);
    },
    'project deleted by a whole-list store write': ({ store }) => {
      store.set('projects', store.get('projects').filter(project => project.id !== PROJECT_ID));
    },
    'all projects deleted': ({ store }) => { store.delete('projects'); },
    'another project activated (Watch generation)': ({ ctx }) => { ctx.watchingActivationSequence += 1; },
    'activation token replaced': ({ ctx }) => { ctx.watchingActivationTokens.set(PROJECT_ID, 'token-2'); },
    'account signed out': ({ state }) => { state.accountAllowed = false; },
    'account changed': ({ state }) => { state.accountGeneration += 1; },
    'Illustrator scope revised': ({ ctx }) => { ctx.illustratorActivationScopes.set(PROJECT_ID, { revision: 2 }); },
  };
  for (const [name, change] of Object.entries(scenarios)) {
    const harness = createPackageHarness(t);
    const result = await runSyntheticPackage(harness.ctx, 2000, index => { if (index === STOP_AT) change(harness); });
    assert.equal(result.error, 'stale_activation', name);
    assert.equal(result.staged, STOP_AT, `${name}: aborted at the next per-file check`);
    assert.deepEqual(result.published, [], `${name}: no output published`);
  }

  // A change after every file was checked is caught by the publication guard.
  for (const [name, change] of Object.entries(scenarios)) {
    const harness = createPackageHarness(t);
    const result = await runSyntheticPackage(harness.ctx, 20, null, () => change(harness));
    assert.equal(result.error, 'stale_activation', `${name} (before publication)`);
    assert.equal(result.staged, 20, `${name} (before publication): every file passed its own check`);
    assert.deepEqual(result.published, [], `${name} (before publication): no output published`);
  }
});

test('SQLite package: a paused project package aborts when the project is deleted or starts watching', async t => {
  for (const [name, change] of Object.entries({
    deleted: ({ store }) => { store.set('projects', store.get('projects').filter(project => project.id !== PROJECT_ID)); },
    watching: ({ store }) => { store.upsertProject({ ...store.getProjectById(PROJECT_ID), status: 'watching' }); },
  })) {
    const harness = createPackageHarness(t, syntheticProject({ status: 'paused' }));
    const result = await runSyntheticPackage(harness.ctx, 50, index => { if (index === 10) change(harness); });
    assert.equal(result.error, 'stale_activation', name);
    assert.deepEqual(result.published, [], name);
  }
  const missing = createPackageHarness(t);
  missing.store.set('projects', []);
  assert.equal((await runSyntheticPackage(missing.ctx, 5)).error, 'not_found', 'a missing project cannot start');
});

test('SQLite package: a direct status rewrite alone makes a paused project package stale, with nothing published', async t => {
  // A paused project's lease holds no activation token, and these rewrites do
  // not make it watching, so Watch generation, activation token and scope all
  // stay as they were: only the status check can reject the package.
  const STOP_AT = 25;
  const rewrites = {
    'per-project write to another status': ({ store }) => {
      store.upsertProject({ ...store.getProjectById(PROJECT_ID), status: 'synthetic-other' });
    },
    'whole-list write that clears the status': ({ store }) => {
      store.set('projects', store.get('projects').map(project => {
        if (project.id !== PROJECT_ID) return project;
        const { status, ...rest } = project;
        return rest;
      }));
    },
  };
  for (const [name, rewrite] of Object.entries(rewrites)) {
    for (const when of ['per-file check', 'publication guard']) {
      const harness = createPackageHarness(t, syntheticProject({ status: 'paused' }));
      const { ctx, store } = harness;
      const sequence = ctx.watchingActivationSequence;
      const result = when === 'per-file check'
        ? await runSyntheticPackage(ctx, 100, index => { if (index === STOP_AT) rewrite(harness); })
        : await runSyntheticPackage(ctx, 20, null, () => rewrite(harness));
      const label = `${name} (${when})`;
      assert.notEqual(store.getProjectStatusById(PROJECT_ID), 'paused', `${label}: the stored status changed`);
      assert.notEqual(store.getProjectStatusById(PROJECT_ID), 'watching', `${label}: the project did not start watching`);
      assert.equal(ctx.watchingActivationSequence, sequence, `${label}: Watch generation unchanged`);
      assert.equal(ctx.watchingActivationTokens.get(PROJECT_ID), 'token-1', `${label}: activation token unchanged`);
      assert.equal(ctx.illustratorActivationScopes.get(PROJECT_ID).revision, 1, `${label}: scope unchanged`);
      assert.equal(result.error, 'stale_activation', label);
      assert.equal(result.staged, when === 'per-file check' ? STOP_AT : 20, `${label}: rejected at the next check`);
      assert.deepEqual(result.published, [], `${label}: no output published`);
    }
  }
});

// The synthetic project with no status property at all.
const projectWithoutStatus = () => {
  const { status, ...project } = syntheticProject();
  return project;
};

test('SQLite package: a missing status that becomes null is stale at the per-file check and the final check, with nothing published', async t => {
  for (const when of ['per-file check', 'final check']) {
    const harness = createPackageHarness(t, projectWithoutStatus());
    const { store, counts, ctx } = harness;
    const rewrite = () => store.upsertProject({ ...store.getProjectById(PROJECT_ID), status: null });
    // The status lookup cannot tell these apart, so these checks must not use it.
    assert.equal(store.getProjectStatusById(PROJECT_ID), null, `${when}: missing reads as null in the lookup`);
    counts.reset();
    const result = when === 'per-file check'
      ? await runSyntheticPackage(ctx, 100, index => { if (index === 10) rewrite(); })
      : await runSyntheticPackage(ctx, 20, null, rewrite);
    assert.equal(counts.statusLookups, 0, `${when}: a non-text status never uses the lookup`);
    assert.equal(Object.hasOwn(store.getProjectById(PROJECT_ID), 'status'), true, `${when}: the status is now stored`);
    assert.equal(store.getProjectById(PROJECT_ID).status, null, `${when}: as null`);
    assert.equal(store.getProjectStatusById(PROJECT_ID), null, `${when}: and still reads as null in the lookup`);
    assert.equal(result.error, 'stale_activation', when);
    assert.equal(result.staged, when === 'per-file check' ? 10 : 20, `${when}: rejected at the next check`);
    assert.deepEqual(result.published, [], `${when}: no output published`);
  }
});

test('SQLite package: missing, null and other non-text statuses stay current while unchanged, through stored-project reads', async t => {
  const FILES = 20;
  for (const [name, project] of Object.entries({
    missing: projectWithoutStatus(),
    null: syntheticProject({ status: null }),
    number: syntheticProject({ status: 5 }),
  })) {
    const { counts, ctx } = createPackageHarness(t, project);
    counts.reset();
    const result = await runSyntheticPackage(ctx, FILES);
    assert.equal(result.success, true, name);
    assert.equal(result.published.length, FILES, name);
    assert.equal(counts.statusLookups, 0, `${name}: no status lookups`);
    assert.equal(counts.projectParses, 1 + FILES + 2, `${name}: one read of this project to capture the lease and one per check`);
    assert.equal(counts.fullReads, 0, `${name}: no whole-store read`);
  }
});

test('SQLite lease: for a text status every check is one status lookup; only current(true) reads the stored project', t => {
  const { store, counts, ctx } = createPackageHarness(t);
  const plantNormalization = () => store.upsertProject({ ...store.getProjectById(PROJECT_ID), syntheticNeedsNormalization: true });
  const planted = () => store.getProjectById(PROJECT_ID).syntheticNeedsNormalization === true;
  const operation = ctx.captureProjectOperation(PROJECT_ID);
  t.after(() => operation.close());
  for (const [name, check] of Object.entries({
    'current()': () => operation.current(),
    'currentIgnoringScope()': () => operation.currentIgnoringScope(),
    'adoptScope()': () => operation.adoptScope(ctx.illustratorActivationScopes.get(PROJECT_ID)),
  })) {
    plantNormalization();
    counts.reset();
    assert.equal(check(), true, name);
    assert.deepEqual([counts.fullReads, counts.projectParses], [0, 0], `${name}: parses no project`);
    assert.ok(counts.statusLookups >= 1, `${name}: uses the status lookup`);
    // A check returns no record, so it cleans none. Every read that returns
    // one still does, before its caller sees it.
    assert.equal(planted(), true, `${name}: reads no stored record, so no cleanup`);
    assert.equal(ctx.getProjectByIdFast(PROJECT_ID).syntheticNeedsNormalization, undefined, `${name}: the next single-project read is clean`);
    assert.equal(planted(), false, `${name}: and that read wrote the cleanup back`);
    plantNormalization();
    ctx.mutateProject(PROJECT_ID, project => {
      assert.equal(project.syntheticNeedsNormalization, undefined, `${name}: a write starts from a clean record`);
    });
    assert.equal(planted(), false, `${name}: and stores it clean`);
  }

  plantNormalization();
  counts.reset();
  assert.equal(operation.current(true), true);
  assert.deepEqual([counts.fullReads, counts.projectParses, counts.statusLookups], [0, 1, 0], 'final package check: one read of this project');
  assert.equal(planted(), false, 'final package check: load-time cleanup ran and was written back');

  // For a non-text status the lookup is not used: stored-project read and cleanup.
  const nonText = createPackageHarness(t, projectWithoutStatus());
  const nonTextOperation = nonText.ctx.captureProjectOperation(PROJECT_ID);
  t.after(() => nonTextOperation.close());
  nonText.store.upsertProject({ ...nonText.store.getProjectById(PROJECT_ID), syntheticNeedsNormalization: true });
  nonText.counts.reset();
  assert.equal(nonTextOperation.current(), true);
  assert.deepEqual([nonText.counts.fullReads, nonText.counts.projectParses, nonText.counts.statusLookups], [0, 1, 0], 'non-text check: one read of this project');
  assert.equal(nonText.store.getProjectById(PROJECT_ID).syntheticNeedsNormalization, undefined, 'non-text check: cleanup ran');
});

test('SQLite package: a rolled-back status write does not stop the package, and unrelated writes do not either', async t => {
  const harness = createPackageHarness(t);
  const result = await runSyntheticPackage(harness.ctx, 100, index => {
    if (index === 10) {
      assert.throws(() => harness.store.transaction(() => {
        harness.store.upsertProject({ ...harness.store.getProjectById(PROJECT_ID), status: 'paused' });
        throw new Error('synthetic rollback');
      }), /synthetic rollback/);
    }
    if (index === 20) harness.store.upsertProject({ ...harness.store.getProjectById(PROJECT_ID), name: 'Renamed' });
    if (index === 30) harness.store.upsertProject({ id: 'proj-other', name: 'Other', status: 'watching', files: [] });
  });
  assert.equal(result.success, true);
  assert.equal(result.published.length, 100);
});

// ---------------------------------------------------------------------------
// Status lookup parity with the stored record and the status column
// ---------------------------------------------------------------------------

function assertStatusParity(store, ids, label) {
  const column = store.db.prepare('SELECT status FROM projects WHERE id = ?');
  for (const id of ids) {
    const project = store.getProjectById(id);
    const expected = project ? (typeof project.status === 'string' ? project.status : null) : undefined;
    assert.equal(store.getProjectStatusById(id), expected, `${label}: lookup matches the stored record for ${id}`);
    const row = column.get(id);
    assert.equal(row ? row.status : undefined, expected, `${label}: status column matches the stored record for ${id}`);
  }
}

test('CrateSqliteStore status lookup stays in step with load, save, replace, delete and rollback', t => {
  const userData = makeUserDataDir(t);
  const ids = ['p1', 'p2', 'p3', 'p4', 'missing'];
  let store = new CrateSqliteStore({ userDataRealPath: userData, defaults: { projects: [] } });

  assert.equal(store.getProjectStatusById('missing'), undefined);
  assert.equal(store.getProjectStatusById(''), undefined);
  assert.equal(store.getProjectStatusById(null), undefined);

  // Save.
  store.upsertProject({ id: 'p1', status: 'watching', files: [] });
  store.upsertProject({ id: 'p2', status: 'paused', files: [] });
  store.upsertProject({ id: 'p3', files: [] });
  store.upsertProject({ id: 'p4', status: 5, files: [] });
  assertStatusParity(store, ids, 'insert');
  assert.equal(store.getProjectStatusById('p3'), null, 'no status is null, not missing');
  assert.equal(store.getProjectStatusById('p4'), null, 'a non-string status is null');
  store.upsertProject({ id: 'p1', status: 'paused', files: [] });
  store.upsertProject({ id: 'p3', status: 'watching', files: [] });
  assertStatusParity(store, ids, 'update');
  assert.equal(store.getProjectStatusById('p1'), 'paused');

  // Replace: change, reorder and remove in one whole-list write, alone and with other keys.
  store.set('projects', [
    { id: 'p3', status: 'packaged', files: [] },
    { id: 'p1', status: 'watching', files: [] },
    { id: 'p4', status: 'paused', files: [] },
  ]);
  assertStatusParity(store, ids, 'replace');
  assert.equal(store.getProjectStatusById('p2'), undefined, 'a project dropped by replace is missing');
  store.set({ projects: [{ id: 'p1', status: 'paused', files: [] }, { id: 'p2', status: 'watching', files: [] }], usage: { packagesThisMonth: 1 } });
  assertStatusParity(store, ids, 'multi-key replace');

  // Rollback reload: a failed transaction restores the last committed statuses.
  assert.throws(() => store.transaction(() => {
    store.upsertProject({ id: 'p1', status: 'watching', files: [] });
    store.set('projects', [{ id: 'p1', status: 'watching', files: [] }]);
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assertStatusParity(store, ids, 'rollback');
  assert.equal(store.getProjectStatusById('p1'), 'paused');
  assert.equal(store.getProjectStatusById('p2'), 'watching', 'a project removed inside a rolled-back write is restored');

  // Load.
  store.close();
  store = new CrateSqliteStore({ userDataRealPath: userData, defaults: { projects: [] } });
  t.after(() => store.close());
  assertStatusParity(store, ids, 'reload');
  assert.equal(store.getProjectStatusById('p1'), 'paused');

  // Delete.
  store.delete('projects');
  assertStatusParity(store, ids, 'delete');
  assert.equal(store.getProjectStatusById('p1'), undefined);

  store.close();
  assert.throws(() => store.getProjectStatusById('p1'), /closed/);
});

test('the fake stores\' status lookup gives the same answers as CrateSqliteStore', t => {
  const { projectStatusLookup } = require('./fake-store-status');
  const store = new CrateSqliteStore({ userDataRealPath: makeUserDataDir(t), defaults: { projects: [] } });
  t.after(() => store.close());
  let projects = [];
  const lookup = projectStatusLookup(() => projects);
  const check = label => {
    for (const id of ['p1', 'p2', 'p3', 'p4', 'missing', '', null, 5]) {
      assert.equal(lookup(id), store.getProjectStatusById(id), `${label}: ${JSON.stringify(id)}`);
    }
  };
  check('empty');
  projects = [{ id: 'p1', status: 'watching' }, { id: 'p2', status: '' }, { id: 'p3' }, { id: 'p4', status: 5 }];
  store.set('projects', projects.map(project => ({ ...project, files: [] })));
  check('stored');
  projects = [{ id: 'p1', status: 'paused' }];
  store.set('projects', projects.map(project => ({ ...project, files: [] })));
  check('replaced');
});

test('CrateSqliteStore status lookup forgets a project whose insertion was rolled back', t => {
  const userData = makeUserDataDir(t);
  const ids = ['p1', 'p2', 'p-new', 'p-new-list'];
  let store = new CrateSqliteStore({ userDataRealPath: userData, defaults: { projects: [] } });
  store.upsertProject({ id: 'p1', status: 'watching', files: [] });
  store.upsertProject({ id: 'p2', status: 'paused', files: [] });

  // Insert by a per-project write and by a whole-list write; both roll back.
  assert.throws(() => store.transaction(() => {
    store.upsertProject({ id: 'p-new', status: 'watching', files: [] });
    assert.equal(store.getProjectStatusById('p-new'), 'watching', 'the insert was visible inside the transaction');
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.throws(() => store.transaction(() => {
    store.set('projects', [...store.get('projects'), { id: 'p-new-list', status: 'paused', files: [] }]);
    assert.equal(store.getProjectStatusById('p-new-list'), 'paused', 'the insert was visible inside the transaction');
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);

  // Rollback reload.
  assert.equal(store.getProjectStatusById('p-new'), undefined, 'a rolled-back insert is missing from the lookup');
  assert.equal(store.getProjectStatusById('p-new-list'), undefined, 'a rolled-back insert is missing from the lookup');
  assert.deepEqual(store.get('projects').map(project => project.id), ['p1', 'p2']);
  assertStatusParity(store, ids, 'rolled-back insert');
  assert.equal(store.getProjectStatusById('p1'), 'watching');
  assert.equal(store.getProjectStatusById('p2'), 'paused');

  // Load.
  store.close();
  store = new CrateSqliteStore({ userDataRealPath: userData, defaults: { projects: [] } });
  t.after(() => store.close());
  assert.equal(store.getProjectStatusById('p-new'), undefined);
  assert.equal(store.getProjectStatusById('p-new-list'), undefined);
  assertStatusParity(store, ids, 'reload after rolled-back insert');
});

test('CrateSqliteStore status lookup matches projects migrated from the legacy JSON store', t => {
  const userData = makeUserDataDir(t);
  const legacy = new Store({ cwd: userData, configFileMode: 0o600, defaults: { projects: [] } });
  legacy.set('projects', [
    { id: 'p1', name: 'Alpha', status: 'watching', files: [] },
    { id: 'p2', name: 'Beta', status: 'paused', files: [] },
    { id: 'p3', name: 'Gamma', files: [] },
  ]);
  const store = openSqliteStore(t, userData);
  assert.equal(store.migrateFromLegacyStore(legacy), true);
  assertStatusParity(store, ['p1', 'p2', 'p3', 'missing'], 'migration');
  assert.equal(store.getProjectStatusById('p2'), 'paused');
});
