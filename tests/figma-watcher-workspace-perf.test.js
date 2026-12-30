'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

const { CrateSqliteStore } = require('../parsers/sqlite-store');

const MAIN_PATH = path.join(__dirname, '..', 'main.js');
const MAIN_SOURCE = fs.readFileSync(MAIN_PATH, 'utf8');

function extractTopLevelFunction(name) {
  for (const prefix of [`\nasync function ${name}(`, `\nfunction ${name}(`]) {
    const start = MAIN_SOURCE.indexOf(prefix);
    if (start === -1) continue;
    const end = MAIN_SOURCE.indexOf('\n}\n', start);
    if (end !== -1) return MAIN_SOURCE.slice(start + 1, end + 2);
  }
  throw new Error(`Could not extract function ${name} from main.js`);
}

test('CrateSqliteStore O(1) metadata helpers stay exact across writes, deletes, and rollbacks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-sqlite-perf-'));
  const realDir = fs.realpathSync.native(dir);
  const store = new CrateSqliteStore({ userDataRealPath: realDir, defaults: { projects: [] } });
  try {
    assert.equal(store.getSoleWatchingProjectId(), null);
    assert.equal(store.getProjectRevisionById('p1'), null);
    assert.deepEqual(store.getProjectOutputPaths(), []);
    assert.equal(store.hasWorkingSourceLocators('p1'), false);

    store.upsertProject({
      id: 'p1',
      name: 'Figma Project',
      status: 'watching',
      outputPath: '/tmp/out-1',
      files: [],
    });
    const rev1 = store.getProjectRevisionById('p1');
    assert.ok(Number.isInteger(rev1) && rev1 > 0);
    assert.equal(store.getSoleWatchingProjectId(), 'p1');
    assert.deepEqual(store.getProjectOutputPaths(), ['/tmp/out-1']);
    assert.equal(store.hasWorkingSourceLocators('p1'), false);

    // No-op upsert does not advance revision.
    assert.equal(store.upsertProject({
      id: 'p1',
      name: 'Figma Project',
      status: 'watching',
      outputPath: '/tmp/out-1',
      files: [],
    }), false);
    assert.equal(store.getProjectRevisionById('p1'), rev1);

    // Real mutation advances revision monotonically even across A -> B -> A.
    assert.equal(store.upsertProject({
      id: 'p1',
      name: 'Figma Project',
      status: 'watching',
      outputPath: '/tmp/out-1',
      workingSourceLocators: { version: 1, records: {}, aliases: [] },
      files: [],
    }), true);
    const rev2 = store.getProjectRevisionById('p1');
    assert.ok(rev2 > rev1);
    assert.equal(store.hasWorkingSourceLocators('p1'), true);

    assert.equal(store.upsertProject({
      id: 'p1',
      name: 'Figma Project',
      status: 'watching',
      outputPath: '/tmp/out-1',
      files: [],
    }), true);
    const rev3 = store.getProjectRevisionById('p1');
    assert.ok(rev3 > rev2);
    assert.equal(store.hasWorkingSourceLocators('p1'), false);

    // Two watching projects -> getSoleWatchingProjectId returns null.
    store.upsertProject({ id: 'p2', name: 'Other', status: 'watching', outputPath: '/tmp/out-2', files: [] });
    assert.equal(store.getSoleWatchingProjectId(), null);
    assert.deepEqual(store.getProjectOutputPaths(), ['/tmp/out-1', '/tmp/out-2']);

    // Pausing p2 restores p1 as sole watching project.
    store.upsertProject({ id: 'p2', name: 'Other', status: 'paused', outputPath: '/tmp/out-2', files: [] });
    assert.equal(store.getSoleWatchingProjectId(), 'p1');

    // Rollback reloads memory maps cleanly and bumps revisions.
    assert.throws(() => {
      store.transaction(() => {
        store.upsertProject({ id: 'p1', name: 'Figma Project', status: 'paused', outputPath: '/tmp/out-9', files: [] });
        throw new Error('force_rollback');
      });
    }, /force_rollback/);
    assert.equal(store.getSoleWatchingProjectId(), 'p1');
    assert.deepEqual(store.getProjectOutputPaths(), ['/tmp/out-1', '/tmp/out-2']);
    assert.ok(store.getProjectRevisionById('p1') > rev3);

    store.delete('projects');
    assert.equal(store.getSoleWatchingProjectId(), null);
    assert.equal(store.getProjectRevisionById('p1'), null);
    assert.deepEqual(store.getProjectOutputPaths(), []);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix 1: chokidar excludes Figma App Support cache folder and filters extensions before watchEventCurrent', () => {
  const startWatchingSrc = extractTopLevelFunction('startWatching');
  assert.doesNotMatch(startWatchingSrc, /watchPaths\.push\(figmaDir\)/);

  const addStart = startWatchingSrc.indexOf("watcher.on('add'");
  const addEnd = startWatchingSrc.indexOf("watcher.on('change'", addStart);
  assert.ok(addStart > 0 && addEnd > addStart);
  const addHandler = startWatchingSrc.slice(addStart, addEnd);
  assert.ok(
    addHandler.indexOf('if (!PRIMARY_DESIGN_EXTENSIONS.has(ext)) return;') <
    addHandler.indexOf('if (!watchEventCurrent(filePath)) return;'),
    'chokidar add handler must reject non-primary extensions before watchEventCurrent'
  );

  const changeHandler = startWatchingSrc.slice(addEnd, startWatchingSrc.indexOf('watchers.set(projectId', addEnd));
  assert.ok(
    changeHandler.indexOf('if (!PRIMARY_DESIGN_EXTENSIONS.has(ext)) return;') <
    changeHandler.indexOf('if (!watchEventCurrent(filePath)) return;'),
    'chokidar change handler must reject non-primary extensions before watchEventCurrent'
  );
  assert.ok(
    changeHandler.indexOf('if (!PRIMARY_DESIGN_EXTENSIONS.has(ext)) return;') <
    changeHandler.indexOf('setTimeout(resolve, 500)'),
    'chokidar change handler must reject non-primary extensions before sleeping 500ms'
  );
  assert.doesNotMatch(changeHandler, /name\.includes\('~'\)/, 'change handler preserves tilde filenames in default roots');
});

