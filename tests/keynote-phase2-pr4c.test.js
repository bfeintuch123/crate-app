'use strict';

// Keynote Phase 2: every way Crate reads or copies a .key, for the three document
// forms (ZIP, Index/ + Data/ folder, Index.zip + Data/ folder). main.js is evaluated
// in sections, with the real parsers and file system. The package tests run the real
// worker in a Node child process standing in for Electron's utilityProcess, and the
// watcher tests call the production handlers directly: no Electron, Keynote or
// chokidar is used, and all documents are synthetic.
const test = require('node:test');
const assert = require('./bounded-assert');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const keynote = require('../parsers/keynote-iwa');
const safety = require('../parsers/package-safety');
const { PowerPointParser } = require('../parsers/powerpoint');
const { computeCrc32 } = require('../parsers/zip-reader');

const mainFile = path.join(__dirname, '..', 'main.js');
const mainSource = fs.readFileSync(mainFile, 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

// --- Synthetic Keynote documents ---

function varint(value) {
  const out = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) { out.push(rest); return Buffer.from(out); }
    out.push((rest % 128) + 128);
  }
}
const num = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field, value) => Buffer.concat([varint(field * 8 + 2), varint(Buffer.byteLength(value)), Buffer.from(value)]);
const object = (id, type, payload) => {
  const info = Buffer.concat([num(1, id), bytes(2, Buffer.concat([num(1, type), num(3, payload.length)]))]);
  return Buffer.concat([varint(info.length), info, payload]);
};
// .iwa chunks of Snappy literals, which is all these tests need.
function iwa(...objects) {
  const data = Buffer.concat(objects), out = [];
  for (let at = 0; at < data.length; at += 60) {
    const part = data.subarray(at, at + 60);
    const block = Buffer.concat([varint(part.length), Buffer.from([(part.length - 1) << 2]), part]);
    out.push(Buffer.from([0, block.length, 0, 0]), block);
  }
  return Buffer.concat(out);
}
const dataInfo = (id, preferred, name) => bytes(4, Buffer.concat([num(1, id), bytes(3, preferred), bytes(4, name)]));
const metadata = (used, infos) => iwa(object(1, 11006, Buffer.concat([
  bytes(3, Buffer.concat([num(1, 2), bytes(2, 'Slide'), ...used.map(id => bytes(7, num(1, id)))])), ...infos,
])));

const LINK = '/Users/synthetic/Linked Art.png';
const STALE_LINK = '/Users/synthetic/stale.psd';
const THEME = 'bg-0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0.png';
const photo = Buffer.alloc(3000, 7), clip = Buffer.alloc(2500, 5), scan = Buffer.alloc(1500, 9), song = Buffer.alloc(2000, 8);
const stale = Buffer.concat([Buffer.alloc(1200, 6), Buffer.from(`\0${STALE_LINK}\0`)]);

// Slide media: a photo, its thumbnail, a movie, a song, a BMP, a theme image, and
// a picture that was deleted from the slides but is still stored in the document.
function contents(overrides = {}) {
  return Object.entries({
    'Index/Metadata.iwa': metadata([10, 11, 12, 13, 14, 15], [
      dataInfo(10, 'photo.jpg', 'photo-1010.jpg'), dataInfo(11, 'photo-small.jpg', 'photo-small-1011.jpg'),
      dataInfo(12, 'clip.mp4', 'clip-1012.mp4'), dataInfo(13, 'song.mp3', 'song-1013.mp3'),
      dataInfo(14, 'scan.bmp', 'scan-1014.bmp'), dataInfo(15, THEME, THEME), dataInfo(16, 'stale.png', 'stale-1016.png'),
    ]),
    'Index/Document.iwa': iwa(object(3, 1, bytes(3, `${LINK}\0`))),
    'Data/photo-1010.jpg': photo, 'Data/photo-small-1011.jpg': Buffer.alloc(900, 1), 'Data/clip-1012.mp4': clip,
    'Data/song-1013.mp3': song, 'Data/scan-1014.bmp': scan, [`Data/${THEME}`]: Buffer.alloc(800, 2),
    'Data/stale-1016.png': stale, 'Metadata/Properties.plist': '<plist/>', ...overrides,
  }).filter(([, data]) => data !== null);
}

function zip(items) {
  const parts = [], directory = [];
  let offset = 0;
  for (const [name, value] of items) {
    const data = Buffer.from(value), nameBytes = Buffer.from(name), packed = zlib.deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(computeCrc32(data) >>> 0, 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('504b01021400', 'hex'), common, tail, nameBytes);
    parts.push(Buffer.from('504b0304', 'hex'), common, nameBytes, packed);
    offset += 30 + nameBytes.length + packed.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

const FORMS = ['zip', 'folder', 'index-zip'];
function makeKey(dir, form, { name = 'Deck.key', overrides = {} } = {}) {
  const target = path.join(dir, name);
  let items = contents(overrides);
  if (form === 'zip') { fs.writeFileSync(target, zip(items)); return target; }
  const isIndex = ([entry]) => entry.startsWith('Index/');
  if (form === 'index-zip') items = [['Index.zip', zip(items.filter(isIndex))], ...items.filter(item => !isIndex(item))];
  for (const [entry, data] of items) {
    fs.mkdirSync(path.dirname(path.join(target, entry)), { recursive: true });
    fs.writeFileSync(path.join(target, entry), data);
  }
  return target;
}

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-keynote-phase2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listTree(root) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath || entry.path, entry.name))
    .map(file => [path.relative(root, file).split(path.sep).join('/'), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')])
    .sort(([left], [right]) => (left < right ? -1 : 1));
}

// --- Production code from main.js ---

function section(start, end) {
  const from = mainSource.indexOf(start), to = mainSource.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return mainSource.slice(from, to);
}

const PACKAGE_CODE = () => [
  section('function packageReviewStatValue(', 'function getPackageReviewManifestEntry('),
  section('class PackageReviewChangedError extends Error', "registerTrustedIpcHandler('projects:package',"),
];

// Every Keynote gate of main.js. A spawned unzip, or a whole-file read of a .key by
// main.js itself, fails the test that caused it.
function loadMain({ extra = {}, code = [] } = {}) {
  const guardedFs = { ...fs, promises: { ...fs.promises, readFile: (file, ...rest) => {
    assert.ok(!/\.key$/i.test(String(file)), 'main.js never reads a .key whole');
    return fs.promises.readFile(file, ...rest);
  } } };
  const context = vm.createContext({
    ...safety, Buffer, URL, crypto, path, fs: guardedFs, setImmediate, setTimeout, clearTimeout, structuredClone, process,
    realpathSync: fs.realpathSync.native, console: { log() {}, warn() {}, error() {} },
    require: createRequire(mainFile),
    nativeWatcherBridge: { usesBuiltinChildProcess: require('../parsers/native-watcher-bridge').usesBuiltinChildProcess },
    exec: childProcess.exec, execFile: childProcess.execFile, execFileSync: childProcess.execFileSync,
    execFileAsync: async () => { throw new Error('unexpected child process'); },
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024, ADD_FILES_SCAN_TIMEOUT_MS: 30000,
    OWNER_ONLY_FILE_MODE: 0o600, OWNER_ONLY_DIR_MODE: 0o700, MAX_PACKAGE_FOLDER_NAME_LENGTH: 80,
    PACKAGE_TRANSACTION_CHUNK_BYTES: 1024 * 1024, PACKAGE_TRANSACTION_IDLE_TIMEOUT_MS: 30000,
    sanitizePackageFolderName: name => name, canUseNativePackageClone: () => false,
    normalizeTrackedFilePath: file => path.resolve(file).toLowerCase(),
    isScanOnSaveEmbeddedPsdFile: () => false, isGatedFontFile: () => false,
    REGEX_SOURCE_EXTENSIONS: new Set(['.xd']), getPresentationMediaResourceIdentity: () => null,
    ...extra,
  });
  const packageCode = code.length ? '' : 'class PackageReviewChangedError extends Error {}\nclass PackageTransactionInvariantError extends Error {}';
  vm.runInContext([
    ...mainSource.split('\n').filter(line => /^const \{[^}]*\} = require\('\.\/parsers\/(?:linked-asset-matcher|xml-path|admission-budgets|zip-reader|ooxml-links)'\);$/.test(line)),
    section('const canUseHardenedProcessFallback', '// Every extension any live'),
    section('function getWorkingSourceDiskIdentity(', '// The structural checks of a stored'),
    section('const POWERPOINT_DOCUMENT_EXTENSIONS', '// A slot includes retiring IO.'),
    section('const ZIP_INSPECTION_MESSAGE', '/**\n * Extract linked/embedded asset paths'),
    section('async function extractLinkedAssets(', '/**\n * v2.2.7: Photoshop AppleScript extractor.'),
    section('async function extractLinkedAssetsIdml(', 'function markExistingBaselineAssetMetadata('),
    section('async function runScanOnSavePresentation(', 'function clearMainWindowShowFallback('),
    section('const EMBEDDED_MEDIA_EXTENSIONS', 'function getPackageFileDisplayName('),
    packageCode, ...code,
  ].join('\n'), context, { filename: mainFile });
  return context;
}

function loadSaveScan(dir, project) {
  const tempFolder = path.join(dir, 'cache');
  fs.mkdirSync(tempFolder, { recursive: true });
  return loadMain({ extra: {
    isBoundWatchingActivationCurrent: () => true, captureProjectOperation: () => ({ current: () => true, close() {} }),
    getProjects: () => [project], getProjectByIdFast: () => project, isAcceptedProjectFilePath: () => true, isExclusionRuleActive: () => false,
    ensurePresentationAssetsDir: () => tempFolder, tryHardenPresentationCacheFile: () => true, hardenPresentationCacheFileIfPresent() {},
    createWorkingMediaAttribution: () => ({ candidate() {}, used() {}, next: () => false, publish: () => false }),
    readOwnerOnlyCacheFileSync: file => fs.readFileSync(file), PRESENTATION_ASSET_FILE_MODE: 0o600,
    writeOwnerOnlyCacheFileSync: (file, data) => fs.writeFileSync(file, data, { flag: 'wx' }),
    captureOwnedDirectCacheFile: filePath => ({ filePath }), applyPresentationMediaOwnership: () => false,
    noteDependencyOwner() {}, getPrimaryDesignAppFamilyForExt: () => 'keynote', LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct' },
    stageLiveObservedFile: (target, entry) => { target.files.push(entry); return { changed: true, decision: 'direct' }; },
    recordPowerPointMediaExtractionProvenanceForProject() {}, deduplicateFiles: files => files, mutateProject: (_id, change) => change(project),
    removeOwnedDirectCacheFiles() {}, redactFigmaLogText: text => text, lastFileActivity: new Map(), inactivityNotified: new Set(),
    sendProjectFileStateToRenderer() {}, scheduleDeletedProjectCacheCleanup() {},
  } });
}

// --- Gates 1 to 5 ---

