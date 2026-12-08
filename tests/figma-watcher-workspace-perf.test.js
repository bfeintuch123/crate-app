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