test('Fix 1: isActiveWatchingProject uses O(1) SQLite status lookup without calling getProjects', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-active-watch-'));
  const realDir = fs.realpathSync.native(dir);
  const store = new CrateSqliteStore({ userDataRealPath: realDir, defaults: { projects: [] } });
  try {
    store.upsertProject({ id: 'p1', name: 'P1', status: 'watching', files: [] });
    let getProjectsCalls = 0;
    const context = {
      store,
      watchingActivationTokens: new Map([['p1', 'tok-1']]),
      projectCheckReadFor: () => null,
      getProjects: () => {
        getProjectsCalls += 1;
        return store.get('projects', []);
      },
    };
    vm.createContext(context);
    vm.runInContext(extractTopLevelFunction('isActiveWatchingProject'), context);

    assert.equal(context.isActiveWatchingProject('p1', 'tok-1'), true);
    assert.equal(context.isActiveWatchingProject('p1', 'wrong-tok'), false);
    assert.equal(context.isActiveWatchingProject('p2', null), false);
    assert.equal(getProjectsCalls, 0, 'SQLite fast path should never parse all projects');

    // Foreign/look-alike read object still falls back to getProjects().
    assert.equal(context.isActiveWatchingProject('p1', null, { foreign: true }), true);
    assert.equal(getProjectsCalls, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix 3: getPackageReviewSourceFingerprint deduplicates parent stats per call and re-checks across calls', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fp-507-'));
  const files = [];
  for (let i = 0; i < 60; i += 1) {
    const fp = path.join(dir, `asset_${i}.png`);
    fs.writeFileSync(fp, Buffer.alloc(64, i));
    files.push({ path: fp, name: `asset_${i}.png`, ext: '.png' });
  }
  try {
    let parentLstatCount = 0;
    let fileLstatCount = 0;
    const wrappedFs = {
      ...fs,
      lstatSync(target, opts) {
        if (path.resolve(target) === path.resolve(dir)) parentLstatCount += 1;
        else fileLstatCount += 1;
        return fs.lstatSync(target, opts);
      },
    };
    const context = {
      fs: wrappedFs,
      path,
      crypto,
      Set, Map, Array, BigInt, String, JSON, Error,
      isScanOnSaveEmbeddedPsdFile: () => false,
      normalizeTrackedFilePath: p => (typeof p === 'string' && p ? fs.realpathSync.native(path.resolve(p)).toLowerCase() : ''),
    };
    vm.createContext(context);
    vm.runInContext([
      extractTopLevelFunction('packageReviewStatValue'),
      extractTopLevelFunction('serializePackageReviewStat'),
      extractTopLevelFunction('serializePackageReviewIdentityStat'),
      extractTopLevelFunction('getPackageReviewParentFingerprint'),
      extractTopLevelFunction('getPackageReviewSourceFingerprint'),
      extractTopLevelFunction('captureWorkingSourcePresentationDiskInput'),
    ].join('\n'), context);

    const membership = { requiredByPath: new Map(), facts: new Map(), counts: {}, blocked: false };
    const hash1 = context.captureWorkingSourcePresentationDiskInput(files, membership);
    assert.equal(parentLstatCount, 1, 'shared parent directory should be lstat-checked only once per fence call');
    assert.equal(fileLstatCount, files.length, 'each file should still be lstat-checked once per fence call');

    const hash2 = context.captureWorkingSourcePresentationDiskInput(files, membership);
    assert.equal(hash2, hash1);
    assert.equal(parentLstatCount, 2, 'second fence call must independently re-verify parent directory');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix 3: isAssetReviewFileExcluded with exclusionContext matches 2-arg semantics across 507 files', () => {
  const files = [];
  const excludedAssetKeys = [];
  for (let i = 0; i < 507; i += 1) {
    const fp = `/fake/figma/asset_${i}.png`;
    const origin = i < 504 ? 'existing' : 'added';
    files.push({ path: fp, name: `asset_${i}.png`, ext: '.png', assetOrigin: origin, projectRole: 'asset' });
    if (i < 504) excludedAssetKeys.push(fp);
  }
  const project = {
    id: 'p-507',
    files,
    excludedAssetKeys,
    assetBaseline: { schemaVersion: 1, status: 'skipped', decision: 'skip' },
  };
  const context = {
    Set,
    getAssetReviewExclusionKey: f => f?.path || null,
    inferProjectFileRole: f => f?.projectRole || 'asset',
    getAssetReviewContentFingerprint: () => null,
    isPackageContentFingerprint: () => false,
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('createAssetReviewExclusionContext'),
    extractTopLevelFunction('getIndividualAssetContentExclusions'),
    extractTopLevelFunction('isAssetReviewFileExcluded'),
  ].join('\n'), context);

  const ctx = context.createAssetReviewExclusionContext(project);
  let excludedCount = 0;
  for (const file of files) {
    const withCtx = context.isAssetReviewFileExcluded(project, file, ctx);
    const withoutCtx = context.isAssetReviewFileExcluded(project, file);
    assert.equal(withCtx, withoutCtx);
    if (withCtx) excludedCount += 1;
  }
  assert.equal(excludedCount, 504);
});