// Use the production verification ledger, Retry, Keep Both and review planner.
// The store, queue scheduling, other app gates and account session are local doubles.
function loadWorkingChoices(project, extra = {}) {
  const context = loadMain({ code: [
    ...PACKAGE_CODE(),
    section('function getAssetBaselineSourceRecoveryRouteKey(', 'function getWorkingSourceDiskIdentity('),
    section('function isStructurallyValidWorkingSourceRecord(', 'function getOwnerAcceptanceRecords('),
    section('const workingSourceScanLeases =', 'function failWorkingSourceScan('),
    section('async function verifyRestoredWorkingSource(', 'function noteWorkingFileChoiceAdmission('),
    section('function noteWorkingFileChoiceAdmission(', 'async function collectInDesignRecoveryReceipt('),
    section('function getWorkingSourceRecoveryChoiceHolds(', 'function getWorkingSourceRecoveryGuardKeys('),
    section('const workingFileChoiceOperations =', 'function getWorkingMediaDiskIdentity('),
    section('async function getBoundedWorkingSourceContinuationDigest(', 'function sameAssetBaselineSourcePhysicalIdentity('),
    section('async function runScanOnOpen(', 'function scheduleOwnedSaveScan('),
    section('function getPackageFileDisplayName(', 'function isScanOnSaveEmbeddedPsdFile('),
    section('function getPackageReviewManifestEntry(', 'function readStablePsdForPackageReview('),
    section('function getStablePackageReviewSourceContentFingerprint(', 'function getEmbeddedPsdResourceFingerprint('),
    section('class PresentationFontLinkError extends Error', 'class FontOperationStaleError extends Error'),
    section('function getPackageReviewEntryStatus(', 'async function captureChoiceChangedPresentations('),
    section('function createAssetReviewExclusionContext(', 'function getIndividualAssetContentExclusions('),
    section('async function buildCanonicalPackageReviewManifest(', 'function cleanExpiredPackageReviewTokens('),
  ], extra: {
    accountSession: { generation: 1 }, getActiveWatchingActivationToken: () => null,
    SCAN_ON_OPEN_EXTENSIONS: new Set(['.key']), DESIGN_FILE_EXTENSIONS: new Set(),
    getProjects: () => [project], getProjectByIdFast: () => project, mutateProject: (_id, change) => change(project),
    captureProjectOperation: () => ({ current: () => true, close() {} }), isBoundWatchingActivationCurrent: () => true,
    isAcceptedProjectFilePath: (p, file) => p.files.some(row => row.path === file),
    isProjectAssetBaselineSource: () => false, getTrackedFileDedupKey: file => file.path,
    getIllustratorScopedProjectView: p => p, getPackageSelectionInputSignature: p => JSON.stringify(p),
    sanitizeRendererSourceName: name => name, createProjectFileVisualIdentity: (_id, file) => file.name,
    resolveProjectOwnedFileVisualRecord: (_id, name, p) => p.files.find(file => file.name === name),
    sendToRenderer() {}, invalidatePackageReviewForProject() {}, retireInterruptedWorkingSourceScan() {},
    runBoundedAddFilesScan: async (work, options) => ({ value: await work({ current: options.parentCurrent }) }),
    runBoundedScanOnOpenQueue: async (id, paths, token, operation, options) => ({
      outcomes: [await context.runScanOnOpen(id, paths[0], token, operation, options)],
    }),
    beginProjectAssetBaselineScan: () => null, completeProjectAssetBaselineScan() {},
    retainReferencedPsdOutputs() {}, finishBaselinePsdOutputs() {}, isUnretainedExcludedScanSource: () => false,
    capturePackageReviewAuthorization: () => ({}), isPackageReviewAuthorizationCurrent: () => true,
    refreshWorkingSourceLocators() {}, projectHasUnresolvedLocalAssetBaseline: () => false,
    getRelevantPackageReviewSettings: () => ({}), selectProjectFilesForPackaging: p => p.files,
    isDeferredFigmaAssetFile: () => false, getWorkingSourceContinuationPresentation: () => ({ candidates: [] }),
    captureProofDependentLegacyPsdSources: () => [], getWorkingSourceMembership: () => ({ facts: new Map(), choiceReviewNames: [] }),
    bindEmbeddedPsdPackageReviewResources() {}, isIllustratorPackageVerificationIncomplete: () => false,
    getUnsatisfiedWorkingPsdOutputEntries: () => new Set(), getMismatchedPsdOutputEntries: () => [],
    inferProjectFileRole: () => 'source', evaluateFontHandoff: () => null, planFontOutputs: () => null,
    isGatedFontPath: require('../parsers/font-handoff').isGatedFontName,
    getReviewedPackageFolderName: () => 'Package', getSkippedExistingPresentationMediaSuppression: () => undefined,
    normalizePresentationMediaOccurrences: () => [], getUnchosenChangedPresentationOutputs: () => ({ names: [] }),
    areProofDependentLegacyPsdsConsistentForReview: () => true, PACKAGE_PRESENTATION_EXTENSIONS: new Set(['.key']),
    MAX_PACKAGE_PLAN_PATH_ALLOCATION_ATTEMPTS: 100, redactFigmaLogText: text => text,
    ...extra,
  } });
  return context;
}

// Count project decodes inside the unmodified SQLite store, leaving its methods
// intact. Use the actual Include command, scanner and folder digest.
function excludedKeynote(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-include-keynote-')));
  const module = { exports: {} };
  let reads = 0;
  vm.compileFunction(fs.readFileSync(require.resolve('../parsers/sqlite-store'), 'utf8'),
    ['require', 'module', 'JSON'])(require, module, {
    parse(json) { reads++; return JSON.parse(json); }, stringify: JSON.stringify,
  });
  const { CrateSqliteStore } = module.exports;
  const store = new CrateSqliteStore({ userDataRealPath: dir });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = makeKey(dir, 'folder', { overrides: { 'Index/Document.iwa': null } });
  const deck = { path: file, name: path.basename(file), ext: '.key', projectRole: 'source' };
  const project = { id: 'p', status: 'paused', files: [deck], figmaTrackedFiles: [],
    assetBaseline: { schemaVersion: 1, status: 'empty', decision: null, establishedAt: null } };
  let authorizations = 0;
  const c = loadWorkingChoices(project, {
    CrateSqliteStore, store, Map, getProjects: () => store.get('projects'),
    readProjectsFromStore: () => ({ projects: store.get('projects'), normalized: false }),
    mutateProject(id, change) {
      const row = store.getProjectById(id);
      const result = change(row);
      store.upsertProject(row);
      return result;
    },
    accountSession: { generation: 1, canUseWorkspace() { authorizations++; return true; },
      snapshot: () => ({ identity: { id: 'owner' } }) },
    watchingActivationSequence: 0, illustratorActivationScopes: new Map(),
    syncAcceptedSourceWatchSubscriptions() {}, reconcileProjectAssetBaselineScanSources() {},
    migrateProjectFigmaLinkPrivacy: () => false, normalizeProjectAssetReviewState: () => false,
  });
  vm.runInContext([
    section('const projectCheckReads = new WeakSet();', 'function safelyEnsureProjectProvenance('),
    section('function getProjectByIdFast(', 'function sendProjectFileStateToRenderer('),
    section('function clearPersistedCurrentSessionFilesystemEvidence(', 'function normalizeAutoCaptureProjectState('),
    section('function captureAccountAuthorization(', 'const sharedIpcScopes ='),
    section('function captureProjectOperation(', 'function activateSingleWatchingProject('),
  ].join('\n'), c);
  const key = c.getAssetBaselineSourceRecoveryRouteKey(project, deck);
  project.workingSourceSelections = { [key]: { state: 'excluded', reason: 'user-excluded', revision: 1 } };
  store.upsertProject(project);
  return { c, store, file, key, reads: () => reads, authorizations: () => authorizations,
    include: () => c.setWorkingSourceSelection('p', deck.name, { action: 'restore', expectedRevision: 1 }) };
}

test('Keynote Include keeps checking the live operation without decoding the project per bundle entry', async t => {
  const f = excludedKeynote(t);
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(f.file, 'Data', 'part-' + i), 'data');
  const result = await f.include();
  assert.equal(result.verificationStatus, 'scanned');
  assert.equal(result.selection.state, 'selected');
  t.diagnostic(f.reads() + ' project decodes, ' + f.authorizations() + ' authorization checks');
  assert.ok(f.authorizations() > 160, 'live guard still runs throughout the read');
  assert.ok(f.reads() < 80, 'SQLite project decodes during Include: ' + f.reads());
});

// Pause at the scan queue to exercise its liveness callback synchronously,
// including changes that cannot be scheduled reliably between file reads.
async function checkDuringInclude(t, exercise) {
  const f = excludedKeynote(t);
  let entered = false;
  f.c.runBoundedScanOnOpenQueue = async (_id, _paths, _token, operation) => {
    entered = true;
    assert.equal(operation.current(), true);
    exercise(f, operation.current);
    return { cancelled: true, outcomes: [] };
  };
  await f.include();
  assert.equal(entered, true);
}

test('Keynote Include falls back when the stored row reader changes during a scan', t =>
  checkDuringInclude(t, ({ store }, current) => {
    const json = store.projectJsonById.get('p');
    store.projectJsonById.delete('p');
    assert.equal(current(), false, 'a revision without a row is not a receipt');
    store.projectJsonById.set('p', json);
    assert.equal(current(), true);
    store.projectJsonById.get = () => undefined;
    try { assert.equal(current(), false); }
    finally { delete store.projectJsonById.get; }
  }));

test('Keynote Include rechecks authority after the live guard on a hit and a new read', t =>
  checkDuringInclude(t, ({ store, c, reads }, current) => {
    const authorize = c.accountSession.canUseWorkspace;
    for (const fresh of [false, true]) {
      if (fresh) store.upsertProject({ ...store.getProjectById('p'), name: 'Renamed' });
      c.accountSession.canUseWorkspace = () => {
        store.db.exec('BEGIN');
        return true;
      };
      const before = reads();
      try { assert.equal(current(), true); }
      finally {
        c.accountSession.canUseWorkspace = authorize;
        store.db.exec('ROLLBACK');
      }
      assert.equal(current(), true);
      assert.equal(reads() - before, 2, 'neither reuse nor retain a result across an open transaction');
    }
  }));

test('Keynote Include checks the new attempt after rollback, replacement and account revocation', t =>
  checkDuringInclude(t, ({ store, key, c }, current) => {
    const other = store.getProjectById('p');
    other.workingSourceVerification[key].attempt = 'newer';
    assert.throws(() => store.transaction(() => {
      store.upsertProject(other);
      assert.equal(current(), false);
      throw new Error('roll back');
    }), /roll back/);
    assert.equal(current(), true);
    const original = store.getProjectById('p');
    store.upsertProject(other);
    assert.equal(current(), false);
    store.upsertProject(original);
    assert.equal(current(), true);
    c.accountSession.generation++;
    assert.equal(current(), false);
    c.accountSession.generation--;
    assert.equal(current(), false, 'losing the account retires the operation');
  }));

test('Keynote Include honors supplied reads and does not reuse them or a cleanup write', t =>
  checkDuringInclude(t, ({ store, c, key, reads }, current) => {
    const read = c.openProjectCheckRead('p');
    read.project.workingSourceVerification[key].attempt = 'supplied';
    assert.equal(current(read), false);
    read.close();
    assert.equal(current(read), true);
    const project = store.getProjectById('p');
    project.files[0].currentSessionFilesystemEvidence = true;
    store.upsertProject(project);
    const before = reads();
    assert.equal(current(), true);
    assert.equal(current(), true);
    assert.equal(reads() - before, 2, 'the write-back needs another verified read');
    assert.equal(Object.hasOwn(store.getProjectById('p').files[0], 'currentSessionFilesystemEvidence'), false);
  }));

test('Keynote Include uses normal reads without stable SQLite authority or for time and disk dependent cleanup', t =>
  checkDuringInclude(t, ({ store, reads }, current) => {
    const expectReads = reason => {
      const before = reads();
      assert.equal(current(), true);
      assert.equal(current(), true);
      assert.equal(reads() - before, 2, reason);
    };
    store.transaction(() => expectReads('open write'));
    const revision = store.getProjectRevisionById('p');
    for (const value of [null, -1, 0, Number.MAX_SAFE_INTEGER + 1]) {
      store.projectRevisionById.set('p', value);
      expectReads('missing or unsafe revision');
    }
    store.projectRevisionById.set('p', revision);
    Object.defineProperty(store, 'getProjectRevisionById', {
      configurable: true, get() { assert.fail('must not invoke an overridden revision getter'); },
    });
    expectReads('overridden method');
    delete store.getProjectRevisionById;
    const row = store.getProjectById('p');
    for (const extra of [
      { figmaSession: { trackedFiles: [], rateLimitRetryAt: Date.now() + 60000 } },
      { figmaTrackedFiles: [{ key: 'fixture' }] },
      { assetBaseline: { status: 'awaiting-first-scan', failedRequiredSources: [{}] } },
    ]) {
      store.upsertProject({ ...row, ...extra });
      expectReads(Object.keys(extra)[0]);
    }
  }));

function useWorkingSourceMembership(c) {
  Object.assign(c, {
    deduplicateFiles: files => files, normalizeTrackedFilePath: value => value?.toLowerCase() || '',
    DEPENDENCY_CAPTURE_SOURCES: new Set(['scan-on-save-presentation']), getFileCaptureSource: row => row.source,
    isAssetReviewFileExcluded: () => false, getWorkingSourceRecoveryGuardKeys: () => new Set(),
    hasWorkingSourceRecoveryHold: () => false,
  });
  vm.runInContext([
    section('const MAX_DEPENDENCY_OWNERS =', '// Fence disk-dependent presentation facts'),
    section('function getCurrentWorkingSourceContinuationPair(', 'function isWorkingSourceContinuationDecisionCurrent('),
  ].join('\n'), c);
}

