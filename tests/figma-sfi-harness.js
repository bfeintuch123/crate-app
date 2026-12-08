// Shared harness for the Staged First Import tests (PR #385, run 348).
// Loads main.js with the same stubs as tests/figma-link-per-project.test.js.
// CRATE_SFI_BACKEND=sqlite makes the store double look like a real
// electron-store, so main.js runs on the SQLite project store instead of the
// JSON fallback.  Not a test file itself (no .test.js suffix).
'use strict';

const assert = require('./bounded-assert');
const Module = require('module');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { fork: realChildProcessFork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { promisify: nodePromisify } = require('util');
const { createAutomaticPackageReviewCaller } = require('./package-review-ipc-helper');

const SFI_BACKEND = process.env.CRATE_SFI_BACKEND === 'sqlite' ? 'sqlite' : 'fallback';
const originalSetTimeout = global.setTimeout;
const originalSetInterval = global.setInterval;
const originalClearInterval = global.clearInterval;
const originalClearTimeout = global.clearTimeout;

// main.js keeps app-lifetime timers (60 s Figma pollers, the inactivity
// checker, watcher intervals).  The app ends them by quitting; a test file
// must end them itself, or its process never exits (probe #396 hung here
// after the last test).  Every timer is tracked and cleared at the end.
const activeIntervals = new Set();
const activeTimeouts = new Set();
global.setInterval = function trackedSetInterval(fn, delay, ...args) {
  const timer = originalSetInterval(fn, delay, ...args);
  activeIntervals.add(timer);
  return timer;
};
global.clearInterval = function trackedClearInterval(timer) {
  activeIntervals.delete(timer);
  return originalClearInterval(timer);
};
global.setTimeout = function trackedSetTimeout(fn, delay, ...args) {
  let timer;
  const wrapped = (...wrappedArgs) => {
    activeTimeouts.delete(timer);
    return fn(...wrappedArgs);
  };
  timer = originalSetTimeout(wrapped, delay, ...args);
  activeTimeouts.add(timer);
  return timer;
};
global.clearTimeout = function trackedClearTimeout(timer) {
  activeTimeouts.delete(timer);
  return originalClearTimeout(timer);
};
function clearTrackedTimers() {
  for (const timer of [...activeIntervals]) global.clearInterval(timer);
  for (const timer of [...activeTimeouts]) global.clearTimeout(timer);
}
const originalHomedir = os.homedir;
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `crate-sfi-test-home-${SFI_BACKEND}-`));
const TEST_USER_DATA = path.join(TEST_HOME, 'user-data');
const TEST_STORE_PATH = path.join(TEST_USER_DATA, 'config.json');
os.homedir = () => TEST_HOME;

// ---------- Module stub plumbing ----------
const STUBS = new Map();
function setStub(name, factory) {
  STUBS.set(name, factory);
}
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function patchedResolve(request, parent, ...rest) {
  if (STUBS.has(request)) {
    return `\0stub:${request}`;
  }
  return originalResolve.call(this, request, parent, ...rest);
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, ...rest) {
  if (STUBS.has(request)) {
    const factory = STUBS.get(request);
    return factory();
  }
  return originalLoad.call(this, request, parent, ...rest);
};

// ---------- IPC + Store + Electron stubs ----------
const ipcHandlers = new Map();
const ipcEventHandlers = new Map();
const nativeNotifications = [];
let nativeNotificationsSupported = false;
let mainWindowVisible = true;
let mainWindowShowCount = 0;
const electronAppHandlers = new Map();
const rendererMessages = [];
const storageErrorMessages = [];
let appQuitRequested = false;
const trustedRendererMainFrame = {
  url: pathToFileURL(path.resolve(__dirname, '..', 'renderer', 'index.html')).href,
};
const existingRendererWindow = {
  handlers: new Map(),
  isDestroyed: () => false,
  isVisible: () => mainWindowVisible,
  isMinimized: () => false,
  restore: () => {},
  show: () => { mainWindowShowCount++; },
  focus: () => {},
  moveTop: () => {},
  setFocusable: () => {},
  setIgnoreMouseEvents: () => {},
  on(channel, fn) { this.handlers.set(channel, fn); },
  once(channel, fn) { this.handlers.set(channel, fn); },
  loadFile: () => Promise.resolve(),
  webContents: {
    handlers: new Map(),
    mainFrame: trustedRendererMainFrame,
    send(channel, data) {
      rendererMessages.push({ channel, data });
    },
    on(channel, fn) { this.handlers.set(channel, fn); },
    once(channel, fn) { this.handlers.set(channel, fn); },
    setWindowOpenHandler(fn) { this.windowOpenHandler = fn; },
  },
};

class BrowserWindowStub {
  static getAllWindows() {
    return [existingRendererWindow];
  }

  static fromWebContents(webContents) {
    return webContents === existingRendererWindow.webContents ? existingRendererWindow : null;
  }

  constructor() { return existingRendererWindow; }
  on() {}
  loadFile() {}
  setPosition() {}
  show() {}
  focus() {}
  isDestroyed() { return true; }
  webContents = { send: () => {} };
}