test('Fix 4: fileVisualProjectCache hits on CrateSqliteStore clones and invalidates on write or epoch clear', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-visual-cache-'));
  const realDir = fs.realpathSync.native(dir);
  const store = new CrateSqliteStore({ userDataRealPath: realDir, defaults: { projects: [] } });
  try {
    const project = {
      id: 'p-vis',
      name: 'Vis',
      status: 'watching',
      files: [{ path: '/tmp/a.png', name: 'a.png', ext: '.png', addedAt: 1, assetOrigin: 'added', projectRole: 'asset' }],
      pendingFiles: [],
    };
    store.upsertProject(project);
    let getProjectByIdCalls = 0;
    const origGetProjectById = store.getProjectById.bind(store);
    store.getProjectById = id => {
      getProjectByIdCalls += 1;
      return origGetProjectById(id);
    };

    const context = {
      store,
      Map,
      fileVisualProjectCache: new Map(),
      fileVisualProjectCacheEpochs: new Map(),
      fileVisualProjectCacheGeneration: 0,
      rasterThumbnailCacheGeneration: 0,
      rasterThumbnailMemoryCache: new Map(),
      embeddedPsdReviewCache: new Map(),
      getIllustratorActivationScope: () => null,
      resolveProjectOwnedFileVisualRecord: () => { throw new Error('should not fall back on cache hit'); },
      createProjectFileVisualIdentity: () => { throw new Error('should not recompute identity on cache hit'); },
    };
    vm.createContext(context);
    vm.runInContext([
      extractTopLevelFunction('getFileVisualProjectCacheEpoch'),
      extractTopLevelFunction('clearFileVisualProjectCache'),
      extractTopLevelFunction('getCurrentFileVisualProjectCache'),
      extractTopLevelFunction('getProjectOwnedFileVisualRequestError'),
    ].join('\n'), context);

    const rev = store.getProjectRevisionById('p-vis');
    const epoch = context.getFileVisualProjectCacheEpoch('p-vis');
    const file = project.files[0];
    const visualIdentity = 'a'.repeat(43);
    const visualRevision = 'b'.repeat(43);
    context.fileVisualProjectCache.set('p-vis', {
      storeRef: new WeakRef(store),
      epoch,
      generation: context.fileVisualProjectCacheGeneration,
      projectRevision: rev,
      project,
      files: project.files,
      pendingFiles: project.pendingFiles,
      illustratorScope: null,
      visualRecords: new Map([[visualIdentity, { file, visualRevision }]]),
    });

    // Fresh JSON.parse clone from SQLite still hits cache!
    const freshClone = origGetProjectById('p-vis');
    assert.notEqual(freshClone, project);
    assert.ok(context.getCurrentFileVisualProjectCache('p-vis', freshClone), 'fresh SQLite clone must hit revision-keyed cache');

    // Request-error validation hits cache with ZERO store.getProjectById JSON parses.
    const err = context.getProjectOwnedFileVisualRequestError({
      projectId: 'p-vis',
      visualIdentity,
      visualRevision,
      requestStore: store,
      requestEpoch: epoch,
      requestProject: project,
      requestFile: file,
    });
    assert.equal(err, null);
    assert.equal(getProjectByIdCalls, 0, 'request error check should not parse project JSON on cache hit');

    // Writing a changed project immediately invalidates the cache via monotonic revision.
    store.upsertProject({ ...project, name: 'Vis Updated' });
    assert.equal(context.getCurrentFileVisualProjectCache('p-vis', null), null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix 6: two-stage async Figma cache write installs 0o600 files atomically and cleans up on failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-figma-async-write-'));
  const realDir = fs.realpathSync.native(dir);
  try {
    const context = {
      fs,
      path,
      crypto,
      Buffer,
      Error,
      process,
      OWNER_ONLY_FILE_MODE: 0o600,
      cacheSafetyError: (label, reason) => new Error(`Unsafe cache path: ${label} (${reason})`),
      safeRealpath: target => fs.realpathSync.native(target),
      isPathInsideDirectory: (parent, child) => {
        const rel = path.relative(parent, child);
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      },
    };
    vm.createContext(context);
    vm.runInContext([
      extractTopLevelFunction('safeCacheTempPath'),
      extractTopLevelFunction('isDirectCacheChild'),
      extractTopLevelFunction('captureCacheDirectoryIdentity'),
      extractTopLevelFunction('assertCacheDirectoryIdentity'),
      extractTopLevelFunction('assertCacheFileDescriptorIdentity'),
      extractTopLevelFunction('openVerifiedCacheFileSync'),
      extractTopLevelFunction('getVerifiedCacheFileStatSync'),
      extractTopLevelFunction('cleanupOwnedCacheFilePathSync'),
      extractTopLevelFunction('readOwnerOnlyCacheFileAsync'),
      extractTopLevelFunction('stageOwnerOnlyCacheFileAsync'),
      extractTopLevelFunction('commitStagedOwnerOnlyCacheFileSync'),
    ].join('\n'), context);

    const targetPath = path.join(realDir, 'asset.png');
    const payload = Buffer.from('figma-png-bytes-1234567890');
    const staged = await context.stageOwnerOnlyCacheFileAsync(targetPath, payload, realDir, 0o600);
    assert.equal(staged.committed, false);
    assert.equal(fs.existsSync(targetPath), false);
    assert.equal(fs.existsSync(staged.tempPath), true);

    context.commitStagedOwnerOnlyCacheFileSync(staged, targetPath, realDir, 0o600);
    assert.equal(staged.committed, true);
    assert.equal(fs.existsSync(staged.tempPath), false);
    assert.deepEqual(fs.readFileSync(targetPath), payload);
    assert.equal(fs.statSync(targetPath).mode & 0o777, 0o600);

    // Async read returns matching bytes and stat.
    const readBack = await context.readOwnerOnlyCacheFileAsync(targetPath, realDir, 'figma-cache-file', 0o600);
    assert.deepEqual(readBack.bytes, payload);

    // Cleanup removes uncommitted temp file safely.
    const staged2 = await context.stageOwnerOnlyCacheFileAsync(targetPath, Buffer.from('other'), realDir, 0o600);
    assert.equal(fs.existsSync(staged2.tempPath), true);
    context.cleanupOwnedCacheFilePathSync(staged2.tempPath, staged2.writtenIdentity);
    assert.equal(fs.existsSync(staged2.tempPath), false);
    assert.deepEqual(fs.readdirSync(realDir), ['asset.png']);

    // Symlink target fails closed before staging any temp file.
    const outsidePath = path.join(os.tmpdir(), `crate-outside-${Date.now()}.png`);
    fs.writeFileSync(outsidePath, 'secret');
    const linkPath = path.join(realDir, 'evil.png');
    fs.symlinkSync(outsidePath, linkPath);
    try {
      await assert.rejects(
        () => context.stageOwnerOnlyCacheFileAsync(linkPath, payload, realDir, 0o600),
        /Unsafe cache path:/
      );
      assert.deepEqual(fs.readdirSync(realDir).sort(), ['asset.png', 'evil.png']);
    } finally {
      try { fs.unlinkSync(outsidePath); } catch (_) {}
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2C: 500 deferred Figma rows compute visual revision, fingerprint, and exclusion with zero disk lstat calls', () => {
  let lstatCalls = 0;
  const wrappedFs = {
    ...fs,
    lstatSync() {
      lstatCalls += 1;
      throw new Error('deferred Figma row must not touch disk via lstatSync');
    },
    statSync() {
      lstatCalls += 1;
      throw new Error('deferred Figma row must not touch disk via statSync');
    },
  };
  const files = [];
  for (let i = 0; i < 500; i += 1) {
    files.push({
      fileId: `figma-asset:FIG500:img-${i}`,
      path: null,
      name: `Hero ${i}.v2`,
      ext: '',
      addedAt: 1,
      source: 'figma-auto',
      figmaFileKey: 'FIG500',
      figmaLayerName: `Hero ${i}.v2`,
      figmaBytesDeferred: true,
      figmaAssetIdentity: `img-${i}`,
      figmaAssetDedupKey: `FIG500:img-${i}`,
      assetOrigin: 'existing',
      projectRole: 'asset',
    });
  }
  const project = {
    id: 'p-deferred-500',
    files,
    excludedAssetKeys: files.slice(0, 250).map(file => file.fileId),
    assetBaseline: { schemaVersion: 1, status: 'included', decision: 'include', establishedAt: 1 },
  };
  const context = {
    fs: wrappedFs,
    path,
    crypto,
    Set, Map, Array, String, JSON, Error,
    FIGMA_LOGICAL_FILE_ID_PREFIX: 'figma-asset:',
    EMBEDDED_MEDIA_EXTENSIONS: new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']),
    fileVisualIdentitySecret: crypto.randomBytes(32),
    isScanOnSaveEmbeddedPsdFile: () => false,
    inferProjectFileRole: file => file?.projectRole || 'asset',
    getAssetReviewExclusionKey: file => (file?.fileId || file?.path || null),
    isPackageContentFingerprint: () => false,
    normalizeTrackedFilePath: p => (typeof p === 'string' && p ? p.toLowerCase() : ''),
    getTrackedFileDedupKey: file => (file?.fileId || file?.path || ''),
    getPackageReviewSourceFingerprint: () => null,
    readStablePsdForPackageReview: () => ({ linkedFiles: [] }),
    findEmbeddedPsdLinkedFileMatch: () => null,
    getEmbeddedPsdResourceFingerprint: () => ({ contentFingerprint: null }),
    assetContentFingerprintCache: new Map(),
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('isLogicalFigmaAssetFile'),
    extractTopLevelFunction('isDeferredFigmaAssetFile'),
    extractTopLevelFunction('getAssetReviewContentFingerprint'),
    extractTopLevelFunction('createAssetReviewExclusionContext'),
    extractTopLevelFunction('getIndividualAssetContentExclusions'),
    extractTopLevelFunction('isAssetReviewFileExcluded'),
  ].join('\n'), context);

  const startedAt = Date.now();
  const exclusionCtx = context.createAssetReviewExclusionContext(project);
  let excludedCount = 0;
  for (const file of files) {
    assert.equal(context.isDeferredFigmaAssetFile(file), true);
    assert.equal(context.getAssetReviewContentFingerprint(file), null);
    if (context.isAssetReviewFileExcluded(project, file, exclusionCtx)) excludedCount += 1;
  }
  const elapsedMs = Date.now() - startedAt;
  assert.equal(excludedCount, 250);
  assert.equal(lstatCalls, 0, '500 deferred Figma rows perform zero disk stat/lstat calls');
  assert.ok(elapsedMs < 250, `500 deferred rows exclusion/fingerprint pass stayed fast (${elapsedMs} ms)`);
});

test('Phase 2C Blocker 1: lsof second pass tolerates deferred Figma rows and preserves 2B project-root scoping', async () => {
  const home = '/Users/tester';
  const projectId = '00000000-0000-4000-8000-0000000000c1';
  const cacheDir = `${home}/.crate/figma-assets/${projectId}`;
  const allowedPsd = `${home}/Desktop/OpenDoc.psd`;
  const outsidePsd = `${home}/OutsideRoot/StaleDoc.psd`;
  const deferredRow = {
    fileId: 'figma-asset:FIG1:img-1',
    path: null,
    name: 'Hero',
    ext: '',
    addedAt: 1,
    source: 'figma-auto',
    figmaFileKey: 'FIG1',
    figmaBytesDeferred: true,
    figmaAssetIdentity: 'img-1',
    figmaAssetDedupKey: 'FIG1:img-1',
    assetOrigin: 'existing',
    projectRole: 'asset',
  };
  const project = {
    id: projectId,
    status: 'watching',
    files: [deferredRow],
    pendingFiles: [],
  };
  const stagedPaths = [];
  const pollErrors = [];
  const lsofLines = [
    'p4242',
    'f10',
    'tREG',
    `n${allowedPsd}`,
    'f11',
    'tREG',
    `n${outsidePsd}`,
  ].join('\n') + '\n';

  const context = {
    path,
    os: { homedir: () => home },
    console: {
      log: () => {},
      warn: () => {},
      error: (...args) => pollErrors.push(args.join(' ')),
    },
    Set, Map, Array, String, Number, Date, Promise, Error, parseInt,
    FIGMA_LOGICAL_FILE_ID_PREFIX: 'figma-asset:',
    DESIGN_FILE_EXTENSIONS: new Set(['.psd', '.ai', '.indd', '.png', '.jpg']),
    PRIMARY_DESIGN_EXTENSIONS: new Set(['.psd', '.ai', '.indd']),
    SCAN_ON_OPEN_EXTENSIONS: new Set(['.psd', '.ai', '.indd']),
    LSOF_IMAGE_EXTENSIONS: new Set(['.png', '.jpg']),
    LSOF_SKIP_APPS: [],
    LIVE_CAPTURE_STATES: { OBSERVED: 'observed', PENDING: 'pending' },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add', PENDING_CANDIDATE: 'pending-candidate' },
    lsofInProgress: new Set(),
    designAppRunningCache: new Map(),
    scannedDesignFiles: new Map(),
    designFilePids: new Map(),
    lastFileActivity: new Map(),
    inactivityNotified: new Set(),
    store: { hasWorkingSourceLocators: () => false },
    figmaProjectCacheDirPath: id => `${home}/.crate/figma-assets/${id}`,
    isActiveWatchingProject: () => true,
    getWatcherCoordinator: () => ({ isCurrent: () => true }),
    getFreshActiveWatchingProject: () => project,
    getRunningDesignAppPids: cb => cb([4242], new Map([[4242, '/Applications/Adobe Photoshop.app/Contents/MacOS/Adobe Photoshop']])),
    canUseNativeProcessWatcher: () => false,
    exec: (_cmd, _opts, cb) => cb(null, lsofLines),
    isAllowedLsofPathForApp: () => true,
    getExactAppFamilyMarker: family => family,
    isIllustratorScopedFileAllowed: () => true,
    runScanOnOpen: async () => null,
    refreshWorkingSourceLocators: async () => {},
    createIllustratorProjectFilePathSnapshot: files => ({ paths: files.map(f => f.path).filter(Boolean) }),
    getNormalizedPathSet: files => new Set((files || []).map(f => f.path).filter(Boolean)),
    normalizeTrackedFilePath: p => (typeof p === 'string' ? p : ''),
    getDesignAppProcessIdentity: () => ({ appFamily: 'photoshop' }),
    buildAutoCaptureFileEntry: (filePath, source, extra) => ({ path: filePath, name: path.basename(filePath), source, ...extra }),
    getKnownPackageOutputPaths: () => new Set(),
    stageLiveObservedFile: (proj, entry) => {
      stagedPaths.push(entry.path);
      proj.files.push(entry);
      return { changed: true, evidenceChanged: false, decision: 'direct-add' };
    },
    recordLsofAcceptedFileProvenance: () => {},
    deduplicateFiles: files => files,
    mutateProject: (_id, fn) => fn(project),
    sendProjectFileStateToRenderer: () => {},
    finishLsofPoll: (id, onComplete) => { context.lsofInProgress.delete(id); onComplete(); },
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('isLogicalFigmaAssetFile'),
    extractTopLevelFunction('isDeferredFigmaAssetFile'),
    extractTopLevelFunction('pollLsofForProjectCore'),
  ].join('\n'), context);

  await new Promise(resolve => context.pollLsofForProjectCore(projectId, 1, resolve, null));

  assert.deepEqual(pollErrors, [], 'lsof second pass must not throw on deferred path:null Figma rows');
  assert.deepEqual(stagedPaths, [allowedPsd], 'allowed workspace candidate stages while outside-root candidate respects 2B cache-dir anchor scoping');
  assert.equal(cacheDir.startsWith(home + '/'), true);
});

test('Phase 2C Blocker 2: isObservedPrimarySourceFile returns false for deferred rows and selection keeps memoized dedup', async () => {
  const deferredFiles = Array.from({ length: 20 }, (_, i) => ({
    fileId: `figma-asset:FIG2:img-${i}`,
    path: null,
    name: `Hero ${i}`,
    ext: '',
    addedAt: 1,
    source: 'figma-auto',
    figmaFileKey: 'FIG2',
    figmaBytesDeferred: true,
    figmaAssetIdentity: `img-${i}`,
    figmaAssetDedupKey: `FIG2:img-${i}`,
    assetOrigin: 'existing',
    projectRole: 'asset',
  }));
  const localFiles = Array.from({ length: 10 }, (_, i) => ({
    path: `/fake/project/local-${i}.png`,
    name: `local-${i}.png`,
    ext: '.png',
    addedAt: 1,
    source: 'chokidar-add',
    assetOrigin: 'added',
    projectRole: 'asset',
  }));
  const project = {
    id: 'p-select-deferred',
    files: [...deferredFiles, ...localFiles],
    excludedAssetKeys: [],
    assetBaseline: { schemaVersion: 1, status: 'included', decision: 'include', establishedAt: 1 },
  };
  let observedChecks = 0;
  const dedupCallArgLengths = [];
  const context = {
    path,
    console: { log: () => {}, warn: () => {} },
    Set, Map, Array, String, Promise, Error,
    FIGMA_LOGICAL_FILE_ID_PREFIX: 'figma-asset:',
    FIGMA_SCOPE_CURRENT_PAGE: 'current-page',
    PRIMARY_DESIGN_EXTENSIONS: new Set(['.psd', '.ai', '.indd', '.key', '.pptx', '.sketch']),
    getIllustratorScopedProjectView: p => p,
    normalizeTrackedFilePath: p => (typeof p === 'string' && p ? p.toLowerCase() : ''),
    getTrackedFileDedupKey: (f, pathOf) => (f?.fileId || (pathOf ? pathOf(f?.path) : f?.path) || ''),
    deduplicateFiles: (files, keyFn) => {
      dedupCallArgLengths.push(arguments.length);
      return keyFn ? files : files;
    },
    createAssetReviewExclusionContext: () => ({}),
    getWorkingSourceMembership: () => ({ facts: new Map() }),
    isAssetReviewFileExcluded: () => false,
    isBroadObserverOnlyAcceptedFile: () => false,
    getProjectFigmaScopeMode: () => 'current-page',
    shouldIncludeFigmaAssetForPackaging: () => true,
    shouldKeepObservedSourceFileForPackaging: async () => {
      observedChecks += 1;
      throw new Error('deferred Figma row must never be awaited as an observed primary source');
    },
    hasWorkingSourceSelectionState: () => true,
    deduplicatePackageSourceMastersForOutput: (_p, files) => files,
  };
  context.deduplicateFiles = function deduplicateFilesSpy(files, keyFn) {
    dedupCallArgLengths.push(typeof keyFn === 'function' ? 2 : 1);
    return files;
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('isLogicalFigmaAssetFile'),
    extractTopLevelFunction('isDeferredFigmaAssetFile'),
    extractTopLevelFunction('isObservedPrimarySourceFile'),
    extractTopLevelFunction('selectProjectFilesForPackagingSnapshot'),
  ].join('\n'), context);

  assert.strictEqual(context.isObservedPrimarySourceFile(deferredFiles[0]), false);
  const selected = await context.selectProjectFilesForPackagingSnapshot(project);
  assert.equal(selected.length, 30);
  assert.equal(observedChecks, 0, 'selection must not await observed-source checks for deferred Figma rows');
  assert.deepEqual(dedupCallArgLengths, [2, 2], 'final deduplicateFiles must retain the per-call memoized key function');
});