test('B3: Add Files, Retry, Keep Both and Package Review accept each verified directory layout', async t => {
  for (const form of ['folder', 'index-zip']) {
    const dir = tempDir(t);
    const row = name => ({ name, path: makeKey(dir, form, { name, overrides: { 'Index/Document.iwa': null } }),
      ext: '.key', projectRole: 'source' });
    const prior = row('Prior.key'), next = row('Added.key');
    if (form === 'index-zip') next.path += path.sep; // Directory paths can include their trailing separator.
    const project = { id: 'p', files: [prior], workingSourceSelections: {} }, c = loadWorkingChoices(project);
    const review = () => c.buildCanonicalPackageReviewManifest('p');
    const card = () => c.getWorkingFileChoicePresentation(project).choices[0];
    const choose = (choice, { id, revision } = card()) => c.resolveWorkingFileChoice('p', { id, revision, choice, predecessorIdentity: null });
    await c.assertDependableAssetBaselineSource(next.path);
    c.noteWorkingFileChoiceAdmission(project, next, 'add-files');
    project.files.push(next);
    assert.equal((await review()).error, 'working_file_choice_required');
    assert.equal(card().ready, false);
    assert.equal(card().predecessors[0].name, prior.name);
    assert.equal((await choose('retry')).success, true);
    assert.equal(c.getWorkingSourceVerification(project, next).status, 'scanned');
    const ready = card();
    assert.equal(ready.ready, true);
    fs.appendFileSync(path.join(next.path, 'Data', 'photo-1010.jpg'), 'changed');
    assert.equal((await choose('keep-both', ready)).success, false);
    assert.equal((await choose('retry')).success, true);
    assert.equal((await choose('keep-both')).success, true);
    const manifest = await review();
    assert.equal(manifest.materializable, true);
    assert.equal(manifest.entries.length, 2);
    assert.ok(manifest.entries.every(entry => entry.sourceFingerprint.bundle));
    assert.equal(manifest.plan.reviewedSourceInputs.length, 2);
    const identity = c.getExplicitWorkingFileIdentity(project, next);
    assert.match(identity, /^[a-f0-9]{64}$/);
    const alternatePath = next.path.endsWith(path.sep) ? path.resolve(next.path) : next.path + path.sep;
    assert.equal(c.getExplicitWorkingFileIdentity(project, { ...next, path: alternatePath }), identity);
    assert.notEqual(c.getExplicitWorkingFileIdentity({ ...project, id: 'another-project' }, next), identity);
    assert.equal(c.getExplicitWorkingFileIdentity(project, { ...next, virtual: true }), null);
    fs.symlinkSync(prior.path, path.join(next.path, 'Data', 'alias'));
    assert.equal(c.getExplicitWorkingFileIdentity(project, next), null);
  }
});

test('B3: a lost Replace successor still offers Restore on a regular-file predecessor', () => {
  const file = { name: 'Original.ai', path: '/Users/synthetic/Original.ai', projectRole: 'source' };
  const project = { id: 'p', files: [file] }, c = loadWorkingChoices(project);
  c.SCAN_ON_OPEN_EXTENSIONS.add('.ai');
  // Regular-file identity needs no directory inspection.
  const stat = { isFile: () => true, isSymbolicLink: () => false, dev: 1n, ino: 1n, birthtimeNs: 100n, nlink: 1n };
  c.fs.lstatSync = () => stat;
  useWorkingSourceMembership(c);
  const key = c.getAssetBaselineSourceRecoveryRouteKey(project, file), pairIdentity = 'a'.repeat(64);
  project.workingSourceSelections = {
    [key]: { state: 'excluded', reason: 'continuation-replaced', revision: 1, pairIdentity },
  };
  project.workingSourceContinuations = { version: 1, pairs: { [pairIdentity]: {
    version: 1, revision: 1, evidenceIdentity: 'b'.repeat(64),
    predecessorKey: key, predecessorIdentity: c.getAssetBaselineSourcePhysicalIdentityHash(project, stat),
    successorKey: 'c'.repeat(64), successorIdentity: 'd'.repeat(64),
    decision: { authority: 'owner-choice', choice: 'replace', predecessorSelectionRevision: 1, successorSelectionRevision: 1 },
  } } };
  const recovery = () => {
    const membership = c.getWorkingSourceMembership(project);
    assert.equal(membership.blocked, true);
    return plain(membership.facts.get(file.path).selectionRecovery);
  };
  assert.deepEqual(recovery(), { version: 1, reason: 'continuation-identity-changed', expectedRevision: 1,
    actions: ['exclude', 'restore'] });
  stat.nlink = 2n;
  assert.deepEqual(recovery().actions, ['exclude']);
});

test('Add Files accepts every .key form, and refuses a damaged, linked or oversized bundle', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` });
    assert.equal(await context.assertDependableAssetBaselineSource(file), null, form);
    const identity = context.getWorkingSourceDiskIdentity({ path: file });
    assert.deepEqual(Object.keys(identity), ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'], form);
    const digest = await context.getAddFilesCurrentSourceDigest(file, null, identity);
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(await context.getAddFilesCurrentSourceDigest(file, null, identity), digest, form);
    if (form === 'zip') continue;
    const inner = path.join(file, 'Data', 'photo-1010.jpg');
    fs.writeFileSync(inner, Buffer.alloc(3000, 4));
    await assert.rejects(context.getAddFilesCurrentSourceDigest(file, null, identity), /asset_baseline_source_changed/);
    assert.notEqual(await context.getAddFilesCurrentSourceDigest(file), digest, 'a change of one inner file changes the digest');
    await assert.rejects(context.getAddFilesCurrentSourceDigest(file, { current: () => false }), /add_files_parser_cancelled/);
  }

  const damaged = makeKey(dir, 'index-zip', { name: 'damaged.key' });
  fs.writeFileSync(path.join(damaged, 'Index.zip'), 'not a zip');
  await assert.rejects(context.assertDependableAssetBaselineSource(damaged));
  const linked = makeKey(dir, 'folder', { name: 'linked.key' });
  fs.symlinkSync('/etc/hosts', path.join(linked, 'Data', 'link.png'));
  await assert.rejects(context.assertDependableAssetBaselineSource(linked), /symlink/);
  assert.equal(context.getWorkingSourceDiskIdentity({ path: linked }), null);
  fs.mkdirSync(path.join(dir, 'empty.key'));
  await assert.rejects(context.assertDependableAssetBaselineSource(path.join(dir, 'empty.key')), /asset_baseline_source_not_file/);
  fs.mkdirSync(path.join(dir, 'folder.psd'));
  await assert.rejects(context.assertDependableAssetBaselineSource(path.join(dir, 'folder.psd')), /asset_baseline_source_not_file/);

  const small = loadMain({ extra: { MAX_PARSE_FILE_SIZE: 4096 } }), large = path.join(dir, 'folder.key');
  await assert.rejects(small.assertDependableAssetBaselineSource(large), /asset_baseline_source_too_large/);
  await assert.rejects(small.getAddFilesCurrentSourceDigest(large), /asset_baseline_source_too_large/);
});

test('linked paths come from decoded .iwa files in every form, never from unused media, within the size limit', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` });
    assert.deepEqual(Array.from(await context.extractLinkedAssets(file, { strict: true })), [LINK], form);
  }
  const small = loadMain({ extra: { MAX_PARSE_FILE_SIZE: 100 } });
  for (const form of FORMS) {
    const file = path.join(dir, `${form}.key`), seen = [];
    const report = { onOrdinaryScanLimit: reason => seen.push(reason), onOrdinaryScanFailure: () => seen.push('failed') };
    assert.deepEqual(Array.from(await small.extractLinkedAssets(file, report)), []);
    assert.deepEqual(seen, ['source-too-large'], form);
    await assert.rejects(small.extractLinkedAssets(file, { strict: true }), /asset_baseline_source_too_large/);
  }
  let failures = 0;
  assert.deepEqual(Array.from(await context.extractLinkedAssets(path.join(dir, 'none.key'), { onOrdinaryScanFailure: () => { failures += 1; } })), []);
  assert.equal(failures, 1);
  await assert.rejects(context.extractLinkedAssets(path.join(dir, 'none.key'), { strict: true }), { code: 'ENOENT' });
});

test('without valid metadata every form keeps the raw scan and the full Data/ listing', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const [reason, data] of [['missing', null], ['damaged', Buffer.from('not an iwa file')]]) {
    for (const form of FORMS) {
      const file = makeKey(dir, form, { name: `${reason}-${form}.key`, overrides: { 'Index/Metadata.iwa': data } });
      if (form !== 'zip') { // these fixtures compress ZIP entries, which a raw scan cannot see into
        assert.ok(Array.from(await context.extractLinkedAssets(file, { strict: true })).includes(STALE_LINK), `${reason} ${form}`);
      }
      const out = path.join(dir, `out-${reason}-${form}`);
      fs.mkdirSync(out);
      const written = Array.from(await context.extractEmbeddedMedia(file, out, [], { failClosed: true }));
      assert.deepEqual(written.map(item => path.basename(item).split(' — ')[1]).sort(), ['clip.mp4', 'photo.jpg', 'stale.png'], `${reason} ${form}`);
    }
  }
  const raw = path.join(dir, 'raw.key');
  fs.writeFileSync(raw, `SYNTH\0${LINK}\0${'x'.repeat(3 * 1024 * 1024)}\0${STALE_LINK}\0${raw}`);
  assert.deepEqual(Array.from(await context.extractLinkedAssets(raw)), [LINK, STALE_LINK], 'a file that is no ZIP is searched in chunks');
});

// The F4 contract of the scan-on-open tests: a .key that cannot be read is reported
// as a failed scan, never as a document that links to nothing.
test('a .key that cannot be read in full fails its scan and never passes for an empty one', async t => {
  const dir = tempDir(t), context = loadMain();
  const original = { readFile: fs.promises.readFile, open: fs.promises.open };
  t.after(() => Object.assign(fs.promises, original));
  const scan = async file => {
    let failures = 0;
    const links = Array.from(await context.extractLinkedAssets(file, { onOrdinaryScanFailure: () => { failures += 1; } }));
    return { links, failures };
  };
  const refusal = () => Object.assign(new Error('synthetic read refusal'), { code: 'EIO', syscall: 'read' });
  const expectRefused = async (file, label, patch) => {
    Object.assign(fs.promises, patch);
    try {
      assert.deepEqual(await scan(file), { links: [], failures: 1 }, `${label}: one honest failure`);
      await assert.rejects(context.extractLinkedAssets(file, { strict: true }), undefined, `${label}: strict`);
    } finally { Object.assign(fs.promises, original); }
  };
  const readFileOf = (target, result) => ({
    readFile: async (file, ...rest) => (path.resolve(String(file)) === target ? result(file) : original.readFile.call(fs.promises, file, ...rest)),
  });
  const handleReads = read => ({
    open: async (...args) => Object.assign(await original.open.apply(fs.promises, args), { read }),
  });

  const small = path.join(dir, 'small.key'), empty = path.join(dir, 'empty.key'), large = path.join(dir, 'large.key');
  fs.writeFileSync(small, LINK);
  fs.writeFileSync(empty, 'empty source');
  fs.writeFileSync(large, `SYNTH\0${LINK}\0${'x'.repeat(2 * 1024 * 1024)}`);
  const archive = makeKey(dir, 'zip', { name: 'archive.key' });
  assert.deepEqual(await scan(small), { links: [LINK], failures: 0 });
  assert.deepEqual(await scan(empty), { links: [], failures: 0 }, 'a readable file without links is no failure');
  assert.deepEqual(await scan(large), { links: [LINK], failures: 0 });
  assert.equal((await scan(archive)).failures, 0);

  for (const file of [small, empty, large, archive]) {
    await expectRefused(file, `refused ${path.basename(file)}`, handleReads(async () => { throw refusal(); }));
    await expectRefused(file, `short ${path.basename(file)}`, handleReads(async () => ({ bytesRead: 0 })));
    await expectRefused(file, `unopened ${path.basename(file)}`, { open: async () => { throw refusal(); } });
    let wholeReads = 0;
    Object.assign(fs.promises, readFileOf(file, () => { wholeReads++; throw new Error('whole-file read'); }));
    try {
      assert.equal((await scan(file)).failures, 0);
      assert.equal(wholeReads, 0);
    } finally { Object.assign(fs.promises, original); }
  }

  if (process.getuid?.() === 0) return; // root reads a file whatever its mode
  for (const form of FORMS.filter(name => name !== 'zip')) {
    const bundle = makeKey(dir, form, { name: `${form}-locked.key` });
    const locked = path.join(bundle, form === 'index-zip' ? 'Index.zip' : path.join('Index', 'Document.iwa'));
    fs.chmodSync(locked, 0);
    await expectRefused(bundle, `locked ${form}`, {});
  }
});

test('B1: a bounded .key read rejects growth, replacement and a different ZIP descriptor', async t => {
  const dir = tempDir(t), open = fs.promises.open;
  t.after(() => { fs.promises.open = open; });
  for (const form of ['raw', 'zip']) {
    const file = path.join(dir, form + '.key');
    const data = form === 'raw' ? Buffer.from(LINK) : zip(contents());
    fs.writeFileSync(file, data);
    const maxBytes = data.length;
    await assert.rejects(keynote.findKeynoteLinkedPaths(file, { maxBytes: maxBytes - 1 }), /too_large/);
    assert.deepEqual(await keynote.findKeynoteLinkedPaths(file, { maxBytes }), [LINK]);
    for (const change of ['grow', 'replace', 'rewrite']) {
      let changed = false, largestEnd = 0;
      fs.promises.open = async (...args) => {
        const handle = await open(...args), read = handle.read.bind(handle);
        handle.read = async (buffer, offset, length, position) => {
          largestEnd = Math.max(largestEnd, position + length);
          const result = await read(buffer, offset, length, position);
          if (!changed) {
            changed = true;
            if (change === 'grow') fs.appendFileSync(file, 'more');
            if (change === 'replace') { fs.renameSync(file, file + '.old'); fs.writeFileSync(file, data); }
            if (change === 'rewrite') {
              fs.writeFileSync(file, Buffer.alloc(data.length));
              fs.utimesSync(file, 1, 1);
            }
          }
          return result;
        };
        return handle;
      };
      try {
        await assert.rejects(keynote.findKeynoteLinkedPaths(file, { maxBytes }));
        assert.ok(changed && largestEnd <= maxBytes, change);
      } finally { fs.promises.open = open; fs.writeFileSync(file, data); }
    }
  }
  const file = path.join(dir, 'zip.key'), other = path.join(dir, 'other.key');
  fs.copyFileSync(file, other);
  let opens = 0;
  fs.promises.open = async (target, flags) => open(++opens === 2 ? other : target, flags);
  await assert.rejects(keynote.findKeynoteLinkedPaths(file), /keynote_source_unreadable/);
  assert.equal(opens, 2);
});