class PackageTransactionUtilityProcessStub extends EventEmitter {
  constructor(modulePath, args, options) {
    super();
    this.modulePath = modulePath;
    this.args = args;
    this.options = options;
    this.outputFd = null;
    this.outputIdentity = null;
    this.outputLeafName = null;
    this.expectedLength = 0n;
    this.bytesWritten = 0n;
    this.killed = false;
    queueMicrotask(() => {
      if (!this.killed) this.emit('spawn');
    });
  }

  emitMessage(message) {
    queueMicrotask(() => {
      if (!this.killed) this.emit('message', message);
    });
  }

  postMessage(message) {
    if (this.killed) return;
    try {
      if (message.type === 'init-session') {
        this.emitMessage({ type: 'session-ready' });
        return;
      }
      if (message.type === 'write-start') {
        this.expectedLength = BigInt(message.expectedLength);
        this.outputLeafName = message.leafName;
        this.bytesWritten = 0n;
        this.outputFd = fs.openSync(
          path.join(this.options.cwd, message.leafName),
          fs.constants.O_WRONLY |
            fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_NOFOLLOW,
          0o600
        );
        const opened = fs.fstatSync(this.outputFd, { bigint: true });
        this.outputIdentity = { dev: opened.dev, ino: opened.ino };
        this.emitMessage({
          type: 'opened',
          outputIdentity: {
            dev: `${opened.dev}`,
            ino: `${opened.ino}`,
          },
        });
        return;
      }
      if (message.type === 'ownership-ack') {
        this.emitMessage({ type: 'ready' });
        return;
      }
      if (message.type === 'chunk') {
        const chunk = Buffer.from(message.data);
        fs.writeSync(this.outputFd, chunk, 0, chunk.length, null);
        this.bytesWritten += BigInt(chunk.length);
        this.emitMessage({ type: 'ack', sequence: message.sequence });
        return;
      }
      if (message.type === 'end') {
        fs.fsyncSync(this.outputFd);
        fs.closeSync(this.outputFd);
        this.outputFd = null;
        this.emitMessage({
          type: 'complete',
          bytesWritten: `${this.bytesWritten}`,
          outputIdentity: {
            dev: `${this.outputIdentity.dev}`,
            ino: `${this.outputIdentity.ino}`,
          },
        });
        return;
      }
      if (message.type === 'cleanup') {
        if (this.outputFd !== null) {
          fs.closeSync(this.outputFd);
          this.outputFd = null;
        }
        for (const childName of fs.readdirSync(this.options.cwd)) {
          fs.unlinkSync(path.join(this.options.cwd, childName));
        }
        this.emitMessage({ type: 'complete', bytesWritten: '0' });
        return;
      }
      if (message.type === 'release') {
        this.emitMessage({ type: 'released' });
        queueMicrotask(() => this.kill());
      }
    } catch (error) {
      this.emit('error', error);
      this.kill();
    }
  }

  kill() {
    if (this.killed) return;
    this.killed = true;
    if (this.outputFd !== null) {
      try { fs.closeSync(this.outputFd); } catch (_) {}
      this.outputFd = null;
    }
    queueMicrotask(() => this.emit('exit', 0, null));
  }
}

const electronStub = {
  app: {
    requestSingleInstanceLock: () => true,
    quit: () => { appQuitRequested = true; },
    whenReady: () => ({ then: (fn) => { fn(); } }),
    on(eventName, handler) { electronAppHandlers.set(eventName, handler); },
    isReady: () => true,
    show: () => {},
    focus: () => {},
    getPath: () => TEST_USER_DATA,
    dock: { setMenu: () => {} },
  },
  BrowserWindow: BrowserWindowStub,
  utilityProcess: {
    fork: (modulePath, args, options) => new PackageTransactionUtilityProcessStub(modulePath, args, options),
  },
  Tray: class { constructor() {} on() {} setToolTip() {} isDestroyed() { return true; } destroy() {} },
  ipcMain: {
    handle(channel, fn) { ipcHandlers.set(channel, fn); },
    on(channel, fn) { ipcEventHandlers.set(channel, fn); },
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true }),
    showSaveDialog: async () => ({ canceled: true }),
    showErrorBox: (title, message) => { storageErrorMessages.push({ title, message }); },
  },
  shell: { openPath: () => {} },
  nativeImage: { createFromPath: () => ({ resize: () => ({}) }), createEmpty: () => ({}) },
  Notification: class extends EventEmitter {
    static isSupported() { return nativeNotificationsSupported; }
    constructor(options) { super(); this.options = options; this.shown = 0; this.closed = false; nativeNotifications.push(this); }
    show() { this.shown++; }
    close() { this.closed = true; this.emit('close'); }
  },
  Menu: { buildFromTemplate: () => ({}) },
};
setStub('electron', () => electronStub);