test('Phase 2C Blocker 3: Package relay shares one bounded wait across first-import + hydration and returns immediately post-scan', async () => {
  const projectId = 'p-relay-budget';
  let firstImportFinishedResolve;
  const firstImportRun = {
    projectId,
    progressDone: 0,
    progressTotal: 5,
    finished: { promise: new Promise(resolve => { firstImportFinishedResolve = resolve; }) },
  };
  let hydrationFinishedResolve;
  let hydrationStarts = 0;
  const hydrationRun = {
    projectId,
    progressDone: 0,
    progressTotal: 51,
    finished: { promise: new Promise(resolve => { hydrationFinishedResolve = resolve; }) },
  };
  const project = {
    id: projectId,
    assetBaseline: { schemaVersion: 1, status: 'included', decision: 'include', establishedAt: 1 },
    files: [{ fileId: 'figma-asset:F:1', path: null, source: 'figma-auto', figmaBytesDeferred: true }],
  };
  const context = {
    Array, Date, Math, Number, Promise, setTimeout, clearTimeout,
    FIGMA_PACKAGE_IMPORT_WAIT_SLICE_MS: 120,
    FIGMA_FIRST_IMPORT_CLICK_STOPPED: Symbol('stopped'),
    FIGMA_ASSETS_UNAVAILABLE_ERROR: 'figma_assets_unavailable',
    figmaConnectionGeneration: 1,
    figmaPackageTransferBlocks: new Map(),
    getProjectByIdFast: () => project,
    classifyFigmaImportState: () => 'not-imported',
    getActiveWatchingActivationToken: () => 1,
    captureProjectOperation: () => ({ current: () => true, close: () => {} }),
    getFigmaScopeRevision: () => 1,
    startOrJoinFigmaFirstImport: async () => ({ result: { outcome: 'started' }, run: firstImportRun }),
    figmaFirstImportStatusResult: (run, outcome) => ({ outcome, phase: 'first-import', done: run.progressDone, total: run.progressTotal }),
    figmaFirstImportPackageBlocked: () => ({ error: 'blocked' }),
    isFigmaHydrationAssetSettledForPackage: () => true,
    findIncludedFigmaRowsNeedingHydration: async () => project.files,
    startOrJoinFigmaHydration: () => { hydrationStarts += 1; return hydrationRun; },
    figmaHydrationStatusResult: (run, outcome) => ({ outcome, phase: 'hydrating', done: run.progressDone, total: run.progressTotal }),
    figmaAssetsUnavailablePackageBlocked: () => ({ error: 'figma_assets_unavailable' }),
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('isDeferredFigmaAssetFile'),
    extractTopLevelFunction('continuePackageThroughFigmaFirstImport'),
    extractTopLevelFunction('continuePackageThroughFigmaHydration'),
  ].join('\n'), context);

  // Stacked case: first import finishes at 85 ms, hydration stays in flight —
  // shared 120 ms deadline means combined wait stays bounded near 120 ms (never 240 ms).
  const startedAt = Date.now();
  const sharedDeadline = startedAt + 120;
  setTimeout(() => firstImportFinishedResolve({ kind: 'released-complete' }), 85);
  const firstResult = await context.continuePackageThroughFigmaFirstImport(projectId, { deadlineAt: sharedDeadline });
  assert.equal(firstResult, null);
  const preHydrationResult = await context.continuePackageThroughFigmaHydration(projectId, { deadlineAt: sharedDeadline });
  const combinedMs = Date.now() - startedAt;
  assert.equal(preHydrationResult?.figmaImport?.outcome, 'running');
  assert.equal(preHydrationResult?.figmaImport?.phase, 'hydrating');
  assert.ok(combinedMs < 200, `shared relay deadline must not stack two full slices (elapsed=${combinedMs} ms)`);

  // Post-scan case: returnImmediately returns running promptly with zero extra wait slice.
  const postStart = Date.now();
  const postResult = await context.continuePackageThroughFigmaHydration(projectId, { returnImmediately: true });
  const postMs = Date.now() - postStart;
  assert.equal(postResult?.figmaImport?.outcome, 'running');
  assert.equal(postResult?.figmaImport?.phase, 'hydrating');
  assert.ok(postMs < 50, `post-scan returnImmediately must not wait a slice (elapsed=${postMs} ms)`);
  assert.equal(hydrationStarts, 2);
  hydrationFinishedResolve({ kind: 'hydrated' });
});