test('B2: metadata I/O failure or premature EOF after ZIP admission cannot certify an empty scan', async t => {
  const dir = tempDir(t), file = makeKey(dir, 'zip'), context = loadMain(), open = fs.promises.open;
  t.after(() => { fs.promises.open = open; });
  for (const mode of ['refusal', 'eof']) {
    let failures = 0, injected = 0;
    fs.promises.open = async (...args) => {
      const handle = await open(...args), read = handle.read.bind(handle);
      handle.read = async (buffer, offset, length, position) => {
        // First entry is Metadata.iwa. Refuse only its compressed payload,
        // after the tail, central directory and local header were read.
        if (position === 30 + Buffer.byteLength('Index/Metadata.iwa')) {
          injected++;
          if (mode === 'eof') return { bytesRead: 0 };
          throw Object.assign(new Error('metadata read refused'), { syscall: 'read', code: 'EIO' });
        }
        return read(buffer, offset, length, position);
      };
      return handle;
    };
    const links = await context.extractLinkedAssets(file, { onOrdinaryScanFailure: () => { failures++; } });
    assert.deepEqual(Array.from(links), []);
    assert.equal(failures, 1);
    await assert.rejects(context.extractLinkedAssets(file, { strict: true }), mode === 'eof' ? /zip_unexpected_eof/ : /metadata read refused/);
    assert.equal(injected, 2);
  }
});