// In-memory electron-store double (the SQLite backend reads it once, to migrate).
let fakeStoreInstance = null;
class FakeStore {
  constructor(opts = {}) {
    this.path = TEST_STORE_PATH;
    fs.mkdirSync(TEST_USER_DATA, { recursive: true });
    fs.writeFileSync(this.path, '{}', { mode: 0o666 });
    fs.chmodSync(this.path, 0o666);
    this.data = JSON.parse(JSON.stringify(opts.defaults || {}));
    fakeStoreInstance = this;
  }
  get(key, fallback) {
    if (!key) return this.data;
    const parts = key.split('.');
    let cur = this.data;
    for (const part of parts) {
      if (cur && Object.prototype.hasOwnProperty.call(cur, part)) cur = cur[part];
      else return fallback;
    }
    return cur === undefined ? fallback : cur;
  }
  set(key, value) {
    if (typeof key === 'object') {
      Object.assign(this.data, key);
      return;
    }
    const parts = key.split('.');
    let cur = this.data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
  }
  delete(key) {
    const parts = key.split('.');
    let cur = this.data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) return;
      cur = cur[parts[i]];
    }
    delete cur[parts[parts.length - 1]];
  }
}
if (SFI_BACKEND === 'sqlite') {
  // main.js uses the SQLite project store only behind a real electron-store.
  FakeStore.prototype.openInEditor = function openInEditor() {};
  FakeStore.prototype.onDidChange = function onDidChange() { return () => {}; };
}
setStub('electron-store', () => FakeStore);

// Stage 2 (UN-07): project reads counted at the store boundary, on both
// stores: the JSON fallback's get('projects') and the SQLite store's
// get('projects') and getProjectById (neither SQLite method calls the
// other).  A read counts only while an unlink cleanup chunk is running,
// which main.js reports through __crateSfiInCleanupChunk (the compile seam
// below).  This never reads the product's logged reads= or its counters.
let cleanupStoreReads = 0;
function noteStoreProjectRead() {
  const inCleanupChunk = globalThis.__crateSfiInCleanupChunk;
  if (typeof inCleanupChunk === 'function' && inCleanupChunk()) cleanupStoreReads += 1;
}
{
  const fakeGet = FakeStore.prototype.get;
  FakeStore.prototype.get = function countedFakeStoreGet(key, ...rest) {
    if (key === 'projects') noteStoreProjectRead();
    return fakeGet.call(this, key, ...rest);
  };
}
try {
  const { CrateSqliteStore } = require('../parsers/sqlite-store');
  const sqliteGet = CrateSqliteStore.prototype.get;
  CrateSqliteStore.prototype.get = function countedSqliteGet(key, ...rest) {
    if (key === 'projects') noteStoreProjectRead();
    return sqliteGet.call(this, key, ...rest);
  };
  const sqliteGetById = CrateSqliteStore.prototype.getProjectById;
  CrateSqliteStore.prototype.getProjectById = function countedSqliteGetProjectById(...args) {
    noteStoreProjectRead();
    return sqliteGetById.apply(this, args);
  };
} catch (error) {
  // Without the SQLite module only the fallback runs (main.js does the same).
  if (SFI_BACKEND === 'sqlite') throw error;
}

// chokidar — never actually watch.
setStub('chokidar', () => ({ watch: () => ({ on: () => {}, close: () => {}, add: () => {}, unwatch: () => {} }) }));

// ag-psd — not exercised in these tests.
setStub('ag-psd', () => ({ readPsd: () => ({}) }));

// child_process — watcher probes are outside this test's scope.
function createChildProcessStub() {
  return {
    on: () => {},
    kill: () => {},
    stdout: { on: () => {} },
    stderr: { on: () => {} },
  };
}

function getCallback(args) {
  return args.find(arg => typeof arg === 'function');
}

function execStub(...args) {
  const callback = getCallback(args);
  if (callback) queueMicrotask(() => callback(null, '', ''));
  return createChildProcessStub();
}
execStub[nodePromisify.custom] = async () => ({ stdout: '', stderr: '' });

function execFileStub(...args) {
  const callback = getCallback(args);
  if (callback) queueMicrotask(() => callback(null, '', ''));
  return createChildProcessStub();
}
execFileStub[nodePromisify.custom] = async () => ({ stdout: '', stderr: '' });

setStub('child_process', () => ({
  execSync: () => '',
  execFileSync: () => '',
  exec: execStub,
  execFile: execFileStub,
  // PR-3a: Figma documents are read in a reader process (parsers/figma-stream-worker.js).
  fork: realChildProcessFork,
}));

// Correction 2: with no bytes set (after a reset), an asset download still
// answers 500 as before, and is recorded; the next reset throws with it, so
// a test that forgot its bytes fails by name instead of ending "nothing
// imported" or waiting on a gate.  A test that wants failed downloads says so
// (setDownloadsFail).  Only CDN asset requests are recorded.
const downloadsWithoutBytes = [];
function isAssetDownloadUrl(rawUrl) {
  try { return new URL(String(rawUrl)).hostname.startsWith('cdn.'); } catch (_) { return false; }
}
const failedDownload = async () => ({ ok: false, status: 500, json: async () => ({}) });
const noBytesSet = async (rawUrl) => {
  if (isAssetDownloadUrl(rawUrl)) downloadsWithoutBytes.push(String(rawUrl).split('?')[0]);
  return failedDownload();
};
let fetchHandler = noBytesSet;
setStub('node-fetch', () => (...args) => fetchHandler(...args));