test('Phase 2C Round 2: hydration lookup short-circuits with zero selection/stat work for non-Figma, already-hydrated, excluded, and out-of-scope projects', async () => {
  let selectionCalls = 0;
  let statCalls = 0;
  const makeDeferred = (id, pageId = '1:1') => ({
    fileId: `figma-asset:FIG1:${id}`,
    path: null,
    name: `Hero ${id}`,
    ext: '',
    source: 'figma-auto',
    figmaFileKey: 'FIG1',
    figmaPageId: pageId,
    figmaBytesDeferred: true,
    figmaAssetIdentity: id,
    figmaAssetDedupKey: `FIG1:${id}`,
    assetOrigin: 'existing',
    projectRole: 'asset',
  });
  const makeHydrated = (id, cachePath) => ({
    path: cachePath,
    name: `Cached ${id}.png`,
    ext: '.png',
    source: 'figma-auto',
    figmaFileKey: 'FIG1',
    figmaPageId: '1:1',
    figmaAssetIdentity: id,
    figmaAssetDedupKey: `FIG1:${id}`,
    assetOrigin: 'existing',
    projectRole: 'asset',
  });
  const context = {
    Array, Set, Map, Promise, Error,
    FIGMA_LOGICAL_FILE_ID_PREFIX: 'figma-asset:',
    getFigmaAssetDedupKey: file => file.figmaAssetDedupKey,
    figmaPackageAssetChecks: new Map(),
    figmaTrackedFileMatchesKey: (entry, key) => entry.key === key,
    isFigmaHydrationAssetSettledForPackage: p => !!p && !['decision-required', 'awaiting-first-scan'].includes(p.assetBaseline?.status),
    createAssetReviewExclusionContext: p => ({ excluded: new Set(p.excludedAssetKeys || []) }),
    isAssetReviewFileExcluded: (_p, file, ctx) => ctx.excluded.has(file.fileId || file.path),
    shouldIncludeFigmaAssetForPackaging: file => file.figmaPageId === '1:1',
    selectProjectFilesForPackagingSnapshot: async p => {
      selectionCalls += 1;
      const excluded = new Set(p.excludedAssetKeys || []);
      return (p.files || []).filter(f => !excluded.has(f.fileId || f.path) && (f.source !== 'figma-auto' || f.figmaPageId === '1:1'));
    },
    getVerifiedCacheFileStatSync: () => {
      statCalls += 1;
      throw new Error('hydration lookup must never stat cached files on disk');
    },
  };
  vm.createContext(context);
  vm.runInContext([
    extractTopLevelFunction('isLogicalFigmaAssetFile'),
    extractTopLevelFunction('isDeferredFigmaAssetFile'),
    extractTopLevelFunction('linkedFigmaRenderId'),
    extractTopLevelFunction('hasPotentialIncludedDeferredFigmaRows'),
    extractTopLevelFunction('findIncludedFigmaRowsNeedingHydration'),
  ].join('\n'), context);

  const settled = { schemaVersion: 1, status: 'included', decision: 'include', establishedAt: 1 };
  const lookupHydrationRows = async (project) => {
    const result = await context.findIncludedFigmaRowsNeedingHydration(project);
    assert.equal(Array.isArray(result), true, 'hydration lookup must return an array');
    return Array.from(result);
  };

  // 1. Non-Figma project -> 0 selection calls, 0 stat calls.
  const nonFigma = { id: 'p-local', assetBaseline: settled, files: [{ path: '/a/doc.psd', source: 'lsof' }], excludedAssetKeys: [] };
  assert.deepEqual(await lookupHydrationRows(nonFigma), []);
  assert.equal(selectionCalls, 0);

  // A previously seen export must wait for the scoped document, even if included.
  const render = { ...makeDeferred('41:1'), figmaNodeId: '41:1' };
  assert.deepEqual(await lookupHydrationRows({
    id: 'p-render', assetBaseline: settled, files: [render], figmaSession: { trackedFiles: [{ key: 'FIG1' }] },
  }), []);
  assert.equal(selectionCalls, 0);

  // 2. Already-hydrated Figma project (including a legacy row whose cache file is missing on disk) -> 0 selection calls, 0 stat calls.
  const hydrated = {
    id: 'p-hydrated',
    assetBaseline: settled,
    files: [makeHydrated('legacy-missing', '/nonexistent/.crate/figma-assets/p-hydrated/missing.png'), makeHydrated('warm-ok', '/tmp/ok.png')],
    excludedAssetKeys: [],
  };
  assert.deepEqual(await lookupHydrationRows(hydrated), []);
  assert.equal(selectionCalls, 0);
  assert.equal(statCalls, 0);

  // 3. Skip Existing project (500 excluded deferred rows) -> 0 selection calls, 0 stat calls.
  const skippedRows = Array.from({ length: 500 }, (_, i) => makeDeferred(`skip-${i}`));
  const skippedProject = {
    id: 'p-skipped',
    assetBaseline: { schemaVersion: 1, status: 'skipped', decision: 'skip', establishedAt: 1 },
    files: skippedRows,
    excludedAssetKeys: skippedRows.map(f => f.fileId),
  };
  assert.deepEqual(await lookupHydrationRows(skippedProject), []);
  assert.equal(selectionCalls, 0);

  // 4. Out-of-scope deferred rows -> 0 selection calls.
  const outOfScope = { id: 'p-oos', assetBaseline: settled, files: [makeDeferred('page2', '2:2')], excludedAssetKeys: [] };
  assert.deepEqual(await lookupHydrationRows(outOfScope), []);
  assert.equal(selectionCalls, 0);

  // 5. Mixed project with 1 included in-scope deferred row + 1 legacy hydrated row + 1 excluded deferred row:
  // runs selection once, returns ONLY the included deferred row, and performs 0 disk stats.
  const incDeferred = makeDeferred('inc-1', '1:1');
  const excDeferred = makeDeferred('exc-1', '1:1');
  const mixed = {
    id: 'p-mixed',
    assetBaseline: settled,
    files: [incDeferred, excDeferred, makeHydrated('legacy-missing', '/nonexistent/missing.png')],
    excludedAssetKeys: [excDeferred.fileId],
  };
  const needed = await lookupHydrationRows(mixed);
  assert.equal(selectionCalls, 1);
  assert.equal(statCalls, 0);
  assert.deepEqual(needed.map(f => f.fileId), [incDeferred.fileId]);
  context.figmaPackageAssetChecks.set(mixed.id, new Map([[incDeferred.figmaAssetDedupKey, { absentPlacement: true }]]));
  assert.deepEqual(await lookupHydrationRows(mixed), [], 'a confirmed off-page placement cannot be hydrated');
  assert.equal(statCalls, 0);
});