test('package extraction of every form writes used media once, under clean names', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` }), out = path.join(dir, `out-${form}`);
    fs.mkdirSync(out);
    const written = Array.from(await context.extractEmbeddedMedia(file, out, [], { failClosed: true }));
    assert.deepEqual(written.map(item => path.basename(item)).sort(), [`${form} — clip.mp4`, `${form} — photo.jpg`]);
    assert.ok(fs.readFileSync(path.join(out, `${form} — photo.jpg`)).equals(photo));
  }
});

test('a repeated entry name is refused even when the document no longer uses that name', async t => {
  const dir = tempDir(t), context = loadMain(), file = path.join(dir, 'Twice.key');
  fs.writeFileSync(file, zip([...contents(), ['Data/stale-1016.png', Buffer.alloc(900, 3)]]));
  await assert.rejects(context.extractEmbeddedMedia(file, dir, [], { failClosed: true }), error => error.constructor.name === 'PackageReviewChangedError');
});

test('a save scan of every form adds used media only, and a bundle being written is left for the next save', async t => {
  for (const form of FORMS) {
    const dir = tempDir(t), project = { id: 'p', files: [] }, context = loadSaveScan(dir, project);
    const file = makeKey(dir, form);
    await context.runScanOnSavePresentation('p', file);
    assert.deepEqual(project.files.map(item => item.name).sort(), ['Deck — clip.mp4', 'Deck — photo.jpg'], form);
    await context.runScanOnSavePresentation('p', file);
    assert.equal(project.files.length, 2, 'the same media is not added again');
  }
  const dir = tempDir(t), project = { id: 'p', files: [] }, context = loadSaveScan(dir, project), file = makeKey(dir, 'folder');
  fs.renameSync(path.join(file, 'Index'), path.join(file, 'Index.saving'));
  await context.runScanOnSavePresentation('p', file);
  assert.deepEqual(project.files, []);
});

// Production save scheduling, Restore and the shared pre-scan/review capture.
// Only the selection store and unrelated verification work are simulated.
function overlapFixture(dir, file) {
  const deck = { path: file, name: path.basename(file) };
  const project = { id: 'p', files: [deck] }, c = loadSaveScan(dir, project);
  Object.assign(c, {
    runningSaveScans: new Map(), presentationSaveScans: new Map(), workingSourceScanLeases: new Map(),
    scanOnSaveTimers: new Map(), scanOnSavePresentationTimers: new Map(), scanOnSaveIllustratorTimers: new Map(),
    SAVE_SCAN_DEBOUNCE_MS: 2000, BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS: 15000,
    getTrackedFileDedupKey: row => row.path, getAssetBaselineSourceRecoveryRouteKey: (_p, row) => row.path,
    createProjectFileVisualIdentity: () => 'deck', resolveProjectOwnedFileVisualRecord: () => deck,
    getWorkingSourceSelection: p => p.workingSourceSelections?.[file] || { state: 'excluded', revision: 1 },
    getWorkingSourceVerification: p => p.workingSourceVerification?.[file], hasInvalidWorkingSourceReceipt: () => false,
    hasWorkingSourceRecoveryRecord: () => false, verifyRestoredWorkingSource() {}, invalidatePackageReviewForProject() {},
    syncAcceptedSourceWatchSubscriptions() {}, reconcileProjectAssetBaselineScanSources() {}, sendToRenderer() {},
    getActiveWatchingActivationToken: () => 1, isWorkingSourceFile: row => row === deck,
    hasWorkingSourceSelectionState: () => true, getWorkingSourceMembership: () => ({ facts: new Map() }),
    isUnretainedExcludedScanSource: () => false, isPresentationMediaRowOf: () => true, hasIndividualAssetChoice: () => true,
    getSupersededPresentationChoiceRows: () => [], runScanOnOpen() {},
    removeOwnedDirectCacheFiles: records => { for (const record of records) fs.unlinkSync(record.filePath); },
  });
  vm.runInContext([
    section('async function setWorkingSourceSelection(', 'function noteWorkingFileChoiceAdmission('),
    section('function flushSaveScansForPackage(', 'function holdSaveEvent('),
    section('function scheduleOwnedSaveScan(', 'function scheduleScanOnSaveIllustrator('),
    section('function scheduleScanOnSavePresentation(', 'async function runScanOnSavePresentation('),
    section('async function captureChoiceChangedPresentations(', 'function getUnchosenChangedPresentationOutputs('),
  ].join('\n'), c);
  return { c, project };
}

// Use the real review handler, planner, membership and changed-media holds.
// The store, verification provider, renderer and other app gates are doubles.
function loadRestoreReview(c, project, deckBytes) {
  const planner = loadWorkingChoices(project);
  planner.PACKAGE_PRESENTATION_EXTENSIONS.add('.pptx');
  useWorkingSourceMembership(planner);
  const deck = project.files[0], key = planner.getAssetBaselineSourceRecoveryRouteKey(project, deck);
  deck.projectRole = 'source';
  project.workingSourceSelections = { [key]: { state: 'excluded', reason: 'user-excluded', revision: 1 } };
  let review;
  Object.assign(planner, {
    registerTrustedIpcHandler: (_name, handler) => { review = handler; },
    beginPackageReviewPreparing() {}, endPackageReviewPreparing() {}, getProjectByIdFast: () => project,
    figmaFirstImportRuns: new Map(), figmaHydrationRuns: new Map(), flushFigmaFirstImportEffects() {},
    getFigmaFirstImportReviewRefusal: () => null, getFigmaUnlinkedUnfinishedImportNotice() {},
    packageInFlight: false, incompletePackageScans: new Set(), consumeVerifiedPsdProofActionHandoff() {},
    scanInFlight: new Set(), figmaCommitInProgress: new Set(), hasInFlightAssetBaselineScan: () => false,
    PACKAGE_SCAN_WAIT_TIMEOUT_MS: 1000, captureChoiceChangedPresentations: c.captureChoiceChangedPresentations,
    captureWorkingSourcePresentationDiskInput: () => '', getCurrentWorkingFileAttribution() {},
    createRendererFilePresentation: (_p, row) => ({ name: row.name }),
    issuePackageReviewSnapshot() { assert.fail('a pending capture or held choice must never issue a token'); },
  });
  vm.runInContext([
    section('function hasInFlightPackageInputScan(', 'function packageReviewStatValue('),
    section('function getIndividualChoiceReviewMessage(', '// A rename or reorder'),
    section('async function createUnavailablePackageReview(', 'function consumePackageReviewSnapshot('),
    section("registerTrustedIpcHandler('projects:prepare-package-review',", "registerTrustedIpcHandler('projects:package-review-closed',"),
  ].join('\n'), planner);
  Object.assign(c, {
    normalizeTrackedFilePath: planner.normalizeTrackedFilePath, noteDependencyOwner: planner.noteDependencyOwner,
    getWorkingSourceMembership: planner.getWorkingSourceMembership, isWorkingSourceFile: planner.isWorkingSourceFile,
    getWorkingSourceSelection: planner.getWorkingSourceSelection, getWorkingSourceVerification: planner.getWorkingSourceVerification,
    getAssetBaselineSourceRecoveryRouteKey: planner.getAssetBaselineSourceRecoveryRouteKey,
    hasExplicitUserAuthority: () => false, getAssetReviewExclusionKey: row => row.path,
    verifyRestoredWorkingSource: (_id, row) => Object.assign(project.workingSourceVerification[key], {
      status: 'scanned', sourceIdentity: planner.getWorkingSourceDiskIdentity(row),
      sourceFingerprint: crypto.createHash('sha256').update(deckBytes).digest('hex'),
    }),
  });
  vm.runInContext([
    section('function hasIndividualAssetChoice(', 'function getIndividualChoiceReviewMessage('),
    section('function isPresentationMediaRowOf(', 'function scheduleScanOnSavePresentation('),
  ].join('\n'), c);
  return () => review(null, project.id, path.dirname(deck.path));
}

test('S4: Restore, choice capture and scheduled saves serialize and drain without reviving stale waiters', async t => {
  const dir = tempDir(t), file = makeKey(dir, 'folder'), { c, project } = overlapFixture(dir, file);
  const open = c.openPresentationArchive, entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let active = 0, peak = 0, opened = 0, drained = false;
  c.openPresentationArchive = async (...args) => {
    opened++;
    peak = Math.max(peak, ++active);
    if (opened === 1) { entered.resolve(); await resume.promise; }
    const archive = await open(...args), close = archive.close.bind(archive);
    archive.close = async () => { active--; await close(); };
    return archive;
  };
  const restoring = c.setWorkingSourceSelection('p', 'deck', { action: 'restore', expectedRevision: 1 });
  await entered.promise;
  let current = true;
  const stale = c.captureChoiceChangedPresentations('p', { current: () => current });
  current = false;
  const choice = c.captureChoiceChangedPresentations('p', c.captureProjectOperation('p'));
  const saving = c.scheduleScanOnSavePresentation('p', file, 1);
  const drain = c.flushSaveScansForPackage('p').then(() => { drained = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(opened, 1);
    assert.equal(drained, false);
    c.BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS = 1;
    assert.equal(await c.captureChoiceChangedPresentations('p', c.captureProjectOperation('p')), null);
  } finally { resume.resolve(); }
  assert.equal((await restoring).success, true);
  assert.equal(await stale, null);
  assert.equal(await choice, true);
  await Promise.all([saving, drain]);
  assert.equal(peak, 1);
  assert.equal(opened, 3);
  assert.equal(project.files.length, 3);
  assert.equal(c.runningSaveScans.size, 0);
  assert.equal(vm.runInContext('presentationExtractions.size', c), 0);
});

test('S4: review during Restore returns without a token and the changed-media hold survives reload', async t => {
  for (const ext of ['.key', '.pptx']) {
    const dir = tempDir(t), file = path.join(dir, 'Deck' + ext);
    const deckBytes = zip([[ext === '.key' ? 'Data/next.png' : 'ppt/media/next.png', photo]]);
    fs.writeFileSync(file, deckBytes);
    const { c, project } = overlapFixture(dir, file), review = loadRestoreReview(c, project, deckBytes);
    const old = { name: 'old.png', path: path.join(dir, 'old.png'), source: 'scan-on-save-presentation',
      dependencyOwners: [file], keptAfterSourceExclusion: true };
    fs.writeFileSync(old.path, Buffer.alloc(800, 88));
    project.files.push(old);
    const open = c.openPresentationArchive, entered = Promise.withResolvers(), resume = Promise.withResolvers();
    let opens = 0, waits = 0;
    c.openPresentationArchive = async (...args) => {
      if (++opens === 1) { entered.resolve(); await resume.promise; }
      return open(...args);
    };
    c.setTimeout = (callback, ms) => {
      if (ms === c.BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS) waits++;
      return setTimeout(callback, Math.min(ms, 50));
    };
    const restoring = c.setWorkingSourceSelection('p', 'deck', { action: 'restore', expectedRevision: 1 });
    try {
      assert.equal(await Promise.race([entered.promise.then(() => true), restoring.then(() => false)]), true,
        'Restore did not reach the listing');
      assert.equal(c.getWorkingSourceVerification(project, project.files[0]).status, 'scanned');
      const during = await review();
      assert.equal(during.error, undefined);
      assert.equal(during.materializable, false);
      assert.equal(during.token, undefined);
      assert.equal(during.files[0].status, 'unavailable');
      assert.match(during.message, /cannot carry your earlier Include or Exclude/);
      assert.equal(opens, 1);
      assert.equal(waits, 0, 'review must not wait for the capture timeout');
      assert.equal(c.runningSaveScans.get('p').size, 1);
    } finally { resume.resolve(); }
    assert.equal((await restoring).success, true);
    await c.flushSaveScansForPackage('p');
    assert.equal(c.runningSaveScans.size, 0);
    assert.equal(vm.runInContext('presentationExtractions.size', c), 0);
    Object.assign(project, plain(project));
    assert.equal(project.files[1].keptAfterSourceExclusion, true);
    assert.deepEqual(project.files[2].individualChoiceReview, { version: 1, reason: 'presentation-media-changed' });
    const after = await review();
    assert.equal(after.materializable, false);
    assert.equal(after.token, undefined);
    assert.match(after.message, /next\.png/);
    assert.equal(c.runningSaveScans.size, 0);
    assert.equal(vm.runInContext('presentationExtractions.size', c), 0);
  }
});

test('S4: stop and reset drain a blocked Restore and its queue before the same project ID is reused', async t => {
  for (const mode of ['watch-stop', 'project-reset']) {
    const dir = tempDir(t), file = makeKey(dir, 'folder'), { c, project } = overlapFixture(dir, file);
    Object.assign(c, {
      closeExistingAssetsNotifications() {}, closeNeedsSaveNotifications() {}, dropFigmaInitialSnapshotGate() {},
      discardFigmaFirstImportRun() {}, cancelWatcherCoordinator() {}, stopLsofPolling() {}, stopFigmaPolling() {},
      stopPsPolling() {}, stopLastUsedPolling() {}, watchingActivationTokens: new Map(), figmaFirstImportIntents: new Map(),
      acceptedSourceWatchSubscriptions: new Map(), watchers: new Map(), designAppRunningCache: new Map(),
      scannedDesignFiles: new Map(), designFilePids: new Map(), assetBaselineScans: new Map(),
      getWatcherCoordinator: () => ({ beginPackageScan() {}, waitForIdle() {} }),
      clearDeferredWatcherOperations() {}, waitForLsofIdle() {},
    });
    vm.runInContext([
      section('function stopWatching(', '// --- Inactivity Checker'),
      section('async function pauseWatcherCoordinatorForPackage(', 'function resumeWatcherCoordinatorAfterPackage('),
    ].join('\n'), c);
    const read = c.readInProcessZipMediaEntry, cache = path.join(dir, 'cache');
    const held = Promise.withResolvers(), resume = Promise.withResolvers(), closed = Promise.withResolvers();
    const next = Promise.withResolvers(), finish = Promise.withResolvers();
    let reads = 0, drained = false;
    c.readInProcessZipMediaEntry = async (archive, ...args) => {
      if (++reads === 2) {
        const close = archive.close.bind(archive);
        archive.close = async () => { await close(); closed.resolve(); };
        held.resolve(); await resume.promise;
      } else if (reads === 3) {
        next.resolve(); await finish.promise;
      }
      return read(archive, ...args);
    };
    const restoring = c.setWorkingSourceSelection('p', 'deck', { action: 'restore', expectedRevision: 1 });
    try {
      assert.equal(await Promise.race([held.promise.then(() => true), restoring.then(() => false)]), true,
        'Restore did not reach the second entry');
      assert.equal(fs.readdirSync(cache).length, 1);
      const choice = c.captureChoiceChangedPresentations('p', c.captureProjectOperation('p'));
      const save = c.scheduleScanOnSavePresentation('p', file, 1);
      const drain = c.pauseWatcherCoordinatorForPackage('p').then(value => { drained = value; });
      await new Promise(resolve => setImmediate(resolve));
      c.cancelPendingSaveScans('other');
      assert.equal(c.runningSaveScans.get('p').size, 3);
      assert.equal(drained, false);
      if (mode === 'watch-stop') c.stopWatching('p');
      else c.cancelPendingSaveScans(); // projects:delete-all and quit
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(drained, true, mode);
      assert.equal(await choice, null);
      await Promise.all([drain, save, restoring]);
      assert.equal(c.runningSaveScans.size, 0);
      assert.equal(c.presentationSaveScans.size, 0);
      assert.equal(vm.runInContext('presentationExtractions.size', c), 0);
      assert.deepEqual(fs.readdirSync(cache), []);

      // The same project ID and deck path may be reused before retired I/O returns.
      const replacement = c.scheduleScanOnSavePresentation('p', file, 1);
      const nextDrain = c.flushSaveScansForPackage('p');
      assert.equal(await Promise.race([next.promise.then(() => true), replacement.then(() => false)]), true,
        'replacement did not start');
      resume.resolve();
      await closed.promise;
      assert.equal(project.files.length, 1);
      assert.equal(vm.runInContext('presentationExtractions.size', c), 1);
      assert.equal(c.runningSaveScans.get('p').size, 1);
      finish.resolve();
      await Promise.all([replacement, nextDrain]);
      assert.equal(project.files.length, 3);
      assert.equal(fs.readdirSync(cache).length, 2);
      assert.equal(c.runningSaveScans.size, 0);
      assert.equal(vm.runInContext('presentationExtractions.size', c), 0);
    } finally { resume.resolve(); finish.resolve(); }
  }
});

test('S4: delete and delete-all recheck the presentation cache after a cancelled media read settles', async t => {
  for (const deleteAll of [false, true]) {
    const dir = tempDir(t), file = path.join(dir, 'Delete.pptx');
    fs.writeFileSync(file, 'synthetic presentation');
    const { c, project } = overlapFixture(dir, file), projects = [project];
    const category = path.join(dir, '.crate', 'presentation-assets'), cache = path.join(category, project.id);
    const started = Promise.withResolvers(), read = Promise.withResolvers();
    Object.assign(c, {
      os: { homedir: () => dir }, getProjects: () => projects,
      getProjectByIdFast: id => projects.find(project => project.id === id) || null,
      store: { get: key => key === 'projects' ? projects : null },
      nativeWatcherBridge: { usesBuiltinChildProcess: () => false },
      execFileAsync: async (_command, [flag]) => {
        if (flag === '-l') return { stdout: '  3000  05-26-2026 12:34   ppt/media/image1.jpeg\n' };
        assert.equal(flag, '-p');
        started.resolve();
        return read.promise;
      },
    });
    // Use the production cache directory, active-project checks and serialized cleanup queue.
    vm.runInContext([
      section('const CACHE_CLEANUP_BATCH_SIZE =', 'const DEFAULT_NAMING_TEMPLATE ='),
      section('const PRESENTATION_ASSETS_DIR =', 'const SAFE_FIGMA_ASSET_FORMATS ='),
      section('function hardenOwnerOnlyDirectory(', 'function preflightLocalStorePaths('),
      section('function hardenOwnerOnlyFile(', 'function captureCacheDirectoryIdentity('),
    ].join('\n'), c);
    const save = c.scheduleScanOnSavePresentation(project.id, file, 1);
    const drain = c.flushSaveScansForPackage(project.id);
    try {
      assert.equal(await Promise.race([started.promise.then(() => true), save.then(() => false)]), true);
      assert.equal(fs.existsSync(cache), true);
      // Model the two deletion handlers at the point they cancel saves and remove the project.
      c.cancelPendingSaveScans(deleteAll ? null : project.id);
      projects.length = 0;
      assert.equal(await c.scheduleProjectCacheCleanup({ projectIds: [project.id], removeOrphans: deleteAll }), true);
      await vm.runInContext('projectCacheCleanupQueue', c);
      assert.equal(fs.existsSync(cache), false);
      assert.equal(c.runningSaveScans.size, 0);
      await Promise.all([save, drain]);

      // Only a fresh inspection after the read returns counts.
      let inspected = false, writes = 0;
      c.fs.lstatSync = (candidate, ...args) => {
        if (path.resolve(candidate) === category) inspected = true;
        return fs.lstatSync(candidate, ...args);
      };
      c.writeOwnerOnlyCacheFileSync = () => { writes++; };
      read.resolve({ stdout: photo });
      await new Promise(resolve => setImmediate(resolve));
      await vm.runInContext('projectCacheCleanupQueue', c);
      assert.equal(inspected, true, deleteAll ? 'delete-all' : 'delete');
      assert.equal(writes, 0);
      assert.equal(fs.existsSync(cache), false);
      assert.equal(project.files.length, 1);
    } finally { read.resolve({ stdout: photo }); }
  }
});

test('S4: another deck cannot deduplicate against provisional bytes that cancellation removes', async t => {
  const dir = tempDir(t), file = makeKey(dir, 'folder'), { c, project } = overlapFixture(dir, file);
  const second = makeKey(path.join(dir, 'other'), 'folder'); // same basename and bytes
  const read = c.readInProcessZipMediaEntry, entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let current = true, reads = 0;
  c.readInProcessZipMediaEntry = async (archive, source, ...args) => {
    if (source === file && ++reads === 2) { entered.resolve(); await resume.promise; }
    return read(archive, source, ...args);
  };
  const first = c.runScanOnSavePresentation('p', file, 1, { current: () => current });
  await entered.promise;
  const cache = path.join(dir, 'cache');
  try {
    assert.equal(fs.readdirSync(cache).length, 1);
    await c.runScanOnSavePresentation('p', second, 1);
    assert.equal(project.files.length, 3);
  } finally { current = false; resume.resolve(); await first; }
  assert.equal(fs.readdirSync(cache).length, 2);
  assert.deepEqual(project.files.slice(1).map(row => fs.readFileSync(row.path)[0]).sort(), [5, 7]);
  await c.runScanOnSavePresentation('p', second, 1);
  assert.equal(project.files.length, 3, 'committed bytes still deduplicate');
});

test('PowerPointParser reads every .key form, with Keynote audio and BMP in the inventory', async t => {
  const dir = tempDir(t);
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` });
    const parser = new PowerPointParser(), out = path.join(dir, `out-${form}`);
    const assets = await parser.extractAssets(file);
    assert.deepEqual(assets.map(asset => asset.zipPath).sort(),
      ['Data/clip-1012.mp4', 'Data/photo-1010.jpg', 'Data/scan-1014.bmp', 'Data/song-1013.mp3'], form);
    fs.mkdirSync(out);
    await parser.extractToDirectory(file, out, assets);
    assert.deepEqual(listTree(out).map(([name]) => name).sort(), ['clip.mp4', 'photo.jpg', 'scan.bmp', 'song.mp3'].map(name => `${form} — ${name}`), form);
  }
});

// --- Gate 6: the package transaction, with the real worker in its own process ---

// utilityProcess, as far as main.js uses it, over a Node child process.
function forkWorkers(t, dir) {
  const bootstrap = path.join(dir, 'worker-bootstrap.js');
  fs.writeFileSync(bootstrap, `
    const { EventEmitter } = require('node:events');
    if (process.argv[2] === 'stop-after-first-write') {
      const fs = require('node:fs'), write = fs.writeSync;
      fs.writeSync = (...args) => {
        write(...args);
        process.exit(71); // mid-file, before the next progress message
      };
    }
    const port = new EventEmitter();
    port.postMessage = message => process.send(message);
    process.on('message', message => port.emit('message', { data: message }));
    require(${JSON.stringify(path.join(__dirname, '..', 'parsers', 'package-transaction-worker.js'))})
      .startPackageTransactionWorker(port, { exit: code => process.disconnect?.() || setTimeout(() => process.exit(code), 5) });`);
  const children = [], sent = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  return {
    children, sent, onMessage: null,
    fork(_file, _args, { cwd }) {
      const args = this.stopAfterFirstWrite && !children.length ? ['stop-after-first-write'] : [];
      const child = childProcess.fork(bootstrap, args, { cwd, env: {}, stdio: 'ignore', execArgv: [], serialization: 'advanced' });
      children.push(child);
      const handle = {
        on: (event, listener) => child.on(event, event === 'message' ? message => { this.onMessage?.(message, child); listener(message); } : listener),
        once: (event, listener) => child.once(event, listener),
        postMessage: message => { sent.push(message.type); child.send(message, () => {}); },
        kill: () => child.kill('SIGKILL'),
      };
      return handle;
    },
  };
}