// Figma parser — keep the real URL/scope parsing helpers, but make auth and
// polling deterministic instead of depending on the developer machine.
const { FigmaParser: RealFigmaParser } = require('../parsers/figma');
let storedFigmaToken = null;
let nextFigmaTokenVerification = { valid: true };
let nextFigmaLinkValidation = null;
let figmaLinkValidationCalls = [];
let nextFigmaStoreResult = true;
let nextFigmaScanResult = null;
let nextFigmaScanError = null;
let lastFigmaScanOptions = null;
let figmaScanInvocationCount = 0;
let figmaScanDelayMs = 0;
let useRealFigmaAutoTrackScan = false;
let useRealFigmaLinkValidation = false;
let tokenLookupOverride = null;
let tokenLookupCalls = 0;
class TestFigmaParser extends RealFigmaParser {
  async getStoredToken() {
    if (typeof tokenLookupOverride === 'function') return tokenLookupOverride(++tokenLookupCalls);
    return storedFigmaToken;
  }

  async storeToken(token) {
    if (!token || typeof token !== 'string') return false;
    if (!nextFigmaStoreResult) return false;
    storedFigmaToken = token;
    return true;
  }

  async verifyTokenCandidate() {
    return { ...nextFigmaTokenVerification };
  }

  async validateTrackedFileScope(fileKey, scopeEntry, options = {}) {
    figmaLinkValidationCalls.push({ fileKey, scopeEntry: JSON.parse(JSON.stringify(scopeEntry || null)) });
    if (useRealFigmaLinkValidation) return super.validateTrackedFileScope(fileKey, scopeEntry, options);
    if (typeof nextFigmaLinkValidation === 'function') {
      return await nextFigmaLinkValidation(fileKey, scopeEntry, options);
    }
    if (Array.isArray(nextFigmaLinkValidation)) {
      const next = nextFigmaLinkValidation.shift();
      if (next) return JSON.parse(JSON.stringify(next));
    } else if (nextFigmaLinkValidation) {
      return JSON.parse(JSON.stringify(nextFigmaLinkValidation));
    }
    return {
      valid: true,
      scope: {
        scopeMode: scopeEntry && scopeEntry.scopeMode === 'entire-file' ? 'entire-file' : 'current-page',
        lockStatus: scopeEntry && scopeEntry.scopeMode === 'entire-file' ? 'entire-file' : 'locked',
        lockedPageId: (scopeEntry && (scopeEntry.requestedPageId || scopeEntry.requestedNodeId)) || null,
        lockedPageName: 'Verified Page',
        statusReason: null,
      },
    };
  }

  async deleteToken() {
    const hadToken = !!storedFigmaToken;
    storedFigmaToken = null;
    return hadToken;
  }

  async autoTrackScan(options = {}) {
    figmaScanInvocationCount += 1;
    lastFigmaScanOptions = JSON.parse(JSON.stringify(options));
    if (useRealFigmaAutoTrackScan) return super.autoTrackScan(options);
    if (nextFigmaScanError) throw nextFigmaScanError;
    if (figmaScanDelayMs > 0) {
      await new Promise(resolve => originalSetTimeout(resolve, figmaScanDelayMs));
    }
    return JSON.parse(JSON.stringify(nextFigmaScanResult || {
      files: [],
      assets: [],
      errors: [],
      warnings: [],
      scopeEntries: [],
    }));
  }
}
setStub('./parsers/figma', () => ({ FigmaParser: TestFigmaParser }));

// Deterministic UUIDs while preserving the rest of Node crypto.
let uuidCounter = 0;
setStub('crypto', () => ({
  ...crypto,
  randomUUID: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
}));

// canvas/keytar are pulled by parsers but absent from node_modules. The figma
// parser already wraps them in try/catch, so leave them un-stubbed.

// The existing workspace integration matrix runs with a synthetic verified account.
// Account boundary cases explicitly invalidate this same real session below.
const { AccountSession: RealAccountSession } = require('../account-session');
let testAccountSession;
function restoreTestAccount() {
  testAccountSession.record = { identity: { id: 'test-account' } };
  testAccountSession.accessToken = 'synthetic-access';
  testAccountSession.accessExpiresAt = Date.now() + 3600000;
  testAccountSession.publish('signed_in', '', { id: 'test-account' });
}
setStub('./account-session', () => ({ AccountSession: class extends RealAccountSession {
  constructor(options) { super(options); testAccountSession = this; }
  async restore() { restoreTestAccount(); return this.snapshot(); }
} }));