test('active watcher duplicate checks use exact paths and never survive replacement, rollback or deletion', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-watch-index-')));
  const store = new CrateSqliteStore({ userDataRealPath: root });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'a', status: 'watching', watchStartedAt: 10,
    files: [{ path: '/Desktop/Logo.png' }, { path: null }], pendingFiles: [{ path: '/other/B.png' }],
    excludedAssetKeys: [], liveEvidenceLedger: { candidates: { prior: { latest: { quarantined: true } } } } };
  store.upsertProject(project);
  const index = store.getWatcherPathIndex('a');
  assert.equal(index.has('/Desktop/Logo.png'), true);
  assert.equal(index.has('/Desktop/logo.png'), false);
  assert.equal(index.has('/other/B.png'), true);
  assert.equal(index.has(null), false);
  assert.equal(index.watchStartedAt, 10);
  assert.equal(index.observations.hasDirectory('/Desktop'), true);
  assert.equal(index.observations.hasDirectory('/other'), true);
  index.observations.latest('prior').quarantined = false;
  assert.equal(index.observations.latest('prior').quarantined, true);
  project.files[0].path = '/Desktop/Replaced.png';
  assert.equal(store.getWatcherPathIndex('a'), index);
  assert.equal(index.has(project.files[0].path), false);
  store.upsertProject(project);
  assert.equal(store.getWatcherPathIndex('a').has('/Desktop/Logo.png'), false);
  assert.throws(() => store.transaction(() => {
    store.upsertProject({ ...project, pendingFiles: [], excludedAssetKeys: ['excluded'] });
    assert.equal(store.getWatcherPathIndex('a').has('/other/B.png'), false);
    assert.equal(store.getWatcherPathIndex('a').observations, null);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.getWatcherPathIndex('a').has('/other/B.png'), true);
  assert.equal(store.getWatcherPathIndex('a').observations.hasDirectory('/other'), true);
  store.upsertProject({ ...project, files: [{ path: 'relative.png' }] });
  assert.equal(store.getWatcherPathIndex('a').observations, null);
  store.set('projects', [{ id: 'b', status: 'watching', files: [] }]);
  assert.equal(store.getWatcherPathIndex('a'), null);
  assert.equal(store.getWatcherPathIndex('b').has('/other/B.png'), false);
  store.delete('projects');
  store.upsertProject({ id: 'a', status: 'watching', files: [] });
  assert.equal(store.getWatcherPathIndex('a').has('/other/B.png'), false);
});