function packageFixture(t, form, { layout = 'grouped', large = false } = {}) {
  const dir = tempDir(t), workers = forkWorkers(t, dir);
  const context = loadMain({ code: PACKAGE_CODE(), extra: { utilityProcess: workers, PACKAGE_TRANSACTION_WORKER_PATH: 'worker' } });
  const file = makeKey(dir, form, large ? { overrides: { 'Data/big-1099.mov': 'movie' } } : {});
  // Sparse, and long enough to hash that the worker always reports progress.
  if (large) fs.truncateSync(path.join(file, 'Data', 'big-1099.mov'), 160 * 1024 * 1024);
  const output = path.join(dir, 'Output');
  fs.mkdirSync(output);
  const inspected = context.inspectPrivatePackageDestination(output, 'Project');
  const destination = context.createPrivatePackageDestination(inspected);
  const writes = context.createPackageWriteTransaction(destination.stagingFolder);
  const relative = layout === 'grouped' ? path.join('key', 'Deck.key') : 'Deck.key';
  const entry = { sourceFingerprint: context.getPackageReviewSourceFingerprint(file) };
  return { dir, workers, context, file, output, destination, writes, relative, entry,
    open: () => context.openReviewedPackageSources([{ path: file }], [entry]),
    leftovers: () => fs.readdirSync(dir).filter(name => name.startsWith('.crate-package')) };
}

for (const layout of ['grouped', 'flat']) {
  for (const form of ['folder', 'index-zip']) {
    test(`a reviewed ${form} bundle is copied, verified and published by the worker (${layout})`, async t => {
      const f = packageFixture(t, form, { layout });
      assert.equal(f.entry.sourceFingerprint.state, 'present');
      const sources = await f.open(), final = f.writes.prepare(f.relative);
      await f.context.copyReviewedKeynoteBundle(sources.get(0), final, f.writes);
      assert.deepEqual(listTree(final), listTree(f.file));
      assert.equal(fs.statSync(path.join(final, 'Data')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(final, 'Data', 'photo-1010.jpg')).mode & 0o777, 0o600);
      assert.equal(f.writes.relativeFor(final), f.relative);

      // Media planned from the source is then taken from the copy, beside it.
      const planned = [], options = { failClosed: true, reserveOutputName: name => name,
        getOutputRelativePath: name => (layout === 'grouped' ? `${path.extname(name).slice(1)}/${name}` : name) };
      await f.context.extractEmbeddedMedia(f.file, null, [], { ...options, planOnly: true, onPlanned: output => planned.push(output) });
      assert.deepEqual(planned.map(output => output.outputName), ['Deck — clip.mp4', 'Deck — photo.jpg']);
      await f.context.extractEmbeddedMedia(final, f.destination.stagingFolder, null, { ...options,
        logicalPresentationPath: f.file, expectedOutputs: planned, resolveOutputPath: relative => f.writes.prepare(relative),
        materializeBuffer: (file, data) => (f.writes.isDescriptorBound(file)
          ? f.writes.materializeBuffer(file, data) : f.writes.materializeDirectBuffer(file, data)) });

      const snapshot = f.writes.captureTree();
      assert.deepEqual(plain(snapshot.filter(item => item.type === 'bundle').map(item => item.relativePath)), [f.relative]);
      await f.writes.verifyBundles();
      sources.assertCurrent();
      f.context.publishPrivatePackageDestination(f.destination, snapshot);
      f.writes.adoptPublishedRoot(f.destination.destFolder);
      f.writes.dispose();
      await sources.close();
      assert.deepEqual(listTree(path.join(f.destination.destFolder, f.relative)), listTree(f.file));
      assert.deepEqual(f.leftovers(), []);
    });
  }
}

test('a large bundle is copied without holding up the main process', async t => {
  const f = packageFixture(t, 'folder', { large: true }), sources = await f.open();
  let progress = 0, turns = 0;
  f.workers.onMessage = message => { if (message.type === 'bundle-progress') progress += 1; };
  const timer = setInterval(() => { turns += 1; }, 1);
  t.after(() => clearInterval(timer));
  await f.context.copyReviewedKeynoteBundle(sources.get(0), f.writes.prepare(f.relative), f.writes);
  assert.ok(turns > 5, `the event loop kept running (${turns} turns)`);
  assert.ok(progress > 0, 'the worker reported progress');
  assert.equal(f.workers.sent.includes('chunk'), false, 'no bundle bytes pass through the main process');
  assert.equal(await f.writes.cleanup(), true);
  assert.deepEqual(f.leftovers(), []);
});

test('a source that changes after review, or while it is copied, leaves nothing behind', async t => {
  const isChanged = error => error.code === 'package_review_changed';
  const before = packageFixture(t, 'folder');
  fs.writeFileSync(path.join(before.file, 'Data', 'added.png'), 'x');
  await assert.rejects(before.open(), isChanged);
  assert.equal(await before.writes.cleanup(), true);

  const opened = packageFixture(t, 'folder'), openedSources = await opened.open();
  fs.writeFileSync(path.join(opened.file, 'Data', 'photo-1010.jpg'), Buffer.alloc(3000, 4));
  await assert.rejects(opened.context.copyReviewedKeynoteBundle(openedSources.get(0), opened.writes.prepare(opened.relative), opened.writes), isChanged);
  assert.throws(() => openedSources.assertCurrent(), isChanged);
  assert.equal(await opened.writes.cleanup(), true);

  const during = packageFixture(t, 'folder', { large: true }), sources = await during.open();
  let changed = false;
  during.workers.onMessage = message => {
    if (message.type !== 'bundle-progress' || changed) return;
    changed = true;
    fs.appendFileSync(path.join(during.file, 'Data', 'big-1099.mov'), 'late');
  };
  await assert.rejects(during.context.copyReviewedKeynoteBundle(sources.get(0), during.writes.prepare(during.relative), during.writes), isChanged);
  assert.equal(changed, true);
  assert.equal(await during.writes.cleanup(), true);
  for (const f of [before, opened, during]) {
    assert.deepEqual(f.leftovers(), []);
    assert.deepEqual(fs.readdirSync(f.output), []);
  }
});

test('a copy that is altered before publication is refused, and cleanup spares files Crate did not write', async t => {
  for (const layout of ['grouped', 'flat']) {
    const f = packageFixture(t, 'folder', { layout }), sources = await f.open(), final = f.writes.prepare(f.relative);
    await f.context.copyReviewedKeynoteBundle(sources.get(0), final, f.writes);
    const snapshot = f.writes.captureTree(), copied = path.join(f.destination.stagingFolder, f.relative);
    fs.writeFileSync(path.join(copied, 'Data', 'photo-1010.jpg'), Buffer.alloc(3000, 4));
    assert.throws(() => f.context.publishPrivatePackageDestination(f.destination, snapshot), error => error.code === 'package_review_changed');
    await assert.rejects(f.writes.verifyBundles(), error => error.code === 'package_output_changed');
    assert.equal(await f.writes.cleanup(), true, layout);
    assert.deepEqual(f.leftovers(), []);
    assert.deepEqual(fs.readdirSync(f.output), []);
  }
  const f = packageFixture(t, 'folder'), sources = await f.open(), final = f.writes.prepare(f.relative);
  await f.context.copyReviewedKeynoteBundle(sources.get(0), final, f.writes);
  fs.writeFileSync(path.join(final, 'Data', 'someone-else.txt'), 'keep');
  assert.throws(() => f.writes.captureTree(), error => error.code === 'package_review_changed');
  assert.equal(await f.writes.cleanup(), false, 'a foreign file is reported, not deleted');
  assert.equal(listTree(f.dir).filter(([name]) => name.endsWith('someone-else.txt')).length, 1);
});

// A staged package of ordinary files, as Package publishes it.
async function stagedFiles(t, { largeBytes = 0 } = {}) {
  const f = packageFixture(t, 'folder'), film = f.writes.prepare(path.join('mov', 'Film.mov'));
  await f.writes.materializeBuffer(film, Buffer.alloc(largeBytes || 4096, 1), 0o600);
  await f.writes.materializeBuffer(f.writes.prepare(path.join('png', 'Hero.png')), Buffer.alloc(3000, 2), 0o600);
  const staging = f.destination.stagingFolder;
  return { ...f, staging, film: path.join(staging, 'mov', 'Film.mov'), hero: path.join(staging, 'png', 'Hero.png') };
}
const isReviewChanged = error => error.code === 'package_review_changed';

test('a large packaged file yields during capture and publication', async t => {
  const largeBytes = 8 * 1024 * 1024, f = await stagedFiles(t, { largeBytes });
  const guarded = f.context.fs, read = guarded.read, readSync = guarded.readSync;
  let pending = false, chunks = 0;
  guarded.read = (fd, buffer, offset, length, position, done) => {
    assert.equal(pending, false);
    pending = true;
    read(fd, buffer, offset, length, position, (error, count) => setImmediate(() => {
      pending = false;
      if (count) chunks++;
      done(error, count);
    }));
  };
  guarded.readSync = (fd, ...args) => {
    assert.ok(fs.fstatSync(fd).size < largeBytes);
    return readSync(fd, ...args);
  };
  const snapshot = await f.writes.captureReviewedTree();
  assert.equal(chunks, 8);
  assert.equal(snapshot.find(item => item.relativePath === path.join('mov', 'Film.mov')).sha256,
    crypto.createHash('sha256').update(fs.readFileSync(f.film)).digest('hex'));
  await f.context.publishReviewedPackageDestination(f.destination, snapshot, () => {});
  assert.equal(chunks, 16);
  assert.equal(fs.statSync(path.join(f.destination.destFolder, 'mov', 'Film.mov')).size, largeBytes);
  f.writes.adoptPublishedRoot(f.destination.destFolder);
  f.writes.dispose();
  assert.deepEqual(f.leftovers(), []);
});

test('small packaged files are read back without waiting for another thread, in short turns', async t => {
  const f = await stagedFiles(t), guarded = f.context.fs, readSync = guarded.readSync;
  for (let n = 0; n < 40; n += 1) await f.writes.materializeBuffer(f.writes.prepare(path.join('png', `small-${n}.png`)), Buffer.alloc(2000, n), 0o600);
  const waits = () => { throw new Error('a small file waited for another thread'); };
  guarded.read = waits;
  guarded.promises = { ...guarded.promises, open: waits };
  // Every read takes 3 ms on this clock, so the turns do not depend on the machine.
  let clock = Date.now() + 1000, reads = 0, sinceTurn = 0, longest = 0, running = true;
  guarded.readSync = (...args) => { clock += 3; reads += 1; sinceTurn += 1; longest = Math.max(longest, sinceTurn); return readSync(...args); };
  f.context.Date = class extends Date { static now() { return clock; } };
  (function turn() { if (running) { sinceTurn = 0; setImmediate(turn); } })();
  t.after(() => { running = false; });
  const snapshot = await f.writes.captureReviewedTree();
  await f.context.verifyPrivateStagedPackageBytes(f.staging, snapshot);
  assert.equal(reads, 2 * 2 * 42, 'every file is read to its end, twice');
  assert.ok(longest <= 8, `the event loop ran between small files (${longest} reads in one turn)`);
  for (const item of snapshot.filter(entry => entry.type === 'file')) {
    assert.equal(item.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(f.staging, item.relativePath))).digest('hex'));
  }
  f.writes.dispose();
});

test('a packaged file that keeps growing while it is read back is refused at once', async t => {
  const f = await stagedFiles(t), guarded = f.context.fs, readSync = guarded.readSync;
  let reads = 0;
  guarded.readSync = (...args) => {
    reads += 1;
    if (reads <= 50) fs.appendFileSync(f.film, 'more');
    return readSync(...args);
  };
  await assert.rejects(f.writes.captureReviewedTree(), isReviewChanged);
  assert.ok(reads <= 2, `it stopped after ${reads} reads`);
  f.writes.dispose();
});

test('a same-size write at rename is withdrawn even with identical file times', async t => {
  const f = await stagedFiles(t), guarded = f.context.fs;
  for (const method of ['lstatSync', 'fstatSync']) {
    guarded[method] = (...args) => {
      const stat = fs[method](...args);
      if (stat?.isFile()) stat.ctimeNs = stat.mtimeNs = 1000000000n;
      return stat;
    };
  }
  const snapshot = await f.writes.captureReviewedTree();
  await f.context.verifyPrivateStagedPackageBytes(f.staging, snapshot);
  guarded.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (from === f.staging) fs.writeFileSync(path.join(to, 'mov', 'Film.mov'), Buffer.alloc(4096, 2));
  };
  await assert.rejects(f.context.publishReviewedPackageDestination(f.destination, snapshot, () => {}), isReviewChanged);
  assert.deepEqual(fs.readdirSync(f.output), []);
  assert.equal(await f.writes.cleanup(), true);
});