// ---------- Load main.js with stubs in place ----------
const mainPath = path.resolve(__dirname, '..', 'main.js');
const mainCompile = Module.prototype._compile;
Module.prototype._compile = function compileWithSfiAccessors(content, filename) {
  if (filename === mainPath) {
    // Read-only accessors and two test seams, appended as main.js compiles
    // (the file on disk is unchanged).  A seam is a no-op unless a test sets it.
    content += '\n;globalThis.__crateTestProjectCacheCleanupQueue = () => projectCacheCleanupQueue;\n';
    // Guarded, so the same harness also loads a tree without SFI (the 10k
    // probe runs it against the base for parity).
    content += '\n;globalThis.__crateSfiTest = (typeof figmaFirstImportRuns === "undefined") ? null : {' +
      ' runs: figmaFirstImportRuns, intents: figmaFirstImportIntents,' +
      ' revisions: (id) => getFigmaContainerRevisions(id),' +
      ' classify: (id) => classifyFigmaImportState(getProjectByIdFast(id)),' +
      ' recoverEffects: () => recoverFigmaFirstImportEffectsAtStartup(),' +
      ' mutate: (id, fn) => mutateProject(id, fn),' +
      ' readProject: (id) => getProjectByIdFast(id),' +
      ' readComplete: (input) => isFigmaFirstImportReadComplete(input),' +
      ' retireUnfinished: (project, scopeEntries) => removeLinkedFigmaUnfinishedImportKeys(project, getFigmaCompletelyReadFileKeys(scopeEntries)),' +
      ' establishInPlace: (project, scopeEntries) => establishFigmaBaselineInPlace(project, 1000, { scopeEntries }),' +
      ' counters: () => JSON.parse(JSON.stringify(figmaFirstImportCounters)),' +
      ' chunkMaxRows: FIGMA_STAGE_CHUNK_MAX_ROWS,' +
      ' backend: () => (typeof store?.getProjectById === "function" && typeof store?.upsertProject === "function") ? "sqlite" : "fallback",' +
      // Option B parity (PH-): the record and the refused-item restore the
      // stage uses, the evidence key of a path, and an asset's cache path.
      ' recordEvidence: (project, file, classification, index) => recordLiveEvidence(project, file, classification, index),' +
      ' restoreRefused: (stage, index, key, had, prior) => restoreRefusedFigmaStageEvidence(stage, index, key, had, prior),' +
      ' liveStates: LIVE_CAPTURE_STATES, liveStrengths: LIVE_APP_EVIDENCE_STRENGTHS, maxCandidates: MAX_LIVE_EVIDENCE_CANDIDATES,' +
      ' evidenceKeyFor: (filePath) => getLiveEvidenceKeyHash(normalizeTrackedFilePath(filePath)),' +
      ' cachePathFor: (projectId, asset) => { const identity = getFigmaScanAssetIdentity(asset);' +
      ' return require("path").join(figmaProjectCacheDirPath(projectId), createFigmaAssetCacheFileName(asset.figmaFileName + "_" + asset.name, identity.figmaAssetDedupKey) + "." + sanitizeFigmaAssetFormat(asset.format)); },' +
      // Correction 1: every first-import map of a project, and the discard.
      ' maps: () => ({ runs: figmaFirstImportRuns, intents: figmaFirstImportIntents, pendingEffects: figmaFirstImportPendingEffectRuns,' +
      ' containerRevisions: figmaContainerRevisions, containerTracking: figmaContainerTracking, epochs: figmaFirstImportEpochs,' +
      ' cleanupJobs: (typeof figmaUnlinkCleanupJobs === "undefined" ? null : figmaUnlinkCleanupJobs),' +
      ' transferBlocks: figmaPackageTransferBlocks, figmaInProgress, reviewTokens: currentPackageReviewTokenByProject }),' +
      ' discard: (id, reason) => (typeof discardFigmaFirstImportRun === "function" ? discardFigmaFirstImportRun(id, reason) : null),' +
      // F4 (UR-09): the hoisted rebase exclusion test and the canonical predicate.
      ' rebaseExclusionTest: (project) => (typeof createFigmaRebaseExclusionTest === "function" ? createFigmaRebaseExclusionTest(project) : null),' +
      ' isExcluded: (project, file) => isAssetReviewFileExcluded(project, file),' +
      ' contentFingerprint: (file) => getAssetReviewContentFingerprint(file),' +
      // Correction 2: one asset download into the project's cache, at the
      // same path a run's download of that asset uses, with the caller's
      // currency check (a straggler of a stopped run, or a current one).
      ' download: (projectId, asset, options) => downloadFigmaAssetResult(asset.url, asset.figmaFileName + "_" + asset.name, projectId,' +
      ' sanitizeFigmaAssetFormat(asset.format), null, null, null, getFigmaScanAssetIdentity(asset).figmaAssetDedupKey, null, options || {}),' +
      ' liveAppIdle: (id) => !psPollerStarting.has(id) && !psInProgress.has(id),' +
      ' };\n';
    content += '\n;globalThis.__crateTestMutateProject = (id, fn) => mutateProject(id, fn);\n';
    content += '\n;if (typeof prepareFigmaFirstImportDelta === "function") { const original = prepareFigmaFirstImportDelta; prepareFigmaFirstImportDelta = async function (run) {' +
      ' const hold = globalThis.__crateSfiBeforeDelta && globalThis.__crateSfiBeforeDelta(run.projectId, run);' +
      ' if (hold) await hold; return original(run); }; }\n';
    content += '\n;if (typeof applyFigmaFirstImportEffects === "function") { const original = applyFigmaFirstImportEffects; applyFigmaFirstImportEffects = function (...args) {' +
      ' if (globalThis.__crateSfiSkipEffects) return undefined; return original.apply(this, args); }; }\n';
    // EA-06 seams: a release's effects turn may be held (the hook returns a
    // promise once; an earlier apply by a review makes the held turn a no-op),
    // and a hook may run inside review issuance (a presentation built while
    // this project's review token is stored).
    // PH-05: a run's stage may use today's per-item prune (the reference).
    content += '\n;if (typeof buildFigmaFirstImportStageIndex === "function") { const original = buildFigmaFirstImportStageIndex; buildFigmaFirstImportStageIndex = async function (run) {' +
      ' const index = await original(run); if (index && globalThis.__crateSfiReferencePrune) index.privateStageLedger = false; return index; }; }\n';
    content += '\n;if (typeof applyPendingFigmaFirstImportEffects === "function") { const original = applyPendingFigmaFirstImportEffects; applyPendingFigmaFirstImportEffects = function (run) {' +
      ' const hold = globalThis.__crateSfiHoldEffects && globalThis.__crateSfiHoldEffects(run && run.projectId);' +
      ' if (hold) { Promise.resolve(hold).then(() => original(run)); return undefined; } return original(run); }; }\n';
    // CM-01: a hook that runs in the release's own turn, right after its slot
    // work returns a committed release (where a synchronous discard lands).
    content += '\n;if (typeof runBackgroundWatcherOperation === "function") { const original = runBackgroundWatcherOperation; runBackgroundWatcherOperation = function (projectId, kind, work, options) {' +
      ' const hook = globalThis.__crateSfiAfterReleaseWork; if (kind !== "figma-first-import-release" || !hook) return original(projectId, kind, work, options);' +
      ' return original(projectId, kind, (...args) => { const result = work(...args);' +
      ' if (result && result.released && globalThis.__crateSfiAfterReleaseWork === hook) { globalThis.__crateSfiAfterReleaseWork = null; hook(projectId, result); }' +
      ' return result; }, options); }; }\n';
    // F3 seams: the unlink cleanup job may be held before it starts (it stays
    // pending, so downloads claim their paths), and a hook may run right
    // before each of its project reads, in the same synchronous turn.
    content += '\n;if (typeof runFigmaUnlinkCleanupJob === "function") { const original = runFigmaUnlinkCleanupJob; runFigmaUnlinkCleanupJob = async function (job) {' +
      ' const hook = globalThis.__crateSfiBeforeCleanup; const hold = hook && hook(job.projectId, job); if (hold) await hold; return original(job); }; }\n';
    content += '\n;if (typeof readFigmaUnlinkCleanupRows === "function") { const original = readFigmaUnlinkCleanupRows; let reads = 0; readFigmaUnlinkCleanupRows = function (projectId) {' +
      ' const hook = globalThis.__crateSfiCleanupRead; if (hook) hook(projectId, ++reads); return original(projectId); }; }\n';
    // Stage 2 (UN-07): "inside a cleanup chunk".  Every chunk of
    // runFigmaUnlinkCleanupJob runs synchronously inside its countedChunk,
    // which installs the job's own realpath counter object (one per job) on
    // normalizeTrackedFilePath and restores the outer one after; the job's
    // first chunk reads through readFigmaUnlinkCleanupRows with it installed.
    // That object is remembered there, so a read is inside a cleanup chunk
    // exactly when a remembered counter is installed.  The release installs
    // its own counter and never calls readFigmaUnlinkCleanupRows.
    content += '\n;if (typeof readFigmaUnlinkCleanupRows === "function" && typeof normalizeTrackedFilePath === "function") { const cleanupCounters = new WeakSet(); const original = readFigmaUnlinkCleanupRows; readFigmaUnlinkCleanupRows = function (projectId) {' +
      ' const counter = normalizeTrackedFilePath.realpathCounter; if (counter && typeof counter === "object") cleanupCounters.add(counter); return original(projectId); };' +
      ' globalThis.__crateSfiInCleanupChunk = () => { const counter = normalizeTrackedFilePath.realpathCounter; return !!(counter && typeof counter === "object" && cleanupCounters.has(counter)); }; }\n';
    // F5 seams: a click whose continuation falls through to the ordinary scan
    // (the backstop is then the only guard), and a hook awaited right before
    // a review is issued (the issuance guard is then the only guard).
    content += '\n;if (typeof continuePackageThroughFigmaFirstImport === "function") { const original = continuePackageThroughFigmaFirstImport; continuePackageThroughFigmaFirstImport = async function (projectId) {' +
      ' if (globalThis.__crateSfiBypassClick === projectId) return null; return original(projectId); }; }\n';
    content += '\n;if (typeof issuePackageReviewSnapshot === "function") { const original = issuePackageReviewSnapshot; issuePackageReviewSnapshot = async function (projectId, ...rest) {' +
      ' const hook = globalThis.__crateSfiBeforeIssue; if (hook) { globalThis.__crateSfiBeforeIssue = null; await hook(projectId); } return original(projectId, ...rest); }; }\n';
    content += '\n;if (typeof createRendererFilePresentation === "function") { const original = createRendererFilePresentation; createRendererFilePresentation = async function (...args) {' +
      ' const hook = globalThis.__crateSfiDuringIssue; const id = args[0] && args[0].id;' +
      ' if (hook && id && currentPackageReviewTokenByProject.has(id)) { globalThis.__crateSfiDuringIssue = null; await hook(id); }' +
      ' return original.apply(this, args); }; }\n';
    content += '\n;if (typeof downloadFigmaAssetResult === "function") { const original = downloadFigmaAssetResult; downloadFigmaAssetResult = async function (url, fileName, projectId, ...rest) {' +
      ' const hook = globalThis.__crateSfiOnDownload; if (hook) hook(projectId, url, fileName);' +
      ' return original.call(this, url, fileName, projectId, ...rest); }; }\n';
  }
  return mainCompile.call(this, content, filename);
};
try {
  require(mainPath);
} finally {
  Module.prototype._compile = mainCompile;
}
if (!process.env.CRATE_SFI_ALLOW_BASE) assert.ok(globalThis.__crateSfiTest, 'main.js SFI accessors');