test('unchanged open and last-used paths skip full reads while a removal during Spotlight still stages', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-watch-poll-')));
  const store = new CrateSqliteStore({ userDataRealPath: root });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const id = 'synthetic';
  const file = path.join(root, 'Desktop', 'known.png');
  const pending = path.join(root, 'Desktop', 'pending.png');
  const project = { id, status: 'watching', watchStartedAt: 1000,
    files: [{ path: file }], pendingFiles: [{ path: pending }] };
  store.upsertProject(project);
  const read = store.getProjectById.bind(store);
  let reads = 0, mutations = 0, queries = 0, inventories = 0, duringQuery = () => {};
  const staged = [], errors = [];
  store.getProjectById = key => { reads++; return read(key); };
  const context = vm.createContext({
    store, path, os: { homedir: () => root }, fs: { existsSync: () => true },
    console: { error: (...args) => errors.push(args) },
    captureAccountCurrent: () => () => true, isActiveWatchingProject: key => store.getSoleWatchingProjectId() === key,
    getProjectByIdFast: key => store.getProjectById(key), designAppRunningCache: new Map(),
    lsofInProgress: new Set(), lsofIdleWaiters: new Map(), scannedDesignFiles: new Map(), designFilePids: new Map(),
    getRunningDesignAppPids: cb => cb([123], new Map([[123, 'Figma']])),
    canUseNativeProcessWatcher: () => false, isAllowedLsofPathForApp: () => true,
    exec: (_cmd, _options, done) => { inventories++; done(null, 'p123\ntREG\nn' + file + '\ntREG\nn' + pending + '\n'); },
    execFileAsync: async () => { queries++; duringQuery(); return { stdout: Buffer.from(file + '\0' + pending + '\0') }; },
    DESIGN_FILE_EXTENSIONS: new Set(['.png']), LSOF_IMAGE_EXTENSIONS: new Set(['.png']), LSOF_SKIP_APPS: [],
    PRIMARY_DESIGN_EXTENSIONS: new Set(), SCAN_ON_OPEN_EXTENSIONS: new Set(),
    appendICloudWorkspaceScanDirs: dirs => dirs, getKnownPackageOutputPaths: () => [],
    isAutoCaptureExcludedPath: () => false, normalizeTrackedFilePath: p => p,
    mutateProject: (key, mutate) => { mutations++; return mutate(store.getProjectById(key)); },
    stageLiveObservedFile: (_proj, entry) => { staged.push(entry.path); return { changed: false }; },
  });
  vm.runInContext(['getNormalizedPathSet', 'finishLsofPoll', 'pollLsofForProjectCore', 'pollLastUsedForProjectCore']
    .map(extractTopLevelFunction).join('\n'), context);
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => context.pollLsofForProjectCore(id, 1, resolve));
    await context.pollLastUsedForProjectCore(id, 1);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual([inventories, queries, reads, mutations], [10, 10, 1, 0]);
  duringQuery = () => store.upsertProject({ ...project, pendingFiles: [] });
  await context.pollLastUsedForProjectCore(id, 1);
  assert.deepEqual(staged, [pending]);
  duringQuery = () => store.upsertProject({ ...project, watchStartedAt: 2000, files: [] });
  await context.pollLastUsedForProjectCore(id, 1);
  assert.deepEqual(staged, [pending]);
  assert.deepEqual(errors, []);
});