test('bytes that differ from the captured ones are refused even when every file attribute matches', async t => {
  const f = await stagedFiles(t), snapshot = await f.writes.captureReviewedTree();
  await f.context.verifyPrivateStagedPackageBytes(f.staging, snapshot);
  fs.writeFileSync(f.film, Buffer.alloc(4096, 9));
  // The snapshot is told the new attributes, so only the bytes can give it away.
  snapshot.find(item => item.relativePath === path.join('mov', 'Film.mov')).stat =
    f.context.serializePrivateStagedPackageStat(fs.lstatSync(f.film, { bigint: true }));
  await assert.rejects(f.context.verifyPrivateStagedPackageBytes(f.staging, snapshot), isReviewChanged);
  // A snapshot without a hash proves nothing about the bytes.
  const hero = snapshot.find(item => item.relativePath === path.join('png', 'Hero.png'));
  await f.context.verifyPrivateStagedPackageBytes(f.staging, [hero]);
  delete hero.sha256;
  await assert.rejects(f.context.verifyPrivateStagedPackageBytes(f.staging, [hero]), isReviewChanged);
  assert.equal(await f.writes.cleanup(), true);
  assert.deepEqual(fs.readdirSync(f.output), []);
});

test('a missing staged file changes the review and a moved root changes the output', async t => {
  for (const change of [
    f => fs.renameSync(f.staging, f.staging + '-moved'),
    f => fs.unlinkSync(f.film),
    f => { fs.unlinkSync(f.film); fs.symlinkSync(f.file, f.film); },
  ]) {
    const f = await stagedFiles(t), snapshot = await f.writes.captureReviewedTree();
    change(f);
    const moved = !fs.existsSync(f.staging), link = !moved && fs.lstatSync(f.film, { throwIfNoEntry: false })?.isSymbolicLink();
    await assert.rejects(f.context.verifyPrivateStagedPackageBytes(f.staging, snapshot),
      error => error.code === (moved ? 'package_output_changed' : 'package_review_changed'));
    assert.deepEqual(fs.readdirSync(f.output), []);
    assert.equal(await f.writes.cleanup(), !link);
    if (link) assert.equal(fs.readlinkSync(f.film), f.file);
    else assert.deepEqual(f.leftovers(), []);
  }
});

test('any change to a packaged file after its bytes were verified stops publication', async t => {
  const changes = {
    'rewritten with the same size and times': f => {
      const { atime, mtime } = fs.statSync(f.film);
      fs.writeFileSync(f.film, Buffer.alloc(4096, 9));
      fs.utimesSync(f.film, atime, mtime);
    },
    'replaced by another file': f => {
      fs.writeFileSync(f.film + '.new', Buffer.alloc(4096, 1), { mode: 0o600 });
      fs.renameSync(f.film + '.new', f.film);
    },
    'replaced by a link': f => { fs.unlinkSync(f.film); fs.symlinkSync(f.file, f.film); },
    'given a second name': f => fs.linkSync(f.film, path.join(f.dir, 'second-name.mov')),
    'made readable to others': f => fs.chmodSync(f.film, 0o644),
    'removed': f => fs.unlinkSync(f.film),
    'joined by an unknown file': f => fs.writeFileSync(path.join(f.staging, 'png', 'extra.png'), 'x', { mode: 0o600 }),
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = await stagedFiles(t), snapshot = await f.writes.captureReviewedTree();
    await f.context.verifyPrivateStagedPackageBytes(f.staging, snapshot);
    change(f);
    await assert.rejects(async () => f.context.publishReviewedPackageDestination(f.destination, snapshot, () => {}), isReviewChanged, name);
    assert.deepEqual(fs.readdirSync(f.output), [], name);
    f.writes.dispose();
  }
});

test('capture rejects a change before its first read and checks the open file and pathname separately after EOF', async t => {
  for (const fault of ['before', 'fstatSync', 'lstatSync']) {
    const f = await stagedFiles(t), guarded = f.context.fs;
    let eof = false, injected = false;
    // A missing final fstat must not inject the fault into the next file's initial fstat.
    guarded.openSync = (...args) => { eof = false; return fs.openSync(...args); };
    const read = guarded.readSync;
    guarded.readSync = (...args) => {
      if (fault === 'before' && !injected) {
        fs.writeFileSync(f.film, Buffer.alloc(4096, 9));
        injected = true;
      }
      const count = read(...args);
      eof = count === 0;
      return count;
    };
    for (const method of ['lstatSync', 'fstatSync']) {
      guarded[method] = (...args) => {
        const stat = fs[method](...args);
        if (stat?.isFile()) {
          stat.ctimeNs = stat.mtimeNs = 1000000000n;
          if (eof && fault === method && !injected) { stat.ino += 1n; injected = true; }
        }
        return stat;
      };
    }
    await assert.rejects(f.writes.captureReviewedTree(), isReviewChanged, fault);
    assert.equal(injected, true);
    assert.equal(await f.writes.cleanup(), true);
  }
});

test('a worker that dies while copying is cleaned up from the records it sent', async t => {
  const f = packageFixture(t, 'folder', { large: true }), sources = await f.open();
  let killed = false;
  f.workers.onMessage = (message, child) => {
    if (message.type === 'bundle-progress' && !killed) { killed = true; child.kill('SIGKILL'); }
  };
  await assert.rejects(f.context.copyReviewedKeynoteBundle(sources.get(0), f.writes.prepare(f.relative), f.writes), error => error.code === 'package_output_changed');
  assert.equal(killed, true);
  assert.equal(f.leftovers().length > 0, true);
  assert.equal(await f.writes.cleanup(), true);
  assert.deepEqual(f.leftovers(), []);
});

test('B4: parent and worker both reject unsafe ownership records before cleanup', () => {
  const context = loadMain({ code: PACKAGE_CODE() });
  const worker = fs.readFileSync(path.join(__dirname, '..', 'parsers', 'package-transaction-worker.js'), 'utf8');
  const parse = vm.runInNewContext([
    worker.slice(worker.indexOf('function parseIdentity('), worker.indexOf('function parseAncestries(')),
    worker.slice(worker.indexOf('function parseBundleEntries('), worker.indexOf('function parseOwnedBundles(')),
    'parseBundleEntries',
  ].join('\n'), { isSafeBundleRelPath: safety.isSafeBundleRelPath });
  const root = { kind: 'directory', relPath: '', dev: '1', ino: '2' };
  const entry = { kind: 'file', relPath: 'Data/photo.jpg', dev: '1', ino: '3' };
  assert.ok(parse([root, entry]) && context.isPackageBundleRecord(entry));
  for (const relPath of ['.', '..', '/absolute', 'Data//file', 'Data/../file', 'Data\\file', 'C:/file']) {
    assert.equal(parse([root, { ...entry, relPath }]), null);
    assert.equal(context.isPackageBundleRecord({ ...entry, relPath }), false);
  }
});

test('B4: a worker exit on the first partial write leaves only acknowledged entries for cleanup', async t => {
  for (const layout of ['flat', 'grouped']) {
    const f = packageFixture(t, 'folder', { layout });
    const first = 'Data/000-first.mov';
    fs.writeFileSync(path.join(f.file, first), Buffer.alloc(2 * 1024 * 1024, 3));
    f.entry.sourceFingerprint = f.context.getPackageReviewSourceFingerprint(f.file);
    const sources = await f.open(), final = f.writes.prepare(f.relative), created = [];
    f.workers.stopAfterFirstWrite = true;
    f.workers.onMessage = message => {
      if (message.type !== 'bundle-progress' || !message.created.length) return;
      assert.equal(message.created.length, 1);
      const [record] = message.created;
      created.push(record.relPath);
      if (record.kind === 'file') assert.equal(fs.statSync(path.join(final, record.relPath)).size, 0);
    };
    await assert.rejects(f.context.copyReviewedKeynoteBundle(sources.get(0), final, f.writes),
      error => error.code === 'package_output_changed');
    assert.deepEqual(created, ['Data', first]);
    assert.equal(f.workers.sent.filter(type => type === 'ownership-ack').length, 3);
    assert.equal(fs.statSync(path.join(final, first)).size, 1024 * 1024);
    assert.equal(await f.writes.cleanup(), true);
    await sources.close();
    assert.deepEqual(f.leftovers(), []);
    assert.deepEqual(fs.readdirSync(f.output), []);
  }
});

test('B5: Quick Package copies both layouts and the IPC publishes only verified, authorized output', async t => {
  const { packageMasterFile } = require('../parsers');
  for (const form of ['folder', 'index-zip']) {
    const dir = tempDir(t), file = makeKey(dir, form), out = path.join(dir, 'standalone');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'Deck.key'), 'existing');
    const direct = await packageMasterFile(file, out);
    assert.equal(path.basename(direct.files[0].copied), 'Deck_1.key');
    assert.equal(fs.readFileSync(path.join(out, 'Deck.key'), 'utf8'), 'existing');
    assert.deepEqual(listTree(direct.files[0].copied), listTree(file));
    assert.equal(direct.assetsCopied, 4);

    const workers = forkWorkers(t, dir), desktop = path.join(dir, 'Desktop');
    fs.mkdirSync(desktop);
    let handler, usage = 0, retire = true;
    loadMain({ code: [...PACKAGE_CODE(),
      section("registerTrustedIpcHandler('v2:package-file',", "registerTrustedIpcHandler('v2:supported-extensions',")],
    extra: {
      utilityProcess: workers, PACKAGE_TRANSACTION_WORKER_PATH: 'worker', os: { homedir: () => dir },
      registerTrustedIpcHandler: (_channel, invoke) => { handler = invoke; },
      packageInFlight: false, getPackageLimitResult: () => null, retryPendingFigmaCommits() {},
      incrementPackageUsage: () => { usage++; }, rememberGeneratedPackageOutputPath() {},
      captureAccountAuthorization: () => () => {
        if (retire && workers.sent.includes('bundle-verify')) throw new Error('account retired');
      },
    } });
    assert.equal((await handler(null, file)).error, 'account retired');
    assert.equal(usage, 0);
    assert.deepEqual(fs.readdirSync(desktop), []);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('.crate-package')), []);
    retire = false;
    workers.sent.length = 0;
    const result = await handler(null, file);
    assert.equal(result.success, true);
    assert.equal(usage, 1);
    assert.equal(result.assetsMissing.length, 0);
    assert.equal(result.assetsCopied, 4);
    assert.equal(result.files.length, 5);
    assert.ok(workers.sent.includes('bundle-copy') && workers.sent.includes('bundle-verify'));
    assert.deepEqual(listTree(result.files[0].copied), listTree(file));
    for (const item of result.files.slice(1)) {
      assert.equal(item.source, 'embedded');
      assert.deepEqual(fs.readFileSync(item.copied), fs.readFileSync(path.join(file, item.original.split('!')[1])));
    }
  }
});

test('B5: Quick Package rejects non-bundles and rolls back changed masters without removing foreign files', async t => {
  const { packageMasterFile } = require('../parsers');
  const dir = tempDir(t), out = path.join(dir, 'standalone'), file = makeKey(dir, 'folder');
  for (const name of ['empty.key', 'plain.pptx', 'plain.ai']) {
    const invalid = path.join(dir, name);
    fs.mkdirSync(invalid);
    await assert.rejects(packageMasterFile(invalid, out));
  }
  await assert.rejects(packageMasterFile(file, path.join(file, 'Data', 'out')), /inside the source/);
  assert.equal(fs.existsSync(path.join(file, 'Data', 'out')), false);
  const broken = makeKey(dir, 'index-zip', { name: 'Broken.key' });
  fs.writeFileSync(path.join(broken, 'Index.zip'), 'damaged');
  await assert.rejects(packageMasterFile(broken, out));
  await assert.rejects(packageMasterFile(file, out, { onProgress({ stage }) {
    if (stage !== 'copying') return;
    fs.writeFileSync(path.join(out, 'Deck.key', 'extra.txt'), 'keep');
  } }), /changed/);
  assert.deepEqual(listTree(out).map(([name]) => name), ['Deck.key/extra.txt']);
  const f = packageFixture(t, 'index-zip', { layout: 'flat' });
  await assert.rejects(packageMasterFile(f.file, f.destination.stagingFolder, {
    createBundleTransaction: () => f.writes,
    onProgress({ stage }) { if (stage === 'copying') fs.appendFileSync(path.join(f.file, 'Data', 'photo-1010.jpg'), 'late'); },
  }), /changed/);
  assert.equal(await f.writes.cleanup(), true);
  assert.deepEqual(f.leftovers(), []);
});