async function callIpcRaw(channel, ...args) {
  const fn = ipcHandlers.get(channel);
  if (!fn) throw new Error(`No IPC handler registered for ${channel}`);
  return fn({ sender: existingRendererWindow.webContents, senderFrame: trustedRendererMainFrame }, ...args);
}
const callIpc = createAutomaticPackageReviewCaller(callIpcRaw);

const sleep = ms => new Promise(resolve => originalSetTimeout(resolve, ms));

async function waitFor(predicate, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(message);
}

function setDownloadBytes(bytesFor = url => `synthetic bytes ${String(url).split('?')[0]}`) {
  fetchHandler = async (rawUrl) => ({
    ok: true,
    status: 200,
    buffer: async () => Buffer.from(bytesFor(String(rawUrl))),
    json: async () => ({}),
  });
}

function sfiAsset(fileKey, index, overrides = {}) {
  return {
    url: `https://cdn.figma.example/${fileKey}-${index}.png?token=SYNTHETIC`,
    nodeId: `${index + 10}:${index + 20}`,
    name: `Synthetic ${fileKey} ${index}`,
    format: 'png',
    figmaFileKey: fileKey,
    figmaFileName: `Synthetic File ${fileKey}`,
    figmaPageId: '1:1',
    figmaPageName: 'Page One',
    ...overrides,
  };
}

function sfiScopeEntry(fileKey, overrides = {}) {
  return {
    fileKey,
    primaryKey: fileKey,
    fileName: `Synthetic File ${fileKey}`,
    scopeMode: 'current-page',
    lockStatus: 'locked',
    lockedPageId: '1:1',
    lockedPageName: 'Page One',
    warning: null,
    fileFetchStatus: 'success',
    assetFetchStatus: 'success',
    readDecision: 'read',
    ...overrides,
  };
}

function sfiScanResult(fileKey, assets, scopeOverrides = {}) {
  return {
    files: [{ key: fileKey, name: `Synthetic File ${fileKey}`, isTracked: true }],
    assets,
    errors: [],
    warnings: [],
    scopeEntries: [sfiScopeEntry(fileKey, scopeOverrides)],
  };
}

// Created without a stored token, so the creation's own first import (its
// link-save intent) cannot start before the test sets up its fake Figma.
async function createSfiProject(name, fileKey = 'FA') {
  storedFigmaToken = null;
  const project = await callIpc(
    'projects:create',
    name,
    'branding',
    'current-page',
    `https://www.figma.com/file/${fileKey}/Synthetic-File?page-id=1%3A1`
  );
  assert.ok(project && project.id, 'project created');
  return project;
}

async function projectById(projectId) {
  return (await callIpc('projects:get-all')).find(item => item.id === projectId);
}

function figmaRows(project) {
  return (project.files || []).filter(file => file.source === 'figma-auto');
}

// An independent read of the stored project: a second SQLite connection on
// the same database, or the JSON fallback's own data.
function readStoredProjectIndependently(projectId) {
  if (SFI_BACKEND === 'sqlite') {
    const { CrateSqliteStore } = require('../parsers/sqlite-store');
    const reopened = new CrateSqliteStore({ userDataRealPath: fs.realpathSync.native(TEST_USER_DATA) });
    try {
      return reopened.getProjectById(projectId);
    } finally {
      reopened.close();
    }
  }
  const stored = fakeStoreInstance.get('projects', []).find(item => item.id === projectId);
  return stored ? JSON.parse(JSON.stringify(stored)) : null;
}