test('package review takes a .key folder only when it is a readable bundle', async t => {
  const dir = tempDir(t), context = loadMain({ code: PACKAGE_CODE() });
  const state = file => context.getPackageReviewSourceFingerprint(file).state;
  assert.equal(state(makeKey(dir, 'zip', { name: 'zip.key' })), 'present');
  const bundle = makeKey(dir, 'folder', { name: 'folder.key' }), first = plain(context.getPackageReviewSourceFingerprint(bundle));
  assert.equal(first.state, 'present');
  assert.deepEqual(plain(context.getPackageReviewSourceFingerprint(bundle)), first);
  fs.writeFileSync(path.join(bundle, 'Index', 'Document.iwa'), 'saved again');
  assert.notEqual(plain(context.getPackageReviewSourceFingerprint(bundle)).bundle, first.bundle);
  fs.mkdirSync(path.join(dir, 'plain.key'));
  assert.equal(state(path.join(dir, 'plain.key')), 'unavailable');
  fs.symlinkSync(bundle, path.join(dir, 'alias.key'));
  assert.equal(state(path.join(dir, 'alias.key')), 'symlink');
  fs.symlinkSync('/etc/hosts', path.join(bundle, 'Data', 'link.png'));
  assert.equal(state(bundle), 'unavailable');
});

// --- Watcher events inside a bundle ---

// The production handlers with the coordinator reduced to "admit now": the
// coordinator itself is covered by watcher-reliability-pr3a.test.js.
function installWatcher(t, { accepted = [], admitNew = true } = {}) {
  const state = { active: true, accepted: new Set(accepted) }, handlers = {}, scans = [], staged = [], statsSeen = [], waits = [];
  const context = vm.createContext({
    path, fs, Promise, Set, Map, Date, process: { env: {} }, console: { log() {}, warn() {}, error() {} },
    require: createRequire(mainFile), setTimeout: callback => setImmediate(callback), clearTimeout() {},
    chokidar: { watch: () => ({ on: (event, handler) => { handlers[event] = handler; } }) },
    accountSession: { generation: 1 }, acceptedSourceWatchSubscriptions: new Map(), watchers: new Map(),
    lastFileActivity: new Map(), inactivityNotified: new Set(), normalizeTrackedFilePath: file => file,
    isAcceptedSourceWatchSubscriptionCurrent: () => state.active, isWithinDefaultWatchRoots: () => true,
    captureWatchingScanEvent: () => ({ current: () => state.active, close() {} }),
    captureProjectOperation: () => ({ current: () => state.active, currentIgnoringScope: () => state.active, adoptScope: () => true, close() {} }),
    getProjectByIdFast: () => ({}), getFreshActiveWatchingProject: () => (state.active ? { watchStartedAt: 1 } : null),
    isAcceptedProjectFilePath: (_project, file) => state.accepted.has(file),
    isUnacceptedGenericChangeInCurrentWatchSession: async (_project, _file, stats) => { statsSeen.push(stats); return admitNew; },
    getBoundedChokidarAddStats: async () => ({}), mutateProject: (_id, change) => change({ files: [] }),
    stageLiveObservedFile: (_project, entry, options) => {
      if (state.accepted.has(entry.path) || !options.allowDirect) return { changed: false };
      staged.push([entry.path, entry.name, entry.ext]);
      state.accepted.add(entry.path);
      return { changed: true, decision: 'direct' };
    },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct' }, OBSERVER_KINDS: { CHOKIDAR: 'chokidar' },
    recordSessionObservedFile() {}, markCurrentSessionFilesystemEvidence() {}, sendProjectFileStateToRenderer() {},
    getWatcherCoordinator: () => ({ isCurrent: () => true, snapshot: () => ({}) }), holdSaveEvent() {},
    runBackgroundWatcherOperation: async (_id, _kind, admit) => ({ admitted: true, settled: await admit(1) }),
    scheduleScanOnSavePresentation: (_id, file) => { scans.push(['presentation', file]); return Promise.resolve(); },
    scheduleScanOnSave: (_id, file) => { scans.push(['psd', file]); return Promise.resolve(); },
    runScanOnOpen: async (_id, file) => { scans.push(['open', file]); return {}; }, trackRunningSaveScan: (_id, scanRun) => scanRun,
  });
  vm.runInContext([
    section('const PRIMARY_DESIGN_EXTENSIONS', ';\n'), ';', section('const SCAN_ON_OPEN_EXTENSIONS', ';\n'), ';',
    "(projectId => { const activationToken = 1, watchPaths = ['/synthetic'];",
    section('  const watcher = chokidar.watch(watchPaths, {', '  watchers.set(projectId, watcher);\n'), "})('p');",
  ].join('\n'), context);
  return { state, scans, staged, statsSeen, waits, emit: (event, file, stats) => handlers[event](file, stats) };
}

test('an event for a file inside a bundle is an event for the bundle', async t => {
  const dir = tempDir(t);
  for (const form of ['folder', 'index-zip']) {
    const bundle = makeKey(dir, form, { name: `${form}.key` });
    const inner = [form === 'folder' ? 'Index/Document.iwa' : 'Index.zip', 'Data/photo-1010.jpg', 'Data/st-temp~1.tmp'];
    for (const event of ['add', 'change']) {
      for (const name of inner) {
        const known = installWatcher(t, { accepted: [bundle] });
        await known.emit(event, path.join(bundle, name), { mtimeMs: 1, birthtimeMs: 1 });
        assert.deepEqual(known.scans, [['presentation', bundle]], `${event} ${name}`);
        assert.deepEqual(known.staged, []);
      }
    }
    const fresh = installWatcher(t);
    await fresh.emit('change', path.join(bundle, 'Data', 'photo-1010.jpg'), { mtimeMs: 1, birthtimeMs: 1 });
    assert.deepEqual(fresh.staged, [[bundle, `${form}.key`, '.key']], 'the bundle is captured, not the file inside it');
    assert.deepEqual(fresh.statsSeen, [null], 'times of an inner file are not used for the bundle');
  }
});

test('bundle events keep the membership and account checks, and other folders are left alone', async t => {
  const dir = tempDir(t), bundle = makeKey(dir, 'folder'), inner = path.join(bundle, 'Index', 'Document.iwa');
  const refused = installWatcher(t, { admitNew: false });
  await refused.emit('change', inner);
  const stopped = installWatcher(t, { accepted: [bundle] });
  stopped.state.active = false;
  await stopped.emit('change', inner);
  await stopped.emit('add', inner);
  for (const f of [refused, stopped]) assert.deepEqual([f.scans, f.staged], [[], []]);

  // While Keynote replaces an accepted bundle, its folder may be missing for a moment.
  const replacing = installWatcher(t, { accepted: [bundle] });
  fs.renameSync(bundle, `${bundle}.old`);
  await replacing.emit('change', inner);
  assert.deepEqual(replacing.scans, [['presentation', bundle]]);

  const folder = path.join(dir, 'Not a deck.key');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'Art.psd'), 'x');
  const ordinary = installWatcher(t);
  await ordinary.emit('change', path.join(folder, 'Art.psd'), { mtimeMs: 1, birthtimeMs: 1 });
  await ordinary.emit('change', path.join(folder, 'notes.txt'));
  assert.deepEqual(ordinary.scans, [['psd', path.join(folder, 'Art.psd')]]);
  assert.deepEqual(ordinary.statsSeen, [{ mtimeMs: 1, birthtimeMs: 1 }]);
});

test('a bundle is watched by name unless a default root reaches inside it', t => {
  const dir = tempDir(t), home = path.join(dir, 'Desktop'), deepFolder = path.join(home, 'a', 'b', 'c');
  for (const folder of [deepFolder, path.join(dir, 'Other')]) fs.mkdirSync(folder, { recursive: true });
  const near = makeKey(home, 'folder', { name: 'Near.key' }), deep = makeKey(deepFolder, 'folder', { name: 'Deep.key' });
  const deepZip = makeKey(deepFolder, 'zip', { name: 'DeepZip.key' }), outside = makeKey(path.join(dir, 'Other'), 'index-zip', { name: 'Out.key' });
  const plainFolder = path.join(dir, 'Other', 'Folder.key');
  fs.mkdirSync(plainFolder);
  const added = [], subscription = { roots: [home], paths: new Map(), watcher: { add: file => added.push(file), unwatch() {} } };
  const project = { id: 'p', files: [near, deep, deepZip, outside, plainFolder].map(file => ({ path: file })) };
  const context = vm.createContext({
    path, fs, Set, Map, require: createRequire(mainFile), normalizeTrackedFilePath: file => file, accountSession: { generation: 1 },
    MAX_ACCEPTED_SOURCE_WATCH_PATHS: 256, acceptedSourceWatchSubscriptions: new Map([['p', subscription]]),
    isAcceptedSourceWatchSubscriptionCurrent: () => true, getFreshActiveWatchingProject: () => project, isWorkingSourceFile: () => true,
    getIllustratorScopedProjectView: value => value, getTrackedFileDedupKey: file => file.path,
    getWorkingSourceMembership: () => ({ facts: { get: () => ({ included: true }) } }),
  });
  vm.runInContext([
    section('const PRIMARY_DESIGN_EXTENSIONS', ';\n'), ';', section('const SCAN_ON_OPEN_EXTENSIONS', ';\n'), ';',
    section('function isWithinDefaultWatchRoots(', 'function isAcceptedSourceWatchSubscriptionCurrent('),
    section('function qualifyWorkingSourceWatchPath(', 'const watcherCoordinators'),
  ].join('\n'), context);
  context.syncAcceptedSourceWatchSubscriptions('p');
  assert.deepEqual(added.sort(), [deep, outside].sort());
  const coverage = file => plain(context.getWorkingSourceWatchCoverage(project, { path: file }, context.getWorkingSourceMembership()));
  assert.deepEqual([near, deep, deepZip, outside, plainFolder].map(file => coverage(file).reason),
    ['default-root-eligible', 'exact-path-enrolled', 'default-root-eligible', 'exact-path-enrolled', 'source-not-regular']);
});

test('the times of a bundle are the newest times inside it', async t => {
  const dir = tempDir(t), bundle = makeKey(dir, 'folder'), future = new Date(Date.now() + 3600 * 1000);
  const context = vm.createContext({ fs, Promise, setTimeout, clearTimeout, require: createRequire(mainFile), CHOKIDAR_ADD_STAT_TIMEOUT_MS: 5000 });
  vm.runInContext(section('async function getBoundedChokidarAddStats(', 'async function startWatching('), context);
  fs.utimesSync(path.join(bundle, 'Data', 'photo-1010.jpg'), future, future);
  const times = await context.getBoundedChokidarAddStats(bundle, () => true);
  assert.ok(Math.abs(times.mtimeMs - future.getTime()) < 1000);
  assert.equal(times.birthtimeMs, fs.statSync(bundle).birthtimeMs);
  // The same times decide which of two copies of a document is the newer one.
  vm.runInContext(section('function getPackageSourceMasterStat(', '\nfunction '), context);
  assert.equal(context.getPackageSourceMasterStat({ path: bundle }).mtimeMs, times.mtimeMs);
});

// --- Review follow-ups from PR #462 ---

test('NB-1: movie links count toward the reference limit, repeated or not', () => {
  const index = urls => [['Index/Metadata.iwa', metadata([], [])], ['Index/Slide.iwa', iwa(...urls.map((url, id) => (
    object(100 + id, 3007, bytes(17, url)))))]].map(([name, data]) => ({ path: name, data }));
  const links = Array.from({ length: 40 }, (_, id) => `https://video.invalid/${id}`);
  for (const urls of [links, links.map(() => links[0])]) {
    const open = keynote.scanKeynoteIwa(index(urls), { maxReferences: 40 });
    assert.equal(open.valid, true);
    assert.equal(open.externalMovies.length, new Set(urls).size);
    const limited = keynote.scanKeynoteIwa(index(urls), { maxReferences: 39 });
    assert.deepEqual([limited.valid, limited.reason], [false, 'reference_limit']);
  }
});

test('NB-2: a path that cannot be checked is not a bundle, and never throws', t => {
  const real = fs.lstatSync;
  t.after(() => { fs.lstatSync = real; });
  for (const code of ['EACCES', 'ELOOP', 'ENAMETOOLONG', 'EIO', 'EPERM']) {
    fs.lstatSync = () => { throw Object.assign(new Error(code), { code }); };
    assert.equal(keynote.findKeynoteBundleRoot('/synthetic/Deck.key/Index/Document.iwa'), null, code);
    assert.deepEqual(keynote.detectKeynoteDirectoryBundle('/synthetic/Deck.key'), { isBundle: false, reason: 'unreadable' }, code);
    assert.equal(keynote.isKeynoteDirectoryBundle('/synthetic/Deck.key'), false, code);
  }
  fs.lstatSync = real;
  assert.equal(keynote.findKeynoteBundleRoot(`/tmp/${'x'.repeat(5000)}.key/Index/Document.iwa`), null);
});

test('NB-6: a bundle with a name that is unsafe elsewhere is refused whole', t => {
  const dir = tempDir(t), bundle = makeKey(dir, 'folder'), out = path.join(dir, 'out');
  fs.writeFileSync(path.join(bundle, 'Data', 'a\\b.png'), 'x');
  fs.mkdirSync(out);
  assert.throws(() => safety.copyDirectoryBundleIntoPackage(bundle, out, 'Deck.key'), /unsafe path/);
  assert.deepEqual(fs.readdirSync(out), []);
});