async function resetSfiState() {
  storedFigmaToken = null;
  tokenLookupOverride = null;
  tokenLookupCalls = 0;
  nextFigmaLinkValidation = null;
  useRealFigmaAutoTrackScan = false;
  figmaScanDelayMs = 0;
  nextFigmaScanResult = null;
  nextFigmaScanError = null;
  rendererMessages.length = 0;
  nativeNotifications.length = 0;
  nativeNotificationsSupported = false;
  mainWindowVisible = true;
  globalThis.__crateSfiBeforeDelta = null;
  globalThis.__crateSfiSkipEffects = false;
  globalThis.__crateSfiHoldEffects = null;
  globalThis.__crateSfiDuringIssue = null;
  globalThis.__crateSfiReferencePrune = null;
  globalThis.__crateSfiAfterReleaseWork = null;
  globalThis.__crateSfiBeforeCleanup = null;
  globalThis.__crateSfiCleanupRead = null;
  globalThis.__crateSfiBypassClick = null;
  globalThis.__crateSfiBeforeIssue = null;
  globalThis.__crateSfiOnDownload = null;
  fetchHandler = noBytesSet;
  await callIpc('projects:delete-all');
  await waitFor(() => globalThis.__crateSfiTest.runs.size === 0, 'no first-import run is left', 5000);
  // Drain deferred cache cleanup queued by projects:delete-all before the next
  // test starts so a 10k-file APFS unlink pass never runs concurrently with
  // the next test's 100 ms row-work gate (e.g., SP-02a -> SP-02c).
  if (typeof globalThis.__crateTestProjectCacheCleanupQueue === 'function') {
    await globalThis.__crateTestProjectCacheCleanupQueue();
  }
  // Correction 2: nothing carries into the next test.  The folders a package
  // scan's discovery walks are emptied, and every first-import map is
  // cleared (delete-all already retires each project's entries).
  for (const name of ['Desktop', 'Documents', 'Downloads']) {
    fs.rmSync(path.join(TEST_HOME, name), { recursive: true, force: true });
  }
  const maps = globalThis.__crateSfiTest.maps();
  if (maps.cleanupJobs) {
    for (const job of maps.cleanupJobs.values()) job.cancelled = true;
    maps.cleanupJobs.clear();
  }
  for (const name of ['intents', 'pendingEffects', 'containerRevisions', 'containerTracking', 'epochs']) maps[name].clear();
  if (downloadsWithoutBytes.length > 0) {
    const missed = downloadsWithoutBytes.splice(0);
    throw new Error(`a download reached the fetch with no bytes set (call setDownloadBytes, setFetchHandler or setDownloadsFail): ${missed.slice(0, 3).join(', ')}` +
      (missed.length > 3 ? ` and ${missed.length - 3} more` : ''));
  }
}

// Captures the first-import timing lines main.js prints while fn runs.
async function captureFirstImportLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    const line = args.map(String).join(' ');
    if (line.includes('(first-import)')) lines.push(line);
    else original(...args);
  };
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    console.log = original;
  }
}

function parseFirstImportLines(lines, kind) {
  const marker = `import ${kind} (first-import):`;
  return lines.filter(line => line.includes(marker)).map(line => {
    const field = name => {
      const match = new RegExp(`\\b${name}=([^\\s]+)`).exec(line.slice(line.indexOf(marker)));
      return match ? match[1] : null;
    };
    const number = name => (field(name) === null ? null : Number(field(name)));
    return {
      line,
      rowsMs: number('rowsMs'),
      ownersMs: number('ownersMs'),
      ms: number('ms'),
      items: number('items'),
      rows: number('rows'),
      realpath: number('realpath'),
      outcome: field('outcome'),
      reason: field('reason'),
      step: field('step'),
    };
  });
}

function cleanupHarness() {
  clearTrackedTimers();
  global.setInterval = originalSetInterval;
  global.clearInterval = originalClearInterval;
  global.setTimeout = originalSetTimeout;
  global.clearTimeout = originalClearTimeout;
  os.homedir = originalHomedir;
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch (_) {}
}

module.exports = {
  SFI_BACKEND,
  TEST_HOME,
  TEST_USER_DATA,
  callIpc,
  callIpcRaw,
  sleep,
  waitFor,
  setDownloadBytes,
  sfiAsset,
  sfiScopeEntry,
  sfiScanResult,
  createSfiProject,
  projectById,
  figmaRows,
  readStoredProjectIndependently,
  resetSfiState,
  cleanupHarness,
  captureFirstImportLogs,
  parseFirstImportLines,
  rendererMessages,
  nativeNotifications,
  sfi: () => globalThis.__crateSfiTest,
  // Stage 2 (UN-07): store project reads made inside unlink cleanup chunks.
  cleanupStoreReads: () => cleanupStoreReads,
  setToken(value) { storedFigmaToken = value; },
  setScanResult(value) { nextFigmaScanResult = value; },
  setTokenLookup(fn) { tokenLookupOverride = fn; tokenLookupCalls = 0; },
  // The real parser's read, so requests reach the fake fetch (HTTP boundary).
  setUseRealAutoTrackScan(value) { useRealFigmaAutoTrackScan = value === true; },
  setLinkValidation(value) { nextFigmaLinkValidation = value; },
  getStoredToken: () => storedFigmaToken,
  // A same-account generation change (the account session's own invalidate,
  // then the signed-in state again), as the app sees on a refresh.
  bumpAccountGeneration() {
    testAccountSession.invalidate();
    restoreTestAccount();
  },
  setScanDelayMs(value) { figmaScanDelayMs = value; },
  setFetchHandler(value) { fetchHandler = value; },
  // Correction 2: every asset download fails (500), on purpose.
  setDownloadsFail() { fetchHandler = failedDownload; },
  // The renderer reports its startup data loaded (delivers a clicked
  // Existing Assets notice), as figma-link-per-project does.
  rendererStartupComplete() {
    const handler = ipcEventHandlers.get('startup:renderer-startup-data-complete');
    if (handler) handler({ sender: existingRendererWindow.webContents, senderFrame: trustedRendererMainFrame });
    return !!handler;
  },
  setNotifications({ supported = true, windowVisible = false } = {}) {
    nativeNotificationsSupported = supported;
    mainWindowVisible = windowVisible;
  },
  getScanInvocationCount: () => figmaScanInvocationCount,
};
